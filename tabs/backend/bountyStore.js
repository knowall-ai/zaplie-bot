// filepath: tabs/backend/bountyStore.js
// Bounties: a prize in sats an admin posts and later awards to one person
// from the Treasury (bountyRoutes.js). One JSON file under ZAPLIE_DATA_DIR,
// written atomically, like the zap records. Only titles, descriptions,
// amounts, names and Entra ids: never a key or a connection string.
//
// A bounty moves open -> awarding -> awarded, or open -> cancelled.
// `awarding` is the intent to pay, written before the payment starts. While
// a bounty is awarding it cannot be cancelled or given to someone else, so a
// payment that dies mid-way (or a second click) can only ever resume the same
// award, under the same idempotency key, never start a second one. The
// transitions are synchronous from the read to the rename, so two callers in
// one process cannot interleave (one process is the deployment,
// docs/DEPLOYMENT.adoc).
const crypto = require('crypto');
const fs = require('fs');
const { dataPath } = require('./dataPaths');
const { writeJsonSecure } = require('./secureJsonStore');

const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_NOTE = 500;

class BountyStoreError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = 'BountyStoreError';
    this.status = status;
    this.code = code;
    this.expose = true;
  }
}

const createBountyStore = ({
  filePath = dataPath('bounties.json'),
  now = () => Date.now(),
  newId = () => crypto.randomUUID(),
} = {}) => {
  const read = () => {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!parsed || !Array.isArray(parsed.bounties)) throw new Error('malformed');
      return parsed;
    } catch (error) {
      if (error.code === 'ENOENT') return { version: 1, bounties: [] };
      // Never read as "no bounties": an award in flight would be forgotten.
      throw Object.assign(new Error(`bounties are unreadable: ${error.message}`), { status: 500 });
    }
  };

  const iso = () => new Date(now()).toISOString();

  // Read, change one bounty, write. `change` throws to refuse.
  const update = (id, change) => {
    const store = read();
    const bounty = ID_PATTERN.test(String(id)) ? store.bounties.find((entry) => entry.id === id) : undefined;
    if (!bounty) throw new BountyStoreError('bounty not found', 404, 'NOT_FOUND');
    const result = change(bounty);
    writeJsonSecure(filePath, store);
    return result === undefined ? bounty : result;
  };

  /** Newest first. */
  const list = () => [...read().bounties].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));

  const get = (id) => (ID_PATTERN.test(String(id)) ? read().bounties.find((entry) => entry.id === id) || null : null);

  /** Takes values already validated by the route. */
  const create = ({ title, description, prizeSats, deadline, by }) => {
    const store = read();
    const bounty = {
      id: newId(),
      title,
      description,
      prizeSats,
      deadline: deadline || null,
      status: 'open',
      createdAt: iso(),
      createdBy: by || null,
      award: null,
      cancelledAt: null,
      note: null,
    };
    store.bounties.push(bounty);
    writeJsonSecure(filePath, store);
    return bounty;
  };

  /**
   * Records the intent to pay `winner` before any payment is attempted.
   * An open bounty becomes awarding. A bounty already awarding to the same
   * person is resumed (its payment may or may not have left; the caller
   * replays the same idempotency key). Anything else is refused.
   */
  const beginAward = (id, { winnerOid, winnerName, by }) =>
    update(id, (bounty) => {
      if (bounty.status === 'awarded') {
        throw new BountyStoreError('this bounty has already been awarded', 409, 'ALREADY_AWARDED');
      }
      if (bounty.status === 'cancelled') {
        throw new BountyStoreError('this bounty was cancelled', 409, 'CANCELLED');
      }
      if (bounty.status === 'awarding') {
        if (bounty.award?.winnerOid !== winnerOid) {
          throw new BountyStoreError(
            `this bounty is already being awarded to ${bounty.award?.winnerName || 'someone else'}`,
            409,
            'AWARD_IN_PROGRESS',
          );
        }
        return { bounty, resumed: true };
      }
      bounty.status = 'awarding';
      bounty.award = { winnerOid, winnerName, by: by || null, startedAt: iso(), awardedAt: null, paymentHash: null };
      bounty.note = null;
      return { bounty, resumed: false };
    });

  /** The payment went through: the bounty is closed. */
  const completeAward = (id, { paymentHash }) =>
    update(id, (bounty) => {
      if (bounty.status === 'awarded') return bounty;
      if (bounty.status !== 'awarding') {
        throw new BountyStoreError('this bounty is not being awarded', 409, 'NOT_AWARDING');
      }
      bounty.status = 'awarded';
      bounty.award = { ...bounty.award, awardedAt: iso(), paymentHash: paymentHash || null };
      bounty.note = null;
      return bounty;
    });

  /** The payment provably did not leave: back to open, with the reason. */
  const abortAward = (id, note) =>
    update(id, (bounty) => {
      if (bounty.status !== 'awarding') return bounty;
      bounty.status = 'open';
      bounty.award = null;
      bounty.note = typeof note === 'string' ? note.slice(0, MAX_NOTE) : null;
      return bounty;
    });

  /** The payment may have left: stays awarding (blocked) until reconciled. */
  const noteAward = (id, note) =>
    update(id, (bounty) => {
      bounty.note = typeof note === 'string' ? note.slice(0, MAX_NOTE) : null;
      return bounty;
    });

  const cancel = (id, { by } = {}) =>
    update(id, (bounty) => {
      if (bounty.status !== 'open') {
        throw new BountyStoreError(`only an open bounty can be cancelled (this one is ${bounty.status})`, 409, 'NOT_OPEN');
      }
      bounty.status = 'cancelled';
      bounty.cancelledAt = iso();
      bounty.cancelledBy = by || null;
      return bounty;
    });

  return { list, get, create, beginAward, completeAward, abortAward, noteAward, cancel };
};

let defaultStore = null;
const bountyStore = () => {
  if (!defaultStore) defaultStore = createBountyStore();
  return defaultStore;
};

module.exports = { BountyStoreError, createBountyStore, bountyStore };
