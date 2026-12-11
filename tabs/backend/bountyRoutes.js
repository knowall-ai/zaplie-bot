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
//      one whose outcome is unknown leaves it `awarding` until reconciled.
const express = require('express');
const { requireAdmin } = require('./adminAuth');
const { requireSignedInOrBot } = require('./readAuth');
const { extractBearerToken, verifyMsalClaims } = require('./msalValidator');
const { maxRewardSats } = require('./rewardAmounts');
const { normalizeOid } = require('./peopleStore');
const { bountyStore: defaultBountyStore } = require('./bountyStore');

const MAX_TITLE = 120;
const MAX_DESCRIPTION = 2000;
const MAX_DEADLINE_YEARS = 5;
const CREATE_BODY_KEYS = new Set(['title', 'description', 'prizeSats', 'deadline']);
const AWARD_BODY_KEYS = new Set(['winnerOid']);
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

/** What every signed-in person may see. No payment hash, no admin ids. */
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

const defaultCallerOid = async (req) => {
  try {
    const claims = await verifyMsalClaims(extractBearerToken(req));
    return normalizeOid(claims?.oid);
  } catch (_error) {
    return null;
  }
};

const createBountyRouter = ({
  store = defaultBountyStore,
  adminAuth = requireAdmin,
  readAuth = requireSignedInOrBot,
  callerOid = defaultCallerOid,
  findPerson = (oid) => require('./walletDirectory').walletDirectory().store().get(oid),
  payReward = (input) => require('./walletGateway').payReward(input),
  cap = maxRewardSats,
  now = () => Date.now(),
} = {}) => {
  const router = express.Router();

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
    route(async (_req, res) => {
      res.json({ bounties: store().list().map(toPublicBounty), maxPrizeSats: safeCap(cap) });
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
      const current = store().get(req.params.id);
      if (!current) {
        res.status(404).json({ error: 'bounty not found' });
        return;
      }
      const resuming = current.status === 'awarding' && current.award?.winnerOid === winnerOid;
      let winnerName = current.award?.winnerName;
      if (!resuming && current.status === 'open') {
        const caller = await callerOid(req);
        if (caller && caller === winnerOid) {
          res.status(409).json({ error: 'an admin cannot award a bounty to themselves' });
          return;
        }
        const person = await findPerson(winnerOid);
        if (!person) {
          res.status(404).json({ error: 'that person is not in the Zaplie directory' });
          return;
        }
        winnerName = person.displayName || person.oid;
        // Refused before any intent is written: nothing to pay into.
        if (!person.receive?.lightningAddress) {
          res.status(409).json({
            error: `${winnerName} has not set up where they receive zaps yet (Wallet page); the bounty stays open`,
            code: 'NO_RECEIVE_TARGET',
          });
          return;
        }
      }

      // Intent first. Refuses an awarded or cancelled bounty, or one being
      // awarded to someone else; resumes the same award.
      const { bounty } = store().beginAward(current.id, {
        winnerOid,
        winnerName,
        by: await callerOid(req),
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
        });
      } catch (error) {
        if (error.paymentOutcome === 'not_paid') {
          const message = error.expose || (error.status && error.status < 500) ? error.message : 'the Treasury payment failed';
          const reopened = store().abortAward(bounty.id, `Award to ${bounty.award.winnerName} failed: ${message}`);
          console.error('Bounty award not paid:', bounty.id, error.message);
          res.status(Number.isInteger(error.status) && error.status >= 400 ? error.status : 502).json({
            error: `The prize was not paid: ${message}. The bounty is still open.`,
            outcome: 'not_paid',
            bounty: toPublicBounty(reopened),
          });
          return;
        }
        console.error('Bounty award outcome unknown:', bounty.id, error.message);
        const locked = store().noteAward(bounty.id, UNKNOWN_MESSAGE);
        res.status(503).json({ error: UNKNOWN_MESSAGE, outcome: 'unknown', bounty: toPublicBounty(locked) });
        return;
      }

      const awarded = store().completeAward(bounty.id, { paymentHash: paid?.payment_hash });
      res.json({ bounty: toPublicBounty(awarded), outcome: 'paid' });
    }),
  );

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
