const assert = require('node:assert/strict');
const { after, test } = require('node:test');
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
