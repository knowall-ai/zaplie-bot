// teamsBot.reaskClaim.test.ts
//
// Two bot processes (the old and new process of a deploy, or a scale-out)
// share one ledger file: only one of them re-asks the same unknown zap
// (https://github.com/knowall-ai/zaplie-bot/issues/623). Each TeamsBot here
// has its own ZapLedger on the same data directory, as two processes would.
// Same harness as teamsBot.reask.test.ts: the external services are mocked
// and the bot runs through its public run() entry point.

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TurnContext } from 'botbuilder';
import {
  getBalances,
  getPerson,
  payZap,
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
const previousDataDir = process.env.ZAPLIE_DATA_DIR;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaplie-test-claim-'));
process.env.ZAPLIE_DATA_DIR = dataDir;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { TeamsBot } = require('./teamsBot') as typeof import('./teamsBot');

afterAll(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  if (previousDataDir === undefined) delete process.env.ZAPLIE_DATA_DIR;
  else process.env.ZAPLIE_DATA_DIR = previousDataDir;
});

type MockContext = { context: TurnContext; sendActivity: jest.Mock };

const submit = (cardId: string): MockContext => {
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
      replyToId: cardId,
      value: {
        action: 'submitZaps',
        zapReceiverId: 'recipient-1',
        zapMessage: 'thanks!',
        zapAmount: '10',
      },
    },
    turnState: new Map<unknown, unknown>([
      [
        'user',
        {
          id: 'user-1',
          displayName: 'Alice',
          aadObjectId: 'user-1',
          canReceive: false,
          allowanceWallet: { id: 'w-alice-allow' },
        },
      ],
    ]),
    sendActivity,
    updateActivity: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  } as unknown as TurnContext;
  return { context, sendActivity };
};

describe('TeamsBot re-ask claim across processes', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.mocked(getPerson).mockResolvedValue({
      id: 'recipient-1',
      displayName: 'Bob',
      profileImg: '',
      aadObjectId: 'recipient-1',
      email: 'bob@example.test',
      canReceive: true,
      allowanceWallet: null,
    });
    jest
      .mocked(getBalances)
      .mockResolvedValue({ allowanceSats: 1000, budgetRemainingSats: null });
    jest.mocked(payZap).mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('two bot processes resubmitting one card re-ask the unknown zap once', async () => {
    // The first submit leaves the zap unknown.
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'));
    await new TeamsBot().run(submit('card-623').context);
    expect(payZap).toHaveBeenCalledTimes(1);

    // The first re-ask waits at the portal until the second process's turn is
    // over; any other request is answered at once.
    let reached: () => void = () => undefined;
    const atPortal = new Promise<void>(resolve => {
      reached = resolve;
    });
    let answer: (hash: string) => void = () => undefined;
    jest
      .mocked(payZap)
      .mockImplementationOnce(
        () =>
          new Promise<string>(resolve => {
            answer = resolve;
            reached();
          }),
      )
      .mockResolvedValue('hash-1');

    const firstTurn = submit('card-623');
    const first = new TeamsBot().run(firstTurn.context);
    await atPortal;
    const secondTurn = submit('card-623');
    await new TeamsBot().run(secondTurn.context);
    answer('hash-1');
    await first;

    expect(payZap).toHaveBeenCalledTimes(2);
    expect(firstTurn.sendActivity).toHaveBeenCalledWith(
      expect.stringContaining('Awesome! You sent 10'),
    );
    expect(secondTurn.sendActivity).not.toHaveBeenCalledWith(
      expect.stringContaining('Awesome! You sent 10'),
    );
  });

  test('a re-ask that ends still unknown releases its claim, so the next resubmit asks again', async () => {
    // The first submit and the first re-ask both leave the zap unknown.
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'))
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'))
      .mockResolvedValue('hash-1');
    const bot = new TeamsBot();
    await bot.run(submit('card-623-twice').context);
    await bot.run(submit('card-623-twice').context);
    expect(payZap).toHaveBeenCalledTimes(2);

    // Straight after, within the claim TTL: a claim left behind would
    // refuse this one.
    const again = submit('card-623-twice');
    await bot.run(again.context);
    expect(payZap).toHaveBeenCalledTimes(3);
    expect(again.sendActivity).toHaveBeenCalledWith(
      expect.stringContaining('Awesome! You sent 10'),
    );
  });
});
