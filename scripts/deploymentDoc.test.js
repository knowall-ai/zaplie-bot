// docs/DEPLOYMENT.adoc describes the provisioned AAD app and the bot's commands.
// These checks keep that text in step with teamsapp.yml and manifest.template.json
// (https://github.com/knowall-ai/zaplie-bot/issues/662).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const words = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
];

const readFile = (...parts) =>
  fs.readFileSync(path.join(root, ...parts), 'utf8');

function checkAppName(read = readFile) {
  // \r?\n: a Windows checkout may have CRLF line endings.
  const created = read('teamsapp.yml').match(
    /uses: aadApp\/create[^\n]*\n\s+with:\r?\n\s+name: ([^#\r\n]+?)\s*(#|\r?\n)/,
  );
  assert.ok(created, 'aadApp/create name not found in teamsapp.yml');
  const named = read('docs', 'DEPLOYMENT.adoc').match(
    /`aadApp\/create` — AAD app registration \("([^"]+)"/,
  );
  assert.ok(named, 'aadApp/create line not found in DEPLOYMENT.adoc');
  assert.strictEqual(named[1], created[1]);
}

function checkCommandCount(read = readFile) {
  const manifest = JSON.parse(read('manifest.template.json'));
  const commands = manifest.bots.flatMap(b =>
    b.commandLists.flatMap(l => l.commands),
  );
  const said = read('docs', 'DEPLOYMENT.adoc').match(
    /scopes with the (\w+) commands\)/,
  );
  assert.ok(said, 'command count not found in DEPLOYMENT.adoc');
  assert.strictEqual(said[1], words[commands.length]);
}

test('DEPLOYMENT.adoc names the AAD app that teamsapp.yml creates', () => {
  checkAppName();
});

test('DEPLOYMENT.adoc counts the commands the manifest declares', () => {
  checkCommandCount();
});

// The same checks on made-up files, so a mismatch is known to be caught.
const fixture =
  ({ name = 'Zaplie', documented = 'Zaplie', commands = 2, said = 'two' }) =>
  (...parts) =>
    ({
      'teamsapp.yml': `  - uses: aadApp/create # app\n    with:\n      name: ${name} # note\n`,
      'manifest.template.json': JSON.stringify({
        bots: [{ commandLists: [{ commands: Array(commands).fill({}) }] }],
      }),
      'DEPLOYMENT.adoc':
        `. \`aadApp/create\` — AAD app registration ("${documented}")\n` +
        `. scopes with the ${said} commands)\n`,
    })[parts.at(-1)];

test('the app name check accepts a match, LF or CRLF, and refuses a mismatch', () => {
  const read = fixture({});
  checkAppName(read);
  checkAppName((...parts) => read(...parts).replace(/\n/g, '\r\n'));
  assert.throws(() => checkAppName(fixture({ documented: 'zaplie-bot-aad' })), {
    code: 'ERR_ASSERTION',
    actual: 'zaplie-bot-aad',
    expected: 'Zaplie',
  });
});

test('the command count check accepts a match and refuses a mismatch', () => {
  checkCommandCount(fixture({}));
  assert.throws(() => checkCommandCount(fixture({ commands: 3 })), {
    code: 'ERR_ASSERTION',
    actual: 'two',
    expected: 'three',
  });
});
