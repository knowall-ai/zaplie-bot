// filepath: tabs/backend/tenantMiddleware.js
// Decides which organisation a request acts for, then runs the rest of the
// request in that tenant's context (tenantContext.js):
//
//   * a verified Entra token: its own `tid` (msalValidator.js has already
//     refused any tenant not on the allow-list);
//   * KnowAll's platform operator (adminRoles.js) may read another allowed
//     organisation by sending X-Zaplie-Act-As-Tenant on a GET; a value that
//     is not a tenant id is refused (400);
//   * the bot's shared-token calls: X-Zaplie-Tenant, which must name an
//     allowed tenant (absent: the home tenant). Only the bot's own token
//     makes the header count: anyone else stays in the home tenant;
//   * anything else (no credential, or a credential that is not a Bearer
//     token): the home tenant. A Bearer token that does not verify is
//     refused here (401).
const { createHash, timingSafeEqual } = require('crypto');
const { extractBearerToken, verifyMsalPayload: defaultVerify } = require('./msalValidator');
const { isPlatformOperator } = require('./adminRoles');
const { homeTenant, isAllowedTenant, normalizeTid } = require('./tenantConfig');
const { runWithTenant } = require('./tenantContext');

const digest = (value) => createHash('sha256').update(String(value)).digest();

// The same comparison authMiddleware.js makes, so the tenant header is never
// honoured for a caller the route is about to refuse.
const isBotToken = (header, env = process.env) => {
  const expected = env.TAB_BACKEND_TOKEN;
  return Boolean(expected) && typeof header === 'string' && timingSafeEqual(digest(header), digest(expected));
};

/**
 * For what the whole deployment shares and only the home organisation may
 * use yet (docs/MULTI_TENANT.adoc): the Fund wallet and allowance sync, the
 * GitHub App and its identity and repository links, the rewards store. Any
 * other organisation, and the platform operator acting for one, gets a 403.
 */
const requireHomeTenant = (req, res, next) => {
  const home = homeTenant();
  if (req.zaplie && req.zaplie.tid !== home) {
    res.status(403).json({ error: 'not available for this organisation yet' });
    return;
  }
  next();
};

const createTenantMiddleware = ({ verifyMsalPayload = defaultVerify } = {}) => async (req, res, next) => {
  req.zaplie = { tid: homeTenant(), actingAsPlatform: false };
  const bearer = extractBearerToken(req);
  if (bearer) {
    try {
      const claims = await verifyMsalPayload(bearer);
      req.zaplie.tid = normalizeTid(claims.tid);
      // Absent: the caller's own organisation. Supplied but not a tenant id:
      // refused, never quietly served as the caller's own organisation.
      const actAsHeader = req.get('X-Zaplie-Act-As-Tenant');
      const actAs = normalizeTid(actAsHeader);
      if (actAsHeader !== undefined && !actAs) {
        res.status(400).json({ error: 'invalid X-Zaplie-Act-As-Tenant' });
        return;
      }
      if (actAs && actAs !== req.zaplie.tid) {
        if (!isPlatformOperator(claims) || req.method !== 'GET' || !isAllowedTenant(actAs)) {
          res.status(403).json({ error: 'not allowed to act for another organisation' });
          return;
        }
        req.zaplie = { tid: actAs, actingAsPlatform: true };
      }
    } catch (error) {
      // One answer per request: a token that fails here is never given a
      // second chance by a route, which would then act as the home tenant.
      console.error('MSAL token validation failed:', error.message);
      res.status(401).json({ error: 'invalid token' });
      return;
    }
  } else if (isBotToken(req.headers.authorization)) {
    const named = req.get('X-Zaplie-Tenant');
    if (named !== undefined) {
      if (!isAllowedTenant(named)) {
        res.status(403).json({ error: 'unknown organisation' });
        return;
      }
      req.zaplie.tid = normalizeTid(named);
    }
  }
  runWithTenant(req.zaplie.tid, next);
};

module.exports = { createTenantMiddleware, requireHomeTenant, tenantMiddleware: createTenantMiddleware() };
