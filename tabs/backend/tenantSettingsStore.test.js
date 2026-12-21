// The organisation settings store: what "Set up your organisation" may save.
const fs = require('fs');
const os = require('os');
const path = require('path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaplie-tenant-settings-'));
process.env.ZAPLIE_DATA_DIR = dataDir;

const assert = require('node:assert/strict');
const { after, test } = require('node:test');
const { TenantSettingsError, readTenantSettings, updateTenantSettings } = require('./tenantSettingsStore');

after(() => {
  delete process.env.ZAPLIE_DATA_DIR;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('provisioner defaults refuse an unknown key and a budget over the cap', () => {
  assert.throws(
    () => updateTenantSettings({ provisioner: { defaultBudgetSats: 1000, defaultPeriod: 'weekly', extra: 1 } }),
    TenantSettingsError,
  );
  assert.throws(
    () => updateTenantSettings({ provisioner: { defaultBudgetSats: 10_000_001, defaultPeriod: 'weekly' } }),
    TenantSettingsError,
  );
  // Neither refused patch was written.
  assert.deepEqual(readTenantSettings().provisioner, { defaultBudgetSats: 25000, defaultPeriod: 'weekly' });

  const saved = updateTenantSettings({ provisioner: { defaultBudgetSats: 10_000_000, defaultPeriod: 'monthly' } });
  assert.deepEqual(saved.provisioner, { defaultBudgetSats: 10_000_000, defaultPeriod: 'monthly' });
  assert.deepEqual(readTenantSettings().provisioner, { defaultBudgetSats: 10_000_000, defaultPeriod: 'monthly' });
});
