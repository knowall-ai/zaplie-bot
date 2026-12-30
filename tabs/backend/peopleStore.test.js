const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { createKeyCipher } = require('./keyCipher');
const { createPeopleStore, normalizeOid, toPublicPerson } = require('./peopleStore');

const OID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const NWC = `nostr+walletconnect://${'b'.repeat(64)}?relay=wss://bank.example/nostrclient/api/v1/relay&secret=${'c'.repeat(64)}`;
const keyOf = (hex) => () => Buffer.from(hex.repeat(64).slice(0, 64), 'hex');

const tempStore = (t, keyHex = 'c') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaplie-people-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'people.json');
  return {
    filePath,
    store: createPeopleStore({ filePath, cipher: createKeyCipher({ keyProvider: keyOf(keyHex) }) }),
  };
};

test('the NWC connection string is encrypted on disk and decrypted on read', (t) => {
  const { filePath, store } = tempStore(t);
  store.upsertProfile({ oid: OID.toUpperCase(), displayName: 'Ada' });
  store.setAllowanceWallet(OID, { walletId: 'nwc_1', nwc: NWC, lightningAddress: 'zaplie-0f8f@bank.example', source: 'operator' });
  store.setReceiveTarget(OID, { lightningAddress: 'ada@bank.example' });

  const raw = fs.readFileSync(filePath, 'utf8');
  assert.equal(raw.includes('c'.repeat(64)), false);
  assert.equal(raw.includes('nostr+walletconnect'), false);
  assert.match(raw, /enc:v1:/);

  const person = store.get(OID);
  assert.equal(person.oid, OID);
  assert.equal(person.allowance.nwc, NWC);
  assert.equal(store.findByAllowanceAddress('zaplie-0f8f@bank.example').oid, OID);
  assert.equal(person.receive.lightningAddress, 'ada@bank.example');
});

test('the store opened with another key refuses to hand out keys', (t) => {
  const { filePath, store } = tempStore(t);
  store.upsertProfile({ oid: OID });
  store.setAllowanceWallet(OID, { walletId: 'nwc_1', nwc: NWC, source: 'operator' });
  const wrong = createPeopleStore({ filePath, cipher: createKeyCipher({ keyProvider: keyOf('d') }) });
  assert.throws(() => wrong.get(OID), /could not be decrypted/);
});

test('a plaintext connection string written by hand is refused, not used', (t) => {
  const { filePath, store } = tempStore(t);
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      version: 1,
      people: { [OID]: { oid: OID, allowance: { walletId: 'nwc_1', nwc: NWC } } },
    }),
  );
  assert.throws(() => store.get(OID), /not encrypted/);
});

test('an unreadable store is an error, never an empty directory', (t) => {
  const { filePath, store } = tempStore(t);
  fs.writeFileSync(filePath, '{ not json');
  assert.throws(() => store.list(), /unreadable/);
});

test('an unchanged profile is not rewritten on every turn', (t) => {
  const { filePath, store } = tempStore(t);
  store.upsertProfile({ oid: OID, displayName: 'Ada', email: 'ada@example.test' });
  const before = fs.statSync(filePath).mtimeMs;
  fs.utimesSync(filePath, new Date(0), new Date(0));
  store.upsertProfile({ oid: OID, displayName: 'Ada', email: 'ada@example.test' });
  assert.equal(fs.statSync(filePath).mtimeMs, 0);
  store.upsertProfile({ oid: OID, displayName: 'Ada L.' });
  assert.notEqual(fs.statSync(filePath).mtimeMs, 0);
  assert.equal(store.get(OID).email, 'ada@example.test');
  assert.ok(before > 0);
});

test('only Entra object ids are accepted as people', (t) => {
  const { store } = tempStore(t);
  assert.equal(normalizeOid('../etc'), null);
  assert.equal(normalizeOid(OID.toUpperCase()), OID);
  assert.throws(() => store.upsertProfile({ oid: 'user-1' }), (error) => error.status === 400);
  assert.equal(store.get('user-1'), null);
});

test('the public projection carries no connection string', (t) => {
  const { store } = tempStore(t);
  store.upsertProfile({ oid: OID, displayName: 'Ada' });
  store.setAllowanceWallet(OID, { walletId: 'nwc_1', nwc: NWC, lightningAddress: 'zaplie-0f8f@bank.example', source: 'operator' });
  store.setReceiveTarget(OID, { lightningAddress: 'ada@bank.example' });
  const projected = toPublicPerson(store.get(OID));
  assert.deepEqual(projected, {
    oid: OID,
    displayName: 'Ada',
    email: '',
    allowanceWalletId: 'nwc_1',
    allowanceSource: 'operator',
    allowanceLightningAddress: 'zaplie-0f8f@bank.example',
    receive: { lightningAddress: 'ada@bank.example' },
  });
  assert.equal(JSON.stringify(projected).includes('c'.repeat(64)), false);
});

test('removing a person deletes their record and leaves a tombstone; nothing else changes', (t) => {
  const OTHER = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
  const { filePath, store } = tempStore(t);
  store.upsertProfile({ oid: OID, displayName: 'Ada' });
  store.setAllowanceWallet(OID, { walletId: 'nwc_1', nwc: NWC, lightningAddress: 'zaplie-0f8f@bank.example', source: 'operator' });
  store.upsertProfile({ oid: OTHER, displayName: 'Bea' });
  const sealed = JSON.parse(fs.readFileSync(filePath, 'utf8')).people[OID].allowance.nwc;

  store.remove(OID.toUpperCase(), { by: 'admin-oid' });

  const raw = fs.readFileSync(filePath, 'utf8');
  assert.equal(raw.includes(sealed), false, 'the sealed NWC string is gone from the file');
  assert.equal(store.get(OID), null);
  assert.equal(store.isRemoved(OID), true);
  assert.equal(store.isRemoved(OTHER), false);
  assert.deepEqual(store.removedOids(), [OID]);
  assert.equal(JSON.parse(raw).removed[OID].by, 'admin-oid');
  // Removing one person proves only that they left: the list is not complete.
  assert.equal(store.isComplete(), false);
  assert.equal(store.get(OTHER).displayName, 'Bea');
  assert.throws(() => store.remove(OID), (error) => error.status === 404);
  assert.throws(() => store.remove('user-1'), (error) => error.status === 400);

  store.restore(OID);
  assert.equal(store.isRemoved(OID), false);
  assert.deepEqual(store.removedOids(), []);
});

test('removedAt names which removal is in force', (t) => {
  const OTHER = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaplie-people-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let tick = 0;
  const store = createPeopleStore({
    filePath: path.join(dir, 'people.json'),
    cipher: createKeyCipher({ keyProvider: keyOf('c') }),
    now: () => new Date(Date.UTC(2026, 0, 1) + tick++).toISOString(),
  });
  assert.equal(store.removedAt(OID), null, 'no store yet');
  store.upsertProfile({ oid: OID, displayName: 'Ada' });
  store.upsertProfile({ oid: OTHER, displayName: 'Bea' });
  assert.equal(store.removedAt(OID), null, 'listed');
  assert.equal(store.removedAt('7c9e6679-7425-40de-944b-e07fc1f90ae8'), null, 'unknown');
  assert.equal(store.removedAt('user-1'), null, 'not an object id');

  store.remove(OID, { by: 'admin-oid' });
  const first = store.removedAt(OID.toUpperCase());
  assert.equal(typeof first, 'string');
  assert.equal(first, JSON.parse(fs.readFileSync(path.join(dir, 'people.json'), 'utf8')).removed[OID].at);
  assert.equal(store.removedAt(OTHER), null);

  store.restore(OID);
  assert.equal(store.removedAt(OID), null);

  store.upsertProfile({ oid: OID, displayName: 'Ada' });
  store.remove(OID, { by: 'admin-oid' });
  const second = store.removedAt(OID);
  assert.equal(typeof second, 'string');
  assert.notEqual(second, first);
});

test('removalId tells two removals apart on a stopped clock', (t) => {
  const AT = '2026-01-01T00:00:00.000Z';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaplie-people-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'people.json');
  const store = createPeopleStore({ filePath, cipher: createKeyCipher({ keyProvider: keyOf('c') }), now: () => AT });
  store.upsertProfile({ oid: OID, displayName: 'Ada' });
  assert.equal(store.removalId('7c9e6679-7425-40de-944b-e07fc1f90ae8'), null, 'unknown');
  assert.equal(store.removalId(OID), null, 'listed');

  store.remove(OID, { by: 'admin-oid' });
  const first = store.removalId(OID);
  assert.equal(typeof first, 'string');
  assert.ok(first.length > 0);
  assert.equal(store.removalId(OID.toUpperCase()), first, 'the same removal reads the same');

  store.restore(OID);
  assert.equal(store.removalId(OID), null);

  store.upsertProfile({ oid: OID, displayName: 'Ada' });
  store.remove(OID, { by: 'admin-oid' });
  const second = store.removalId(OID);
  assert.equal(typeof second, 'string');
  assert.notEqual(second, first);
  assert.equal(store.removedAt(OID), AT);

  // A tombstone written before tombstones had ids is told apart by its time.
  fs.writeFileSync(filePath, JSON.stringify({ version: 1, people: {}, removed: { [OID]: { at: AT, by: null } } }));
  assert.equal(store.removalId(OID), AT);
});

test('a malformed tombstone list is refused like any malformed store', (t) => {
  const { filePath, store } = tempStore(t);
  fs.writeFileSync(filePath, JSON.stringify({ version: 1, people: {}, removed: [OID] }));
  assert.throws(() => store.list(), /malformed/);
});

test('an Allowance wallet set only if unset refuses to overwrite a newer link', (t) => {
  const { store } = tempStore(t);
  store.upsertProfile({ oid: OID });
  store.setAllowanceWallet(OID, { walletId: 'nwc_b', nwc: NWC, source: 'operator' }, { onlyIfUnset: true });
  assert.throws(
    () => store.setAllowanceWallet(OID, { walletId: 'nwc_c', nwc: NWC, source: 'operator' }, { onlyIfUnset: true }),
    (error) => error.status === 409,
  );
  assert.equal(store.get(OID).allowance.walletId, 'nwc_b');
});

test('an unknown wallet-link option is refused before anything is written', (t) => {
  const { store } = tempStore(t);
  store.upsertProfile({ oid: OID });
  store.setAllowanceWallet(OID, { walletId: 'nwc_b', nwc: NWC, source: 'operator' });
  // A misspelt guard must never read as "replace".
  assert.throws(
    () => store.setAllowanceWallet(OID, { walletId: 'nwc_c', nwc: NWC, source: 'operator' }, { onlyIfUnSet: true }),
    (error) => error.status === 400 && /unknown wallet-link option/.test(error.message),
  );
  assert.equal(store.get(OID).allowance.walletId, 'nwc_b');
  assert.throws(
    () => store.setAllowanceWallet(OID, { walletId: 'nwc_c', nwc: NWC, source: 'operator' }, { onlyIfUnset: 'yes' }),
    (error) => error.status === 400,
  );
  assert.equal(store.get(OID).allowance.walletId, 'nwc_b');
  assert.throws(
    () => store.setAllowanceWallet(OID, { walletId: 'nwc_c', nwc: NWC, source: 'operator' }, { onlyIfUnset: true }),
    (error) => error.status === 409,
  );
  store.setAllowanceWallet(OID, { walletId: 'nwc_c', nwc: NWC, source: 'operator' }, { onlyIfUnset: false });
  assert.equal(store.get(OID).allowance.walletId, 'nwc_c');
});

test('linkAllowance ends a removal and writes the profile and the wallet together', (t) => {
  const { filePath, store } = tempStore(t);
  store.upsertProfile({ oid: OID, displayName: 'Ada' });
  store.remove(OID, { by: 'admin' });
  assert.equal(store.isRemoved(OID), true);

  const person = store.linkAllowance(OID, {
    displayName: 'Ada Lovelace',
    walletId: 'nwc_1',
    nwc: NWC,
    lightningAddress: 'zaplie-0f8f@bank.example',
    source: 'operator',
  });

  assert.equal(store.isRemoved(OID), false);
  assert.equal(person.allowance.nwc, NWC);
  assert.equal(store.get(OID).displayName, 'Ada Lovelace');
  assert.equal(store.get(OID).allowance.lightningAddress, 'zaplie-0f8f@bank.example');
  assert.equal(fs.readFileSync(filePath, 'utf8').includes(NWC), false);
});

test('a link that cannot be sealed leaves the removal in force', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaplie-people-link-seal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const real = createKeyCipher({ keyProvider: keyOf('c') });
  let broken = false;
  const cipher = {
    ...real,
    encrypt: (plaintext) => {
      if (broken) throw new Error('cannot seal');
      return real.encrypt(plaintext);
    },
  };
  const store = createPeopleStore({ filePath: path.join(dir, 'people.json'), cipher });
  store.upsertProfile({ oid: OID, displayName: 'Ada' });
  store.remove(OID, { by: 'admin' });

  broken = true;
  assert.throws(
    () =>
      store.linkAllowance(OID, {
        displayName: 'Ada',
        walletId: 'nwc_1',
        nwc: NWC,
        lightningAddress: 'zaplie-0f8f@bank.example',
        source: 'operator',
      }),
    /cannot seal/,
  );
  assert.equal(store.isRemoved(OID), true);
  assert.equal(store.get(OID), null);
});

test('linkAllowance with onlyIfUnset refuses before the name changes', (t) => {
  const { store } = tempStore(t);
  store.linkAllowance(OID, { displayName: 'Ada New', walletId: 'nwc_b', nwc: NWC, lightningAddress: 'zaplie-b@bank.example', source: 'operator' });
  assert.throws(
    () =>
      store.linkAllowance(
        OID,
        { displayName: 'Ada Old', walletId: 'nwc_c', nwc: NWC, lightningAddress: 'zaplie-c@bank.example', source: 'operator' },
        { onlyIfUnset: true },
      ),
    // What the People page needs to say "Already set up": the code and the address in use.
    (error) => error.status === 409 && error.code === 'ALREADY_LINKED' && error.message.includes('zaplie-b@bank.example'),
  );
  assert.equal(store.get(OID).displayName, 'Ada New');
  assert.equal(store.get(OID).allowance.walletId, 'nwc_b');
});

test('linkAllowance never lifts a removal newer than the one the caller started from', (t) => {
  const { store } = tempStore(t);
  const link = { displayName: 'Ada', walletId: 'nwc_b', nwc: NWC, lightningAddress: 'zaplie-b@bank.example', source: 'operator' };
  const refused = (error) => error.status === 409 && error.code === 'REMOVED_MEANWHILE';
  store.linkAllowance(OID, link);
  store.remove(OID);
  // Not removed when the caller started, removed since.
  assert.throws(() => store.linkAllowance(OID, link, { removalAtStart: null }), refused);
  const first = store.removalId(OID);
  store.linkAllowance(OID, link, { removalAtStart: first });
  assert.equal(store.isRemoved(OID), false, 'the removal they started from is lifted');
  store.remove(OID);
  // Removed when the caller started, added back and removed again since.
  assert.throws(() => store.linkAllowance(OID, link, { removalAtStart: first, onlyIfUnset: true }), refused);
  assert.equal(store.isRemoved(OID), true);
  assert.equal(store.get(OID), null);
});

test('linkAllowance refuses an unknown option before anything is written', (t) => {
  const { store } = tempStore(t);
  store.linkAllowance(OID, { displayName: 'Ada', walletId: 'nwc_b', nwc: NWC, lightningAddress: 'zaplie-b@bank.example', source: 'operator' });
  const link = { displayName: 'Ada', walletId: 'nwc_c', nwc: NWC, lightningAddress: 'zaplie-c@bank.example', source: 'operator' };
  assert.throws(
    () => store.linkAllowance(OID, link, { onlyIfUnSet: true }),
    (error) => error.status === 400 && /unknown wallet-link option/.test(error.message),
  );
  assert.throws(() => store.linkAllowance(OID, link, { onlyIfUnset: 'yes' }), (error) => error.status === 400);
  assert.equal(store.get(OID).allowance.walletId, 'nwc_b');
});

test('the store can tell whether it is able to seal before anything is created', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaplie-people-seal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const broken = createPeopleStore({
    filePath: path.join(dir, 'people.json'),
    cipher: createKeyCipher({
      keyProvider: () => {
        throw new Error('ZAPLIE_STORE_KEY must be set');
      },
    }),
  });
  assert.throws(() => broken.assertCanSeal(), /ZAPLIE_STORE_KEY/);
  const { store } = tempStore(t);
  assert.doesNotThrow(() => store.assertCanSeal());
});

// Pins the single-process guarantee (docs/DEPLOYMENT.adoc): a read-modify-write
// has no await between the read and the write, so callers in one process
// cannot interleave. An await added inside it would lose people silently.
test('upsertProfile is synchronous: concurrent callers lose nothing', async (t) => {
  const { store } = tempStore(t);
  const oids = Array.from({ length: 20 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
  await Promise.all(
    oids.map(async (oid, i) => {
      await new Promise(setImmediate);
      // The direct return value: Promise.all would unwrap a promise.
      const result = store.upsertProfile({ oid, displayName: `Person ${i}` });
      assert.equal(typeof result?.then, 'undefined');
      return result;
    }),
  );
  assert.equal(store.list().length, 20);
});

test('setReceiveTarget refuses an unknown option or a non-string address, changing nothing', (t) => {
  const { store } = tempStore(t);
  store.upsertProfile({ oid: OID, displayName: 'Ada' });
  store.setReceiveTarget(OID, { lightningAddress: 'ada@bank.example' });
  for (const bad of [{ lightningadress: null }, { lightningAddress: 'a@b.example', extra: 1 }, { lightningAddress: 7 }, null, 'ada@bank.example']) {
    assert.throws(() => store.setReceiveTarget(OID, bad), (error) => error.status === 400, JSON.stringify(bad));
  }
  assert.equal(store.get(OID).receive.lightningAddress, 'ada@bank.example');
  store.setReceiveTarget(OID, { lightningAddress: null });
  assert.equal(store.get(OID).receive, null);
});
