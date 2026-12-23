// teamsBot.reaskWording.test.ts
//
// What the bot says, and whom it notifies, after a re-ask of a zap an earlier
// submit left unknown: an expired card, a closed re-ask window, a re-ask that
// never reached the portal, a total across payments, and a recipient whose
// lookup failed. Same harness as teamsBot.reask.test.ts.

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
import { notifyZapRecipients } from './services/recipientNotifier';
import {
  REASK_WINDOW_MS,
  ZapLedger,
  ZapLedgerError,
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
// One fresh directory for the whole file, so a resubmission meets the durable
// state an earlier submit left, and nothing outlives the run.
const previousDataDir = process.env.ZAPLIE_DATA_DIR;
const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), 'zaplie-test-reask-wording-'),
);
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

describe('TeamsBot: wording and notification after a re-ask', () => {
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

  test('a re-ask answered not_paid on an expired card says to start a new zap, not to submit it again', async () => {
    const bot = new TeamsBot();
    // Issued 23 hours ago: the first press is in time, the re-ask is not.
    const issuedAt = Date.now() - 23 * HOUR_MS;
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'))
      .mockRejectedValueOnce(new PaymentNotSentError('budget used up'));
    await bot.run(submit('card-588-old-release', { issuedAt }).context);
    const recordedAt = (await ledgerEntry('card-588-old-release'))!.at;

    jest.spyOn(Date, 'now').mockReturnValue(recordedAt + 2 * HOUR_MS);
    const again = submit('card-588-old-release', { issuedAt });
    await bot.run(again.context);
    expect(payZap).toHaveBeenCalledTimes(2);
    expect(replies(again)).toContain(
      'Not sent: Bob. This card is more than 24 hours old, so start a new zap for this person.',
    );
    expect(replies(again)).not.toContain('submit the card again');
  });

  test('two recipients released on an expired card get the plural, in English and Spanish', async () => {
    for (const [cardId, locale, line] of [
      [
        'card-625-plural-en',
        'en-US',
        'Not sent: Bob, Carol. This card is more than 24 hours old, so start a new zap for these people.',
      ],
      [
        'card-625-plural-es',
        'es-ES',
        'No se envió: Bob, Carol. Esta tarjeta tiene más de 24 horas, así que empieza un zap nuevo para estas personas.',
      ],
    ]) {
      const bot = new TeamsBot();
      const issuedAt = Date.now() - 23 * HOUR_MS;
      const both = { issuedAt, zapReceiverId: 'recipient-1,recipient-2' };
      jest
        .mocked(payZap)
        .mockReset()
        .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'))
        .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'))
        .mockRejectedValueOnce(new PaymentNotSentError('budget used up'))
        .mockRejectedValueOnce(new PaymentNotSentError('budget used up'));
      await bot.run(submit(cardId, both, { locale }).context);
      const recordedAt = (await ledgerEntry(cardId))!.at;

      const clock = jest
        .spyOn(Date, 'now')
        .mockReturnValue(recordedAt + 2 * HOUR_MS);
      const again = submit(cardId, both, { locale });
      await bot.run(again.context);
      clock.mockRestore();
      expect(payZap).toHaveBeenCalledTimes(4);
      expect(replies(again)).toContain(line);
    }
  });

  test('one recipient released on an expired card gets the singular in Spanish', async () => {
    const bot = new TeamsBot();
    const issuedAt = Date.now() - 23 * HOUR_MS;
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'))
      .mockRejectedValueOnce(new PaymentNotSentError('budget used up'));
    await bot.run(
      submit('card-625-one-es', { issuedAt }, { locale: 'es-ES' }).context,
    );
    const recordedAt = (await ledgerEntry('card-625-one-es'))!.at;

    jest.spyOn(Date, 'now').mockReturnValue(recordedAt + 2 * HOUR_MS);
    const again = submit('card-625-one-es', { issuedAt }, { locale: 'es-ES' });
    await bot.run(again.context);
    expect(replies(again)).toContain(
      'No se envió: Bob. Esta tarjeta tiene más de 24 horas, así que empieza un zap nuevo para esta persona.',
    );
  });

  test('the expiry line counts a recipient the re-ask released as resolved', async () => {
    const bot = new TeamsBot();
    const issuedAt = Date.now() - 23 * HOUR_MS;
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'))
      .mockRejectedValueOnce(new PaymentNotSentError('budget used up'));
    await bot.run(submit('card-588-old-mixed', { issuedAt }).context);
    const recordedAt = (await ledgerEntry('card-588-old-mixed'))!.at;

    jest.spyOn(Date, 'now').mockReturnValue(recordedAt + 2 * HOUR_MS);
    const again = submit('card-588-old-mixed', {
      issuedAt,
      zapReceiverId: 'recipient-1,recipient-2',
    });
    await bot.run(again.context);
    expect(payZap).toHaveBeenCalledTimes(2);
    // Bob was released, so nothing on the card still needs checking.
    expect(replies(again)).toContain(
      'This zap card has expired (it is more than 24 hours old)',
    );
    expect(replies(again)).not.toContain(
      'Do not zap again for a payment that still needs checking',
    );
  });

  test('a re-ask still unknown when its window has closed does not offer another try', async () => {
    const bot = new TeamsBot();
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'));
    await bot.run(submit('card-588-window').context);
    const recordedAt = (await ledgerEntry('card-588-window'))!.at;

    const clock = jest.spyOn(Date, 'now');
    clock.mockReturnValue(recordedAt + REASK_WINDOW_MS - 1000);
    jest.mocked(payZap).mockImplementationOnce(async () => {
      // The portal answers after the window closed.
      clock.mockReturnValue(recordedAt + REASK_WINDOW_MS + 1000);
      throw new PaymentOutcomeUncertainError('still none');
    });
    const again = submit('card-588-window');
    await bot.run(again.context);
    expect(payZap).toHaveBeenCalledTimes(2);
    expect(again.sendActivity).toHaveBeenCalledWith(
      'I asked again and still could not confirm: Bob. Nothing was sent a second time. Ask a Zaplie admin to check it.',
    );
  });

  test('a re-ask that never reached the portal because the ledger could not be read says so', async () => {
    const bot = new TeamsBot();
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'));
    await bot.run(submit('card-588-ledger').context);

    jest
      .spyOn(ZapLedger.prototype, 'claimReask')
      .mockRejectedValueOnce(new ZapLedgerError('Zap ledger read failed'));
    const again = submit('card-588-ledger');
    await bot.run(again.context);
    expect(payZap).toHaveBeenCalledTimes(1);
    expect(again.sendActivity).toHaveBeenCalledWith(
      'I could not ask again about: Bob. Nothing was sent a second time. Try the card again later, or ask a Zaplie admin.',
    );
  });

  test('a recovered payment and a new one are reported as a total across both', async () => {
    const bot = new TeamsBot();
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'))
      .mockResolvedValueOnce('hash-bob')
      .mockResolvedValueOnce('hash-carol');
    await bot.run(submit('card-588-total').context);
    const again = submit('card-588-total', {
      zapReceiverId: 'recipient-1,recipient-2',
      zapAmount: '50',
    });
    await bot.run(again.context);
    expect(replies(again)).toContain(
      'Awesome! You sent 60 Sats in total across 2 zaps!',
    );
    expect(replies(again)).not.toContain('to your colleague');
  });

  test('a recipient whose lookup failed during the re-ask is still notified', async () => {
    const bot = new TeamsBot();
    jest
      .mocked(payZap)
      .mockRejectedValueOnce(new PaymentOutcomeUncertainError('no answer'))
      .mockResolvedValueOnce('hash-bob');
    await bot.run(submit('card-588-notify').context);

    jest
      .mocked(getPerson)
      .mockRejectedValueOnce(new Error('directory timed out'));
    const again = submit('card-588-notify');
    await bot.run(again.context);
    await bot.settleBackgroundWork();
    expect(replies(again)).toContain('Awesome! You sent 10');
    expect(notified().map(({ recipient }) => recipient.displayName)).toEqual([
      'Bob',
    ]);
  });
});
