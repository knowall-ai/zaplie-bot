import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import {
  ensurePerson,
  getBalances,
  getPerson,
  listPeople,
  listZaps,
  payReward,
  payZap,
  PaymentNotAttemptedError,
  PaymentNotSentError,
  PaymentOutcomeUncertainError,
  PersonRemovedError,
} from './peopleDirectory';

const OID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const PEER = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const API = 'https://portal.test/api';

const fetchMock = jest.fn<typeof fetch>();
const originalFetch = global.fetch;
const saved = {
  token: process.env.TAB_BACKEND_TOKEN,
  url: process.env.WEBSITE_API_URL,
};

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const person = (overrides: Record<string, unknown> = {}) => ({
  oid: OID,
  displayName: 'Ada',
  email: 'ada@example.test',
  allowanceWalletId: 'nwc_ada',
  receive: { lightningAddress: null },
  ...overrides,
});

beforeEach(() => {
  process.env.TAB_BACKEND_TOKEN = 'internal-token';
  process.env.WEBSITE_API_URL = `${API}/`;
  fetchMock.mockReset();
  global.fetch = fetchMock;
});

afterEach(() => {
  global.fetch = originalFetch;
  for (const [key, value] of [
    ['TAB_BACKEND_TOKEN', saved.token],
    ['WEBSITE_API_URL', saved.url],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const lastCall = () => {
  const [url, init] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
  return {
    url: String(url),
    init: init as RequestInit & { headers: Record<string, string> },
  };
};

describe('least privilege', () => {
  // An LNbits route, header, connection string or wallet credential setting.
  const CREDENTIAL_PATTERN =
    /\/api\/v1\/(auth|wallets?|payments)\b|\/users\/api\/v1|X-Api-Key|nostr\+walletconnect|LNBITS_(USERNAME|PASSWORD|ADMINKEY|API_TOKEN)\b|TREASURY_(ADMINKEY|NWC)|ALLOWANCE_FUND_ADMINKEY|ZAPLIE_(STORE_KEY|REWARDS_STORE_INKEY)/;

  test('the credential pattern matches a credential setting and not the portal URL', () => {
    expect(CREDENTIAL_PATTERN.test('process.env.ALLOWANCE_FUND_ADMINKEY')).toBe(
      true,
    );
    expect(
      CREDENTIAL_PATTERN.test('process.env.ZAPLIE_REWARDS_STORE_INKEY'),
    ).toBe(true);
    expect(CREDENTIAL_PATTERN.test('process.env.WEBSITE_API_URL')).toBe(false);
  });

  // The bot holds no wallet credential: no LNbits login, no wallet key, no
  // NWC connection. Checked against the source itself.
  test('no bot source talks to LNbits or names a wallet credential', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (
          /\.(ts|js)$/.test(entry.name) &&
          !/\.test\.(ts|js)$/.test(entry.name)
        ) {
          const code = fs
            .readFileSync(full, 'utf8')
            .split('\n')
            .filter(line => !/^\s*(\/\/|\*|\/\*)/.test(line))
            .join('\n');
          if (CREDENTIAL_PATTERN.test(code)) {
            offenders.push(path.relative(process.cwd(), full));
          }
        }
      }
    };
    walk(path.resolve(__dirname, '..'));
    expect(offenders).toEqual([]);
  });
});

describe('people', () => {
  test('ensurePerson posts the sender; the answer carries no credential', async () => {
    fetchMock.mockResolvedValueOnce(
      json({ person: person(), awaitingOperator: false }),
    );

    const { user, awaitingOperator } = await ensurePerson({
      aadObjectId: OID,
      displayName: 'Ada',
    });

    const { url, init } = lastCall();
    expect(url).toBe(`${API}/directory/internal/people/ensure`);
    expect(init.headers.Authorization).toBe('internal-token');
    expect(JSON.parse(String(init.body))).toEqual({
      aadObjectId: OID,
      displayName: 'Ada',
    });
    expect(awaitingOperator).toBe(false);
    expect(user).toEqual({
      id: OID,
      displayName: 'Ada',
      profileImg: '',
      aadObjectId: OID,
      email: 'ada@example.test',
      allowanceWallet: { id: 'nwc_ada' },
      canReceive: false,
    });
  });

  test('someone awaiting an operator has no Allowance wallet; an address means they can receive', async () => {
    fetchMock.mockResolvedValueOnce(
      json({
        people: [
          person({ allowanceWalletId: null }),
          person({
            oid: PEER,
            receive: { lightningAddress: 'peer@bank.test' },
          }),
        ],
      }),
    );

    const people = await listPeople();

    expect(people.map(p => [p.allowanceWallet, p.canReceive])).toEqual([
      [null, false],
      [{ id: 'nwc_ada' }, true],
    ]);
  });

  test('getPerson is null for someone not in the directory, and ids stay in their segment', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'not found' }, 404));

    await expect(getPerson('../admin')).resolves.toBeNull();
    expect(lastCall().url).toBe(`${API}/directory/internal/people/..%2Fadmin`);
  });

  test('a malformed person fails loudly', async () => {
    fetchMock.mockResolvedValueOnce(json({ person: { oid: OID } }));

    await expect(getPerson(OID)).rejects.toThrow(/invalid person/);
  });

  test('every field of a person is checked before it is used', async () => {
    for (const bad of [
      person({ email: 42 }),
      person({ allowanceWalletId: 7 }),
      person({ receive: { lightningAddress: {} } }),
    ]) {
      fetchMock.mockResolvedValueOnce(json({ person: bad }));
      await expect(getPerson(OID)).rejects.toThrow(/invalid person/);
    }
    // Absent or null email reads as ''.
    fetchMock.mockResolvedValueOnce(
      json({ person: person({ email: null, allowanceWalletId: null }) }),
    );
    const user = await getPerson(OID);
    expect(user?.email).toBe('');
    expect(user?.allowanceWallet).toBeNull();
  });

  test('a person an admin removed is told apart from any other refusal', async () => {
    fetchMock.mockResolvedValueOnce(
      json(
        {
          error: 'You were removed from Zaplie by an administrator.',
          code: 'REMOVED',
        },
        403,
      ),
    );
    await expect(ensurePerson({ aadObjectId: OID })).rejects.toBeInstanceOf(
      PersonRemovedError,
    );

    fetchMock.mockResolvedValueOnce(json({ error: 'forbidden' }, 403));
    const other = await ensurePerson({ aadObjectId: OID }).catch(
      (caught: unknown) => caught,
    );
    expect(other).not.toBeInstanceOf(PersonRemovedError);
    expect((other as Error).message).toMatch(/status: 403/);
  });
});

describe('payments', () => {
  const zapInput = {
    senderOid: OID,
    recipientOid: PEER,
    amountSats: 21,
    memo: 'thanks',
    idempotencyKey: 'k'.repeat(64),
  };

  test('payZap names both people by Entra id and returns the payment hash', async () => {
    fetchMock.mockResolvedValueOnce(
      json({ paymentHash: 'ab'.repeat(32), outcome: 'paid' }),
    );

    await expect(payZap(zapInput)).resolves.toBe('ab'.repeat(32));
    const { url, init } = lastCall();
    expect(url).toBe(`${API}/directory/internal/zaps`);
    expect(JSON.parse(String(init.body))).toEqual(zapInput);
  });

  test('a not_paid answer is safe to retry; anything else is uncertain', async () => {
    fetchMock.mockResolvedValueOnce(
      json(
        { error: 'Insufficient allowance balance', outcome: 'not_paid' },
        409,
      ),
    );
    const refused = await payZap(zapInput).catch((caught: unknown) => caught);
    expect(refused).toBeInstanceOf(PaymentNotSentError);
    expect((refused as Error).message).toBe('Insufficient allowance balance');

    // Each uncertain answer is asked once more; both stay uncertain here.
    const unknown = () =>
      json(
        { error: 'the payment could not be completed', outcome: 'unknown' },
        503,
      );
    fetchMock.mockResolvedValueOnce(unknown()).mockResolvedValueOnce(unknown());
    await expect(payZap(zapInput)).rejects.toBeInstanceOf(
      PaymentOutcomeUncertainError,
    );

    fetchMock
      .mockResolvedValueOnce(json({ error: 'bad gateway' }, 502))
      .mockResolvedValueOnce(json({ error: 'bad gateway' }, 502));
    await expect(payZap(zapInput)).rejects.toBeInstanceOf(
      PaymentOutcomeUncertainError,
    );

    fetchMock
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(payZap(zapInput)).rejects.toBeInstanceOf(
      PaymentOutcomeUncertainError,
    );
  });

  describe('an uncertain answer is asked again with the same request', () => {
    const bodies = () =>
      fetchMock.mock.calls.map(([, init]) =>
        String((init as RequestInit).body),
      );
    const urls = () => fetchMock.mock.calls.map(([url]) => String(url));

    test('no answer, then paid: the hash, from two byte-identical requests', async () => {
      fetchMock
        .mockRejectedValueOnce(
          new DOMException('The operation timed out.', 'TimeoutError'),
        )
        .mockResolvedValueOnce(
          json({ paymentHash: 'ab'.repeat(32), outcome: 'paid' }),
        );

      await expect(payZap(zapInput)).resolves.toBe('ab'.repeat(32));
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const [first, second] = bodies();
      expect(second).toBe(first);
      expect(JSON.parse(first)).toEqual(zapInput);
      expect(new Set(urls())).toEqual(
        new Set([`${API}/directory/internal/zaps`]),
      );
    });

    test('unknown, then not_paid: not sent', async () => {
      fetchMock
        .mockResolvedValueOnce(json({ error: 'x', outcome: 'unknown' }, 503))
        .mockResolvedValueOnce(
          json(
            { error: 'The wallet budget is used up.', outcome: 'not_paid' },
            409,
          ),
        );

      const error = await payZap(zapInput).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(PaymentNotSentError);
      expect((error as Error).message).toBe('The wallet budget is used up.');
    });

    test('a body without an outcome counts as uncertain and is asked again', async () => {
      fetchMock
        .mockResolvedValueOnce(json({ paymentHash: 'ab'.repeat(32) }, 200))
        .mockResolvedValueOnce(
          json({ paymentHash: 'ab'.repeat(32), outcome: 'paid' }),
        );
      await expect(payZap(zapInput)).resolves.toBe('ab'.repeat(32));
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    test('uncertain twice: uncertain, after exactly two requests', async () => {
      fetchMock
        .mockResolvedValueOnce(json({ outcome: 'unknown' }, 503))
        .mockResolvedValueOnce(json({ outcome: 'unknown' }, 503))
        .mockResolvedValueOnce(
          json({ paymentHash: 'ab'.repeat(32), outcome: 'paid' }),
        );
      await expect(payZap(zapInput)).rejects.toBeInstanceOf(
        PaymentOutcomeUncertainError,
      );
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    test('a key the portal calls reused is uncertain, never not sent', async () => {
      fetchMock
        .mockResolvedValueOnce(json({ outcome: 'unknown' }, 503))
        .mockResolvedValueOnce(
          json(
            {
              error: 'Idempotency key was already used for another zap',
              outcome: 'not_paid',
              code: 'IDEMPOTENCY_KEY_REUSED',
            },
            409,
          ),
        );
      await expect(payZap(zapInput)).rejects.toBeInstanceOf(
        PaymentOutcomeUncertainError,
      );
    });

    test('payReward asks again the same way', async () => {
      const rewardInput = {
        recipientOid: PEER,
        recipientLabel: 'octocat',
        amountSats: 50,
        memo: 'GitHub: PR #7 merged',
        reward: { eventType: 'githubPrMerged', baseSats: 50 },
        idempotencyKey: 'r'.repeat(64),
      };
      fetchMock
        .mockRejectedValueOnce(new TypeError('fetch failed'))
        .mockResolvedValueOnce(
          json({ paymentHash: 'cd'.repeat(32), outcome: 'paid' }),
        );
      await expect(payReward(rewardInput)).resolves.toBe('cd'.repeat(32));
      const [first, second] = bodies();
      expect(second).toBe(first);
      expect(urls()).toEqual([
        `${API}/directory/internal/rewards`,
        `${API}/directory/internal/rewards`,
      ]);
    });
  });

  describe('a request that cannot be built is not attempted', () => {
    const rewardInput = {
      recipientOid: PEER,
      recipientLabel: 'octocat',
      amountSats: 50,
      memo: 'GitHub: PR #7 merged',
      reward: { eventType: 'githubPrMerged', baseSats: 50 },
      idempotencyKey: 'r'.repeat(64),
    };
    const expectNotAttempted = async (attempt: Promise<string>) => {
      const error = await attempt.catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(PaymentNotAttemptedError);
      expect(error).not.toBeInstanceOf(PaymentOutcomeUncertainError);
      expect(error).not.toBeInstanceOf(PaymentNotSentError);
    };

    test('without TAB_BACKEND_TOKEN nothing is requested', async () => {
      delete process.env.TAB_BACKEND_TOKEN;
      await expectNotAttempted(payReward(rewardInput));
      await expectNotAttempted(payZap(zapInput));
      expect(fetchMock).not.toHaveBeenCalled();
    });

    test('with a plain-http WEBSITE_API_URL in production nothing is requested', async () => {
      const nodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      process.env.WEBSITE_API_URL = 'http://portal.example/api';
      try {
        await expectNotAttempted(payReward(rewardInput));
        await expectNotAttempted(payZap(zapInput));
      } finally {
        if (nodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = nodeEnv;
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    test('with a remote plain-http WEBSITE_API_URL outside production nothing is requested', async () => {
      process.env.WEBSITE_API_URL = 'http://portal.example/api';
      await expectNotAttempted(payReward(rewardInput));
      await expectNotAttempted(payZap(zapInput));
      await expect(listPeople()).rejects.toThrow(
        /WEBSITE_API_URL must use https/,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    test('a request that was sent and failed is still uncertain', async () => {
      fetchMock.mockRejectedValue(new TypeError('fetch failed'));
      await expect(payZap(zapInput)).rejects.toBeInstanceOf(
        PaymentOutcomeUncertainError,
      );
    });
  });

  test('payZap refuses an amount that is not a whole number above zero, before any request', async () => {
    for (const amountSats of [1.5, -1, 0, Number.NaN]) {
      const error = await payZap({ ...zapInput, amountSats }).catch(
        (caught: unknown) => caught,
      );
      // Never "not sent": on a re-ask that would release a hold on a payment
      // that may have settled.
      expect(error).toBeInstanceOf(RangeError);
      expect(error).not.toBeInstanceOf(PaymentNotSentError);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('payZap sends only the named fields, in a fixed order', async () => {
    fetchMock.mockResolvedValueOnce(
      json({ paymentHash: 'ab'.repeat(32), outcome: 'paid' }),
    );
    await payZap({
      ...zapInput,
      extra: 'never on the wire',
    } as unknown as Parameters<typeof payZap>[0]);
    expect(String(lastCall().init.body)).toBe(
      JSON.stringify({
        senderOid: OID,
        recipientOid: PEER,
        amountSats: 21,
        memo: 'thanks',
        idempotencyKey: 'k'.repeat(64),
      }),
    );
  });

  describe('payReward checks its body the same way', () => {
    const rewardInput = {
      recipientOid: PEER,
      recipientLabel: 'octocat',
      amountSats: 50,
      memo: 'GitHub: PR #7 merged',
      reward: { eventType: 'githubPrMerged', baseSats: 50 },
      idempotencyKey: 'r'.repeat(64),
    };

    test('an amount that is not a whole number above zero is a RangeError, with no request', async () => {
      for (const amountSats of [1.5, -1, 0]) {
        const error = await payReward({ ...rewardInput, amountSats }).catch(
          (caught: unknown) => caught,
        );
        expect(error).toBeInstanceOf(RangeError);
        expect(error).not.toBeInstanceOf(PaymentNotSentError);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    test('only the named fields reach the wire, in a fixed order', async () => {
      fetchMock.mockResolvedValueOnce(
        json({ paymentHash: 'cd'.repeat(32), outcome: 'paid' }),
      );
      await payReward({
        ...rewardInput,
        walletKey: 'never on the wire',
      } as unknown as Parameters<typeof payReward>[0]);
      expect(String(lastCall().init.body)).toBe(
        JSON.stringify({
          recipientOid: PEER,
          recipientLabel: 'octocat',
          amountSats: 50,
          memo: 'GitHub: PR #7 merged',
          reward: { eventType: 'githubPrMerged', baseSats: 50 },
          idempotencyKey: 'r'.repeat(64),
        }),
      );
    });
  });

  test('payReward posts the reward details to the rewards route', async () => {
    fetchMock.mockResolvedValueOnce(
      json({ paymentHash: 'cd'.repeat(32), outcome: 'paid' }),
    );

    await payReward({
      recipientOid: PEER,
      recipientLabel: 'octocat',
      amountSats: 50,
      memo: 'GitHub: PR #7 merged',
      reward: { eventType: 'githubPrMerged', baseSats: 50 },
      idempotencyKey: 'r'.repeat(64),
    });

    expect(lastCall().url).toBe(`${API}/directory/internal/rewards`);
  });
});

describe('reads', () => {
  test('getBalances keeps an unreadable wallet as null and derives the remaining budget', async () => {
    fetchMock.mockResolvedValueOnce(json({ allowanceSats: 21, budget: null }));
    await expect(getBalances(OID)).resolves.toEqual({
      allowanceSats: 21,
      budgetRemainingSats: null,
    });

    fetchMock.mockResolvedValueOnce(
      json({ allowanceSats: null, budget: { totalSats: 100, usedSats: 30 } }),
    );
    await expect(getBalances(OID)).resolves.toEqual({
      allowanceSats: null,
      budgetRemainingSats: 70,
    });

    // The portal's msat-exact remainder wins over subtracting rounded sats.
    fetchMock.mockResolvedValueOnce(
      json({
        allowanceSats: 9,
        budget: { totalSats: 10, usedSats: 4, remainingSats: 5 },
      }),
    );
    await expect(getBalances(OID)).resolves.toEqual({
      allowanceSats: 9,
      budgetRemainingSats: 5,
    });
  });

  test('listZaps passes the window and drops malformed records', async () => {
    const warn = jest
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);
    try {
      fetchMock.mockResolvedValueOnce(
        json({
          zaps: [
            {
              paymentHash: 'ab'.repeat(32),
              kind: 'zap',
              time: 10,
              amountSats: 3,
              memo: '',
              from: { oid: OID, displayName: 'Ada' },
              to: { oid: PEER, displayName: 'Bea' },
            },
            { paymentHash: 'broken' },
          ],
        }),
      );

      const zaps = await listZaps(1700000000);

      expect(lastCall().url).toBe(
        `${API}/directory/internal/zaps?since=1700000000`,
      );
      expect(zaps).toHaveLength(1);
      // One good and one malformed row: the drop is logged once, with its count.
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        'listZaps: dropped 1 unreadable zap record(s).',
      );
    } finally {
      warn.mockRestore();
    }
  });

  test('history rows with a bad kind, id or memo are dropped; the rest loads', async () => {
    const row = (overrides: Record<string, unknown> = {}) => ({
      paymentHash: 'ab'.repeat(32),
      kind: 'zap',
      time: 10,
      amountSats: 3,
      memo: 'm',
      from: { oid: OID, displayName: 'Ada' },
      to: { oid: PEER, displayName: 'Bea' },
      ...overrides,
    });
    fetchMock.mockResolvedValueOnce(
      json({
        zaps: [
          row(),
          row({ from: { oid: 123, displayName: 'x' } }),
          row({ to: { oid: {}, displayName: 'x' } }),
          row({ kind: 'refund' }),
          row({ memo: 42 }),
          row({
            kind: 'reward',
            from: { oid: null, displayName: 'Automation' },
          }),
          row({ memo: undefined }),
        ],
      }),
    );

    const zaps = await listZaps();

    expect(lastCall().url).toBe(`${API}/directory/internal/zaps`);
    expect(zaps.map(zap => zap.kind)).toEqual(['zap', 'reward', 'zap']);
  });

  test('an invalid window is refused before any request', async () => {
    for (const since of [-1, Number.NaN, 0.5, 0, 1700000000.9, 1e12]) {
      await expect(listZaps(since)).rejects.toBeInstanceOf(RangeError);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(json({ zaps: [] }));
    await listZaps();
    expect(lastCall().url).toBe(`${API}/directory/internal/zaps`);
    fetchMock.mockResolvedValueOnce(json({ zaps: [] }));
    await listZaps(1700000000);
    expect(lastCall().url).toBe(
      `${API}/directory/internal/zaps?since=1700000000`,
    );
  });

  test('an error status from the portal is an error, not an empty answer', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'down' }, 502));

    await expect(listPeople()).rejects.toThrow(/status: 502/);
  });
});
