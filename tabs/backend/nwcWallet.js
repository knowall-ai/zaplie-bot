// filepath: tabs/backend/nwcWallet.js
// Nostr Wallet Connect (NIP-47) access to a wallet Zaplie spends from: each
// person's Allowance wallet and the Treasury. Zaplie holds only the NWC
// connection string, never an LNbits key, so the backend behind the
// connection can change (LNbits nwcprovider today) without touching Zaplie.
//
// The connection string carries a secret: it is never logged, never put in an
// error message and never returned by an API. `connectionId` (a hash) is the
// stable, non-reversible handle used everywhere else.
//
// Payment outcomes are classified so callers never guess:
//   * NwcPaymentRefused - the wallet answered with a definite refusal
//     (insufficient balance, budget used up, not permitted): nothing was
//     paid, a retry is safe. PAYMENT_FAILED is not one of them on its own:
//     it can arrive while the payment is still in flight, so it counts as a
//     refusal only once the wallet's own record of the invoice says failed.
//   * NwcPaymentUnknown - no answer, or an answer that does not say: the
//     invoice is looked up once; if that cannot settle it either, the outcome
//     is unknown and must be reconciled, never retried blind.
const crypto = require('crypto');
const { publicLnbitsHost } = require('./lnbitsConfig');

const DEFAULT_TIMEOUT_MS = 20 * 1000;
const PAY_TIMEOUT_MS = 45 * 1000;
const HEX64 = /^[0-9a-f]{64}$/i;
const REQUIRED_METHODS = ['pay_invoice', 'make_invoice', 'get_balance', 'lookup_invoice', 'list_transactions'];
// NIP-47 error codes that prove nothing was paid. PAYMENT_FAILED is handled
// on its own in payInvoice (confirmed by a lookup first).
const REFUSAL_CODES = new Set([
  'INSUFFICIENT_BALANCE',
  'QUOTA_EXCEEDED',
  'RATE_LIMITED',
  'RESTRICTED',
  'UNAUTHORIZED',
  'NOT_IMPLEMENTED',
]);

/**
 * The state of an NWC transaction, read one way everywhere:
 * 'settled' | 'pending' | 'failed' | null (not known). A wallet that sends no
 * `state` (older NIP-47) is settled when it reports a positive `settled_at`.
 * `accepted` (a hold invoice, not yet settled) is pending. Nothing is ever
 * read as failed unless the wallet says so.
 */
const TRANSACTION_STATES = { settled: 'settled', pending: 'pending', accepted: 'pending', failed: 'failed' };
const transactionState = (tx) => {
  if (!tx || typeof tx !== 'object') return null;
  if (tx.state !== undefined && tx.state !== null) {
    const word = String(tx.state).toLowerCase();
    return Object.prototype.hasOwnProperty.call(TRANSACTION_STATES, word) ? TRANSACTION_STATES[word] : null;
  }
  return typeof tx.settled_at === 'number' && tx.settled_at > 0 ? 'settled' : null;
};

// True when `value` is a plain object with no key outside `allowed`.
const hasOnly = (value, allowed) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every((key) => allowed.includes(key));

class NwcError extends Error {
  // `expose` messages are written here, from codes, never from the wallet's
  // free text, so they are safe to show the person.
  constructor(message, { status = 502, code = 'NWC_ERROR', expose = false } = {}) {
    super(message);
    this.name = 'NwcError';
    this.status = status;
    this.code = code;
    this.expose = expose;
  }
}
class NwcPaymentRefused extends NwcError {
  constructor(message, code) {
    super(message, { status: 409, code, expose: true });
    this.name = 'NwcPaymentRefused';
  }
}
class NwcPaymentUnknown extends NwcError {
  constructor(message) {
    super(message, { status: 503, code: 'OUTCOME_UNKNOWN' });
    this.name = 'NwcPaymentUnknown';
  }
}

const REFUSAL_MESSAGES = {
  INSUFFICIENT_BALANCE: 'The wallet does not have enough sats for this payment.',
  QUOTA_EXCEEDED: 'The wallet budget for this period is used up.',
  RATE_LIMITED: 'The wallet is rate limited; try again shortly.',
  RESTRICTED: 'The wallet connection is not allowed to make this payment.',
  UNAUTHORIZED: 'The wallet connection is no longer authorised.',
  NOT_IMPLEMENTED: 'The wallet does not support this payment.',
  PAYMENT_FAILED: 'The payment failed and nothing was sent.',
};

/** Relay URLs a connection may use: ZAPLIE_NWC_RELAYS, else the LNbits nostrclient relay. */
const allowedRelays = (env = process.env) => {
  const configured = String(env.ZAPLIE_NWC_RELAYS || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (configured.length > 0) return new Set(configured);
  const host = publicLnbitsHost(env);
  return new Set(host ? [`wss://${host}/nostrclient/api/v1/relay`] : []);
};

/**
 * Validates a pasted NWC connection string without connecting.
 * Returns `{ url, walletPubkey, relayUrls, lud16, connectionId }`; throws an
 * exposable 400 that never echoes the string.
 */
const parseNwcUrl = (value, env = process.env) => {
  const url = typeof value === 'string' ? value.trim() : '';
  const bad = (why) => new NwcError(`That is not a usable NWC connection string: ${why}.`, { status: 400, code: 'BAD_NWC', expose: true });
  if (!/^nostr\+walletconnect:\/\//i.test(url)) throw bad('it must start with nostr+walletconnect://');
  let parsed;
  try {
    parsed = new URL(url.replace(/^nostr\+walletconnect:\/\//i, 'http://'));
  } catch (_error) {
    throw bad('it could not be read');
  }
  const walletPubkey = parsed.hostname.toLowerCase();
  const secret = parsed.searchParams.get('secret') || '';
  const relayUrls = parsed.searchParams.getAll('relay').map((relay) => relay.trim());
  if (!HEX64.test(walletPubkey)) throw bad('the wallet public key is missing');
  if (!HEX64.test(secret)) throw bad('the secret is missing');
  if (relayUrls.length === 0) throw bad('it names no relay');
  const allowed = allowedRelays(env);
  for (const relay of relayUrls) {
    if (!/^wss:\/\//i.test(relay)) throw bad('relays must use wss://');
    if (!allowed.has('*') && !allowed.has(relay)) {
      throw new NwcError(
        `That NWC connection uses a relay Zaplie does not accept. Allowed: ${[...allowed].join(', ') || 'none configured'}.`,
        { status: 400, code: 'BAD_NWC', expose: true },
      );
    }
  }
  const lud16 = (parsed.searchParams.get('lud16') || '').trim().toLowerCase() || null;
  const connectionId = `nwc_${crypto.createHash('sha256').update(`${walletPubkey}:${secret.toLowerCase()}`).digest('hex').slice(0, 24)}`;
  return { url: withLowerCaseSecret(url, parsed, secret), walletPubkey, relayUrls, lud16, connectionId };
};

// The SDK derives keys from the secret as given; NIP-47 secrets are
// lower-case hex, so an upper-case paste is lower-cased in the string the
// SDK receives (connectionId already hashes the lower-case form).
function withLowerCaseSecret(url, parsed, secret) {
  const lower = secret.toLowerCase();
  if (lower === secret) return url;
  const replaced = url.replace(/([?&]secret=)([0-9a-f]{64})(?=&|#|$)/i, (_match, prefix) => `${prefix}${lower}`);
  if (replaced !== url) return replaced;
  parsed.searchParams.set('secret', lower);
  return `nostr+walletconnect://${parsed.hostname}?${parsed.searchParams.toString()}`;
}

/** Clients are cached per connection and relay list: one secret may be pasted with other relays. */
const clientKey = (connection) => `${connection.connectionId}|${[...connection.relayUrls].sort().join(',')}`;

const sdkClientFactory = (url) => {
  // Loaded lazily: the SDK opens relay sockets, which tests never need.
  // eslint-disable-next-line global-require
  const { NWCClient } = require('@getalby/sdk/nwc');
  return new NWCClient({ nostrWalletConnectUrl: url });
};

const withTimeout = (promise, ms, onTimeout) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(onTimeout()), ms);
    }),
  ]).finally(() => clearTimeout(timer));
};

// LNbits nwcprovider answers 64 zeros when its backend kept no preimage; that
// hashes to one constant, so every such payment would share a payment hash.
const PLACEHOLDER_PREIMAGE = /^0{64}$/;

const paymentHashOf = (preimage) =>
  typeof preimage === 'string' && HEX64.test(preimage) && !PLACEHOLDER_PREIMAGE.test(preimage)
    ? crypto.createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex')
    : null;

// Only a number, or a string of digits, is an amount. Number() would read
// null, '' and [] as 0, which is a balance nobody reported.
const msatToSats = (msat) => {
  const value = typeof msat === 'string' && /^\d+$/.test(msat) ? Number(msat) : msat;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value / 1000) : null;
};

// The SDK's errors are all named "Error": the class name says what happened.
const isTimeoutOrNetwork = (error) =>
  /timeout|network|publish|connect|closed/i.test(`${error?.name} ${error?.constructor?.name} ${error?.code}`);

/**
 * One wallet behind one NWC connection. `clientFactory` is injectable so
 * tests drive a fake wallet; clients are cached per connection and reused
 * (the SDK's pool reconnects relays on its own).
 */
const createNwcWalletFactory = ({
  clientFactory = sdkClientFactory,
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  payTimeoutMs = PAY_TIMEOUT_MS,
} = {}) => {
  const clients = new Map();

  const clientFor = (connection) => {
    const key = clientKey(connection);
    let client = clients.get(key);
    if (!client) {
      client = clientFactory(connection.url);
      clients.set(key, client);
    }
    return client;
  };

  // Closes the client a failed call used, and forgets it only if the cache
  // still holds that same client: a late failure on an old client must not
  // close the one that replaced it.
  const drop = (key, client) => {
    if (clients.get(key) === client) clients.delete(key);
    try {
      client?.close?.();
    } catch (_error) {
      // Closing a broken client must not mask the error that led here.
    }
  };

  const call = async (connection, method, run, ms = timeoutMs) => {
    let client = null;
    try {
      client = clientFor(connection);
      return await withTimeout(run(client), ms, () =>
        new NwcError(`NWC ${method} timed out`, { code: 'TIMEOUT' }),
      );
    } catch (error) {
      // A stuck or broken relay connection is rebuilt on the next call.
      if (client && isTimeoutOrNetwork(error)) drop(clientKey(connection), client);
      if (error instanceof NwcError) throw error;
      // The wallet's own text is not shown to people; its code is kept.
      throw new NwcError(`NWC ${method} failed`, { code: error?.code || 'NWC_ERROR' });
    }
  };

  /** A wallet handle for a connection string (validated here). */
  const open = (nwcUrl) => {
    const connection = parseNwcUrl(nwcUrl, env);

    const getInfo = () => call(connection, 'get_info', (client) => client.getInfo());

    const getBalanceSats = async () => {
      const result = await call(connection, 'get_balance', (client) => client.getBalance());
      return msatToSats(result?.balance);
    };

    // LNbits nwcprovider does not implement get_budget; a wallet that
    // advertises it is asked, anything else reads as "not reported".
    const getBudget = async (methods) => {
      if (!Array.isArray(methods) || !methods.includes('get_budget')) return null;
      try {
        const budget = await call(connection, 'get_budget', (client) => client.getBudget());
        if (!budget || !Number.isFinite(budget.total_budget)) return null;
        const totalSats = msatToSats(budget.total_budget);
        const usedSats = msatToSats(budget.used_budget);
        return {
          totalSats,
          usedSats,
          // In msat, rounded down once: total and used rounded apart can
          // overstate what is left by a sat.
          remainingSats:
            totalSats === null || usedSats === null
              ? null
              : msatToSats(Math.max(0, Number(budget.total_budget) - Number(budget.used_budget))),
          renewsAt: Number.isFinite(budget.renews_at) ? budget.renews_at : null,
          renewalPeriod: budget.renewal_period || null,
        };
      } catch (_error) {
        return null;
      }
    };

    const makeInvoice = async (input) => {
      // Internal callers check their input already; a wrong key or amount is
      // still refused here rather than sent to the wallet.
      if (!hasOnly(input, ['amountSats', 'description'])) {
        throw new NwcError('unknown invoice option', { status: 400 });
      }
      const { amountSats, description } = input;
      if (!Number.isSafeInteger(amountSats) || amountSats <= 0 || (description !== undefined && typeof description !== 'string')) {
        throw new NwcError('invalid invoice request', { status: 400 });
      }
      const tx = await call(connection, 'make_invoice', (client) =>
        client.makeInvoice({ amount: amountSats * 1000, description: description || '' }),
      );
      if (!tx || typeof tx.invoice !== 'string' || !tx.invoice) {
        throw new NwcError('The wallet did not return an invoice');
      }
      return { paymentRequest: tx.invoice, paymentHash: tx.payment_hash || null };
    };

    const lookupInvoice = (request) =>
      call(connection, 'lookup_invoice', (client) => client.lookupInvoice(request));

    const listTransactions = async (input = {}) => {
      if (!hasOnly(input, ['limit', 'offset', 'from'])) {
        throw new NwcError('unknown transaction-list option', { status: 400 });
      }
      const { limit = 100, offset = 0, from } = input;
      if (
        !Number.isSafeInteger(limit) || limit <= 0 ||
        !Number.isSafeInteger(offset) || offset < 0 ||
        (from !== undefined && (!Number.isSafeInteger(from) || from < 0))
      ) {
        throw new NwcError('invalid transaction-list request', { status: 400 });
      }
      const result = await call(connection, 'list_transactions', (client) =>
        client.listTransactions({ limit, offset, ...(from ? { from } : {}) }),
      );
      return Array.isArray(result?.transactions) ? result.transactions : [];
    };

    /**
     * Pays a BOLT 11 invoice. Resolves `{ paymentHash, feesSats }` when the
     * wallet confirms; throws NwcPaymentRefused (nothing paid) or
     * NwcPaymentUnknown (reconcile by the invoice).
     */
    // The wallet's own record of the invoice, or null when it cannot say.
    const lookupOrNull = async (paymentRequest) => {
      try {
        return await lookupInvoice({ invoice: paymentRequest });
      } catch (_lookupError) {
        return null;
      }
    };

    const settledPayment = (tx) => {
      const settledHash = HEX64.test(String(tx.payment_hash || '')) ? tx.payment_hash.toLowerCase() : paymentHashOf(tx.preimage);
      if (!settledHash) throw new NwcPaymentUnknown('The wallet settled a payment it could not identify');
      return { paymentHash: settledHash, feesSats: msatToSats(tx.fees_paid) || 0 };
    };

    const payInvoice = async (paymentRequest) => {
      let client = null;
      try {
        client = clientFor(connection);
        const result = await withTimeout(
          client.payInvoice({ invoice: paymentRequest }),
          payTimeoutMs,
          () => new NwcError('NWC pay_invoice timed out', { code: 'TIMEOUT' }),
        );
        const paymentHash = paymentHashOf(result?.preimage);
        if (paymentHash) return { paymentHash, feesSats: msatToSats(result.fees_paid) || 0 };
        // Paid, but without a usable preimage: the wallet's own record of the
        // invoice names the payment. Without it the payment cannot be recorded.
        const tx = await lookupOrNull(paymentRequest);
        if (transactionState(tx) === 'settled' && HEX64.test(String(tx.payment_hash || ''))) {
          return { paymentHash: tx.payment_hash.toLowerCase(), feesSats: msatToSats(tx.fees_paid ?? result?.fees_paid) || 0 };
        }
        throw new NwcPaymentUnknown('The wallet confirmed a payment without a preimage');
      } catch (error) {
        if (error instanceof NwcPaymentUnknown) throw error;
        // PAYMENT_FAILED can arrive while the payment is still in flight
        // (e.g. after a timeout), so it only releases the key once the
        // wallet's own record of the invoice says failed.
        if (error?.code === 'PAYMENT_FAILED') {
          const tx = await lookupOrNull(paymentRequest);
          const state = transactionState(tx);
          if (state === 'failed') {
            throw new NwcPaymentRefused(REFUSAL_MESSAGES.PAYMENT_FAILED, 'PAYMENT_FAILED');
          }
          if (state === 'settled') return settledPayment(tx);
          throw new NwcPaymentUnknown('The wallet did not confirm the payment failed');
        }
        if (REFUSAL_CODES.has(error?.code)) {
          throw new NwcPaymentRefused(REFUSAL_MESSAGES[error.code], error.code);
        }
        if (client && isTimeoutOrNetwork(error)) drop(clientKey(connection), client);
        // No definite answer: ask the wallet once what became of the invoice.
        const tx = await lookupOrNull(paymentRequest);
        const state = transactionState(tx);
        if (state === 'settled') return settledPayment(tx);
        if (state === 'failed') {
          throw new NwcPaymentRefused(REFUSAL_MESSAGES.PAYMENT_FAILED, 'PAYMENT_FAILED');
        }
        throw new NwcPaymentUnknown('The wallet did not confirm the payment');
      }
    };

    return {
      connectionId: connection.connectionId,
      lud16: connection.lud16,
      getInfo,
      getBalanceSats,
      getBudget,
      makeInvoice,
      lookupInvoice,
      listTransactions,
      payInvoice,
    };
  };

  /**
   * Connects to a pasted string and checks it can do what Zaplie needs:
   * returns `{ connectionId, lud16, balanceSats, methods }`.
   */
  const verify = async (nwcUrl) => {
    const wallet = open(nwcUrl);
    const info = await wallet.getInfo();
    const methods = Array.isArray(info?.methods) ? info.methods : [];
    const missing = REQUIRED_METHODS.filter((method) => !methods.includes(method));
    if (missing.length > 0) {
      throw new NwcError(
        `That NWC connection lacks permissions Zaplie needs: ${missing.join(', ')}. Grant pay, invoice, lookup, history, balance and info.`,
        { status: 400, code: 'BAD_NWC', expose: true },
      );
    }
    const balanceSats = await wallet.getBalanceSats();
    return { connectionId: wallet.connectionId, lud16: wallet.lud16 || info?.lud16 || null, balanceSats, methods };
  };

  const closeAll = () => {
    for (const [key, client] of [...clients]) drop(key, client);
  };

  return { open, verify, closeAll };
};

let defaultFactory = null;
const nwcWallets = () => {
  if (!defaultFactory) defaultFactory = createNwcWalletFactory();
  return defaultFactory;
};

/** Tests swap the process-wide factory for one over a fake wallet. */
const setNwcWalletsForTests = (factory) => {
  defaultFactory = factory;
};

module.exports = {
  NwcError,
  NwcPaymentRefused,
  NwcPaymentUnknown,
  REQUIRED_METHODS,
  allowedRelays,
  createNwcWalletFactory,
  nwcWallets,
  parseNwcUrl,
  paymentHashOf,
  setNwcWalletsForTests,
  transactionState,
};
