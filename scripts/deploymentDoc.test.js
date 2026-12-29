// docs/DEPLOYMENT.adoc describes the provisioned AAD app and the bot's commands.
// These checks keep that text in step with teamsapp.yml and manifest.template.json
// (https://github.com/knowall-ai/zaplie-bot/issues/434).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const doc = fs.readFileSync(path.join(root, 'docs', 'DEPLOYMENT.adoc'), 'utf8');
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

test('DEPLOYMENT.adoc names the AAD app that teamsapp.yml creates', () => {
  const yml = fs.readFileSync(path.join(root, 'teamsapp.yml'), 'utf8');
  const created = yml.match(
    /uses: aadApp\/create[^\n]*\n\s+with:\n\s+name: ([^#\n]+?)\s*(#|\n)/,
  );
  assert.ok(created, 'aadApp/create name not found in teamsapp.yml');
  const named = doc.match(
    /`aadApp\/create` — AAD app registration \("([^"]+)"/,
  );
  assert.ok(named, 'aadApp/create line not found in DEPLOYMENT.adoc');
  assert.strictEqual(named[1], created[1]);
});

test('DEPLOYMENT.adoc counts the commands the manifest declares', () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(root, 'manifest.template.json'), 'utf8'),
  );
  const commands = manifest.bots.flatMap(b =>
    b.commandLists.flatMap(l => l.commands),
  );
  const said = doc.match(/scopes with the (\w+) commands\)/);
  assert.ok(said, 'command count not found in DEPLOYMENT.adoc');
  assert.strictEqual(said[1], words[commands.length]);
});
