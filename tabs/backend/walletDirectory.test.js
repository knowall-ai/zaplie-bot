const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { createKeyCipher } = require('./keyCipher');
const { createPeopleStore } = require('./peopleStore');
const { createWalletDirectory } = require('./walletDirectory');
const { LnurlPayError } = require('./lnurlPay');
const { ALL_METHODS, createFakeNwc, nwcUrlFor } = require('./testSupport/fakeNwc');

const OID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const OTHER = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const ENV = { LNBITS_URL: 'https://bank.example' };

const tempStore = (t, { now, cipher } = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaplie-directory-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return createPeopleStore({
    filePath: path.join(dir, 'people.json'),
    cipher: cipher ?? createKeyCipher({ keyProvider: () => Buffer.alloc(32, 7) }),
    ...(now ? { now } : {}),
  });
};

// A clock that moves one millisecond per reading, so two tombstones written in
// one test never share a time (the fake NWC answers within a millisecond).
const tickingClock = () => {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 0, 1) + tick++).toISOString();
};

// Resolves any address on the allowed host; the real allow-list still runs.
const resolveOk = async (address) => {
  const { parseLightningAddress } = require('./lnurlPay');
  return { address: parseLightningAddress(address, ENV).address };
};

const harness = (t, { env = ENV, now, cipher } = {}) => {
  const fake = createFakeNwc({ env });
  const store = tempStore(t, { now, cipher });
  const directory = createWalletDirectory({
    store,
    env,
    nwc: fake.factory,
    resolvePayRequest: resolveOk,
  });
  return { directory, fake, store };
};

test('an operator links a wallet by its NWC connection after it answers', async (t) => {
  const { directory, fake, store } = harness(t);
  fake.add(nwcUrlFor(1), { balanceSats: 2100 });

  const { person, balanceSats } = await directory.linkAllowanceWallet({
    oid: OID,
    displayName: 'Ada',
    nwcUrl: nwcUrlFor(1),
    lightningAddress: 'zaplie-0f8fad5bd9cb@bank.example',
  });

  assert.equal(balanceSats, 2100);
  assert.equal(person.allowance.source, 'operator');
  assert.match(person.allowance.walletId, /^nwc_/);
  assert.equal(person.allowance.lightningAddress, 'zaplie-0f8fad5bd9cb@bank.example');
  assert.equal(store.get(OID).allowance.nwc, nwcUrlFor(1));
  assert.deepEqual(
    fake.calls.map((call) => call.method),
    ['get_info', 'get_balance'],
  );
});

test('a connection that does not answer, or lacks permissions, is not saved', async (t) => {
  const { directory, fake, store } = harness(t);
  await assert.rejects(
    directory.linkAllowanceWallet({ oid: OID, nwcUrl: nwcUrlFor(9), lightningAddress: 'zaplie-x@bank.example' }),
    (error) => error.status === 502 && error.expose,
  );
  fake.add(nwcUrlFor(2), { methods: ['get_info', 'get_balance'] });
  await assert.rejects(
    directory.linkAllowanceWallet({ oid: OID, nwcUrl: nwcUrlFor(2), lightningAddress: 'zaplie-x@bank.example' }),
    (error) => error.status === 400 && /lacks permissions/.test(error.message),
  );
  await assert.rejects(
    directory.linkAllowanceWallet({ oid: OID, nwcUrl: 'not a connection', lightningAddress: 'zaplie-x@bank.example' }),
    (error) => error.status === 400,
  );
  assert.equal(store.get(OID), null);
});

test('a connection or address already linked to someone else is refused', async (t) => {
  const { directory, fake } = harness(t);
  fake.add(nwcUrlFor(1));
  fake.add(nwcUrlFor(2));
  await directory.linkAllowanceWallet({ oid: OID, nwcUrl: nwcUrlFor(1), lightningAddress: 'zaplie-a@bank.example' });

  await assert.rejects(
    directory.linkAllowanceWallet({ oid: OTHER, nwcUrl: nwcUrlFor(1), lightningAddress: 'zaplie-b@bank.example' }),
    (error) => error.status === 409 && /NWC connection/.test(error.message),
  );
  await assert.rejects(
    directory.linkAllowanceWallet({ oid: OTHER, nwcUrl: nwcUrlFor(2), lightningAddress: 'zaplie-a@bank.example' }),
    (error) => error.status === 409 && /Lightning address/.test(error.message),
  );
});

test('the Allowance address comes from the connection when not typed, and must be on an allowed host', async (t) => {
  const { directory, fake } = harness(t);
  const withLud16 = `${nwcUrlFor(3)}&lud16=${encodeURIComponent('zaplie-c@bank.example')}`;
  fake.add(withLud16);
  const { person } = await directory.linkAllowanceWallet({ oid: OID, nwcUrl: withLud16 });
  assert.equal(person.allowance.lightningAddress, 'zaplie-c@bank.example');

  fake.add(nwcUrlFor(4));
  await assert.rejects(
    directory.linkAllowanceWallet({ oid: OTHER, nwcUrl: nwcUrlFor(4), lightningAddress: 'someone@wallet.other' }),
    (error) => error.status === 400,
  );
  await assert.rejects(
    directory.linkAllowanceWallet({ oid: OTHER, nwcUrl: nwcUrlFor(4) }),
    (error) => error.status === 400 && /Lightning address/.test(error.message),
  );
});

test('a new person waits for an admin; signing in creates nothing in any wallet backend', async (t) => {
  const { directory, fake } = harness(t, { env: { ...ENV, LNBITS_API_TOKEN: 'token', ZAPLIE_AUTO_PROVISION: 'true' } });
  const result = await directory.ensurePerson({ oid: OID, displayName: 'Ada' });
  assert.equal(result.awaitingOperator, true);
  assert.equal(result.person.allowance, null);
  assert.deepEqual(result.createdWallets, []);
  assert.deepEqual(fake.calls, []);
});

test('provisionPeople links what a provisioner made, skips the linked and reports failures', async (t) => {
  const { directory, fake, store } = harness(t);
  fake.add(nwcUrlFor(1));
  await directory.linkAllowanceWallet({ oid: OTHER, nwcUrl: nwcUrlFor(1), lightningAddress: 'zaplie-other@bank.example' });
  const asked = [];
  const provisioner = {
    id: 'fake',
    provisionAllowance: async (person, options) => {
      asked.push({ person, options });
      if (person.displayName === 'Broken') {
        throw Object.assign(new Error('Creating the pay link: LNbits answered 500'), { expose: true });
      }
      fake.add(nwcUrlFor(5));
      return { nwcUrl: nwcUrlFor(5), lightningAddress: 'zaplie-0f8fad5bd9cb@bank.example' };
    },
  };
  const THIRD = '11111111-2222-4333-8444-555555555555';
  const results = await directory.provisionPeople({
    provisioner,
    people: [
      { oid: OID.toUpperCase(), displayName: 'Ada' },
      { oid: OTHER },
      { oid: THIRD, displayName: 'Broken' },
      { oid: 'not-an-oid' },
    ],
    budgetSats: 25000,
    refreshSeconds: 604800,
  });

  assert.deepEqual(results.map((result) => result.status), ['provisioned', 'already-linked', 'failed', 'failed']);
  assert.equal(results[0].lightningAddress, 'zaplie-0f8fad5bd9cb@bank.example');
  assert.match(results[2].message, /pay link/);
  assert.deepEqual(asked[0].options, { budgetSats: 25000, refreshSeconds: 604800 });
  assert.equal(asked.length, 2);
  assert.equal(store.get(OID).allowance.source, 'operator');
  assert.equal(store.get(THIRD), null);
  assert.equal(JSON.stringify(results).includes('nostr+walletconnect'), false);
});

test('a receive address is resolved before it is saved; allowance and external addresses are refused', async (t) => {
  const { directory, fake, store } = harness(t);
  store.upsertProfile({ oid: OID });
  fake.add(nwcUrlFor(1));
  await directory.linkAllowanceWallet({ oid: OTHER, nwcUrl: nwcUrlFor(1), lightningAddress: 'team-a@bank.example' });

  await assert.rejects(
    directory.setReceiveTarget(OID, { lightningAddress: 'zaplie-0f8fad5bd9cb@bank.example' }),
    /allowance address/,
  );
  await assert.rejects(directory.setReceiveTarget(OID, { lightningAddress: 'team-a@bank.example' }), /allowance address/);
  // Not on the allowed host: Ben's policy keeps allowance sats inside the instance.
  await assert.rejects(
    directory.setReceiveTarget(OID, { lightningAddress: 'ada@wallet.other' }),
    (error) => error.status === 400,
  );

  const person = await directory.setReceiveTarget(OID, { lightningAddress: 'Ada@bank.example' });
  assert.equal(person.receive.lightningAddress, 'ada@bank.example');
  const cleared = await directory.setReceiveTarget(OID, { lightningAddress: null });
  assert.equal(cleared.receive, null);
});

test('a recipient is invoiced only at their registered address', async (t) => {
  const store = tempStore(t);
  store.upsertProfile({ oid: OID, displayName: 'Ada' });
  const invoices = [];
  const directory = createWalletDirectory({
    store,
    env: ENV,
    nwc: createFakeNwc().factory,
    requestAddressInvoice: async (address, amount, memo) => {
      invoices.push({ address, amount, memo });
      if (address === 'gone@bank.example') throw new LnurlPayError('The Lightning address answered with status 404.', 404);
      return 'lnbc200n1paddress';
    },
  });

  await assert.rejects(
    directory.createInvoiceFor(OID, { amountSats: 20, memo: 'thanks' }),
    (error) => error.status === 409 && /Ada has not set up/.test(error.message),
  );
  store.setReceiveTarget(OID, { lightningAddress: 'ada@bank.example' });
  assert.deepEqual(await directory.createInvoiceFor(OID, { amountSats: 20, memo: 'thanks' }), {
    paymentRequest: 'lnbc200n1paddress',
    via: 'lightning-address',
  });
  assert.deepEqual(invoices, [{ address: 'ada@bank.example', amount: 20, memo: 'thanks' }]);

  store.setReceiveTarget(OID, { lightningAddress: 'gone@bank.example' });
  await assert.rejects(directory.createInvoiceFor(OID, { amountSats: 20, memo: 'x' }), (error) => error.expose);
  await assert.rejects(directory.createInvoiceFor(OTHER, { amountSats: 20, memo: 'x' }), (error) => error.status === 404);
});

test('balances come from the Allowance wallet over NWC; budget only when reported', async (t) => {
  const { directory, fake } = harness(t);
  fake.add(nwcUrlFor(1), { balanceSats: 300 });
  await directory.linkAllowanceWallet({ oid: OID, nwcUrl: nwcUrlFor(1), lightningAddress: 'zaplie-a@bank.example' });
  assert.deepEqual(await directory.balancesFor(OID), { allowanceSats: 300, budget: null });

  fake.add(nwcUrlFor(2), {
    balanceSats: 50,
    methods: [...ALL_METHODS, 'get_budget'],
    budget: { used_budget: 20000, total_budget: 100000, renewal_period: 'weekly' },
  });
  await directory.linkAllowanceWallet({ oid: OTHER, nwcUrl: nwcUrlFor(2), lightningAddress: 'zaplie-b@bank.example' });
  const { budget } = await directory.balancesFor(OTHER);
  assert.deepEqual(budget, { totalSats: 100, usedSats: 20, remainingSats: 80, renewsAt: null, renewalPeriod: 'weekly' });
});

test('a late budget read does not hold up the balance: it answers budget null', async (t) => {
  const store = tempStore(t);
  let infoCalls = 0;
  let releaseInfo;
  const handle = {
    connectionId: 'slow-info',
    getBalanceSats: async () => 300,
    // get_info hangs until the test releases it.
    getInfo: () => {
      infoCalls += 1;
      return new Promise((resolve) => {
        releaseInfo = () => resolve({ methods: ['get_balance', 'get_budget'] });
      });
    },
    getBudget: async (methods) =>
      methods.includes('get_budget') ? { totalSats: 100, usedSats: 20, remainingSats: 80 } : null,
  };
  const directory = createWalletDirectory({
    store,
    env: ENV,
    nwc: { open: () => handle },
    resolvePayRequest: resolveOk,
    budgetTimeoutMs: 20,
  });
  store.upsertProfile({ oid: OID, displayName: 'Ada' });
  store.setAllowanceWallet(OID, {
    walletId: 'wallet-1',
    nwc: nwcUrlFor(1),
    lightningAddress: 'zaplie-a@bank.example',
    source: 'operator',
  });

  let timer;
  const answer = await Promise.race([
    directory.balancesFor(OID),
    new Promise((resolve) => {
      timer = setTimeout(resolve, 1000, 'still waiting');
    }),
  ]);
  clearTimeout(timer);
  assert.deepEqual(answer, { allowanceSats: 300, budget: null });

  // The late read still finishes and its methods are kept for the next read.
  releaseInfo();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await directory.balancesFor(OID), {
    allowanceSats: 300,
    budget: { totalSats: 100, usedSats: 20, remainingSats: 80 },
  });
  assert.equal(infoCalls, 1);
});

test('a budgetTimeoutMs that is not a positive whole number up to a minute is the 5 s default', async (t) => {
  for (const budgetTimeoutMs of [-1, 0, 0.5, Infinity, NaN, '20', 60_001]) {
    const store = tempStore(t);
    const handle = {
      connectionId: `never-${String(budgetTimeoutMs)}`,
      getBalanceSats: async () => 300,
      getInfo: () => new Promise(() => {}),
      getBudget: async () => null,
    };
    const directory = createWalletDirectory({
      store,
      env: ENV,
      nwc: { open: () => handle },
      resolvePayRequest: resolveOk,
      budgetTimeoutMs,
    });
    store.upsertProfile({ oid: OID, displayName: 'Ada' });
    store.setAllowanceWallet(OID, {
      walletId: 'wallet-1',
      nwc: nwcUrlFor(1),
      lightningAddress: 'zaplie-a@bank.example',
      source: 'operator',
    });
    let timer;
    const answer = await Promise.race([
      directory.balancesFor(OID),
      new Promise((resolve) => {
        timer = setTimeout(resolve, 100, 'still waiting');
      }),
    ]);
    clearTimeout(timer);
    // Under the default the read is still waiting at 100 ms; a bad value used
    // as is (setTimeout clamps it to 1 ms) would have answered already.
    assert.equal(answer, 'still waiting', `budgetTimeoutMs ${String(budgetTimeoutMs)}`);
  }
});

test('the Treasury needs its NWC connection configured', (t) => {
  const { directory } = harness(t);
  assert.throws(() => directory.treasuryWallet(), (error) => error.status === 503 && /ZAPLIE_TREASURY_NWC/.test(error.message));
});

test('a removed person is refused on sign-in until an admin links them again', async (t) => {
  const { directory, fake, store } = harness(t);
  fake.add(nwcUrlFor(1));
  await directory.linkAllowanceWallet({ oid: OID, displayName: 'Ada', nwcUrl: nwcUrlFor(1), lightningAddress: 'zaplie-a@bank.example' });
  await directory.ensurePerson({ oid: OTHER, displayName: 'Bea' });

  assert.deepEqual(directory.removePerson(OID, { by: 'admin' }), { removed: true });
  assert.equal(store.get(OID), null);
  assert.equal(store.isComplete(), false, 'one removal does not mark the list complete');
  await assert.rejects(
    directory.ensurePerson({ oid: OID.toUpperCase(), displayName: 'Ada' }),
    (error) => error.status === 403 && error.code === 'REMOVED' && error.expose && /removed from Zaplie by an administrator/.test(error.message),
  );
  assert.equal(store.get(OID), null, 'no record is created for a removed person');
  assert.throws(() => directory.removePerson(OID), (error) => error.status === 404);
  assert.equal(store.get(OTHER).displayName, 'Bea');

  // Linking again is the admin adding them back.
  await directory.linkAllowanceWallet({ oid: OID, displayName: 'Ada', nwcUrl: nwcUrlFor(1), lightningAddress: 'zaplie-a@bank.example' });
  assert.equal(store.isRemoved(OID), false);
  assert.equal((await directory.ensurePerson({ oid: OID })).person.oid, OID);
});

test('nothing is created in LNbits when the store cannot seal', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaplie-directory-nokey-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createPeopleStore({
    filePath: path.join(dir, 'people.json'),
    cipher: createKeyCipher({
      keyProvider: () => {
        throw new Error('ZAPLIE_STORE_KEY must be set in a deployed environment');
      },
    }),
  });
  const fake = createFakeNwc({ env: ENV });
  fake.add(nwcUrlFor(1));
  const directory = createWalletDirectory({ store, env: ENV, nwc: fake.factory, resolvePayRequest: resolveOk });
  let provisioned = 0;
  const provisioner = {
    id: 'fake',
    provisionAllowance: async () => {
      provisioned += 1;
      return { nwcUrl: nwcUrlFor(1), lightningAddress: 'zaplie-a@bank.example' };
    },
  };
  const noKey = (error) =>
    error.status === 503 &&
    error.expose &&
    error.message === 'ZAPLIE_STORE_KEY is not set, or is not 64 hexadecimal characters, on the server; nothing was created.';
  await assert.rejects(
    directory.provisionPeople({ provisioner, people: [{ oid: OID }], budgetSats: 1000, refreshSeconds: 604800 }),
    noKey,
  );
  assert.equal(provisioned, 0, 'the provisioner (and so LNbits) saw no request');
  await assert.rejects(
    directory.linkAllowanceWallet({ oid: OID, nwcUrl: nwcUrlFor(1), lightningAddress: 'zaplie-a@bank.example' }),
    noKey,
  );
  assert.deepEqual(fake.calls, []);
});

test('an Allowance wallet cannot be the same person\'s receive address', async (t) => {
  const { directory, fake, store } = harness(t);
  store.upsertProfile({ oid: OID, displayName: 'Ada' });
  store.setReceiveTarget(OID, { lightningAddress: 'ada@bank.example' });
  fake.add(nwcUrlFor(1));
  await assert.rejects(
    directory.linkAllowanceWallet({ oid: OID, nwcUrl: nwcUrlFor(1), lightningAddress: 'ada@bank.example' }),
    (error) => error.status === 409 && /this person's receive address; clear it first/.test(error.message),
  );
  assert.equal(store.get(OID).allowance, null);
});

test('onlyIfUnset refuses an existing link before asking the new wallet anything', async (t) => {
  const { directory, fake, store } = harness(t);
  fake.add(nwcUrlFor(1));
  fake.add(nwcUrlFor(2));
  await directory.linkAllowanceWallet({ oid: OID, nwcUrl: nwcUrlFor(1), lightningAddress: 'zaplie-a@bank.example' });
  const asked = fake.calls.length;
  await assert.rejects(
    directory.linkAllowanceWallet({ oid: OID, nwcUrl: nwcUrlFor(2), lightningAddress: 'zaplie-b@bank.example', onlyIfUnset: true }),
    (error) => error.status === 409 && error.code === 'ALREADY_LINKED' && /zaplie-a@bank\.example/.test(error.message),
  );
  assert.equal(fake.calls.length, asked);
  assert.equal(store.get(OID).allowance.lightningAddress, 'zaplie-a@bank.example');
});

// A directory whose address lookup runs `during` first, as an admin acting in
// another tab while the wallet is being checked.
const interrupted = (t, during) => {
  const fake = createFakeNwc({ env: ENV });
  const store = tempStore(t, { now: tickingClock() });
  const directory = createWalletDirectory({
    store,
    env: ENV,
    nwc: fake.factory,
    resolvePayRequest: async (address) => {
      during(store);
      return resolveOk(address);
    },
  });
  fake.add(nwcUrlFor(1));
  return { directory, store };
};

test('onlyIfUnset also refuses a link made while the wallet was being checked', async (t) => {
  const { directory, store } = interrupted(t, (people) =>
    people.linkAllowance(OID, { displayName: 'Ada', walletId: 'nwc_other', nwc: nwcUrlFor(2), lightningAddress: 'zaplie-b@bank.example', source: 'operator' }));
  await assert.rejects(
    directory.linkAllowanceWallet({ oid: OID, nwcUrl: nwcUrlFor(1), lightningAddress: 'zaplie-a@bank.example', onlyIfUnset: true }),
    (error) => error.status === 409 && error.code === 'ALREADY_LINKED',
  );
  assert.equal(store.get(OID).allowance.lightningAddress, 'zaplie-b@bank.example');
});

test('an admin link never lifts a removal made while the wallet was being checked', async (t) => {
  for (const alreadyRemoved of [false, true]) {
    const { directory, store } = interrupted(t, (people) => {
      if (people.isRemoved(OID)) people.linkAllowance(OID, { displayName: 'Ada', walletId: 'nwc_other', nwc: nwcUrlFor(2), lightningAddress: 'zaplie-b@bank.example', source: 'operator' });
      people.remove(OID, { by: 'admin' });
    });
    store.upsertProfile({ oid: OID, displayName: 'Ada' });
    if (alreadyRemoved) store.remove(OID, { by: 'admin' });
    await assert.rejects(
      directory.linkAllowanceWallet({ oid: OID, displayName: 'Ada', nwcUrl: nwcUrlFor(1), lightningAddress: 'zaplie-a@bank.example' }),
      (error) => error.status === 409 && /removed while the wallet was being checked/.test(error.message),
    );
    assert.equal(store.isRemoved(OID), true);
    assert.equal(store.get(OID), null);
  }
});

test('provisioning never overwrites an Allowance wallet linked while LNbits was working', async (t) => {
  const { directory, fake, store } = harness(t);
  fake.add(nwcUrlFor(1));
  fake.add(nwcUrlFor(2));
  const provisioner = {
    id: 'fake',
    provisionAllowance: async (person) => {
      // An admin links wallet B by hand while the provisioner is busy.
      await directory.linkAllowanceWallet({
        oid: person.oid,
        displayName: 'Ada New',
        nwcUrl: nwcUrlFor(2),
        lightningAddress: 'zaplie-b@bank.example',
      });
      return { nwcUrl: nwcUrlFor(1), lightningAddress: 'zaplie-a@bank.example' };
    },
  };
  const [result] = await directory.provisionPeople({ provisioner, people: [{ oid: OID, displayName: 'Ada Old' }], budgetSats: 1000, refreshSeconds: 604800 });
  assert.equal(result.status, 'failed');
  assert.equal(
    result.message,
    'an Allowance wallet was linked meanwhile and stays; delete the new LNbits wallet only after checking that the linked address is not its own',
  );
  assert.equal(store.get(OID).allowance.lightningAddress, 'zaplie-b@bank.example');
  // The refused link did not write the batch's older name over the newer one.
  assert.equal(store.get(OID).displayName, 'Ada New');
});

test('a link whose wallet write fails leaves the removal in force', async (t) => {
  const real = createKeyCipher({ keyProvider: () => Buffer.alloc(32, 7) });
  // The seal probe passes; sealing the NWC string itself fails.
  const cipher = {
    ...real,
    encrypt: (plaintext) => {
      if (plaintext === 'zaplie-store-probe') return real.encrypt(plaintext);
      throw new Error('cannot seal');
    },
  };
  const { directory, fake, store } = harness(t, { cipher });
  fake.add(nwcUrlFor(1));
  store.upsertProfile({ oid: OID, displayName: 'Ada' });
  store.remove(OID, { by: 'admin' });

  await assert.rejects(
    directory.linkAllowanceWallet({ oid: OID, displayName: 'Ada', nwcUrl: nwcUrlFor(1), lightningAddress: 'zaplie-a@bank.example' }),
    /cannot seal/,
  );
  assert.equal(store.isRemoved(OID), true);
  assert.equal(store.get(OID), null);
});

test('provisioning never undoes a removal made while LNbits was working', async (t) => {
  const { directory, fake, store } = harness(t);
  fake.add(nwcUrlFor(1));
  store.upsertProfile({ oid: OID, displayName: 'Ada' });
  const provisioner = {
    id: 'fake',
    provisionAllowance: async (person) => {
      // An admin removes the person while the provisioner is busy.
      store.remove(person.oid, { by: 'admin-oid' });
      return { nwcUrl: nwcUrlFor(1), lightningAddress: 'zaplie-a@bank.example' };
    },
  };
  const [result] = await directory.provisionPeople({ provisioner, people: [{ oid: OID, displayName: 'Ada' }], budgetSats: 1000, refreshSeconds: 604800 });
  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'this person was removed meanwhile; the new LNbits wallet is unused, delete it in LNbits');
  assert.equal(store.isRemoved(OID), true);
  assert.equal(store.get(OID), null);
});

test('a person removed while someone earlier in the batch is provisioned is not provisioned', async (t) => {
  const { directory, fake, store } = harness(t);
  fake.add(nwcUrlFor(1));
  store.upsertProfile({ oid: OTHER, displayName: 'Bea' });
  const asked = [];
  const provisioner = {
    id: 'fake',
    provisionAllowance: async (person) => {
      asked.push(person.oid);
      // An admin removes Bea while LNbits works on Ada.
      if (person.oid === OID) store.remove(OTHER, { by: 'admin-oid' });
      return { nwcUrl: nwcUrlFor(1), lightningAddress: 'zaplie-a@bank.example' };
    },
  };
  const results = await directory.provisionPeople({
    provisioner,
    people: [
      { oid: OID, displayName: 'Ada' },
      { oid: OTHER, displayName: 'Bea' },
    ],
    budgetSats: 1000,
    refreshSeconds: 604800,
  });
  assert.equal(results[0].status, 'provisioned');
  assert.equal(results[1].status, 'failed');
  assert.match(results[1].message, /removed meanwhile/);
  assert.deepEqual(asked, [OID]);
  assert.equal(store.isRemoved(OTHER), true);
});

test('a removal made while the new connection is verified stands', async (t) => {
  const fake = createFakeNwc({ env: ENV });
  const store = tempStore(t);
  store.upsertProfile({ oid: OID, displayName: 'Ada' });
  const nwc = Object.create(fake.factory);
  nwc.verify = async (url) => {
    const verified = await fake.factory.verify(url);
    // An admin removes Ada before the connection check answers.
    store.remove(OID, { by: 'admin-oid' });
    return verified;
  };
  const directory = createWalletDirectory({ store, env: ENV, nwc, resolvePayRequest: resolveOk });
  fake.add(nwcUrlFor(1));
  const provisioner = {
    id: 'fake',
    provisionAllowance: async () => ({ nwcUrl: nwcUrlFor(1), lightningAddress: 'zaplie-a@bank.example' }),
  };
  const [result] = await directory.provisionPeople({ provisioner, people: [{ oid: OID, displayName: 'Ada' }], budgetSats: 1000, refreshSeconds: 604800 });
  assert.equal(result.status, 'failed');
  assert.match(result.message, /removed meanwhile/);
  assert.equal(store.isRemoved(OID), true);
  assert.equal(store.get(OID)?.allowance ?? null, null);
});

test("an admin's own link of a removed person still re-adds them", async (t) => {
  const { directory, fake, store } = harness(t);
  fake.add(nwcUrlFor(1));
  store.upsertProfile({ oid: OID, displayName: 'Ada' });
  store.remove(OID, { by: 'admin-oid' });
  await directory.linkAllowanceWallet({ oid: OID, nwcUrl: nwcUrlFor(1), lightningAddress: 'zaplie-a@bank.example' });
  assert.equal(store.isRemoved(OID), false);
  assert.equal(store.get(OID).allowance.lightningAddress, 'zaplie-a@bank.example');
});

test('a second removal of a re-added person made while LNbits was working stands', async (t) => {
  const { directory, fake, store } = harness(t, { now: tickingClock() });
  store.upsertProfile({ oid: OID, displayName: 'Ada' });
  directory.removePerson(OID);
  fake.add(nwcUrlFor(1));
  fake.add(nwcUrlFor(2));
  const provisioner = {
    id: 'fake',
    provisionAllowance: async ({ oid }) => {
      // While LNbits works, an admin links Ada by hand, then removes her again.
      await directory.linkAllowanceWallet({ oid, nwcUrl: nwcUrlFor(2), lightningAddress: 'zaplie-b@bank.example' });
      directory.removePerson(oid, { by: 'admin-oid' });
      return { nwcUrl: nwcUrlFor(1), lightningAddress: 'zaplie-a@bank.example' };
    },
  };
  const [result] = await directory.provisionPeople({ provisioner, people: [{ oid: OID, displayName: 'Ada' }], budgetSats: 1000, refreshSeconds: 604800 });
  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'this person was removed meanwhile; the new LNbits wallet is unused, delete it in LNbits');
  assert.equal(store.isRemoved(OID), true);
  assert.equal(store.get(OID), null);
});

test('a second removal in the same millisecond still stands', async (t) => {
  const { directory, fake, store } = harness(t, { now: () => '2026-01-01T00:00:00.000Z' });
  store.upsertProfile({ oid: OID, displayName: 'Ada' });
  directory.removePerson(OID);
  fake.add(nwcUrlFor(1));
  fake.add(nwcUrlFor(2));
  const provisioner = {
    id: 'fake',
    provisionAllowance: async ({ oid }) => {
      // While LNbits works, an admin links Ada by hand, then removes her again,
      // all on a clock that does not move.
      await directory.linkAllowanceWallet({ oid, nwcUrl: nwcUrlFor(2), lightningAddress: 'zaplie-b@bank.example' });
      directory.removePerson(oid, { by: 'admin-oid' });
      return { nwcUrl: nwcUrlFor(1), lightningAddress: 'zaplie-a@bank.example' };
    },
  };
  const [result] = await directory.provisionPeople({ provisioner, people: [{ oid: OID, displayName: 'Ada' }], budgetSats: 1000, refreshSeconds: 604800 });
  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'this person was removed meanwhile; the new LNbits wallet is unused, delete it in LNbits');
  assert.equal(store.isRemoved(OID), true);
  assert.equal(store.get(OID), null);
});

test('a re-added person removed again while someone earlier in the batch is provisioned is not provisioned', async (t) => {
  const { directory, fake, store } = harness(t, { now: tickingClock() });
  fake.add(nwcUrlFor(1));
  fake.add(nwcUrlFor(2));
  fake.add(nwcUrlFor(3));
  store.upsertProfile({ oid: OTHER, displayName: 'Bea' });
  directory.removePerson(OTHER);
  const asked = [];
  const provisioner = {
    id: 'fake',
    provisionAllowance: async (person) => {
      asked.push(person.oid);
      if (person.oid === OID) {
        // While LNbits works on Ada, an admin links Bea by hand, then removes her again.
        await directory.linkAllowanceWallet({ oid: OTHER, nwcUrl: nwcUrlFor(2), lightningAddress: 'zaplie-b@bank.example' });
        directory.removePerson(OTHER, { by: 'admin-oid' });
        return { nwcUrl: nwcUrlFor(1), lightningAddress: 'zaplie-a@bank.example' };
      }
      return { nwcUrl: nwcUrlFor(3), lightningAddress: 'zaplie-c@bank.example' };
    },
  };
  const results = await directory.provisionPeople({
    provisioner,
    people: [
      { oid: OID, displayName: 'Ada' },
      { oid: OTHER, displayName: 'Bea' },
    ],
    budgetSats: 1000,
    refreshSeconds: 604800,
  });
  assert.equal(results[0].status, 'provisioned');
  assert.equal(results[1].status, 'failed');
  assert.match(results[1].message, /nothing was created/);
  assert.deepEqual(asked, [OID]);
  assert.equal(store.isRemoved(OTHER), true);
});

test('a second removal made while the new connection is verified stands', async (t) => {
  const fake = createFakeNwc({ env: ENV });
  const store = tempStore(t, { now: tickingClock() });
  store.upsertProfile({ oid: OID, displayName: 'Ada' });
  store.remove(OID, { by: 'admin-oid' });
  let directory;
  let interfered = false;
  const nwc = Object.create(fake.factory);
  nwc.verify = async (url) => {
    const verified = await fake.factory.verify(url);
    if (!interfered && url === nwcUrlFor(1)) {
      interfered = true;
      // Before the provisioned connection's check answers, an admin links Ada
      // by hand and removes her again.
      await directory.linkAllowanceWallet({ oid: OID, nwcUrl: nwcUrlFor(2), lightningAddress: 'zaplie-b@bank.example' });
      directory.removePerson(OID, { by: 'admin-oid' });
    }
    return verified;
  };
  directory = createWalletDirectory({ store, env: ENV, nwc, resolvePayRequest: resolveOk });
  fake.add(nwcUrlFor(1));
  fake.add(nwcUrlFor(2));
  const provisioner = {
    id: 'fake',
    provisionAllowance: async () => ({ nwcUrl: nwcUrlFor(1), lightningAddress: 'zaplie-a@bank.example' }),
  };
  const [result] = await directory.provisionPeople({ provisioner, people: [{ oid: OID, displayName: 'Ada' }], budgetSats: 1000, refreshSeconds: 604800 });
  assert.equal(interfered, true);
  assert.equal(result.status, 'failed');
  assert.match(result.message, /removed meanwhile/);
  assert.equal(store.isRemoved(OID), true);
  assert.equal(store.get(OID)?.allowance ?? null, null);
});

test('provisioning a person who was already removed re-adds them', async (t) => {
  const { directory, fake, store } = harness(t);
  fake.add(nwcUrlFor(1));
  store.upsertProfile({ oid: OID, displayName: 'Ada' });
  store.remove(OID, { by: 'admin-oid' });
  const provisioner = {
    id: 'fake',
    provisionAllowance: async () => ({ nwcUrl: nwcUrlFor(1), lightningAddress: 'zaplie-a@bank.example' }),
  };
  const [result] = await directory.provisionPeople({ provisioner, people: [{ oid: OID, displayName: 'Ada' }], budgetSats: 1000, refreshSeconds: 604800 });
  assert.equal(result.status, 'provisioned');
  assert.equal(store.isRemoved(OID), false);
});

test('one person is provisioned by one request at a time', async (t) => {
  const { directory, fake, store } = harness(t);
  fake.add(nwcUrlFor(1));
  let calls = 0;
  let finish;
  const made = { nwcUrl: nwcUrlFor(1), lightningAddress: 'zaplie-a@bank.example' };
  const provisioner = {
    id: 'fake',
    // The first run waits for the test; any later run would answer at once.
    provisionAllowance: () => {
      calls += 1;
      if (calls > 1) return Promise.resolve(made);
      return new Promise((resolve) => {
        finish = () => resolve(made);
      });
    },
  };
  const request = () =>
    directory.provisionPeople({ provisioner, people: [{ oid: OID, displayName: 'Ada' }], budgetSats: 1000, refreshSeconds: 604800 });

  const first = request();
  try {
    const [second] = await request();
    assert.equal(second.status, 'failed');
    assert.equal(second.message, 'this person is being provisioned by another request; reload the list when it has finished');
    assert.equal(second.displayName, 'Ada');
    assert.equal(calls, 1);
  } finally {
    // Released even when an assertion above fails, so the held run ends.
    finish?.();
  }
  const [done] = await first;
  assert.equal(done.status, 'provisioned');
  assert.equal(store.get(OID).allowance.lightningAddress, 'zaplie-a@bank.example');
  const [third] = await request();
  assert.equal(third.status, 'already-linked');
  assert.equal(calls, 1);
});

test('a failed provisioning run releases the person for the next request', async (t) => {
  const { directory, fake } = harness(t);
  fake.add(nwcUrlFor(1));
  let calls = 0;
  const provisioner = {
    id: 'fake',
    provisionAllowance: async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('LNbits said no'), { status: 502, expose: true });
      return { nwcUrl: nwcUrlFor(1), lightningAddress: 'zaplie-a@bank.example' };
    },
  };
  const request = () =>
    directory.provisionPeople({ provisioner, people: [{ oid: OID, displayName: 'Ada' }], budgetSats: 1000, refreshSeconds: 604800 });

  const [failed] = await request();
  assert.equal(failed.status, 'failed');
  assert.equal(failed.message, 'LNbits said no');
  const [retried] = await request();
  assert.equal(retried.status, 'provisioned');
  assert.equal(calls, 2);
});

test('a receive address resolved for a person removed and added again meanwhile is not saved on the new record', async (t) => {
  const fake = createFakeNwc({ env: ENV });
  fake.add(nwcUrlFor(1));
  const store = tempStore(t, { now: tickingClock() });
  let release;
  let arrived;
  const arrival = new Promise((resolve) => {
    arrived = resolve;
  });
  const directory = createWalletDirectory({
    store,
    env: ENV,
    nwc: fake.factory,
    // The lookup waits for the test, as a slow remote host would.
    resolvePayRequest: async (address) => {
      arrived();
      await new Promise((resolve) => {
        release = resolve;
      });
      return resolveOk(address);
    },
  });
  store.upsertProfile({ oid: OID, displayName: 'Ada' });
  const pending = directory.setReceiveTarget(OID, { lightningAddress: 'ada@bank.example' });
  await arrival;
  // Removed and linked again while the address resolved: a new record.
  store.remove(OID, { by: 'admin-oid' });
  store.linkAllowance(OID, { displayName: 'Ada', walletId: 'nwc_1', nwc: nwcUrlFor(1), lightningAddress: 'zaplie-a@bank.example', source: 'operator' });
  release();
  await assert.rejects(pending, (error) => error.status === 409 && /removed or added again meanwhile/.test(error.message));
  assert.equal(store.get(OID).receive, null);
});
