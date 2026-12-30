process.env.TAB_BACKEND_TOKEN = 'internal-test-token';

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { after, before, test } = require('node:test');
const express = require('express');
const { createDirectoryRouter } = require('./directoryRoutes');
const { createKeyCipher } = require('./keyCipher');
const { createPeopleStore } = require('./peopleStore');
const { createWalletDirectory } = require('./walletDirectory');
const { createZapRecordStore } = require('./zapRecordStore');
const { createFakeNwc, nwcUrlFor } = require('./testSupport/fakeNwc');

const ME = '0f8fad5b-d9cb-469f-a165-70867728950e';
const PEER = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const ENV = { LNBITS_URL: 'https://bank.example' };
const SECRET = new URL(nwcUrlFor(1).replace('nostr+walletconnect://', 'http://')).searchParams.get('secret');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaplie-directory-routes-'));
const store = createPeopleStore({
  filePath: path.join(dir, 'people.json'),
  cipher: createKeyCipher({ keyProvider: () => Buffer.alloc(32, 9) }),
});
const records = createZapRecordStore({ filePath: path.join(dir, 'zap-records.json') });
const fake = createFakeNwc({ env: ENV });
const directory = createWalletDirectory({
  store,
  env: ENV,
  nwc: fake.factory,
  resolvePayRequest: async (address) => ({ address: address.toLowerCase() }),
});
const zaps = [];
const rewards = [];
let nextZapError = null;
const provisionerCalls = [];
const TOKEN = 'lnbits-acl-token-short-lived-0123456789';

// Bearer <oid> stands in for a verified MSAL token; "admin" for Zaplie.Admin.
const requireMsalOid = async (req, res) => {
  const match = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!match) {
    res.status(401).json({ error: 'missing bearer token' });
    return null;
  }
  return match[1];
};
const adminAuth = (req, res, next) => {
  if (!req.headers.authorization) return res.status(401).json({ error: 'missing bearer token' });
  return req.headers.authorization === 'Bearer admin' ? next() : res.status(403).json({ error: 'admin only' });
};

let server;
let base;
before(async () => {
  fake.add(nwcUrlFor(1), { balanceSats: 12 });
  store.upsertProfile({ oid: ME, displayName: 'Me' });
  store.setAllowanceWallet(ME, { walletId: 'nwc_me', nwc: nwcUrlFor(1), lightningAddress: 'zaplie-me@bank.example', source: 'operator' });
  store.upsertProfile({ oid: PEER, displayName: 'Peer' });
  store.setReceiveTarget(PEER, { lightningAddress: 'peer@bank.example' });
  const app = express();
  app.use(express.json());
  app.use(
    '/api/directory',
    createDirectoryRouter({
      directory: () => directory,
      requireMsalOid,
      adminAuth,
      zapRecords: () => records,
      sendZap: async (input) => {
        zaps.push(input);
        if (nextZapError) {
          const error = nextZapError;
          nextZapError = null;
          throw error;
        }
        return { payment_hash: 'ab'.repeat(32) };
      },
      payReward: async (input) => {
        rewards.push(input);
        return { payment_hash: 'cd'.repeat(32) };
      },
      // A fake provisioner over the fake NWC wallets: what a real one returns.
      createProvisioner: (kind, { token }) => {
        provisionerCalls.push({ kind, tokenSeen: token === TOKEN });
        if (kind !== 'lnbits') throw Object.assign(new Error('unknown provisioner'), { status: 400, expose: true });
        return {
          id: kind,
          provisionAllowance: async (person) => {
            const seed = `prov-${person.oid}`;
            fake.add(nwcUrlFor(seed));
            return { nwcUrl: nwcUrlFor(seed), lightningAddress: `zaplie-${person.oid.slice(0, 8)}@bank.example` };
          },
        };
      },
    }),
  );
  await new Promise((resolve, reject) => {
    server = app.listen(0, () => {
      base = `http://127.0.0.1:${server.address().port}/api/directory`;
      resolve();
    });
    // A port that cannot be bound fails the suite instead of hanging it.
    server.once('error', reject);
  });
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

const call = async (method, route, authorization, body) => {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: {
      ...(authorization ? { authorization } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, text, body: text ? JSON.parse(text) : null };
};

const noSecret = (text) => {
  assert.equal(text.includes(SECRET), false);
  assert.equal(text.includes('nostr+walletconnect'), false);
};

test('the signed-in person sees their own entry and balance, never the connection', async () => {
  const response = await call('GET', '/me', `Bearer ${ME}`);
  assert.equal(response.status, 200);
  assert.equal(response.body.oid, ME);
  assert.equal(response.body.allowanceWalletId, 'nwc_me');
  assert.equal(response.body.allowanceSats, 12);
  assert.equal(response.body.budget, null);
  noSecret(response.text);
});

test('/me lists the accepted Lightning address domains; with the wildcard, none (any domain)', async () => {
  const previous = process.env.ZAPLIE_LIGHTNING_ADDRESS_DOMAINS;
  process.env.ZAPLIE_LIGHTNING_ADDRESS_DOMAINS = 'bank.example, pay.example';
  try {
    const listed = await call('GET', '/me', `Bearer ${ME}`);
    assert.deepEqual(listed.body.receiveDomains, ['bank.example', 'pay.example']);
    // '*' accepts any public domain: listing the others would understate it.
    process.env.ZAPLIE_LIGHTNING_ADDRESS_DOMAINS = 'bank.example, *, pay.example';
    const any = await call('GET', '/me', `Bearer ${ME}`);
    assert.deepEqual(any.body.receiveDomains, []);
  } finally {
    if (previous === undefined) delete process.env.ZAPLIE_LIGHTNING_ADDRESS_DOMAINS;
    else process.env.ZAPLIE_LIGHTNING_ADDRESS_DOMAINS = previous;
  }
});

test('someone outside the directory gets 403 from /me', async () => {
  const response = await call('GET', '/me', 'Bearer 11111111-2222-4333-8444-555555555555');
  assert.equal(response.status, 403);
});

test('the receive body accepts only a Lightning address', async () => {
  assert.equal((await call('PUT', '/me/receive', `Bearer ${ME}`, { invoiceKey: 'a'.repeat(32) })).status, 400);
  assert.equal((await call('PUT', '/me/receive', `Bearer ${ME}`, {})).status, 400);
  assert.equal((await call('PUT', '/me/receive', undefined, { lightningAddress: null })).status, 401);
  const saved = await call('PUT', '/me/receive', `Bearer ${ME}`, { lightningAddress: 'Me@bank.example' });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.receive.lightningAddress, 'me@bank.example');
});

test('admins link an Allowance wallet by NWC connection; it is never returned', async () => {
  assert.equal((await call('GET', '/admin/people', `Bearer ${ME}`)).status, 403);
  fake.add(nwcUrlFor(2), { balanceSats: 40 });
  const linked = await call('PUT', `/admin/people/${PEER}/allowance-wallet`, 'Bearer admin', {
    nwcUrl: nwcUrlFor(2),
    lightningAddress: 'zaplie-peer@bank.example',
  });
  assert.equal(linked.status, 200);
  assert.equal(linked.body.balanceSats, 40);
  assert.equal(linked.body.person.allowanceLightningAddress, 'zaplie-peer@bank.example');
  noSecret(linked.text);

  const listed = await call('GET', '/admin/people', 'Bearer admin');
  assert.deepEqual(listed.body.people.map((person) => person.oid).sort(), [ME, PEER].sort());
  noSecret(listed.text);

  assert.equal(
    (await call('PUT', `/admin/people/${PEER}/allowance-wallet`, 'Bearer admin', { adminkey: 'a'.repeat(32), inkey: 'b'.repeat(32) })).status,
    400,
  );
  assert.deepEqual(listed.body.provisioners, ['lnbits']);
});

test('an existing Allowance wallet is replaced only when the admin says so', async () => {
  const target = `/admin/people/${PEER}/allowance-wallet`;
  fake.add(nwcUrlFor(3), { balanceSats: 7 });
  const link = { nwcUrl: nwcUrlFor(3), lightningAddress: 'zaplie-peer-new@bank.example' };
  const refused = await call('PUT', target, 'Bearer admin', link);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'ALREADY_LINKED');
  assert.match(refused.body.error, /zaplie-peer@bank\.example/);
  noSecret(refused.text);
  assert.equal(store.get(PEER).allowance.lightningAddress, 'zaplie-peer@bank.example');

  assert.equal((await call('PUT', target, 'Bearer admin', { ...link, replace: 'yes' })).status, 400);
  assert.equal((await call('PUT', target, 'Bearer admin', { ...link, replace: false })).status, 409);

  const replaced = await call('PUT', target, 'Bearer admin', { ...link, replace: true });
  assert.equal(replaced.status, 200);
  assert.equal(replaced.body.person.allowanceLightningAddress, 'zaplie-peer-new@bank.example');

  // Back to the first wallet: the tests below expect it.
  const back = await call('PUT', target, 'Bearer admin', {
    nwcUrl: nwcUrlFor(2),
    lightningAddress: 'zaplie-peer@bank.example',
    replace: true,
  });
  assert.equal(back.status, 200);
});

test('internal routes take only the shared token and return no credential', async () => {
  assert.equal((await call('GET', '/internal/people', `Bearer ${ME}`)).status, 401);
  const listed = await call('GET', '/internal/people', 'internal-test-token');
  assert.equal(listed.status, 200);
  noSecret(listed.text);
  const ensured = await call('POST', '/internal/people/ensure', 'internal-test-token', { aadObjectId: ME.toUpperCase(), displayName: 'Me' });
  assert.equal(ensured.status, 200);
  assert.equal(ensured.body.person.allowanceWalletId, 'nwc_me');
  assert.equal(ensured.body.awaitingOperator, false);
  noSecret(ensured.text);
  assert.equal(
    (await call('POST', '/internal/people/ensure', 'internal-test-token', { aadObjectId: 'lnbits-user-1' })).status,
    400,
  );
});

test('the bot pays a zap between members by Entra id, and learns the outcome', async () => {
  const body = { senderOid: ME, recipientOid: PEER, amountSats: 12, memo: 'thanks', idempotencyKey: 'zap-card-key-000001' };
  const paid = await call('POST', '/internal/zaps', 'internal-test-token', body);
  assert.equal(paid.status, 200);
  assert.deepEqual(paid.body, { paymentHash: 'ab'.repeat(32), outcome: 'paid' });
  assert.deepEqual(zaps.at(-1), {
    aadObjectId: ME,
    recipientUserId: PEER,
    amount: 12,
    memo: 'thanks',
    idempotencyKey: 'zap-card-key-000001',
    source: 'bot',
  });

  nextZapError = Object.assign(new Error('Insufficient allowance balance'), { status: 409, expose: true, paymentOutcome: 'not_paid' });
  const refused = await call('POST', '/internal/zaps', 'internal-test-token', body);
  assert.deepEqual([refused.status, refused.body.outcome], [409, 'not_paid']);

  nextZapError = Object.assign(new Error('relay gone'), { status: 503 });
  const unknown = await call('POST', '/internal/zaps', 'internal-test-token', body);
  assert.deepEqual([unknown.status, unknown.body.outcome], [503, 'unknown']);
});

test('a client-supplied invoice or address is never accepted for payment', async () => {
  const before = zaps.length;
  for (const extra of [{ paymentRequest: 'lnbc10n1pexternal' }, { lightningAddress: 'evil@wallet.other' }]) {
    const response = await call('POST', '/internal/zaps', 'internal-test-token', {
      senderOid: ME,
      recipientOid: PEER,
      amountSats: 1,
      memo: 'x',
      idempotencyKey: 'zap-card-key-000002',
      ...extra,
    });
    assert.deepEqual([response.status, response.body.outcome], [400, 'not_paid']);
  }
  const reward = await call('POST', '/internal/rewards', 'internal-test-token', {
    recipientOid: PEER,
    amountSats: 1,
    memo: 'x',
    idempotencyKey: 'reward-key-00000001',
    paymentRequest: 'lnbc10n1pexternal',
  });
  assert.equal(reward.status, 400);
  assert.equal(zaps.length, before);
});

test('the bot pays a reward and reads the zap records', async () => {
  const paid = await call('POST', '/internal/rewards', 'internal-test-token', {
    recipientOid: PEER,
    recipientLabel: 'octocat',
    amountSats: 50,
    memo: 'GitHub: PR #7 merged',
    reward: { eventType: 'githubPrMerged', repo: 'acme/api', baseSats: 50 },
    idempotencyKey: 'reward-key-00000002',
  });
  assert.deepEqual(paid.body, { paymentHash: 'cd'.repeat(32), outcome: 'paid' });
  assert.equal(rewards.at(-1).reward.repo, 'acme/api');

  records.record({ paymentHash: 'ef'.repeat(32), amountSats: 3, memo: 'm', timeMs: 5000_000, from: { oid: ME }, to: { oid: PEER } });
  const listed = await call('GET', '/internal/zaps?since=4000', 'internal-test-token');
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.zaps.map((zap) => zap.paymentHash), ['ef'.repeat(32)]);
});

test('admins provision people with a token used for that request only', async () => {
  const NEW = '22222222-3333-4444-8555-666666666666';
  const logged = [];
  const originals = { log: console.log, warn: console.warn, error: console.error };
  for (const level of ['log', 'warn', 'error']) {
    console[level] = (...args) => logged.push(args.map(String).join(' '));
  }
  try {
    const body = { provisioner: 'lnbits', token: TOKEN, people: [{ oid: NEW, displayName: 'New Person' }, { oid: ME }], budgetSats: 25000, period: 'weekly' };
    assert.equal((await call('POST', '/admin/people/provision', `Bearer ${ME}`, body)).status, 403);

    const response = await call('POST', '/admin/people/provision', 'Bearer admin', body);
    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.results.map((result) => [result.oid, result.status]),
      [[NEW, 'provisioned'], [ME, 'already-linked']],
    );
    assert.equal(response.body.results[0].lightningAddress, 'zaplie-22222222@bank.example');
    assert.equal(provisionerCalls.at(-1).tokenSeen, true);

    assert.equal((await call('POST', '/admin/people/provision', 'Bearer admin', { ...body, period: 'hourly' })).status, 400);
    assert.equal((await call('POST', '/admin/people/provision', 'Bearer admin', { ...body, provisioner: 'other' })).status, 400);
    assert.equal((await call('POST', '/admin/people/provision', 'Bearer admin', { ...body, people: [] })).status, 400);

    // The token never comes back, never reaches a log line and is not on disk.
    assert.equal(response.text.includes(TOKEN), false);
    assert.equal(logged.some((line) => line.includes(TOKEN)), false);
    for (const file of fs.readdirSync(dir)) {
      assert.equal(fs.readFileSync(path.join(dir, file), 'utf8').includes(TOKEN), false, file);
    }
    noSecret(response.text);
  } finally {
    Object.assign(console, originals);
  }
});

test('the provision route refuses a period that is not a string', async () => {
  const NEW = '44444444-5555-4666-8777-888888888888';
  const before = provisionerCalls.length;
  const body = { provisioner: 'lnbits', token: TOKEN, people: [{ oid: NEW }], budgetSats: 25000, period: ['weekly'] };
  const response = await call('POST', '/admin/people/provision', 'Bearer admin', body);
  assert.equal(response.status, 400);
  assert.equal(provisionerCalls.length, before, 'nothing was provisioned');
});

test('the provision route refuses unknown keys inside a person entry', async () => {
  const NEW = '33333333-4444-4555-8666-777777777777';
  const before = provisionerCalls.length;
  const body = { provisioner: 'lnbits', token: TOKEN, people: [{ oid: NEW, extra: 1 }], budgetSats: 25000, period: 'weekly' };
  const response = await call('POST', '/admin/people/provision', 'Bearer admin', body);
  assert.equal(response.status, 400);
  assert.equal(provisionerCalls.length, before, 'nothing was provisioned');
});

test('since must be a whole positive number; absent lists everything', async () => {
  records.record({ paymentHash: '12'.repeat(32), amountSats: 2, memo: 'old', timeMs: 1000_000, from: { oid: ME }, to: { oid: PEER } });
  for (const bad of ['4000junk', '-1', '1e3', '0', '', '4000.5']) {
    const response = await call('GET', `/internal/zaps?since=${encodeURIComponent(bad)}`, 'internal-test-token');
    assert.equal(response.status, 400, `since=${bad}`);
  }
  const filtered = await call('GET', '/internal/zaps?since=4000', 'internal-test-token');
  assert.equal(filtered.status, 200);
  assert.equal(filtered.body.zaps.some((zap) => zap.paymentHash === '12'.repeat(32)), false);
  const all = await call('GET', '/internal/zaps', 'internal-test-token');
  assert.equal(all.body.zaps.some((zap) => zap.paymentHash === '12'.repeat(32)), true);
});

test('an unknown query parameter on the zap list is refused, not ignored', async () => {
  for (const route of ['/internal/zaps?since=4000&limit=5', '/internal/zaps?sinse=4000', '/internal/zaps?foo=1']) {
    const response = await call('GET', route, 'internal-test-token');
    assert.equal(response.status, 400, route);
    assert.match(response.body.error, /only query parameter is since/);
  }
});

test('a bot reward cannot be recorded as a bounty prize', async () => {
  const before = rewards.length;
  for (const source of ['bounty', ' Bounty ']) {
    const response = await call('POST', '/internal/rewards', 'internal-test-token', {
      recipientOid: PEER,
      amountSats: 5,
      memo: 'Bounty: x',
      reward: { source, eventType: 'bounty' },
      idempotencyKey: 'reward-key-00000011',
    });
    assert.deepEqual([response.status, response.body.outcome], [400, 'not_paid']);
  }
  assert.equal(rewards.length, before);
});

test('a reward source that is not text is refused before any payment', async () => {
  const before = rewards.length;
  for (const source of [{ toString: null }, ['bounty'], null, true]) {
    const response = await call('POST', '/internal/rewards', 'internal-test-token', {
      recipientOid: PEER,
      amountSats: 5,
      memo: 'x',
      reward: { source },
      idempotencyKey: 'reward-key-00000012',
    });
    assert.deepEqual([response.status, response.body.outcome], [400, 'not_paid'], JSON.stringify(source));
  }
  assert.equal(rewards.length, before);
});

test("a bot reward cannot use a bounty's payment key", async () => {
  const before = rewards.length;
  const response = await call('POST', '/internal/rewards', 'internal-test-token', {
    recipientOid: PEER,
    amountSats: 5,
    memo: 'Bounty: x',
    reward: { source: 'github' },
    idempotencyKey: 'bounty-00000000-0000-4000-8000-000000000001',
  });
  assert.deepEqual([response.status, response.body.outcome], [400, 'not_paid']);
  assert.equal(rewards.length, before);
});

test('reward numbers must be whole and not negative', async () => {
  const before = rewards.length;
  for (const reward of [{ baseSats: -1 }, { bonusSats: 1.5 }, { level: -3 }]) {
    const response = await call('POST', '/internal/rewards', 'internal-test-token', {
      recipientOid: PEER,
      amountSats: 5,
      memo: 'x',
      reward,
      idempotencyKey: 'reward-key-00000009',
    });
    assert.deepEqual([response.status, response.body.outcome], [400, 'not_paid']);
  }
  assert.equal(rewards.length, before);
  const ok = await call('POST', '/internal/rewards', 'internal-test-token', {
    recipientOid: PEER,
    amountSats: 5,
    memo: 'x',
    reward: { baseSats: 0, bonusSats: 5 },
    idempotencyKey: 'reward-key-00000010',
  });
  assert.equal(ok.status, 200);
});

test('an admin removes one person: refused afterwards, nobody else touched, the list not marked complete', async () => {
  const GONE = '33333333-4444-4555-8666-777777777777';
  fake.add(nwcUrlFor(40), { balanceSats: 3 });
  store.upsertProfile({ oid: GONE, displayName: 'Leaver' });
  store.setAllowanceWallet(GONE, { walletId: 'nwc_gone', nwc: nwcUrlFor(40), lightningAddress: 'zaplie-gone@bank.example', source: 'operator' });
  const others = store.list().filter((person) => person.oid !== GONE).map((person) => person.oid);

  assert.equal((await call('DELETE', `/admin/people/${GONE}`)).status, 401);
  assert.equal((await call('DELETE', `/admin/people/${GONE}`, `Bearer ${ME}`)).status, 403);
  assert.equal((await call('DELETE', '/admin/people/not-an-oid', 'Bearer admin')).status, 400);
  assert.equal((await call('DELETE', '/admin/people/44444444-5555-4666-8777-888888888888', 'Bearer admin')).status, 404);

  const removed = await call('DELETE', `/admin/people/${GONE}`, 'Bearer admin');
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body, { removed: true });
  noSecret(removed.text);
  assert.equal(store.isComplete(), false);
  assert.deepEqual(store.list().map((person) => person.oid), others);

  assert.equal((await call('GET', `/internal/people/${GONE}`, 'internal-test-token')).status, 404);
  const ensured = await call('POST', '/internal/people/ensure', 'internal-test-token', { aadObjectId: GONE, displayName: 'Leaver' });
  assert.equal(ensured.status, 403);
  assert.equal(ensured.body.code, 'REMOVED');
  assert.match(ensured.body.error, /removed from Zaplie by an administrator/);
  assert.equal(store.get(GONE), null);

  // Adding them back is linking a wallet again; the tombstone goes.
  const relinked = await call('PUT', `/admin/people/${GONE}/allowance-wallet`, 'Bearer admin', {
    nwcUrl: nwcUrlFor(40),
    lightningAddress: 'zaplie-gone@bank.example',
  });
  assert.equal(relinked.status, 200);
  assert.equal(store.isRemoved(GONE), false);
  assert.equal((await call('POST', '/internal/people/ensure', 'internal-test-token', { aadObjectId: GONE })).status, 200);
});

test('marking the people list complete is its own admin action', async () => {
  assert.equal((await call('POST', '/admin/people/complete')).status, 401);
  assert.equal((await call('POST', '/admin/people/complete', `Bearer ${ME}`)).status, 403);
  assert.equal((await call('GET', '/admin/people', 'Bearer admin')).body.complete, false);
  assert.equal(store.isComplete(), false);
  // The route takes no body: anything but none or {} is refused, never ignored.
  const refused = await call('POST', '/admin/people/complete', 'Bearer admin', { complete: false });
  assert.equal(refused.status, 400);
  assert.deepEqual(refused.body, { error: 'this request takes no body' });
  assert.equal(store.isComplete(), false);
  const marked = await call('POST', '/admin/people/complete', 'Bearer admin', {});
  assert.equal(marked.status, 200);
  assert.deepEqual(marked.body, { complete: true });
  assert.equal(store.isComplete(), true);
  assert.equal((await call('GET', '/admin/people', 'Bearer admin')).body.complete, true);
  assert.equal((await call('POST', '/admin/people/complete', 'Bearer admin')).status, 200);
});

// --- the bot's re-ask, against a real gateway over a fake wallet ------------

const { NwcPaymentRefused, NwcPaymentUnknown } = require('./nwcWallet');
const { createSendZap } = require('./walletGateway');
const { createZapIdempotencyStore } = require('./zapIdempotencyStore');

const replay = { server: null, base: null, payCalls: 0, next: [] };
before(async () => {
  const sendZap = createSendZap({
    findCallerForZap: async (oid) => directory.requirePerson(oid),
    findRecipientForZap: async (oid) => store.get(oid),
    walletForZap: () => ({
      getBalanceSats: async () => 1000,
      payInvoice: async () => {
        replay.payCalls += 1;
        const step = replay.next.shift();
        await new Promise((resolve) => setTimeout(resolve, 30));
        if (step) return step();
        return { paymentHash: 'aa'.repeat(32), feesSats: 0 };
      },
    }),
    createInvoiceForZap: async () => ({ paymentRequest: 'lnbc120n1preplay' }),
    recordZap: () => {},
    idempotencyStore: createZapIdempotencyStore({ storePath: path.join(dir, 'replay-idempotency.json') }),
  });
  const app = express();
  app.use(express.json());
  app.use('/api/directory', createDirectoryRouter({ directory: () => directory, requireMsalOid, adminAuth, sendZap }));
  await new Promise((resolve, reject) => {
    replay.server = app.listen(0, () => {
      replay.base = `http://127.0.0.1:${replay.server.address().port}/api/directory`;
      resolve();
    });
    replay.server.once('error', reject);
  });
});
after(async () => {
  await new Promise((resolve) => replay.server.close(resolve));
});

const zapAgain = async (body) => {
  const response = await fetch(`${replay.base}/internal/zaps`, {
    method: 'POST',
    headers: { authorization: 'internal-test-token', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
};
const replayZap = (key, extra = {}) => ({ senderOid: ME, recipientOid: PEER, amountSats: 12, memo: 'again', idempotencyKey: key, ...extra });

test('the same zap asked twice at once pays once; asked again after success it replays', async () => {
  const start = replay.payCalls;
  const body = replayZap('replay-key-00000001');
  const [one, two] = await Promise.all([zapAgain(body), zapAgain(body)]);
  assert.deepEqual([one.status, one.body.outcome], [200, 'paid']);
  assert.deepEqual([two.status, two.body.outcome], [200, 'paid']);
  assert.equal(one.body.paymentHash, two.body.paymentHash);
  assert.equal(replay.payCalls - start, 1);

  const again = await zapAgain(body);
  assert.deepEqual([again.status, again.body.outcome, again.body.paymentHash], [200, 'paid', one.body.paymentHash]);
  assert.equal(replay.payCalls - start, 1);
});

test('asked again after an unknown outcome: still unknown, never paid twice', async () => {
  const start = replay.payCalls;
  replay.next.push(() => {
    throw new NwcPaymentUnknown('The wallet did not confirm the payment');
  });
  const body = replayZap('replay-key-00000002');
  const first = await zapAgain(body);
  assert.deepEqual([first.status, first.body.outcome], [503, 'unknown']);
  const second = await zapAgain(body);
  assert.deepEqual([second.status, second.body.outcome], [503, 'unknown']);
  assert.equal(replay.payCalls - start, 1);
});

test('asked again after a definite refusal: the key was released and the zap is tried once more', async () => {
  const start = replay.payCalls;
  replay.next.push(() => {
    throw new NwcPaymentRefused('The wallet budget for this period is used up.', 'QUOTA_EXCEEDED');
  });
  const body = replayZap('replay-key-00000003');
  const first = await zapAgain(body);
  assert.deepEqual([first.status, first.body.outcome, first.body.code], [409, 'not_paid', 'QUOTA_EXCEEDED']);
  const second = await zapAgain(body);
  assert.deepEqual([second.status, second.body.outcome], [200, 'paid']);
  assert.equal(replay.payCalls - start, 2);
});

test('one key for a different zap is refused with IDEMPOTENCY_KEY_REUSED, in flight or after', async () => {
  const start = replay.payCalls;
  const body = replayZap('replay-key-00000004');
  // Whichever arrives first pays; the other is the reuse.
  const answers = await Promise.all([zapAgain(body), zapAgain({ ...body, amountSats: 13 })]);
  const paid = answers.filter((answer) => answer.body.outcome === 'paid');
  const clash = answers.filter((answer) => answer.body.code === 'IDEMPOTENCY_KEY_REUSED');
  assert.equal(paid.length, 1);
  assert.deepEqual(clash.map((answer) => answer.status), [409]);
  const after = await zapAgain({ ...body, amountSats: 14 });
  assert.deepEqual([after.status, after.body.code], [409, 'IDEMPOTENCY_KEY_REUSED']);
  assert.equal(replay.payCalls - start, 1);
});

test('a zap to a removed person is refused as not paid', async () => {
  const LEFT = '55555555-6666-4777-8888-999999999999';
  store.upsertProfile({ oid: LEFT, displayName: 'Left' });
  store.setReceiveTarget(LEFT, { lightningAddress: 'left@bank.example' });
  directory.removePerson(LEFT, { by: 'admin' });
  const start = replay.payCalls;
  const response = await zapAgain(replayZap('replay-key-00000005', { recipientOid: LEFT }));
  assert.deepEqual([response.status, response.body.outcome], [409, 'not_paid']);
  assert.equal(replay.payCalls, start);
});
