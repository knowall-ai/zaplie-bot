const { createHash, randomUUID } = require('crypto');
const fs = require('fs');
const path = require('path');
const { dataPath } = require('./dataPaths');
const { writeJsonSecure } = require('./secureJsonStore');

const STORE_VERSION = 1;
const LOCK_RETRY_MS = 20;
const LOCK_TIMEOUT_MS = 5_000;
const STALE_LOCK_MS = 60_000;
// A `.breaking` marker older than this was left by a breaker that crashed.
const STALE_MARKER_MS = 30_000;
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

// A plain unlink lets two waiters that both judged the same lock stale delete it
// twice: the second unlink removes whatever lock exists by then, which can be a
// live one, and two payers proceed. Renaming is atomic per inode, so only one
// waiter can move a given lock out of the way; everyone else loses the rename.
// The lock is re-checked on both sides because the previous holder could have
// released and a new one acquired between the stat and the rename. Inode AND
// mtime: ext4 hands a new file the inode number just freed, so a live lock can
// carry the stale one's number; only its fresh mtime tells them apart.
// One breaker at a time, under an O_EXCL `.breaking` marker: otherwise a second
// waiter can break the same stale lock and take the path, and a third take it
// in the gap before the put-back, which puts two payers past the lock. A marker
// left by a crash is dropped once it is 30 s old. Returns false when another
// breaker holds the marker (the caller waits and looks again).
const breakStaleLock = async (lockPath, observed) => {
  const marker = `${lockPath}.breaking`;
  let handle;
  try {
    handle = await fs.promises.open(marker, 'wx', 0o600);
  } catch (error) {
    if (error.code !== 'EEXIST') {
      throw new ZapIdempotencyError(
        'Zap idempotency lock could not be broken',
        503,
      );
    }
    try {
      const held = await fs.promises.stat(marker);
      if (Date.now() - held.mtimeMs > STALE_MARKER_MS) {
        await fs.promises.unlink(marker);
      }
    } catch {
      // Gone already: the other breaker finished.
    }
    return false;
  }
  await handle.close();
  try {
    await breakStaleLockUnderMarker(lockPath, observed);
  } finally {
    await fs.promises.unlink(marker).catch(() => {});
  }
  return true;
};

const sameFile = (a, b) => a.ino === b.ino && a.mtimeMs === b.mtimeMs;

// A lock's age cannot tell a crashed holder from one that is only slow, so a
// broken holder must not be able to write any more. It commits by creating this
// file (O_EXCL) and renaming it over the store. The name comes from the lock's
// identity, so the breaker knows it without the holder's help.
const commitPathFor = (lockPath, lock) =>
  `${lockPath}.commit.${lock.ino}-${lock.mtimeMs}`;

// Takes the commit away from the holder of `lock`, before its lock is moved.
// Not created yet: a directory takes the name, so the holder's O_EXCL create
// fails. Already created: it is unlinked, so the holder's rename fails. If that
// rename won the race, the commit is complete before anyone takes the lock.
// A directory, so that a later breaker (this one may crash here) can tell it
// from a commit and leaves it. It stays: the holder may wake up at any time.
const fenceHolder = async (lockPath, lock) => {
  const commitPath = commitPathFor(lockPath, lock);
  try {
    await fs.promises.mkdir(commitPath, { mode: 0o700 });
    return;
  } catch (error) {
    if (error.code !== 'EEXIST') {
      throw new ZapIdempotencyError(
        'Zap idempotency lock could not be broken',
        503,
      );
    }
  }
  try {
    if (!(await fs.promises.stat(commitPath)).isDirectory()) {
      await fs.promises.unlink(commitPath);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw new ZapIdempotencyError(
        'Zap idempotency lock could not be broken',
        503,
      );
    }
  }
};

const breakStaleLockUnderMarker = async (lockPath, observed) => {
  const graveyard = `${lockPath}.stale.${process.pid}.${randomUUID()}`;
  let current;
  try {
    current = await fs.promises.stat(lockPath);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return;
    }
    throw new ZapIdempotencyError(
      'Zap idempotency lock could not be inspected',
      503,
    );
  }
  if (!sameFile(current, observed)) {
    // Somebody else already broke it, or a live holder replaced it.
    return;
  }

  await fenceHolder(lockPath, observed);
  try {
    await fs.promises.rename(lockPath, graveyard);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return;
    }
    throw new ZapIdempotencyError(
      'Zap idempotency lock could not be broken',
      503,
    );
  }

  let moved;
  try {
    moved = await fs.promises.stat(graveyard);
  } catch {
    return;
  }
  if (!sameFile(moved, observed)) {
    // The path was re-created in the gap and we moved a live lock. Put it back
    // with link(), which refuses to clobber a lock taken in the meantime.
    try {
      await fs.promises.link(graveyard, lockPath);
    } catch {
      // A newer holder owns the path, so the file now sitting in the graveyard
      // is somebody's live lock and not ours to delete: unlinking it would
      // destroy a lock its holder still believes it holds. Leave the file
      // behind instead. It is inert — release() checks the inode before
      // unlinking, so a stranded lock file frees nothing and blocks nobody.
      return;
    }
  }
  try {
    await fs.promises.unlink(graveyard);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw new ZapIdempotencyError(
        'Zap idempotency lock could not be broken',
        503,
      );
    }
  }
};

const acquireLock = async (lockPath) => {
  const startedAt = Date.now();
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });

  while (Date.now() - startedAt < LOCK_TIMEOUT_MS) {
    try {
      const handle = await fs.promises.open(lockPath, 'wx', 0o600);
      // Captured while the handle is still open: this is the identity of the
      // lock we actually took, as opposed to whatever sits at the path later.
      const held = await handle.stat();
      const release = async () => {
        await handle.close();
        // A holder that stalled past STALE_LOCK_MS has had its lock broken and
        // the path handed to somebody else. Unlinking by path would then delete
        // the new holder's lock and let a third process straight in, so release
        // removes the lock only if it is still the one this holder took.
        let current;
        try {
          current = await fs.promises.stat(lockPath);
        } catch (error) {
          if (error.code === 'ENOENT') {
            return;
          }
          throw error;
        }
        if (current.ino !== held.ino || current.mtimeMs !== held.mtimeMs) {
          return;
        }
        try {
          await fs.promises.unlink(lockPath);
        } catch (error) {
          if (error.code !== 'ENOENT') {
            throw error;
          }
        }
      };
      return { release, commitPath: commitPathFor(lockPath, held) };
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw new ZapIdempotencyError(
          'Zap idempotency lock could not be acquired',
          503,
        );
      }

      try {
        const lock = await fs.promises.stat(lockPath);
        if (
          Date.now() - lock.mtimeMs > STALE_LOCK_MS &&
          (await breakStaleLock(lockPath, lock))
        ) {
          continue;
        }
      } catch (statError) {
        if (statError.code === 'ENOENT') {
          continue;
        }
        if (statError instanceof ZapIdempotencyError) {
          throw statError;
        }
        throw new ZapIdempotencyError(
          'Zap idempotency lock could not be inspected',
          503,
        );
      }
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
        writeJsonSecure(storePath, store, { tempPath: commitPath, flag: 'wx' });
      } catch (error) {
        if (error.code === 'EEXIST' || error.code === 'ENOENT') {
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
  // The stale-lock break decides whether two processes can pay the same zap,
  // and the dangerous interleavings cannot be produced through the public API,
  // so it is reachable for tests.
  __testing: { breakStaleLock },
};
