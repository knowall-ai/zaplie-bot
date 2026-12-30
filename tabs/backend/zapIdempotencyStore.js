const { createHash } = require('crypto');
const fs = require('fs');
const { dataPath } = require('./dataPaths');
const { breakStaleLock, tryTakeLock } = require('./lockDirectory');
const { StoreLockError, writeJsonSecure } = require('./secureJsonStore');

const STORE_VERSION = 1;
const LOCK_RETRY_MS = 20;
const LOCK_TIMEOUT_MS = 5_000;
const STALE_LOCK_MS = 60_000;
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const DEFAULT_TTL_DAYS = 30;
const MIN_TTL_DAYS = 2;
const IDENTIFIER_PATTERN = /^[\x20-\x7e]{1,256}$/;

// Settled records only have to outlive the window in which a client could still
// retry. Keeping them forever grows a file that is rewritten in full under the
// lock on every single zap, so the sweep is what keeps zaps O(active) instead
// of O(all zaps ever).
const ttlMs = () => {
  const configured = process.env.ZAP_IDEMPOTENCY_TTL_DAYS;
  if (configured === undefined || configured === '') {
    return DEFAULT_TTL_DAYS * 86_400_000;
  }
  const days = Number(configured);
  if (!Number.isFinite(days) || days <= 0) {
    throw new ZapIdempotencyError(
      'ZAP_IDEMPOTENCY_TTL_DAYS must be a positive number of days',
      503,
    );
  }
  // A forgotten key is new work. The bot re-asks about an unconfirmed zap
  // with the same key for 24 hours (REASK_WINDOW_MS, src/services/zapLedger.ts),
  // so a paid key must outlive that by a clear margin.
  if (days < MIN_TTL_DAYS) {
    throw new ZapIdempotencyError(
      'ZAP_IDEMPOTENCY_TTL_DAYS must be at least 2 days: the bot asks again about an unconfirmed zap for 24 hours',
      503,
    );
  }
  return days * 86_400_000;
};

class ZapIdempotencyError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.name = 'ZapIdempotencyError';
    this.status = status;
  }
}

const digest = (value) =>
  createHash('sha256').update(String(value)).digest('hex');

const requestDigest = ({ recipientUserId, amount, memo }) =>
  digest(JSON.stringify([recipientUserId, amount, memo]));

const scopeDigest = ({ aadObjectId, idempotencyKey }) =>
  digest(`${aadObjectId}\u0000${idempotencyKey}`);

const normalizeResult = (result) => {
  const validIdentifier = (value) =>
    typeof value === 'string' && value.length > 0 && value.length <= 256;
  if (
    !result ||
    !validIdentifier(result.payment_hash) ||
    !validIdentifier(result.checking_id)
  ) {
    throw new ZapIdempotencyError(
      'Zap idempotency result is invalid',
      503,
    );
  }
  return {
    payment_hash: result.payment_hash,
    checking_id: result.checking_id,
  };
};

// Identifiers are recorded before the payment leaves, so a zap whose outcome is
// unknown can still be reconciled against LNbits by invoice id.
const normalizePayment = (payment) => {
  if (payment === undefined) {
    return undefined;
  }
  const valid = (value) =>
    value === undefined ||
    (typeof value === 'string' && IDENTIFIER_PATTERN.test(value));
  if (!payment || typeof payment !== 'object' || Array.isArray(payment)) {
    throw new ZapIdempotencyError('Zap idempotency data is invalid', 503);
  }
  const validRequest =
    payment.paymentRequest === undefined ||
    (typeof payment.paymentRequest === 'string' &&
      /^[\x21-\x7e]{1,4096}$/.test(payment.paymentRequest));
  if (!valid(payment.invoiceId) || !valid(payment.paymentHash) || !validRequest) {
    throw new ZapIdempotencyError('Zap idempotency data is invalid', 503);
  }
  const normalized = {};
  if (payment.invoiceId !== undefined) normalized.invoiceId = payment.invoiceId;
  if (payment.paymentHash !== undefined) {
    normalized.paymentHash = payment.paymentHash;
  }
  // The full invoice: invoiceId may be only a 256-character fragment, which
  // lookup_invoice cannot use to settle a failed or pending key.
  if (payment.paymentRequest !== undefined) {
    normalized.paymentRequest = payment.paymentRequest;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
};

const validateRecord = (record) => {
  if (
    !record ||
    !HASH_PATTERN.test(record.requestHash || '') ||
    !['pending', 'succeeded', 'failed', 'outcome_unknown'].includes(record.state)
  ) {
    throw new ZapIdempotencyError(
      'Zap idempotency data is invalid',
      503,
    );
  }
  if (record.state === 'succeeded') {
    normalizeResult(record.result);
  }
  normalizePayment(record.payment);
};

const wait = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

const validateStore = (store) => {
  if (
    !store ||
    store.version !== STORE_VERSION ||
    !store.records ||
    typeof store.records !== 'object' ||
    Array.isArray(store.records)
  ) {
    throw new ZapIdempotencyError(
      'Zap idempotency data is invalid',
      503,
    );
  }
  return store;
};

const readStore = (storePath) => {
  try {
    return validateStore(JSON.parse(fs.readFileSync(storePath, 'utf8')));
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { version: STORE_VERSION, records: {} };
    }
    if (error instanceof ZapIdempotencyError) {
      throw error;
    }
    throw new ZapIdempotencyError(
      'Zap idempotency data could not be read',
      503,
    );
  }
};

// The lock itself, and why a holder that overruns cannot write once its lock is
// broken, is in lockDirectory.js.
const acquireLock = async (lockPath) => {
  const startedAt = Date.now();
  while (Date.now() - startedAt < LOCK_TIMEOUT_MS) {
    let mayBeFree;
    try {
      const lock = tryTakeLock(lockPath);
      if (lock) {
        return lock;
      }
      mayBeFree = breakStaleLock(lockPath, STALE_LOCK_MS);
    } catch {
      throw new ZapIdempotencyError(
        'Zap idempotency lock could not be acquired',
        503,
      );
    }
    if (!mayBeFree) {
      await wait(LOCK_RETRY_MS);
    }
  }

  throw new ZapIdempotencyError(
    'Zap idempotency lock timed out',
    503,
  );
};

// Swept inside begin(), under the same lock that already rewrites the file, so
// no extra lock round-trip.
//
// Only `succeeded` is ever swept. Everything else is a key that must keep
// refusing: a `failed` key was poisoned after a payment attempt, so letting it
// age out would let a long-delayed retry pay for real, and `pending`,
// `outcome_unknown` or an unrecognised state may still have money in flight.
// Successes are the overwhelming majority, so this still bounds the file.
const pruneExpired = (store, nowMs) => {
  const cutoff = nowMs - ttlMs();
  let pruned = 0;
  for (const [scope, record] of Object.entries(store.records)) {
    if (record?.state !== 'succeeded') {
      continue;
    }
    const settledAt = Date.parse(record?.updatedAt ?? '');
    if (Number.isFinite(settledAt) && settledAt < cutoff) {
      delete store.records[scope];
      pruned += 1;
    }
  }
  return pruned;
};

const createZapIdempotencyStore = ({
  // The file keeps its original name so existing records stay in force.
  storePath = dataPath('lnbits-zap-idempotency.json'),
  now = () => new Date().toISOString(),
} = {}) => {
  const lockPath = `${storePath}.lock`;

  const withStoreLock = async (operation) => {
    const { release, commitPath } = await acquireLock(lockPath);
    const commit = (store) => {
      try {
        writeJsonSecure(storePath, store, commitPath);
      } catch (error) {
        if (error instanceof StoreLockError) {
          throw new ZapIdempotencyError(
            'Zap idempotency lock was lost before the write',
            503,
          );
        }
        throw error;
      }
    };
    try {
      return await operation(commit);
    } finally {
      await release();
    }
  };

  // replayOnly: a missing key is refused (REPLAY_UNAVAILABLE) instead of
  // started, and nothing is pruned or written. Checked here, under the lock
  // and on the same read as the replay, so no prune can slip in between.
  const begin = async ({ scope, requestHash, replayOnly = false }) =>
    withStoreLock(async (commit) => {
      if (!HASH_PATTERN.test(scope) || !HASH_PATTERN.test(requestHash)) {
        throw new ZapIdempotencyError(
          'Zap idempotency request is invalid',
          503,
        );
      }
      const store = readStore(storePath);
      const existing = store.records[scope];
      if (existing) {
        validateRecord(existing);
        if (existing.requestHash !== requestHash) {
          throw Object.assign(
            new ZapIdempotencyError('Idempotency key was already used for another zap'),
            { code: 'IDEMPOTENCY_KEY_REUSED' },
          );
        }
        if (existing.state === 'succeeded') {
          return { state: 'replay', result: existing.result };
        }
        if (existing.state === 'pending') {
          return { state: 'pending' };
        }
        if (existing.state === 'failed') {
          return { state: 'failed' };
        }
        if (existing.state === 'outcome_unknown') {
          return { state: 'outcome_unknown', payment: existing.payment };
        }
        throw new ZapIdempotencyError(
          'Zap idempotency data is invalid',
          503,
        );
      }

      if (replayOnly) {
        throw Object.assign(
          new ZapIdempotencyError('No stored outcome to replay for this key'),
          { code: 'REPLAY_UNAVAILABLE' },
        );
      }

      const timestamp = now();
      pruneExpired(store, Date.parse(timestamp) || Date.now());
      store.records[scope] = {
        requestHash,
        state: 'pending',
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      commit(store);
      return { state: 'started' };
    });

  // Called after the invoice exists but before the payment is sent, so a zap
  // that times out mid-payment leaves behind the invoice id needed to ask
  // LNbits what actually happened.
  const attachPayment = async ({ scope, requestHash, invoiceId, paymentHash, paymentRequest }) =>
    withStoreLock(async (commit) => {
      const store = readStore(storePath);
      const existing = store.records[scope];
      if (!existing || existing.requestHash !== requestHash) {
        throw new ZapIdempotencyError(
          'Zap idempotency record does not match the request',
          503,
        );
      }
      validateRecord(existing);
      if (existing.state !== 'pending') {
        throw new ZapIdempotencyError(
          'Zap idempotency record is not pending',
          503,
        );
      }
      existing.payment = normalizePayment({
        ...(existing.payment ?? {}),
        ...(invoiceId === undefined ? {} : { invoiceId }),
        ...(paymentHash === undefined ? {} : { paymentHash }),
        ...(paymentRequest === undefined ? {} : { paymentRequest }),
      });
      existing.updatedAt = now();
      commit(store);
    });

  // The money has already moved but the success could not be recorded. Failing
  // the key would invite a second payment and leaving it pending would wedge
  // every retry on "already in progress", so the record says outright that the
  // outcome is unknown and keeps the identifiers needed to reconcile it.
  // A record that is already `succeeded` is left as it is and handed back:
  // complete() stored it and only its lock cleanup failed. Answers
  // `{ state: 'succeeded', result }` then, `{ state: 'outcome_unknown' }` otherwise.
  const markOutcomeUnknown = async ({ scope, requestHash, result }) =>
    withStoreLock(async (commit) => {
      const store = readStore(storePath);
      const existing = store.records[scope];
      if (!existing || existing.requestHash !== requestHash) {
        throw new ZapIdempotencyError(
          'Zap idempotency record does not match the request',
          503,
        );
      }
      validateRecord(existing);
      // complete() can store `succeeded` and still reject (its lock cleanup
      // failed). That record is the truth: leave it and hand it back.
      if (existing.state === 'succeeded') {
        return { state: 'succeeded', result: existing.result };
      }
      existing.state = 'outcome_unknown';
      existing.payment = normalizePayment({
        ...(existing.payment ?? {}),
        ...(result?.payment_hash === undefined
          ? {}
          : { paymentHash: result.payment_hash }),
      });
      existing.updatedAt = now();
      commit(store);
      return { state: 'outcome_unknown' };
    });

  const complete = async ({ scope, requestHash, result }) =>
    withStoreLock(async (commit) => {
      const store = readStore(storePath);
      const existing = store.records[scope];
      if (!existing || existing.requestHash !== requestHash) {
        throw new ZapIdempotencyError(
          'Zap idempotency record does not match the request',
          503,
        );
      }
      validateRecord(existing);
      if (existing.state !== 'pending') {
        throw new ZapIdempotencyError(
          'Zap idempotency record is not pending',
          503,
        );
      }
      existing.state = 'succeeded';
      existing.result = normalizeResult(result);
      existing.updatedAt = now();
      commit(store);
    });

  const fail = async ({ scope, requestHash }) =>
    withStoreLock(async (commit) => {
      const store = readStore(storePath);
      const existing = store.records[scope];
      if (!existing || existing.requestHash !== requestHash) {
        return;
      }
      validateRecord(existing);
      if (existing.state === 'pending') {
        existing.state = 'failed';
        existing.updatedAt = now();
        commit(store);
      }
    });

  const release = async ({ scope, requestHash }) =>
    withStoreLock(async (commit) => {
      const store = readStore(storePath);
      const existing = store.records[scope];
      if (!existing || existing.requestHash !== requestHash) {
        return;
      }
      validateRecord(existing);
      if (existing.state === 'pending') {
        delete store.records[scope];
        commit(store);
      }
    });

  // Read-only: the state of one key, and when a success becomes prunable
  // (null for every other state, which is never pruned). For callers that
  // must not treat a forgotten key as new work (bounty awards).
  const inspect = async ({ scope }) =>
    withStoreLock(async () => {
      const existing = readStore(storePath).records[scope];
      if (!existing) return null;
      validateRecord(existing);
      const settledAt = Date.parse(existing.updatedAt ?? '');
      return {
        state: existing.state,
        prunableAtMs:
          existing.state === 'succeeded' && Number.isFinite(settledAt) ? settledAt + ttlMs() : null,
      };
    });

  return {
    attachPayment,
    begin,
    complete,
    fail,
    inspect,
    markOutcomeUnknown,
    release,
    requestDigest,
    scopeDigest,
  };
};

module.exports = {
  ZapIdempotencyError,
  createZapIdempotencyStore,
  requestDigest,
  scopeDigest,
};
