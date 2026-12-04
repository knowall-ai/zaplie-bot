// sendZapCommand.test.ts
//
// Covers the command's error hygiene: LNbits failures carry wallet ids and
// configuration names, so they belong in the logs and never in the chat.
// Also covers the receipt card builder: shape, key/value fields and the
// regression where a ColumnSet was nested inside another ColumnSet's columns
// array (invalid Adaptive Card JSON). The last block pins the payment
// metadata SendZap hands to LNbits: a projection of each wallet, never the
// wallet object with its keys.

import { afterEach, describe, expect, jest, test } from '@jest/globals';
import type { TurnContext } from 'botbuilder';
import {
  SendZap,
  PaymentOutcomeUnknownError,
  SendZapCommand,
  buildZapReceiptCard,
  zapAmountInput,
  zapAmountRegex,
} from './sendZapCommand';
import { MAX_ZAP_SATS } from './zapBudget';
import {
  getBalances,
  listPeople,
  payZap,
  PaymentNotSentError,
  PaymentOutcomeUncertainError,
} from '../services/peopleDirectory';
import { GENERIC_ERROR_MESSAGE } from '../messages';
import { UserService } from '../services/userService';
import { parseSatsAmount } from '../utils/satsAmount';

jest.mock('../services/peopleDirectory', () => {
  const actual = jest.requireActual<
    typeof import('../services/peopleDirectory')
  >('../services/peopleDirectory');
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

// A sender with an Allowance wallet unless a test sets its own: without one
// the command answers allowanceNotReady before building a card.
const makeContext = () => {
  const sendActivity = jest
    .fn<() => Promise<void>>()
    .mockResolvedValue(undefined);
  const turnState = new Map<unknown, unknown>([
    [
      'user',
      {
        id: 'sender-default',
        aadObjectId: 'sender-default',
        displayName: 'Sender',
        canReceive: true,
        allowanceWallet: { id: 'w-default', inkey: 'in', adminkey: 'ad' },
      },
    ],
  ]);
  return {
    sendActivity,
    context: {
      turnState,
      sendActivity,
    } as unknown as TurnContext,
  };
};

type CardElement = {
  type?: string;
  text?: string;
  columns?: CardElement[];
  items?: CardElement[];
  body?: CardElement[];
};

// Depth-first walk over every element of the card body.
const walk = (element: CardElement, visit: (el: CardElement) => void): void => {
  visit(element);
  for (const child of [
    ...(element.body ?? []),
    ...(element.columns ?? []),
    ...(element.items ?? []),
  ]) {
    walk(child, visit);
  }
};

const allText = (card: CardElement): string => {
  const texts: string[] = [];
  walk(card, el => {
    if (typeof el.text === 'string') {
      texts.push(el.text);
    }
  });
  return texts.join('\n');
};

// Someone the sender can pick: with nobody to pick the command sends no card.
const RECEIVER: User = {
  id: 'receiver-1',
  displayName: 'Bob',
  profileImg: '',
  aadObjectId: 'receiver-1',
  email: 'bob@example.test',
  canReceive: true,
  allowanceWallet: null,
};

const baseReceipt = {
  recipients: ['Bob'],
  message: 'Thanks for the review!',
  amount: 21,
  remainingBalance: 979,
  rewardName: 'Sats',
};

describe('SendZap after the payment settles', () => {
  const sender = {
    id: 'user-1',
    displayName: 'Alice',
    allowanceWallet: { id: 'w-alice', inkey: 'inkey-alice', adminkey: 'adm' },
  } as never;
  const receiver = {
    id: 'user-2',
    displayName: 'Bob',
    canReceive: true,
  } as never;

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('a failed balance read never turns a settled payment into a retryable error, and the receipt still goes', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const consoleError = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    jest.mocked(payZap).mockResolvedValue('hash-bob');
    // The balance read is presentation only, and it is the first thing the
    // receipt update does. Its failure once escaped as a plain Error, which
    // zapRecipient reads as "never reached LNbits" and releases - letting a
    // resubmit pay Bob a second time. Now the receipt goes without the row.
    jest
      .mocked(getBalances)
      .mockRejectedValue(new Error('LNbits balance read failed'));

    const updateActivity = jest
      .fn<() => Promise<void>>()
      .mockResolvedValue(undefined);
    const context = {
      activity: { replyToId: 'card-1' },
      updateActivity,
    } as unknown as TurnContext;

    await expect(
      SendZap(
        sender,
        receiver,
        'nice work',
        21,
        context,
        true,
        'Sats',
        'k'.repeat(64),
      ),
    ).resolves.toEqual({ paymentHash: 'hash-bob' });
    expect(updateActivity).toHaveBeenCalledTimes(1);
    const receipt = JSON.stringify(
      (updateActivity.mock.calls[0] as unknown[])[0],
    );
    expect(receipt).toContain('Bob');
    expect(receipt).not.toContain('Remaining');
    expect(consoleError).toHaveBeenCalledWith(
      'The balance could not be read for the receipt.',
      expect.any(Error),
    );
  });

  test('a card update failure is logged, not thrown', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const consoleError = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    jest.mocked(payZap).mockResolvedValue('hash-bob');
    jest
      .mocked(getBalances)
      .mockResolvedValue({ allowanceSats: 979, budgetRemainingSats: null });

    const context = {
      activity: { replyToId: 'card-1' },
      updateActivity: jest
        .fn<() => Promise<void>>()
        .mockRejectedValue(new Error('Teams rejected the card update')),
    } as unknown as TurnContext;

    await expect(
      SendZap(
        sender,
        receiver,
        'nice work',
        21,
        context,
        true,
        'Sats',
        'k'.repeat(64),
      ),
    ).resolves.toEqual({ paymentHash: 'hash-bob' });
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining('receipt card could not be updated'),
      expect.any(Error),
    );
  });
});

describe('SendZapCommand without an Allowance wallet', () => {
  test('tells the sender to ask an admin instead of failing', async () => {
    const { context, sendActivity } = makeContext();
    (context.turnState as Map<unknown, unknown>).set('user', {
      id: 'user-1',
      allowanceWallet: null,
    });

    await new SendZapCommand().execute(context);

    expect(sendActivity).toHaveBeenCalledWith(
      expect.stringContaining('Allowance wallet has not been set up yet'),
    );
    expect(listPeople).not.toHaveBeenCalled();
  });
});

describe('SendZapCommand when nobody else can receive yet', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('says so instead of sending a card nobody can be picked on', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const { context, sendActivity } = makeContext();
    const sender = (context.turnState as Map<unknown, unknown>).get(
      'user',
    ) as User;
    UserService.getInstance().setCurrentUser(sender);
    jest
      .mocked(listPeople)
      .mockResolvedValue([sender, { ...RECEIVER, canReceive: false }]);
    jest
      .mocked(getBalances)
      .mockResolvedValue({ allowanceSats: 1000, budgetRemainingSats: null });

    await new SendZapCommand().execute(context);

    expect(sendActivity).toHaveBeenCalledTimes(1);
    expect(sendActivity).toHaveBeenCalledWith(
      'Nobody else can receive zaps yet. Each person first sets where they receive zaps, on the Wallet page of the Zaplie tab.',
    );
  });
});

describe('the zap card picker', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('leaves out the sender of this turn, not whoever the shared service saw last', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const alice: User = {
      ...RECEIVER,
      id: 'alice-1',
      aadObjectId: 'alice-1',
      displayName: 'Alice',
      email: 'alice@example.test',
      allowanceWallet: { id: 'w-alice' },
    };
    // Another turn (Bob's) set the shared current user last.
    UserService.getInstance().setCurrentUser(RECEIVER);
    jest.mocked(listPeople).mockResolvedValue([alice, RECEIVER]);
    jest
      .mocked(getBalances)
      .mockResolvedValue({ allowanceSats: 1000, budgetRemainingSats: null });
    const { context, sendActivity } = makeContext();
    (context.turnState as Map<unknown, unknown>).set('user', alice);

    await new SendZapCommand().execute(context);

    const [activity] = sendActivity.mock.calls[0] as unknown as [
      { attachments: { content: CardElement }[] },
    ];
    const picker = (activity.attachments[0].content.body ?? []).find(
      element => (element as { id?: string }).id === 'zapReceiverId',
    ) as { choices?: { title: string }[] } | undefined;
    expect(picker?.choices?.map(choice => choice.title)).toEqual(['Bob']);
  });
});

describe('SendZapCommand error hygiene', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('logs the failure and sends a generic message instead of error.message', async () => {
    const consoleError = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest
      .mocked(listPeople)
      .mockRejectedValue(
        new Error('LNbits admin key for wallet 0d1f rejected'),
      );
    const { context, sendActivity } = makeContext();

    await new SendZapCommand().execute(context);

    expect(sendActivity).toHaveBeenCalledWith(GENERIC_ERROR_MESSAGE);
    for (const [message] of sendActivity.mock.calls as unknown as [string][]) {
      expect(message).not.toContain('admin key');
    }
    expect(consoleError).toHaveBeenCalledWith(
      'SendZapCommand failed:',
      expect.objectContaining({
        message: expect.stringContaining('admin key'),
      }),
    );
  });
});

describe('buildZapReceiptCard', () => {
  test('produces a valid Adaptive Card 1.5 envelope', () => {
    const card = buildZapReceiptCard(baseReceipt);

    expect(card.type).toBe('AdaptiveCard');
    expect(card.version).toBe('1.5');
    expect(card.$schema).toBe(
      'http://adaptivecards.io/schemas/adaptive-card.json',
    );
    // Serializable, plain JSON.
    expect(() => JSON.stringify(card)).not.toThrow();
  });

  test('never nests a ColumnSet inside a columns array', () => {
    const card = buildZapReceiptCard({
      ...baseReceipt,
      recipients: ['Bob', 'Carol'],
      failedRecipients: ['Dave'],
    });

    walk(card as CardElement, element => {
      if (element.type === 'ColumnSet') {
        for (const column of element.columns ?? []) {
          expect(column.type).toBe('Column');
        }
      }
    });
  });

  test('shows the Receiver/Message/Amount/Remaining fields', () => {
    const text = allText(buildZapReceiptCard(baseReceipt) as CardElement);

    expect(text).toContain('Zap sent!');
    expect(text).toContain('Receiver:');
    expect(text).toContain('Bob');
    expect(text).toContain('Message:');
    expect(text).toContain('Thanks for the review!');
    expect(text).toContain('Amount (Sats):');
    expect(text).toContain('21');
    expect(text).toContain('Remaining Amount (Sats):');
    expect(text).toContain('979');
  });

  test('lists every recipient and the total on a multi-recipient receipt', () => {
    const card = buildZapReceiptCard({
      ...baseReceipt,
      recipients: ['Bob', 'Carol', 'Dave'],
    }) as CardElement;
    const text = allText(card);

    expect(text).toContain('Receivers:');
    expect(text).toContain('Bob, Carol, Dave');
    expect(text).toContain('Total Sent (Sats):');
    expect(text).toContain('63');
  });

  test('shows failed recipients only when there are failures', () => {
    const clean = allText(buildZapReceiptCard(baseReceipt) as CardElement);
    expect(clean).not.toContain('Failed Receivers');

    const withFailure = allText(
      buildZapReceiptCard({
        ...baseReceipt,
        failedRecipients: ['Dave'],
      }) as CardElement,
    );
    expect(withFailure).toContain('Failed Receivers');
    expect(withFailure).toContain('- Dave');
  });

  test('reports an unconfirmed payment apart from the failures', () => {
    const clean = allText(buildZapReceiptCard(baseReceipt) as CardElement);
    expect(clean).not.toContain('Needs checking');

    const blocks: string[] = [];
    walk(
      buildZapReceiptCard({
        ...baseReceipt,
        failedRecipients: ['Erin'],
        uncertainRecipients: ['Dave'],
      }) as CardElement,
      element => {
        if (typeof element.text === 'string') {
          blocks.push(element.text);
        }
      },
    );

    const needsChecking = blocks.find(text => text.includes('Needs checking'));
    expect(needsChecking).toContain('- Dave');
    expect(needsChecking).toContain(
      'Payment outcome uncertain — an admin should verify before retrying.',
    );
    // Dave's payment may have settled: listing him as failed would invite a
    // retry that pays him twice.
    const failed = blocks.find(text => text.includes('Failed Receivers'));
    expect(failed).toContain('- Erin');
    expect(failed).not.toContain('Dave');
  });

  test('leaves the remaining balance out when it could not be read', () => {
    const unreadable = buildZapReceiptCard({
      ...baseReceipt,
      remainingBalance: Number.NaN,
    }) as CardElement;
    expect(allText(unreadable)).not.toContain('Remaining Amount');
    expect(JSON.stringify(unreadable)).not.toContain('NaN');

    const read = buildZapReceiptCard({
      ...baseReceipt,
      remainingBalance: 90,
    }) as CardElement;
    expect(allText(read)).toContain('Remaining Amount (Sats):');
    expect(allText(read)).toContain('90');
  });

  test('payments with their own amounts list one line each and total the sum', () => {
    const card = buildZapReceiptCard({
      ...baseReceipt,
      recipients: ['Bob', 'Carol'],
      payments: [
        { name: 'Bob', amount: 10, message: 'thanks!' },
        { name: 'Carol', amount: 50, message: 'other text' },
      ],
    }) as CardElement;
    const text = allText(card);
    expect(text).toContain('- Bob: 10 - thanks!');
    expect(text).toContain('- Carol: 50 - other text');
    expect(text).toContain('Total Sent (Sats):');
    expect(text).toContain('60');
    expect(text.split('\n')).not.toContain('Amount (Sats):');
    expect(text.split('\n')).not.toContain('Message:');
  });

  test('payments that all match leave the card exactly as before', () => {
    const plain = buildZapReceiptCard({
      ...baseReceipt,
      recipients: ['Bob', 'Carol'],
    });
    const withPayments = buildZapReceiptCard({
      ...baseReceipt,
      recipients: ['Bob', 'Carol'],
      payments: [
        { name: 'Bob', amount: 21, message: 'Thanks for the review!' },
        { name: 'Carol', amount: 21, message: 'Thanks for the review!' },
      ],
    });
    expect(withPayments).toEqual(plain);
  });

  test('groups large amounts for readability', () => {
    const text = allText(
      buildZapReceiptCard({
        ...baseReceipt,
        recipients: ['Bob', 'Carol'],
        amount: 2500,
        remainingBalance: 12000,
      }) as CardElement,
    );

    expect(text).toContain('2,500');
    expect(text).toContain('5,000');
    expect(text).toContain('12,000');
  });
});

describe('zapAmountRegex', () => {
  // Exhaustive: every value from 0 to a little past the cap, plus the forms a
  // regex is most likely to get wrong.
  const accepts = (cap: number, value: string): boolean =>
    new RegExp(zapAmountRegex(cap)).test(value);

  test.each([1, 9, 10, 11, 99, 100, 250, 999, 1000, 4687, 10000, 14687])(
    'matches exactly the whole numbers 1..%i',
    cap => {
      for (let value = 0; value <= cap + 12; value++) {
        expect([value, accepts(cap, String(value))]).toEqual([
          value,
          value >= 1 && value <= cap,
        ]);
      }
      // One digit more than the cap, a leading zero, and ten times the cap.
      for (const value of [`1${cap}`, `0${cap}`, `${cap}0`]) {
        expect([value, accepts(cap, value)]).toEqual([value, false]);
      }
    },
  );

  test('rejects leading zeros, decimals, signs, spaces and empty input', () => {
    for (const value of [
      '',
      '0',
      '007',
      '1.5',
      '-5',
      '+5',
      ' 5',
      '5 ',
      '1e3',
    ]) {
      expect([value, accepts(250, value)]).toEqual([value, false]);
    }
  });

  // The server parses the submitted amount with parseSatsAmount; this is the
  // proof that it accepts exactly what the card lets through, cap for cap.
  test.each([1, 9, 10, 11, 99, 100, 250, 999, 1000, 4687, 10000, 14687])(
    'parseSatsAmount accepts the same amounts as the card at a cap of %i',
    cap => {
      const values = [
        ...Array.from({ length: cap + 13 }, (_, value) => String(value)),
        '',
        '0',
        '007',
        '1.5',
        '-5',
        '+5',
        ' 5',
        '5 ',
        '1e3',
        '0x10',
        '1.000',
      ];
      for (const value of values) {
        expect([value, parseSatsAmount(value, { max: cap }) !== null]).toEqual([
          value,
          accepts(cap, value),
        ]);
      }
    },
  );

  test('a cap below 1 accepts nothing', () => {
    for (const value of ['', '0', '1', '100']) {
      expect(accepts(0, value)).toBe(value === '');
    }
  });

  test('the ceiling reproduces the original 1..10,000 rule', () => {
    expect(accepts(10000, '10000')).toBe(true);
    expect(accepts(10000, '10001')).toBe(false);
    expect(accepts(10000, '9999')).toBe(true);
  });
});

describe('the zap card caps the amount at the live balance', () => {
  type AmountInput = {
    type: string;
    id: string;
    regex?: string;
    isRequired?: boolean;
    errorMessage?: string;
  };

  // Sends the card through the real command and returns its amount input and
  // the card text, so the cap is tested where Teams reads it.
  const cardFor = async (balance: number) => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.mocked(listPeople).mockResolvedValue([RECEIVER]);
    jest
      .mocked(getBalances)
      .mockResolvedValue({ allowanceSats: balance, budgetRemainingSats: null });
    const { context, sendActivity } = makeContext();
    (context.turnState as Map<unknown, unknown>).set('user', {
      id: 'user-1',
      displayName: 'Alice',
      allowanceWallet: { id: 'w-alice', inkey: 'inkey-alice', adminkey: 'adm' },
    });

    await new SendZapCommand().execute(context);

    const [activity] = sendActivity.mock.calls[0] as unknown as [
      { attachments: { content: CardElement }[] },
    ];
    const card = activity.attachments[0].content;
    const amount = (card.body ?? []).find(
      element => (element as AmountInput).id === 'zapAmount',
    ) as AmountInput | undefined;
    if (!amount) {
      throw new Error('zapAmount input missing from the card');
    }
    return {
      amount,
      text: allText(card),
      actions: (card as { actions?: { data?: Record<string, unknown> }[] })
        .actions,
    };
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('the submit carries the time the bot built the card', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const { actions } = await cardFor(250);
    const submitAction = actions?.find(
      action => action.data?.action === 'submitZaps',
    );
    expect(submitAction?.data).toEqual({
      action: 'submitZaps',
      issuedAt: 1_700_000_000_000,
    });
  });

  test('a balance below the ceiling caps the input at the balance', async () => {
    const { amount, text } = await cardFor(250);

    expect(amount).toMatchObject({
      type: 'Input.Text',
      id: 'zapAmount',
      isRequired: true,
      regex: zapAmountRegex(250),
    });
    expect(new RegExp(amount.regex ?? '').test('250')).toBe(true);
    expect(new RegExp(amount.regex ?? '').test('251')).toBe(false);
    expect(amount.errorMessage).toMatch(
      /^Enter a whole number from 1 to 250 .* \(your balance\)\.$/,
    );
    expect(text).toContain('250');
  });

  test('a balance above the ceiling caps the input at the ceiling', async () => {
    const { amount } = await cardFor(25_000);

    expect(amount.regex).toBe(zapAmountRegex(MAX_ZAP_SATS));
    expect(amount.errorMessage).toContain('10,000');
  });

  test('an empty balance leaves nothing sendable and says so', async () => {
    const { amount } = await cardFor(0);

    expect(new RegExp(amount.regex ?? '').test('1')).toBe(false);
    expect(amount.errorMessage).toMatch(/^You have no .* to send right now\.$/);
  });

  test('an unreadable balance builds no card at all: the generic error, as for a rejected read', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.mocked(listPeople).mockResolvedValue([RECEIVER]);
    jest.mocked(getBalances).mockResolvedValue({
      allowanceSats: Number.NaN,
      budgetRemainingSats: null,
    });
    const { context, sendActivity } = makeContext();
    (context.turnState as Map<unknown, unknown>).set('user', {
      id: 'user-1',
      displayName: 'Alice',
      allowanceWallet: { id: 'w-alice', inkey: 'inkey-alice', adminkey: 'adm' },
    });

    await new SendZapCommand().execute(context);

    expect(sendActivity).toHaveBeenCalledTimes(1);
    expect(sendActivity).toHaveBeenCalledWith(GENERIC_ERROR_MESSAGE);
  });

  test('the input helper alone treats an unreadable balance as the ceiling (defence in depth)', () => {
    expect(zapAmountInput(Number.NaN, 'Sats').regex).toBe(
      zapAmountRegex(MAX_ZAP_SATS),
    );
  });

  test('a fractional balance rounds down', () => {
    expect(zapAmountInput(99.9, 'Sats').regex).toBe(zapAmountRegex(99));
  });
});

// Every key found anywhere inside a value, depth first.

const makeWallet = (overrides: Partial<Wallet>): Wallet => ({
  id: 'wallet-id',
  admin: 'admin-id',
  name: 'Allowance',
  user: 'user-id',
  adminkey: 'adminkey-value',
  inkey: 'inkey-value',
  balance_msat: 100000,
  deleted: false,
  ...overrides,
});

const sender: User = {
  id: 'sender-id',
  displayName: 'Ada Sender',
  profileImg: '',
  aadObjectId: 'aad-sender',
  email: 'ada@example.test',
  canReceive: true,
  allowanceWallet: makeWallet({
    id: 'sender-allowance',
    name: 'Allowance',
    user: 'sender-user',
    adminkey: 'sender-allowance-adminkey',
    inkey: 'sender-allowance-inkey',
  }),
};

const receiver: User = {
  id: 'receiver-id',
  displayName: 'Bob Receiver',
  profileImg: '',
  aadObjectId: 'aad-receiver',
  email: 'bob@example.test',
  canReceive: true,
  allowanceWallet: makeWallet({
    id: 'receiver-allowance',
    name: 'Allowance',
    user: 'receiver-user',
    adminkey: 'receiver-allowance-adminkey',
    inkey: 'receiver-allowance-inkey',
  }),
};

const SECRET_VALUES = [
  'sender-allowance-adminkey',
  'sender-allowance-inkey',
  'receiver-allowance-adminkey',
  'receiver-allowance-inkey',
];

describe('SendZap asks the portal to pay a directory member', () => {
  afterEach(() => {
    jest.mocked(payZap).mockReset();
  });

  test('names both people by Entra id and sends no invoice, address or key', async () => {
    jest.mocked(payZap).mockResolvedValue('hash-1');
    const { context } = makeContext();

    await expect(
      SendZap(
        sender,
        receiver,
        'thanks',
        21,
        context,
        false,
        'Sats',
        'k'.repeat(64),
      ),
    ).resolves.toEqual({ paymentHash: 'hash-1' });

    expect(payZap).toHaveBeenCalledWith({
      senderOid: 'sender-id',
      recipientOid: 'receiver-id',
      amountSats: 21,
      memo: 'thanks',
      idempotencyKey: 'k'.repeat(64),
    });
    const serialised = JSON.stringify(jest.mocked(payZap).mock.calls[0][0]);
    for (const secret of SECRET_VALUES) {
      expect(serialised).not.toContain(secret);
    }
  });

  test('a refusal the portal reports as not paid stays a plain error (safe to retry)', async () => {
    jest
      .mocked(payZap)
      .mockRejectedValue(
        new PaymentNotSentError(
          'Bob Receiver has not set up where they receive zaps yet',
        ),
      );
    const { context } = makeContext();

    const error = await SendZap(
      sender,
      receiver,
      'thanks',
      21,
      context,
      false,
      'Sats',
      'k'.repeat(64),
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PaymentNotSentError);
    expect(error).not.toBeInstanceOf(PaymentOutcomeUnknownError);
  });

  test('an answer that does not say maps to PaymentOutcomeUnknownError', async () => {
    for (const failure of [
      new PaymentOutcomeUncertainError('relay timed out'),
      new Error('socket hang up'),
    ]) {
      jest.mocked(payZap).mockRejectedValueOnce(failure);
      const { context } = makeContext();
      await expect(
        SendZap(
          sender,
          receiver,
          'thanks',
          21,
          context,
          false,
          'Sats',
          'k'.repeat(64),
        ),
      ).rejects.toBeInstanceOf(PaymentOutcomeUnknownError);
    }
  });

  test('an amount that is not a whole number from 1 to MAX_ZAP_SATS is refused before the portal', async () => {
    const { context } = makeContext();
    for (const amount of [1.5, 0, -1, MAX_ZAP_SATS + 1, Number.NaN]) {
      const error = await SendZap(
        sender,
        receiver,
        'thanks',
        amount,
        context,
        false,
        'Sats',
        'k'.repeat(64),
      ).catch((caught: unknown) => caught);
      // A plain error: the slot is released, never kept as uncertain.
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(PaymentOutcomeUnknownError);
      expect(error).not.toBeInstanceOf(PaymentNotSentError);
    }
    expect(payZap).not.toHaveBeenCalled();
  });

  test('does not ask the portal when the sender has no Allowance wallet', async () => {
    const senderWithoutAllowance: User = { ...sender, allowanceWallet: null };
    const { context } = makeContext();

    await expect(
      SendZap(
        senderWithoutAllowance,
        receiver,
        'thanks',
        21,
        context,
        false,
        'Sats',
        'k'.repeat(64),
      ),
    ).rejects.toThrow(/sender Allowance wallet is missing/);
    expect(payZap).not.toHaveBeenCalled();
  });
});

// The card a Spanish client receives is Spanish end to end: form labels,
// validation hints, the balance line, the button, and the receipt it turns
// into. Wallet names, amounts and the reward label stay as they are.
// Adaptive Cards 1.5 has no "at most N selections" on Input.ChoiceSet, so the
// card can only advertise the recipient cap; the submit enforces it.
describe('the zap card advertises the recipient cap', () => {
  type ReceiverInput = { id?: string; placeholder?: string };
  const originalCap = process.env.ZAP_MAX_RECIPIENTS;

  const receiverInputFor = async (locale?: string) => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.mocked(listPeople).mockResolvedValue([RECEIVER]);
    jest
      .mocked(getBalances)
      .mockResolvedValue({ allowanceSats: 1000, budgetRemainingSats: null });
    const { context, sendActivity } = makeContext();
    (context as unknown as { activity: unknown }).activity = { locale };
    (context.turnState as Map<unknown, unknown>).set('user', {
      id: 'user-1',
      allowanceWallet: { id: 'w-1', inkey: 'inkey-1', adminkey: 'adm-1' },
    });

    await new SendZapCommand().execute(context);

    const [activity] = sendActivity.mock.calls[0] as unknown as [
      { attachments: { content: CardElement }[] },
    ];
    const input = (activity.attachments[0].content.body ?? []).find(
      element => (element as ReceiverInput).id === 'zapReceiverId',
    ) as ReceiverInput | undefined;
    if (!input) {
      throw new Error('zapReceiverId input missing from the card');
    }
    return input;
  };

  afterEach(() => {
    if (originalCap === undefined) {
      delete process.env.ZAP_MAX_RECIPIENTS;
    } else {
      process.env.ZAP_MAX_RECIPIENTS = originalCap;
    }
    jest.restoreAllMocks();
  });

  test('says three by default', async () => {
    delete process.env.ZAP_MAX_RECIPIENTS;

    expect((await receiverInputFor()).placeholder).toBe(
      'Select up to 3 recipients',
    );
  });

  test('says the operator override', async () => {
    process.env.ZAP_MAX_RECIPIENTS = '5';

    expect((await receiverInputFor()).placeholder).toBe(
      'Select up to 5 recipients',
    );
  });

  test('says it in Spanish for a Spanish client', async () => {
    delete process.env.ZAP_MAX_RECIPIENTS;

    expect((await receiverInputFor('es-MX')).placeholder).toBe(
      'Selecciona hasta 3 destinatarios',
    );
  });
});

describe('zap card and receipt in the user language', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('renders the receipt in Spanish', () => {
    const text = allText(
      buildZapReceiptCard(
        {
          ...baseReceipt,
          recipients: ['Bob', 'Carol'],
          failedRecipients: ['Dave'],
          uncertainRecipients: ['Erin'],
        },
        'es',
      ) as CardElement,
    );

    for (const expected of [
      '¡Zap enviado!',
      'Destinatarios:',
      'Bob, Carol',
      'Mensaje:',
      'Thanks for the review!',
      'Cantidad (Sats):',
      'Total enviado (Sats):',
      'Saldo restante (Sats):',
      '**Destinatarios fallidos:**',
      '- Dave',
      '**Por verificar:**',
      '- Erin',
    ]) {
      expect(text).toContain(expected);
    }
    expect(text).not.toContain('Zap sent!');
  });

  test('defaults the receipt to English', () => {
    expect(allText(buildZapReceiptCard(baseReceipt) as CardElement)).toContain(
      'Zap sent!',
    );
  });

  test('sends the zap card in Spanish for a Spanish client', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.mocked(listPeople).mockResolvedValue([
      {
        id: 'user-2',
        displayName: 'Bob',
        aadObjectId: 'aad-2',
        canReceive: true,
      } as never,
    ]);
    jest
      .mocked(getBalances)
      .mockResolvedValue({ allowanceSats: 15000, budgetRemainingSats: null });
    const { context, sendActivity } = makeContext();
    (context as unknown as { activity: unknown }).activity = {
      locale: 'es-MX',
    };
    (context.turnState as Map<unknown, unknown>).set('user', {
      id: 'user-1',
      allowanceWallet: { id: 'w-1', inkey: 'inkey-1', adminkey: 'adm-1' },
    });

    await new SendZapCommand().execute(context);

    const [message] = sendActivity.mock.calls[0] as unknown as [
      { attachments: { content: unknown }[] },
    ];
    const card = JSON.stringify(message.attachments[0].content);
    // The reward label is read when the module loads, so this file does not
    // pin it; the label-bearing strings are checked up to the label.
    for (const expected of [
      'Destinatario',
      'Selecciona hasta 3 destinatarios',
      'Debes seleccionar al menos a una persona',
      'Mensaje',
      '¡Gracias por ayudarme con la propuesta!',
      'Cantidad (',
      'Indica un número entero entre 1 y 10,000',
      '**Saldo disponible (',
      '15,000',
      'Enviar zap',
    ]) {
      expect(card).toContain(expected);
    }
    expect(card).not.toContain('Send Zap');
    // The submit payload the handler keys on is unchanged.
    expect(card).toContain('"action":"submitZaps"');
  });
});

// Ben's pre-merge point 1: on a money screen the numbers follow the client's
// region (activity.locale, the full tag), never the server's default locale.
// es-ES groups with a dot, es-MX with a comma; an unusable tag is English.
describe('zap card numbers follow the client region', () => {
  type AmountInput = { id?: string; errorMessage?: string };

  const cardFor = async (locale: string, balance: number) => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.mocked(listPeople).mockResolvedValue([RECEIVER]);
    jest
      .mocked(getBalances)
      .mockResolvedValue({ allowanceSats: balance, budgetRemainingSats: null });
    const { context, sendActivity } = makeContext();
    (context as unknown as { activity: unknown }).activity = { locale };
    (context.turnState as Map<unknown, unknown>).set('user', {
      id: 'user-1',
      allowanceWallet: { id: 'w-1', inkey: 'inkey-1', adminkey: 'adm-1' },
    });

    await new SendZapCommand().execute(context);

    const [message] = sendActivity.mock.calls[0] as unknown as [
      { attachments: { content: CardElement }[] },
    ];
    const card = message.attachments[0].content;
    const amount = (card.body ?? []).find(
      element => (element as AmountInput).id === 'zapAmount',
    ) as AmountInput;
    return { amount, text: allText(card) };
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('es-ES: the ceiling and the balance are grouped with a dot', async () => {
    const { amount, text } = await cardFor('es-ES', 25_000);

    // The reward label is read when the module loads (see above), so the
    // assertions stop short of it.
    expect(amount.errorMessage).toContain(
      'Indica un número entero entre 1 y 10.000 ',
    );
    expect(text).toMatch(/\*\*Saldo disponible \(.*\):\*\* 25\.000/);
  });

  test('es-MX: the same numbers are grouped with a comma', async () => {
    const { amount, text } = await cardFor('es-MX', 25_000);

    expect(amount.errorMessage).toContain(
      'Indica un número entero entre 1 y 10,000 ',
    );
    expect(text).toMatch(/\*\*Saldo disponible \(.*\):\*\* 25,000/);
  });

  test('the balance cap in the error follows the region too', async () => {
    // Spain leaves four-digit numbers ungrouped; Mexico groups them.
    expect((await cardFor('es-ES', 9_500)).amount.errorMessage).toContain(
      'de 1 a 9500 ',
    );
    expect((await cardFor('es-MX', 9_500)).amount.errorMessage).toContain(
      'de 1 a 9,500 ',
    );
    // The regex is built from the raw number, never from the formatted text.
    expect(zapAmountInput(9_500, 'Sats', 'es-ES').regex).toBe(
      zapAmountRegex(9_500),
    );
  });

  test('a malformed Spanish tag gets English copy and English numbers', async () => {
    const { amount } = await cardFor('es-@@', 25_000);

    expect(amount.errorMessage).toContain(
      'Enter a whole number between 1 and 10,000 ',
    );
  });

  test('the receipt never uses the server locale', () => {
    // Stands in for a server whose default locale is not the client's.
    jest
      .spyOn(Number.prototype, 'toLocaleString')
      .mockReturnValue('SERVER-LOCALE');

    const text = allText(
      buildZapReceiptCard(
        {
          ...baseReceipt,
          recipients: ['Bob', 'Carol'],
          amount: 2500,
          remainingBalance: 12_000,
        },
        'es-ES',
      ) as CardElement,
    );

    expect(text).not.toContain('SERVER-LOCALE');
    expect(text).toContain('Cantidad (Sats):\n2500');
    expect(text).toContain('Total enviado (Sats):\n5000');
    expect(text).toContain('Saldo restante (Sats):\n12.000');
  });

  test('the amount regex is the same for every language', () => {
    expect(zapAmountInput(1000, 'Sats', 'en').regex).toBe(
      zapAmountInput(1000, 'Sats', 'es-ES').regex,
    );
  });
});
