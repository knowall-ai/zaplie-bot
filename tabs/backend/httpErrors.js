// filepath: tabs/backend/httpErrors.js
// How the backend answers what no route handled, and what a route threw.
//   * Unknown /api/* and /internal/* paths: JSON 404 {error: 'not_found'},
//     never the portal's index.html with a 200.
//   * Anything thrown and not answered: JSON with a short correlation id the
//     person can quote; the details (stack included) go to the server log
//     only. No stack or internal message ever reaches a response.
//   * Client error reports (POST /api/client-errors): the portal's error page
//     logs its reference id here, so support can find it in App Service logs.
const crypto = require('crypto');

const MAX_FIELD = 300;
// A server-side stack is logged whole (scrubbed, on one line) up to this
// size: the client-report limit above would drop every frame behind a long
// message, and the correlation id must find the full details.
const MAX_STACK = 8000;
const KEY_LIKE = /[0-9a-f]{32,}/gi;
const NWC_LIKE = /nostr\+walletconnect:\/\/\S+/gi;
const JWT_LIKE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g;
// The value after a credential word, quoted or not: "password is x",
// "token=x", "Authorization: Bearer x", {"password": "x"}, client_secret=x.
// A quoted value is removed whole, spaces included; an auth scheme word
// after the label is skipped, so the credential itself is what is removed.
const CREDENTIAL =
  /((?:\b|_)[\w-]*(?:password|passwd|secret|token|authorization|bearer|api[_-]?key)[\w-]*)(\\*["']?\s*(?:is\b|[:=])?\s*)(?:\\*"(?:[^"\\]|\\.)*"?|\\*'(?:[^'\\]|\\.)*'?|(?:(?:bearer|basic)\s+)?\S+)/gi;
const CLIENT_REPORT_KEYS = new Set(['referenceId', 'kind', 'route', 'message']);
const MAX_REPORT_FIELD = 2000;
const REFERENCE = /^[A-Z0-9]{8}$/;

const correlationId = () => crypto.randomBytes(5).toString('hex').toUpperCase().slice(0, 8);

// Free text from a request or an error can carry a key, a token, a
// password or a connection string; none is ever logged.
const scrubTo = (max) => (value) =>
  String(value ?? '')
    .replace(NWC_LIKE, '[redacted]')
    .replace(JWT_LIKE, '[redacted]')
    .replace(CREDENTIAL, '$1$2[redacted]')
    .replace(KEY_LIKE, '[redacted]')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, max);

/** A client-report field or a request path: scrubbed, at most 300 characters. */
const scrub = scrubTo(MAX_FIELD);
/** A server-side stack: scrubbed the same way, its frames kept. */
const scrubStack = scrubTo(MAX_STACK);

const notFoundJson = (_req, res) => {
  res.status(404).json({ error: 'not_found' });
};

/** The last middleware: JSON, a correlation id, no stack. */
const createErrorHandler = ({ log = console.error } = {}) =>
  // Express recognises an error handler by its four parameters.
  (error, req, res, next) => {
    const id = correlationId();
    const status =
      Number.isInteger(error?.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
    log('Unhandled request error', id, req.method, scrub(String(req.originalUrl || req.url).split('?')[0]), scrubStack(error?.stack || error?.message));
    // Part of the body is already out (a sendFile or static stream failed
    // mid-way): Express's own handler destroys the socket, so a kept-alive
    // client is not left waiting for the rest of a declared length.
    if (res.headersSent) {
      next(error);
      return;
    }
    res.set('X-Correlation-Id', id);
    res.status(status).json({
      error: status >= 500 ? 'internal_error' : status === 404 ? 'not_found' : 'bad_request',
      correlationId: id,
    });
  };

// The portal's report (tabs/src/utils/appErrors.ts): four string fields,
// nothing else. The route is open, so anything else is refused unlogged.
const isClientReport = (body) =>
  typeof body === 'object' &&
  body !== null &&
  !Array.isArray(body) &&
  Object.keys(body).every((key) => CLIENT_REPORT_KEYS.has(key)) &&
  ['kind', 'route', 'message'].every(
    (key) => body[key] === undefined || (typeof body[key] === 'string' && body[key].length <= MAX_REPORT_FIELD),
  );

const clientErrorRoute = ({ log = console.error } = {}) => (req, res) => {
  if (!isClientReport(req.body)) {
    res.status(400).json({ error: 'bad_request' });
    return;
  }
  const { referenceId, kind, route, message } = req.body;
  if (typeof referenceId !== 'string' || !REFERENCE.test(referenceId)) {
    res.status(400).json({ error: 'bad_request' });
    return;
  }
  log('Portal client error', referenceId, scrub(kind), scrub(route), scrub(message));
  res.status(204).end();
};

module.exports = { clientErrorRoute, correlationId, createErrorHandler, notFoundJson, scrub };
