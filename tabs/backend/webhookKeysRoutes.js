// filepath: tabs/backend/webhookKeysRoutes.js
// API keys for the draft GitHub Logic App reward flow. Keys are stored as
// SHA-256 hashes and shown in full exactly once
// at creation; the bot validates presented keys against the active hashes.
const express = require('express');
const fs = require('fs');
const crypto = require('crypto');
const { requireAdmin } = require('./adminAuth');
const authMiddleware = require('./authMiddleware');
const { dataPath } = require('./dataPaths');
const { writeJsonSecure } = require('./secureJsonStore');

const router = express.Router();

const STORE_PATH = dataPath('webhook-keys.json');

const readStore = () => {
  let raw;
  try {
    raw = fs.readFileSync(STORE_PATH, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { keys: [] };
    }
    throw error;
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`webhook-keys.json is malformed: ${error.message}`);
  }
};

const writeStore = store => {
  writeJsonSecure(STORE_PATH, store);
};

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

// GET /api/webhook-keys/hashes — internal, called by the bot to validate
// presented keys (same placeholder-token pattern as /api/automations, #171).
router.get('/hashes', authMiddleware, (req, res) => {
  const hashes = readStore()
    .keys.filter(key => !key.revokedAt)
    .map(key => key.hash);
  res.json({ hashes });
});

// GET /api/webhook-keys — admin: key metadata, never the secret.
router.get('/', requireAdmin, (req, res) => {
  const keys = readStore().keys.map(
    ({ id, label, last4, createdAt, shownAt, revokedAt }) => ({
      id,
      label,
      last4,
      createdAt,
      shownAt,
      revokedAt,
    }),
  );
  res.json({ keys });
});

// POST /api/webhook-keys — admin: create a key; the plaintext is returned once.
router.post('/', requireAdmin, (req, res) => {
  const { label } = req.body || {};
  if (typeof label !== 'string' || label.trim().length === 0) {
    res.status(400).json({ error: 'label is required' });
    return;
  }
  const key = `zpl_${crypto.randomBytes(24).toString('hex')}`;
  const store = readStore();
  const entry = {
    id: crypto.randomUUID(),
    label: label.trim(),
    hash: sha256(key),
    last4: key.slice(-4),
    createdAt: new Date().toISOString(),
    // null until the page confirms it. Keys from before this field have none.
    shownAt: null,
    revokedAt: null,
  };
  store.keys.push(entry);
  writeStore(store);
  res.status(201).json({
    key,
    id: entry.id,
    label: entry.label,
    last4: entry.last4,
    createdAt: entry.createdAt,
  });
});

// POST /api/webhook-keys/:id/shown — admin: the page had the plaintext on
// screen. A key whose page closed before that stays at null, so the list can
// tell the admin to revoke it.
router.post('/:id/shown', requireAdmin, (req, res) => {
  const store = readStore();
  const entry = store.keys.find(key => key.id === req.params.id);
  if (!entry) {
    res.status(404).json({ error: 'unknown key' });
    return;
  }
  if (!entry.shownAt) {
    entry.shownAt = new Date().toISOString();
    writeStore(store);
  }
  res.json({ id: entry.id, shownAt: entry.shownAt });
});

// POST /api/webhook-keys/:id/revoke — admin: revoked keys stop working at once.
router.post('/:id/revoke', requireAdmin, (req, res) => {
  const store = readStore();
  const entry = store.keys.find(key => key.id === req.params.id);
  if (!entry) {
    res.status(404).json({ error: 'unknown key' });
    return;
  }
  if (!entry.revokedAt) {
    entry.revokedAt = new Date().toISOString();
    writeStore(store);
  }
  res.json({ id: entry.id, revokedAt: entry.revokedAt });
});

module.exports = router;
