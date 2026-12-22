const assert = require('node:assert/strict');
const crypto = require('crypto');
const test = require('node:test');
const { NwcPaymentRefused, NwcPaymentUnknown, parseNwcUrl, paymentHashOf } = require('./nwcWallet');
const { FakeWalletError, createFakeNwc, nwcUrlFor } = require('./testSupport/fakeNwc');

const ENV = { LNBITS_URL: 'https://bank.example' };

test('a connection string is validated without being echoed back', () => {
  const url = nwcUrlFor(1);
  const parsed = parseNwcUrl(url, ENV);
  assert.match(parsed.connectionId, /^nwc_[0-9a-f]{24}$/);
  assert.deepEqual(parsed.relayUrls, ['wss://bank.example/nostrclient/api/v1/relay']);
  assert.equal(parseNwcUrl(url, ENV).connectionId, parsed.connectionId);
  assert.notEqual(parseNwcUrl(nwcUrlFor(2), ENV).connectionId, parsed.connectionId);

  const secret = new URL(url.replace('nostr+walletconnect://', 'http://')).searchParams.get('secret');
  for (const bad of [
    'https://example.com',
    url.replace(/secret=[0-9a-f]+/, 'secret=short'),
    url.replace(/relay=[^&]+/, 'relay=ws%3A%2F%2Fbank.example'),
    nwcUrlFor(1, 'wss://evil.example/relay'),
  ]) {
    assert.throws(
      () => parseNwcUrl(bad, ENV),
      (error) => error.status === 400 && error.expose && !error.message.includes(secret),
    );
  }
  assert.equal(parseNwcUrl(nwcUrlFor(1, 'wss://other.example/r'), { ...ENV, ZAPLIE_NWC_RELAYS: '*' }).relayUrls[0], 'wss://other.example/r');
});

test('verify requires every permission Zaplie uses', async () => {
  const fake = createFakeNwc();
  fake.add(nwcUrlFor(1), { balanceSats: 21, methods: ['get_info', 'get_balance', 'pay_invoice'] });
  await assert.rejects(fake.factory.verify(nwcUrlFor(1)), /lacks permissions Zaplie needs: make_invoice, lookup_invoice, list_transactions/);
  fake.add(nwcUrlFor(2), { balanceSats: 21 });
  const verified = await fake.factory.verify(nwcUrlFor(2));
  assert.equal(verified.balanceSats, 21);
});

test('a paid invoice yields the payment hash of the preimage', async () => {
  const fake = createFakeNwc();
  const preimage = 'ab'.repeat(32);
  fake.add(nwcUrlFor(1), { pay: async () => ({ preimage, fees_paid: 2000 }) });
  const paid = await fake.factory.open(nwcUrlFor(1)).payInvoice('lnbc10n1pinvoice');
  assert.equal(paid.paymentHash, crypto.createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex'));
  assert.equal(paid.paymentHash, paymentHashOf(preimage));
  assert.equal(paid.feesSats, 2);
});

test('a definite wallet refusal means nothing was paid', async () => {
  const fake = createFakeNwc();
  for (const [seed, code, text] of [
    [1, 'INSUFFICIENT_BALANCE', /enough sats/],
    [2, 'QUOTA_EXCEEDED', /budget for this period is used up/],
    [3, 'RESTRICTED', /not allowed/],
  ]) {
    fake.add(nwcUrlFor(seed), {
      pay: async () => {
        throw new FakeWalletError(code);
      },
    });
    await assert.rejects(
      fake.factory.open(nwcUrlFor(seed)).payInvoice('lnbc10n1p'),
      (error) => error instanceof NwcPaymentRefused && error.code === code && text.test(error.message),
    );
  }
});

test('PAYMENT_FAILED only releases the key when the wallet says the invoice failed', async () => {
  const fake = createFakeNwc();
  const failing = async () => {
    throw new FakeWalletError('PAYMENT_FAILED');
  };
  fake.add(nwcUrlFor(1), { pay: failing }).lookup = async () => ({ state: 'failed' });
  fake.add(nwcUrlFor(2), { pay: failing }).lookup = async () => ({ state: 'pending' });
  fake.add(nwcUrlFor(3), { pay: failing });
  await assert.rejects(fake.factory.open(nwcUrlFor(1)).payInvoice('lnbc10n1p'), NwcPaymentRefused);
  await assert.rejects(fake.factory.open(nwcUrlFor(2)).payInvoice('lnbc10n1p'), NwcPaymentUnknown);
  await assert.rejects(fake.factory.open(nwcUrlFor(3)).payInvoice('lnbc10n1p'), NwcPaymentUnknown);
});

test('no answer is resolved by looking the invoice up, else reported unknown', async () => {
  const fake = createFakeNwc();
  const hang = () => new Promise(() => {});
  const settled = fake.add(nwcUrlFor(1), { pay: hang });
  settled.lookup = async () => ({ state: 'settled', payment_hash: 'cd'.repeat(32), fees_paid: 0 });
  assert.equal((await fake.factory.open(nwcUrlFor(1)).payInvoice('lnbc10n1p')).paymentHash, 'cd'.repeat(32));

  const failed = fake.add(nwcUrlFor(2), { pay: hang });
  failed.lookup = async () => ({ state: 'failed' });
  await assert.rejects(fake.factory.open(nwcUrlFor(2)).payInvoice('lnbc10n1p'), NwcPaymentRefused);

  const pending = fake.add(nwcUrlFor(3), {
    pay: async () => {
      throw new FakeWalletError('INTERNAL');
    },
  });
  pending.lookup = async () => ({ state: 'pending' });
  await assert.rejects(fake.factory.open(nwcUrlFor(3)).payInvoice('lnbc10n1p'), NwcPaymentUnknown);
});

test('a timed-out read is an error and the next call uses a fresh client', async () => {
  const { createNwcWalletFactory, NwcError } = require('./nwcWallet');
  let created = 0;
  let closed = 0;
  const factory = createNwcWalletFactory({
    env: ENV,
    timeoutMs: 50,
    clientFactory: () => {
      created += 1;
      const first = created === 1;
      return {
        getBalance: () => (first ? new Promise(() => {}) : Promise.resolve({ balance: 7000 })),
        close: () => {
          closed += 1;
        },
      };
    },
  });
  const handle = factory.open(nwcUrlFor(1));
  await assert.rejects(handle.getBalanceSats(), (error) => error instanceof NwcError && error.code === 'TIMEOUT');
  assert.equal(closed, 1);
  assert.equal(await handle.getBalanceSats(), 7);
  assert.equal(created, 2);
});

test('a late failure on an old client never closes the client that replaced it', async () => {
  const { createNwcWalletFactory } = require('./nwcWallet');
  // Read 1 and read 2 both start on client X. Read 1 fails (network), so X
  // is dropped; read 3 builds client Y. Read 2 then fails late, still on X.
  const pending = [];
  const clients = [];
  const factory = createNwcWalletFactory({
    env: ENV,
    clientFactory: () => {
      const client = {
        id: clients.length === 0 ? 'X' : 'Y',
        closed: 0,
        getBalance: () =>
          client.id === 'X'
            ? new Promise((_resolve, reject) => pending.push(reject))
            : Promise.resolve({ balance: 9000 }),
        close: () => {
          client.closed += 1;
        },
      };
      clients.push(client);
      return client;
    },
  });
  const handle = factory.open(nwcUrlFor(1));
  const networkError = () => Object.assign(new Error('relay closed'), { name: 'Nip47NetworkError' });
  const first = assert.rejects(handle.getBalanceSats());
  const second = assert.rejects(handle.getBalanceSats());
  assert.equal(pending.length, 2);
  pending[0](networkError());
  await first;
  assert.equal(await handle.getBalanceSats(), 9);
  const [x, y] = clients;
  assert.equal(y.id, 'Y');
  pending[1](networkError());
  await second;
  assert.equal(y.closed, 0, 'the late failure closed the new client');
  assert.ok(x.closed >= 1);
  // The cache still holds Y: the next read builds no third client.
  assert.equal(await handle.getBalanceSats(), 9);
  assert.equal(clients.length, 2);
});

test('a late pay_invoice failure on an old client never closes the new one', async () => {
  const { createNwcWalletFactory } = require('./nwcWallet');
  const rejects = [];
  const clients = [];
  const factory = createNwcWalletFactory({
    env: ENV,
    clientFactory: () => {
      const client = {
        id: clients.length === 0 ? 'X' : 'Y',
        closed: 0,
        getBalance: () =>
          client.id === 'X' ? new Promise((_resolve, reject) => rejects.push(reject)) : Promise.resolve({ balance: 1000 }),
        payInvoice: () => new Promise((_resolve, reject) => rejects.push(reject)),
        lookupInvoice: async () => ({ state: 'pending' }),
        close: () => {
          client.closed += 1;
        },
      };
      clients.push(client);
      return client;
    },
  });
  const handle = factory.open(nwcUrlFor(1));
  const networkError = () => Object.assign(new Error('relay closed'), { name: 'Nip47NetworkError' });
  const read = assert.rejects(handle.getBalanceSats());
  const paying = assert.rejects(handle.payInvoice('lnbc10n1p'), NwcPaymentUnknown);
  rejects[0](networkError());
  await read;
  assert.equal(await handle.getBalanceSats(), 1);
  rejects[1](networkError());
  await paying;
  assert.equal(clients[1].closed, 0);
  assert.equal(await handle.getBalanceSats(), 1);
  assert.equal(clients.length, 2);
});

test('transaction states are read one way: settled_at, accepted, unknown words', () => {
  const { transactionState } = require('./nwcWallet');
  assert.equal(transactionState({ state: 'SETTLED' }), 'settled');
  assert.equal(transactionState({ state: 'accepted' }), 'pending');
  assert.equal(transactionState({ state: 'pending' }), 'pending');
  assert.equal(transactionState({ state: 'failed' }), 'failed');
  assert.equal(transactionState({ state: 'expired' }), null);
  assert.equal(transactionState({ settled_at: 1700000000 }), 'settled');
  assert.equal(transactionState({ settled_at: 0 }), null);
  assert.equal(transactionState({ settled_at: '1700000000' }), null);
  assert.equal(transactionState({}), null);
  assert.equal(transactionState(null), null);
});

test('a lookup that answers settled_at without state settles a timed-out payment; accepted does not', async () => {
  const fake = createFakeNwc();
  const hang = () => new Promise(() => {});
  fake.add(nwcUrlFor(1), { pay: hang }).lookup = async () => ({ settled_at: 1700000000, payment_hash: 'cd'.repeat(32) });
  assert.equal((await fake.factory.open(nwcUrlFor(1)).payInvoice('lnbc10n1p')).paymentHash, 'cd'.repeat(32));

  fake.add(nwcUrlFor(2), { pay: hang }).lookup = async () => ({ state: 'accepted', payment_hash: 'cd'.repeat(32) });
  await assert.rejects(fake.factory.open(nwcUrlFor(2)).payInvoice('lnbc10n1p'), NwcPaymentUnknown);

  const failing = async () => {
    throw new FakeWalletError('PAYMENT_FAILED');
  };
  fake.add(nwcUrlFor(3), { pay: failing }).lookup = async () => ({ settled_at: 1700000000, payment_hash: 'ef'.repeat(32) });
  assert.equal((await fake.factory.open(nwcUrlFor(3)).payInvoice('lnbc10n1p')).paymentHash, 'ef'.repeat(32));
});

test('an upper-case secret is lower-cased in the string the SDK receives', async () => {
  const { createNwcWalletFactory } = require('./nwcWallet');
  const url = nwcUrlFor(1);
  const secret = new URL(url.replace('nostr+walletconnect://', 'http://')).searchParams.get('secret');
  const upper = url.replace(secret, secret.toUpperCase());
  const parsed = parseNwcUrl(upper, ENV);
  assert.equal(parsed.connectionId, parseNwcUrl(url, ENV).connectionId);
  assert.equal(new URL(parsed.url.replace('nostr+walletconnect://', 'http://')).searchParams.get('secret'), secret);
  const seen = [];
  const factory = createNwcWalletFactory({
    env: ENV,
    clientFactory: (given) => {
      seen.push(given);
      return { getBalance: async () => ({ balance: 0 }) };
    },
  });
  await factory.open(upper).getBalanceSats();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].includes(secret.toUpperCase()), false);
  assert.equal(seen[0].includes(secret), true);
});

test('two strings for one connection with different relays get two clients', async () => {
  const { createNwcWalletFactory } = require('./nwcWallet');
  const env = { ...ENV, ZAPLIE_NWC_RELAYS: 'wss://one.example/relay,wss://two.example/relay' };
  const one = nwcUrlFor(1, 'wss://one.example/relay');
  const two = nwcUrlFor(1, 'wss://two.example/relay');
  assert.equal(parseNwcUrl(one, env).connectionId, parseNwcUrl(two, env).connectionId);
  const seen = [];
  const factory = createNwcWalletFactory({
    env,
    clientFactory: (given) => {
      seen.push(given);
      return { getBalance: async () => ({ balance: 0 }) };
    },
  });
  await factory.open(one).getBalanceSats();
  await factory.open(two).getBalanceSats();
  await factory.open(one).getBalanceSats();
  assert.equal(seen.length, 2);
  assert.ok(seen[0].includes(encodeURIComponent('wss://one.example/relay')));
  assert.ok(seen[1].includes(encodeURIComponent('wss://two.example/relay')));
});

test('a balance the wallet did not report as a number reads as unavailable, not zero', async () => {
  const { createNwcWalletFactory } = require('./nwcWallet');
  const balanceOf = async (answer) => {
    const factory = createNwcWalletFactory({
      env: ENV,
      clientFactory: () => ({ getBalance: async () => answer }),
    });
    return factory.open(nwcUrlFor(1)).getBalanceSats();
  };
  for (const answer of [{ balance: null }, { balance: '' }, { balance: 'abc' }, { balance: [] }, { balance: false }, {}]) {
    assert.equal(await balanceOf(answer), null, JSON.stringify(answer));
  }
  assert.equal(await balanceOf({ balance: 0 }), 0);
  assert.equal(await balanceOf({ balance: 21999 }), 21);
  assert.equal(await balanceOf({ balance: '7000' }), 7);
});

test('budget is read only from a wallet that advertises get_budget', async () => {
  const fake = createFakeNwc();
  // 10000 - 4500 msat leaves 5 whole sats, not 10 - 4 = 6.
  fake.add(nwcUrlFor(1), { budget: { used_budget: 4500, total_budget: 10000, renewal_period: 'weekly' } });
  const handle = fake.factory.open(nwcUrlFor(1));
  assert.equal(await handle.getBudget(['get_balance']), null);
  assert.deepEqual(await handle.getBudget(['get_budget']), {
    totalSats: 10,
    usedSats: 4,
    remainingSats: 5,
    renewsAt: null,
    renewalPeriod: 'weekly',
  });
  assert.equal(fake.calls.filter((call) => call.method === 'get_budget').length, 1);
});

test('a placeholder preimage is never hashed: the wallet is asked which payment it was', async () => {
  const zeros = '0'.repeat(64);
  assert.equal(paymentHashOf(zeros), null);

  const fake = createFakeNwc();
  const first = fake.add(nwcUrlFor(1), { pay: async () => ({ preimage: zeros, fees_paid: 0 }) });
  first.lookup = async () => ({ state: 'settled', payment_hash: 'AB'.repeat(32), fees_paid: 1000 });
  const second = fake.add(nwcUrlFor(2), { pay: async () => ({ preimage: zeros, fees_paid: 0 }) });
  second.lookup = async () => ({ state: 'settled', payment_hash: 'cd'.repeat(32), fees_paid: 0 });
  const one = await fake.factory.open(nwcUrlFor(1)).payInvoice('lnbc10n1p');
  const two = await fake.factory.open(nwcUrlFor(2)).payInvoice('lnbc10n1q');
  assert.deepEqual(one, { paymentHash: 'ab'.repeat(32), feesSats: 1 });
  // Two payments without a preimage must not share one payment hash.
  assert.notEqual(one.paymentHash, two.paymentHash);

  // Paid, but the wallet cannot say which payment: unknown, never a made-up hash.
  fake.add(nwcUrlFor(3), { pay: async () => ({ preimage: zeros, fees_paid: 0 }) });
  await assert.rejects(fake.factory.open(nwcUrlFor(3)).payInvoice('lnbc10n1r'), NwcPaymentUnknown);
});

test('an SDK network error (named "Error", told apart by its class) drops the client', async () => {
  const { createNwcWalletFactory } = require('./nwcWallet');
  // As @getalby/sdk 9 builds them: the class name is all that says "network".
  class Nip47NetworkError extends Error {
    constructor(message, code) {
      super(message);
      this.code = code;
    }
  }
  let created = 0;
  let closed = 0;
  const factory = createNwcWalletFactory({
    env: ENV,
    clientFactory: () => {
      created += 1;
      const first = created === 1;
      return {
        getBalance: () =>
          first ? Promise.reject(new Nip47NetworkError('Failed to connect', 'OTHER')) : Promise.resolve({ balance: 3000 }),
        close: () => {
          closed += 1;
        },
      };
    },
  });
  const handle = factory.open(nwcUrlFor(1));
  await assert.rejects(handle.getBalanceSats());
  assert.equal(closed, 1);
  assert.equal(await handle.getBalanceSats(), 3);
  assert.equal(created, 2);
});

test('makeInvoice and listTransactions refuse unknown keys and bad numbers before asking the wallet', async () => {
  const { createFakeNwc: makeFake, nwcUrlFor: urlFor } = require('./testSupport/fakeNwc');
  const fake = makeFake();
  fake.add(urlFor(7));
  const wallet = fake.factory.open(urlFor(7));
  const before = fake.calls.length;
  for (const bad of [{ amountSats: 0 }, { amountSats: 1.5 }, { amountSats: '5' }, { amountSats: 5, memo: 'x' }, { amountSats: 5, description: 7 }, null]) {
    await assert.rejects(wallet.makeInvoice(bad), (error) => error.status === 400, JSON.stringify(bad));
  }
  for (const bad of [{ limit: 0 }, { offset: -1 }, { from: 1.5 }, { limit: '10' }, { page: 2 }]) {
    await assert.rejects(wallet.listTransactions(bad), (error) => error.status === 400, JSON.stringify(bad));
  }
  assert.equal(fake.calls.length, before, 'nothing reached the wallet');
  assert.ok(Array.isArray(await wallet.listTransactions({ limit: 5 })));
});
