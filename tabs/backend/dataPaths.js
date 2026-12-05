const fs = require('fs');
const path = require('path');

const getDataDir = () => {
  const configured = process.env.ZAPLIE_DATA_DIR;
  return configured ? path.resolve(configured) : __dirname;
};

// Loaded lazily: tenantContext needs tenantConfig, which needs nothing here,
// but stores require this module very early.
const tenantNow = () => require('./tenantContext').currentTenant();
const homeNow = () => require('./tenantConfig').homeTenant();

// The data directory root has always held the home tenant's data (Zaplie was
// single-tenant). A marker records whose it is, so a deployment whose
// AAD_TENANT_ID changes cannot quietly serve one organisation another's.
const MARKER = 'tenant.json';
let markerChecked = null;

// The parsed marker, or null when there is none. Any other error throws.
const readMarker = (markerPath) => {
  try {
    return JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};

const MARKER_READ_ATTEMPTS = 5;
const MARKER_READ_DELAY_MS = 20;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// The marker, or null when there is none (only if `mayBeMissing`). Another
// instance may have created it and not finished writing it, so an empty or
// partial file is read again a few times. Fails closed.
const readSettledMarker = (markerPath, root, { mayBeMissing }) => {
  for (let attempt = 1; attempt <= MARKER_READ_ATTEMPTS; attempt += 1) {
    try {
      const marker = readMarker(markerPath);
      if (marker || mayBeMissing) return marker;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (attempt < MARKER_READ_ATTEMPTS) pause(MARKER_READ_DELAY_MS);
  }
  throw new Error(`the tenant marker in ${root} could not be read`);
};

const namesNoTenant = (root, home) =>
  new Error(
    `the tenant marker in ${root} names no tenant, so its data cannot be confirmed as the home tenant ${home}'s; record the owner's tid in it before starting`,
  );

const belongsElsewhere = (root, tid, home) =>
  new Error(
    `the data in ${root} belongs to tenant ${tid}, not the home tenant ${home}; move it under tenants/ before changing AAD_TENANT_ID`,
  );

const assertRootBelongsToHome = (root, home) => {
  if (markerChecked === `${root}|${home}`) return;
  const markerPath = path.join(root, MARKER);
  let marker = readSettledMarker(markerPath, root, { mayBeMissing: true });
  if (!marker) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    try {
      // Exclusive (O_EXCL): two instances starting on one unmarked root
      // cannot both claim it. No temp file and link: the data directory can
      // be an Azure Files share, which has no hard links.
      fs.writeFileSync(markerPath, JSON.stringify({ tid: home, assignedAt: new Date().toISOString() }, null, 2), {
        mode: 0o600,
        flag: 'wx',
      });
      markerChecked = `${root}|${home}`;
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    // Another instance won: its marker decides.
    marker = readSettledMarker(markerPath, root, { mayBeMissing: false });
  }
  // A marker must name its tenant: one that does not cannot prove the root
  // is the home tenant's, so it is refused like a marker naming another.
  if (!marker.tid) throw namesNoTenant(root, home);
  if (marker.tid !== home) throw belongsElsewhere(root, marker.tid, home);
  markerChecked = `${root}|${home}`;
};

/**
 * Where an organisation's file lives: the root for the home tenant (where
 * every existing file already is), `tenants/<tid>/` for any other tenant.
 */
const dataPath = (filename) => {
  const root = getDataDir();
  const tid = tenantNow();
  const home = homeNow();
  // Without a home tenant every organisation would share the root.
  if (tid && !home) throw new Error('AAD_TENANT_ID must be set to serve an organisation');
  if (!tid || tid === home) {
    if (home) assertRootBelongsToHome(root, home);
    return path.join(root, filename);
  }
  return path.join(root, 'tenants', tid, filename);
};

/**
 * Refuses a data root whose marker names another organisation (or none),
 * whatever tenant is being served: for home-only files kept in the root (the
 * allowance sync's state, audit trail and lock). Fails closed. Without a home
 * tenant there is nothing to check, as in dataPath.
 */
const assertHomeDataRoot = () => {
  const home = homeNow();
  if (home) assertRootBelongsToHome(getDataDir(), home);
};

/** A file the whole deployment shares (internal secrets, the GitHub App, ...). */
const globalDataPath = (filename) => path.join(getDataDir(), filename);

const resetTenantMarkerForTests = () => {
  markerChecked = null;
};

module.exports = { assertHomeDataRoot, dataPath, getDataDir, globalDataPath, resetTenantMarkerForTests };
