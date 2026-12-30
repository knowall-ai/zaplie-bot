const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const {
  createZapIdempotencyStore,
  requestDigest,
  scopeDigest,
} = require('./zapIdempotencyStore');

const tempStore = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'zaps.json');
};

const readRecords = (storePath) =>
  JSON.parse(fs.readFileSync(storePath, 'utf8')).records;

const scopeFor = (key) =>
  scopeDigest({ aadObjectId: 'caller-oid', idempotencyKey: key });

const hashFor = (amount) =>
  requestDigest({ recipientUserId: 'recipient-1', amount, memo: 'thanks' });

test('only succeeded records are swept, every other state is kept', async (t) => {
  const storePath = tempStore(t, 'zaplie-zap-ttl-');
  const old = new Date(Date.now() - 90 * 86_400_000).toISOString();
  fs.writeFileSync(
    storePath,
    JSON.stringify({
      version: 1,
      records: {
        [scopeFor('old-success-000001')]: {
          requestHash: hashFor(1),
          state: 'succeeded',
          result: { payment_hash: 'p1', checking_id: 'p1' },
          createdAt: old,
          updatedAt: old,
        },
        [scopeFor('old-failed-0000001')]: {
          requestHash: hashFor(2),
          state: 'failed',
          createdAt: old,
          updatedAt: old,
        },
        // Money may still be in flight for these two, so age is irrelevant.
        [scopeFor('old-pending-000001')]: {
          requestHash: hashFor(3),
          state: 'pending',
          createdAt: old,
          updatedAt: old,
        },
        [scopeFor('old-unknown-000001')]: {
          requestHash: hashFor(4),
          state: 'outcome_unknown',
          payment: { invoiceId: 'invoice-9' },
          createdAt: old,
          updatedAt: old,
        },
      },
    }),
  );

  const store = createZapIdempotencyStore({ storePath });
  await store.begin({ scope: scopeFor('fresh-request-00001'), requestHash: hashFor(5) });

  const records = readRecords(storePath);
  assert.equal(records[scopeFor('old-success-000001')], undefined);
  // A poisoned key has to keep refusing: ageing it out would let a very
  // delayed retry pay for real.
  assert.equal(records[scopeFor('old-failed-0000001')].state, 'failed');
  assert.equal(records[scopeFor('old-pending-000001')].state, 'pending');
  assert.equal(records[scopeFor('old-unknown-000001')].state, 'outcome_unknown');
  assert.equal(records[scopeFor('fresh-request-00001')].state, 'pending');
});

test('the TTL is configurable and a recent record survives the default', async (t) => {
  const storePath = tempStore(t, 'zaplie-zap-ttl-env-');
  const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();
  const write = () =>
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        version: 1,
        records: {
          [scopeFor('ten-days-old-00001')]: {
            requestHash: hashFor(1),
            state: 'succeeded',
            result: { payment_hash: 'p1', checking_id: 'p1' },
            createdAt: tenDaysAgo,
            updatedAt: tenDaysAgo,
          },
        },
      }),
    );

  write();
  const store = createZapIdempotencyStore({ storePath });
  await store.begin({ scope: scopeFor('a-fresh-key-000001'), requestHash: hashFor(9) });
  assert.ok(readRecords(storePath)[scopeFor('ten-days-old-00001')]);

  const original = process.env.ZAP_IDEMPOTENCY_TTL_DAYS;
  t.after(() => {
    if (original === undefined) delete process.env.ZAP_IDEMPOTENCY_TTL_DAYS;
    else process.env.ZAP_IDEMPOTENCY_TTL_DAYS = original;
  });
  process.env.ZAP_IDEMPOTENCY_TTL_DAYS = '5';

  write();
  await store.begin({ scope: scopeFor('b-fresh-key-000001'), requestHash: hashFor(9) });
  assert.equal(readRecords(storePath)[scopeFor('ten-days-old-00001')], undefined);
});

test('a malformed TTL fails the request instead of sweeping the wrong records', async (t) => {
  const storePath = tempStore(t, 'zaplie-zap-ttl-bad-');
  const original = process.env.ZAP_IDEMPOTENCY_TTL_DAYS;
  t.after(() => {
    if (original === undefined) delete process.env.ZAP_IDEMPOTENCY_TTL_DAYS;
    else process.env.ZAP_IDEMPOTENCY_TTL_DAYS = original;
  });
  process.env.ZAP_IDEMPOTENCY_TTL_DAYS = 'soon';

  const store = createZapIdempotencyStore({ storePath });
  await assert.rejects(
    store.begin({ scope: scopeFor('any-key-00000001x'), requestHash: hashFor(1) }),
    (error) => error.status === 503 && /TTL_DAYS/.test(error.message),
  );
});

test('a TTL shorter than two days is refused: the bot re-asks for 24 hours', async (t) => {
  const storePath = tempStore(t, 'zaplie-zap-ttl-floor-');
  const original = process.env.ZAP_IDEMPOTENCY_TTL_DAYS;
  t.after(() => {
    if (original === undefined) delete process.env.ZAP_IDEMPOTENCY_TTL_DAYS;
    else process.env.ZAP_IDEMPOTENCY_TTL_DAYS = original;
  });
  const store = createZapIdempotencyStore({ storePath });
  for (const days of ['1', '1.5', '0.5']) {
    process.env.ZAP_IDEMPOTENCY_TTL_DAYS = days;
    await assert.rejects(
      store.begin({ scope: scopeFor('floor-key-0000001'), requestHash: hashFor(1) }),
      (error) =>
        error.status === 503 &&
        error.message ===
          'ZAP_IDEMPOTENCY_TTL_DAYS must be at least 2 days: the bot asks again about an unconfirmed zap for 24 hours',
    );
  }
  process.env.ZAP_IDEMPOTENCY_TTL_DAYS = '2';
  const started = await store.begin({ scope: scopeFor('floor-key-0000001'), requestHash: hashFor(1) });
  assert.equal(started.state, 'started');
});

test('payment identifiers recorded before paying survive a poisoned key', async (t) => {
  const storePath = tempStore(t, 'zaplie-zap-attach-');
  const store = createZapIdempotencyStore({ storePath });
  const scope = scopeFor('attach-key-0000001');
  const requestHash = hashFor(20);

  await store.begin({ scope, requestHash });
  await store.attachPayment({ scope, requestHash, invoiceId: 'invoice-7' });
  await store.fail({ scope, requestHash });

  const record = readRecords(storePath)[scope];
  assert.equal(record.state, 'failed');
  assert.equal(record.payment.invoiceId, 'invoice-7');
});

test('markOutcomeUnknown keeps both identifiers for reconciliation', async (t) => {
  const storePath = tempStore(t, 'zaplie-zap-unknown-store-');
  const store = createZapIdempotencyStore({ storePath });
  const scope = scopeFor('unknown-key-000001');
  const requestHash = hashFor(20);

  await store.begin({ scope, requestHash });
  await store.attachPayment({ scope, requestHash, invoiceId: 'invoice-8' });
  await store.markOutcomeUnknown({
    scope,
    requestHash,
    result: { payment_hash: 'hash-8', checking_id: 'hash-8' },
  });

  const record = readRecords(storePath)[scope];
  assert.equal(record.state, 'outcome_unknown');
  assert.equal(record.payment.invoiceId, 'invoice-8');
  assert.equal(record.payment.paymentHash, 'hash-8');

  // A later begin() must refuse rather than pay again.
  assert.deepEqual(await store.begin({ scope, requestHash }), {
    state: 'outcome_unknown',
    payment: { invoiceId: 'invoice-8', paymentHash: 'hash-8' },
  });
});

test('markOutcomeUnknown leaves a succeeded record as it is', async (t) => {
  const storePath = tempStore(t, 'zaplie-zap-unknown-succeeded-');
  const store = createZapIdempotencyStore({ storePath });
  const scope = scopeFor('succeeded-key-00001');
  const requestHash = hashFor(20);
  const result = { payment_hash: 'h1', checking_id: 'h1' };

  await store.begin({ scope, requestHash });
  await store.complete({ scope, requestHash, result });

  // complete() can store `succeeded` and still reject on its lock cleanup;
  // the caller then marks the outcome unknown, which must not downgrade it.
  assert.deepEqual(await store.markOutcomeUnknown({ scope, requestHash, result }), {
    state: 'succeeded',
    result,
  });
  assert.equal(readRecords(storePath)[scope].state, 'succeeded');
  assert.deepEqual(await store.begin({ scope, requestHash }), { state: 'replay', result });
});

test('a replay-only begin answers a stored key and refuses a missing one without writing or pruning', async (t) => {
  const storePath = tempStore(t, 'zaplie-replay-only-');
  let nowMs = Date.parse('2026-11-01T00:00:00Z');
  const store = createZapIdempotencyStore({ storePath, now: () => new Date(nowMs).toISOString() });
  const scope = scopeFor('replay-only-key-0001');
  const result = { payment_hash: 'ab'.repeat(32), checking_id: 'ab'.repeat(32) };

  await assert.rejects(
    store.begin({ scope, requestHash: hashFor(5), replayOnly: true }),
    (error) => error.code === 'REPLAY_UNAVAILABLE',
  );
  assert.equal(fs.existsSync(storePath), false, 'nothing is written for a refused replay');

  assert.equal((await store.begin({ scope, requestHash: hashFor(5) })).state, 'started');
  await store.complete({ scope, requestHash: hashFor(5), result });
  // Past its TTL but not pruned yet: replay-only still replays it, and never
  // prunes it (only new work prunes).
  nowMs += 40 * 86_400_000;
  assert.deepEqual(await store.begin({ scope, requestHash: hashFor(5), replayOnly: true }), { state: 'replay', result });
  assert.ok(readRecords(storePath)[scope]);
  assert.equal((await store.inspect({ scope })).state, 'succeeded');
});

// The holder overruns while still alive: while it holds the lock, another
// process, whose clock is two minutes ahead, judges that lock stale, breaks it
// and begins `key` for itself.
const beginInAnotherProcess = (storePath, key) => {
  const child = spawnSync(
    process.execPath,
    [
      '-e',
      `const realNow = Date.now;
       Date.now = () => realNow() + 120_000;
       const [modulePath, storePath, scope, requestHash] = process.argv.slice(1);
       require(modulePath).createZapIdempotencyStore({ storePath })
         .begin({ scope, requestHash })
         .then(({ state }) => process.stdout.write(state));`,
      require.resolve('./zapIdempotencyStore'),
      storePath,
      scopeFor(key),
      hashFor(5),
    ],
    { encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL' },
  );
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, 'started', child.stderr);
};

// `now()` runs under the lock, after the store was read and before the write.
const overrunningStore = (storePath, whileHeld) => {
  let overrun = true;
  return createZapIdempotencyStore({
    storePath,
    now: () => {
      if (overrun) {
        overrun = false;
        whileHeld();
      }
      return new Date().toISOString();
    },
  });
};

test('a live holder whose lock was broken cannot start the same zap a second time', async (t) => {
  const storePath = tempStore(t, 'zaplie-idem-fence-');
  const key = 'overrun-same-key-01';
  const store = overrunningStore(storePath, () => beginInAnotherProcess(storePath, key));
  await assert.rejects(
    store.begin({ scope: scopeFor(key), requestHash: hashFor(5) }),
    (error) => error.status === 503 && /lock was lost/.test(error.message),
  );
  assert.equal(readRecords(storePath)[scopeFor(key)].state, 'pending');
  assert.deepEqual(fs.readdirSync(path.dirname(storePath)), ['zaps.json']);
  assert.equal((await store.begin({ scope: scopeFor(key), requestHash: hashFor(5) })).state, 'pending');
});

test('a live holder whose lock was broken cannot erase the record of its successor', async (t) => {
  const storePath = tempStore(t, 'zaplie-idem-fence-');
  const store = overrunningStore(storePath, () => beginInAnotherProcess(storePath, 'overrun-other-key-1'));
  await assert.rejects(
    store.begin({ scope: scopeFor('overrun-own-key-01'), requestHash: hashFor(5) }),
    (error) => error.status === 503,
  );
  assert.deepEqual(Object.keys(readRecords(storePath)), [scopeFor('overrun-other-key-1')]);
});

test('a holder that stalls just before the final rename cannot finish it once its lock is broken', async (t) => {
  const storePath = tempStore(t, 'zaplie-idem-fence-');
  const key = 'overrun-in-rename-1';
  const realRename = fs.renameSync;
  t.after(() => {
    fs.renameSync = realRename;
  });
  fs.renameSync = (from, to) => {
    if (to !== storePath) return realRename(from, to);
    fs.renameSync = realRename;
    beginInAnotherProcess(storePath, key);
    return realRename(from, to);
  };
  await assert.rejects(
    createZapIdempotencyStore({ storePath }).begin({ scope: scopeFor(key), requestHash: hashFor(5) }),
    (error) => error.status === 503 && /lock was lost/.test(error.message),
  );
  assert.equal(readRecords(storePath)[scopeFor(key)].state, 'pending');
  assert.deepEqual(fs.readdirSync(path.dirname(storePath)), ['zaps.json']);
});
