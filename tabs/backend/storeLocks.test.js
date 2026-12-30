// people.json and zap-records.json are written under a lock file, so two
// backend processes on one ZAPLIE_DATA_DIR (a restart or deploy overlap) do
// not lose each other's writes (issue 570).
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { createKeyCipher } = require('./keyCipher');
const { createPeopleStore } = require('./peopleStore');
const { createWalletDirectory } = require('./walletDirectory');
const { createZapRecordStore } = require('./zapRecordStore');
const { withFileLockSync } = require('./secureJsonStore');
const { createFakeNwc, nwcUrlFor } = require('./testSupport/fakeNwc');

const PER_PROCESS = 150;
const OID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const ENV = { LNBITS_URL: 'https://bank.example' };

const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaplie-locks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const cipher = () => createKeyCipher({ keyProvider: () => Buffer.alloc(32, 7) });

// Runs `script` in a child Node process with `args`; resolves on exit 0.
const runChild = (script, args) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve(stdout.trim()) : reject(new Error(`child exited ${code}: ${stderr}`))));
  });

// A lock or reservation file a crashed process left `ageMs` ago.
const plantStale = (lockPath, ageMs) => {
  fs.writeFileSync(lockPath, '');
  const old = new Date(Date.now() - ageMs);
  fs.utimesSync(lockPath, old, old);
};

test('two processes recording zaps on one file keep every record', async (t) => {
  const filePath = path.join(tempDir(t), 'zap-records.json');
  const script = `
    const { createZapRecordStore } = require(${JSON.stringify(path.join(__dirname, 'zapRecordStore'))});
    const [filePath, tag, count] = process.argv.slice(1);
    const store = createZapRecordStore({ filePath });
    for (let i = 0; i < Number(count); i += 1) {
      const hash = require('crypto').createHash('sha256').update(tag + ':' + i).digest('hex');
      store.record({ paymentHash: hash, amountSats: 1, memo: tag, from: { oid: 'a' }, to: { oid: 'b' } });
    }`;
  await Promise.all([runChild(script, [filePath, 'one', PER_PROCESS]), runChild(script, [filePath, 'two', PER_PROCESS])]);
  const records = createZapRecordStore({ filePath }).list();
  assert.equal(records.length, PER_PROCESS * 2);
  assert.equal(fs.existsSync(`${filePath}.lock`), false);
});

test('two processes updating people on one file keep every person', async (t) => {
  const filePath = path.join(tempDir(t), 'people.json');
  const script = `
    const { createKeyCipher } = require(${JSON.stringify(path.join(__dirname, 'keyCipher'))});
    const { createPeopleStore } = require(${JSON.stringify(path.join(__dirname, 'peopleStore'))});
    const [filePath, tag, count] = process.argv.slice(1);
    const store = createPeopleStore({ filePath, cipher: createKeyCipher({ keyProvider: () => Buffer.alloc(32, 7) }) });
    for (let i = 0; i < Number(count); i += 1) {
      store.upsertProfile({ oid: require('crypto').randomUUID(), displayName: tag + ' ' + i });
    }`;
  await Promise.all([runChild(script, [filePath, 'one', PER_PROCESS]), runChild(script, [filePath, 'two', PER_PROCESS])]);
  const people = createPeopleStore({ filePath, cipher: cipher() }).list();
  assert.equal(people.length, PER_PROCESS * 2);
});

test('a lock left by a crashed writer is broken once it is stale', (t) => {
  const filePath = path.join(tempDir(t), 'zap-records.json');
  const lockPath = `${filePath}.lock`;
  fs.writeFileSync(lockPath, '');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lockPath, old, old);
  const store = createZapRecordStore({ filePath });
  store.record({ paymentHash: 'ab'.repeat(32), amountSats: 1, from: { oid: 'a' }, to: { oid: 'b' } });
  assert.equal(store.list().length, 1);
  assert.equal(fs.existsSync(lockPath), false);
});

test('a lock that is held and fresh makes the writer give up with a 503, writing nothing', (t) => {
  const filePath = path.join(tempDir(t), 'zap-records.json');
  fs.writeFileSync(`${filePath}.lock`, '');
  const store = createZapRecordStore({ filePath });
  const started = Date.now();
  assert.throws(
    () => store.record({ paymentHash: 'ab'.repeat(32), amountSats: 1, from: { oid: 'a' }, to: { oid: 'b' } }),
    (error) => error.status === 503,
  );
  assert.ok(Date.now() - started >= 1_900);
  assert.equal(fs.existsSync(filePath), false);
});

test('the lock is released when the change throws, and a nested take does not wait on itself', (t) => {
  const filePath = path.join(tempDir(t), 'store.json');
  assert.throws(() => withFileLockSync(filePath, () => {
    throw new Error('boom');
  }), /boom/);
  assert.equal(fs.existsSync(`${filePath}.lock`), false);
  assert.equal(withFileLockSync(filePath, () => withFileLockSync(filePath, () => 'inner')), 'inner');
  assert.equal(fs.existsSync(`${filePath}.lock`), false);
});

test('one person is provisioned by one backend at a time, across directories on one store file', async (t) => {
  const filePath = path.join(tempDir(t), 'people.json');
  // Two directories, each with its own store object, stand in for two
  // processes: neither sees the other's in-process reservation.
  const backend = () => {
    const fake = createFakeNwc({ env: ENV });
    fake.add(nwcUrlFor(1));
    const store = createPeopleStore({ filePath, cipher: cipher() });
    const directory = createWalletDirectory({
      store,
      env: ENV,
      nwc: fake.factory,
      resolvePayRequest: async (address) => ({ address }),
    });
    return { directory, store };
  };
  const a = backend();
  const b = backend();
  let finish;
  const made = { nwcUrl: nwcUrlFor(1), lightningAddress: 'zaplie-a@bank.example' };
  const held = {
    id: 'fake',
    provisionAllowance: () =>
      new Promise((resolve) => {
        finish = () => resolve(made);
      }),
  };
  let calls = 0;
  const quick = {
    id: 'fake',
    provisionAllowance: async () => {
      calls += 1;
      return made;
    },
  };
  const request = (side, provisioner) =>
    side.directory.provisionPeople({ provisioner, people: [{ oid: OID, displayName: 'Ada' }], budgetSats: 1000, refreshSeconds: 604800 });

  const first = request(a, held);
  const [second] = await request(b, quick);
  assert.equal(second.status, 'failed');
  assert.match(second.message, /being provisioned by another request/);
  assert.equal(calls, 0);

  finish();
  const [done] = await first;
  assert.equal(done.status, 'provisioned');
  // The reservation is gone: the next request sees the link, not a reservation.
  const [again] = await request(b, quick);
  assert.equal(again.status, 'already-linked');
  assert.equal(fs.readdirSync(path.dirname(filePath)).filter((name) => name.endsWith('.lock')).length, 0);
});

// Review of https://github.com/knowall-ai/zaplie-bot/pull/624: a crash-left lock met by
// several writers at once let two of them in (lost records, a reservation granted twice).
test('a crash-left lock met by six writers at once loses no record', async (t) => {
  const script = `
    const { createZapRecordStore } = require(${JSON.stringify(path.join(__dirname, 'zapRecordStore'))});
    const [filePath, tag, count, at] = process.argv.slice(1);
    const store = createZapRecordStore({ filePath });
    while (Date.now() < Number(at)) {}
    for (let i = 0; i < Number(count); i += 1) {
      const hash = require('crypto').createHash('sha256').update(tag + ':' + i).digest('hex');
      for (;;) {
        try {
          store.record({ paymentHash: hash, amountSats: 1, memo: tag, from: { oid: 'a' }, to: { oid: 'b' } });
          break;
        } catch (error) {
          if (error.status !== 503) throw error;
        }
      }
    }`;
  for (let round = 0; round < 6; round += 1) {
    const dir = tempDir(t);
    const filePath = path.join(dir, 'zap-records.json');
    plantStale(`${filePath}.lock`, 60_000);
    const at = String(Date.now() + 300);
    await Promise.all(Array.from({ length: 6 }, (_, i) => runChild(script, [filePath, `p${i}`, 20, at])));
    assert.equal(createZapRecordStore({ filePath }).list().length, 120, `round ${round}`);
    assert.deepEqual(fs.readdirSync(dir), ['zap-records.json'], `round ${round}: no lock, marker or moved file left`);
  }
});

test('a crash-left provisioning reservation raced by six processes goes to exactly one', async (t) => {
  const script = `
    const { createKeyCipher } = require(${JSON.stringify(path.join(__dirname, 'keyCipher'))});
    const { createPeopleStore } = require(${JSON.stringify(path.join(__dirname, 'peopleStore'))});
    const [filePath, at] = process.argv.slice(1);
    const store = createPeopleStore({ filePath, cipher: createKeyCipher({ keyProvider: () => Buffer.alloc(32, 7) }) });
    while (Date.now() < Number(at)) {}
    const release = store.reserveProvisioning(${JSON.stringify(OID)});
    console.log(release ? 'won' : 'lost');
    if (release) setTimeout(() => {}, 400);`;
  for (let round = 0; round < 10; round += 1) {
    const filePath = path.join(tempDir(t), 'people.json');
    plantStale(`${filePath}.provision-${OID}.lock`, 11 * 60_000);
    const at = String(Date.now() + 300);
    const outcomes = await Promise.all(Array.from({ length: 6 }, () => runChild(script, [filePath, at])));
    assert.equal(outcomes.filter((outcome) => outcome === 'won').length, 1, `round ${round}: ${outcomes.join(',')}`);
  }
});

// A holder that overruns while still alive: while it holds the lock, `script`
// runs to the end in another process, whose clock is two minutes ahead. That
// process judges the lock stale, breaks it and writes the file itself.
const runWhileHeld = (script, args) => {
  const child = spawnSync(
    process.execPath,
    ['-e', `const realNow = Date.now; Date.now = () => realNow() + 120_000;${script}`, ...args],
    { encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL' },
  );
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, child.stderr);
};

const recordInAnotherProcess = (filePath) =>
  runWhileHeld(
    `require(${JSON.stringify(path.join(__dirname, 'zapRecordStore'))})
      .createZapRecordStore({ filePath: process.argv[1] })
      .record({ paymentHash: 'cd'.repeat(32), amountSats: 2, from: { oid: 'a' }, to: { oid: 'b' } });`,
    [filePath],
  );

const lockLost = (error) => error.status === 503 && /lost before the write/.test(error.message);

test('a live writer whose lock was broken cannot erase the zap record of its successor', (t) => {
  const filePath = path.join(tempDir(t), 'zap-records.json');
  // now() runs under the lock, after the file was read and before the write.
  const store = createZapRecordStore({
    filePath,
    now: () => {
      recordInAnotherProcess(filePath);
      return Date.now();
    },
  });
  assert.throws(
    () => store.record({ paymentHash: 'ab'.repeat(32), amountSats: 1, from: { oid: 'a' }, to: { oid: 'b' } }),
    lockLost,
  );
  assert.deepEqual(store.list().map((entry) => entry.paymentHash), ['cd'.repeat(32)]);
});

test('a live writer whose lock was broken cannot erase the person its successor added', (t) => {
  const filePath = path.join(tempDir(t), 'people.json');
  let overrun = true;
  const store = createPeopleStore({
    filePath,
    cipher: cipher(),
    now: () => {
      if (overrun) {
        overrun = false;
        runWhileHeld(
          `const { createKeyCipher } = require(${JSON.stringify(path.join(__dirname, 'keyCipher'))});
           require(${JSON.stringify(path.join(__dirname, 'peopleStore'))})
             .createPeopleStore({ filePath: process.argv[1], cipher: createKeyCipher({ keyProvider: () => Buffer.alloc(32, 7) }) })
             .upsertProfile({ oid: process.argv[2], displayName: 'Ada' });`,
          [filePath, OID],
        );
      }
      return new Date().toISOString();
    },
  });
  assert.throws(() => store.upsertProfile({ oid: crypto.randomUUID(), displayName: 'Grace' }), lockLost);
  assert.deepEqual(store.list().map((person) => person.displayName), ['Ada']);
});

test('a writer that stalls just before the final rename cannot finish it once its lock is broken', (t) => {
  const filePath = path.join(tempDir(t), 'zap-records.json');
  const realRename = fs.renameSync;
  t.after(() => {
    fs.renameSync = realRename;
  });
  fs.renameSync = (from, to) => {
    fs.renameSync = realRename;
    recordInAnotherProcess(filePath);
    return realRename(from, to);
  };
  const store = createZapRecordStore({ filePath });
  assert.throws(
    () => store.record({ paymentHash: 'ab'.repeat(32), amountSats: 1, from: { oid: 'a' }, to: { oid: 'b' } }),
    lockLost,
  );
  assert.deepEqual(store.list().map((entry) => entry.paymentHash), ['cd'.repeat(32)]);
});
