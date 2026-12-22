// The wildcard (pinned) request path of lnurlPay.js against a real local HTTP
// server: the real request code runs, only TLS and the last hop differ. The
// pinned lookup still decides the address; the test records what it handed out
// and then connects to 127.0.0.1, so nothing ever leaves this machine.
const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const { requestInvoice } = require('./lnurlPay');

const ENV = { ZAPLIE_LIGHTNING_ADDRESS_DOMAINS: '*' };
const PUBLIC_V4 = '93.184.216.34';
const PUBLIC_V6 = '2606:2800:220:1:248:1893:25c8:1946';
const publicOnly = async () => [{ address: PUBLIC_V4, family: 4 }];

const STARTUP_TIMEOUT_MS = 5000;

// Runs `fn` with a local server that answers with `handler`. The server is
// started inside the try, so it is closed in the finally whatever happens:
// a listen error or a startup that hangs rejects instead of waiting forever.
const withServer = async (handler, fn) => {
  const sockets = new Set();
  let connections = 0;
  const server = http.createServer(handler);
  server.on('connection', socket => {
    connections += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  let timer;
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error('the test server did not start in time')),
        STARTUP_TIMEOUT_MS,
      );
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    return await fn({
      port: server.address().port,
      sockets,
      connections: () => connections,
    });
  } finally {
    clearTimeout(timer);
    for (const socket of sockets) socket.destroy();
    // Closing a server that never started reports an error: nothing to close.
    await new Promise(done => server.close(() => done()));
  }
};

// Wraps http.request as the requestImpl: same URL path and options as the code
// passes to https.request, with the pinned lookup's answer recorded and then
// mapped to the local server.
const localRequest = (port, seen) => (url, options, callback) => {
  seen.push({ url, agent: options.agent });
  const pinned = options.lookup;
  const lookup = (host, settings, done) =>
    pinned(host, settings, (error, address, family) => {
      seen.push({ host, handed: error ? error.code : address });
      if (error) return done(error);
      if (Array.isArray(address))
        return done(
          null,
          address.map(() => ({ address: '127.0.0.1', family: 4 })),
        );
      return done(null, '127.0.0.1', 4);
    });
  const target = new URL(url);
  target.protocol = 'http:';
  target.port = String(port);
  return http.request(target, { ...options, lookup }, callback);
};

const goodPayRequest = (req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url.startsWith('/.well-known/')) {
    res.end(
      JSON.stringify({
        tag: 'payRequest',
        callback: 'https://pay.example/cb/abc',
        minSendable: 1000,
        maxSendable: 100_000_000,
        commentAllowed: 20,
      }),
    );
  } else {
    res.end(JSON.stringify({ pr: 'lnbc200n1pdeadbeef', routes: [] }));
  }
};

test('each request gets its own socket (agent: false) and only the checked address', async () => {
  const seen = [];
  await withServer(goodPayRequest, async server => {
    const invoice = await requestInvoice('ada@pay.example', 20, 'hi', {
      env: ENV,
      lookupImpl: publicOnly,
      requestImpl: localRequest(server.port, seen),
    });
    assert.equal(invoice, 'lnbc200n1pdeadbeef');
    const requests = seen.filter(entry => 'agent' in entry);
    assert.equal(requests.length, 2);
    assert.ok(
      requests.every(entry => entry.agent === false),
      'agent: false on both requests',
    );
    assert.equal(server.connections(), 2, 'no pooled socket was reused');
    const handed = seen
      .filter(entry => 'handed' in entry)
      .flatMap(entry => [entry.handed].flat());
    assert.ok(handed.length >= 2);
    for (const address of handed) {
      assert.equal(
        typeof address === 'string' ? address : address.address,
        PUBLIC_V4,
      );
    }
  });
});

test('one private address among several public ones refuses the host before any request', async () => {
  const seen = [];
  const lookupImpl = async () => [
    { address: PUBLIC_V4, family: 4 },
    { address: '10.0.0.7', family: 4 },
    { address: PUBLIC_V6, family: 6 },
  ];
  await assert.rejects(
    requestInvoice('ada@pay.example', 20, '', {
      env: ENV,
      lookupImpl,
      requestImpl: localRequest(1, seen),
    }),
    error => error.status >= 400,
  );
  assert.equal(seen.length, 0, 'nothing was sent');
});

test('a redirect on the real path is refused and its target never reached', async () => {
  let redirected = 0;
  await withServer(
    (req, res) => {
      if (req.url.startsWith('/internal')) {
        redirected += 1;
        res.end('{}');
        return;
      }
      res.writeHead(302, { location: 'https://pay.example/internal' });
      res.end();
    },
    async server => {
      await assert.rejects(
        requestInvoice('ada@pay.example', 20, '', {
          env: ENV,
          lookupImpl: publicOnly,
          requestImpl: localRequest(server.port, []),
        }),
        error => error.status === 502 && /status 302/.test(error.message),
      );
      assert.equal(redirected, 0);
    },
  );
});

// Both refusals below must release the socket at once, not at the 10 s request
// timeout: the body is never going to be read.
const socketClosedWithin = async (server, ms) => {
  const started = Date.now();
  while (server.sockets.size > 0 && Date.now() - started < ms) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return server.sockets.size === 0;
};

test('a refused (500) answer with an endless body releases the socket at once', async () => {
  await withServer(
    (req, res) => {
      res.writeHead(500, { 'content-type': 'text/plain' });
      const timer = setInterval(() => res.write('x'.repeat(1024)), 5);
      res.on('close', () => clearInterval(timer));
    },
    async server => {
      await assert.rejects(
        requestInvoice('ada@pay.example', 20, '', {
          env: ENV,
          lookupImpl: publicOnly,
          requestImpl: localRequest(server.port, []),
        }),
        error => error.status === 502 && /status 500/.test(error.message),
      );
      assert.equal(
        await socketClosedWithin(server, 2000),
        true,
        'socket released',
      );
    },
  );
});

test('a declared oversized length releases the socket at once', async () => {
  await withServer(
    (req, res) => {
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': String(10 * 1024 * 1024),
      });
      res.write('x'.repeat(1024));
    },
    async server => {
      const started = Date.now();
      await assert.rejects(
        requestInvoice('ada@pay.example', 20, '', {
          env: ENV,
          lookupImpl: publicOnly,
          requestImpl: localRequest(server.port, []),
        }),
        error => error.status === 502 && /oversized/.test(error.message),
      );
      assert.ok(
        Date.now() - started < 2000,
        'refused before the request timeout',
      );
      assert.equal(
        await socketClosedWithin(server, 2000),
        true,
        'socket released',
      );
    },
  );
});

test('the pinned lookup answers only with checked addresses of the family asked for', async () => {
  const answers = {};
  const probe = (url, options) => {
    // Ask the pinned lookup the way a socket would, for each family, then fail
    // the request so nothing is sent.
    for (const family of [0, 4, 6]) {
      options.lookup(
        'pay.example',
        { family, all: true },
        (error, addresses) => {
          answers[family] = error
            ? error.code || 'error'
            : addresses.map(entry => entry.address);
        },
      );
    }
    options.lookup('pay.example', { family: 6 }, (error, address) => {
      answers.single6 = error ? error.code || 'error' : address;
    });
    const request = new (require('node:events'))();
    request.end = () => request.emit('error', new Error('probe only'));
    return request;
  };
  const mixed = async () => [
    { address: PUBLIC_V4, family: 4 },
    { address: PUBLIC_V6, family: 6 },
  ];
  await assert.rejects(
    requestInvoice('ada@pay.example', 20, '', {
      env: ENV,
      lookupImpl: mixed,
      requestImpl: probe,
    }),
  );
  assert.deepEqual(answers[0], [PUBLIC_V4, PUBLIC_V6]);
  assert.deepEqual(answers[4], [PUBLIC_V4]);
  assert.deepEqual(answers[6], [PUBLIC_V6]);
  assert.equal(answers.single6, PUBLIC_V6);

  // Asked for a family the checked addresses do not have: an error, never DNS.
  const v4only = {};
  const probeV6 = (url, options) => {
    options.lookup('pay.example', { family: 6 }, error => {
      v4only.error = error;
    });
    const request = new (require('node:events'))();
    request.end = () => request.emit('error', new Error('probe only'));
    return request;
  };
  await assert.rejects(
    requestInvoice('ada@pay.example', 20, '', {
      env: ENV,
      lookupImpl: publicOnly,
      requestImpl: probeV6,
    }),
  );
  assert.ok(v4only.error instanceof Error, 'no IPv6 address to hand out');
});
