// GET /readyz through the real app, over real stores in a temporary directory.
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaplie-readiness-'));
const RIGHT_KEY = 'a'.repeat(64);
process.env.ZAPLIE_DATA_DIR = dir;
process.env.ZAPLIE_STORE_KEY = RIGHT_KEY;
process.env.TAB_BACKEND_TOKEN = 'test-internal-token';
process.env.AAD_TENANT_ID = 'test-tenant';
process.env.AAD_CLIENT_ID = 'test-client';

const assert = require('node:assert/strict');
const { after, before, beforeEach, test } = require('node:test');
const { peopleStore, resetPeopleStoreForTests } = require('./peopleStore');
const { resetZapRecordsForTests, zapRecords } = require('./zapRecordStore');
const { createReadinessCheck } = require('./readiness');
const app = require('./server');

const OID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const NWC = `nostr+walletconnect://${'b'.repeat(64)}?relay=wss://bank.example/relay&secret=${'c'.repeat(64)}`;
const PEOPLE = path.join(dir, 'people.json');
const RECORDS = path.join(dir, 'zap-records.json');

let server;
let base;
const logged = [];
const realError = console.error;

before(async () => {
  console.error = (...args) => logged.push(args.join(' '));
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  console.error = realError;
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

// The stores keep the key they first opened with, as a process does until it
// restarts.
const restartWith = (key) => {
  if (key === undefined) delete process.env.ZAPLIE_STORE_KEY;
  else process.env.ZAPLIE_STORE_KEY = key;
  resetPeopleStoreForTests();
  resetZapRecordsForTests();
};

beforeEach(() => {
  delete process.env.NODE_ENV;
  restartWith(RIGHT_KEY);
  fs.rmSync(PEOPLE, { force: true });
  fs.rmSync(RECORDS, { force: true });
  peopleStore().upsertProfile({ oid: OID, displayName: 'Ada Example', email: 'ada@example.test' });
  peopleStore().setAllowanceWallet(OID, {
    walletId: 'nwc_1',
    nwc: NWC,
    lightningAddress: 'zaplie-0f8f@bank.example',
    source: 'operator',
  });
  zapRecords().record({
    paymentHash: 'd'.repeat(64),
    amountSats: 21,
    memo: 'thanks for the review',
    from: { oid: OID, displayName: 'Ada Example' },
    to: { oid: OID, displayName: 'Ada Example' },
  });
  logged.length = 0;
});

const readyz = async () => {
  const res = await fetch(`${base}/readyz`);
  return { status: res.status, body: await res.text(), cache: res.headers.get('cache-control') };
};

const NOT_READY = { status: 503, body: '{"status":"not ready"}', cache: 'no-store' };

test('200 with the key the stores were written with, and nothing from them in the body', async () => {
  assert.deepEqual(await readyz(), { status: 200, body: '{"status":"ready"}', cache: 'no-store' });
  assert.deepEqual(logged, []);
});

test('200 on a new install, before either store exists', async () => {
  fs.rmSync(PEOPLE);
  fs.rmSync(RECORDS);
  assert.equal((await readyz()).status, 200);
});

test('503 with another key, while /healthz stays 200', async () => {
  restartWith('e'.repeat(64));
  assert.deepEqual(await readyz(), NOT_READY);
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
});

test('503 with a malformed key, and without one in a deployed backend, even with nobody linked', async () => {
  fs.rmSync(PEOPLE);
  restartWith('not-hex');
  assert.deepEqual(await readyz(), NOT_READY);
  process.env.NODE_ENV = 'production';
  restartWith(undefined);
  assert.deepEqual(await readyz(), NOT_READY);
});

test('503 when the zap records do not read, and the log does not quote the file', async () => {
  fs.writeFileSync(RECORDS, 'Ada Example sent 21 sats');
  assert.deepEqual(await readyz(), NOT_READY);
  assert.deepEqual(logged, ['Zaplie is not ready. zap records: unreadable or malformed']);
});

test('the log names the store and the key variable, never a value', async () => {
  restartWith('e'.repeat(64));
  await readyz();
  assert.equal(logged.length, 1);
  assert.match(logged[0], /people directory: .*ZAPLIE_STORE_KEY/);
  assert.doesNotMatch(logged[0], /Ada|bank\.example|e{64}|enc:v1/);
});

test('a problem is logged when it appears, not on every check', () => {
  const lines = [];
  let broken = true;
  const check = createReadinessCheck({
    checks: [
      [
        'store',
        () => {
          if (broken) throw new Error('secret detail');
        },
      ],
    ],
    log: (line) => lines.push(line),
  });
  assert.equal(check(), false);
  assert.equal(check(), false);
  assert.equal(lines.length, 1);
  broken = false;
  assert.equal(check(), true);
  broken = true;
  assert.equal(check(), false);
  assert.deepEqual(lines, Array(2).fill('Zaplie is not ready. store: unreadable or malformed'));
});
