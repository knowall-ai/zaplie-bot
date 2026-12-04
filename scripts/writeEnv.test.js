// writeEnv.js copies the bot's settings into env/.env.<TEAMSFX_ENV>. The
// directory settings must be among them, or a local bot cannot reach the
// portal it pays through.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

test('the portal URL and the shared token reach the local bot environment', t => {
  const name = `writeenvtest${process.pid}`;
  const output = path.join(__dirname, '..', 'env', `.env.${name}`);
  t.after(() => fs.rmSync(output, { force: true }));
  const result = spawnSync(
    process.execPath,
    [path.join(__dirname, 'writeEnv.js')],
    {
      env: {
        PATH: process.env.PATH,
        TEAMSFX_ENV: name,
        TAB_BACKEND_TOKEN: 'test-token-for-writeenv',
        WEBSITE_API_URL: 'https://portal.example.test/api',
      },
      encoding: 'utf8',
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const written = fs.readFileSync(output, 'utf8');
  assert.match(written, /^TAB_BACKEND_TOKEN=test-token-for-writeenv$/m);
  assert.match(
    written,
    /^WEBSITE_API_URL=https:\/\/portal\.example\.test\/api$/m,
  );
});
