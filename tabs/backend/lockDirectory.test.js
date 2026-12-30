// The lock under zapIdempotencyStore.js. The property that matters: a holder
// whose lock was broken never writes the store and never reports success,
// wherever the breaker died, and the store path is always a file or absent.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { breakStaleLock, createLockAttempt, isLockLost, tryTakeLock } = require('./lockDirectory');
const { writeJsonSecure } = require('./secureJsonStore');
const { createZapIdempotencyStore, requestDigest, scopeDigest } = require('./zapIdempotencyStore');

const STALE_MS = 60_000;

const tempDir = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaplie-lock-dir-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const age = (target, ms) => {
  const old = new Date(Date.now() - ms);
  fs.utimesSync(target, old, old);
};
const ageHolder = lockPath => {
  for (const id of fs.readdirSync(lockPath)) age(path.join(lockPath, id), 2 * STALE_MS);
};

const keyOf = key => ({
  scope: scopeDigest({ aadObjectId: 'caller-oid', idempotencyKey: key }),
  requestHash: requestDigest({ recipientUserId: 'recipient-1', amount: 5, memo: 'thanks' }),
});
const keysIn = storePath => Object.keys(JSON.parse(fs.readFileSync(storePath, 'utf8')).records);

// Begins `key` in another process whose clock is `aheadMs` ahead, so it finds
// an older lock stale. It kills itself just before its `dieAt`-th change to the
// file system (0: never). Answers whether it was killed.
const CHILD = `
  const fs = require('fs');
  const [storeModule, storePath, key, aheadMs, dieAt] = process.argv.slice(1);
  const realNow = Date.now;
  Date.now = () => realNow() + Number(aheadMs);
  let changes = 0;
  for (const name of ['mkdirSync', 'renameSync', 'rmSync', 'rmdirSync', 'unlinkSync', 'writeFileSync']) {
    const real = fs[name];
    fs[name] = (...args) => {
      changes += 1;
      if (changes === Number(dieAt)) process.kill(process.pid, 'SIGKILL');
      return real(...args);
    };
  }
  require(storeModule).createZapIdempotencyStore({ storePath })
    .begin(JSON.parse(key))
    .then(({ state }) => process.stdout.write(state));`;

const beginElsewhere = (storePath, key, { aheadMs = 2 * STALE_MS, dieAt = 0 } = {}) => {
  const child = spawnSync(
    process.execPath,
    ['-e', CHILD, require.resolve('./zapIdempotencyStore'), storePath, JSON.stringify(keyOf(key)), String(aheadMs), String(dieAt)],
    { encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL' },
  );
  assert.equal(child.error, undefined);
  if (dieAt && child.status !== 0) {
    assert.equal(child.stderr, '', 'killed, not failed');
    return { killed: true };
  }
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, 'started');
  return { killed: false };
};

const assertFileOrAbsent = (storePath, where) => {
  const stat = fs.lstatSync(storePath, { throwIfNoEntry: false });
  if (stat) assert.equal(stat.isFile(), true, `${where}: the store is a file`);
};

for (const ledger of ['present', 'absent']) {
  test(`breakers that die at any step leave a slow holder unable to write (ledger ${ledger})`, async t => {
    let killed = true;
    let refused = 0;
    let steps = 0;
    while (killed) {
      steps += 1;
      const where = `ledger ${ledger}, step ${steps}`;
      const storePath = path.join(tempDir(t), 'zaps.json');
      if (ledger === 'present') {
        await createZapIdempotencyStore({ storePath }).begin(keyOf('already-there-0001'));
      }
      const realRename = fs.renameSync;
      let brokenByThen;
      // The holder has written its commit and stalls just before the rename.
      fs.renameSync = (from, to) => {
        if (to !== storePath) return realRename(from, to);
        fs.renameSync = realRename;
        // Two breakers in a row die at the same step; the second one, later
        // still, also finds the lock of the first stale.
        killed = beginElsewhere(storePath, 'first-breaker-0001', { dieAt: steps }).killed;
        if (killed) beginElsewhere(storePath, 'second-breaker-001', { aheadMs: 4 * STALE_MS, dieAt: steps });
        brokenByThen = !fs.existsSync(from);
        assertFileOrAbsent(storePath, where);
        return realRename(from, to);
      };
      let outcome;
      try {
        outcome = (await createZapIdempotencyStore({ storePath }).begin(keyOf('slow-holder-000001'))).state;
      } catch (error) {
        assert.equal(error.status, 503, where);
        assert.match(error.message, /lock was lost/, where);
        outcome = 'refused';
      } finally {
        fs.renameSync = realRename;
      }
      assert.equal(outcome, brokenByThen ? 'refused' : 'started', where);
      if (outcome === 'refused') refused += 1;
      assertFileOrAbsent(storePath, where);

      // Whatever was left behind, the next process gets in and loses nothing.
      const before = fs.existsSync(storePath) ? keysIn(storePath) : [];
      assert.equal(before.includes(keyOf('slow-holder-000001').scope), outcome === 'started', where);
      beginElsewhere(storePath, 'after-the-crash-01', { aheadMs: 8 * STALE_MS });
      assert.deepEqual(keysIn(storePath), [...before, keyOf('after-the-crash-01').scope], where);
    }
    // The breaker's third change moves the holder out; it dies before the first
    // three in the first three rounds, and the lock is then still the holder's.
    assert.equal(refused, steps - 3);
    assert.ok(steps > 8, `covered ${steps} steps`);
  });
}

test('a holder that dies at any step leaves a lock the next process recovers', t => {
  let killed = true;
  for (let dieAt = 1; killed; dieAt += 1) {
    const storePath = path.join(tempDir(t), 'zaps.json');
    killed = beginElsewhere(storePath, 'dying-holder-00001', { aheadMs: 0, dieAt }).killed;
    assertFileOrAbsent(storePath, `step ${dieAt}`);
    const before = fs.existsSync(storePath) ? keysIn(storePath) : [];
    beginElsewhere(storePath, 'after-the-crash-01');
    assert.deepEqual(keysIn(storePath), [...before, keyOf('after-the-crash-01').scope], `step ${dieAt}`);
    assert.equal(fs.existsSync(`${storePath}.lock`), false, `step ${dieAt}`);
  }
});

test('a lock has one holder, and a release leaves nothing behind', t => {
  const dir = tempDir(t);
  const lockPath = path.join(dir, 'zaps.json.lock');
  const lock = tryTakeLock(lockPath);
  assert.equal(tryTakeLock(lockPath), null);
  assert.equal(breakStaleLock(lockPath, STALE_MS), false, 'a fresh lock is not broken');
  fs.writeFileSync(lock.commitPath, 'not renamed');
  lock.release();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a holder whose lock was broken after its first write cannot write a second time', t => {
  const dir = tempDir(t);
  const storePath = path.join(dir, 'zaps.json');
  const lockPath = `${storePath}.lock`;
  const lock = tryTakeLock(lockPath);
  writeJsonSecure(storePath, { write: 1 }, lock.commitPath);
  ageHolder(lockPath);
  assert.equal(breakStaleLock(lockPath, STALE_MS), true);
  const next = tryTakeLock(lockPath);
  assert.throws(() => writeJsonSecure(storePath, { write: 2 }, lock.commitPath), isLockLost);
  writeJsonSecure(storePath, { write: 3 }, next.commitPath);
  assert.throws(() => writeJsonSecure(storePath, { write: 4 }, lock.commitPath), isLockLost);
  next.release();
  assert.deepEqual(JSON.parse(fs.readFileSync(storePath, 'utf8')), { write: 3 });
  assert.deepEqual(fs.readdirSync(dir), ['zaps.json']);
});

// Stalls the first take between making the lock and moving in, for as long as
// `meanwhile` runs, and answers what that take returned.
const stallBeforeMovingIn = (t, lockPath, meanwhile) => {
  const realMkdir = fs.mkdirSync;
  t.after(() => {
    fs.mkdirSync = realMkdir;
  });
  fs.mkdirSync = (target, ...rest) => {
    if (path.dirname(target) === lockPath) {
      fs.mkdirSync = realMkdir;
      meanwhile();
    }
    return realMkdir(target, ...rest);
  };
  return tryTakeLock(lockPath);
};

test('a process that stalls before moving in does not hold the lock somebody else took', t => {
  const dir = tempDir(t);
  const lockPath = path.join(dir, 'zaps.json.lock');
  let live;
  const stalled = stallBeforeMovingIn(t, lockPath, () => {
    assert.equal(breakStaleLock(lockPath, STALE_MS), false, 'a new empty lock is left alone');
    age(lockPath, 2_000);
    assert.equal(breakStaleLock(lockPath, STALE_MS), true);
    live = tryTakeLock(lockPath);
  });
  assert.ok(live);
  assert.equal(stalled, null);
  fs.writeFileSync(live.commitPath, 'still held');
  assert.equal(fs.readdirSync(lockPath).length, 1, 'only the holder is in it');
  live.release();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('of two processes that stall before moving in, at most one holds the lock', t => {
  const dir = tempDir(t);
  const lockPath = path.join(dir, 'zaps.json.lock');
  let first;
  const second = stallBeforeMovingIn(t, lockPath, () => {
    fs.rmdirSync(lockPath);
    first = stallBeforeMovingIn(t, lockPath, () => {});
  });
  assert.ok(first);
  assert.equal(second, null);
  first.release();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a break only ever hits the holder it judged stale', t => {
  // Another breaker is faster: it breaks the same lock and takes the path
  // between this breaker's check and its rename.
  const dir = tempDir(t);
  const lockPath = path.join(dir, 'zaps.json.lock');
  const slow = tryTakeLock(lockPath);
  ageHolder(lockPath);
  const realRename = fs.renameSync;
  t.after(() => {
    fs.renameSync = realRename;
  });
  let live;
  fs.renameSync = (from, to) => {
    fs.renameSync = realRename;
    assert.equal(breakStaleLock(lockPath, STALE_MS), true);
    live = tryTakeLock(lockPath);
    return realRename(from, to);
  };
  assert.equal(breakStaleLock(lockPath, STALE_MS), true);
  fs.writeFileSync(live.commitPath, 'still held');
  assert.equal(tryTakeLock(lockPath), null);
  assert.throws(() => fs.writeFileSync(slow.commitPath, 'x'), isLockLost);

  // Nor does the slow holder's release touch the live lock.
  slow.release();
  assert.equal(fs.readFileSync(live.commitPath, 'utf8'), 'still held');
  live.release();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a lock file from an earlier version is waited for, then broken once stale', t => {
  const dir = tempDir(t);
  const lockPath = path.join(dir, 'zaps.json.lock');
  fs.writeFileSync(lockPath, '');
  assert.equal(tryTakeLock(lockPath), null);
  assert.equal(breakStaleLock(lockPath, STALE_MS), false);
  assert.equal(fs.existsSync(lockPath), true);
  age(lockPath, 2 * STALE_MS);
  assert.equal(breakStaleLock(lockPath, STALE_MS), true);
  const lock = tryTakeLock(lockPath);
  assert.ok(lock);
  lock.release();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('breaking a lock file from an earlier version never removes a lock taken meanwhile', t => {
  const lockPath = path.join(tempDir(t), 'zaps.json.lock');
  fs.writeFileSync(lockPath, '');
  age(lockPath, 2 * STALE_MS);
  const realUnlink = fs.unlinkSync;
  t.after(() => {
    fs.unlinkSync = realUnlink;
  });
  let live;
  fs.unlinkSync = target => {
    fs.unlinkSync = realUnlink;
    realUnlink(target);
    live = tryTakeLock(lockPath);
    return realUnlink(target);
  };
  assert.equal(breakStaleLock(lockPath, STALE_MS), false);
  fs.writeFileSync(live.commitPath, 'still held');
});

// Makes the lock itself impossible to create, `times` times.
const denyLock = (t, lockPath, times) => {
  const realMkdir = fs.mkdirSync;
  const denied = { count: 0 };
  t.after(() => {
    fs.mkdirSync = realMkdir;
  });
  fs.mkdirSync = (target, ...rest) => {
    if (target === lockPath && denied.count < times) {
      denied.count += 1;
      throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
    }
    return realMkdir(target, ...rest);
  };
  return denied;
};

test('a lock that cannot be made is an error after five tries, a short refusal is not', t => {
  const lockPath = path.join(tempDir(t), 'zaps.json.lock');
  const short = denyLock(t, lockPath, 4);
  const attempt = createLockAttempt(lockPath, STALE_MS);
  for (let i = 0; i < 4; i += 1) assert.deepEqual(attempt(), { lock: null, denied: true });
  const { lock } = attempt();
  assert.ok(lock);
  assert.equal(short.count, 4, 'one try per call: the caller waits in between');
  lock.release();

  denyLock(t, lockPath, Infinity);
  const refused = createLockAttempt(lockPath, STALE_MS);
  for (let i = 0; i < 4; i += 1) assert.equal(refused().denied, true);
  assert.throws(refused, { code: 'EPERM' });
});

test('waiting for a live lock keeps the event loop free', async t => {
  const storePath = path.join(tempDir(t), 'zaps.json');
  const lock = tryTakeLock(`${storePath}.lock`);
  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
    if (ticks === 10) lock.release();
  }, 10);
  t.after(() => clearInterval(timer));
  assert.equal((await createZapIdempotencyStore({ storePath }).begin(keyOf('waits-its-turn-0001'))).state, 'started');
  assert.ok(ticks >= 10);
});

const cannotDeny = process.platform === 'win32' || process.getuid() === 0;

test('an unwritable data directory fails soon, says so and keeps the event loop free', { skip: cannotDeny }, async t => {
  const dir = tempDir(t);
  fs.chmodSync(dir, 0o555);
  t.after(() => fs.chmodSync(dir, 0o700));
  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
  }, 5);
  t.after(() => clearInterval(timer));
  const startedAt = Date.now();
  await assert.rejects(
    createZapIdempotencyStore({ storePath: path.join(dir, 'zaps.json') }).begin(keyOf('unwritable-dir-0001')),
    error => error.status === 503 && /could not be acquired/.test(error.message),
  );
  assert.ok(Date.now() - startedAt < 2_000, 'long before the five-second lock timeout');
  assert.ok(ticks >= 2, `the event loop ran ${ticks} times meanwhile`);
});

test('six processes on one crash-left lock lose no record', async t => {
  const { spawn } = require('node:child_process');
  const storePath = path.join(tempDir(t), 'zaps.json');
  tryTakeLock(`${storePath}.lock`);
  ageHolder(`${storePath}.lock`);
  const script = `
    const { createZapIdempotencyStore, scopeDigest, requestDigest } = require(process.argv[1]);
    const store = createZapIdempotencyStore({ storePath: process.argv[2] });
    const requestHash = requestDigest({ recipientUserId: 'r', amount: 1, memo: '' });
    (async () => {
      for (let i = 0; i < 10; i += 1) {
        const scope = scopeDigest({ aadObjectId: process.argv[3], idempotencyKey: 'key-' + i });
        for (;;) {
          try { await store.begin({ scope, requestHash }); break; } catch (error) { if (!/timed out/.test(error.message)) throw error; }
        }
      }
    })();`;
  await Promise.all(
    Array.from({ length: 6 }, (_, n) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', script, require.resolve('./zapIdempotencyStore'), storePath, `p${n}`], {
          stdio: ['ignore', 'ignore', 'pipe'],
          timeout: 60_000,
          killSignal: 'SIGKILL',
        });
        let stderr = '';
        child.stderr.on('data', chunk => {
          stderr += chunk;
        });
        child.on('error', reject);
        child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`exit ${code}: ${stderr}`))));
      }),
    ),
  );
  assert.equal(keysIn(storePath).length, 60);
  assert.deepEqual(fs.readdirSync(path.dirname(storePath)), ['zaps.json']);
});
