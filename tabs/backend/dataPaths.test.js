const assert = require('node:assert/strict');
const { after, afterEach, beforeEach, describe, mock, test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaplie-data-paths-'));
process.env.ZAPLIE_DATA_DIR = tempDir;

const { dataPath, getDataDir } = require('./dataPaths');
const { writeJsonSecure } = require('./secureJsonStore');
const { setInstallation, getInstallation } = require('./connectionsStore');

after(() => {
  delete process.env.ZAPLIE_DATA_DIR;
  const safePrefix = `${path.resolve(os.tmpdir())}${path.sep}`;
  assert.equal(path.resolve(tempDir).startsWith(safePrefix), true);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('mutable stores honor ZAPLIE_DATA_DIR and create it when needed', () => {
  assert.equal(getDataDir(), tempDir);
  assert.equal(dataPath('connections.json'), path.join(tempDir, 'connections.json'));

  setInstallation('aad-1', 'installation-1');

  assert.equal(getInstallation('aad-1'), 'installation-1');
  assert.equal(fs.existsSync(path.join(tempDir, 'connections.json')), true);
});

// Windows has no POSIX mode to assert on.
const posixOnly = { skip: process.platform === 'win32' };

test('a data directory that already exists is narrowed to owner-only', posixOnly, () => {
  const permissiveDir = path.join(tempDir, 'permissive');
  fs.mkdirSync(permissiveDir, { mode: 0o755 });
  fs.chmodSync(permissiveDir, 0o755);
  assert.equal(fs.statSync(permissiveDir).mode & 0o777, 0o755);

  writeJsonSecure(path.join(permissiveDir, 'store.json'), { ok: true });

  assert.equal(fs.statSync(permissiveDir).mode & 0o777, 0o700);
});

test('a named organisation is refused when the home tenant is not configured', () => {
  const { runWithTenant } = require('./tenantContext');
  const saved = process.env.AAD_TENANT_ID;
  delete process.env.AAD_TENANT_ID;
  try {
    assert.throws(
      () => runWithTenant('22222222-2222-4222-8222-222222222222', () => dataPath('people.json')),
      /AAD_TENANT_ID/,
    );
    // Outside any organisation (the timer, the CLI) the root is still used.
    assert.equal(dataPath('people.json'), path.join(tempDir, 'people.json'));
  } finally {
    if (saved === undefined) delete process.env.AAD_TENANT_ID;
    else process.env.AAD_TENANT_ID = saved;
  }
});

describe('the tenant marker', () => {
  const HOME = '11111111-1111-4111-8111-111111111111';
  const OTHER = '33333333-3333-4333-8333-333333333333';
  const { runWithTenant } = require('./tenantContext');
  const { resetTenantMarkerForTests } = require('./dataPaths');
  let root;
  let saved;

  beforeEach(() => {
    saved = { dir: process.env.ZAPLIE_DATA_DIR, tid: process.env.AAD_TENANT_ID };
    root = fs.mkdtempSync(path.join(tempDir, 'marker-'));
    process.env.ZAPLIE_DATA_DIR = root;
    process.env.AAD_TENANT_ID = HOME;
    resetTenantMarkerForTests();
  });

  afterEach(() => {
    mock.restoreAll();
    resetTenantMarkerForTests();
    process.env.ZAPLIE_DATA_DIR = saved.dir;
    if (saved.tid === undefined) delete process.env.AAD_TENANT_ID;
    else process.env.AAD_TENANT_ID = saved.tid;
  });

  const markerPath = () => path.join(root, 'tenant.json');
  const readMarker = () => JSON.parse(fs.readFileSync(markerPath(), 'utf8'));

  // Another instance writes the marker between our read and our write: our
  // first read of the marker sees nothing, every later read is real.
  const loseTheRace = () => {
    const realRead = fs.readFileSync;
    let first = true;
    mock.method(fs, 'readFileSync', (file, ...rest) => {
      if (first && path.resolve(String(file)) === path.resolve(markerPath())) {
        first = false;
        throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
      }
      return realRead.call(fs, file, ...rest);
    });
  };

  test('a marker another instance wrote first is never overwritten', () => {
    const theirs = { tid: OTHER, assignedAt: '2026-01-01T00:00:00.000Z' };
    fs.writeFileSync(markerPath(), JSON.stringify(theirs));
    loseTheRace();

    assert.throws(() => runWithTenant(HOME, () => dataPath('x.json')), /belongs to tenant/);
    assert.deepEqual(readMarker(), theirs);
    // Ownership was not cached: the next call is refused too.
    assert.throws(() => runWithTenant(HOME, () => dataPath('x.json')), /belongs to tenant/);
    assert.deepEqual(readMarker(), theirs);
  });

  test('losing the race to the same tenant is fine', () => {
    const theirs = { tid: HOME, assignedAt: '2026-01-01T00:00:00.000Z' };
    fs.writeFileSync(markerPath(), JSON.stringify(theirs));
    loseTheRace();

    assert.equal(
      runWithTenant(HOME, () => dataPath('x.json')),
      path.join(root, 'x.json'),
    );
    assert.deepEqual(readMarker(), theirs);
  });

  test('a marker without a tenant, found after losing the race, is refused', () => {
    fs.writeFileSync(markerPath(), JSON.stringify({ assignedAt: '2026-01-01T00:00:00.000Z' }));
    loseTheRace();

    assert.throws(() => runWithTenant(HOME, () => dataPath('x.json')), /tenant marker/);
  });

  test('a marker the winner has not finished writing is retried, then refused', () => {
    fs.writeFileSync(markerPath(), '{"tid": "3333');
    loseTheRace();

    assert.throws(
      () => runWithTenant(HOME, () => dataPath('x.json')),
      /the tenant marker in .* could not be read/,
    );
  });

  test('a first start writes the marker', () => {
    assert.equal(
      runWithTenant(HOME, () => dataPath('x.json')),
      path.join(root, 'x.json'),
    );
    assert.equal(readMarker().tid, HOME);
  });

  test('a first start writes the marker owner-only', posixOnly, () => {
    runWithTenant(HOME, () => dataPath('x.json'));
    assert.equal(fs.statSync(markerPath()).mode & 0o777, 0o600);
  });

  test('a marker naming another tenant is refused on the first read', () => {
    fs.writeFileSync(markerPath(), JSON.stringify({ tid: OTHER }));

    assert.throws(() => runWithTenant(HOME, () => dataPath('x.json')), /belongs to tenant/);
  });

  test('a marker without a tenant is refused on the first read', () => {
    fs.writeFileSync(markerPath(), JSON.stringify({}));

    assert.throws(() => runWithTenant(HOME, () => dataPath('x.json')), /the tenant marker in .* names no tenant/);
    // Nothing was cached and the marker was left alone: the next call is refused too.
    assert.throws(() => runWithTenant(HOME, () => dataPath('x.json')), /names no tenant/);
    assert.deepEqual(readMarker(), {});
  });

  // Another instance has created the marker but not finished writing it: the
  // first `count` reads see an empty file, later reads see the whole marker.
  const markerStillBeingWritten = (count) => {
    const realRead = fs.readFileSync;
    let partialReads = 0;
    mock.method(fs, 'readFileSync', (file, ...rest) => {
      if (partialReads < count && path.resolve(String(file)) === path.resolve(markerPath())) {
        partialReads += 1;
        return '';
      }
      return realRead.call(fs, file, ...rest);
    });
    return () => partialReads;
  };

  test('a marker still being written on the first read is retried', () => {
    fs.writeFileSync(markerPath(), JSON.stringify({ tid: HOME, assignedAt: '2026-01-01T00:00:00.000Z' }));
    const partialReads = markerStillBeingWritten(2);

    assert.equal(
      runWithTenant(HOME, () => dataPath('x.json')),
      path.join(root, 'x.json'),
    );
    assert.equal(partialReads(), 2);
  });

  test('a marker still unreadable on the first read after the retries is refused', () => {
    fs.writeFileSync(markerPath(), '{"tid": "1111');

    assert.throws(
      () => runWithTenant(HOME, () => dataPath('x.json')),
      /the tenant marker in .* could not be read/,
    );
    assert.equal(fs.readFileSync(markerPath(), 'utf8'), '{"tid": "1111');
  });

  // The allowance sync is home-only and keeps its state, audit trail and lock
  // in the root: a root another organisation owns is refused before any of
  // them is read, written or created.
  test('the allowance sync refuses a root whose marker names another tenant', () => {
    const { createAllowanceSyncStore } = require('./allowanceSyncStore');
    fs.writeFileSync(markerPath(), JSON.stringify({ tid: OTHER }));
    fs.writeFileSync(path.join(root, 'allowance-sync.json'), JSON.stringify({ byPerson: { theirs: {} } }));
    const store = createAllowanceSyncStore();

    assert.throws(() => store.acquireLock(), /belongs to tenant/);
    assert.throws(() => store.lockHolder(), /belongs to tenant/);
    assert.throws(() => store.read(), /belongs to tenant/);
    assert.throws(() => store.write({ runs: [], byPerson: {} }), /belongs to tenant/);
    assert.throws(() => store.appendAudit([{ change: 'x' }]), /belongs to tenant/);
    assert.equal(fs.existsSync(path.join(root, 'allowance-sync.lock')), false);
    assert.equal(fs.existsSync(path.join(root, 'allowance-audit.jsonl')), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'allowance-sync.json'), 'utf8')), {
      byPerson: { theirs: {} },
    });
  });

  test('the allowance sync refuses a root whose marker names no tenant', () => {
    const { createAllowanceSyncStore } = require('./allowanceSyncStore');
    fs.writeFileSync(markerPath(), JSON.stringify({}));

    assert.throws(() => createAllowanceSyncStore().acquireLock(), /names no tenant/);
    assert.equal(fs.existsSync(path.join(root, 'allowance-sync.lock')), false);
  });

  test('the allowance sync uses a root the home tenant owns, whatever tenant is being served', () => {
    const { createAllowanceSyncStore } = require('./allowanceSyncStore');
    fs.writeFileSync(markerPath(), JSON.stringify({ tid: HOME }));
    const store = runWithTenant(OTHER, () => createAllowanceSyncStore());

    assert.equal(store.statePath, path.join(root, 'allowance-sync.json'));
    const lock = runWithTenant(OTHER, () => store.acquireLock());
    assert.equal(lock.acquired, true);
    store.write({ runs: [], byPerson: { a: {} } });
    assert.deepEqual(store.read().byPerson, { a: {} });
    lock.release();
  });
});
