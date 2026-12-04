import { SSOCommand } from './SSOCommandMap';
import { TurnContext, CardFactory, MessageFactory } from 'botbuilder';
import {
  getBalances,
  listPeople,
  payZap,
  PaymentNotAttemptedError,
  PaymentNotSentError,
  PaymentOutcomeUncertainError,
} from '../services/peopleDirectory';
import { UserService } from '../services/userService';
import { genericErrorMessage } from '../messages';
import { LocaleTag, formatNumber, t } from '../i18n';
import { MAX_ZAP_SATS, resolveZapMaxRecipients } from './zapBudget';
const lnbitsLabel = process.env.LNBITS_POINTS_LABEL as string;

// The portal refuses a memo longer than this (tabs/backend/walletGateway.js).
export const MAX_ZAP_MEMO_LENGTH = 500;

export class SendZapCommand extends SSOCommand {
  async execute(context: TurnContext): Promise<void> {
    try {
      console.log("Running SendZapCommand's execute method.");

      const globalRewardName = lnbitsLabel;

      // Await the createZapCard function and log the result
      const currentUser = context.turnState.get('user');
      // Optional chaining: a language mismatch or a bare context must never
      // fail a turn, and the error path below runs for any failure. The raw
      // tag is kept so the card's numbers follow the client's region.
      const locale = context.activity?.locale;
      // No Allowance wallet yet (no API token, and no operator has linked
      // one): say so instead of failing on the balance read.
      if (!currentUser?.allowanceWallet) {
        await context.sendActivity(t(locale, 'allowanceNotReady'));
        return;
      }
      const card = await createZapCard(
        currentUser,
        globalRewardName,
        locale,
        resolveZapMaxRecipients(),
      );
      // Nobody else can receive yet (on cutover day nobody has set a receive
      // address): a card with an empty required picker cannot be submitted.
      if (card === null) {
        await context.sendActivity(t(locale, 'noOneCanReceiveYet'));
        return;
      }
      console.log('createZapCard:', card); // Log the card content

      // Create the message with the adaptive card
      const message = MessageFactory.attachment(CardFactory.adaptiveCard(card));
      console.log('Message Content:', message); // Log the message content

      // Send the adaptive card message
      await context.sendActivity(message);
      console.log('sendActivity completed.');
    } catch (error) {
      // The details belong in the logs: an LNbits error message can carry
      // wallet ids or configuration names into the chat.
      console.error('SendZapCommand failed:', error);
      await context.sendActivity(genericErrorMessage(context.activity?.locale));
    }
  }
}

export interface SendZapResult {
  paymentHash: string;
}

export interface ZapReceipt {
  recipients: string[];
  failedRecipients?: string[];
  // Recipients whose payment was sent but never confirmed. They are NOT
  // failures: the money may already have moved, so they get their own section
  // instead of an invitation to retry.
  uncertainRecipients?: string[];
  message: string;
  amount: number;
  // NaN when the balance could not be read: the row is left out.
  remainingBalance: number;
  rewardName: string;
  // Each confirmed payment with its own amount and message. A re-asked zap
  // keeps what it first asked for, so one receipt can mix amounts. Absent, or
  // all alike, the card is the same as with `amount` and `message` alone.
  payments?: ZapReceiptPayment[];
}

export interface ZapReceiptPayment {
  name: string;
  amount: number;
  message: string;
}

// One key/value row of the receipt: bold label on the left, value on the
// right. Kept flat — a ColumnSet must only ever contain Columns.
const receiptRow = (label: string, value: string) => ({
  type: 'ColumnSet',
  columns: [
    {
      type: 'Column',
      width: 'auto',
      items: [
        {
          type: 'TextBlock',
          text: label,
          weight: 'Bolder',
        },
      ],
    },
    {
      type: 'Column',
      width: 'stretch',
      items: [
        {
          type: 'TextBlock',
          text: value,
          wrap: true,
        },
      ],
    },
  ],
});

// The read-only receipt a zap card turns into once a submit finishes. It
// reports the recipients this submit processed — recipients already settled by
// an earlier submit of the same card are not repeated here.
export function buildZapReceiptCard(
  receipt: ZapReceipt,
  locale: LocaleTag = 'en',
) {
  const {
    recipients,
    failedRecipients = [],
    uncertainRecipients = [],
    message,
    amount,
    remainingBalance,
    rewardName,
    payments = [],
  } = receipt;

  const receiverLabel =
    recipients.length > 1
      ? t(locale, 'receiptReceivers')
      : t(locale, 'receiptReceiver');
  // Payments that differ in amount or message are listed one line each, and
  // the total is their sum; otherwise the shared amount and message rows.
  const mixed = payments.some(
    payment => payment.amount !== amount || payment.message !== message,
  );
  const totalAmountSent = mixed
    ? payments.reduce((sum, payment) => sum + payment.amount, 0)
    : recipients.length * amount;
  const bulletList = (names: string[]): string =>
    names.map(name => `- ${name}`).join('\n');
  const amountRows = mixed
    ? [
        {
          type: 'TextBlock',
          text: payments
            .map(
              payment =>
                `- ${payment.name}: ${formatNumber(payment.amount, locale)} - ${payment.message}`,
            )
            .join('\n'),
          wrap: true,
        },
      ]
    : [
        receiptRow(t(locale, 'receiptMessage'), message),
        receiptRow(
          t(locale, 'receiptAmount', { rewardName }),
          formatNumber(amount, locale),
        ),
      ];

  return {
    type: 'AdaptiveCard',
    body: [
      {
        type: 'TextBlock',
        text: t(locale, 'receiptTitle'),
        weight: 'Bolder',
        size: 'Large',
        color: 'Good',
      },
      receiptRow(receiverLabel, recipients.join(', ')),
      ...(failedRecipients.length > 0
        ? [
            {
              type: 'TextBlock',
              text: t(locale, 'receiptFailed', {
                list: bulletList(failedRecipients),
              }),
              wrap: true,
              color: 'Attention',
            },
          ]
        : []),
      // Kept apart from the failures on purpose: these payments were sent and
      // may well have settled, so listing them as failed would invite a retry
      // that pays the same person twice.
      ...(uncertainRecipients.length > 0
        ? [
            {
              type: 'TextBlock',
              text: t(locale, 'receiptNeedsChecking', {
                list: bulletList(uncertainRecipients),
              }),
              wrap: true,
              color: 'Warning',
            },
          ]
        : []),
      ...amountRows,
      ...(recipients.length > 1 || mixed
        ? [
            receiptRow(
              t(locale, 'receiptTotal', { rewardName }),
              formatNumber(totalAmountSent, locale),
            ),
          ]
        : []),
      // An unreadable balance is left out rather than shown as NaN.
      ...(Number.isFinite(remainingBalance)
        ? [
            receiptRow(
              t(locale, 'receiptRemaining', { rewardName }),
              formatNumber(remainingBalance, locale),
            ),
          ]
        : []),
    ],
    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
    version: '1.5',
  };
}

// The payment may have left: the portal could not confirm it, or its answer
// never arrived. A retry is unsafe; the ledger keeps it for reconciliation.
export class PaymentOutcomeUnknownError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'PaymentOutcomeUnknownError';
  }
}

/**
 * The sender's live Allowance balance in sats, or NaN when it cannot be read
 * (callers already treat a non-finite balance as unreadable).
 */
export async function allowanceBalanceSats(user: User): Promise<number> {
  const { allowanceSats } = await getBalances(user.id);
  return allowanceSats === null ? Number.NaN : allowanceSats;
}

export async function SendZap(
  sender: User,
  receiver: User,
  zapMessage: string,
  zapAmount: number,
  context: TurnContext,
  updateCard: boolean = true,
  globalRewardName: string,
  // Required: one key per card and recipient, so every retry and every
  // re-ask of the same zap reaches the portal under the same key.
  idempotencyKey: string,
): Promise<SendZapResult> {
  try {
    console.log('Sending zap ...');

    if (!sender.allowanceWallet) {
      throw new Error('Cannot send a zap: sender Allowance wallet is missing');
    }
    // Refused before the portal is asked, as a plain error: nothing left this
    // process, so the caller frees the slot (never an uncertain outcome).
    if (
      !Number.isSafeInteger(zapAmount) ||
      zapAmount < 1 ||
      zapAmount > MAX_ZAP_SATS
    ) {
      throw new Error(
        `Cannot send a zap: the amount must be a whole number from 1 to ${MAX_ZAP_SATS}`,
      );
    }

    // The portal pays from the sender's Allowance wallet to the receiver's
    // registered address, both resolved from the directory by Entra id: the
    // bot never supplies an invoice or an address. One key per zap, so a
    // retry of the same card never pays twice.
    let paymentHash: string;
    try {
      paymentHash = await payZap({
        senderOid: sender.id,
        recipientOid: receiver.id,
        amountSats: zapAmount,
        memo: zapMessage,
        idempotencyKey,
      });
    } catch (error) {
      if (
        error instanceof PaymentNotSentError ||
        error instanceof PaymentNotAttemptedError
      ) {
        throw error;
      }
      if (error instanceof PaymentOutcomeUncertainError) {
        throw new PaymentOutcomeUnknownError(error.message, error);
      }
      throw new PaymentOutcomeUnknownError(
        'The zap request failed after being sent to the portal.',
        error,
      );
    }

    console.log('Payment result: settled');

    // Past this point the payment has settled and its hash is in hand, so
    // nothing that follows may reach the caller as a plain Error: that is the
    // signal for "never left this process", and it would release the ledger
    // entry and let a resubmit pay the same recipient again. Everything below
    // is presentation - a balance read and a card update - so a failure is
    // logged and the confirmed hash is still returned.
    const updateReceiptCard = async (): Promise<void> => {
      // Updated adaptive card (read-only)
      //fetch remainingBalance
      // An unreadable balance leaves the row out; the receipt still goes.
      const remainingBalance = await allowanceBalanceSats(sender).catch(
        error => {
          console.error(
            'The balance could not be read for the receipt.',
            error,
          );
          return Number.NaN;
        },
      );
      console.log('Remaining Balance:', remainingBalance);

      const updatedCard = buildZapReceiptCard(
        {
          recipients: [receiver.displayName],
          message: zapMessage,
          amount: zapAmount,
          remainingBalance,
          rewardName: globalRewardName,
        },
        context.activity?.locale,
      );

      // Update responsive card in message
      const updatedMessage = MessageFactory.attachment(
        CardFactory.adaptiveCard(updatedCard),
      );

      updatedMessage.id = context.activity.replyToId; // The ID of the current message is used.
      await context.updateActivity(updatedMessage);

      console.log('Adaptive card updated to read-only.');
    };

    if (updateCard) {
      try {
        await updateReceiptCard();
      } catch (error) {
        console.error(
          'The zap settled but its receipt card could not be updated; the ' +
            'payment stands and the ledger keeps it recorded as paid.',
          error,
        );
      }
    }

    return { paymentHash };
  } catch (error) {
    if (error instanceof Error) {
      throw error;
    }
    throw new Error(String(error), { cause: error });
  }
}

// A regex matching the whole numbers 1..cap, no leading zeros: the digit
// classes are built from the cap's digits, prefix by prefix. Used as the
// card's client-side rule because Teams refuses a regex mismatch with the
// errorMessage, whereas an Input.Number "max" is silently clamped on submit.
export const zapAmountRegex = (cap: number): string => {
  if (!Number.isInteger(cap) || cap < 1) {
    // Nothing is sendable: the field is required, so any value fails here.
    return '^$';
  }
  const digits = String(cap);
  const n = digits.length;
  const alternatives: string[] = [];
  if (n >= 2) {
    // Every number with fewer digits than the cap.
    alternatives.push(n === 2 ? '[1-9]' : `[1-9][0-9]{0,${n - 2}}`);
  }
  // Numbers with the cap's digit count that stay below it: same prefix, a
  // smaller digit at position i, anything after.
  for (let i = 0; i < n; i++) {
    const lowest = i === 0 ? 1 : 0;
    const highest = Number(digits[i]) - 1;
    if (highest < lowest) {
      continue;
    }
    const digit =
      lowest === highest ? String(lowest) : `[${lowest}-${highest}]`;
    const rest = n - i - 1;
    const tail = rest === 0 ? '' : rest === 1 ? '[0-9]' : `[0-9]{${rest}}`;
    alternatives.push(`${digits.slice(0, i)}${digit}${tail}`);
  }
  alternatives.push(digits);
  return `^(?:${alternatives.join('|')})$`;
};

// The amount input, capped at what the sender can actually send: the live
// Allowance balance, never above the hard ceiling. Teams checks the regex
// before the card can be submitted, so an amount the sender cannot afford is
// refused in the card, with the message below, instead of after a round trip.
// Forgeable like every client-side rule, so validateZapSubmit still enforces
// the amount and the cumulative budget on the server; a multi-recipient total
// is only enforced there. An unreadable balance falls back to the ceiling and
// leaves the refusal to the server, which reports it.
export const zapAmountInput = (
  liveBalance: number,
  rewardName: string,
  locale: LocaleTag = 'en',
) => {
  const cap = Number.isFinite(liveBalance)
    ? Math.max(0, Math.min(Math.floor(liveBalance), MAX_ZAP_SATS))
    : MAX_ZAP_SATS;
  const errorMessage =
    cap === 0
      ? t(locale, 'cardAmountErrorNone', { rewardName })
      : cap < MAX_ZAP_SATS
        ? t(locale, 'cardAmountErrorCap', {
            rewardName,
            cap,
          })
        : t(locale, 'cardAmountErrorRange', {
            rewardName,
            max: MAX_ZAP_SATS,
          });
  return {
    type: 'Input.Text',
    id: 'zapAmount',
    placeholder: '100',
    label: t(locale, 'cardAmountLabel', { rewardName }),
    regex: zapAmountRegex(cap),
    isRequired: true,
    errorMessage,
  };
};

// Function to create an adaptive card
async function createZapCard(
  sender: User,
  globalRewardName: string,
  locale: LocaleTag,
  maxRecipients: number,
) {
  console.log('Creating Zap Card ...');
  const walletChoices = await populateWalletChoices();
  // No card when there is nobody to pick; the caller says why instead.
  if (walletChoices.length === 0) {
    return null;
  }

  const currentBalance = await allowanceBalanceSats(sender);
  // A balance that cannot be read is the same failure as a rejected read:
  // no card, the generic error, nothing to fill in for nothing.
  if (!Number.isFinite(currentBalance)) {
    throw new Error(
      'The Allowance balance could not be read, so no zap card was built.',
    );
  }

  const cardBody = [
    // Adaptive Cards 1.5 has no "at most N selections" on Input.ChoiceSet, so
    // the placeholder only advertises the recipient cap; it is forgeable like
    // every client-side rule, and the submit handler enforces it with
    // validateRecipientCount before any ledger or LNbits call.
    {
      type: 'Input.ChoiceSet',
      label: t(locale, 'cardReceiverLabel'),
      id: 'zapReceiverId',
      placeholder: t(locale, 'cardReceiverPlaceholder', {
        max: maxRecipients,
      }),
      choices: walletChoices,
      isRequired: true,
      isMultiSelect: true,
      errorMessage: t(locale, 'cardReceiverError'),
    },
    {
      type: 'Input.Text',
      label: t(locale, 'cardMessageLabel'),
      size: 'medium',
      id: 'zapMessage',
      isRequired: true,
      // The portal refuses a longer memo; the submit handler checks it too.
      maxLength: MAX_ZAP_MEMO_LENGTH,
      placeholder: t(locale, 'cardMessagePlaceholder'),
      errorMessage: t(locale, 'cardMessageError'),
    },
    zapAmountInput(currentBalance, globalRewardName, locale),
    {
      type: 'TextBlock',
      text: t(locale, 'cardBalance', {
        rewardName: globalRewardName,
        balance: currentBalance,
      }),
      wrap: true,
      color: 'Good',
    },
  ];

  /*
  // Add people picker input if globalMentionedUserName is null or undefined
  if (!globalMentionedUserName) {
    cardBody.unshift({
      type: 'Input.ChoiceSet',
      id: 'recipient',
      placeholder: 'Select a person to send zaps to',
      choices: [], // Initialize choices as an empty array
      choicesData: { // Use choicesData instead of data
        type: "Data.Query",
        dataset: "graph.microsoft.com/users"
      }
    });
  }*/

  return {
    type: 'AdaptiveCard',
    body: cardBody,
    actions: [
      {
        type: 'Action.Submit',
        title: t(locale, 'cardSendButton'),
        // issuedAt: when the bot built the card. The submit handler refuses
        // new payments from a card older than 24 hours.
        data: {
          action: 'submitZaps',
          issuedAt: Date.now(),
        },
      },
    ],
    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
    version: '1.5',
  };
}

// Function to populate choices
async function populateWalletChoices() {
  console.log('Populating wallet choices ...');
  // Only people who can receive: choosing anyone else would fail on submit.
  const users = (await listPeople()).filter(user => user.canReceive);

  // Get the current user
  const userService = UserService.getInstance();
  const currentUser = userService.getCurrentUser();

  let filteresUsers = users;
  if (currentUser) {
    filteresUsers = users.filter(
      user => user?.aadObjectId !== userService.getCurrentUser().aadObjectId,
    );
  }

  if (filteresUsers) {
    return filteresUsers.map(user => ({
      title: user.displayName,
      value: user.id,
    }));
  }
  return [];
}
