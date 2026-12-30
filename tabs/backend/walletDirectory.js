// filepath: tabs/backend/walletDirectory.js
// Everything Zaplie knows about a person's money, on top of peopleStore.js:
//
//   * Allowance wallet - owned by zaplie.service, reached only through an NWC
//     connection (NIP-47) whose budget LNbits enforces. Zaplie keeps the
//     connection string (encrypted) and the wallet's zaplie-<oid> Lightning
//     address, which the allowance extension pays into. No LNbits key.
//       - Manual (any wallet backend): an admin pastes the NWC string and the
//         address in Settings (linkAllowanceWallet). The connection is tried
//         before it is saved.
//       - Provisioned: an admin picks people in Settings and a provisioner
//         (walletProvisioner.js; LNbits today) creates wallet, pay link and
//         NWC connection with a token pasted for that one request
//         (provisionPeople); the result is linked exactly like a manual one.
//     There is no standing LNbits token and nothing happens on sign-in.
//   * Receive target - the Lightning address of the person's own Private
//     wallet. Any Lightning backend works; Zaplie only ever pays into it.
//
// Nothing here creates LNbits users or mints balance: an opening allowance is
// a payment from the Fund wallet (the allowance extension), never a top-up.
const { publicLnbitsHost, treasuryNwc } = require('./lnbitsConfig');
const { WalletGatewayError } = require('./walletErrors');
const {
  LnurlPayError,
  fetchPayRequest,
  parseLightningAddress,
  requestInvoice,
} = require('./lnurlPay');
const { NwcError, nwcWallets: defaultNwcWallets } = require('./nwcWallet');
const { normalizeOid, peopleStore: defaultPeopleStore } = require('./peopleStore');

// How long a balances read waits for the optional NWC budget.
const BUDGET_READ_TIMEOUT_MS = 5000;
const MAX_BUDGET_READ_TIMEOUT_MS = 60_000;

const fail = (message, status, { expose = status < 500 } = {}) =>
  new WalletGatewayError(message, status, { expose });

// The allowance extension pays each Allowance wallet through a pay link named
// zaplie-<oid prefix> (payLinkService.js). Registering one of those as a
// receive target would route zaps back into an Allowance wallet.
const isAllowancePayLink = (address, env) => {
  const [name, domain] = address.split('@');
  return name.startsWith('zaplie-') && domain === publicLnbitsHost(env);
};

const createWalletDirectory = ({
  store: storeOption,
  env = process.env,
  nwc: nwcOption,
  resolvePayRequest = fetchPayRequest,
  requestAddressInvoice = requestInvoice,
  budgetTimeoutMs: budgetTimeoutOption,
} = {}) => {
  // A positive whole number of ms up to a minute; anything else is the default.
  const budgetTimeoutMs =
    Number.isSafeInteger(budgetTimeoutOption) &&
    budgetTimeoutOption > 0 &&
    budgetTimeoutOption <= MAX_BUDGET_READ_TIMEOUT_MS
      ? budgetTimeoutOption
      : BUDGET_READ_TIMEOUT_MS;
  const store = () => storeOption || defaultPeopleStore();
  const nwc = () => nwcOption || defaultNwcWallets();
  const inFlight = new Map();
  // People a provisioning run is working on, from the "already linked?" check
  // to the link: this set within the process, and the store's reservation
  // file (reserveProvisioning) across processes on one ZAPLIE_DATA_DIR.
  const provisioning = new Set();
  const methodsByConnection = new Map();

  const resolveAddress = async (address) => {
    try {
      return await resolvePayRequest(address, { env });
    } catch (error) {
      if (error instanceof LnurlPayError) throw fail(error.message, error.status);
      throw error;
    }
  };

  /**
   * Makes sure the signed-in person is in the directory. Concurrent calls
   * for one person share one operation. Nothing is created in any wallet
   * backend: an admin links or provisions the Allowance wallet.
   */
  const ensurePerson = async ({ oid: oidInput, displayName, email }) => {
    const oid = normalizeOid(oidInput);
    if (!oid) throw fail('invalid caller', 400);
    const active = inFlight.get(oid);
    if (active) return active;

    const operation = (async () => {
      // A person an admin removed stays out until an admin adds them again.
      if (store().isRemoved?.(oid)) {
        throw Object.assign(fail('You were removed from Zaplie by an administrator.', 403), { code: 'REMOVED' });
      }
      const created = !store().get(oid);
      const person = store().upsertProfile({ oid, displayName, email });
      return {
        person,
        created,
        createdWallets: [],
        // A new person waits for an operator to link their Allowance wallet.
        awaitingOperator: !person.allowance,
      };
    })().finally(() => inFlight.delete(oid));

    inFlight.set(oid, operation);
    return operation;
  };

  /**
   * Links an Allowance wallet: an NWC connection (pay, invoice, lookup,
   * history, balance, info; budget = the allowance cap) and the wallet's own
   * Lightning address, typed by an admin or returned by a provisioner. The
   * connection is tried (get_info, get_balance) and the address resolved
   * before anything is saved.
   */
  // Nothing may be created (or linked) that the store could not then seal.
  const assertStoreCanSeal = () => {
    try {
      store().assertCanSeal();
    } catch (error) {
      console.error('The people store cannot seal:', error.name);
      throw fail('ZAPLIE_STORE_KEY is not set, or is not 64 hexadecimal characters, on the server; nothing was created.', 503, {
        expose: true,
      });
    }
  };

  // Which removal is in force: the tombstone's id, null when there is none.
  // (Its time for a tombstone written before ids or a store without removalId;
  // `true` for a tombstone with neither.)
  const removalStamp = (oid) => (store().isRemoved?.(oid) ? store().removalId?.(oid) ?? store().removedAt?.(oid) ?? true : null);
  // A removal newer than the one (or none) the batch started with.
  const removedSince = (oid, atStart) => {
    const current = removalStamp(oid);
    return current !== null && current !== atStart;
  };

  // Refuses a link over an existing one, naming the address in use so the admin
  // can compare it before confirming a replace.
  const refuseIfLinked = (oid) => {
    const allowance = store().get(oid)?.allowance;
    if (!allowance) return;
    const error = fail(
      `this person already has an Allowance wallet linked (${allowance.lightningAddress || 'no address recorded'}); confirm the replacement to change it`,
      409,
    );
    error.code = 'ALREADY_LINKED';
    throw error;
  };

  // onlyIfUnset: refuse when the person already has an Allowance wallet, before
  // anything is asked of the new one and again before the write.
  // removalAtStart: the removal provisionPeople saw in force for this person
  // when its batch started (removalStamp: null when none), or undefined for an
  // admin's own link: that is a re-add over the removal in force when it
  // starts, never over one made while the wallet is being checked.
  const linkAllowanceWallet = async ({
    oid: oidInput,
    displayName,
    nwcUrl,
    lightningAddress,
    onlyIfUnset = false,
    removalAtStart = undefined,
  }) => {
    const oid = normalizeOid(oidInput);
    if (!oid) throw fail('invalid Entra object id', 400);
    assertStoreCanSeal();
    if (onlyIfUnset) refuseIfLinked(oid);
    const ownLink = removalAtStart === undefined;
    const removalBefore = ownLink ? removalStamp(oid) : removalAtStart;
    let verified;
    try {
      verified = await nwc().verify(nwcUrl);
    } catch (error) {
      if (error instanceof NwcError) {
        throw fail(error.expose ? error.message : 'Could not reach the wallet over that NWC connection', error.status === 400 ? 400 : 502, {
          expose: true,
        });
      }
      throw error;
    }
    const wanted = (typeof lightningAddress === 'string' && lightningAddress.trim()) || verified.lud16;
    if (!wanted) {
      throw fail("enter the Allowance wallet's Lightning address (its zaplie- pay link)", 400);
    }
    let address;
    try {
      address = parseLightningAddress(wanted, env).address;
    } catch (error) {
      throw fail(error.message, 400);
    }
    await resolveAddress(address);

    for (const other of store().list()) {
      if (other.oid === oid) {
        // Zaps to this person would land in their own Allowance wallet.
        if (other.receive?.lightningAddress === address) {
          throw fail("that address is this person's receive address; clear it first", 409);
        }
        continue;
      }
      if (other.allowance?.walletId === verified.connectionId) {
        throw fail('that NWC connection is already linked to another person', 409);
      }
      if (other.allowance?.lightningAddress === address || other.receive?.lightningAddress === address) {
        throw fail('that Lightning address already belongs to another person', 409);
      }
    }

    // After the last await: a removal made while this waited on the connection
    // or the address stands, even for a person who was already removed when it
    // started (a newer tombstone is a newer removal).
    if (removedSince(oid, removalBefore)) {
      throw fail(
        ownLink
          ? 'this person was removed while the wallet was being checked; nothing was linked'
          : 'this person was removed meanwhile; the new LNbits wallet is unused, delete it in LNbits',
        409,
      );
    }
    if (onlyIfUnset) refuseIfLinked(oid);

    // An admin linking a wallet is an admin adding the person (again). One
    // write: a failure leaves the removal, the profile and the link as they were.
    const person = store().linkAllowance(
      oid,
      { displayName, walletId: verified.connectionId, nwc: nwcUrl.trim(), lightningAddress: address, source: 'operator' },
      { onlyIfUnset },
    );
    return { person, balanceSats: verified.balanceSats };
  };

  /**
   * Onboards people with a provisioner built for this one request. Sequential
   * on purpose (a handful of people, and LNbits is not hammered); one
   * person's failure is reported and the rest carry on. Returns one result
   * per person: provisioned, already-linked or failed (with a message safe to
   * show the admin). No credential appears in a result.
   */
  const provisionPeople = async ({ provisioner, people, budgetSats, refreshSeconds }) => {
    // Checked once, before the provisioner creates anything in LNbits.
    assertStoreCanSeal();
    // Someone already removed when the batch started is an admin re-adding
    // them; a removal made after that (while LNbits works on this person or
    // on someone before them in the batch) must stand. The map keeps which
    // removal was in force (the tombstone's time, null when none), so a
    // second removal of a re-added person is told apart from the first.
    const removedAtStart = new Map();
    for (const entry of people) {
      const oid = normalizeOid(entry?.oid);
      if (oid && !removedAtStart.has(oid)) removedAtStart.set(oid, removalStamp(oid));
    }
    const results = [];
    for (const entry of people) {
      const oid = normalizeOid(entry?.oid);
      if (!oid) {
        results.push({ oid: String(entry?.oid || '').slice(0, 64), status: 'failed', message: 'not an Entra object id' });
        continue;
      }
      // A second request for the same person would pass the same check while
      // the first waits on LNbits, and both would create a wallet there.
      // (A store without reservations, such as a test double, has only the set.)
      let reservation = null;
      if (!provisioning.has(oid)) {
        reservation = typeof store().reserveProvisioning === 'function' ? store().reserveProvisioning(oid) : () => {};
      }
      if (!reservation) {
        results.push({
          oid,
          displayName: (typeof entry.displayName === 'string' && entry.displayName.trim()) || null,
          status: 'failed',
          message: 'this person is being provisioned by another request; reload the list when it has finished',
        });
        continue;
      }
      provisioning.add(oid);
      try {
        const current = store().get(oid);
        const displayName = (typeof entry.displayName === 'string' && entry.displayName.trim()) || current?.displayName || null;
        if (current?.allowance) {
          results.push({ oid, displayName, status: 'already-linked', lightningAddress: current.allowance.lightningAddress });
          continue;
        }
        const wasRemoved = removedAtStart.get(oid);
        try {
          if (removedSince(oid, wasRemoved)) {
            throw fail('this person was removed meanwhile; nothing was created for them', 409);
          }
          const made = await provisioner.provisionAllowance({ oid, displayName }, { budgetSats, refreshSeconds });
          if (removedSince(oid, wasRemoved)) {
            throw fail('this person was removed meanwhile; the new LNbits wallet is unused, delete it in LNbits', 409);
          }
          let linked;
          try {
            linked = await linkAllowanceWallet({
              oid,
              displayName,
              nwcUrl: made.nwcUrl,
              lightningAddress: made.lightningAddress,
              onlyIfUnset: true,
              removalAtStart: wasRemoved,
            });
          } catch (error) {
            if (error.status === 409 && store().get(oid)?.allowance) {
              // Linked by hand while LNbits was working: that link stays.
              throw fail(
                'an Allowance wallet was linked meanwhile and stays; delete the new LNbits wallet only after checking that the linked address is not its own',
                409,
              );
            }
            throw error;
          }
          const { person } = linked;
          results.push({
            oid,
            displayName,
            status: 'provisioned',
            allowanceWalletId: person.allowance.walletId,
            lightningAddress: person.allowance.lightningAddress,
          });
        } catch (error) {
          console.warn('Provisioning failed for one person:', oid, error.expose ? error.message : error.name);
          results.push({
            oid,
            displayName,
            status: 'failed',
            message: error.expose ? error.message : 'provisioning failed; see the backend log',
          });
        }
      } finally {
        provisioning.delete(oid);
        try {
          reservation();
        } catch (error) {
          // Left behind, it is taken over once stale; the result stands.
          console.warn('Could not release the provisioning reservation for', oid, error.code || error.message);
        }
      }
    }
    return results;
  };

  /**
   * An admin removes one person: Zaplie forgets their record and wallet
   * connection and refuses them until an admin links them again; the next
   * allowance sync deletes their schedule. Nobody else is affected, and the
   * list is not marked complete. Their Allowance wallet and its sats stay in
   * LNbits (docs/LNBITS_MIGRATION.adoc, "When someone leaves").
   */
  const removePerson = (oidInput, { by } = {}) => {
    const oid = normalizeOid(oidInput);
    if (!oid) throw fail('invalid Entra object id', 400);
    if (!store().get(oid)) throw fail('not in the directory', 404);
    store().remove(oid, { by });
    return { removed: true };
  };

  /** The admin's statement that everyone is in the list (see listDirectoryUsers). */
  const markComplete = () => {
    store().markComplete();
    return { complete: true };
  };

  const requirePerson = (oidInput) => {
    const person = store().get(oidInput);
    if (!person) throw fail('No Zaplie wallet is linked to this account', 403);
    return person;
  };

  /**
   * Sets where a person receives: the Lightning address of their own Private
   * wallet. `undefined` keeps it, `null` or '' clears it. The address is
   * resolved before it is saved; an Allowance address is refused.
   */
  const setReceiveTarget = async (oidInput, { lightningAddress }) => {
    const person = requirePerson(oidInput);
    if (lightningAddress === undefined) return person;
    if (lightningAddress === null || lightningAddress === '') {
      return store().setReceiveTarget(person.oid, { lightningAddress: null });
    }
    const params = await resolveAddress(lightningAddress);
    // After the await: a person removed and added again while the address
    // resolved is a new record (a new createdAt), and the address was asked
    // for the old one. Checked and written with no await in between.
    const current = store().get(person.oid);
    if (!current || current.createdAt !== person.createdAt) {
      throw fail('this person was removed or added again meanwhile; try again', 409);
    }
    if (isAllowancePayLink(params.address, env) || store().findByAllowanceAddress(params.address)) {
      throw fail('that is a Zaplie allowance address, not your own wallet', 400);
    }
    return store().setReceiveTarget(person.oid, { lightningAddress: params.address });
  };

  /** An invoice that pays `amountSats` to the person's Lightning address. */
  const createInvoiceFor = async (oidInput, { amountSats, memo }) => {
    const person = store().get(oidInput);
    if (!person) throw fail('Recipient is not registered with Zaplie', 404);
    const name = person.displayName || 'This person';
    if (!person.receive?.lightningAddress) {
      throw fail(`${name} has not set up where they receive zaps yet`, 409);
    }
    try {
      return {
        paymentRequest: await requestAddressInvoice(person.receive.lightningAddress, amountSats, memo, { env }),
        via: 'lightning-address',
      };
    } catch (error) {
      if (error instanceof LnurlPayError) {
        throw fail(`${name}'s Lightning address failed: ${error.message}`, error.status === 409 ? 409 : 502, {
          expose: true,
        });
      }
      throw error;
    }
  };

  /** The NWC wallet behind a person's Allowance wallet, or null. */
  const allowanceWallet = (person) => (person?.allowance?.nwc ? nwc().open(person.allowance.nwc) : null);

  /** The Treasury's NWC wallet (ZAPLIE_TREASURY_NWC). */
  const treasuryWallet = () => {
    const url = treasuryNwc(env);
    if (!url) throw fail('ZAPLIE_TREASURY_NWC must be set', 503);
    return nwc().open(url);
  };

  // get_info once per connection: only a wallet that advertises get_budget
  // is asked for its budget (LNbits nwcprovider enforces one but cannot
  // report it, so it reads as "not reported" rather than a guess).
  const budgetFor = async (wallet) => {
    let methods = methodsByConnection.get(wallet.connectionId);
    if (!methods) {
      methods = (await wallet.getInfo())?.methods || [];
      methodsByConnection.set(wallet.connectionId, methods);
    }
    return wallet.getBudget(methods);
  };

  // The budget is optional: a slow get_info or get_budget answers "not
  // reported" instead of holding up the balance (the bot gives up after 10 s).
  // The read itself carries on, so its methods are kept for the next one.
  const budgetInTime = (read) => {
    let timer;
    const late = new Promise((resolve) => {
      timer = setTimeout(resolve, budgetTimeoutMs, null);
      timer.unref?.();
    });
    return Promise.race([read, late]).finally(() => clearTimeout(timer));
  };

  /** Allowance balance and, when the wallet reports one, its budget. */
  const balancesFor = async (oidInput) => {
    const person = requirePerson(oidInput);
    const wallet = allowanceWallet(person);
    if (!wallet) return { allowanceSats: null, budget: null };
    const [allowanceSats, budget] = await Promise.all([
      wallet.getBalanceSats(),
      budgetInTime(budgetFor(wallet).catch(() => null)),
    ]);
    return { allowanceSats, budget };
  };

  return {
    allowanceWallet,
    balancesFor,
    createInvoiceFor,
    ensurePerson,
    linkAllowanceWallet,
    markComplete,
    provisionPeople,
    removePerson,
    requirePerson,
    setReceiveTarget,
    store,
    treasuryWallet,
  };
};

let defaultDirectory = null;
const walletDirectory = () => {
  if (!defaultDirectory) defaultDirectory = createWalletDirectory();
  return defaultDirectory;
};

module.exports = { createWalletDirectory, walletDirectory };
