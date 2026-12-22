const assert = require('node:assert/strict');
const test = require('node:test');
const {
  allowedAddressDomains,
  bolt11AmountMsat,
  parseLightningAddress,
  requestInvoice,
} = require('./lnurlPay');

const ENV = { LNBITS_URL: 'https://bank.example' };

const json = (body, status = 200) => ({
  ok: status < 400,
  status,
  text: async () => JSON.stringify(body),
});

const payRequest = (overrides = {}) => ({
  tag: 'payRequest',
  callback: 'https://bank.example/lnurlp/api/v1/lnurl/cb/abc',
  minSendable: 1000,
  maxSendable: 100_000_000,
  commentAllowed: 50,
  ...overrides,
});

test('BOLT 11 amounts are read from the human-readable part', () => {
  assert.equal(bolt11AmountMsat('lnbc200n1pdeadbeef'), 20_000);
  assert.equal(bolt11AmountMsat('lnbc20u1pdeadbeef'), 2_000_000);
  assert.equal(bolt11AmountMsat('lnbc2500u1pdeadbeef'), 250_000_000);
  assert.equal(bolt11AmountMsat('lnbc1m1pdeadbeef'), 100_000_000);
  assert.equal(bolt11AmountMsat('lnbc10p1pdeadbeef'), 1);
  assert.equal(bolt11AmountMsat('lnbcrt100n1pdeadbeef'), 10_000);
  assert.equal(bolt11AmountMsat('lntb5u1pdeadbeef'), 500_000);
  assert.equal(bolt11AmountMsat('lnbc1pdeadbeef'), null);
  assert.throws(() => bolt11AmountMsat('lnbc15p1pdeadbeef'), /sub-millisatoshi/);
  assert.throws(() => bolt11AmountMsat('not-an-invoice'), /unreadable/);
});

test('only the public LNbits host is accepted by default', () => {
  assert.deepEqual([...allowedAddressDomains(ENV)], ['bank.example']);
  assert.equal(parseLightningAddress(' Ada@Bank.Example ', ENV).address, 'ada@bank.example');
  assert.throws(() => parseLightningAddress('ada@wallet.other', ENV), (error) => error.status === 400);
  assert.throws(() => parseLightningAddress('ada@10.0.0.1', { ZAPLIE_LIGHTNING_ADDRESS_DOMAINS: '*' }), /domain name/);
  assert.throws(() => parseLightningAddress('not an address', ENV), (error) => error.status === 400);
  assert.equal(
    parseLightningAddress('ada@wallet.other', { ZAPLIE_LIGHTNING_ADDRESS_DOMAINS: 'bank.example, wallet.other' }).domain,
    'wallet.other',
  );
});

test('a domain the URL parser reads as an IP address is refused in any spelling', () => {
  const wildcard = { ZAPLIE_LIGHTNING_ADDRESS_DOMAINS: '*' };
  for (const address of ['ada@0x8.8.8.8', 'ada@127.1', 'ada@0x7f.0.0.1']) {
    assert.throws(
      () => parseLightningAddress(address, wildcard),
      (error) => error.status === 400 && /domain name/.test(error.message),
      address,
    );
  }
  assert.equal(parseLightningAddress('ada@bank.knowall.ai', wildcard).address, 'ada@bank.knowall.ai');
});

test('an invoice is requested for the exact amount and checked before it is returned', async () => {
  const urls = [];
  const fetchImpl = async (url, init) => {
    urls.push(url);
    assert.equal(init.redirect, 'error');
    if (url.includes('/.well-known/lnurlp/ada')) return json(payRequest());
    return json({ pr: 'lnbc200n1pdeadbeef', routes: [] });
  };
  const pr = await requestInvoice('ada@bank.example', 20, 'thanks for the review', { env: ENV, fetchImpl });
  assert.equal(pr, 'lnbc200n1pdeadbeef');
  const callback = new URL(urls[1]);
  assert.equal(callback.searchParams.get('amount'), '20000');
  assert.equal(callback.searchParams.get('comment'), 'thanks for the review');
});

test('an invoice for a different amount is refused', async () => {
  const fetchImpl = async (url) =>
    url.includes('/.well-known/') ? json(payRequest()) : json({ pr: 'lnbc2500u1pdeadbeef' });
  await assert.rejects(
    requestInvoice('ada@bank.example', 20, '', { env: ENV, fetchImpl }),
    /wrong amount/,
  );
});

test('a callback on another host is refused before it is called', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return json(payRequest({ callback: 'https://evil.example/cb' }));
  };
  await assert.rejects(
    requestInvoice('ada@bank.example', 20, '', { env: ENV, fetchImpl }),
    /another host/,
  );
  assert.equal(calls, 1);
});

test('amounts outside the address limits are a 409 with the limits named', async () => {
  const fetchImpl = async () => json(payRequest({ minSendable: 50_000 }));
  await assert.rejects(
    requestInvoice('ada@bank.example', 20, '', { env: ENV, fetchImpl }),
    (error) => error.status === 409 && /50 to/.test(error.message),
  );
});

test('an address that is not a pay request is refused', async () => {
  const fetchImpl = async () => json({ tag: 'withdrawRequest' });
  await assert.rejects(
    requestInvoice('ada@bank.example', 20, '', { env: ENV, fetchImpl }),
    (error) => error.status === 400,
  );
});

test('the wildcard domain setting refuses hosts that resolve to private addresses', async () => {
  const wildcard = { ZAPLIE_LIGHTNING_ADDRESS_DOMAINS: '*' };
  let fetched = false;
  const fetchImpl = async () => {
    fetched = true;
    return json(payRequest());
  };
  for (const address of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '192.168.0.9', '::1', 'fd00::1', '::ffff:10.0.0.1']) {
    await assert.rejects(
      requestInvoice('ada@internal.example', 20, '', {
        env: wildcard,
        fetchImpl,
        lookupImpl: async () => [{ address }],
      }),
      /public host/,
    );
  }
  assert.equal(fetched, false);
});

test('a body that fails while being read is a 502, never an escaped error', async () => {
  const { LnurlPayError } = require('./lnurlPay');
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => {
      throw new Error('socket hang up');
    },
  });
  await assert.rejects(
    requestInvoice('ada@bank.example', 20, '', { env: ENV, fetchImpl }),
    (error) => error instanceof LnurlPayError && error.status === 502,
  );
});

test('an oversized body is refused, by content-length first and by bytes', async () => {
  const big = JSON.stringify({ ...payRequest(), pad: 'x'.repeat(70 * 1024) });
  let textRead = false;
  const declared = async () => ({
    ok: true,
    status: 200,
    headers: { get: (name) => (name.toLowerCase() === 'content-length' ? String(Buffer.byteLength(big)) : null) },
    text: async () => {
      textRead = true;
      return big;
    },
  });
  await assert.rejects(requestInvoice('ada@bank.example', 20, '', { env: ENV, fetchImpl: declared }), /oversized/);
  assert.equal(textRead, false);

  // Undeclared, and under the cap in characters but over it in bytes.
  const multibyte = JSON.stringify({ ...payRequest(), pad: '€'.repeat(30 * 1024) });
  assert.ok(multibyte.length < 64 * 1024 && Buffer.byteLength(multibyte) > 64 * 1024);
  const undeclared = async () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => multibyte });
  await assert.rejects(requestInvoice('ada@bank.example', 20, '', { env: ENV, fetchImpl: undeclared }), /oversized/);
});

test('a body refused by its declared length is cancelled unread', async () => {
  let cancelled = false;
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    headers: { get: (name) => (name.toLowerCase() === 'content-length' ? String(1024 * 1024) : null) },
    body: { cancel: async () => { cancelled = true; } },
    text: async () => '{}',
  });
  await assert.rejects(requestInvoice('ada@bank.example', 20, '', { env: ENV, fetchImpl }), /oversized/);
  assert.equal(cancelled, true);
});

test('an undeclared oversized body is abandoned once it passes the cap', async () => {
  let pulls = 0;
  let cancelled = false;
  const fetchImpl = async () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          pulls += 1;
          controller.enqueue(new Uint8Array(16 * 1024));
          if (pulls === 64) controller.close();
        },
        cancel() {
          cancelled = true;
        },
      }),
    );
  await assert.rejects(requestInvoice('ada@bank.example', 20, '', { env: ENV, fetchImpl }), /oversized/);
  assert.equal(cancelled, true);
  assert.ok(pulls < 10, `read ${pulls} chunks`);
});

test('a small body sent as a stream is still read in full', async () => {
  const streamed = (body) => {
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    let offset = 0;
    return new Response(
      new ReadableStream({
        pull(controller) {
          if (offset >= bytes.length) {
            controller.close();
            return;
          }
          controller.enqueue(bytes.slice(offset, offset + 256));
          offset += 256;
        },
      }),
    );
  };
  const fetchImpl = async (url) =>
    url.includes('/.well-known/')
      ? streamed({ ...payRequest(), pad: 'x'.repeat(1024) })
      : streamed({ pr: 'lnbc200n1pdeadbeef', routes: [] });
  assert.equal(await requestInvoice('ada@bank.example', 20, '', { env: ENV, fetchImpl }), 'lnbc200n1pdeadbeef');
});

test('requestInvoice refuses an amount that is not a positive whole number before any request', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return json(payRequest());
  };
  for (const amount of [1.5, '5', 0, -1, Number.NaN]) {
    await assert.rejects(
      requestInvoice('ada@bank.example', amount, '', { env: ENV, fetchImpl }),
      (error) => error.status === 400,
      String(amount),
    );
  }
  assert.equal(calls, 0);
});
