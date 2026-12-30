// filepath: tabs/backend/peopleStore.js
// Zaplie's own directory: Entra object id -> the person's Allowance wallet
// (owned by zaplie.service, reached only through its NWC connection string,
// plus the zaplie-<oid> Lightning address the allowance extension pays) and
// where they receive zaps: the Lightning address of their own Private wallet.
// It replaces reading LNbits' external_id through the admin Users API.
//
// On disk (people.json under ZAPLIE_DATA_DIR) the NWC connection string is
// sealed by keyCipher.js; callers only ever see it decrypted through
// `get`/`list`, and `toPublicPerson` is the projection anything leaving the
// server goes through.
const crypto = require('crypto');
const fs = require('fs');
const { dataPath } = require('./dataPaths');
const { tryReserveSync, withFileLockSync, writeJsonSecure } = require('./secureJsonStore');

// A provisioning run reserves its person for at most this long: it holds the
// reservation across LNbits calls, each bounded by the request timeout, so
// only a crashed run leaves one this old.
const PROVISION_STALE_MS = 10 * 60_000;
const { createKeyCipher } = require('./keyCipher');

const STORE_VERSION = 1;
const OID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_DISPLAY_NAME = 256;
const MAX_EMAIL = 320;

class PeopleStoreError extends Error {
  constructor(message, status = 500) {
    super(message);
    this.name = 'PeopleStoreError';
    this.status = status;
  }
}

/**
 * The refusal of a link over an existing one. It names the address in use, so
 * the admin can compare it before confirming a replace; the People page shows
 * the ALREADY_LINKED code as "Already set up".
 */
const alreadyLinkedError = (allowance) =>
  Object.assign(
    new PeopleStoreError(
      `this person already has an Allowance wallet linked (${allowance.lightningAddress || 'no address recorded'}); confirm the replacement to change it`,
      409,
    ),
    { code: 'ALREADY_LINKED' },
  );

/** Which removal a tombstone is: its id, or its time for one written before ids. Null without a tombstone. */
const tombstoneId = (tombstone) => (tombstone ? tombstone.id ?? tombstone.at ?? true : null);

/** The canonical (lower-case) form of an Entra object id, or null. */
const normalizeOid = (value) => {
  const oid = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return OID_PATTERN.test(oid) ? oid : null;
};

const cleanText = (value, max) =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;

const SEALED_FIELDS = {
  allowance: ['nwc'],
};

const createPeopleStore = ({
  filePath = dataPath('people.json'),
  cipher = createKeyCipher(),
  now = () => new Date().toISOString(),
} = {}) => {
  // Every writer below is a synchronous read-modify-write of the whole file,
  // run under the file's lock so a second process cannot interleave.
  const locked = (fn) => (...args) => withFileLockSync(filePath, () => fn(...args));

  const readRaw = () => {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return { version: STORE_VERSION, people: {} };
      // An unreadable directory must not read as "nobody is registered": that
      // would provision everyone a second Allowance wallet.
      throw new PeopleStoreError(`people store is unreadable: ${error.message}`);
    }
    if (!parsed || typeof parsed.people !== 'object' || parsed.people === null || Array.isArray(parsed.people)) {
      throw new PeopleStoreError('people store is malformed');
    }
    // Tombstones of people an admin removed: { [oid]: { id, at, by } } (no id
    // in one written before tombstones had ids).
    if (
      parsed.removed !== undefined &&
      (typeof parsed.removed !== 'object' || parsed.removed === null || Array.isArray(parsed.removed))
    ) {
      throw new PeopleStoreError('people store is malformed');
    }
    return parsed;
  };

  // False when people.json has never been written (e.g. just after an upgrade
  // from the LNbits-backed directory): the list is then empty because it is
  // unknown, not because nobody is registered.
  const exists = () => fs.existsSync(filePath);

  // People register on first sign-in, so absence from the directory never
  // proves someone left: the list counts as the whole workforce only once an
  // admin has marked it complete (Settings, People). Removing one person does
  // not mark it: their tombstone proves only that they left.
  const isComplete = () => {
    if (!exists()) return false;
    return readRaw().directoryComplete === true;
  };

  const markComplete = locked(() => {
    const store = readRaw();
    store.directoryComplete = true;
    store.version = STORE_VERSION;
    writeJsonSecure(filePath, store);
  });

  const mapSealed = (record, transform) => {
    const next = { ...record };
    for (const [section, fields] of Object.entries(SEALED_FIELDS)) {
      if (!next[section]) continue;
      next[section] = { ...next[section] };
      for (const field of fields) {
        if (next[section][field]) {
          next[section][field] = transform(next[section][field]);
        }
      }
    }
    return next;
  };

  const open = (record) => mapSealed(record, cipher.decrypt);
  const seal = (record) => mapSealed(record, cipher.encrypt);

  /**
   * Throws what the cipher throws when nothing could be sealed (no or a
   * malformed ZAPLIE_STORE_KEY). Called before anything is created in a wallet
   * backend, so a missing key never strands a new wallet.
   */
  const assertCanSeal = () => {
    cipher.encrypt('zaplie-store-probe');
  };

  const get = (oidInput) => {
    const oid = normalizeOid(oidInput);
    if (!oid) return null;
    const record = readRaw().people[oid];
    return record ? open(record) : null;
  };

  const list = () =>
    Object.values(readRaw().people)
      .map(open)
      .sort((a, b) => String(a.displayName || a.oid).localeCompare(String(b.displayName || b.oid)));

  /**
   * Read-modify-write of one person. `change(current | null)` returns the new
   * plaintext record. Every call here is synchronous, so two requests in the
   * same process cannot interleave between the read and the write, and the
   * file's lock keeps a second process out too.
   */
  const update = locked((oidInput, change) => {
    const oid = normalizeOid(oidInput);
    if (!oid) throw new PeopleStoreError('invalid Entra object id', 400);
    const store = readRaw();
    const current = store.people[oid] ? open(store.people[oid]) : null;
    const next = change(current);
    store.people[oid] = seal({ ...next, oid, updatedAt: now() });
    store.version = STORE_VERSION;
    writeJsonSecure(filePath, store);
    return open(store.people[oid]);
  });

  /**
   * Creates the person, or refreshes the name and email they sign in with.
   * Called on every bot turn, so an unchanged profile is not rewritten.
   */
  const upsertProfile = ({ oid, displayName, email }) => {
    const current = get(oid);
    const nextName = cleanText(displayName, MAX_DISPLAY_NAME) || current?.displayName || null;
    const nextEmail = cleanText(email, MAX_EMAIL) || current?.email || null;
    if (current && current.displayName === nextName && current.email === nextEmail) {
      return current;
    }
    return update(oid, (existing) => ({
      createdAt: now(),
      allowance: null,
      receive: null,
      ...existing,
      displayName: nextName,
      email: nextEmail,
    }));
  };

  // `walletId` is the NWC connection id (a hash, see nwcWallet.js), `nwc` the
  // connection string, `lightningAddress` the Allowance wallet's own address.
  // `onlyIfUnset` (provisioning): refuse with 409 when an Allowance wallet was
  // linked since the caller looked, rather than overwrite the newer link. Any
  // other option name (a misspelling) is refused, never read as "replace".
  const setAllowanceWallet = (oid, { walletId, nwc, lightningAddress, source }, options = {}) => {
    const unknown = Object.keys(options).filter((key) => key !== 'onlyIfUnset');
    if (unknown.length > 0 || (options.onlyIfUnset !== undefined && typeof options.onlyIfUnset !== 'boolean')) {
      throw new PeopleStoreError('unknown wallet-link option', 400);
    }
    const onlyIfUnset = options.onlyIfUnset === true;
    return update(oid, (current) => {
      if (!current) throw new PeopleStoreError('unknown person', 404);
      if (onlyIfUnset && current.allowance) {
        throw new PeopleStoreError('an Allowance wallet is already linked', 409);
      }
      return {
        ...current,
        allowance: { walletId, nwc, lightningAddress, source, linkedAt: now() },
      };
    });
  };

  /**
   * An admin's (or the provisioner's) link in one write: the profile, the
   * sealed Allowance wallet and the end of a removal commit together or not
   * at all. `onlyIfUnset` as in setAllowanceWallet. `removalAtStart` is the
   * removal in force when the caller began (removalId; null for none): any
   * other one is newer and stands, with a 409 REMOVED_MEANWHILE. Both are
   * checked under the lock, before anything changes.
   */
  const linkAllowance = locked((oidInput, { displayName, walletId, nwc, lightningAddress, source }, options = {}) => {
    const unknown = Object.keys(options).filter((key) => key !== 'onlyIfUnset' && key !== 'removalAtStart');
    if (unknown.length > 0 || (options.onlyIfUnset !== undefined && typeof options.onlyIfUnset !== 'boolean')) {
      throw new PeopleStoreError('unknown wallet-link option', 400);
    }
    const oid = normalizeOid(oidInput);
    if (!oid) throw new PeopleStoreError('invalid Entra object id', 400);
    const store = readRaw();
    const removal = tombstoneId(store.removed?.[oid]);
    if (options.removalAtStart !== undefined && removal !== null && removal !== options.removalAtStart) {
      throw Object.assign(new PeopleStoreError('this person was removed meanwhile', 409), { code: 'REMOVED_MEANWHILE' });
    }
    const current = store.people[oid] ? open(store.people[oid]) : null;
    if (options.onlyIfUnset === true && current?.allowance) throw alreadyLinkedError(current.allowance);
    const stamp = now();
    // Sealed before anything in `store` changes, so a seal failure changes nothing.
    const sealed = seal({
      createdAt: stamp,
      email: null,
      receive: null,
      ...current,
      displayName: cleanText(displayName, MAX_DISPLAY_NAME) || current?.displayName || null,
      allowance: { walletId, nwc, lightningAddress, source, linkedAt: stamp },
      oid,
      updatedAt: stamp,
    });
    store.people[oid] = sealed;
    if (store.removed?.[oid]) delete store.removed[oid];
    store.version = STORE_VERSION;
    writeJsonSecure(filePath, store);
    return open(sealed);
  });

  /**
   * Removes a person: their record (and so their sealed NWC string) goes, and
   * a tombstone `{ id, at, by }` stays so they are refused until an admin adds
   * them again. The id is new for every removal, so two removals in the same
   * millisecond are still two. One write. It does not mark the list complete.
   */
  const remove = locked((oidInput, { by = null } = {}) => {
    const oid = normalizeOid(oidInput);
    if (!oid) throw new PeopleStoreError('invalid Entra object id', 400);
    const store = readRaw();
    if (!store.people[oid]) throw new PeopleStoreError('unknown person', 404);
    delete store.people[oid];
    store.removed = { ...(store.removed || {}), [oid]: { id: crypto.randomUUID(), at: now(), by: cleanText(by, 64) || null } };
    store.version = STORE_VERSION;
    writeJsonSecure(filePath, store);
  });

  const isRemoved = (oidInput) => {
    const oid = normalizeOid(oidInput);
    if (!oid || !exists()) return false;
    return Boolean(readRaw().removed?.[oid]);
  };

  /** When this person's tombstone was written, or null when they are not removed. */
  const removedAt = (oidInput) => {
    const oid = normalizeOid(oidInput);
    if (!oid || !exists()) return null;
    return readRaw().removed?.[oid]?.at ?? null;
  };

  /** Which removal is in force: the tombstone's id (tombstoneId), or null. */
  const removalId = (oidInput) => {
    const oid = normalizeOid(oidInput);
    if (!oid || !exists()) return null;
    return tombstoneId(readRaw().removed?.[oid]);
  };

  const removedOids = () => {
    if (!exists()) return [];
    return Object.keys(readRaw().removed || {}).filter((oid) => OID_PATTERN.test(oid)).sort();
  };

  /** Drops a tombstone: an admin is adding the person again. */
  const restore = locked((oidInput) => {
    const oid = normalizeOid(oidInput);
    if (!oid || !exists()) return;
    const store = readRaw();
    if (!store.removed?.[oid]) return;
    delete store.removed[oid];
    writeJsonSecure(filePath, store);
  });

  /**
   * Reserves one person for a provisioning run, across processes: returns a
   * release function, or null while another run (in this process or another
   * one) holds the reservation. A reservation older than 10 minutes is
   * crash-left and taken over.
   */
  const reserveProvisioning = (oidInput) => {
    const oid = normalizeOid(oidInput);
    if (!oid) throw new PeopleStoreError('invalid Entra object id', 400);
    return tryReserveSync(`${filePath}.provision-${oid}.lock`, { staleMs: PROVISION_STALE_MS });
  };

  // Only `lightningAddress` (a string, or null to clear): a misspelt key is
  // refused, never read as "clear". Every route in front checks this already.
  const setReceiveTarget = (oid, options) => {
    const keys = options && typeof options === 'object' ? Object.keys(options) : null;
    if (!keys || keys.some((key) => key !== 'lightningAddress')) {
      throw new PeopleStoreError('unknown receive-target option', 400);
    }
    const { lightningAddress = null } = options;
    if (lightningAddress !== null && typeof lightningAddress !== 'string') {
      throw new PeopleStoreError('invalid Lightning address', 400);
    }
    return update(oid, (current) => {
      if (!current) throw new PeopleStoreError('unknown person', 404);
      return {
        ...current,
        receive: lightningAddress ? { lightningAddress, updatedAt: now() } : null,
      };
    });
  };

  const findByAllowanceWalletId = (walletId) =>
    list().find((person) => person.allowance?.walletId === walletId) || null;

  const findByAllowanceAddress = (address) =>
    list().find((person) => person.allowance?.lightningAddress === address) || null;

  return {
    get,
    list,
    exists,
    isComplete,
    markComplete,
    assertCanSeal,
    remove,
    isRemoved,
    removedAt,
    removalId,
    removedOids,
    restore,
    reserveProvisioning,
    upsertProfile,
    setAllowanceWallet,
    linkAllowance,
    setReceiveTarget,
    findByAllowanceWalletId,
    findByAllowanceAddress,
  };
};

/**
 * What may leave the server about a person: never the NWC connection string.
 * Lightning addresses are public identifiers and are included.
 */
const toPublicPerson = (person) => ({
  oid: person.oid,
  displayName: person.displayName || person.oid,
  email: person.email || '',
  allowanceWalletId: person.allowance?.walletId || null,
  allowanceSource: person.allowance?.source || null,
  allowanceLightningAddress: person.allowance?.lightningAddress || null,
  receive: {
    lightningAddress: person.receive?.lightningAddress || null,
  },
});

let defaultStore = null;
/** The process-wide store, created on first use so tests can set the data dir first. */
const peopleStore = () => {
  if (!defaultStore) defaultStore = createPeopleStore();
  return defaultStore;
};

const resetPeopleStoreForTests = () => {
  defaultStore = null;
};

module.exports = {
  OID_PATTERN,
  PeopleStoreError,
  alreadyLinkedError,
  createPeopleStore,
  normalizeOid,
  peopleStore,
  resetPeopleStoreForTests,
  toPublicPerson,
};
