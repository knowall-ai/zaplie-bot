// The /api/bounties routes on a real Express app with stubbed MSAL and a
// stubbed Treasury wallet behind the real payReward and idempotency store:
// who may call what, what is refused, and that an award pays at most once.
process.env.TAB_BACKEND_TOKEN = 'test-internal-token';
process.env.AAD_TENANT_ID = 'test-tenant';
process.env.AAD_CLIENT_ID = 'test-client';

const assert = require('node:assert/strict');
const { after, before, beforeEach, test } = require('node:test');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');

const ADMIN_TOKEN = 'admin-token';
const USER_TOKEN = 'user-token';
const ADMIN_OID = '11111111-2222-3333-4444-555555555555';
const WINNER = { oid: '00000000-0000-4000-8000-000000000001', displayName: 'Poppie', receive: { lightningAddress: 'poppie@wallet.example' } };
const RUNNER_UP = { oid: '00000000-0000-4000-8000-000000000002', displayName: 'Ollie', receive: { lightningAddress: 'ollie@wallet.example' } };
const NO_ADDRESS = { oid: '00000000-0000-4000-8000-000000000003', displayName: 'Pennie', receive: { lightningAddress: null } };
const ADMIN_PERSON = { oid: ADMIN_OID, displayName: 'Admin', receive: { lightningAddress: 'admin@wallet.example' } };
const PEOPLE = new Map([WINNER, RUNNER_UP, NO_ADDRESS, ADMIN_PERSON].map((person) => [person.oid, person]));

// When set, each request's first token check (requireAdmin) passes and the next one fails.
let callerUnresolved = false;
let claimReads = 0;
const claimsFor = (token) => {
  if (token !== ADMIN_TOKEN && token !== USER_TOKEN) throw new Error('invalid token');
  return {
    oid: token === ADMIN_TOKEN ? ADMIN_OID : '99999999-2222-3333-4444-555555555555',
    roles: token === ADMIN_TOKEN ? ['Zaplie.Admin'] : [],
  };
};
const validatorPath = require.resolve('./msalValidator');
require.cache[validatorPath] = {
  id: validatorPath,
  filename: validatorPath,
  loaded: true,
  exports: {
    verifyMsalPayload: async (token) => claimsFor(token),
    verifyMsalToken: async (token) => claimsFor(token).oid,
    verifyMsalClaims: async (token) => {
      claimReads += 1;
      if (callerUnresolved && claimReads % 2 === 0) throw new Error('token expired');
      return claimsFor(token);
    },
    extractBearerToken: (req) => {
      const header = req.headers.authorization || '';
      return header.startsWith('Bearer ') ? header.slice(7) : null;
    },
  },
};

const { createBountyRouter, validateBounty, awardKey } = require('./bountyRoutes');
const { createBountyStore } = require('./bountyStore');
const { createPayReward } = require('./walletGateway');
const { createZapIdempotencyStore, scopeDigest } = require('./zapIdempotencyStore');
const { NwcPaymentRefused, NwcPaymentUnknown } = require('./nwcWallet');

const NOW = Date.parse('2026-12-11T12:00:00Z');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaplie-bounties-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

let store;
let payReward;
let payments; // invoices the Treasury was asked to pay
let recorded;
let payBehavior; // (paymentRequest) => result, or throws
let idempotencyNowMs; // the payment-key store's clock
let afterKeyCheck; // runs between the route's key pre-check and the payment
let run = 0;
const DAY_MS = 24 * 60 * 60 * 1000;
const idempotencyPath = () => path.join(dir, `idempotency-${run}.json`);

const createStack = () => {
  run += 1;
  idempotencyNowMs = NOW;
  callerUnresolved = false;
  afterKeyCheck = async () => {};
  store = createBountyStore({ filePath: path.join(dir, `bounties-${run}.json`), now: () => NOW });
  payments = [];
  recorded = [];
  payBehavior = () => ({ paymentHash: 'ee'.repeat(32) });
  payReward = createPayReward({
    findRecipient: async (oid) => PEOPLE.get(oid) || null,
    treasuryWallet: () => ({
      payInvoice: async (paymentRequest) => {
        payments.push(paymentRequest);
        return payBehavior(paymentRequest);
      },
    }),
    createInvoiceForReward: async (recipient) => ({ paymentRequest: `lnbc1${recipient.oid.slice(-4)}` }),
    recordReward: (entry) => recorded.push(entry),
    idempotencyStore: createZapIdempotencyStore({
      storePath: idempotencyPath(),
      now: () => new Date(idempotencyNowMs).toISOString(),
    }),
  });
};

const app = express();
app.use(express.json());
app.use(
  '/api/bounties',
  createBountyRouter({
    store: () => store,
    findPerson: async (oid) => PEOPLE.get(oid) || null,
    payReward: (input) => payReward(input),
    rewardKeyState: async (key) => {
      const state = await payReward.keyState(key);
      await afterKeyCheck();
      return state;
    },
    cap: () => 10000,
    now: () => NOW,
  }),
);

const REQUEST_TIMEOUT_MS = 10_000;
const STARTUP_TIMEOUT_MS = 5_000;
const SHUTDOWN_TIMEOUT_MS = 5_000;

// Fails with `message` unless `condition()` holds within `timeoutMs`.
const waitFor = async (condition, message, timeoutMs = 5_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms: ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

let server;
let base;
before(async () => {
  let timer;
  await new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('test server did not start')), STARTUP_TIMEOUT_MS);
    server = app.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
    server.once('error', reject);
  }).finally(() => clearTimeout(timer));
});
after(async () => {
  // A request left hanging by a failed test must not keep the suite alive.
  server.closeAllConnections?.();
  let timer;
  await Promise.race([
    new Promise((resolve) => server.close(resolve)),
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('test server did not close')), SHUTDOWN_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
});
beforeEach(createStack);

// `authorization` replaces the bearer token: the bot sends its shared token bare.
const call = (method, route, token, body, authorization = token ? `Bearer ${token}` : null) =>
  new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      `${base}/api/bounties${route}`,
      {
        method,
        headers: {
          ...(authorization ? { Authorization: authorization } : {}),
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        let text = '';
        res.on('data', (chunk) => {
          text += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
      },
    );
    req.on('error', reject);
    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      req.destroy(new Error(`${method} ${route} got no answer within ${REQUEST_TIMEOUT_MS}ms`));
    });
    if (payload) req.write(payload);
    req.end();
  });

const VALID = { title: 'Win the KnowAll quiz', description: 'Top score on Friday.', prizeSats: 2100, deadline: '2026-12-18' };

const createBounty = async (overrides = {}) => {
  const response = await call('POST', '/', ADMIN_TOKEN, { ...VALID, ...overrides });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.bounty;
};

test('everyone signed in reads the list; nobody reads it anonymously', async () => {
  await createBounty();
  assert.equal((await call('GET', '/')).status, 401);
  const listed = await call('GET', '/', USER_TOKEN);
  assert.equal(listed.status, 200);
  assert.equal(listed.body.bounties.length, 1);
  assert.equal(listed.body.bounties[0].status, 'open');
  assert.equal(listed.body.maxPrizeSats, 10000);
  assert.equal(listed.body.bounties[0].createdBy, undefined, 'no admin id leaves the server');
});

test('a non-admin gets 403 on create, award and cancel, and nothing changes', async () => {
  const bounty = await createBounty();
  assert.equal((await call('POST', '/', USER_TOKEN, VALID)).status, 403);
  assert.equal((await call('POST', `/${bounty.id}/award`, USER_TOKEN, { winnerOid: WINNER.oid })).status, 403);
  assert.equal((await call('POST', `/${bounty.id}/cancel`, USER_TOKEN)).status, 403);
  assert.equal((await call('POST', '/', null, VALID)).status, 401);
  assert.equal((await call('POST', `/${bounty.id}/award`, null, { winnerOid: WINNER.oid })).status, 401);
  assert.equal(payments.length, 0);
  assert.equal(store.list().length, 1);
  assert.equal(store.get(bounty.id).status, 'open');
});

test('validation: title, prize and deadline', async () => {
  const refused = [
    { title: '' },
    { title: '   ' },
    { title: 'x'.repeat(121) },
    { title: 'two\nlines' },
    { title: 42 },
    { description: 'y'.repeat(2001) },
    { description: 'bell\u0007' },
    { prizeSats: 0 },
    { prizeSats: -5 },
    { prizeSats: 1.5 },
    { prizeSats: '2100' },
    { prizeSats: 10001 },
    { prizeSats: Number.MAX_SAFE_INTEGER + 1 },
    { deadline: '18/12/2026' },
    { deadline: '2026-02-30' },
    { deadline: '2026-12-10' },
    { deadline: '2032-01-01' },
    { extra: true },
  ];
  for (const overrides of refused) {
    const response = await call('POST', '/', ADMIN_TOKEN, { ...VALID, ...overrides });
    assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(overrides).slice(0, 60)}`);
  }
  assert.equal(store.list().length, 0);

  const ok = await createBounty({ title: `  ${'x'.repeat(120)}  `, description: undefined, deadline: null, prizeSats: 10000 });
  assert.equal(ok.title, 'x'.repeat(120));
  assert.equal(ok.description, '');
  assert.equal(ok.deadline, null);
  assert.equal((await createBounty({ deadline: '2026-12-11' })).deadline, '2026-12-11', 'today is allowed');
});

test('a malformed prize ceiling refuses a new bounty as 503', () => {
  assert.throws(
    () => validateBounty(VALID, { nowMs: NOW, cap: () => { throw new Error('REWARDS_MAX_AMOUNT_SATS must be a positive integer'); } }),
    (error) => error.status === 503,
  );
});

test('an award pays the winner once from the Treasury and closes the bounty', async () => {
  const bounty = await createBounty();
  const awarded = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid });
  assert.equal(awarded.status, 200, JSON.stringify(awarded.body));
  assert.equal(awarded.body.outcome, 'paid');
  assert.equal(awarded.body.bounty.status, 'awarded');
  assert.equal(awarded.body.bounty.award.winnerName, 'Poppie');
  assert.equal(awarded.body.bounty.award.amountSats, 2100);
  assert.ok(awarded.body.bounty.award.awardedAt);
  assert.deepEqual(payments, ['lnbc10001']);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].amountSats, 2100);
  assert.equal(recorded[0].memo, 'Bounty: Win the KnowAll quiz');
  assert.deepEqual(recorded[0].reward, { source: 'bounty', eventType: 'bounty' });

  // A second award, for anyone, never pays again.
  const again = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, 'ALREADY_AWARDED');
  const other = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: RUNNER_UP.oid });
  assert.equal(other.status, 409);
  assert.equal((await call('POST', `/${bounty.id}/cancel`, ADMIN_TOKEN)).status, 409);
  assert.equal(payments.length, 1);
});

test('a double click pays once', async () => {
  const bounty = await createBounty();
  let releasePayment;
  const gate = new Promise((resolve) => {
    releasePayment = resolve;
  });
  payBehavior = async () => {
    await gate;
    return { paymentHash: 'ee'.repeat(32) };
  };
  let results;
  try {
    // Two clicks in the same instant, before either reaches the wallet.
    const first = call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid });
    const second = call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid });
    // The award has recorded its intent and is waiting on the wallet.
    await waitFor(() => payments.length > 0, 'the award never reached the Treasury wallet');
    const third = call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid });
    const other = call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: RUNNER_UP.oid });
    await waitFor(() => store.get(bounty.id).status === 'awarding', 'the intent was not recorded');
    // Sent last and refused at once: by its answer the other clicks have arrived.
    await other;
    releasePayment();
    results = await Promise.all([first, second, third, other]);
  } finally {
    releasePayment();
  }
  assert.deepEqual(
    results.slice(0, 2).map((result) => result.status),
    [200, 200],
    'both clicks get the one payment',
  );
  // A late click either shares the payment or finds the bounty awarded.
  assert.ok(
    results[2].status === 200 || results[2].body.code === 'ALREADY_AWARDED',
    `late click: ${results[2].status}`,
  );
  assert.equal(results[3].status, 409, 'another winner mid-award is refused');
  assert.equal(payments.length, 1);
  assert.equal(store.get(bounty.id).status, 'awarded');
  assert.equal(store.get(bounty.id).award.winnerOid, WINNER.oid);
});

test('a winner with no receive target is refused before any intent is recorded', async () => {
  const bounty = await createBounty();
  const refused = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: NO_ADDRESS.oid });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'NO_RECEIVE_TARGET');
  assert.match(refused.body.error, /Pennie has not set up where they receive/);
  assert.equal(store.get(bounty.id).status, 'open');
  assert.equal(store.get(bounty.id).award, null);
  assert.equal(payments.length, 0);

  assert.equal((await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: '00000000-0000-4000-8000-0000000000ff' })).status, 404);
  assert.equal((await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: 'poppie@wallet.example' })).status, 400);
  assert.equal((await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid, amountSats: 1 })).status, 400);
  assert.equal((await call('POST', '/00000000-0000-4000-8000-000000000999/award', ADMIN_TOKEN, { winnerOid: WINNER.oid })).status, 404);
});

test('an admin cannot award a bounty to themselves', async () => {
  const bounty = await createBounty();
  const refused = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: ADMIN_OID });
  assert.equal(refused.status, 409);
  assert.equal(store.get(bounty.id).status, 'open');
  assert.equal(payments.length, 0);
});

test('an admin who can no longer be identified awards nothing, themselves or anyone else', async () => {
  const bounty = await createBounty();
  callerUnresolved = true;
  claimReads = 0;
  for (const winnerOid of [ADMIN_OID, WINNER.oid]) {
    const refused = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid });
    assert.equal(refused.status, 401);
    assert.equal(refused.body.code, 'CALLER_UNRESOLVED');
    assert.match(refused.body.error, /sign-in could not be confirmed/);
  }
  assert.equal(store.get(bounty.id).status, 'open');
  assert.equal(store.get(bounty.id).award, null);
  assert.equal(payments.length, 0);
  callerUnresolved = false;
  assert.equal((await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid })).status, 200);
  assert.equal(store.get(bounty.id).award.by, ADMIN_OID);
});

test('an open bounty locked by the documented restore step cannot be awarded or cancelled', async () => {
  const bounty = await createBounty();
  const docs = fs.readFileSync(path.join(__dirname, '../../docs/DEPLOYMENT.adoc'), 'utf8');
  const award = JSON.parse(/`(\{"winnerOid": null[^`]*\})`/.exec(docs)[1]);
  const bountiesPath = path.join(dir, `bounties-${run}.json`);
  const file = JSON.parse(fs.readFileSync(bountiesPath, 'utf8'));
  Object.assign(file.bounties[0], { status: 'awarding', award });
  fs.writeFileSync(bountiesPath, JSON.stringify(file));

  const refused = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'AWARD_IN_PROGRESS');
  assert.equal((await call('POST', `/${bounty.id}/cancel`, ADMIN_TOKEN)).status, 409);
  const listed = await call('GET', '/', USER_TOKEN);
  assert.equal(listed.body.bounties[0].award.winnerName, 'to be confirmed');
  assert.equal(payments.length, 0);
});

test('a refused payment shows the error and leaves the bounty open; a retry then pays once', async () => {
  const bounty = await createBounty();
  payBehavior = () => {
    throw new NwcPaymentRefused('The wallet does not have enough sats for this payment.', 'INSUFFICIENT_BALANCE');
  };
  const failed = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid });
  assert.equal(failed.status, 409);
  assert.equal(failed.body.outcome, 'not_paid');
  assert.match(failed.body.error, /not paid: The wallet does not have enough sats/);
  assert.match(failed.body.error, /still open/);
  assert.equal(failed.body.bounty.status, 'open');
  assert.match(failed.body.bounty.note, /Award to Poppie failed/);
  assert.equal(store.get(bounty.id).status, 'open');

  // Open again: it can be cancelled, or awarded (even to someone else).
  payBehavior = () => ({ paymentHash: 'ee'.repeat(32) });
  const retried = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: RUNNER_UP.oid });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.equal(retried.body.bounty.award.winnerName, 'Ollie');
  assert.equal(retried.body.bounty.note, null);
  assert.equal(recorded.length, 1);
});

test('a payment with an unknown outcome locks the bounty to its winner and never pays twice', async () => {
  const bounty = await createBounty();
  payBehavior = () => {
    throw new NwcPaymentUnknown('no answer from the wallet');
  };
  const unknown = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid });
  assert.equal(unknown.status, 503);
  assert.equal(unknown.body.outcome, 'unknown');
  assert.equal(unknown.body.bounty.status, 'awarding');
  assert.match(unknown.body.error, /Do not award it again/);

  payBehavior = () => ({ paymentHash: 'ee'.repeat(32) });
  assert.equal((await call('POST', `/${bounty.id}/cancel`, ADMIN_TOKEN)).status, 409);
  const other = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: RUNNER_UP.oid });
  assert.equal(other.status, 409);
  assert.equal(other.body.code, 'AWARD_IN_PROGRESS');
  const retry = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid });
  assert.equal(retry.status, 503, 'the same award replays the unknown outcome');
  assert.equal(payments.length, 1, 'the Treasury was asked to pay once');
  assert.equal(store.get(bounty.id).status, 'awarding');
});

// begin() reads the TTL before it writes a key, so a broken value makes the
// payment fail to start with no key left behind.
const withBrokenKeyStore = async (operation) => {
  const before = process.env.ZAP_IDEMPOTENCY_TTL_DAYS;
  process.env.ZAP_IDEMPOTENCY_TTL_DAYS = '0';
  try {
    return await operation();
  } finally {
    if (before === undefined) delete process.env.ZAP_IDEMPOTENCY_TTL_DAYS;
    else process.env.ZAP_IDEMPOTENCY_TTL_DAYS = before;
  }
};

test('a first award that fails before its payment key is written leaves the bounty open', async () => {
  const bounty = await createBounty();
  const failed = await withBrokenKeyStore(() =>
    call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid }),
  );
  assert.equal(failed.status, 503);
  assert.equal(failed.body.outcome, 'not_paid', JSON.stringify(failed.body));
  assert.match(failed.body.error, /could not be started/);
  assert.equal(failed.body.bounty.status, 'open');
  assert.equal(payments.length, 0);

  const retried = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.equal(payments.length, 1);
});

test('a first award stays locked when the payment keys cannot be read, before or after it fails', async () => {
  const bounty = await createBounty();
  fs.writeFileSync(idempotencyPath(), '{ broken');
  const failed = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid });
  assert.equal(failed.status, 503);
  assert.equal(failed.body.outcome, 'unknown');
  assert.equal(store.get(bounty.id).status, 'awarding');
  assert.equal(payments.length, 0);
});

test('a first award that fails to start stays locked when a key for it is on file', async () => {
  const bounty = await createBounty();
  const realPayReward = payReward;
  payReward = async (input) => {
    await realPayReward(input);
    throw new Error('lock cleanup failed');
  };
  payReward.keyState = realPayReward.keyState;
  const failed = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid });
  assert.equal(failed.status, 503);
  assert.equal(failed.body.outcome, 'unknown');
  assert.equal(store.get(bounty.id).status, 'awarding');
});

test('a resumed award whose payment fails to start is never reopened', async () => {
  const bounty = await paidThenCrashed({ paidAgoMs: DAY_MS });
  const realPayReward = payReward;
  payReward = async () => {
    throw new Error('Zap idempotency lock timed out');
  };
  payReward.keyState = realPayReward.keyState;
  // The key is there for the pre-check and gone by the time it fails.
  afterKeyCheck = async () => fs.rmSync(idempotencyPath(), { force: true });
  const failed = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid });
  assert.equal(failed.status, 503);
  assert.equal(failed.body.outcome, 'unknown');
  assert.equal(store.get(bounty.id).status, 'awarding');
});

test('only an admin reads the payment note of a bounty', async () => {
  const bounty = await createBounty();
  payBehavior = () => {
    throw new NwcPaymentRefused('poppie@wallet.example accepts 1 to 100 sats.', 'OTHER');
  };
  const failed = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid });
  assert.match(failed.body.bounty.note, /poppie@wallet\.example/);
  const asAdmin = await call('GET', '/', ADMIN_TOKEN);
  assert.match(asAdmin.body.bounties[0].note, /poppie@wallet\.example/);
  // Signed-in people and the bot (the shared token) get no note.
  const asUser = await call('GET', '/', USER_TOKEN);
  assert.equal(asUser.status, 200);
  assert.equal(asUser.body.bounties[0].note, null);
  assert.doesNotMatch(JSON.stringify(asUser.body), /wallet\.example/);
  const asBot = await call('GET', '/', null, undefined, 'test-internal-token');
  assert.equal(asBot.status, 200);
  assert.equal(asBot.body.bounties[0].note, null);
});

test('a crash after paying but before closing the bounty is finished by a retry, not paid again', async () => {
  const bounty = await createBounty();
  // The intent was written and the payment went through; the process died
  // before the bounty was marked awarded.
  store.beginAward(bounty.id, { winnerOid: WINNER.oid, winnerName: 'Poppie' });
  await payReward({
    recipientOid: WINNER.oid,
    recipientLabel: 'Poppie',
    amountSats: 2100,
    memo: 'Bounty: Win the KnowAll quiz',
    reward: { source: 'bounty', eventType: 'bounty' },
    idempotencyKey: awardKey(bounty.id),
  });
  assert.equal(payments.length, 1);
  assert.equal(store.get(bounty.id).status, 'awarding');

  const retry = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.bounty.status, 'awarded');
  assert.equal(payments.length, 1);
});

// The crash case above, with the payment key out of reach: a succeeded key
// is pruned ZAP_IDEMPOTENCY_TTL_DAYS (default 30) after it settled, the next
// time any payment starts, or the key file can be lost in a restore.
const paidThenCrashed = async ({ paidAgoMs }) => {
  const bounty = await createBounty();
  store.beginAward(bounty.id, { winnerOid: WINNER.oid, winnerName: 'Poppie' });
  idempotencyNowMs = NOW - paidAgoMs;
  await payReward({
    recipientOid: WINNER.oid,
    recipientLabel: 'Poppie',
    amountSats: 2100,
    memo: 'Bounty: Win the KnowAll quiz',
    reward: { source: 'bounty', eventType: 'bounty' },
    idempotencyKey: awardKey(bounty.id),
  });
  idempotencyNowMs = NOW;
  assert.equal(payments.length, 1);
  return bounty;
};

// bounties.json changed outside the portal: a hand edit, or an older copy
// put back in a restore.
const editBounty = (id, edit) => {
  const bountiesPath = path.join(dir, `bounties-${run}.json`);
  const file = JSON.parse(fs.readFileSync(bountiesPath, 'utf8'));
  edit(file.bounties.find((entry) => entry.id === id));
  fs.writeFileSync(bountiesPath, JSON.stringify(file));
};

test('a resumed award whose key is on file for other terms stays locked', async () => {
  const bounty = await paidThenCrashed({ paidAgoMs: 0 });
  editBounty(bounty.id, (entry) => {
    entry.title = 'Win the KnowAll Quiz';
  });
  const retry = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid });
  assert.equal(store.get(bounty.id).status, 'awarding', 'a paid award is never reopened');
  assert.equal(retry.status, 409);
  assert.equal(retry.body.code, 'NEEDS_RECONCILIATION');
  assert.equal(retry.body.outcome, 'unknown');
  assert.match(retry.body.error, /may belong to an earlier award/);
  assert.equal(payments.length, 1);
});

test("an award over a key that holds another winner's paid prize locks the bounty", async () => {
  const bounty = await createBounty();
  assert.equal((await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid })).status, 200);
  // An older bounties.json comes back in a restore: the bounty reads open again.
  editBounty(bounty.id, (entry) => Object.assign(entry, { status: 'open', award: null, note: null }));
  const other = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: RUNNER_UP.oid });
  assert.equal(store.get(bounty.id).status, 'awarding', 'the key shows a payment: not awardable again');
  assert.equal(other.status, 409);
  assert.equal(other.body.code, 'NEEDS_RECONCILIATION');
  assert.equal(other.body.outcome, 'unknown');
  assert.equal(payments.length, 1);
});

const assertNeedsReconciliation = async (bounty) => {
  const retry = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid });
  assert.equal(retry.status, 409, JSON.stringify(retry.body));
  assert.equal(retry.body.code, 'NEEDS_RECONCILIATION');
  assert.equal(retry.body.outcome, 'unknown');
  assert.match(retry.body.error, /reconciliation against the Treasury/);
  assert.equal(retry.body.bounty.status, 'awarding');
  assert.equal(payments.length, 1, 'the prize is never paid a second time');
  assert.equal(store.get(bounty.id).status, 'awarding');
  // Still locked: neither another winner nor a cancel gets through.
  assert.equal((await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: RUNNER_UP.oid })).status, 409);
  assert.equal((await call('POST', `/${bounty.id}/cancel`, ADMIN_TOKEN)).status, 409);
  assert.equal(payments.length, 1);
};

test('a retry after the payment key was pruned by a later payment never pays again', async () => {
  const bounty = await paidThenCrashed({ paidAgoMs: 31 * DAY_MS });
  // Any other Treasury payment starting now prunes the 31-day-old key.
  await payReward({
    recipientOid: RUNNER_UP.oid,
    amountSats: 5,
    memo: 'GitHub: PR merged',
    idempotencyKey: 'reward-delivery-0001',
  });
  assert.equal(await payReward.keyState(awardKey(bounty.id)), null, 'the key really is gone');
  assert.equal(payments.length, 2);
  payments.length = 1; // count only the bounty's own payment from here on
  await assertNeedsReconciliation(bounty);
});

test('a retry with an expired key still on file is refused rather than replayed', async () => {
  // Past its TTL but not yet pruned: begin would still replay it, never pay
  // again. The route is stricter and refuses it before payReward runs.
  const bounty = await paidThenCrashed({ paidAgoMs: 31 * DAY_MS });
  assert.notEqual(await payReward.keyState(awardKey(bounty.id)), null);
  await assertNeedsReconciliation(bounty);
});

test('a retry with a key within a day of expiry is refused', async () => {
  const bounty = await paidThenCrashed({ paidAgoMs: 29.5 * DAY_MS });
  await assertNeedsReconciliation(bounty);
});

test('a retry after the payment-key file was lost is refused', async () => {
  const bounty = await paidThenCrashed({ paidAgoMs: 0 });
  fs.rmSync(idempotencyPath());
  await assertNeedsReconciliation(bounty);
});

// The pre-check passes, then the key goes before the payer reads it: only
// the payer's replay-only begin, under the key store's lock, stops a payment.
test('a key deleted after the route checked it is refused by the payer, not paid', async () => {
  const bounty = await paidThenCrashed({ paidAgoMs: 0 });
  afterKeyCheck = async () => {
    fs.rmSync(idempotencyPath());
  };
  await assertNeedsReconciliation(bounty);
});

test('a key pruned by another payment after the route checked it is refused by the payer, not paid', async () => {
  const bounty = await paidThenCrashed({ paidAgoMs: 28 * DAY_MS });
  afterKeyCheck = async () => {
    afterKeyCheck = async () => {};
    // Three days on, another Treasury payment starts and prunes the key.
    idempotencyNowMs = NOW + 3 * DAY_MS;
    await payReward({ recipientOid: RUNNER_UP.oid, amountSats: 5, memo: 'GitHub: PR merged', idempotencyKey: 'reward-delivery-0002' });
    assert.equal(await payReward.keyState(awardKey(bounty.id)), null, 'the key really is gone');
    payments.length = 1; // count only the bounty's own payment
  };
  await assertNeedsReconciliation(bounty);
});

test('a reward caller without replayOnly still pays new work (the default is off)', async () => {
  const paid = await payReward({ recipientOid: WINNER.oid, amountSats: 5, memo: 'GitHub: PR merged', idempotencyKey: 'reward-delivery-0003' });
  assert.equal(paid.payment_hash, 'ee'.repeat(32));
  assert.equal(payments.length, 1);
  await assert.rejects(
    payReward({ recipientOid: WINNER.oid, amountSats: 5, memo: 'x', idempotencyKey: 'reward-delivery-0004', replayOnly: true }),
    (error) => error.code === 'REPLAY_UNAVAILABLE' && error.paymentOutcome === 'unknown',
  );
  assert.equal(payments.length, 1);
});

// docs/DEPLOYMENT.adoc, Reconciling a bounty award: reopening an unpaid award
// in bounties.json is not enough while its key is on file; removing the key
// filed under the documented digest lets a fresh award pay, once.
test('a reconciled unpaid award needs its key removed too, under the documented digest', async () => {
  const bounty = await createBounty();
  payBehavior = () => {
    throw new NwcPaymentUnknown('no answer from the wallet');
  };
  assert.equal((await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid })).status, 503);
  assert.equal(payments.length, 1);
  payBehavior = () => ({ paymentHash: 'ee'.repeat(32) });

  const digest = scopeDigest({ aadObjectId: 'treasury', idempotencyKey: `bounty-${bounty.id}` });
  const keys = JSON.parse(fs.readFileSync(idempotencyPath(), 'utf8'));
  assert.equal(keys.records[digest].state, 'failed', 'the documented digest finds the entry');

  // The operator confirmed it was not paid and reopened only the bounty.
  const bountiesPath = path.join(dir, `bounties-${run}.json`);
  const reopen = () => {
    const file = JSON.parse(fs.readFileSync(bountiesPath, 'utf8'));
    Object.assign(file.bounties.find((entry) => entry.id === bounty.id), { status: 'open', award: null, note: null });
    fs.writeFileSync(bountiesPath, JSON.stringify(file));
  };
  reopen();
  const blocked = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid });
  assert.equal(blocked.status, 503, 'the leftover key refuses before any payment');
  assert.equal(blocked.body.bounty.status, 'awarding', 'and the bounty goes back to awarding');
  assert.equal(payments.length, 1);

  // With the key removed as documented, a fresh award pays once.
  reopen();
  delete keys.records[digest];
  fs.writeFileSync(idempotencyPath(), JSON.stringify(keys));
  const paid = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  assert.equal(paid.body.bounty.status, 'awarded');
  assert.equal(payments.length, 2);
});

test('an admin cancels an open bounty without paying; a cancelled one cannot be awarded', async () => {
  const bounty = await createBounty();
  assert.equal((await call('POST', `/${bounty.id}/cancel`, ADMIN_TOKEN, { reason: 'x' })).status, 400);
  const cancelled = await call('POST', `/${bounty.id}/cancel`, ADMIN_TOKEN);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.bounty.status, 'cancelled');
  assert.ok(cancelled.body.bounty.cancelledAt);
  assert.equal((await call('POST', `/${bounty.id}/cancel`, ADMIN_TOKEN)).status, 409);
  const award = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid });
  assert.equal(award.status, 409);
  assert.equal(payments.length, 0);
});

test('an unreadable bounty file is an error, never an empty list', async () => {
  fs.writeFileSync(path.join(dir, `bounties-${run}.json`), '{ broken');
  const response = await call('GET', '/', USER_TOKEN);
  assert.equal(response.status, 500);
  assert.equal(response.body.error, 'bounties are unavailable');
});

test('a check-only award never starts a payment: 409 unless the bounty is awarding for that winner', async () => {
  // The Check payment button was drawn while the bounty was awarding; by the
  // click it may be open again (another admin's attempt was refused).
  const bounty = await createBounty();
  const open = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid, checkOnly: true });
  assert.equal(open.status, 409, JSON.stringify(open.body));
  assert.equal(open.body.code, 'NOT_AWARDING');
  assert.equal(open.body.bounty.status, 'open');
  assert.equal(store.get(bounty.id).status, 'open');
  assert.equal(store.get(bounty.id).award, null);
  assert.equal(payments.length, 0);

  assert.equal((await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid, checkOnly: 'yes' })).status, 400);

  payBehavior = () => {
    throw new NwcPaymentUnknown('no answer from the wallet');
  };
  assert.equal((await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid })).status, 503);
  assert.equal(payments.length, 1);
  const other = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: RUNNER_UP.oid, checkOnly: true });
  assert.equal(other.status, 409);
  assert.equal(other.body.code, 'NOT_AWARDING');

  // Awarding for this winner: the check replays the stored result, nothing new is sent.
  payBehavior = () => ({ paymentHash: 'ee'.repeat(32) });
  const checked = await call('POST', `/${bounty.id}/award`, ADMIN_TOKEN, { winnerOid: WINNER.oid, checkOnly: true });
  assert.equal(checked.status, 503, JSON.stringify(checked.body));
  assert.equal(checked.body.outcome, 'unknown');
  assert.equal(checked.body.bounty.status, 'awarding');
  assert.equal(checked.body.bounty.award.winnerOid, WINNER.oid);
  assert.equal(payments.length, 1, 'a check never sends a payment');
});
