// people.json and zap-records.json are written under a lock file, so two
// backend processes on one ZAPLIE_DATA_DIR (a restart or deploy overlap) do
// not lose each other's writes (issue 570).
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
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
    const child = spawn(process.execPath, ['-e', script, ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`child exited ${code}: ${stderr}`))));
  });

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
