// Tenant isolation end to end: real signed tokens (local keys per tenant),
// the real validator, tenant middleware, admin check, directory and setup
// routes, and the per-tenant data directory.
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = '11111111-1111-4111-8111-111111111111';
const CUSTOMER = '22222222-2222-4222-8222-222222222222';
const STRANGER = '33333333-3333-4333-8333-333333333333';
const CLIENT_ID = '99999999-9999-4999-8999-999999999999';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaplie-tenants-'));
process.env.ZAPLIE_DATA_DIR = dataDir;
process.env.ZAPLIE_STORE_KEY = 'e'.repeat(64);
process.env.AAD_TENANT_ID = HOME;
process.env.AAD_CLIENT_ID = CLIENT_ID;
process.env.ZAPLIE_ALLOWED_TENANTS = `${HOME},${CUSTOMER}`;
process.env.TAB_BACKEND_TOKEN = 'internal-test-token';

const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } = require('jose');
const { setKeyResolverForTests, verifyMsalPayload } = require('./msalValidator');
const { createTenantMiddleware, requireHomeTenant, tenantMiddleware } = require('./tenantMiddleware');
const { requireAdmin } = require('./adminAuth');
const { allowedTenants, isAllowedTenant } = require('./tenantConfig');
const { createDirectoryRouter } = require('./directoryRoutes');
const { createWalletRouter } = require('./walletRoutes');
const tenantRoutes = require('./tenantRoutes');
const { runWithTenant } = require('./tenantContext');
const { peopleStore, resetPeopleStoreForTests } = require('./peopleStore');
const { resetTenantMarkerForTests } = require('./dataPaths');

// server.js puts express-rate-limit in front of every route; the test apps
// do the same (js/missing-rate-limiting), with a limit no test can reach.
const testRateLimiter = () =>
  rateLimit({ windowMs: 60 * 1000, limit: 10000, standardHeaders: false, legacyHeaders: false });

const OID = (n) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const keys = {};
let server;
let base;

const token = async (
  tid,
  { oid = OID(1), roles = [], wids = [], signer = tid, issuerTid = tid, acct = 0, preferred_username } = {},
) =>
  new SignJWT({ tid, oid, roles, wids, acct, ...(preferred_username ? { preferred_username } : {}) })
    .setProtectedHeader({ alg: 'RS256', kid: `kid-${signer}` })
    .setIssuer(`https://login.microsoftonline.com/${issuerTid}/v2.0`)
    .setAudience(CLIENT_ID)
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(keys[signer].privateKey);

before(async () => {
  for (const tid of [HOME, CUSTOMER, STRANGER]) {
    keys[tid] = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(keys[tid].publicKey)), kid: `kid-${tid}`, alg: 'RS256' };
    keys[tid].jwks = createLocalJWKSet({ keys: [jwk] });
  }
  setKeyResolverForTests((tid) => keys[tid].jwks);
  resetPeopleStoreForTests();
  resetTenantMarkerForTests();

  runWithTenant(HOME, () => peopleStore().upsertProfile({ oid: OID(1), displayName: 'Home Person' }));
  runWithTenant(CUSTOMER, () => peopleStore().upsertProfile({ oid: OID(2), displayName: 'Customer Person' }));

  const app = express();
  app.use(testRateLimiter());
  app.use(express.json());
  app.use('/api', tenantMiddleware);
  app.use('/api/tenant', tenantRoutes);
  app.use('/api/directory', createDirectoryRouter());
  // Sign-in provisioning with a service that only answers: the gate in
  // front of it is what these tests are about. The rewards answer stands for
  // the deployment's one store. One router, mounted twice, as server.js does.
  const wallet = createWalletRouter({
    service: {
      ensureCaller: async () => ({ ok: true }),
      assertCaller: async () => {},
      getNostrRewards: async () => [{ id: 'home-product' }],
    },
  });
  app.use('/api/wallet', wallet);
  app.use('/api/lnbits', wallet);
  // Stands in for what server.js mounts behind the same guard (the allowance
  // sync, the GitHub App): it answers with the organisation it ran as.
  app.use('/api/home-only', requireHomeTenant, (req, res) => res.json({ tid: req.zaplie.tid }));
  app.get('/api/whoami', (req, res) => res.json({ tid: req.zaplie.tid }));
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      base = `http://127.0.0.1:${server.address().port}/api`;
      resolve();
    });
  });
});

after(async () => {
  try {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  } finally {
    setKeyResolverForTests(null);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

const call = async (method, route, bearer, { body, headers = {}, at = base } = {}) => {
  const response = await fetch(`${at}${route}`, {
    method,
    headers: {
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    // A request that never answers fails the test instead of hanging it;
    // the signal also covers reading the body below.
    signal: AbortSignal.timeout(5000),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

const peopleNames = (response) => response.body.people.map((person) => person.displayName);

test('a token from a tenant not on the allow-list is refused even with a valid signature', async () => {
  const stranger = await token(STRANGER, { roles: ['Zaplie.Admin'] });
  await assert.rejects(verifyMsalPayload(stranger), /tenant Zaplie does not serve/);
  assert.equal((await call('GET', '/directory/admin/people', stranger)).status, 401);
});

test('a token is checked against its own tenant: another tenant cannot vouch for it', async () => {
  // Claims the home tenant but is signed with the customer's key.
  const forged = await token(HOME, { roles: ['Zaplie.Admin'], signer: CUSTOMER });
  await assert.rejects(verifyMsalPayload(forged));
  // Signed by the customer but issued as the home tenant.
  const wrongIssuer = await token(CUSTOMER, { issuerTid: HOME });
  await assert.rejects(verifyMsalPayload(wrongIssuer));
});

test('each organisation\'s admin sees only its own people', async () => {
  const home = await call('GET', '/directory/admin/people', await token(HOME, { roles: ['Zaplie.Admin'] }));
  const customer = await call('GET', '/directory/admin/people', await token(CUSTOMER, { oid: OID(2), roles: ['Zaplie.Admin'] }));
  assert.deepEqual(peopleNames(home), ['Home Person']);
  assert.deepEqual(peopleNames(customer), ['Customer Person']);
  // Each organisation's file lives in its own place; the root is the home tenant's.
  assert.ok(fs.existsSync(path.join(dataDir, 'tenants', CUSTOMER, 'people.json')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'tenant.json'), 'utf8')).tid, HOME);
});

test('a customer admin cannot reach the home organisation, whatever header they send', async () => {
  const customerAdmin = await token(CUSTOMER, { oid: OID(2), roles: ['Zaplie.Admin', 'Zaplie.PlatformOperator'] });
  const response = await call('GET', '/directory/admin/people', customerAdmin, {
    headers: { 'X-Zaplie-Act-As-Tenant': HOME },
  });
  assert.equal(response.status, 403);
  const platform = await call('GET', '/tenant/platform/tenants', customerAdmin);
  assert.equal(platform.status, 403);
});

test('a Global Administrator is a Zaplie admin of their own tenant without the app role', async () => {
  const globalAdmin = await token(CUSTOMER, { oid: OID(3), wids: ['62e90394-69f5-4237-9190-012177145e10'] });
  const response = await call('GET', '/directory/admin/people', globalAdmin);
  assert.equal(response.status, 200);
  assert.deepEqual(peopleNames(response), ['Customer Person']);
  const plain = await token(CUSTOMER, { oid: OID(4) });
  assert.equal((await call('GET', '/directory/admin/people', plain)).status, 403);
});

test('KnowAll\'s platform operator may read another organisation, and only read', async () => {
  const operator = await token(HOME, { oid: OID(9), roles: ['Zaplie.PlatformOperator'] });
  const read = await call('GET', '/directory/admin/people', operator, { headers: { 'X-Zaplie-Act-As-Tenant': CUSTOMER } });
  assert.equal(read.status, 200);
  assert.deepEqual(peopleNames(read), ['Customer Person']);
  const write = await call('PUT', `/directory/admin/people/${OID(2)}/allowance-wallet`, operator, {
    headers: { 'X-Zaplie-Act-As-Tenant': CUSTOMER },
    body: { nwcUrl: 'nostr+walletconnect://x' },
  });
  assert.equal(write.status, 403);
  const tenants = await call('GET', '/tenant/platform/tenants', operator);
  assert.deepEqual(tenants.body.tenants.map((entry) => [entry.tid, entry.people]).sort(), [[HOME, 1], [CUSTOMER, 1]].sort());
  // Not a stranger tenant, which is not allowed at all.
  const stranger = await call('GET', '/directory/admin/people', operator, { headers: { 'X-Zaplie-Act-As-Tenant': STRANGER } });
  assert.equal(stranger.status, 403);
});

test('a set but invalid platform tenant means no platform operator, not the home tenant', async () => {
  const saved = process.env.ZAPLIE_PLATFORM_TENANT_ID;
  const operator = await token(HOME, { oid: OID(9), roles: ['Zaplie.PlatformOperator'] });
  const actAs = { headers: { 'X-Zaplie-Act-As-Tenant': CUSTOMER } };
  try {
    // A typo in the setting fails closed: the role counts from no tenant.
    for (const value of ['not-a-tenant', `${HOME}x`]) {
      process.env.ZAPLIE_PLATFORM_TENANT_ID = value;
      const read = await call('GET', '/directory/admin/people', operator, actAs);
      assert.equal(read.status, 403, `platform tenant ${JSON.stringify(value)}`);
      assert.equal((await call('GET', '/tenant/platform/tenants', operator)).status, 403);
    }
    // Unset or blank still means the home tenant.
    for (const value of [undefined, '', '   ']) {
      if (value === undefined) delete process.env.ZAPLIE_PLATFORM_TENANT_ID;
      else process.env.ZAPLIE_PLATFORM_TENANT_ID = value;
      const read = await call('GET', '/directory/admin/people', operator, actAs);
      assert.equal(read.status, 200, `platform tenant ${JSON.stringify(value)}`);
    }
  } finally {
    if (saved === undefined) delete process.env.ZAPLIE_PLATFORM_TENANT_ID;
    else process.env.ZAPLIE_PLATFORM_TENANT_ID = saved;
  }
});

test('a malformed act-as tenant is refused, not ignored', async () => {
  const operator = await token(HOME, { oid: OID(9), roles: ['Zaplie.PlatformOperator'] });
  const plain = await token(CUSTOMER, { oid: OID(4) });
  for (const bearer of [operator, plain]) {
    for (const value of ['not-a-tenant', `${CUSTOMER}x`, '']) {
      const response = await call('GET', '/whoami', bearer, { headers: { 'X-Zaplie-Act-As-Tenant': value } });
      assert.equal(response.status, 400, `act-as ${JSON.stringify(value)}`);
      assert.deepEqual(response.body, { error: 'invalid X-Zaplie-Act-As-Tenant' });
    }
  }
  // Absent, or naming the caller's own tenant (in any case): its own organisation.
  assert.deepEqual((await call('GET', '/whoami', plain)).body, { tid: CUSTOMER });
  const own = await call('GET', '/whoami', plain, { headers: { 'X-Zaplie-Act-As-Tenant': CUSTOMER.toUpperCase() } });
  assert.deepEqual(own.body, { tid: CUSTOMER });
  const acting = await call('GET', '/whoami', operator, { headers: { 'X-Zaplie-Act-As-Tenant': CUSTOMER } });
  assert.deepEqual(acting.body, { tid: CUSTOMER });
});

test('the setup page is for that organisation\'s IT or Zaplie admins, and saves per tenant', async () => {
  const appAdmin = await token(CUSTOMER, { oid: OID(5), wids: ['9b895d92-2cd3-44c7-9d02-a6ac2d5ea5c3'] });
  const me = await call('GET', '/tenant/me', appAdmin);
  assert.deepEqual(me.body.roles, { zaplieAdmin: false, setupAdmin: true, platformOperator: false });
  assert.equal(me.body.tid, CUSTOMER);

  const saved = await call('PUT', '/tenant/setup', appAdmin, {
    body: { adminsGroupId: 'ABCDEF01-2345-4678-9abc-def012345678', guestAllowlist: ['@partner.example', 'Ann@Partner.example'] },
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.settings.guestAllowlist, ['@partner.example', 'ann@partner.example']);

  const homeMe = await call('GET', '/tenant/me', await token(HOME, { roles: ['Zaplie.Admin'] }));
  assert.equal(homeMe.body.settings.adminsGroupId, null);

  const member = await token(CUSTOMER, { oid: OID(6) });
  assert.equal((await call('PUT', '/tenant/setup', member, { body: { adminsGroupId: null } })).status, 403);
  assert.equal((await call('PUT', '/tenant/setup', appAdmin, { body: { adminsGroupId: 'not-a-guid' } })).status, 400);
  assert.equal((await call('PUT', '/tenant/setup', appAdmin, { body: { somethingElse: 1 } })).status, 400);
});

test('the bot names its organisation, which must be allowed', async () => {
  const internal = { authorization: 'internal-test-token' };
  const customer = await call('GET', '/directory/internal/people', null, { headers: { ...internal, 'X-Zaplie-Tenant': CUSTOMER } });
  assert.deepEqual(peopleNames(customer), ['Customer Person']);
  const home = await call('GET', '/directory/internal/people', null, { headers: internal });
  assert.deepEqual(peopleNames(home), ['Home Person']);
  const stranger = await call('GET', '/directory/internal/people', null, { headers: { ...internal, 'X-Zaplie-Tenant': STRANGER } });
  assert.equal(stranger.status, 403);
});

test('what the deployment shares is the home organisation\'s only', async () => {
  const homeAdmin = await token(HOME, { roles: ['Zaplie.Admin'] });
  assert.deepEqual((await call('POST', '/home-only', homeAdmin)).body, { tid: HOME });
  // A token-less browser callback (GitHub's redirect) runs as the home tenant.
  assert.equal((await call('GET', '/home-only', null)).status, 200);

  const customerAdmin = await token(CUSTOMER, { oid: OID(2), roles: ['Zaplie.Admin'] });
  assert.equal((await call('POST', '/home-only', customerAdmin)).status, 403);
  const customerGlobalAdmin = await token(CUSTOMER, { oid: OID(3), wids: ['62e90394-69f5-4237-9190-012177145e10'] });
  assert.equal((await call('POST', '/home-only', customerGlobalAdmin)).status, 403);
  // Nor the platform operator while acting for another organisation.
  const operator = await token(HOME, { oid: OID(9), roles: ['Zaplie.PlatformOperator'] });
  const acting = await call('GET', '/home-only', operator, { headers: { 'X-Zaplie-Act-As-Tenant': CUSTOMER } });
  assert.equal(acting.status, 403);
  // The bot, when it names another organisation.
  const bot = await call('GET', '/home-only', null, {
    headers: { authorization: 'internal-test-token', 'X-Zaplie-Tenant': CUSTOMER },
  });
  assert.equal(bot.status, 403);
});

test('the rewards store is the home organisation\'s only, on both paths', async () => {
  const homeMember = await token(HOME);
  const customerMember = await token(CUSTOMER, { oid: OID(2) });
  const operator = await token(HOME, { oid: OID(9), roles: ['Zaplie.PlatformOperator'] });
  for (const area of ['/wallet', '/lnbits']) {
    const home = await call('GET', `${area}/rewards/stall-1`, homeMember);
    assert.equal(home.status, 200, area);
    assert.deepEqual(home.body, [{ id: 'home-product' }], area);

    const customer = await call('GET', `${area}/rewards/stall-1`, customerMember);
    assert.equal(customer.status, 403, area);
    assert.deepEqual(customer.body, { error: 'not available for this organisation yet' }, area);

    // Nor the platform operator while acting for another organisation.
    const acting = await call('GET', `${area}/rewards/stall-1`, operator, {
      headers: { 'X-Zaplie-Act-As-Tenant': CUSTOMER },
    });
    assert.equal(acting.status, 403, area);
  }
});

test('only the bot\'s own token makes X-Zaplie-Tenant count', async () => {
  for (const authorization of ['anything', 'Basic Zm9vOmJhcg==', 'internal-test-token-but-wrong']) {
    const response = await call('GET', '/whoami', null, { headers: { authorization, 'X-Zaplie-Tenant': CUSTOMER } });
    assert.deepEqual(response.body, { tid: HOME });
  }
  const bot = await call('GET', '/whoami', null, {
    headers: { authorization: 'internal-test-token', 'X-Zaplie-Tenant': CUSTOMER },
  });
  assert.deepEqual(bot.body, { tid: CUSTOMER });
});

test('another organisation has no Treasury: its reward is refused before anything is paid', async () => {
  process.env.ZAPLIE_TREASURY_NWC = 'nostr+walletconnect://never-opened';
  try {
    const response = await call('POST', '/directory/internal/rewards', null, {
      headers: { authorization: 'internal-test-token', 'X-Zaplie-Tenant': CUSTOMER },
      body: { recipientOid: OID(2), recipientLabel: 'Customer Person', amountSats: 5, memo: 'reward', idempotencyKey: 'tenant-treasury-0001' },
    });
    assert.equal(response.status, 403);
    assert.equal(response.body.outcome, 'not_paid');
    assert.match(response.body.error, /no Treasury/);
  } finally {
    delete process.env.ZAPLIE_TREASURY_NWC;
  }
});

// A second app on its own port, for the cases the shared app cannot stand
// for (a different middleware); closed when the callback is done.
const withApp = async (mount, run) => {
  const app = express();
  app.use(testRateLimiter());
  app.use(express.json());
  mount(app);
  const other = await new Promise((resolve) => {
    const listening = app.listen(0, () => resolve(listening));
  });
  try {
    return await run(`http://127.0.0.1:${other.address().port}/api`);
  } finally {
    other.closeAllConnections?.();
    await new Promise((resolve) => other.close(resolve));
  }
};

test('a Bearer token the middleware could not verify is refused, not served as the home organisation', async () => {
  const customerAdmin = await token(CUSTOMER, { oid: OID(2), roles: ['Zaplie.Admin'] });
  await withApp(
    (app) => {
      app.use(
        '/api',
        // On the route itself too: CodeQL does not follow the app-wide
        // limiter in withApp into this callback.
        testRateLimiter(),
        createTenantMiddleware({
          verifyMsalPayload: async () => {
            throw new Error('keys unavailable');
          },
        }),
      );
      app.use('/api/directory', createDirectoryRouter());
    },
    async (at) => {
      const response = await call('GET', '/directory/admin/people', customerAdmin, { at });
      assert.equal(response.status, 401);
      assert.deepEqual(response.body, { error: 'invalid token' });
    },
  );
});

test('an admin token for another organisation than the request is refused', async () => {
  const customerAdmin = await token(CUSTOMER, { oid: OID(2), roles: ['Zaplie.Admin'] });
  const req = {
    method: 'GET',
    headers: { authorization: `Bearer ${customerAdmin}` },
    zaplie: { tid: HOME, actingAsPlatform: false },
  };
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  let nextCalled = false;
  await requireAdmin(req, res, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 403);
});

test('what the deployment shares is refused to a named organisation when the home tenant is not configured', () => {
  const saved = process.env.AAD_TENANT_ID;
  delete process.env.AAD_TENANT_ID;
  try {
    const recorder = () => ({
      statusCode: 200,
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(body) {
        this.body = body;
        return this;
      },
    });
    const res = recorder();
    let nextCalled = false;
    requireHomeTenant({ zaplie: { tid: CUSTOMER } }, res, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);

    let homeNext = false;
    requireHomeTenant({ zaplie: { tid: null } }, recorder(), () => {
      homeNext = true;
    });
    assert.equal(homeNext, true);
  } finally {
    if (saved === undefined) delete process.env.AAD_TENANT_ID;
    else process.env.AAD_TENANT_ID = saved;
  }
});

test('setup is refused when the token is for another organisation than the request', async () => {
  const appAdmin = await token(CUSTOMER, { oid: OID(5), wids: ['9b895d92-2cd3-44c7-9d02-a6ac2d5ea5c3'] });
  const homeConfig = path.join(dataDir, 'tenant-config.json');
  await withApp(
    (app) => {
      app.use('/api', testRateLimiter(), (req, _res, next) => {
        req.zaplie = { tid: HOME, actingAsPlatform: false };
        runWithTenant(HOME, next);
      });
      app.use('/api/tenant', tenantRoutes);
    },
    async (at) => {
      const response = await call('PUT', '/tenant/setup', appAdmin, { at, body: { adminsGroupId: null } });
      assert.equal(response.status, 403);
      assert.equal(fs.existsSync(homeConfig), false);
    },
  );
});

test('the home tenant stays accepted when the allow-list names only a customer', () => {
  const env = { AAD_TENANT_ID: HOME, ZAPLIE_ALLOWED_TENANTS: CUSTOMER };
  assert.equal(isAllowedTenant(HOME, env), true);
  assert.deepEqual([...allowedTenants(env)].sort(), [HOME, CUSTOMER].sort());
});

test("KnowAll's guest allow-list does not admit guests into another organisation", async () => {
  // A domain only the deployment lists (the customer's own list, saved in
  // the setup test above, names @partner.example).
  process.env.ZAPLIE_GUEST_ALLOWLIST = '@knowall-partner.example';
  try {
    const guest = { oid: OID(7), acct: 1, preferred_username: 'eve@knowall-partner.example' };
    const customer = await call('POST', '/wallet/users/me', await token(CUSTOMER, guest));
    assert.equal(customer.status, 403);
    const home = await call('POST', '/wallet/users/me', await token(HOME, guest));
    assert.equal(home.status, 200);
  } finally {
    delete process.env.ZAPLIE_GUEST_ALLOWLIST;
  }
});

// Replaces the customer's settings file with one that does not parse for
// the length of `run`, then puts the old one back.
const withUnreadableCustomerSettings = async (run) => {
  const file = path.join(dataDir, 'tenants', CUSTOMER, 'tenant-config.json');
  const saved = fs.existsSync(file) ? fs.readFileSync(file) : null;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{ nope');
  try {
    await run();
  } finally {
    if (saved) fs.writeFileSync(file, saved);
    else fs.rmSync(file, { force: true });
  }
};

test('an unreadable settings file is an error answer, not a crash', async () => {
  await withUnreadableCustomerSettings(async () => {
    const response = await call('GET', '/tenant/me', await token(CUSTOMER, { oid: OID(2) }));
    assert.equal(response.status, 500);
    assert.equal(response.body.error, 'the organisation settings are unavailable');
  });
  // The process is alive and still serves the home organisation.
  assert.equal((await call('GET', '/tenant/me', await token(HOME))).status, 200);
});

test('sign-in provisioning answers an error when the settings file is unreadable', async () => {
  await withUnreadableCustomerSettings(async () => {
    const response = await call('POST', '/wallet/users/me', await token(CUSTOMER, { oid: OID(2) }));
    assert.ok(response.status >= 500, `status ${response.status}`);
    assert.equal(typeof response.body.error, 'string');
  });
  assert.equal((await call('POST', '/wallet/users/me', await token(HOME))).status, 200);
});

test('the platform operator acting as the home organisation cannot start the GitHub App setup', async () => {
  // KnowAll runs the platform from another tenant than the deployment's home.
  const saved = process.env.ZAPLIE_PLATFORM_TENANT_ID;
  process.env.ZAPLIE_PLATFORM_TENANT_ID = CUSTOMER;
  try {
    await withApp(
      (app) => {
        app.use('/api', testRateLimiter(), tenantMiddleware);
        app.use('/api/setup', requireHomeTenant, require('./setupRoutes'));
      },
      async (at) => {
        // The manifest carries signed admin state, and GitHub's token-less
        // callback stores deployment-wide credentials with it: it is a write.
        const operator = await token(CUSTOMER, { oid: OID(9), roles: ['Zaplie.PlatformOperator'] });
        const acting = await call('GET', '/setup/github/manifest', operator, {
          at,
          headers: { 'X-Zaplie-Act-As-Tenant': HOME },
        });
        assert.equal(acting.status, 403);
        assert.equal(acting.body.action, undefined);

        const homeAdmin = await token(HOME, { roles: ['Zaplie.Admin'] });
        const own = await call('GET', '/setup/github/manifest', homeAdmin, { at });
        assert.equal(own.status, 200);
        assert.match(own.body.action, /state=/);
      },
    );
  } finally {
    if (saved === undefined) delete process.env.ZAPLIE_PLATFORM_TENANT_ID;
    else process.env.ZAPLIE_PLATFORM_TENANT_ID = saved;
  }
});
