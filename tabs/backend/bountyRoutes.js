// filepath: tabs/backend/bountyRoutes.js
// /api/bounties: everyone signed in sees the bounties; a Zaplie.Admin posts
// one, awards it to one person in the directory, or cancels it.
//
// An award pays the prize from the Treasury over NWC through the same path
// as the bot's automation rewards (walletGateway.payReward): the winner is
// resolved here from their Entra id to their registered Lightning address,
// never an address or invoice from the client. Exactly once per bounty:
//   1. the intent (winner, status `awarding`) is written before paying;
//   2. the payment's idempotency key is derived from the bounty id, so a
//      retry, a second click or a second admin replays the first payment's
//      outcome instead of paying again (zapIdempotencyStore.js);
//   3. a payment that provably did not leave puts the bounty back to open;
//      one whose outcome is unknown leaves it `awarding` until reconciled;
//   4. resuming an `awarding` bounty is replay-only: payReward answers from
//      the stored key or refuses, decided under the key store's lock, so a
//      key that is gone (pruned after ZAP_IDEMPOTENCY_TTL_DAYS, or lost) is
//      refused as needing reconciliation, never paid again. A pre-check
//      also refuses a key within a day of its TTL, or past it, that begin
//      could still replay. That is deliberate: nothing is paid twice, and
//      the award waits for reconciliation.
const express = require('express');
const { requireAdmin, ADMIN_ROLE } = require('./adminAuth');
const { requireSignedInOrBot } = require('./readAuth');
const { extractBearerToken, verifyMsalClaims } = require('./msalValidator');
const { maxRewardSats } = require('./rewardAmounts');
const { normalizeOid } = require('./peopleStore');
const { bountyStore: defaultBountyStore } = require('./bountyStore');

const MAX_TITLE = 120;
const MAX_DESCRIPTION = 2000;
const MAX_DEADLINE_YEARS = 5;
const CREATE_BODY_KEYS = new Set(['title', 'description', 'prizeSats', 'deadline']);
// checkOnly: the Check payment button. It may only resume an award already
// `awarding` for that winner, never start one (the bounty may be open again).
const AWARD_BODY_KEYS = new Set(['winnerOid', 'checkOnly']);
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

const hasOnlyKeys = (body, allowed) =>
  typeof body === 'object' &&
  body !== null &&
  !Array.isArray(body) &&
  Object.keys(body).every((key) => allowed.has(key));

const codePoints = (value) => Array.from(value).length;

// C0 and C1 controls, and the Unicode line/paragraph separators. Newlines and
// tabs are allowed only where `multiline` says so.
const hasControlCharacter = (value, { multiline }) =>
  Array.from(value).some((character) => {
    if (multiline && (character === '\n' || character === '\t')) return false;
    const code = character.codePointAt(0);
    return code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
  });

class BountyValidationError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'BountyValidationError';
    this.status = status;
    this.expose = true;
  }
}

/** A deadline is a calendar day (YYYY-MM-DD), today or later, at most five years out. */
const parseDeadline = (value, nowMs) => {
  if (value === undefined || value === null || value === '') return null;
  const match = typeof value === 'string' ? DATE_PATTERN.exec(value) : null;
  if (!match) throw new BountyValidationError('deadline must be a date (YYYY-MM-DD)');
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new BountyValidationError('deadline is not a real date');
  }
  const today = new Date(nowMs).toISOString().slice(0, 10);
  if (value < today) throw new BountyValidationError('deadline cannot be in the past');
  const latest = new Date(nowMs);
  latest.setUTCFullYear(latest.getUTCFullYear() + MAX_DEADLINE_YEARS);
  if (value > latest.toISOString().slice(0, 10)) {
    throw new BountyValidationError(`deadline must be within ${MAX_DEADLINE_YEARS} years`);
  }
  return value;
};

/**
 * Validates a new bounty and returns the values to store. The prize is a
 * whole number of sats up to REWARDS_MAX_AMOUNT_SATS, the same ceiling the
 * Treasury payment enforces, so a bounty that is posted can be paid.
 */
const validateBounty = (body, { nowMs = Date.now(), cap = maxRewardSats } = {}) => {
  if (!hasOnlyKeys(body, CREATE_BODY_KEYS)) {
    throw new BountyValidationError('only title, description, prizeSats and deadline are accepted');
  }
  if (typeof body.title !== 'string') throw new BountyValidationError('title is required');
  const title = body.title.trim();
  if (codePoints(title) < 1 || codePoints(title) > MAX_TITLE) {
    throw new BountyValidationError(`title must be 1 to ${MAX_TITLE} characters`);
  }
  if (hasControlCharacter(title, { multiline: false })) {
    throw new BountyValidationError('title must be one line of plain text');
  }
  if (body.description !== undefined && body.description !== null && typeof body.description !== 'string') {
    throw new BountyValidationError('description must be text');
  }
  const description = String(body.description ?? '')
    .replace(/\r\n?/g, '\n')
    .trim();
  if (codePoints(description) > MAX_DESCRIPTION) {
    throw new BountyValidationError(`description must be at most ${MAX_DESCRIPTION} characters`);
  }
  if (hasControlCharacter(description, { multiline: true })) {
    throw new BountyValidationError('description must be plain text');
  }
  let maxSats;
  try {
    maxSats = cap();
  } catch (error) {
    throw new BountyValidationError(error.message, 503);
  }
  if (!Number.isSafeInteger(body.prizeSats) || body.prizeSats <= 0) {
    throw new BountyValidationError('prizeSats must be a whole number of sats above 0');
  }
  if (body.prizeSats > maxSats) {
    throw new BountyValidationError(`prizeSats cannot be more than ${maxSats} (REWARDS_MAX_AMOUNT_SATS)`);
  }
  return { title, description, prizeSats: body.prizeSats, deadline: parseDeadline(body.deadline, nowMs) };
};

/**
 * What every signed-in person may see: no payment hash, no admin ids. The
 * note can quote the payment error (the winner's Lightning address and its
 * provider's limits), so the shared list sends it to admins only.
 */
const toPublicBounty = (bounty) => ({
  id: bounty.id,
  title: bounty.title,
  description: bounty.description,
  prizeSats: bounty.prizeSats,
  deadline: bounty.deadline,
  status: bounty.status,
  createdAt: bounty.createdAt,
  cancelledAt: bounty.cancelledAt || null,
  award: bounty.award
    ? {
        winnerOid: bounty.award.winnerOid,
        winnerName: bounty.award.winnerName,
        awardedAt: bounty.award.awardedAt || null,
        amountSats: bounty.prizeSats,
      }
    : null,
  note: bounty.note || null,
});

/** The idempotency key of a bounty's one payment (walletGateway's pattern). */
const awardKey = (bountyId) => `bounty-${bountyId}`;
const awardMemo = (bounty) => `Bounty: ${bounty.title}`;

const UNKNOWN_MESSAGE =
  'The prize may have been paid but this could not be confirmed. Do not award it again: ' +
  'the bounty stays locked to this winner until the Treasury payment is reconciled.';

const RECONCILE_MESSAGE =
  'This award was started earlier and its payment record is no longer available to replay, so it ' +
  'cannot be retried safely. A record still on file may belong to an earlier award of this bounty. ' +
  'It needs reconciliation against the Treasury: an operator checks whether the prize was paid (docs/DEPLOYMENT.adoc) before anything else is done with this bounty.';

// A resumed award only replays a payment key that will still be there when
// payReward reads it: a success is pruned ZAP_IDEMPOTENCY_TTL_DAYS after it
// settled, so one within a day of that is refused for reconciliation, even
// though it may still be on file to replay.
const KEY_EXPIRY_MARGIN_MS = 24 * 60 * 60 * 1000;

const defaultCallerOid = async (req) => {
  try {
    const claims = await verifyMsalClaims(extractBearerToken(req));
    return normalizeOid(claims?.oid);
  } catch (_error) {
    return null;
  }
};

const defaultCallerIsAdmin = async (req) => {
  try {
    const { roles } = await verifyMsalClaims(extractBearerToken(req));
    return Array.isArray(roles) && roles.includes(ADMIN_ROLE);
  } catch (_error) {
    // The bot's shared token, or a token that cannot be read again.
    return false;
  }
};

const createBountyRouter = ({
  store = defaultBountyStore,
  adminAuth = requireAdmin,
  readAuth = requireSignedInOrBot,
  callerOid = defaultCallerOid,
  callerIsAdmin = defaultCallerIsAdmin,
  findPerson = (oid) => require('./walletDirectory').walletDirectory().store().get(oid),
  payReward = (input) => require('./walletGateway').payReward(input),
  rewardKeyState = (key) => require('./walletGateway').payReward.keyState(key),
  cap = maxRewardSats,
  now = () => Date.now(),
} = {}) => {
  const router = express.Router();
  // Awards being paid by this process, by bounty id: a second click while the
  // first is still paying waits for the same answer.
  const inFlight = new Map();

  const route = (handler) => async (req, res, next) => {
    try {
      await handler(req, res);
    } catch (error) {
      next(error);
    }
  };

  router.get(
    '/',
    readAuth,
    route(async (req, res) => {
      const admin = await callerIsAdmin(req);
      const bounties = store()
        .list()
        .map(toPublicBounty)
        .map((bounty) => (admin ? bounty : { ...bounty, note: null }));
      res.json({ bounties, maxPrizeSats: safeCap(cap) });
    }),
  );

  router.post(
    '/',
    adminAuth,
    route(async (req, res) => {
      const values = validateBounty(req.body, { nowMs: now(), cap });
      const bounty = store().create({ ...values, by: await callerOid(req) });
      res.status(201).json({ bounty: toPublicBounty(bounty) });
    }),
  );

  router.post(
    '/:id/award',
    adminAuth,
    route(async (req, res) => {
      const body = req.body;
      const winnerOid = hasOnlyKeys(body, AWARD_BODY_KEYS) ? normalizeOid(body.winnerOid) : null;
      if (!winnerOid) {
        res.status(400).json({ error: 'send winnerOid, the Entra object id of a person in the directory' });
        return;
      }
      if (body.checkOnly !== undefined && typeof body.checkOnly !== 'boolean') {
        res.status(400).json({ error: 'checkOnly must be true or false' });
        return;
      }
      const checkOnly = body.checkOnly === true;
      const current = store().get(req.params.id);
      if (!current) {
        res.status(404).json({ error: 'bounty not found' });
        return;
      }
      if (checkOnly && !(current.status === 'awarding' && current.award?.winnerOid === winnerOid)) {
        res.status(409).json(notAwarding(current));
        return;
      }
      // A second click while this process is still paying the same bounty
      // gets the first click's answer; nothing is started twice.
      const active = inFlight.get(current.id);
      if (active) {
        if (active.winnerOid !== winnerOid) {
          res.status(409).json({ error: 'this bounty is already being awarded to someone else', code: 'AWARD_IN_PROGRESS' });
          return;
        }
        const outcome = await active.promise;
        res.status(outcome.status).json(outcome.body);
        return;
      }
      const operation = awardOnce(req, current, winnerOid, checkOnly);
      inFlight.set(current.id, { winnerOid, promise: operation });
      try {
        const outcome = await operation;
        res.status(outcome.status).json(outcome.body);
      } finally {
        if (inFlight.get(current.id)?.promise === operation) inFlight.delete(current.id);
      }
    }),
  );

  // True only when the key store reads and has no entry for this key.
  const keyIsAbsent = async (key) => {
    try {
      return (await rewardKeyState(key)) === null;
    } catch (_error) {
      return false;
    }
  };

  // One award attempt: { status, body } for the response. Throws only for a
  // refusal from the store (awarded, cancelled, another winner) or an outage.
  const notAwarding = (bounty) => ({
    error: 'this bounty is no longer waiting on a payment for that winner, so nothing was checked or paid; reload the page',
    code: 'NOT_AWARDING',
    bounty: toPublicBounty(bounty),
  });

  const awardOnce = async (req, current, winnerOid, checkOnly = false) => {
    // requireAdmin has verified this token already, but reading it again can
    // fail (it expired since, or the signing keys could not be fetched).
    // Without knowing who is asking, the self-award rule cannot be applied.
    const caller = await callerOid(req);
    if (!caller) {
      return {
        status: 401,
        body: {
          error: 'your sign-in could not be confirmed, so nothing was awarded or paid; sign in again and retry',
          code: 'CALLER_UNRESOLVED',
        },
      };
    }
    const resuming = current.status === 'awarding' && current.award?.winnerOid === winnerOid;
    // Read again after the await above: a check that finds the bounty open
    // now must not write an intent or pay.
    if (checkOnly) {
      const latest = store().get(current.id);
      if (!latest || !(latest.status === 'awarding' && latest.award?.winnerOid === winnerOid)) {
        return { status: 409, body: notAwarding(latest || current) };
      }
    }
    let winnerName = current.award?.winnerName;
    if (!resuming && current.status === 'open') {
      if (caller === winnerOid) {
        return { status: 409, body: { error: 'an admin cannot award a bounty to themselves' } };
      }
      const person = await findPerson(winnerOid);
      if (!person) {
        return { status: 404, body: { error: 'that person is not in the Zaplie directory' } };
      }
      winnerName = person.displayName || person.oid;
      // Refused before any intent is written: nothing to pay into.
      if (!person.receive?.lightningAddress) {
        return {
          status: 409,
          body: {
            error: `${winnerName} has not set up where they receive zaps yet (Wallet page); the bounty stays open`,
            code: 'NO_RECEIVE_TARGET',
          },
        };
      }
    }

    if (resuming) {
      // An award left `awarding` by an earlier attempt may already be paid.
      // Only its payment key proves otherwise, so it is resumed only while
      // that key is there to replay: a missing key (pruned after its TTL,
      // lost in a restore, or never written) or one about to be pruned is
      // never treated as new work.
      const key = await rewardKeyState(awardKey(current.id));
      if (!key || (key.prunableAtMs !== null && key.prunableAtMs - now() < KEY_EXPIRY_MARGIN_MS)) {
        console.error('Bounty award needs reconciliation:', current.id, key ? 'key near expiry' : 'key missing');
        const locked = store().noteAward(current.id, RECONCILE_MESSAGE);
        return {
          status: 409,
          body: { error: RECONCILE_MESSAGE, code: 'NEEDS_RECONCILIATION', outcome: 'unknown', bounty: toPublicBounty(locked) },
        };
      }
    }

    // Intent first. Refuses an awarded or cancelled bounty, or one being
    // awarded to someone else; resumes the same award.
    const { bounty, resumed } = store().beginAward(current.id, {
      winnerOid,
      winnerName,
      by: caller,
    });

    let paid;
    try {
      paid = await payReward({
        recipientOid: winnerOid,
        recipientLabel: bounty.award.winnerName,
        amountSats: bounty.prizeSats,
        memo: awardMemo(bounty),
        reward: { source: 'bounty', eventType: 'bounty' },
        idempotencyKey: awardKey(bounty.id),
        // A resumed award may already be paid: it only ever replays the key's
        // stored outcome. The payer decides that under the key store's lock,
        // so a key pruned or lost after the check above refuses, never pays.
        replayOnly: checkOnly || resuming || resumed,
      });
    } catch (error) {
      // A key on file for other terms (another winner, prize or title) may
      // hold a payment for this bounty: never reopened, as if it were unpaid.
      if (error.code === 'REPLAY_UNAVAILABLE' || error.code === 'IDEMPOTENCY_KEY_REUSED') {
        console.error('Bounty award needs reconciliation:', bounty.id, error.code);
        const locked = store().noteAward(bounty.id, RECONCILE_MESSAGE);
        return {
          status: 409,
          body: { error: RECONCILE_MESSAGE, code: 'NEEDS_RECONCILIATION', outcome: 'unknown', bounty: toPublicBounty(locked) },
        };
      }
      // No outcome means the payment key could not be opened (a lock timeout,
      // an unreadable file), so this attempt sent nothing. For a first award
      // that settles it only when the store then reads and holds no key.
      const neverStarted =
        error.paymentOutcome === undefined && !resuming && !resumed && (await keyIsAbsent(awardKey(bounty.id)));
      if (neverStarted) {
        console.error('Bounty award could not be started:', bounty.id, error.message);
        const message = 'the payment could not be started';
        const reopened = store().abortAward(bounty.id, `Award to ${bounty.award.winnerName} failed: ${message}`);
        return {
          status: 503,
          body: {
            error: `The prize was not paid: ${message}. The bounty is still open.`,
            outcome: 'not_paid',
            bounty: toPublicBounty(reopened),
          },
        };
      }
      if (error.paymentOutcome === 'not_paid') {
        const message = error.expose || (error.status && error.status < 500) ? error.message : 'the Treasury payment failed';
        const reopened = store().abortAward(bounty.id, `Award to ${bounty.award.winnerName} failed: ${message}`);
        console.error('Bounty award not paid:', bounty.id, error.message);
        return {
          status: Number.isInteger(error.status) && error.status >= 400 ? error.status : 502,
          body: {
            error: `The prize was not paid: ${message}. The bounty is still open.`,
            outcome: 'not_paid',
            bounty: toPublicBounty(reopened),
          },
        };
      }
      console.error('Bounty award outcome unknown:', bounty.id, error.message);
      const locked = store().noteAward(bounty.id, UNKNOWN_MESSAGE);
      return { status: 503, body: { error: UNKNOWN_MESSAGE, outcome: 'unknown', bounty: toPublicBounty(locked) } };
    }

    const awarded = store().completeAward(bounty.id, { paymentHash: paid?.payment_hash });
    return { status: 200, body: { bounty: toPublicBounty(awarded), outcome: 'paid' } };
  };

  router.post(
    '/:id/cancel',
    adminAuth,
    route(async (req, res) => {
      if (req.body !== undefined && !hasOnlyKeys(req.body, new Set())) {
        res.status(400).json({ error: 'this request takes no body' });
        return;
      }
      const bounty = store().cancel(req.params.id, { by: await callerOid(req) });
      res.json({ bounty: toPublicBounty(bounty) });
    }),
  );

  router.use((error, req, res, _next) => {
    const status = Number.isInteger(error.status) ? error.status : 500;
    console.error('Bounty request failed:', `${req.method} ${req.baseUrl}${req.path}`, error.message);
    res.status(status).json({
      error: status >= 500 && !error.expose ? 'bounties are unavailable' : error.message,
      ...(typeof error.code === 'string' && /^[A-Z][A-Z_]{1,63}$/.test(error.code) ? { code: error.code } : {}),
    });
  });

  return router;
};

const safeCap = (cap) => {
  try {
    return cap();
  } catch (_error) {
    return null;
  }
};

module.exports = createBountyRouter();
module.exports.createBountyRouter = createBountyRouter;
module.exports.validateBounty = validateBounty;
module.exports.awardKey = awardKey;
