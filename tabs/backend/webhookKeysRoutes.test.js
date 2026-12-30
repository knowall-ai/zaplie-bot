// A key is committed before the page can show its one-time plaintext. The list
// must tell the admin which keys were never confirmed as shown.
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { after, before, test } = require('node:test');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaplie-webhook-keys-'));
process.env.ZAPLIE_DATA_DIR = dataDir;
process.env.TAB_BACKEND_TOKEN = 'test-internal-token';

const validatorPath = require.resolve('./msalValidator');
require.cache[validatorPath] = {
  id: validatorPath,
  filename: validatorPath,
  loaded: true,
  exports: {
    verifyMsalClaims: async token => ({
      oid: 'oid-1',
      roles: token === 'admin-token' ? ['Zaplie.Admin'] : [],
    }),
    extractBearerToken: req => (req.headers.authorization || '').replace('Bearer ', '') || null,
  },
};

const express = require('express');

const STORE_FILE = path.join(dataDir, 'webhook-keys.json');
let server;
let base;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/webhook-keys', require('./webhookKeysRoutes'));
  await new Promise(resolve => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}/api/webhook-keys`;
});

after(async () => {
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const call = async (method, route, { token = 'admin-token', body } = {}) => {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
};

const listed = async id => (await call('GET', '')).body.keys.find(key => key.id === id);

test('a new key is listed as not shown until the page confirms it', async () => {
  const created = await call('POST', '', { body: { label: 'Smoke test' } });
  assert.equal(created.status, 201);
  const { id, key } = created.body;
  assert.equal((await listed(id)).shownAt, null);

  const confirmed = await call('POST', `/${id}/shown`);
  assert.equal(confirmed.status, 200);
  assert.ok(Date.parse(confirmed.body.shownAt));
  assert.deepEqual(Object.keys(confirmed.body).sort(), ['id', 'shownAt']);
  assert.equal((await listed(id)).shownAt, confirmed.body.shownAt);

  // Confirming again keeps the first time, and no answer carries the secret.
  assert.deepEqual((await call('POST', `/${id}/shown`)).body, confirmed.body);
  assert.equal(JSON.stringify([confirmed.body, await listed(id)]).includes(key), false);
});

test('only an admin can confirm, and only a key that exists', async () => {
  const { id } = (await call('POST', '', { body: { label: 'Smoke test' } })).body;
  assert.equal((await call('POST', `/${id}/shown`, { token: 'user-token' })).status, 403);
  assert.equal((await listed(id)).shownAt, null);
  assert.equal((await call('POST', '/no-such-key/shown')).status, 404);
});

test('a key from before this was recorded is not reported as unshown', async () => {
  const legacy = {
    id: 'legacy-key',
    label: 'Older key',
    hash: 'a'.repeat(64),
    last4: 'a1b2',
    createdAt: '2026-08-01T10:00:00.000Z',
    revokedAt: null,
  };
  fs.writeFileSync(STORE_FILE, JSON.stringify({ keys: [legacy] }));
  assert.equal('shownAt' in (await listed('legacy-key')), false);
});
