// filepath: tabs/backend/tenantConfig.js
// Which Entra tenants (organisations) Zaplie serves, from the environment.
//
// Sign-in stays single-tenant until a customer organisation is admitted
// (docs/MULTI_TENANT.adoc): the app registration is AzureADMyOrg, and
// ZAPLIE_ALLOWED_TENANTS is unset, so only the home tenant (AAD_TENANT_ID,
// always accepted) is served. A token from any tenant not listed is refused
// even when its signature is valid (msalValidator.js). Adding a tenant id
// here, after the registration becomes multi-tenant, is the one switch that
// admits an organisation.
const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const normalizeTid = (value) => {
  const tid = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return TENANT_ID.test(tid) ? tid : null;
};

/** The tenant this deployment belongs to (KnowAll's), or null when unset. */
const homeTenant = (env = process.env) => normalizeTid(env.AAD_TENANT_ID);

/** Tenants whose tokens are accepted: the home tenant, plus ZAPLIE_ALLOWED_TENANTS. */
const allowedTenants = (env = process.env) => {
  const listed = String(env.ZAPLIE_ALLOWED_TENANTS || '')
    .split(',')
    .map(normalizeTid)
    .filter(Boolean);
  const home = homeTenant(env);
  return new Set([...listed, ...(home ? [home] : [])]);
};

const isAllowedTenant = (tid, env = process.env) => {
  const normalized = normalizeTid(tid);
  return Boolean(normalized && allowedTenants(env).has(normalized));
};

/**
 * The only tenant whose Zaplie.PlatformOperator role is honoured:
 * ZAPLIE_PLATFORM_TENANT_ID, or the home tenant when it is unset or blank.
 * A set value that is not a tenant id fails closed: null, so the role
 * counts from no tenant (never silently the home tenant). A customer tenant
 * can assign itself that role name; it never counts there.
 */
const platformTenant = (env = process.env) => {
  const raw = env.ZAPLIE_PLATFORM_TENANT_ID;
  if (raw === undefined || raw === null || String(raw).trim() === '') return homeTenant(env);
  return normalizeTid(raw);
};

module.exports = { allowedTenants, homeTenant, isAllowedTenant, normalizeTid, platformTenant };
