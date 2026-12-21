// `teamsapp provision` replaces the bot's whole app settings collection with
// what infra/azure.bicep declares, so a setting the bot cannot run without has
// to be declared there and filled from the environment file.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const bicep = fs.readFileSync(path.join(root, 'infra/azure.bicep'), 'utf8');
const { parameters } = JSON.parse(
  fs.readFileSync(path.join(root, 'infra/azure.parameters.json'), 'utf8'),
);

for (const [setting, parameter] of [
  ['WEBSITE_API_URL', 'websiteApiUrl'],
  ['TAB_BACKEND_TOKEN', 'tabBackendToken'],
  ['ZAP_MAX_RECIPIENTS', 'zapMaxRecipients'],
]) {
  test(`a provision keeps ${setting} on the bot`, () => {
    assert.match(bicep, new RegExp(`^\\s+${setting}: ${parameter}$`, 'm'));
    assert.equal(parameters[parameter]?.value, `\${{${setting}}}`);
  });
}

test('the shared token is a secure parameter with no default', () => {
  const declaration = bicep.match(
    /((?:^@.*\n)+)param tabBackendToken string(.*)$/m,
  );
  assert.ok(declaration, 'tabBackendToken is not declared');
  assert.match(declaration[1], /^@secure\(\)$/m);
  assert.equal(declaration[2], '');
});
