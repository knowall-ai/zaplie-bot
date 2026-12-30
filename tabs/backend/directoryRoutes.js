// filepath: tabs/backend/directoryRoutes.js
// The people directory over HTTP. Three audiences, three credentials:
//
//   /me/*        the signed-in person (verified MSAL token): see their own
//                Allowance balance, register where they receive zaps.
//   /admin/*     Zaplie.Admin: see who is set up, onboard people: link an
//                Allowance wallet by NWC connection + Lightning address
//                (any wallet backend), or provision several at once with a
//                provisioner and a token pasted for that one request.
//   /internal/*  the bot (shared TAB_BACKEND_TOKEN): resolve and provision
//                people, pay a zap or a reward, read balances and zaps.
//
// No credential ever leaves this server: every person goes out through
// toPublicPerson. The bot holds no wallet access of its own; it asks this
// backend to pay, and payments only ever go to a directory member, resolved
// here from their Entra id (an invoice or address from a client is never
// paid).
const express = require('express');
const authMiddleware = require('./authMiddleware');
const { requireAdmin } = require('./adminAuth');
const { requireMsalOid: defaultRequireMsalOid } = require('./requireMsalOid');
const { walletDirectory: defaultDirectory } = require('./walletDirectory');
const { normalizeOid, toPublicPerson } = require('./peopleStore');
const gateway = require('./walletGateway');
const {
  PERIOD_SECONDS,
  availableProvisioners,
  createProvisioner: defaultCreateProvisioner,
} = require('./walletProvisioner');
const { zapRecords: defaultZapRecords } = require('./zapRecordStore');
const { allowedAddressDomains } = require('./lnurlPay');

// Public domain names only (for the Wallet page's hint). With '*' any public
// domain is accepted, so no list is given (empty means any).
const receiveDomains = () => {
  const allowed = allowedAddressDomains();
  return allowed.has('*') ? [] : [...allowed];
};

const RECEIVE_BODY_KEYS = new Set(['lightningAddress']);
const LINK_BODY_KEYS = new Set(['nwcUrl', 'lightningAddress', 'displayName', 'replace']);
const PROVISION_BODY_KEYS = new Set(['provisioner', 'token', 'people', 'budgetSats', 'period']);
const PROVISION_PERSON_KEYS = new Set(['oid', 'displayName']);
const MAX_PROVISION_BATCH = 25;
const MAX_BUDGET_SATS = 10_000_000;
const ENSURE_BODY_KEYS = new Set(['aadObjectId', 'displayName', 'email']);
const ZAP_BODY_KEYS = new Set(['senderOid', 'recipientOid', 'amountSats', 'memo', 'idempotencyKey']);
const REWARD_BODY_KEYS = new Set([
  'recipientOid',
  'recipientLabel',
  'amountSats',
  'memo',
  'reward',
  'idempotencyKey',
]);
const REWARD_FIELDS = new Set(['eventType', 'repo', 'source', 'baseSats', 'bonusSats', 'level']);

const hasOnlyKeys = (body, allowed) =>
  typeof body === 'object' &&
  body !== null &&
  !Array.isArray(body) &&
  Object.keys(body).every((key) => allowed.has(key));

const optionalString = (value, max) =>
  value === undefined || value === null || (typeof value === 'string' && value.length <= max);

// Reward details are labels and sats: a number is a whole number of 0 or more.
// `bounty` marks a prize an admin awarded (bountyRoutes.js). Operators tell the
// two apart by it when they reconcile the Treasury, so the bot cannot claim it.
const validReward = (reward) =>
  reward === undefined ||
  (hasOnlyKeys(reward, REWARD_FIELDS) &&
    Object.values(reward).every(
      (value) => (typeof value === 'string' && value.length <= 200) || (Number.isSafeInteger(value) && value >= 0),
    ) &&
    (typeof reward.source !== 'string' || reward.source.trim().toLowerCase() !== 'bounty'));

// Bounty awards pay under `bounty-<id>` in the same Treasury scope
// (bountyRoutes.js awardKey). The bot's own keys are digests, so a reward
// under that prefix could only take or read a bounty's payment record.
const isBountyKey = (key) => typeof key === 'string' && key.startsWith('bounty-');

// `since` (Unix seconds): absent lists everything; anything else must be a
// whole positive number, so a typo never silently widens the list.
const SINCE_PATTERN = /^[1-9]\d{0,11}$/;

// A machine-readable code the bot can act on (REMOVED, IDEMPOTENCY_KEY_REUSED,
// PAYMENT_IN_PROGRESS, ...). Codes are written by this backend, never free text.
const errorCode = (error) =>
  typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code) ? { code: error.code } : {};

const createDirectoryRouter = ({
  directory = defaultDirectory,
  requireMsalOid = defaultRequireMsalOid,
  internalAuth = authMiddleware,
  adminAuth = requireAdmin,
  sendZap = (input) => gateway.sendZap(input),
  payReward = (input) => gateway.payReward(input),
  zapRecords = defaultZapRecords,
  createProvisioner = defaultCreateProvisioner,
  forgetBalance = (walletId) => gateway.forgetBalance(walletId),
} = {}) => {
  const router = express.Router();

  const route = (handler) => async (req, res, next) => {
    try {
      await handler(req, res);
    } catch (error) {
      next(error);
    }
  };

  // --- the signed-in person ------------------------------------------------

  router.get(
    '/me',
    route(async (req, res) => {
      const oid = await requireMsalOid(req, res);
      if (!oid) return;
      const person = directory().requirePerson(oid);
      let balances = { allowanceSats: null, budget: null };
      try {
        balances = await directory().balancesFor(oid);
      } catch (error) {
        // A balance read failing must not hide the registration form.
        console.warn('Directory balances unavailable:', error.message);
      }
      res.json({ ...toPublicPerson(person), ...balances, receiveDomains: receiveDomains() });
    }),
  );

  router.put(
    '/me/receive',
    route(async (req, res) => {
      const oid = await requireMsalOid(req, res);
      if (!oid) return;
      const body = req.body;
      if (
        !hasOnlyKeys(body, RECEIVE_BODY_KEYS) ||
        body.lightningAddress === undefined ||
        !optionalString(body.lightningAddress, 320)
      ) {
        res.status(400).json({ error: 'send lightningAddress' });
        return;
      }
      const person = await directory().setReceiveTarget(oid, { lightningAddress: body.lightningAddress });
      res.json(toPublicPerson(person));
    }),
  );

  // --- operators -----------------------------------------------------------

  router.get(
    '/admin/people',
    adminAuth,
    route(async (_req, res) => {
      const store = directory().store();
      res.json({
        provisioners: availableProvisioners(),
        people: store.list().map(toPublicPerson),
        complete: store.isComplete ? store.isComplete() : false,
      });
    }),
  );

  // Removes one person: their record and wallet connection go, they are
  // refused until an admin links them again, and the next allowance sync
  // deletes their schedule. Nobody else is touched; the list is not marked
  // complete (that is the separate action below).
  router.delete(
    '/admin/people/:oid',
    adminAuth,
    route(async (req, res) => {
      const oid = normalizeOid(req.params.oid);
      if (!oid) {
        res.status(400).json({ error: 'send an Entra object id' });
        return;
      }
      const walletId = directory().store().get(oid)?.allowance?.walletId || null;
      const result = directory().removePerson(oid, { by: 'Zaplie.Admin' });
      if (walletId) forgetBalance(walletId);
      res.json(result);
    }),
  );

  // The admin's statement that everyone who should have an allowance is in
  // the list. From then on the allowance sync reads every schedule for
  // someone not in the list as a leaver's (still under its in-flight, drift
  // and mass-delete guards).
  router.post(
    '/admin/people/complete',
    adminAuth,
    route(async (req, res) => {
      // No body, or {}: anything else (say { complete: false }) is refused
      // rather than read as "mark it complete".
      if (req.body !== undefined && !hasOnlyKeys(req.body, new Set())) {
        res.status(400).json({ error: 'this request takes no body' });
        return;
      }
      res.json(directory().markComplete());
    }),
  );

  // An existing link is replaced only with `replace: true`: the list an admin
  // picks from can be old, and an object id can be typed by hand.
  router.put(
    '/admin/people/:oid/allowance-wallet',
    adminAuth,
    route(async (req, res) => {
      const oid = normalizeOid(req.params.oid);
      const body = req.body;
      if (
        !oid ||
        !hasOnlyKeys(body, LINK_BODY_KEYS) ||
        typeof body.nwcUrl !== 'string' ||
        body.nwcUrl.length > 2048 ||
        !optionalString(body.lightningAddress, 320) ||
        !optionalString(body.displayName, 256) ||
        (body.replace !== undefined && typeof body.replace !== 'boolean')
      ) {
        res.status(400).json({ error: 'send the Entra object id, the NWC connection string and the Lightning address' });
        return;
      }
      const { person, balanceSats } = await directory().linkAllowanceWallet({
        oid,
        displayName: body.displayName,
        nwcUrl: body.nwcUrl,
        lightningAddress: body.lightningAddress,
        onlyIfUnset: body.replace !== true,
      });
      res.json({ person: toPublicPerson(person), balanceSats });
    }),
  );

  // Onboards up to MAX_PROVISION_BATCH people with a provisioner. The token
  // is read from this request's body, handed to the provisioner and dropped
  // with the request: never stored, never logged (this route logs nothing
  // from the body), never echoed. Per-person results, one 200 for the batch.
  router.post(
    '/admin/people/provision',
    adminAuth,
    route(async (req, res) => {
      const body = req.body;
      const valid =
        hasOnlyKeys(body, PROVISION_BODY_KEYS) &&
        typeof body.provisioner === 'string' &&
        typeof body.token === 'string' &&
        body.token.length <= 4096 &&
        Array.isArray(body.people) &&
        body.people.length > 0 &&
        body.people.length <= MAX_PROVISION_BATCH &&
        body.people.every(
          (entry) =>
            hasOnlyKeys(entry, PROVISION_PERSON_KEYS) &&
            typeof entry.oid === 'string' &&
            optionalString(entry.displayName, 256),
        ) &&
        Number.isSafeInteger(body.budgetSats) &&
        body.budgetSats > 0 &&
        body.budgetSats <= MAX_BUDGET_SATS &&
        typeof body.period === 'string' &&
        Object.prototype.hasOwnProperty.call(PERIOD_SECONDS, body.period);
      if (!valid) {
        res.status(400).json({
          error: `send provisioner, token, 1-${MAX_PROVISION_BATCH} people, budgetSats and period (daily, weekly or monthly)`,
        });
        return;
      }
      const provisioner = createProvisioner(body.provisioner, { token: body.token });
      const results = await directory().provisionPeople({
        provisioner,
        people: body.people.map((entry) => ({ oid: entry.oid, displayName: entry.displayName })),
        budgetSats: body.budgetSats,
        refreshSeconds: PERIOD_SECONDS[body.period],
      });
      res.json({ results });
    }),
  );

  // --- the bot -------------------------------------------------------------

  router.use('/internal', internalAuth);

  router.get(
    '/internal/people',
    route(async (_req, res) => {
      res.json({ people: directory().store().list().map(toPublicPerson) });
    }),
  );

  // The bot calls this on every turn of a member it has already gated
  // (src/services/memberGate.ts), so it provisions like a portal sign-in.
  router.post(
    '/internal/people/ensure',
    route(async (req, res) => {
      const body = req.body;
      if (
        !hasOnlyKeys(body, ENSURE_BODY_KEYS) ||
        !normalizeOid(body.aadObjectId) ||
        !optionalString(body.displayName, 256) ||
        !optionalString(body.email, 320)
      ) {
        res.status(400).json({ error: 'invalid person' });
        return;
      }
      const result = await directory().ensurePerson({
        oid: body.aadObjectId,
        displayName: body.displayName,
        email: body.email,
      });
      res.json({
        person: toPublicPerson(result.person),
        created: result.created,
        awaitingOperator: result.awaitingOperator,
      });
    }),
  );

  router.get(
    '/internal/people/:oid',
    route(async (req, res) => {
      const person = directory().store().get(req.params.oid);
      if (!person) {
        res.status(404).json({ error: 'not in the directory' });
        return;
      }
      res.json({ person: toPublicPerson(person) });
    }),
  );

  router.get(
    '/internal/people/:oid/balances',
    route(async (req, res) => {
      res.json(await directory().balancesFor(req.params.oid));
    }),
  );

  // A payment answer always says whether money may have left: `outcome`
  // 'not_paid' (safe to retry) or 'unknown' (reconcile, never retry blind).
  const payRoute = (pay) =>
    route(async (req, res) => {
      try {
        const result = await pay(req, res);
        if (result) res.json({ paymentHash: result.payment_hash, outcome: 'paid' });
      } catch (error) {
        const status = Number.isInteger(error.status) ? error.status : 502;
        const outcome = error.paymentOutcome === 'not_paid' ? 'not_paid' : 'unknown';
        console.error('Directory payment failed:', req.path, outcome, error.message);
        res.status(status).json({
          error: status >= 500 && !error.expose ? 'the payment could not be completed' : error.message,
          outcome,
          ...errorCode(error),
        });
      }
    });

  // A zap between two directory members, both named by Entra id. The
  // recipient's invoice is made here from their registered address.
  router.post(
    '/internal/zaps',
    payRoute(async (req, res) => {
      const body = req.body;
      if (!hasOnlyKeys(body, ZAP_BODY_KEYS) || !normalizeOid(body.senderOid)) {
        res.status(400).json({ error: 'invalid zap', outcome: 'not_paid' });
        return null;
      }
      return sendZap({
        aadObjectId: normalizeOid(body.senderOid),
        recipientUserId: body.recipientOid,
        amount: body.amountSats,
        memo: body.memo,
        idempotencyKey: body.idempotencyKey,
        source: 'bot',
      });
    }),
  );

  // An automation reward from the Treasury to a directory member.
  router.post(
    '/internal/rewards',
    payRoute(async (req, res) => {
      const body = req.body;
      if (
        !hasOnlyKeys(body, REWARD_BODY_KEYS) ||
        !optionalString(body.recipientLabel, 256) ||
        !validReward(body.reward) ||
        isBountyKey(body.idempotencyKey)
      ) {
        res.status(400).json({ error: 'invalid reward payment', outcome: 'not_paid' });
        return null;
      }
      return payReward({
        recipientOid: body.recipientOid,
        recipientLabel: body.recipientLabel,
        amountSats: body.amountSats,
        memo: body.memo,
        reward: body.reward,
        idempotencyKey: body.idempotencyKey,
      });
    }),
  );

  // Every zap and reward Zaplie paid, newest first (the bot's leaderboard and
  // history). Names, Entra ids, amounts and memos only.
  router.get(
    '/internal/zaps',
    route(async (req, res) => {
      // `since` is the one parameter; anything else is a caller's mistake,
      // answered as one rather than ignored.
      if (Object.keys(req.query || {}).some((key) => key !== 'since')) {
        res.status(400).json({ error: 'the only query parameter is since' });
        return;
      }
      const raw = req.query.since;
      if (raw === undefined) {
        res.json({ zaps: zapRecords().list({}) });
        return;
      }
      if (typeof raw !== 'string' || !SINCE_PATTERN.test(raw)) {
        res.status(400).json({ error: 'since must be a whole positive number of seconds' });
        return;
      }
      res.json({ zaps: zapRecords().list({ since: Number(raw) }) });
    }),
  );

  router.use((error, req, res, _next) => {
    const status = Number.isInteger(error.status) ? error.status : 502;
    const path = `${req.method} ${String(req.originalUrl || req.url || '').split('?')[0]}`;
    console.error('Directory request failed:', path, error.message);
    res.status(status).json({
      error: status >= 500 && !error.expose ? 'the Zaplie directory is unavailable' : error.message,
      ...errorCode(error),
    });
  });

  return router;
};

module.exports = createDirectoryRouter();
module.exports.createDirectoryRouter = createDirectoryRouter;
