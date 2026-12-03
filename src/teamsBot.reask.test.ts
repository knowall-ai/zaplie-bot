// teamsBot.reask.test.ts
//
// The submit handler's recipient ids, memo limit, failure language and the
// re-ask of a zap an earlier submit left unknown. Same harness as
// teamsBot.test.ts: the external services are mocked and the bot runs through
// its public run() entry point.

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from '@jest/globals';
import * as os from 'os';
import * as path from 'path';
import { TurnContext } from 'botbuilder';
import {
  getBalances,
  getPerson,
  payZap,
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

process.env.LNBITS_POINTS_LABEL = process.env.LNBITS_POINTS_LABEL || 'Sats';
process.env.BOT_ID = process.env.BOT_ID || 'bot-app-id';
// Per worker: sibling suites set and then delete their own data directory.
process.env.ZAPLIE_DATA_DIR = path.join(
  os.tmpdir(),
  `zaplie-test-reask-ledger-${process.pid}`,
);
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { TeamsBot } = require('./teamsBot') as typeof import('./teamsBot');

type MockContext = {
  context: TurnContext;
  sendActivity: jest.Mock;
};

const makeContext = (activity: Record<string, unknown>): MockContext => {
  const sendActivity = jest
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
    updateActivity: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  } as unknown as TurnContext;
  return { context, sendActivity };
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

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.mocked(getPerson).mockResolvedValue(receiver);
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

  test('a memo over 500 characters refuses the whole card before anything is recorded', async () => {
    const mock = submit('card-w1-memo', { zapMessage: 'x'.repeat(501) });
    await new TeamsBot().run(mock.context);
    expect(mock.sendActivity).toHaveBeenCalledWith(
      "D'oh! Your message is longer than 500 characters, so no zaps were sent. Shorten it and try again.",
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

  test('a re-ask that stays uncertain keeps the entry and says it still needs checking', async () => {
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
      'One or more payments from this zap still need checking, so nothing was retried.',
    );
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
  });
});
