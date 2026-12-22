// teamsBot.card.test.ts
//
// A zap card stays in place while any of its records is unsettled, including
// a recipient the sender left out of a later submit (issue 575): that
// recipient's re-ask lives on the card. Same harness as teamsBot.test.ts: the
// external services are mocked and the bot runs through its public run()
// entry point.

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
import { ZapLedger, ZapLedgerError, zapKey } from './services/zapLedger';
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
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaplie-test-card-'));
process.env.ZAPLIE_DATA_DIR = dataDir;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { TeamsBot } = require('./teamsBot') as typeof import('./teamsBot');

afterAll(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  if (previousDataDir === undefined) delete process.env.ZAPLIE_DATA_DIR;
  else process.env.ZAPLIE_DATA_DIR = previousDataDir;
});

const person = (id: string, displayName: string): User => ({
  id,
  displayName,
  profileImg: '',
  aadObjectId: id,
  email: `${id}@example.test`,
  canReceive: true,
  allowanceWallet: null,
});
const bob = person('recipient-1', 'Bob');
const carol = person('recipient-2', 'Carol');

const ledgerEntry = (cardId: string, recipientId: string) =>
  new ZapLedger({ storePath: path.join(dataDir, 'bot-zap-ledger.json') }).get(
    zapKey({
      tenantId: 'tenant-1',
      conversationId: 'conv-1',
      cardId,
      recipientId,
      action: 'submitZaps',
    }),
  );

const submit = (cardId: string, zapReceiverId: string) => {
  const sendActivity = jest
    .fn<(line: unknown) => Promise<void>>()
    .mockResolvedValue(undefined);
  const updateActivity = jest
    .fn<() => Promise<void>>()
    .mockResolvedValue(undefined);
  const turnState = new Map<unknown, unknown>([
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
  ]);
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
        zapReceiverId,
        zapMessage: 'thanks!',
        zapAmount: '10',
      },
    },
    turnState,
    sendActivity,
    updateActivity,
  } as unknown as TurnContext;
  const cardSent = () =>
    sendActivity.mock.calls
      .map(([line]) => line)
      .filter(line => typeof line !== 'string')
      .map(line => JSON.stringify(line))[0];
  return { context, updateActivity, cardSent };
};

describe('a zap card and its unsettled records', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest
      .mocked(getPerson)
      .mockImplementation(async (id: string) =>
        id === 'recipient-2' ? carol : bob,
      );
    jest
      .mocked(getBalances)
      .mockResolvedValue({ allowanceSats: 1000, budgetRemainingSats: null });
    jest.mocked(payZap).mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('the card keeps its re-ask for a recipient left out of a later submit', async () => {
    const bot = new TeamsBot();
    // Bob's payment ends unknown; Carol was not selected.
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'))
      .mockResolvedValueOnce('hash-carol');
    await bot.run(submit('card-575', 'recipient-1').context);
    // The sender resubmits with only Carol selected, and she is paid.
    const again = submit('card-575', 'recipient-2');
    await bot.run(again.context);
    expect(payZap).toHaveBeenCalledTimes(2);
    expect(jest.mocked(payZap).mock.calls[1][0].recipientOid).toBe(
      'recipient-2',
    );
    // Bob is still unknown, so the card (and its re-ask for him) stays; the
    // receipt for Carol is a new message.
    expect(again.updateActivity).not.toHaveBeenCalled();
    expect(again.cardSent()).toContain('Carol');
    await expect(ledgerEntry('card-575', 'recipient-1')).resolves.toMatchObject(
      { state: 'unknown' },
    );
  });

  test('a card whose every record is paid still becomes the receipt', async () => {
    jest.mocked(payZap).mockResolvedValue('hash-paid');
    const mock = submit('card-575-all-paid', 'recipient-1,recipient-2');
    await new TeamsBot().run(mock.context);
    expect(payZap).toHaveBeenCalledTimes(2);
    expect(mock.updateActivity).toHaveBeenCalledTimes(1);
  });

  // The payments are recorded before the receipt is built; a ledger that
  // cannot be read at that point keeps the card (its re-asks may still be
  // needed) and never costs the sender the receipt.
  for (const failing of ['getMany', 'hasUnsettledOnCard', 'both'] as const) {
    test(`an unreadable ledger at receipt time (${failing}) keeps the card and still sends the receipt`, async () => {
      const bot = new TeamsBot();
      const ledger = (bot as unknown as { zapLedger: ZapLedger }).zapLedger;
      // Armed once both payments are made: before that the ledger works.
      let paid = 0;
      jest.mocked(payZap).mockImplementation(async () => {
        paid += 1;
        return `hash-${paid}`;
      });
      const realGetMany = ledger.getMany.bind(ledger);
      if (failing !== 'hasUnsettledOnCard') {
        jest
          .spyOn(ledger, 'getMany')
          .mockImplementation(async (keys: string[]) => {
            if (paid >= 2) throw new ZapLedgerError('unreadable');
            return realGetMany(keys);
          });
      }
      if (failing !== 'getMany') {
        jest
          .spyOn(ledger, 'hasUnsettledOnCard')
          .mockRejectedValue(new ZapLedgerError('unreadable'));
      }
      const mock = submit(
        `card-575-unreadable-${failing}`,
        'recipient-1,recipient-2',
      );
      await bot.run(mock.context);
      expect(payZap).toHaveBeenCalledTimes(2);
      expect(mock.updateActivity).not.toHaveBeenCalled();
      const receipt = mock.cardSent();
      expect(receipt).toContain('Bob');
      expect(receipt).toContain('Carol');
      expect(console.error).toHaveBeenCalledWith(
        'The ledger could not be read for the receipt; the card is kept.',
        expect.any(ZapLedgerError),
      );
    });
  }
});
