const express = require('express');
const defaultService = require('./walletGateway');
const {
  extractBearerToken: defaultExtractBearerToken,
  verifyMsalPayload: defaultVerifyMsalPayload,
} = require('./msalValidator');
const { parseGuestAllowlist, tokenMemberVerdict } = require('./memberGate');
const { currentTenant } = require('./tenantContext');
const { readTenantSettings } = require('./tenantSettingsStore');
const { homeTenant } = require('./tenantConfig');
const { requireHomeTenant } = require('./tenantMiddleware');

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const INVOICE_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;
const BOLT11_PATTERN = /^ln[a-z0-9]+$/i;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._~-]{16,128}$/;

const validId = (value) => typeof value === 'string' && ID_PATTERN.test(value);

// Only a real JSON number is an amount. `Number()` would turn `true` into 1 and
// `['5']` into 5, which are not integer amount inputs.
// The bot's card path parses the typed string with `src/utils/satsAmount.ts`;
// this route never parses a string.
const parseAmount = (value, maxSats) => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    return null;
  }
  return value > 0 && value <= maxSats ? value : null;
};

// Pagination is validated, never clamped: a caller-supplied `10.5` or `1e3` is a
// bad request, not something to silently round into an LNbits query.
const parseBoundedInt = (value, { fallback, min, max }) => {
  if (value === undefined) {
    return fallback;
  }
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\+?\d+$/.test(value)
        ? Number.parseInt(value, 10)
        : NaN;
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max
    ? parsed
    : null;
};

// A body key the route does not read is a key the caller believed it could set.
// `aadObjectId` is the one that matters: authorization is derived from the
// verified token and never from the body, and refusing the key says so out loud
// instead of accepting the request and quietly ignoring it. The portal client
// sends exactly these fields.
const INVOICE_BODY_KEYS = new Set(['amount', 'memo']);
const PAYMENT_BODY_KEYS = new Set(['paymentRequest']);
const ZAP_BODY_KEYS = new Set(['recipientUserId', 'amount', 'memo']);

const hasOnlyKeys = (body, allowed) =>
  typeof body === 'object' &&
  body !== null &&
  !Array.isArray(body) &&
  Object.keys(body).every((key) => allowed.has(key));

const parseMemo = (value) =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= 500
    ? value.trim()
    : null;

const createWalletRouter = ({
  service = defaultService,
  extractBearerToken = defaultExtractBearerToken,
  verifyMsalPayload = defaultVerifyMsalPayload,
} = {}) => {
  const router = express.Router();

  router.use(async (req, res, next) => {
    const token = extractBearerToken(req);
    if (!token) {
      res.status(401).json({ error: 'missing credentials' });
      return;
    }
    try {
      const claims = await verifyMsalPayload(token);
      if (!claims || typeof claims.oid !== 'string' || claims.oid.length === 0) {
        throw new Error('token is missing the oid claim');
      }
      req.auth = {
        oid: claims.oid,
        roles: claims.roles || [],
        // Profile claims from the same verified token, used only to label a
        // newly provisioned person; authorization never reads them.
        name: typeof claims.name === 'string' ? claims.name : undefined,
        email:
          typeof claims.preferred_username === 'string'
            ? claims.preferred_username
            : typeof claims.email === 'string'
              ? claims.email
              : undefined,
        // Membership facts for the provisioning gate (memberGate.js): the
        // tenant, the acct optional claim (0 member, 1 guest) and the sign-in
        // name. Kept as issued; the gate decides what they mean. `email`
        // above is a label only and never reaches the gate.
        tid: typeof claims.tid === 'string' ? claims.tid : undefined,
        acct: claims.acct,
        preferredUsername:
          typeof claims.preferred_username === 'string'
            ? claims.preferred_username
            : undefined,
      };
      next();
    } catch (error) {
      console.error('Wallet gateway token validation failed:', error.message);
      res.status(401).json({ error: 'invalid token' });
    }
  });

  // Registered before assertCaller on purpose: this is how a signed-in
  // person who is not in the Zaplie directory yet gets added (an admin then
  // links or provisions their Allowance wallet). It only ever acts on the
  // verified token's own oid, creates nothing in a wallet backend and moves
  // no sats.
  //
  // It serves the same people the bot serves (src/services/memberGate.ts,
  // mirrored in memberGate.js): members of this tenant, and guests listed in
  // ZAPLIE_GUEST_ALLOWLIST. A verified token alone is not enough, as the
  // tenant's guests can obtain one too. Anyone the gate cannot place is
  // refused and nothing is created.
  router.post('/users/me', async (req, res, next) => {
    if (req.body !== undefined && !hasOnlyKeys(req.body, new Set())) {
      res.status(400).json({ error: 'invalid setup request' });
      return;
    }
    // Everything below is inside the try: an organisation settings file that
    // cannot be read reaches the router's error handler instead of becoming
    // an unhandled rejection that would stop the process.
    try {
      // A member of the organisation the request runs for (the token's own,
      // allowed tenant), or someone on that organisation's guest allow-list
      // (the one set in setup).
      const tenantGuests = readTenantSettings().guestAllowlist || [];
      // The deployment's list is KnowAll's: it lets guests into the home
      // organisation only. Any other organisation uses its own list (setup).
      const deploymentGuests = currentTenant() === homeTenant() ? process.env.ZAPLIE_GUEST_ALLOWLIST || '' : '';
      const verdict = tokenMemberVerdict(
        {
          oid: req.auth.oid,
          tid: req.auth.tid,
          acct: req.auth.acct,
          preferred_username: req.auth.preferredUsername,
        },
        currentTenant() || undefined,
        parseGuestAllowlist([deploymentGuests, ...tenantGuests].join(',')),
      );
      if (!verdict.allowed) {
        console.warn(`Directory provisioning refused (${verdict.reason}) for ${req.auth.oid}`);
        res.status(403).json({ error: 'not a member of this organisation' });
        return;
      }
      res.json(
        await service.ensureCaller({
          aadObjectId: req.auth.oid,
          displayName: req.auth.name,
          email: req.auth.email,
        }),
      );
    } catch (error) {
      next(error);
    }
  });

  router.use(async (req, _res, next) => {
    try {
      await service.assertCaller(req.auth.oid);
      next();
    } catch (error) {
      next(error);
    }
  });

  // Directory, feed, leaderboard and per-wallet payment history are
  // intentionally tenant-visible. Every other wallet route resolves the wallet
  // through the caller's own directory entry, so a wallet id alone grants
  // nothing.

  const asyncRoute = (handler) => async (req, res, next) => {
    try {
      await handler(req, res);
    } catch (error) {
      next(error);
    }
  };

  router.get('/users', asyncRoute(async (_req, res) => {
    res.json(await service.listUsers());
  }));

  router.get('/users/:userId/wallets', asyncRoute(async (req, res) => {
    if (!validId(req.params.userId)) {
      res.status(400).json({ error: 'invalid user id' });
      return;
    }
    res.json(await service.listUserWallets(req.params.userId));
  }));

  router.get('/wallets', asyncRoute(async (_req, res) => {
    res.json(await service.listAllWallets());
  }));

  router.get('/wallets/:walletId', asyncRoute(async (req, res) => {
    if (!validId(req.params.walletId)) {
      res.status(400).json({ error: 'invalid wallet id' });
      return;
    }
    res.json(await service.getWalletDetails(req.params.walletId, req.auth.oid));
  }));

  router.get('/wallets/:walletId/balance', asyncRoute(async (req, res) => {
    if (!validId(req.params.walletId)) {
      res.status(400).json({ error: 'invalid wallet id' });
      return;
    }
    res.json({
      balance: await service.getWalletBalance(req.params.walletId, req.auth.oid),
    });
  }));

  router.get('/wallets/:walletId/payments', asyncRoute(async (req, res) => {
    const limit = parseBoundedInt(req.query.limit, {
      fallback: 100,
      min: 1,
      max: 1000,
    });
    if (!validId(req.params.walletId) || limit === null) {
      res.status(400).json({ error: 'invalid payment history request' });
      return;
    }
    res.json(await service.listWalletPayments(req.params.walletId, limit));
  }));

  router.get('/wallets/:walletId/payments/:invoiceId', asyncRoute(async (req, res) => {
    if (
      !validId(req.params.walletId) ||
      !INVOICE_PATTERN.test(req.params.invoiceId)
    ) {
      res.status(400).json({ error: 'invalid wallet or invoice id' });
      return;
    }
    res.json(
      await service.getInvoicePayment(
        req.params.walletId,
        req.params.invoiceId,
        req.auth.oid,
      ),
    );
  }));

  router.get('/wallets/:walletId/paylinks', asyncRoute(async (req, res) => {
    if (!validId(req.params.walletId)) {
      res.status(400).json({ error: 'invalid wallet id' });
      return;
    }
    res.json(await service.getWalletPayLinks(req.params.walletId, req.auth.oid));
  }));

  router.post('/wallets/:walletId/invoices', asyncRoute(async (req, res) => {
    const amount = parseAmount(req.body?.amount, service.maxZapAmountSats());
    const memo = parseMemo(req.body?.memo);
    if (
      !hasOnlyKeys(req.body, INVOICE_BODY_KEYS) ||
      !validId(req.params.walletId) ||
      amount === null ||
      memo === null
    ) {
      res.status(400).json({ error: 'invalid invoice request' });
      return;
    }
    const invoice = await service.createOwnedInvoice({
      walletId: req.params.walletId,
      amount,
      memo,
      aadObjectId: req.auth.oid,
    });
    res.status(201).json(invoice);
  }));

  router.post('/wallets/:walletId/payments', asyncRoute(async (req, res) => {
    const paymentRequest = req.body?.paymentRequest;
    if (
      !hasOnlyKeys(req.body, PAYMENT_BODY_KEYS) ||
      !validId(req.params.walletId) ||
      typeof paymentRequest !== 'string' ||
      paymentRequest.length > 4096 ||
      !BOLT11_PATTERN.test(paymentRequest)
    ) {
      res.status(400).json({ error: 'invalid payment request' });
      return;
    }
    res.json(
      await service.payOwnedInvoice({
        walletId: req.params.walletId,
        paymentRequest,
        aadObjectId: req.auth.oid,
      }),
    );
  }));

  router.post('/zaps', asyncRoute(async (req, res) => {
    const amount = parseAmount(req.body?.amount, service.maxZapAmountSats());
    const memo = parseMemo(req.body?.memo);
    const idempotencyKey = req.get('Idempotency-Key');
    if (
      !hasOnlyKeys(req.body, ZAP_BODY_KEYS) ||
      !validId(req.body?.recipientUserId) ||
      amount === null ||
      memo === null ||
      !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey || '')
    ) {
      res.status(400).json({ error: 'invalid zap request' });
      return;
    }
    res.json(
      await service.sendZap({
        recipientUserId: req.body.recipientUserId,
        amount,
        memo,
        aadObjectId: req.auth.oid,
        idempotencyKey,
      }),
    );
  }));

  // The store is read with the deployment's one key (ZAPLIE_REWARDS_STORE_INKEY),
  // so it is the home organisation's until each organisation has its own
  // (docs/MULTI_TENANT.adoc).
  router.get('/rewards/:stallId', requireHomeTenant, asyncRoute(async (req, res) => {
    if (!validId(req.params.stallId)) {
      res.status(400).json({ error: 'invalid stall id' });
      return;
    }
    res.json(await service.getNostrRewards(req.params.stallId));
  }));

  router.get('/payments', asyncRoute(async (req, res) => {
    const limit = parseBoundedInt(req.query.limit, {
      fallback: 1000,
      min: 1,
      max: 10000,
    });
    const offset = parseBoundedInt(req.query.offset, {
      fallback: 0,
      min: 0,
      max: 1_000_000,
    });
    if (limit === null || offset === null) {
      res.status(400).json({ error: 'invalid pagination request' });
      return;
    }
    res.json(
      await service.getAllPayments({
        limit,
        offset,
        sortby: req.query.sortby,
        direction: req.query.direction,
      }),
    );
  }));

  router.use((error, req, res, _next) => {
    const status = Number.isInteger(error.status) ? error.status : 502;
    // Name the route that failed, so a 502 in the log can be tied to a request
    // without the masked body. The query string is dropped rather than logged.
    // The path is request-controlled, so it is passed as an argument and never
    // as the format string, which console would expand %s/%j from.
    const route = `${req.method} ${String(req.originalUrl || req.url || '').split('?')[0]}`;
    console.error('Wallet gateway request failed:', route, error.message);
    res.status(status).json({
      error:
        status >= 500 && !error.expose
          ? 'The wallet service is unavailable'
          : error.message,
    });
  });

  return router;
};

module.exports = createWalletRouter();
module.exports.createWalletRouter = createWalletRouter;
module.exports.parseAmount = parseAmount;
