process.env.TAB_BACKEND_TOKEN = 'test-internal-token';
process.env.AAD_TENANT_ID = '11111111-1111-4111-8111-111111111111';
process.env.AAD_CLIENT_ID = 'test-client';

const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');
const express = require('express');
const app = require('./server');
const { clientErrorRoute, createErrorHandler, scrub } = require('./httpErrors');

let server;
let base;
before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});
after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
});

test('an unknown /api or /internal path is a JSON 404, not the app with a 200', async () => {
  for (const [method, path] of [['GET', '/api/nope'], ['POST', '/api/does/not/exist'], ['GET', '/internal/anything'], ['GET', '/api/pending-rewards']]) {
    const response = await fetch(`${base}${path}`, { method, headers: { accept: 'text/html' } });
    assert.equal(response.status, 404, `${method} ${path}`);
    assert.deepEqual(await response.json(), { error: 'not_found' });
  }
});

test('the shared token still guards the bot\'s pending-rewards route', async () => {
  const response = await fetch(`${base}/api/pending-rewards`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(response.status, 401);
});

test('a non-page request for an unknown path is a JSON 404', async () => {
  const response = await fetch(`${base}/missing.js`, { headers: { accept: 'application/javascript' } });
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: 'not_found' });
});

test('malformed JSON is a JSON 400 with a correlation id and no detail', async () => {
  const response = await fetch(`${base}/api/client-errors`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{ not json',
  });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error, 'bad_request');
  assert.match(body.correlationId, /^[0-9A-F]{8}$/);
  assert.equal(JSON.stringify(body).includes('Unexpected'), false);
});

test('a thrown error becomes JSON 500 with a correlation id; the stack stays in the log', async () => {
  const logged = [];
  const probe = express();
  probe.get('/boom', () => {
    throw new Error('database password is hunter2 at /srv/app.js:42');
  });
  probe.get('/boom-json', () => {
    throw new Error('upstream said {"password": "hunter2"}');
  });
  probe.use(createErrorHandler({ log: (...args) => logged.push(args.join(' ')) }));
  const probeServer = await new Promise((resolve) => {
    const s = probe.listen(0, () => resolve(s));
  });
  try {
    const response = await fetch(`http://127.0.0.1:${probeServer.address().port}/boom`);
    assert.equal(response.status, 500);
    const text = await response.text();
    const body = JSON.parse(text);
    assert.equal(body.error, 'internal_error');
    assert.equal(response.headers.get('x-correlation-id'), body.correlationId);
    assert.equal(text.includes('hunter2'), false);
    assert.equal(text.includes('app.js'), false);
    assert.equal(logged.length, 1);
    assert.ok(logged[0].includes(body.correlationId));
    // The message reaches the log scrubbed: the password value never does.
    assert.equal(logged[0].includes('hunter2'), false);
    // Nor when the message quotes it as JSON.
    const quoted = await fetch(`http://127.0.0.1:${probeServer.address().port}/boom-json`);
    assert.equal(quoted.status, 500);
    assert.equal(logged.length, 2);
    assert.equal(logged[1].includes('hunter2'), false, logged[1]);
  } finally {
    probeServer.closeAllConnections?.();
    await new Promise((resolve) => probeServer.close(resolve));
  }
});

test('a long error message keeps its scrubbed stack frames in the log', () => {
  const logged = [];
  const handler = createErrorHandler({ log: (...args) => logged.push(args.join(' ')) });
  const failInNamedFrame = () => {
    throw new Error(`${'upstream answered '.repeat(25)}with token=hunter2`);
  };
  let failure;
  try {
    failInNamedFrame();
  } catch (error) {
    failure = error;
  }
  const res = { headersSent: false, set() {}, status() { return this; }, json() {} };
  handler(failure, { method: 'GET', url: '/boom' }, res, () => {});

  assert.equal(logged.length, 1);
  // The message is longer than a client report field, yet the frames survive.
  assert.ok(failure.message.length > 300);
  assert.match(logged[0], /at failInNamedFrame /);
  assert.match(logged[0], /httpErrors\.test\.js:\d+/);
  // Still scrubbed, and still one line.
  assert.equal(logged[0].includes('hunter2'), false);
  assert.equal(/[\r\n]/.test(logged[0]), false);
  // A client report field keeps its own, shorter limit.
  assert.equal(scrub('x'.repeat(1000)).length, 300);
});

test('client error reports are logged by reference, with keys scrubbed', async () => {
  const ok = await fetch(`${base}/api/client-errors`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ referenceId: 'AB12CD34', kind: 'render', route: '/wallet', message: 'boom' }),
  });
  assert.equal(ok.status, 204);
  const bad = await fetch(`${base}/api/client-errors`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ referenceId: '<script>' }),
  });
  assert.equal(bad.status, 400);
  assert.equal(scrub(`key ${'a'.repeat(32)} nostr+walletconnect://x?secret=y`), 'key [redacted] [redacted]');
  // A credential quoted as JSON in the message is not logged either.
  const logged = [];
  const probe = express();
  probe.use(express.json());
  probe.post('/api/client-errors', clientErrorRoute({ log: (...args) => logged.push(args) }));
  const probeServer = await new Promise((resolve) => {
    const s = probe.listen(0, () => resolve(s));
  });
  try {
    const quoted = await fetch(`http://127.0.0.1:${probeServer.address().port}/api/client-errors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ referenceId: 'AB12CD34', kind: 'render', route: '/wallet', message: '{"password": "hunter2"}' }),
    });
    assert.equal(quoted.status, 204);
    assert.equal(logged.length, 1);
    assert.equal(logged[0].some((arg) => String(arg).includes('hunter2')), false, JSON.stringify(logged[0]));
  } finally {
    probeServer.closeAllConnections?.();
    await new Promise((resolve) => probeServer.close(resolve));
  }
  // Only the four fields the portal sends, each a string of at most 2000
  // characters: anything else is refused before it is logged.
  for (const body of [
    { referenceId: 'AB12CD34', unexpected: true },
    { referenceId: 'AB12CD34', message: { value: 'boom' } },
  ]) {
    const refused = await fetch(`${base}/api/client-errors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(refused.status, 400, JSON.stringify(body));
  }
});

test('the scrubber removes tokens and credential values', () => {
  const scrubbed = scrub('Authorization: Bearer abc.def token=xyz eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.sig');
  for (const secret of ['abc.def', 'xyz', 'eyJhbGci']) {
    assert.equal(scrubbed.includes(secret), false, `${secret} in ${scrubbed}`);
  }
  // Quoted values (JSON or not) and compound names: the value never stays.
  for (const [input, secrets] of [
    ['{"password": "hunter2"}', ['hunter2']],
    ['{"password":"hunter2"}', ['hunter2']],
    ['{"token" : "abc def"}', ['abc', 'def']],
    ['password="my secret words"', ['secret words', 'words']],
    ['{"Authorization":"Bearer abc.def"}', ['abc.def']],
    ["password: 'hunter2'", ['hunter2']],
    ['client_secret=hunter2', ['hunter2']],
    ['{"access_token":"hunter2"}', ['hunter2']],
  ]) {
    const output = scrub(input);
    for (const secret of secrets) {
      assert.equal(output.includes(secret), false, `${secret} in ${output} (from ${input})`);
    }
  }
  // Only the credential goes: the next field stays.
  assert.ok(scrub('{"token" : "x", "kind":"render"}').includes('"kind":"render"'));
});

test('a missing file is a JSON 404 even when the client accepts anything', async () => {
  for (const accept of ['text/*, application/json', '*/*']) {
    const response = await fetch(`${base}/missing.js`, { headers: { accept } });
    assert.equal(response.status, 404, accept);
    assert.deepEqual(await response.json(), { error: 'not_found' });
  }
});

test('an error after the headers were sent goes on to Express, which closes the connection', async () => {
  const http = require('node:http');
  const logged = [];
  const handler = createErrorHandler({ log: (...args) => logged.push(args.join(' ')) });

  // Called directly: the error is passed on, not swallowed by res.end().
  const failure = new Error('stream broke');
  const passed = [];
  let ended = false;
  handler(failure, { method: 'GET', url: '/file' }, { headersSent: true, end: () => { ended = true; } }, (error) => passed.push(error));
  assert.deepEqual(passed, [failure]);
  assert.equal(ended, false);
  assert.equal(logged.length, 1);

  // Over HTTP: part of a declared body is written, then the stream fails.
  const probe = express();
  probe.get('/partial', (_req, res, next) => {
    res.set('Content-Length', '100');
    res.write('0123456789');
    setImmediate(() => next(new Error('read failed mid-stream')));
  });
  probe.use(handler);
  const probeServer = await new Promise((resolve) => {
    const s = probe.listen(0, () => resolve(s));
  });
  const agent = new http.Agent({ keepAlive: true });
  try {
    const outcome = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve('still open'), 1000);
      const request = http.get({ host: '127.0.0.1', port: probeServer.address().port, path: '/partial', agent }, (response) => {
        response.on('data', () => {});
        response.on('aborted', () => { clearTimeout(timer); resolve('aborted'); });
        response.on('error', () => { clearTimeout(timer); resolve('aborted'); });
        response.on('end', () => { clearTimeout(timer); resolve('ended short'); });
      });
      request.on('error', () => { clearTimeout(timer); resolve('aborted'); });
    });
    assert.equal(outcome, 'aborted');
    assert.equal(logged.length, 2);
  } finally {
    agent.destroy();
    probeServer.closeAllConnections?.();
    await new Promise((resolve) => probeServer.close(resolve));
  }
});
