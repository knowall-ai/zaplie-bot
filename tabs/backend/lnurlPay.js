// filepath: tabs/backend/lnurlPay.js
// Pays a person at their Lightning address (LUD-16 over LUD-06/LUD-12):
// resolve https://<domain>/.well-known/lnurlp/<name>, ask its callback for an
// invoice of the exact amount, and check the invoice really is for that amount
// before anyone pays it.
//
// The address is typed by a user, so every fetch here is a request to a host a
// user chose. Guards: HTTPS only, the domain must be on the allow-list
// (ZAPLIE_LIGHTNING_ADDRESS_DOMAINS, default: the public LNbits host only, so
// allowance sats cannot leave the instance by default), no IP literals, no
// redirects, the callback must stay on the same host, a timeout and a size cap.
const dns = require('dns').promises;
const https = require('https');
const net = require('net');
const { Readable } = require('stream');
const { REQUEST_TIMEOUT_MS, publicLnbitsHost } = require('./lnbitsConfig');

const ADDRESS_PATTERN = /^([a-z0-9._+-]{1,64})@([a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})+)$/;
const IPV4_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_INVOICE_LENGTH = 4096;

class LnurlPayError extends Error {
  // 4xx messages describe the address and are safe to show the person who
  // typed it; 502s are an upstream failure and stay generic.
  constructor(message, status = 502) {
    super(message);
    this.name = 'LnurlPayError';
    this.status = status;
    this.expose = status < 500;
  }
}

/** The domains a Lightning address may point at. `*` allows any public domain. */
const allowedAddressDomains = (env = process.env) => {
  const configured = String(env.ZAPLIE_LIGHTNING_ADDRESS_DOMAINS || '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  if (configured.length > 0) return new Set(configured);
  const host = publicLnbitsHost(env);
  return new Set(host ? [host] : []);
};

/**
 * `{ name, domain, address }` for a well-formed address on an allowed domain;
 * throws LnurlPayError(400) otherwise.
 */
const parseLightningAddress = (value, env = process.env) => {
  const address = typeof value === 'string' ? value.trim().toLowerCase() : '';
  const match = ADDRESS_PATTERN.exec(address);
  if (!match) {
    throw new LnurlPayError('That is not a Lightning address (name@domain).', 400);
  }
  const [, name, domain] = match;
  if (IPV4_PATTERN.test(domain)) {
    throw new LnurlPayError('A Lightning address must use a domain name.', 400);
  }
  // The URL parser reads other spellings (0x8.8.8.8, 127.1) as IPv4 too.
  let hostname;
  try {
    hostname = new URL(`https://${domain}`).hostname;
  } catch (_error) {
    hostname = null;
  }
  if (hostname !== domain || net.isIP(hostname) !== 0) {
    throw new LnurlPayError('A Lightning address must use a domain name.', 400);
  }
  const allowed = allowedAddressDomains(env);
  if (!allowed.has('*') && !allowed.has(domain)) {
    throw new LnurlPayError(
      `Lightning addresses on ${domain} are not accepted here. Allowed: ${[...allowed].join(', ') || 'none configured'}.`,
      400,
    );
  }
  return { name, domain, address };
};

// An IPv4-mapped IPv6 address as the IPv4 it maps, in its dotted
// (::ffff:127.0.0.1) or hex (::ffff:7f00:1) spelling; anything else unchanged.
const unmapIPv4 = (ip) => {
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (dotted) return dotted[1];
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
  if (!hex) return ip;
  const high = parseInt(hex[1], 16);
  const low = parseInt(hex[2], 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
};

const isPrivateAddress = (ip) => {
  const address = unmapIPv4(ip);
  if (net.isIPv4(address)) {
    const [a, b] = address.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  const lower = address.toLowerCase();
  return (
    lower === '::' || lower === '::1' ||
    /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower) || lower.startsWith('ff')
  );
};

/**
 * With the `*` wildcard the domain is user-chosen, so refuse any that
 * resolves to a private, loopback or link-local address. A named allow-list
 * is operator-trusted and is not resolved: returns null for it.
 *
 * Returns the checked addresses. The requests that follow connect only to
 * them (`pinnedFetch`), so a name that answers public now and private on a
 * second lookup (DNS rebinding) cannot point a request at a private service.
 */
const assertPublicHost = async (domain, env, lookupImpl) => {
  if (!allowedAddressDomains(env).has('*')) return null;
  let records;
  try {
    records = await lookupImpl(domain, { all: true });
  } catch (_error) {
    throw new LnurlPayError('The Lightning address could not be reached.');
  }
  if (!Array.isArray(records) || !records.length || records.some((record) => isPrivateAddress(record.address))) {
    throw new LnurlPayError('A Lightning address must be on a public host.', 400);
  }
  return records.map((record) => ({ address: record.address, family: net.isIP(record.address) }));
};

/**
 * A `lookup` for a socket that answers only with the addresses already
 * checked, never asking DNS again. Same contract as `dns.lookup`, for both
 * the single-address and the `all: true` form.
 */
const pinnedLookup = (records) => (hostname, options, callback) => {
  const done = typeof options === 'function' ? options : callback;
  const settings = options && typeof options === 'object' ? options : {};
  const family = settings.family === 4 || settings.family === 6 ? settings.family : 0;
  const usable = family ? records.filter((record) => record.family === family) : records;
  if (!usable.length) {
    const error = new Error(`No checked address for ${hostname}`);
    error.code = 'ENOTFOUND';
    done(error);
    return;
  }
  if (settings.all) {
    done(null, usable.map((record) => ({ address: record.address, family: record.family })));
    return;
  }
  done(null, usable[0].address, usable[0].family);
};

/**
 * A fetch for the wildcard case that connects only to `records`. It sends a
 * plain HTTPS GET through `requestImpl` (https.request): the URL keeps the
 * hostname, so SNI and the certificate check stay on the name, while the
 * socket's lookup is pinned. A fresh socket each time (`agent: false`), so a
 * pooled one opened elsewhere is never reused. Redirects are not followed
 * (a 3xx is not ok), as with `redirect: 'error'`.
 */
const pinnedFetch = (records, requestImpl = https.request) => (url, { headers, signal } = {}) =>
  new Promise((resolve, reject) => {
    let request;
    try {
      request = requestImpl(
        url,
        { method: 'GET', headers, signal, agent: false, lookup: pinnedLookup(records) },
        (response) => {
          const status = response.statusCode;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            headers: {
              get: (name) => {
                const value = response.headers?.[String(name).toLowerCase()];
                return value === undefined ? null : String(value);
              },
            },
            body: Readable.toWeb(response),
          });
        },
      );
    } catch (error) {
      reject(error);
      return;
    }
    request.on('error', reject);
    request.end();
  });

// Reads the body with a running byte count and stops at the cap: text()
// would buffer whatever a host chooses to send. fetch hands out decompressed
// chunks, so a compressed body is counted as it expands.
const readCapped = async (response) => {
  const reader = response.body?.getReader?.();
  if (!reader) return response.text();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      throw new LnurlPayError('The Lightning address sent an oversized response.');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
};

const fetchJson = async (url, fetchImpl) => {
  let response;
  let text;
  try {
    response = await fetchImpl(url, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.ok) {
      // The cap is in bytes: refused from the declared length before the
      // body is read, counted while it is read, and measured again after.
      const declared = Number(response.headers?.get?.('content-length'));
      if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
        // Refused unread: release the connection.
        await response.body?.cancel?.().catch(() => {});
        throw new LnurlPayError('The Lightning address sent an oversized response.');
      }
      // Read inside the handler: a body that stalls or breaks is a 502 too.
      text = await readCapped(response);
    }
  } catch (error) {
    if (error instanceof LnurlPayError) throw error;
    throw new LnurlPayError('The Lightning address could not be reached.');
  }
  if (!response.ok) {
    // Release the connection: the body of a refusal is never read.
    await response.body?.cancel?.().catch(() => {});
    throw new LnurlPayError(
      `The Lightning address answered with status ${response.status}.`,
      response.status === 404 ? 404 : 502,
    );
  }
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) {
    throw new LnurlPayError('The Lightning address sent an oversized response.');
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch (_error) {
    throw new LnurlPayError('The Lightning address did not answer with JSON.');
  }
  if (body && String(body.status).toUpperCase() === 'ERROR') {
    throw new LnurlPayError('The Lightning address refused the request.');
  }
  return body;
};

// The pay parameters and the fetch to use for the callback: with the
// wildcard, one pinned to the addresses checked here, so the callback (same
// host, checked below) connects where the first request did.
const resolvePayRequest = async (
  value,
  { env = process.env, fetchImpl = fetch, lookupImpl = dns.lookup, requestImpl = https.request } = {},
) => {
  const { name, domain, address } = parseLightningAddress(value, env);
  const checked = await assertPublicHost(domain, env, lookupImpl);
  const fetcher = checked ? pinnedFetch(checked, requestImpl) : fetchImpl;
  const params = await fetchJson(
    `https://${domain}/.well-known/lnurlp/${encodeURIComponent(name)}`,
    fetcher,
  );
  if (!params || params.tag !== 'payRequest') {
    throw new LnurlPayError('That Lightning address does not accept payments.', 400);
  }
  let callback;
  try {
    callback = new URL(params.callback);
  } catch (_error) {
    throw new LnurlPayError('The Lightning address sent an invalid callback.');
  }
  if (callback.protocol !== 'https:' || callback.host.toLowerCase() !== domain) {
    throw new LnurlPayError('The Lightning address sent a callback on another host.');
  }
  const minSendable = Number(params.minSendable);
  const maxSendable = Number(params.maxSendable);
  if (!Number.isSafeInteger(minSendable) || !Number.isSafeInteger(maxSendable) || minSendable > maxSendable) {
    throw new LnurlPayError('The Lightning address sent invalid limits.');
  }
  const commentAllowed = Number.isSafeInteger(params.commentAllowed) ? params.commentAllowed : 0;
  return { payRequest: { address, callback, minSendable, maxSendable, commentAllowed }, fetcher };
};

/**
 * The LUD-06 pay parameters behind an address, validated. `fetchImpl` is used
 * for a named allow-list; with the `*` wildcard every request goes through
 * `requestImpl` with its address pinned to the one checked.
 */
const fetchPayRequest = async (value, options = {}) => (await resolvePayRequest(value, options)).payRequest;

// BOLT 11 amount multipliers, as msat per unit of the human-readable amount.
// 1 BTC = 100,000,000,000 msat; `p` (pico-BTC) is a tenth of a msat.
const MSAT_PER_UNIT = { '': 100000000000n, m: 100000000n, u: 100000n, n: 100n };

/**
 * The amount a BOLT 11 invoice is for, in msat, or null when it carries none.
 * Only the human-readable part is read: this checks a payee's invoice against
 * the amount we asked for, it does not validate the signature (LNbits does).
 */
const bolt11AmountMsat = (invoice) => {
  const text = String(invoice || '').toLowerCase();
  const separator = text.lastIndexOf('1');
  const hrp = separator > 0 ? text.slice(0, separator) : '';
  const match = /^ln[a-z]+?(\d+)([munp]?)$/.exec(hrp);
  if (!match) {
    if (/^ln[a-z]+$/.test(hrp)) return null;
    throw new LnurlPayError('The Lightning address returned an unreadable invoice.');
  }
  const [, digits, multiplier] = match;
  const amount = BigInt(digits);
  if (multiplier === 'p') {
    if (amount % 10n !== 0n) {
      throw new LnurlPayError('The Lightning address returned a sub-millisatoshi invoice.');
    }
    return Number(amount / 10n);
  }
  return Number(amount * MSAT_PER_UNIT[multiplier]);
};

/**
 * An invoice for exactly `amountSats` from the address. Throws LnurlPayError
 * when the amount is outside the address's limits or the invoice it returns
 * is for anything other than what was asked.
 */
const requestInvoice = async (value, amountSats, comment, options = {}) => {
  if (!Number.isSafeInteger(amountSats) || amountSats <= 0) {
    throw new LnurlPayError('The amount must be a whole number of sats above zero.', 400);
  }
  const { payRequest: params, fetcher } = await resolvePayRequest(value, options);
  const amountMsat = amountSats * 1000;
  if (!Number.isSafeInteger(amountMsat) || amountMsat < params.minSendable || amountMsat > params.maxSendable) {
    throw new LnurlPayError(
      `${params.address} accepts ${Math.ceil(params.minSendable / 1000)} to ${Math.floor(params.maxSendable / 1000)} sats.`,
      409,
    );
  }
  const callback = new URL(params.callback);
  callback.searchParams.set('amount', String(amountMsat));
  if (params.commentAllowed > 0 && typeof comment === 'string' && comment.trim()) {
    callback.searchParams.set('comment', comment.trim().slice(0, params.commentAllowed));
  }
  const body = await fetchJson(callback.toString(), fetcher);
  const pr = body?.pr;
  if (typeof pr !== 'string' || pr.length === 0 || pr.length > MAX_INVOICE_LENGTH || !/^ln[a-z0-9]+$/i.test(pr)) {
    throw new LnurlPayError('The Lightning address did not return an invoice.');
  }
  if (bolt11AmountMsat(pr) !== amountMsat) {
    // Paying it anyway would pay whatever the remote side chose to ask for.
    throw new LnurlPayError('The Lightning address returned an invoice for the wrong amount.');
  }
  return pr;
};

module.exports = {
  LnurlPayError,
  allowedAddressDomains,
  bolt11AmountMsat,
  fetchPayRequest,
  parseLightningAddress,
  requestInvoice,
};
