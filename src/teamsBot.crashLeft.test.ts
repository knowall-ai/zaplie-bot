// teamsBot.crashLeft.test.ts
//
// A zap the bot stopped in the middle of (a restart, a deploy, an
// out-of-memory kill between writing `processing` and recording the portal's
// answer) is re-asked when the sender resubmits the card, like an `unknown`
// one (https://github.com/knowall-ai/zaplie-bot/issues/571). Same harness as
// teamsBot.reask.test.ts: the external services are mocked and the bot runs
// through its public run() entry point.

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
import {
  ORPHANED_PROCESSING_AGE_MS,
  REASK_WINDOW_MS,
  ZapLedger,
  zapCardKey,
  zapKey,
} from './services/zapLedger';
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
jest.mock('./services/recipientNotifier', () => ({
  notifyZapRecipients: jest.fn(async () => []),
}));

process.env.LNBITS_POINTS_LABEL = process.env.LNBITS_POINTS_LABEL || 'Sats';
process.env.BOT_ID = process.env.BOT_ID || 'bot-app-id';
const previousDataDir = process.env.ZAPLIE_DATA_DIR;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaplie-test-crash-'));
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

type MockContext = { context: TurnContext; sendActivity: jest.Mock };

describe('TeamsBot re-asks a zap a crash left processing', () => {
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
  ): MockContext => {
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
          ...value,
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
      updateActivity: jest
        .fn<() => Promise<void>>()
        .mockResolvedValue(undefined),
    } as unknown as TurnContext;
    return { context, sendActivity };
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

  // Seeded as the crash leaves it: a `processing` record with its request, written
  // `ageMs` ago, and no turn holding it.
  const crashLeft = async (
    cardId: string,
    ageMs: number,
    request:
      | { amountSats: number; memo: string; senderDigest: string }
      // null: a record written before `processing` kept its request.
      | null = {
      amountSats: 10,
      memo: 'thanks!',
      senderDigest: createHash('sha256').update('user-1').digest('hex'),
    },
  ) => {
    const ledger = new ZapLedger({
      storePath: path.join(dataDir, 'bot-zap-ledger.json'),
      now: () => Date.now() - ageMs,
    });
    const entryKey = zapKey({
      tenantId: 'tenant-1',
      conversationId: 'conv-1',
      cardId,
      recipientId: 'recipient-1',
      action: 'submitZaps',
    });
    const card = zapCardKey({
      tenantId: 'tenant-1',
      conversationId: 'conv-1',
      cardId,
      action: 'submitZaps',
    });
    await expect(
      ledger.tryAcquire(entryKey, card, request ?? undefined),
    ).resolves.toBe(true);
    return createHash('sha256').update(entryKey).digest('hex');
  };
  const crashAge = ORPHANED_PROCESSING_AGE_MS + 60 * 1000;

  test('a record a crash left processing is re-asked with its request and key, and recorded paid', async () => {
    const idempotencyKey = await crashLeft('card-571-paid', crashAge);
    const again = submit('card-571-paid', {
      zapAmount: '50',
      zapMessage: 'other text',
    });
    await new TeamsBot().run(again.context);
    expect(payZap).toHaveBeenCalledTimes(1);
    expect(jest.mocked(payZap).mock.calls[0][0]).toEqual({
      senderOid: 'user-1',
      recipientOid: 'recipient-1',
      amountSats: 10,
      memo: 'thanks!',
      idempotencyKey,
    });
    expect(again.sendActivity).toHaveBeenCalledWith(
      expect.stringContaining('Awesome! You sent 10'),
    );
    await expect(ledgerEntry('card-571-paid')).resolves.toMatchObject({
      state: 'paid',
      paymentHash: 'hash-1',
    });
  });

  test('a crash-left record the portal answers not_paid is released for a new submit', async () => {
    await crashLeft('card-571-released', crashAge);
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentNotSentError('Not paid.'));
    const again = submit('card-571-released');
    await new TeamsBot().run(again.context);
    expect(again.sendActivity).toHaveBeenCalledWith(
      expect.stringContaining('Not sent, submit the card again: Bob'),
    );
    await expect(ledgerEntry('card-571-released')).resolves.toBeUndefined();
    await new TeamsBot().run(submit('card-571-released').context);
    expect(payZap).toHaveBeenCalledTimes(2);
  });

  test('a crash-left record whose re-ask stays uncertain is kept unknown, with its request', async () => {
    await crashLeft('card-571-still', crashAge);
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'));
    await new TeamsBot().run(submit('card-571-still').context);
    expect(payZap).toHaveBeenCalledTimes(1);
    await expect(ledgerEntry('card-571-still')).resolves.toMatchObject({
      state: 'unknown',
      request: { amountSats: 10, memo: 'thanks!' },
    });
  });

  test('a processing record younger than the orphan age is a live payment: never re-asked', async () => {
    await crashLeft('card-571-live', ORPHANED_PROCESSING_AGE_MS - 60 * 1000);
    const again = submit('card-571-live');
    await new TeamsBot().run(again.context);
    expect(payZap).not.toHaveBeenCalled();
    expect(again.sendActivity).toHaveBeenCalledWith(
      'One or more payments from this zap still need checking, so nothing was retried.',
    );
    await expect(ledgerEntry('card-571-live')).resolves.toMatchObject({
      state: 'processing',
    });
  });

  test('a crash-left record on a card past its lifetime is never re-asked: the portal may never have seen it', async () => {
    // Written a minute before the card expired, then the bot stopped before
    // it reached the portal: a re-ask now could be the first payment, on a
    // card that pays nobody new.
    await crashLeft('card-571-expired', crashAge);
    const again = submit('card-571-expired', {
      issuedAt: Date.now() - REASK_WINDOW_MS - 60 * 1000,
    });
    await new TeamsBot().run(again.context);
    expect(payZap).not.toHaveBeenCalled();
    await expect(ledgerEntry('card-571-expired')).resolves.toMatchObject({
      state: 'processing',
    });
  });

  test('a crash-left record without a request, or past the window, or of another sender, stays for an admin', async () => {
    await crashLeft('card-571-norequest', crashAge, null);
    await crashLeft('card-571-old', REASK_WINDOW_MS + HOUR_MS);
    await crashLeft('card-571-other', crashAge, {
      amountSats: 10,
      memo: 'thanks!',
      senderDigest: createHash('sha256').update('user-2').digest('hex'),
    });
    for (const cardId of [
      'card-571-norequest',
      'card-571-old',
      'card-571-other',
    ]) {
      await new TeamsBot().run(submit(cardId).context);
      await expect(ledgerEntry(cardId)).resolves.toMatchObject({
        state: 'processing',
      });
    }
    expect(payZap).not.toHaveBeenCalled();
  });
});
