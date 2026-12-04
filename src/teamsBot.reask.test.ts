// teamsBot.reask.test.ts
//
// The submit handler's recipient ids, memo limit, failure language and the
// re-ask of a zap an earlier submit left unknown. Same harness as
// teamsBot.test.ts: the external services are mocked and the bot runs through
// its public run() entry point.

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from '@jest/globals';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TurnContext } from 'botbuilder';
import { notifyZapRecipients } from './services/recipientNotifier';
import {
  REASK_WINDOW_MS,
  ZapLedger,
  ZapLedgerError,
  zapKey,
} from './services/zapLedger';
import { MAX_ZAP_MEMO_LENGTH } from './commands/sendZapCommand';
import {
  getBalances,
  getPerson,
  payZap,
  PaymentNotAttemptedError,
  PaymentNotSentError,
  PaymentOutcomeUncertainError,
} from './services/peopleDirectory';

jest.mock('./services/peopleDirectory', () => {
  const actual = jest.requireActual<
    typeof import('./services/peopleDirectory')
  >('./services/peopleDirectory');
  return {
    ...actual,
    ensurePerson: jest.fn(),
    listPeople: jest.fn(),
    getPerson: jest.fn(),
    payZap: jest.fn(),
    payReward: jest.fn(),
    getBalances: jest.fn(),
    listZaps: jest.fn(),
  };
});
jest.mock('./services/foundryAgentService');
jest.mock('./services/graphService');
jest.mock('./services/zapHistoryService');
jest.mock('./services/recipientNotifier', () => ({
  notifyZapRecipients: jest.fn(async () => []),
}));

process.env.LNBITS_POINTS_LABEL = process.env.LNBITS_POINTS_LABEL || 'Sats';
process.env.BOT_ID = process.env.BOT_ID || 'bot-app-id';
// One fresh directory for the whole file, so a resubmission meets the durable
// state an earlier submit left, and nothing outlives the run.
const previousDataDir = process.env.ZAPLIE_DATA_DIR;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaplie-test-reask-'));
process.env.ZAPLIE_DATA_DIR = dataDir;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { TeamsBot } = require('./teamsBot') as typeof import('./teamsBot');

afterAll(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  if (previousDataDir === undefined) delete process.env.ZAPLIE_DATA_DIR;
  else process.env.ZAPLIE_DATA_DIR = previousDataDir;
});

const ledgerEntry = (cardId: string, recipientId = 'recipient-1') =>
  new ZapLedger({ storePath: path.join(dataDir, 'bot-zap-ledger.json') }).get(
    zapKey({
      tenantId: 'tenant-1',
      conversationId: 'conv-1',
      cardId,
      recipientId,
      action: 'submitZaps',
    }),
  );

const HOUR_MS = 60 * 60 * 1000;

// Waits for a test barrier, but never longer than 5 s.
const within = async (barrier: Promise<unknown>, what: string) => {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      barrier,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Timed out waiting for ${what}.`)),
          5000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

// Waits for a started turn to finish, but never longer than 5 s, so a test
// that fails while it holds the turn's I/O does not leave that turn running
// into the next test. A rejection is the caller's to see (it awaits the turn
// again afterwards).
const joinTurn = async (turn: Promise<unknown>) => {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      turn.catch(() => undefined),
      new Promise(resolve => {
        timer = setTimeout(resolve, 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

type MockContext = {
  context: TurnContext;
  sendActivity: jest.Mock;
  updateActivity: jest.Mock;
};

const makeContext = (activity: Record<string, unknown>): MockContext => {
  const sendActivity = jest
    .fn<() => Promise<void>>()
    .mockResolvedValue(undefined);
  const updateActivity = jest
    .fn<() => Promise<void>>()
    .mockResolvedValue(undefined);
  const context = {
    activity: {
      type: 'message',
      channelId: 'msteams',
      recipient: { id: 'bot-id' },
      from: { id: 'user-1' },
      conversation: {
        id: 'conv-1',
        conversationType: 'personal',
        tenantId: 'tenant-1',
      },
      ...activity,
    },
    turnState: new Map<unknown, unknown>(),
    sendActivity,
    updateActivity,
  } as unknown as TurnContext;
  return { context, sendActivity, updateActivity };
};

describe('TeamsBot wave 1: recipients, memo, language and re-asks', () => {
  const receiver: User = {
    id: 'recipient-1',
    displayName: 'Bob',
    profileImg: '',
    aadObjectId: 'recipient-1',
    email: 'bob@example.test',
    canReceive: true,
    allowanceWallet: null,
  };

  const submit = (
    cardId: string,
    value: Record<string, unknown> = {},
    activity: Record<string, unknown> = {},
  ): MockContext => {
    const mock = makeContext({
      replyToId: cardId,
      ...activity,
      value: {
        action: 'submitZaps',
        zapReceiverId: 'recipient-1',
        zapMessage: 'thanks!',
        zapAmount: '10',
        ...value,
      },
    });
    (mock.context.turnState as Map<unknown, unknown>).set('user', {
      id: 'user-1',
      displayName: 'Alice',
      aadObjectId: 'user-1',
      canReceive: false,
      allowanceWallet: { id: 'w-alice-allow' },
    });
    return mock;
  };

  const carol: User = {
    ...receiver,
    id: 'recipient-2',
    displayName: 'Carol',
    aadObjectId: 'recipient-2',
    email: 'carol@example.test',
  };

  // Every line the turn sent: text as is, a card as its JSON.
  const replies = (mock: MockContext): string =>
    mock.sendActivity.mock.calls
      .map(([line]) => (typeof line === 'string' ? line : JSON.stringify(line)))
      .join(' ');
  const cardSent = (mock: MockContext): string | undefined =>
    mock.sendActivity.mock.calls
      .map(([line]) => line)
      .filter(line => typeof line !== 'string')
      .map(line => JSON.stringify(line))[0];
  const notified = () =>
    jest
      .mocked(notifyZapRecipients)
      .mock.calls.flatMap(([, notifications]) => notifications);

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.mocked(notifyZapRecipients).mockClear();
    jest
      .mocked(getPerson)
      .mockImplementation(async (id: string) =>
        id === 'recipient-2' ? carol : receiver,
      );
    jest
      .mocked(getBalances)
      .mockResolvedValue({ allowanceSats: 1000, budgetRemainingSats: null });
    jest.mocked(payZap).mockReset();
    jest.mocked(payZap).mockResolvedValue('hash-1');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('a card that lists one recipient in two spellings pays once, keyed in lower case', async () => {
    await new TeamsBot().run(
      submit('card-w1-case', { zapReceiverId: 'Recipient-1,recipient-1' })
        .context,
    );
    expect(payZap).toHaveBeenCalledTimes(1);
    expect(jest.mocked(payZap).mock.calls[0][0].recipientOid).toBe(
      'recipient-1',
    );
    // The same card resubmitted with the other spelling is the same key.
    await new TeamsBot().run(
      submit('card-w1-case', { zapReceiverId: 'RECIPIENT-1' }).context,
    );
    expect(payZap).toHaveBeenCalledTimes(1);
  });

  test('a memo over the limit refuses the whole card before anything is recorded', async () => {
    const mock = submit('card-w1-memo', {
      zapMessage: 'x'.repeat(MAX_ZAP_MEMO_LENGTH + 1),
    });
    await new TeamsBot().run(mock.context);
    expect(mock.sendActivity).toHaveBeenCalledWith(
      `D'oh! Your message is longer than ${MAX_ZAP_MEMO_LENGTH} characters, so no zaps were sent. Shorten it and try again.`,
    );
    expect(getBalances).not.toHaveBeenCalled();
    expect(getPerson).not.toHaveBeenCalled();
    expect(payZap).not.toHaveBeenCalled();
    // Nothing was recorded: the same card with a shorter memo pays.
    await new TeamsBot().run(submit('card-w1-memo').context);
    expect(payZap).toHaveBeenCalledTimes(1);
  });

  test("a recipient who cannot receive is named in the turn's language only", async () => {
    jest
      .mocked(getPerson)
      .mockResolvedValue({ ...receiver, canReceive: false });
    const mock = submit('card-w1-es', {}, { locale: 'es-MX' });
    await new TeamsBot().run(mock.context);
    const replies = mock.sendActivity.mock.calls.map(([line]) => String(line));
    expect(replies.join(' ')).toContain('Bob');
    expect(replies.join(' ')).not.toMatch(/has not set up|receive zaps/);
    expect(replies.join(' ')).toContain(
      'Bob (todavía no ha configurado dónde recibe zaps)',
    );
  });

  test('a resubmitted card asks the portal again with the original request and key', async () => {
    const bot = new TeamsBot();
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(
        new PaymentOutcomeUncertainError('The portal did not answer.'),
      );
    await bot.run(submit('card-w1-reask').context);
    expect(payZap).toHaveBeenCalledTimes(1);
    const first = jest.mocked(payZap).mock.calls[0][0];

    // Resubmitted with another amount and memo: the stored request is used.
    const again = submit('card-w1-reask', {
      zapAmount: '50',
      zapMessage: 'other text',
    });
    await bot.run(again.context);
    expect(payZap).toHaveBeenCalledTimes(2);
    expect(jest.mocked(payZap).mock.calls[1][0]).toEqual(first);
    expect(first).toMatchObject({ amountSats: 10, memo: 'thanks!' });
    expect(again.sendActivity).toHaveBeenCalledWith(
      expect.stringContaining('Awesome! You sent 10'),
    );

    // Paid now: a third submit pays nothing.
    const third = submit('card-w1-reask');
    await bot.run(third.context);
    expect(payZap).toHaveBeenCalledTimes(2);
    expect(third.sendActivity).toHaveBeenCalledWith(
      'That zap card was already submitted, so nothing was sent again.',
    );
  });

  test('a re-ask the portal answers not_paid releases the recipient for a new submit', async () => {
    const bot = new TeamsBot();
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'))
      .mockRejectedValueOnce(
        new PaymentNotSentError(
          'The wallet budget for this period is used up.',
        ),
      );
    await bot.run(submit('card-w1-release').context);
    const released = submit('card-w1-release');
    await bot.run(released.context);
    expect(payZap).toHaveBeenCalledTimes(2);
    expect(released.sendActivity).toHaveBeenCalledWith(
      expect.stringContaining('Not sent, submit the card again: Bob'),
    );
    await bot.run(submit('card-w1-release').context);
    expect(payZap).toHaveBeenCalledTimes(3);
  });

  test('a re-ask that stays uncertain keeps the entry and says it asked again', async () => {
    const bot = new TeamsBot();
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'))
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('still none'));
    await bot.run(submit('card-w1-still').context);
    const still = submit('card-w1-still');
    await bot.run(still.context);
    expect(payZap).toHaveBeenCalledTimes(2);
    expect(still.sendActivity).toHaveBeenCalledWith(
      'I asked again and still could not confirm: Bob. Nothing was sent a second time. Try the card again later, or ask a Zaplie admin.',
    );
    await expect(ledgerEntry('card-w1-still')).resolves.toMatchObject({
      state: 'unknown',
    });
  });

  const notAttempted = () =>
    new PaymentNotAttemptedError(
      'The portal connection is not configured, so no payment was requested.',
    );

  test('a new payment that could not be requested fails with no record, never uncertain', async () => {
    jest.mocked(payZap).mockRejectedValueOnce(notAttempted());
    const mock = submit('card-r6-not-attempted');
    await new TeamsBot().run(mock.context);
    expect(payZap).toHaveBeenCalledTimes(1);
    await expect(ledgerEntry('card-r6-not-attempted')).resolves.toBeUndefined();
    expect(replies(mock)).toContain('Could not complete:');
    expect(replies(mock)).not.toContain('Payment outcome uncertain');
  });

  test('a re-ask that could not be requested keeps the entry unknown', async () => {
    const bot = new TeamsBot();
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'))
      .mockRejectedValueOnce(notAttempted());
    await bot.run(submit('card-r6-reask-not-attempted').context);
    const again = submit('card-r6-reask-not-attempted');
    await bot.run(again.context);
    expect(payZap).toHaveBeenCalledTimes(2);
    expect(again.sendActivity).toHaveBeenCalledWith(
      'I asked again and still could not confirm: Bob. Nothing was sent a second time. Try the card again later, or ask a Zaplie admin.',
    );
    await expect(
      ledgerEntry('card-r6-reask-not-attempted'),
    ).resolves.toMatchObject({ state: 'unknown' });
  });

  test('someone else resubmitting the card never re-asks on their own wallet', async () => {
    const bot = new TeamsBot();
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'));
    await bot.run(submit('card-w1-other').context);
    const other = submit('card-w1-other');
    (other.context.turnState as Map<unknown, unknown>).set('user', {
      id: 'user-2',
      displayName: 'Carol',
      aadObjectId: 'user-2',
      canReceive: false,
      allowanceWallet: { id: 'w-carol-allow' },
    });
    await bot.run(other.context);
    expect(payZap).toHaveBeenCalledTimes(1);
    expect(other.sendActivity).toHaveBeenCalledWith(
      'One or more payments from this zap still need checking, so nothing was retried.',
    );
  });

  test("a new recipient's refused amount does not stop the re-ask", async () => {
    const bot = new TeamsBot();
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'));
    await bot.run(submit('card-w2-budget').context);
    const first = jest.mocked(payZap).mock.calls[0][0];

    jest
      .mocked(getBalances)
      .mockResolvedValue({ allowanceSats: 5, budgetRemainingSats: null });
    const again = submit('card-w2-budget', {
      zapReceiverId: 'recipient-1,recipient-2',
    });
    await bot.run(again.context);
    expect(payZap).toHaveBeenCalledTimes(2);
    expect(jest.mocked(payZap).mock.calls[1][0]).toEqual(first);
    const text = replies(again);
    expect(text).toContain('Awesome! You sent 10');
    expect(text).toContain('your balance is 5');
    expect(
      jest
        .mocked(payZap)
        .mock.calls.some(([input]) => input.recipientOid === 'recipient-2'),
    ).toBe(false);
  });

  test('a re-ask-only turn ignores the memo on the card', async () => {
    for (const [cardId, zapMessage] of [
      ['card-w2-memo-empty', ''],
      ['card-w2-memo-long', 'x'.repeat(MAX_ZAP_MEMO_LENGTH + 1)],
    ] as const) {
      jest.mocked(payZap).mockReset();
      jest
        .mocked(payZap)
        .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'))
        .mockResolvedValueOnce('hash-memo');
      const bot = new TeamsBot();
      await bot.run(submit(cardId).context);
      const again = submit(cardId, { zapMessage });
      await bot.run(again.context);
      expect(payZap).toHaveBeenCalledTimes(2);
      expect(jest.mocked(payZap).mock.calls[1][0]).toMatchObject({
        memo: 'thanks!',
      });
      expect(replies(again)).toContain('Awesome! You sent 10');
    }
  });

  test('each confirmed payment keeps its own amount and memo', async () => {
    const bot = new TeamsBot();
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'))
      .mockResolvedValueOnce('hash-bob')
      .mockResolvedValueOnce('hash-carol');
    await bot.run(submit('card-w2-mixed').context);

    const again = submit('card-w2-mixed', {
      zapReceiverId: 'recipient-1,recipient-2',
      zapAmount: '50',
      zapMessage: 'other text',
    });
    await bot.run(again.context);
    await bot.settleBackgroundWork();

    expect(again.updateActivity).toHaveBeenCalledTimes(1);
    const receipt = JSON.stringify(again.updateActivity.mock.calls[0][0]);
    expect(receipt).toContain('Bob: 10 - thanks!');
    expect(receipt).toContain('Carol: 50 - other text');
    expect(receipt).toContain('"60"');
    expect(receipt).not.toContain('"100"');
    expect(
      notified().map(({ recipient, amount, message }) => [
        recipient.displayName,
        amount,
        message,
      ]),
    ).toEqual([
      ['Bob', 10, 'thanks!'],
      ['Carol', 50, 'other text'],
    ]);
  });

  test('a partly paid card stays in place until nothing is left to recover', async () => {
    const bot = new TeamsBot();
    jest
      .mocked(payZap)
      .mockResolvedValueOnce('hash-bob')
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'))
      .mockResolvedValueOnce('hash-carol');
    const first = submit('card-w2-partial', {
      zapReceiverId: 'recipient-1,recipient-2',
    });
    await bot.run(first.context);
    expect(payZap).toHaveBeenCalledTimes(2);
    expect(first.updateActivity).not.toHaveBeenCalled();
    const receipt = cardSent(first);
    expect(receipt).toBeDefined();
    expect(receipt).toContain('Bob');
    expect(receipt).toContain('Needs checking');
    expect(receipt).toContain('Carol');

    const again = submit('card-w2-partial', {
      zapReceiverId: 'recipient-1,recipient-2',
    });
    await bot.run(again.context);
    expect(payZap).toHaveBeenCalledTimes(3);
    const [, carolFirst, carolAgain] = jest
      .mocked(payZap)
      .mock.calls.map(([input]) => input);
    expect(carolAgain).toEqual(carolFirst);
    expect(carolAgain.recipientOid).toBe('recipient-2');
    expect(again.updateActivity).toHaveBeenCalledTimes(1);
    await expect(
      ledgerEntry('card-w2-partial', 'recipient-2'),
    ).resolves.toMatchObject({ state: 'paid', paymentHash: 'hash-carol' });
  });

  test('two resubmissions of one unknown zap notify the recipient once', async () => {
    const bot = new TeamsBot();
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'));
    await bot.run(submit('card-w2-race').context);

    let release: (hash: string) => void = () => undefined;
    const held = new Promise<string>(resolve => {
      release = resolve;
    });
    // An arrival barrier: resolved when a re-ask reaches the portal.
    let arrived: () => void = () => undefined;
    const arrival = new Promise<void>(resolve => {
      arrived = resolve;
    });
    jest.mocked(payZap).mockImplementation(() => {
      arrived();
      return held;
    });
    const one = submit('card-w2-race');
    const two = submit('card-w2-race');
    const first = bot.run(one.context);
    let second: Promise<unknown> | undefined;
    try {
      await within(arrival, 'the re-ask to reach the portal');
      // While that re-ask is still held at the portal, a second submit of the
      // card runs to the end: it asks the portal nothing and claims nothing.
      second = bot.run(two.context);
      await within(second, 'the second submit');
      expect(payZap).toHaveBeenCalledTimes(2);
      expect(replies(two)).not.toContain('Awesome! You sent 10');
      expect(replies(two)).not.toContain('Something went wrong');
    } finally {
      release('hash-race');
      await joinTurn(first);
      if (second) await joinTurn(second);
    }
    await first;
    await bot.settleBackgroundWork();

    // One re-ask asked the portal; the other never did.
    expect(payZap).toHaveBeenCalledTimes(2);
    expect(notified()).toHaveLength(1);
    const texts = [replies(one), replies(two)];
    expect(
      texts.filter(text => text.includes('Awesome! You sent 10')),
    ).toHaveLength(1);
    expect(
      texts.filter(
        text =>
          !text.includes('Awesome! You sent 10') &&
          !text.includes('Something went wrong'),
      ),
    ).toHaveLength(1);
  });

  // Holds every directory lookup until released; `arrived` resolves at the
  // first one.
  const holdLookups = () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    let reached: () => void = () => undefined;
    const arrived = new Promise<void>(resolve => {
      reached = resolve;
    });
    jest.mocked(getPerson).mockImplementation(async (id: string) => {
      reached();
      await held;
      return id === 'recipient-2' ? carol : receiver;
    });
    return { arrived, release };
  };
  const testLedger = () =>
    new ZapLedger({ storePath: path.join(dataDir, 'bot-zap-ledger.json') });
  const keyOf = (cardId: string, recipientId = 'recipient-1') =>
    zapKey({
      tenantId: 'tenant-1',
      conversationId: 'conv-1',
      cardId,
      recipientId,
      action: 'submitZaps',
    });

  test('a re-ask that waited does not pay once the entry was settled by someone else', async () => {
    const bot = new TeamsBot();
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'));
    await bot.run(submit('card-b1-settled').context);

    const lookups = holdLookups();
    const again = submit('card-b1-settled');
    const turn = bot.run(again.context);
    try {
      await within(lookups.arrived, 'the re-ask lookup');
      // Released, taken and paid by another submit while the re-ask waited.
      const ledger = testLedger();
      const key = keyOf('card-b1-settled');
      await ledger.releaseUnknown(key);
      await ledger.tryAcquire(key);
      await ledger.markPaid(key, 'hash-other');
    } finally {
      lookups.release();
      await joinTurn(turn);
    }
    await turn;

    expect(payZap).toHaveBeenCalledTimes(1);
    expect(again.sendActivity).toHaveBeenCalledWith(
      'That zap card was already submitted, so nothing was sent again.',
    );
    expect(replies(again)).not.toContain('Something went wrong');
    await expect(ledgerEntry('card-b1-settled')).resolves.toMatchObject({
      state: 'paid',
      paymentHash: 'hash-other',
    });
  });

  test('a re-ask asks with the request the ledger holds now', async () => {
    const bot = new TeamsBot();
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'));
    await bot.run(submit('card-b1-fresh').context);

    const lookups = holdLookups();
    const again = submit('card-b1-fresh');
    const turn = bot.run(again.context);
    try {
      await within(lookups.arrived, 'the re-ask lookup');
      // Another submit made a new attempt meanwhile, for 20 sats.
      const ledger = testLedger();
      const key = keyOf('card-b1-fresh');
      await ledger.releaseUnknown(key);
      await ledger.tryAcquire(key);
      await ledger.markUnknown(key, {
        amountSats: 20,
        memo: 'thanks!',
        senderDigest: createHash('sha256').update('user-1').digest('hex'),
      });
    } finally {
      lookups.release();
      await joinTurn(turn);
    }
    await turn;

    expect(payZap).toHaveBeenCalledTimes(2);
    expect(jest.mocked(payZap).mock.calls[1][0]).toMatchObject({
      amountSats: 20,
    });
  });

  test('a re-ask does not start once the window has closed while it waited', async () => {
    const bot = new TeamsBot();
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'));
    await bot.run(submit('card-b1-window').context);
    const at = (await ledgerEntry('card-b1-window'))!.at;

    const lookups = holdLookups();
    const again = submit('card-b1-window');
    const turn = bot.run(again.context);
    try {
      await within(lookups.arrived, 'the re-ask lookup');
      jest.spyOn(Date, 'now').mockReturnValue(at + REASK_WINDOW_MS + 1);
    } finally {
      lookups.release();
      await joinTurn(turn);
    }
    await turn;

    expect(payZap).toHaveBeenCalledTimes(1);
    await expect(ledgerEntry('card-b1-window')).resolves.toMatchObject({
      state: 'unknown',
    });
  });

  test('a failed lookup for a later recipient does not hide a recovered payment', async () => {
    const bot = new TeamsBot();
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'));
    await bot.run(submit('card-b3-reask').context);

    jest.mocked(getPerson).mockImplementation(async (id: string) => {
      if (id === 'recipient-2') throw new Error('directory timed out');
      return receiver;
    });
    const again = submit('card-b3-reask', {
      zapReceiverId: 'recipient-1,recipient-2',
    });
    await bot.run(again.context);
    await bot.settleBackgroundWork();

    expect(replies(again)).toContain('Awesome! You sent 10');
    expect(replies(again)).not.toContain('Something went wrong');
    expect(cardSent(again)).toContain('Bob');
    expect(notified().map(({ recipient }) => recipient.displayName)).toEqual([
      'Bob',
    ]);
  });

  test('a ledger failure on a later recipient does not hide a new payment', async () => {
    const bot = new TeamsBot();
    const original = ZapLedger.prototype.tryAcquire;
    const carolKey = keyOf('card-b3-new', 'recipient-2');
    jest
      .spyOn(ZapLedger.prototype, 'tryAcquire')
      .mockImplementation(async function (this: ZapLedger, key: string) {
        if (key === carolKey) {
          throw new ZapLedgerError('Zap ledger lock timed out');
        }
        return original.call(this, key);
      });
    const mock = submit('card-b3-new', {
      zapReceiverId: 'recipient-1,recipient-2',
    });
    await bot.run(mock.context);
    await bot.settleBackgroundWork();

    expect(payZap).toHaveBeenCalledTimes(1);
    expect(replies(mock)).toContain('Awesome! You sent 10');
    expect(replies(mock)).not.toContain('Something went wrong');
    expect(cardSent(mock)).toContain('Bob');
    expect(notified().map(({ recipient }) => recipient.displayName)).toEqual([
      'Bob',
    ]);
  });

  test('a single recipient whose lookup fails still gets the generic error', async () => {
    jest.mocked(getPerson).mockRejectedValue(new Error('directory down'));
    const mock = submit('card-b3-single');
    await new TeamsBot().run(mock.context);
    expect(payZap).not.toHaveBeenCalled();
    expect(replies(mock)).toContain('Something went wrong');
    expect(replies(mock)).not.toContain('Awesome!');
  });

  test('a payment the portal confirmed is reported as needing a check when the ledger cannot record it', async () => {
    jest
      .spyOn(ZapLedger.prototype, 'markPaid')
      .mockRejectedValue(new ZapLedgerError('Zap ledger lock timed out'));
    const mock = submit('card-r6-markpaid');
    await new TeamsBot().run(mock.context);
    expect(payZap).toHaveBeenCalledTimes(1);
    expect(replies(mock)).toContain('No zaps were confirmed.');
    expect(replies(mock)).toContain('Payment outcome uncertain for:');
    expect(replies(mock)).not.toContain('Something went wrong');
    await expect(ledgerEntry('card-r6-markpaid')).resolves.toMatchObject({
      state: 'processing',
    });
  });

  test('a re-ask the portal confirmed is not answered with the generic error when the ledger cannot record it', async () => {
    const bot = new TeamsBot();
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'));
    await bot.run(submit('card-r6-resolve').context);

    jest
      .spyOn(ZapLedger.prototype, 'resolveUnknownPaid')
      .mockRejectedValue(new ZapLedgerError('lock'));
    const again = submit('card-r6-resolve');
    await bot.run(again.context);
    expect(payZap).toHaveBeenCalledTimes(2);
    expect(replies(again)).toContain(
      'I asked again and still could not confirm',
    );
    expect(replies(again)).not.toContain('Something went wrong');
    await expect(ledgerEntry('card-r6-resolve')).resolves.toMatchObject({
      state: 'unknown',
    });
  });

  test('a failed ledger read after a confirmed payment still sends the receipt and the notification', async () => {
    const bot = new TeamsBot();
    const original = ZapLedger.prototype.getMany;
    let reads = 0;
    jest
      .spyOn(ZapLedger.prototype, 'getMany')
      .mockImplementation(async function (this: ZapLedger, keys: string[]) {
        reads += 1;
        if (reads === 1) return original.call(this, keys);
        throw new ZapLedgerError('Zap ledger lock timed out');
      });
    const mock = submit('card-r6-read');
    await bot.run(mock.context);
    await bot.settleBackgroundWork();

    expect(payZap).toHaveBeenCalledTimes(1);
    expect(replies(mock)).toContain('Awesome! You sent 10');
    expect(replies(mock)).not.toContain('Something went wrong');
    expect(cardSent(mock)).toContain('Bob');
    expect(mock.updateActivity).not.toHaveBeenCalled();
    expect(notified().map(({ recipient }) => recipient.displayName)).toEqual([
      'Bob',
    ]);
  });

  test('a success message Teams refuses still leaves the recipients notified', async () => {
    const bot = new TeamsBot();
    const mock = submit('card-r7-success-line');
    mock.sendActivity.mockImplementation(async (...args: unknown[]) => {
      const [line] = args;
      if (typeof line === 'string' && line.includes('Awesome! You sent')) {
        throw new Error('Teams refused the message');
      }
      return undefined;
    });
    await bot.run(mock.context);
    await bot.settleBackgroundWork();

    expect(payZap).toHaveBeenCalledTimes(1);
    expect(notified().map(({ recipient }) => recipient.displayName)).toEqual([
      'Bob',
    ]);
    await expect(ledgerEntry('card-r7-success-line')).resolves.toMatchObject({
      state: 'paid',
    });
    expect(replies(mock)).not.toContain('Something went wrong');
  });

  test('the card stays when a selected recipient was released by another turn', async () => {
    const bot = new TeamsBot();
    const ledger = testLedger();
    const bobKey = keyOf('card-r6-released');
    // Another turn holds Bob when this one reads the card.
    await ledger.tryAcquire(bobKey);

    let release: (hash: string) => void = () => undefined;
    const held = new Promise<string>(resolve => {
      release = resolve;
    });
    let arrived: () => void = () => undefined;
    const arrival = new Promise<void>(resolve => {
      arrived = resolve;
    });
    jest.mocked(payZap).mockImplementation(() => {
      arrived();
      return held;
    });
    const mock = submit('card-r6-released', {
      zapReceiverId: 'recipient-1,recipient-2',
    });
    const turn = bot.run(mock.context);
    try {
      await within(arrival, "Carol's payment to reach the portal");
      // That turn ends without paying Bob and frees his slot.
      await ledger.releaseIfProcessing(bobKey);
    } finally {
      release('hash-carol');
      await joinTurn(turn);
    }
    await turn;

    expect(payZap).toHaveBeenCalledTimes(1);
    expect(mock.updateActivity).not.toHaveBeenCalled();
    expect(cardSent(mock)).toContain('Carol');
  });

  const withoutWallet = (mock: MockContext): MockContext => {
    (mock.context.turnState as Map<unknown, unknown>).set('user', {
      id: 'user-1',
      displayName: 'Alice',
      aadObjectId: 'user-1',
      canReceive: false,
      allowanceWallet: null,
    });
    return mock;
  };

  test('a sender whose Allowance wallet was unlinked can still ask again', async () => {
    const bot = new TeamsBot();
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'));
    await bot.run(submit('card-b4-reask').context);
    const first = jest.mocked(payZap).mock.calls[0][0];

    const again = withoutWallet(submit('card-b4-reask'));
    await bot.run(again.context);
    expect(payZap).toHaveBeenCalledTimes(2);
    expect(jest.mocked(payZap).mock.calls[1][0]).toEqual(first);
    expect(replies(again)).toContain('Awesome! You sent 10');
  });

  test('a sender without an Allowance wallet is refused new payments', async () => {
    const mock = withoutWallet(submit('card-b4-new'));
    await new TeamsBot().run(mock.context);
    expect(payZap).not.toHaveBeenCalled();
    expect(mock.sendActivity).toHaveBeenCalledWith(
      "D'oh! Your Allowance wallet has not been set up yet. Ask a Zaplie admin to set it up, then try again.",
    );
  });

  test('an expired card with a payment still to check does not say nothing was sent', async () => {
    const bot = new TeamsBot();
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'));
    await bot.run(submit('card-b5-expired').context);
    const at = (await ledgerEntry('card-b5-expired'))!.at;

    jest.spyOn(Date, 'now').mockReturnValue(at + REASK_WINDOW_MS + 1);
    const late = submit('card-b5-expired', {
      zapReceiverId: 'recipient-1,recipient-2',
    });
    await bot.run(late.context);
    expect(payZap).toHaveBeenCalledTimes(1);
    expect(replies(late)).not.toContain('nothing was sent. Start a new zap');
    expect(replies(late)).toContain('no new zaps were sent');
  });

  test('an expired card pressed for someone else does not say nothing was sent', async () => {
    const bot = new TeamsBot();
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'));
    // Bob is left unknown.
    await bot.run(submit('card-r8-other').context);
    const at = (await ledgerEntry('card-r8-other'))!.at;

    // Pressed again a day later for Carol only: the bot cannot see Bob's entry.
    jest.spyOn(Date, 'now').mockReturnValue(at + REASK_WINDOW_MS + 1);
    const late = submit('card-r8-other', {
      zapReceiverId: 'recipient-2',
      issuedAt: at,
    });
    await bot.run(late.context);
    expect(payZap).toHaveBeenCalledTimes(1);
    expect(replies(late)).not.toContain('so nothing was sent');
    expect(replies(late)).toContain('no new zaps were sent');
    await expect(ledgerEntry('card-r8-other')).resolves.toMatchObject({
      state: 'unknown',
    });
  });

  test('a refusal after a recovered payment is about the rest of the card', async () => {
    const bot = new TeamsBot();
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'));
    await bot.run(submit('card-b5-rest').context);

    const again = submit('card-b5-rest', {
      zapReceiverId: 'recipient-1,recipient-2',
      zapMessage: 'x'.repeat(MAX_ZAP_MEMO_LENGTH + 1),
    });
    await bot.run(again.context);
    expect(payZap).toHaveBeenCalledTimes(2);
    const text = replies(again);
    expect(text).toContain('Awesome! You sent 10');
    expect(text).toContain('For the rest of this card:');
    expect(text).not.toContain("D'oh!");
  });

  test('the receipt is sent even when the balance cannot be read after a paid zap', async () => {
    const bot = new TeamsBot();
    // Read once to check the amount, then again for the receipt.
    jest
      .mocked(getBalances)
      .mockResolvedValueOnce({ allowanceSats: 1000, budgetRemainingSats: null })
      .mockRejectedValue(new Error('balance read failed'));
    const mock = submit('card-b6-balance');
    await bot.run(mock.context);
    expect(payZap).toHaveBeenCalledTimes(1);
    expect(mock.updateActivity).toHaveBeenCalledTimes(1);
    const receipt = JSON.stringify(mock.updateActivity.mock.calls[0][0]);
    expect(receipt).toContain('Bob');
    expect(receipt).not.toContain('Remaining');
    expect(replies(mock)).toContain('Awesome! You sent 10');
  });

  test('a card stamped more than 24 hours ago pays nobody new, with or without a record', async () => {
    const mock = submit('card-b9-old', {
      issuedAt: Date.now() - 25 * HOUR_MS,
    });
    await new TeamsBot().run(mock.context);
    expect(payZap).not.toHaveBeenCalled();
    expect(mock.sendActivity).toHaveBeenCalledWith(
      "D'oh! This zap card has expired (it is more than 24 hours old), so no new zaps were sent from it. Start a new zap, unless an earlier payment from this card still needs checking: for that one, ask a Zaplie admin.",
    );
    await expect(ledgerEntry('card-b9-old')).resolves.toBeUndefined();

    const fresh = submit('card-b9-fresh', {
      issuedAt: Date.now() - 23 * HOUR_MS,
    });
    await new TeamsBot().run(fresh.context);
    expect(payZap).toHaveBeenCalledTimes(1);
    expect(replies(fresh)).toContain('Awesome! You sent 10');
  });

  test('an unconfirmed zap is asked about again for 24 hours only', async () => {
    const bot = new TeamsBot();
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'))
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'))
      .mockResolvedValueOnce('hash-inside');
    await bot.run(submit('card-w2-late').context);
    await bot.run(submit('card-w2-inside').context);
    // The window counts from the stored record's time.
    const lateAt = (await ledgerEntry('card-w2-late'))!.at;
    const insideAt = (await ledgerEntry('card-w2-inside'))!.at;

    const clock = jest.spyOn(Date, 'now');
    clock.mockReturnValue(lateAt + REASK_WINDOW_MS + 1);
    const late = submit('card-w2-late');
    await bot.run(late.context);
    expect(payZap).toHaveBeenCalledTimes(2);
    expect(late.sendActivity).toHaveBeenCalledWith(
      'One or more payments from this zap still need checking, so nothing was retried.',
    );
    await expect(ledgerEntry('card-w2-late')).resolves.toMatchObject({
      state: 'unknown',
    });

    clock.mockReturnValue(insideAt + REASK_WINDOW_MS - 1000);
    const inside = submit('card-w2-inside');
    await bot.run(inside.context);
    expect(payZap).toHaveBeenCalledTimes(3);
    expect(replies(inside)).toContain('Awesome! You sent 10');
  });

  test('a partly paid card older than 24 hours pays nobody new', async () => {
    const bot = new TeamsBot();
    jest
      .mocked(getPerson)
      .mockImplementation(async (id: string) =>
        id === 'recipient-2' ? { ...carol, canReceive: false } : receiver,
      );
    jest.mocked(payZap).mockResolvedValue('hash-bob');
    await bot.run(
      submit('card-w2-expired', { zapReceiverId: 'recipient-1,recipient-2' })
        .context,
    );
    expect(payZap).toHaveBeenCalledTimes(1);
    const paidAt = (await ledgerEntry('card-w2-expired'))!.at;

    // Carol can receive now, but the card is more than a day old.
    jest
      .mocked(getPerson)
      .mockImplementation(async (id: string) =>
        id === 'recipient-2' ? carol : receiver,
      );
    jest.spyOn(Date, 'now').mockReturnValue(paidAt + REASK_WINDOW_MS + 1);
    const late = submit('card-w2-expired', {
      zapReceiverId: 'recipient-1,recipient-2',
    });
    await bot.run(late.context);
    expect(payZap).toHaveBeenCalledTimes(1);
    expect(late.sendActivity).toHaveBeenCalledWith(
      "D'oh! This zap card has expired (it is more than 24 hours old), so no new zaps were sent from it. Start a new zap, unless an earlier payment from this card still needs checking: for that one, ask a Zaplie admin.",
    );
  });

  test('a partly paid card inside 24 hours still pays the rest', async () => {
    const bot = new TeamsBot();
    jest
      .mocked(getPerson)
      .mockImplementation(async (id: string) =>
        id === 'recipient-2' ? { ...carol, canReceive: false } : receiver,
      );
    jest.mocked(payZap).mockResolvedValue('hash-ok');
    const realNow = Date.now();
    await bot.run(
      submit('card-w2-fresh', { zapReceiverId: 'recipient-1,recipient-2' })
        .context,
    );
    jest
      .mocked(getPerson)
      .mockImplementation(async (id: string) =>
        id === 'recipient-2' ? carol : receiver,
      );
    jest.spyOn(Date, 'now').mockReturnValue(realNow + 23 * HOUR_MS);
    await bot.run(
      submit('card-w2-fresh', { zapReceiverId: 'recipient-1,recipient-2' })
        .context,
    );
    expect(payZap).toHaveBeenCalledTimes(2);
    expect(jest.mocked(payZap).mock.calls[1][0].recipientOid).toBe(
      'recipient-2',
    );
  });

  test('a submitter without an id is refused before anything is paid', async () => {
    const mock = submit('card-w2-noid');
    (mock.context.turnState as Map<unknown, unknown>).set('user', {
      displayName: 'Alice',
      aadObjectId: 'user-1',
      canReceive: false,
      allowanceWallet: { id: 'w-alice-allow' },
    });
    await new TeamsBot().run(mock.context);
    expect(mock.sendActivity).toHaveBeenCalledWith(
      "D'oh! Could not verify your sender identity, so no zaps were sent.",
    );
    expect(payZap).not.toHaveBeenCalled();
  });
});
