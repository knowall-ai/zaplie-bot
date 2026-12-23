import {
  TeamsActivityHandler,
  TurnContext,
  SigninStateVerificationQuery,
  MemoryStorage,
  ConversationState,
  UserState,
  StatePropertyAccessor,
  CardFactory,
  MessageFactory,
} from 'botbuilder';
import { SSOCommandMap } from './commands/SSOCommandMap';
import { SEND_ZAP_COMMAND } from './commands/commandNames';
import {
  MAX_ZAP_MEMO_LENGTH,
  SendZapCommand,
  SendZap,
  allowanceBalanceSats,
  buildZapReceiptCard,
} from './commands/sendZapCommand';
import {
  ORPHANED_PROCESSING_AGE_MS,
  REASK_WINDOW_MS,
  ZapLedger,
  zapCardKey,
  zapKey,
  type ZapRequest,
} from './services/zapLedger';
import {
  everyRecipientPaid,
  hasUncertainRecipientOutcome,
  normalizeRecipientIds,
  processZapRecipient,
  validateSelfZap,
  type RecipientOutcome,
  type ZapRecipient,
} from './commands/zapRecipient';
import { notifyZapRecipients } from './services/recipientNotifier';
import {
  resolveZapMaxRecipients,
  validateRecipientCount,
  validateZapSubmit,
} from './commands/zapBudget';
import { ShowMyBalanceCommand } from './commands/showMyBalanceCommand';
import { ShowLeaderboardCommand } from './commands/showLeaderboardCommand';
import {
  CONNECT_CALENDAR_COMMAND,
  ConnectCalendarCommand,
  getStoredGraphToken,
} from './commands/connectCalendarCommand';
import {
  UserFacingError,
  assistantUnavailableGuide,
  genericErrorMessage,
  greetingGuide,
  isGreeting,
  unrecognizedCommandGuide,
  welcomeMessage,
} from './messages';
import { t } from './i18n';
import { runConversationalTurn } from './services/foundryAgentService';
import config from './config';
import { createReadOnlyTools } from './commands/agentTools';
import { createHash } from 'crypto';
import {
  getPerson,
  payZap,
  PaymentNotAttemptedError,
  PaymentNotSentError,
} from './services/peopleDirectory';
import {
  commandSubject,
  recordActivity,
  recordZapOutcome,
} from './services/pulse';

const ZAP_SUBMIT_ACTION = 'submitZaps';

// The conversational assistant needs a Foundry project and model. Without
// them, free text gets the command list instead of an error.
const assistantConfigured = (): boolean =>
  Boolean(config.foundryProjectEndpoint && config.foundryModel);

// The Teams message id is the upstream id of a reply; a synthetic activity
// without one falls back to its conversation, which is still stable.
// A recipient who was not paid, named in the turn's language.
const failureLine = (
  outcome: Extract<RecipientOutcome, { status: 'failed' }>,
  locale: string | undefined,
): string =>
  outcome.reason === 'no-receive-target'
    ? t(locale, 'recipientNoReceiveTarget', { name: outcome.label })
    : outcome.reason === 'self-zap'
      ? t(locale, 'recipientSelfZap', { name: outcome.label })
      : outcome.label;

// What asking the portal again about an `unknown` zap came to.
type ReaskOutcome =
  | {
      status: 'paid';
      label: string;
      receiver: User | null;
      request: ZapRequest;
    }
  | { status: 'not-sent'; label: string }
  | { status: 'already'; label: string }
  // reached: false when the request never left the bot (the ledger could
  // not be read, or the portal request could not be built).
  | { status: 'unknown'; label: string; reached: boolean };

// How long the background notification waits for a directory lookup.
const NOTIFY_LOOKUP_TIMEOUT_MS = 5000;

/** The recipient for a notification, or null when the lookup fails or is late. */
const lookUpForNotification = async (
  recipientId: string,
): Promise<User | null> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      getPerson(recipientId),
      new Promise<null>(resolve => {
        timer = setTimeout(resolve, NOTIFY_LOOKUP_TIMEOUT_MS, null);
      }),
    ]);
  } catch (error) {
    console.error(`Could not look up ${recipientId} to notify them.`, error);
    return null;
  } finally {
    clearTimeout(timer);
  }
};

const upstreamIdOf = (context: TurnContext): string =>
  context.activity.id ?? `${context.activity.conversation?.id}:no-id`;

//Reward Name Constants

const globalRewardName: string = process.env.LNBITS_POINTS_LABEL as string;
if (!globalRewardName) {
  throw new Error(
    'LNBITS_POINTS_LABEL is not set. Configure it in env/.env.dev (propagated to the bot by scripts/writeEnv.js).',
  );
}

export class TeamsBot extends TeamsActivityHandler {
  conversationState: ConversationState;
  userState: UserState;
  foundryConversationIdAccessor: StatePropertyAccessor<string | undefined>;
  // Durable per-recipient protection against paying from the same card twice.
  // Construction fails outside development when ZAPLIE_DATA_DIR is absent.
  private zapLedger = new ZapLedger();
  // Most people one card may pay. Resolved here so a malformed
  // ZAP_MAX_RECIPIENTS stops the bot from starting.
  private zapMaxRecipients = resolveZapMaxRecipients();
  // Work that outlives the turn (recipient notifications). Tracked so tests
  // can wait for it and so a shutdown hook could drain it; never awaited on
  // the request path.
  private backgroundWork = new Set<Promise<unknown>>();
  // Ledger keys of the `unknown` zaps a re-ask is asking about right now.
  // While a key is claimed no other turn of this process can change that
  // entry: a new submit cannot acquire an existing record, and only the claim
  // holder releases or resolves it. The bot runs as one process
  // (infra/azure.bicep); a second process would need the claim in the ledger.

  constructor() {
    super();

    // Define the state store for your bot.
    const memoryStorage = new MemoryStorage();
    // Create conversation and user state with in-memory storage provider.
    this.conversationState = new ConversationState(memoryStorage);
    this.userState = new UserState(memoryStorage);
    this.foundryConversationIdAccessor = this.conversationState.createProperty<
      string | undefined
    >('foundryConversationId');

    // Register commands
    SSOCommandMap.register(SEND_ZAP_COMMAND, new SendZapCommand());
    SSOCommandMap.register('show my balance', new ShowMyBalanceCommand());
    // "withdraw my zaps" is deliberately not registered (or listed in the
    // app manifests) until withdrawals actually work — see issue #293. The
    // command implementation is kept in commands/withdrawFundsCommand.ts.
    SSOCommandMap.register('show leaderboard', new ShowLeaderboardCommand());
    if (process.env.GRAPH_CONNECTION_NAME) {
      SSOCommandMap.register(
        CONNECT_CALENDAR_COMMAND,
        new ConnectCalendarCommand(),
      );
    }

    this.onMessage(async (context, next) => {
      console.log('Running onMessage ...');
      const botId = context.activity.recipient.id; // Bot's ID
      const senderId = context.activity.from.id; // Sender's ID

      // Check if the sender is the bot itself
      if (senderId === botId) {
        // Skip processing the bot's own messages
        await next();
        return;
      }

      // The reply follows the Teams client that sent the message: the raw
      // tag (e.g. "es-MX") decides the language and the number format.
      const locale = context.activity.locale;

      try {
        let textMessage = context.activity.text || '';
        const mentions = TurnContext.getMentions(context.activity);

        // Check if the bot is mentioned
        const botMentioned = mentions.some(
          mention => mention.mentioned.id === botId,
        );

        const failedRecipients: string[] = [];
        // Kept separate from the failures: an unconfirmed payment may have
        // settled, so it must never be presented as something to retry.
        const uncertainRecipients: string[] = [];

        if (botMentioned) {
          // Remove the mention from the text
          mentions.forEach(mention => {
            if (mention.mentioned.id === botId) {
              textMessage = textMessage.replace(mention.text, '').trim();
            }
          });
        }

        if (
          context.activity.value &&
          context.activity.value.action === ZAP_SUBMIT_ACTION
        ) {
          const cardId = context.activity.replyToId;
          // Teams usually stamps the tenant on the conversation, but some
          // activities carry it only in channelData. Read both before giving
          // up: the id is the same one, not a guess.
          const channelData = context.activity.channelData as
            { tenant?: { id?: string } } | undefined;
          const tenantId =
            context.activity.conversation.tenantId ?? channelData?.tenant?.id;
          const conversationId = context.activity.conversation.id;
          // All scope components are mandatory. Guessing a missing tenant,
          // conversation, or card id could merge unrelated submissions or
          // make a duplicate look new.
          if (!tenantId || !conversationId || !cardId) {
            await context.sendActivity(t(locale, 'zapCardUnidentified'));
            return;
          }
          const keyFor = (recipientId: string) =>
            zapKey({
              tenantId,
              conversationId,
              cardId,
              recipientId,
              action: ZAP_SUBMIT_ACTION,
            });
          // Kept on each record this card writes, so the card can tell when
          // a recipient outside this submit is still unsettled.
          const cardKey = zapCardKey({
            tenantId,
            conversationId,
            cardId,
            action: ZAP_SUBMIT_ACTION,
          });

          const currentUser: User | undefined = context.turnState.get('user');
          const receiverIds = normalizeRecipientIds(
            context.activity.value.zapReceiverId,
          );

          const zapMessage: unknown = context.activity.value.zapMessage;
          const zapAmount = context.activity.value.zapAmount;

          // The id is the sender's directory key: the portal pays from it and
          // the re-ask digest below is made from it. The Allowance wallet is
          // needed for new payments only (checked there): a re-ask goes
          // ahead without it and the portal replays the stored outcome.
          if (!currentUser?.id) {
            throw new UserFacingError('senderUnverified');
          }

          if (receiverIds.length === 0) {
            throw new UserFacingError('noRecipients');
          }

          if (receiverIds.includes(currentUser.id)) {
            throw new UserFacingError('selfZap');
          }

          // The whole card, before the ledger and the balance read: an
          // over-cap submit costs no LNbits call, leaves no ledger record, and
          // gets the same refusal when it is resubmitted (issue 444).
          validateRecipientCount(receiverIds.length, this.zapMaxRecipients);

          // The ledger key is unique per card and recipient, so the portal
          // pays a resubmitted card at most once too; a re-ask reuses it.
          const idempotencyKeyFor = (recipientId: string) =>
            createHash('sha256').update(keyFor(recipientId)).digest('hex');
          // Kept with an unknown entry: only the same sender may re-ask.
          const senderDigest = createHash('sha256')
            .update(currentUser.id)
            .digest('hex');

          // One ledger read for the whole card; both lists come from it, so
          // no recipient can be in both. Pending: no record yet. Re-asks: an
          // earlier submit of this card left the zap unknown, with the request
          // it made, for this sender, inside the re-ask window: asked again
          // with that request and key. The amount and memo on this card are
          // never used for them. An older unknown record is neither: it stays
          // for an admin.
          let earlier = await this.zapLedger.getMany(
            receiverIds.map(id => keyFor(id)),
          );
          const now = Date.now();
          // The card's age, from the first record the bot itself wrote for it
          // and from the time the bot stamped on the card when it built it. A
          // card kept in place after a partial payment can be pressed much
          // later; once it is older than the re-ask window it pays nobody new,
          // because a `paid` record does not live for ever and the portal
          // forgets its keys too. The stamp covers a card whose records were
          // pruned. It comes back through the client, so it is not proof:
          // forging it only lets a sender pay again from their own wallet,
          // which a new card does anyway. A card without the stamp (built
          // before it existed) keeps the ledger rule alone. Re-asks of
          // `unknown` records do not depend on it. Read before adoption, which
          // keeps each record's `at`, so the answer is the same after it.
          const firstRecordedAt = Math.min(
            ...Array.from(earlier.values(), entry => entry.at),
          );
          const issuedAt: unknown = context.activity.value.issuedAt;
          const cardExpired =
            (earlier.size > 0 && now - firstRecordedAt > REASK_WINDOW_MS) ||
            (typeof issuedAt === 'number' &&
              Number.isFinite(issuedAt) &&
              now - issuedAt > REASK_WINDOW_MS);
          // A `processing` record of this sender, inside the re-ask window,
          // that no live turn can still hold: the bot stopped mid-payment. It
          // kept its request, so it becomes `unknown` and is re-asked below
          // like one (https://github.com/knowall-ai/zaplie-bot/issues/571).
          // Not on an expired card: the portal may never have seen that
          // request, so its re-ask could be a first payment, and an expired
          // card pays nobody new.
          const orphans = receiverIds.filter(id => {
            const entry = earlier.get(keyFor(id));
            const age = now - (entry?.at ?? 0);
            return (
              entry?.state === 'processing' &&
              entry.request?.senderDigest === senderDigest &&
              age >= ORPHANED_PROCESSING_AGE_MS &&
              age <= REASK_WINDOW_MS &&
              !cardExpired
            );
          });
          if (orphans.length > 0) {
            for (const id of orphans) {
              await this.zapLedger.adoptOrphanedProcessing(keyFor(id));
            }
            earlier = await this.zapLedger.getMany(
              receiverIds.map(id => keyFor(id)),
            );
          }
          const pendingReceiverIds = receiverIds.filter(
            id => !earlier.has(keyFor(id)),
          );
          const reasks = receiverIds.flatMap(id => {
            const entry = earlier.get(keyFor(id));
            return entry?.state === 'unknown' &&
              entry.request !== undefined &&
              entry.request.senderDigest === senderDigest &&
              now - entry.at <= REASK_WINDOW_MS
              ? [{ id, request: entry.request, at: entry.at }]
              : [];
          });
          const handledSubmitMessage = async () =>
            (await hasUncertainRecipientOutcome(
              this.zapLedger,
              receiverIds,
              keyFor,
            ))
              ? t(locale, 'submitStillChecking')
              : t(locale, 'submitAlreadyHandled');
          if (pendingReceiverIds.length === 0 && reasks.length === 0) {
            await context.sendActivity(await handledSubmitMessage());
            return;
          }

          // Each confirmed payment with what it actually paid: a re-ask pays
          // its stored request, a new payment this card's amount and memo.
          const paidNow: {
            label: string;
            receiver: ZapRecipient | null;
            amountSats: number;
            memo: string;
            // Kept so a recipient whose lookup failed can still be notified.
            recipientId: string;
          }[] = [];
          const alreadyHandled: string[] = [];
          // Released by a re-ask the portal answered "not paid".
          const notSentRecipients: string[] = [];
          // Ledger keys a re-ask settled this turn (paid or released): no
          // longer unresolved, whatever the read above said.
          const settledByReask = new Set<string>();
          // Re-asks still not confirmed either way, by what the reply says:
          // whether the request reached the portal, and whether a later press
          // can still ask (the window counts from the first attempt).
          const reaskUnknown: Record<
            | 'reaskStillUnknown'
            | 'reaskStillUnknownClosed'
            | 'reaskNotReached'
            | 'reaskNotReachedClosed',
            string[]
          > = {
            reaskStillUnknown: [],
            reaskStillUnknownClosed: [],
            reaskNotReached: [],
            reaskNotReachedClosed: [],
          };
          const stillUnknown = (
            label: string,
            reached: boolean,
            firstAttemptAt: number,
          ) => {
            const closed = Date.now() - firstAttemptAt > REASK_WINDOW_MS;
            reaskUnknown[
              reached
                ? closed
                  ? 'reaskStillUnknownClosed'
                  : 'reaskStillUnknown'
                : closed
                  ? 'reaskNotReachedClosed'
                  : 'reaskNotReached'
            ].push(label);
          };
          const reaskUnknownLines = (): string[] =>
            (
              Object.entries(reaskUnknown) as [
                keyof typeof reaskUnknown,
                string[],
              ][]
            ).flatMap(([key, labels]) =>
              labels.length > 0
                ? [t(locale, key, { recipients: labels.join(', ') })]
                : [],
            );
          // New payments this turn that ended uncertain.
          const newUncertain: string[] = [];
          // A throw on one recipient must not hide what this turn already
          // confirmed for others: it is reported for that recipient, and
          // rethrown only when the turn has nothing else to say.
          let firstError: unknown;
          let outcomes = 0;

          // Recovery first: it uses neither this card's memo nor the balance.
          // Each re-ask decides on its own fresh read of the ledger; the read
          // above only picks the candidates.
          for (const { id: recId, at: firstAttemptAt } of reasks) {
            let outcome: ReaskOutcome;
            try {
              outcome = await this.reaskUnknownZap(
                currentUser,
                recId,
                keyFor(recId),
                idempotencyKeyFor(recId),
                senderDigest,
              );
            } catch (error) {
              // The entry stays as the ledger has it: still to be checked.
              console.error(`Re-ask for ${recId} failed.`, error);
              firstError ??= error;
              uncertainRecipients.push(`User ID: ${recId}`);
              // Past the first ledger read, so the portal was asked.
              stillUnknown(`User ID: ${recId}`, true, firstAttemptAt);
              continue;
            }
            if (outcome.status !== 'already') outcomes += 1;
            if (outcome.status === 'paid') {
              const { request } = outcome;
              recordZapOutcome('paid', keyFor(recId), request.amountSats);
              settledByReask.add(keyFor(recId));
              paidNow.push({
                label: outcome.label,
                receiver: outcome.receiver,
                amountSats: request.amountSats,
                memo: request.memo,
                recipientId: recId,
              });
            } else if (outcome.status === 'already') {
              // Another turn recorded and reported it.
              alreadyHandled.push(recId);
            } else if (outcome.status === 'not-sent') {
              settledByReask.add(keyFor(recId));
              notSentRecipients.push(outcome.label);
            } else {
              uncertainRecipients.push(outcome.label);
              stillUnknown(outcome.label, outcome.reached, firstAttemptAt);
            }
          }

          // New payments only: checked against this card and the live balance
          // (read after the re-asks, so it reflects a zap they confirmed). A
          // refusal here skips the new payments and is reported next to the
          // recovery outcome; with nothing recovered it is the whole answer,
          // exactly as before.
          let newPaymentRefusal: string | undefined;
          let newPayment: { amount: number; memo: string } | undefined;
          if (pendingReceiverIds.length > 0) {
            try {
              if (!currentUser.allowanceWallet?.id) {
                throw new UserFacingError('allowanceNotReady');
              }
              if (cardExpired) {
                // While a payment of this card is still unresolved, "nothing
                // was sent, start a new zap" would invite a second payment.
                // As the ledger stands after the re-asks above: one they paid
                // or released is no longer unresolved.
                const unresolved = Array.from(earlier.entries()).some(
                  ([key, entry]) =>
                    entry.state !== 'paid' && !settledByReask.has(key),
                );
                throw new UserFacingError(
                  unresolved ? 'zapCardExpiredNewOnly' : 'zapCardExpired',
                );
              }
              // The card marks the message required, but that check is
              // client-side and forgeable, and the message reaches both the
              // invoice and the receipt card.
              if (typeof zapMessage !== 'string' || zapMessage.trim() === '') {
                throw new UserFacingError('zapNeedsMessage');
              }
              // The card caps it too (maxLength), but that is client-side; the
              // portal would refuse each payment one by one.
              if (zapMessage.length > MAX_ZAP_MEMO_LENGTH) {
                throw new UserFacingError('zapMessageTooLong', {
                  max: MAX_ZAP_MEMO_LENGTH,
                });
              }
              newPayment = {
                memo: zapMessage,
                amount: validateZapSubmit(
                  zapAmount,
                  pendingReceiverIds.length,
                  await allowanceBalanceSats(currentUser),
                  globalRewardName,
                ),
              };
            } catch (error) {
              if (reasks.length === 0) {
                throw error;
              }
              if (error instanceof UserFacingError) {
                // Next to a recovery outcome: not "D'oh! ... no zaps were
                // sent" right after a confirmed payment.
                newPaymentRefusal = t(locale, 'restOfCard', {
                  message: error.localized(locale),
                });
              } else {
                console.error(
                  'New payments were skipped after a re-ask; the re-ask outcome stands.',
                  error,
                );
                newPaymentRefusal = genericErrorMessage(locale);
              }
            }
          }

          if (newPayment) {
            const { amount, memo } = newPayment;
            for (const recId of pendingReceiverIds) {
              const request: ZapRequest = {
                amountSats: amount,
                memo,
                senderDigest,
              };
              const paid: { receiver: ZapRecipient | null } = {
                receiver: null,
              };
              let outcome: RecipientOutcome;
              try {
                outcome = await processZapRecipient({
                  ledger: this.zapLedger,
                  entryKey: keyFor(recId),
                  recipientId: recId,
                  getReceiver: () => getPerson(recId),
                  validateReceiver: receiver =>
                    validateSelfZap(currentUser, receiver),
                  pay: receiver =>
                    SendZap(
                      currentUser,
                      receiver as User,
                      memo,
                      amount,
                      context,
                      false,
                      globalRewardName,
                      idempotencyKeyFor(recId),
                    ),
                  onPaid: async receiver => {
                    paid.receiver = receiver;
                  },
                  request,
                  card: cardKey,
                });
              } catch (error) {
                console.error(`Zap to ${recId} failed.`, error);
                firstError ??= error;
                const label = `User ID: ${recId}`;
                // A record left behind (or a ledger that cannot be read) may
                // stand for a payment: it needs checking, never a retry.
                const left = await this.zapLedger
                  .get(keyFor(recId))
                  .catch(() => 'unreadable' as const);
                if (left === undefined) {
                  failedRecipients.push(label);
                } else {
                  recordZapOutcome('needs-checking', keyFor(recId), amount);
                  uncertainRecipients.push(label);
                  newUncertain.push(label);
                }
                continue;
              }
              if (outcome.status !== 'skipped') outcomes += 1;

              if (outcome.status !== 'skipped') {
                recordZapOutcome(outcome.status, keyFor(recId), amount);
              }
              if (outcome.status === 'skipped') {
                alreadyHandled.push(recId);
              } else if (outcome.status === 'paid') {
                paidNow.push({
                  label: outcome.label,
                  receiver: paid.receiver,
                  amountSats: amount,
                  memo,
                  recipientId: recId,
                });
              } else if (outcome.status === 'needs-checking') {
                uncertainRecipients.push(outcome.label);
                newUncertain.push(outcome.label);
              } else {
                failedRecipients.push(failureLine(outcome, locale));
              }
            }
          }

          // Nothing confirmed, released or left to check besides the failure: a
          // plain failure answers exactly as before. A recipient left uncertain
          // (a record the failure left behind) may stand for a payment, so the
          // replies below say so instead.
          if (
            firstError !== undefined &&
            outcomes === 0 &&
            uncertainRecipients.length === 0 &&
            newPaymentRefusal === undefined
          ) {
            throw firstError;
          }

          const successfulRecipients = paidNow.map(payment => payment.label);
          // A released recipient can be paid by pressing this card again only
          // while the card still takes new payments.
          const notSentLine = () =>
            t(
              locale,
              !cardExpired
                ? 'notSentResubmit'
                : notSentRecipients.length === 1
                  ? 'notSentStartNewOne'
                  : 'notSentStartNewMany',
              { recipients: notSentRecipients.join(', ') },
            );

          // Nothing new happened: every recipient was skipped or recorded by
          // another turn, and every re-ask is still unknown.
          if (
            successfulRecipients.length === 0 &&
            notSentRecipients.length === 0 &&
            failedRecipients.length === 0 &&
            newUncertain.length === 0 &&
            newPaymentRefusal === undefined
          ) {
            const unknownLines = reaskUnknownLines();
            await context.sendActivity(
              unknownLines.length > 0
                ? unknownLines.join(' ')
                : await handledSubmitMessage(),
            );
            return;
          }

          // Nothing was confirmed this time: the card must not turn green.
          if (successfulRecipients.length === 0) {
            await context.sendActivity(
              [
                uncertainRecipients.length > 0
                  ? t(locale, 'noZapsConfirmed')
                  : t(locale, 'noZapsSent'),
                failedRecipients.length > 0
                  ? t(locale, 'couldNotComplete', {
                      recipients: failedRecipients.join(', '),
                    })
                  : '',
                notSentRecipients.length > 0 ? notSentLine() : '',
                ...reaskUnknownLines(),
                newUncertain.length > 0
                  ? t(locale, 'outcomeUncertain', {
                      recipients: newUncertain.join(', '),
                    })
                  : '',
                newPaymentRefusal ?? '',
              ]
                .filter(Boolean)
                .join(' '),
            );
            return;
          }
          if (notSentRecipients.length > 0) {
            failedRecipients.push(notSentLine());
          }
          const [firstPaid] = paidNow;
          const sameAmount = paidNow.every(
            payment => payment.amountSats === firstPaid.amountSats,
          );
          const sentAmount = sameAmount
            ? firstPaid.amountSats
            : paidNow.reduce((sum, payment) => sum + payment.amountSats, 0);
          // While anything on the card is unresolved (failed, not sent,
          // refused, still uncertain, or a selected recipient with no record
          // at all) the original card stays, so a resubmit keeps the same card
          // id and keys and can recover the rest; the receipt is posted as a
          // new message. Paid recipients are skipped by the ledger on that
          // resubmit. The card itself becomes the receipt only when every
          // selected recipient is recorded as paid and no record of the card
          // is unsettled, a recipient left out of this submit included (their
          // re-ask lives on this card).
          const keepCardOnLedgerError = (error: unknown): boolean => {
            // The payments above are recorded; an unreadable ledger keeps the
            // card and must not cost the sender their receipt.
            console.error(
              'The ledger could not be read for the receipt; the card is kept.',
              error,
            );
            return true;
          };
          const cardStillNeeded =
            failedRecipients.length > 0 ||
            newPaymentRefusal !== undefined ||
            uncertainRecipients.length > 0 ||
            !(await everyRecipientPaid(
              this.zapLedger,
              receiverIds,
              keyFor,
            ).catch(error => !keepCardOnLedgerError(error))) ||
            (await this.zapLedger
              .hasUnsettledOnCard(cardKey)
              .catch(keepCardOnLedgerError));
          // Past this point the money has moved. Everything that follows is
          // presentation — a balance read and a card update — so a failure in
          // it must not reach the handler's catch and tell the user the zap
          // did not work. sendZapCommand isolates its post-settlement work the
          // same way, for the same reason.
          const sendReceipt = async (): Promise<void> => {
            //fetch remainingBalance
            // An unreadable balance leaves the row out; the receipt still goes.
            const remainingBalance = await allowanceBalanceSats(
              currentUser,
            ).catch(error => {
              console.error(
                'The balance could not be read for the receipt.',
                error,
              );
              return Number.NaN;
            });
            console.log('Remaining Balance:', remainingBalance);

            // A read-only receipt for the recipients this submit processed.
            // Recipients already settled by an earlier submit of the same card
            // were skipped and are not relisted.
            const receiptCard = buildZapReceiptCard(
              {
                recipients: successfulRecipients,
                failedRecipients,
                uncertainRecipients,
                message: firstPaid.memo,
                amount: firstPaid.amountSats,
                remainingBalance,
                rewardName: globalRewardName,
                payments: paidNow.map(payment => ({
                  name: payment.label,
                  amount: payment.amountSats,
                  message: payment.memo,
                })),
              },
              locale,
            );

            const receiptMessage = MessageFactory.attachment(
              CardFactory.adaptiveCard(receiptCard),
            );
            if (cardStillNeeded) {
              await context.sendActivity(receiptMessage);
              return;
            }
            receiptMessage.id = context.activity.replyToId;
            await context.updateActivity(receiptMessage);
          };

          try {
            await sendReceipt();
          } catch (error) {
            console.error(
              'The zaps settled but the receipt card could not be sent; ' +
                'the payments stand and the ledger keeps them recorded as paid.',
              error,
            );
          }

          // Sent whether or not the receipt could be shown: the zaps really
          // were sent, and saying otherwise would be the wrong answer. A
          // refusal of this card's new payments follows the recovery outcome.
          // A failure to send it is logged: the recipients are still told.
          try {
            await context.sendActivity(
              [
                sameAmount
                  ? t(locale, 'zapSent', {
                      amount: sentAmount,
                      rewardName: globalRewardName,
                    })
                  : t(locale, 'zapSentTotal', {
                      amount: sentAmount,
                      count: paidNow.length,
                      rewardName: globalRewardName,
                    }),
                newPaymentRefusal ?? '',
              ]
                .filter(Boolean)
                .join(' '),
            );
          } catch (error) {
            console.error(
              'The zaps settled but the success message could not be sent; the recipients are still told.',
              error,
            );
          }

          // Last, so a slow or refused Teams call never delays the receipt
          // above, and after markPaid by construction. Best effort: a few
          // recipients at a time, each bounded by a timeout, each with its
          // own outcome. Each recipient is told their own amount and message.
          //
          // Not awaited: Teams must get this turn's HTTP response within 15 s,
          // and a notification is bounded by NOTIFY_TIMEOUT_MS per recipient
          // plus a 429 retry, so a slow Teams call would otherwise push a
          // 3-recipient submit past the limit (issue 444). The sender's
          // receipt and success line are already sent, the ledger already
          // says paid, and the notifier never throws by contract; the catch
          // is for a bug in the notifier itself.
          this.trackBackgroundWork(
            Promise.all(
              paidNow.map(async payment => {
                // A re-ask whose lookup failed paid all the same: look the
                // recipient up again here, bounded, off the turn.
                const recipient =
                  payment.receiver ??
                  (await lookUpForNotification(payment.recipientId));
                return recipient
                  ? [
                      {
                        recipient,
                        senderName: currentUser.displayName,
                        amount: payment.amountSats,
                        rewardName: globalRewardName,
                        message: payment.memo,
                      },
                    ]
                  : [];
              }),
            )
              .then(notifications =>
                notifyZapRecipients(context, notifications.flat()),
              )
              .catch(error => {
                console.error(
                  'Recipient notifications failed after the turn ended; the payments stand.',
                  error,
                );
              }),
          );
        }

        // Trigger command by IM text. Matching is tolerant: whitespace is
        // collapsed and a message that starts with a known command (e.g.
        // "send zap to bob") runs that command.
        if (textMessage) {
          const commandName = SSOCommandMap.matchName(textMessage);
          const command =
            commandName === undefined
              ? undefined
              : SSOCommandMap.get(commandName);
          if (commandName !== undefined && command) {
            await command.execute(context);
            recordActivity({
              activityType: 'chat.answered',
              title: `Answered command · ${commandSubject(commandName)}`,
              level: 'success',
              subject: commandSubject(commandName),
              channel: 'teams',
              upstreamId: upstreamIdOf(context),
            });
          } else if (
            context.activity.conversation.conversationType === 'personal' &&
            assistantConfigured()
          ) {
            // Free text with no command match falls back to the
            // conversational agent, but only in 1:1 chats: ConversationState
            // (and therefore the Foundry conversation) is keyed per
            // conversation, so a team or groupchat would otherwise share one
            // agent thread across unrelated teammates. A deployment without
            // the assistant gets the command guide below instead. A failed
            // assistant turn sends the guide itself and records chat.failed.
            if (await this.replyConversationally(context, textMessage)) {
              recordActivity({
                activityType: 'chat.answered',
                title: 'Answered question · assistant',
                level: 'success',
                subject: 'assistant',
                channel: 'teams',
                upstreamId: upstreamIdOf(context),
              });
            }
          } else {
            const commandNames = SSOCommandMap.commandNames();
            await context.sendActivity(
              isGreeting(textMessage)
                ? greetingGuide(commandNames, locale)
                : unrecognizedCommandGuide(commandNames, locale),
            );
            recordActivity({
              activityType: 'chat.answered',
              title: 'Answered question · command-guide',
              level: 'info',
              subject: 'command-guide',
              channel: 'teams',
              upstreamId: upstreamIdOf(context),
            });
          }
        }
      } catch (error) {
        console.error('Error in onMessage handler:', error);
        const userFacing = error instanceof UserFacingError;
        recordActivity({
          activityType: 'chat.failed',
          title: userFacing
            ? 'Turned down a request · teams'
            : 'Failed to handle a message · teams',
          level: userFacing ? 'warning' : 'error',
          subject: userFacing ? 'user-facing' : 'internal',
          channel: 'teams',
          upstreamId: upstreamIdOf(context),
        });
        await context.sendActivity(
          error instanceof UserFacingError
            ? t(locale, 'userFacingError', {
                message: error.localized(locale),
              })
            : genericErrorMessage(locale),
        );
      }

      await next();
    });

    // Welcome message when the bot itself is installed/added to a chat,
    // team or group conversation.
    this.onMembersAdded(async (context, next) => {
      const botId = context.activity.recipient?.id;
      const membersAdded = context.activity.membersAdded ?? [];
      if (membersAdded.some(member => member.id === botId)) {
        await context.sendActivity(
          welcomeMessage(SSOCommandMap.commandNames(), context.activity.locale),
        );
      }
      await next();
    });
  }

  async run(context: TurnContext) {
    try {
      await super.run(context);

      // Save any state changes. The load happened during the execution of the Dialog.
      await this.conversationState.saveChanges(context, false);
      await this.userState.saveChanges(context, false);
    } catch (error) {
      console.error('Error in run method:', error);
      await context.sendActivity(genericErrorMessage(context.activity.locale));
    }
  }

  /**
   * Asks the portal again about a zap an earlier submit left `unknown`: the
   * request the ledger holds and the same idempotency key, so the portal
   * replays what happened and never pays twice. One re-ask per entry at a
   * time across every bot process sharing the ledger (the ledger's re-ask
   * claim, decided under its lock right before the request): an entry that is
   * being re-asked, was settled, released or replaced meanwhile, belongs to
   * another sender or has left the window is `already`, and the portal is not
   * asked. Paid moves the entry to paid (`already` when another
   * turn recorded it first: only one turn reports a payment); not paid
   * releases it for a new submit; anything else leaves it unknown. A local
   * refusal before the request (a plain error or PaymentNotAttemptedError,
   * never PaymentNotSentError) leaves it unknown too.
   */
  private async reaskUnknownZap(
    sender: User,
    recipientId: string,
    entryKey: string,
    idempotencyKey: string,
    senderDigest: string,
  ): Promise<ReaskOutcome> {
    let receiver: User | null = null;
    try {
      receiver = await getPerson(recipientId);
    } catch (error) {
      // The name is only for the receipt; the re-ask goes ahead.
      console.error(`Could not look up ${recipientId} for a re-ask.`, error);
    }
    const label = receiver?.displayName || `User ID: ${recipientId}`;
    let request: ZapRequest | undefined;
    try {
      request = await this.zapLedger.claimReask(
        entryKey,
        senderDigest,
        Date.now(),
      );
    } catch (error) {
      // The portal is not asked: the entry stays as the ledger has it.
      console.error(
        `Re-ask for ${recipientId} could not read the ledger.`,
        error,
      );
      return { status: 'unknown', label, reached: false };
    }
    if (request === undefined) {
      return { status: 'already', label };
    }
    try {
      let paymentHash: string;
      try {
        paymentHash = await payZap({
          senderOid: sender.id,
          recipientOid: recipientId,
          amountSats: request.amountSats,
          memo: request.memo,
          idempotencyKey,
        });
      } catch (error) {
        if (error instanceof PaymentNotSentError) {
          await this.zapLedger.releaseUnknown(entryKey);
          return { status: 'not-sent', label };
        }
        console.error(`Re-ask for ${recipientId} is still unknown.`, error);
        return {
          status: 'unknown',
          label,
          reached: !(error instanceof PaymentNotAttemptedError),
        };
      }
      const recorded = await this.zapLedger.resolveUnknownPaid(
        entryKey,
        paymentHash,
      );
      return recorded
        ? { status: 'paid', label, receiver, request }
        : { status: 'already', label };
    } finally {
      // A claim left behind (this write failing) expires on its own after
      // REASK_CLAIM_TTL_MS; the outcome above stands either way.
      await this.zapLedger.releaseReaskClaim(entryKey).catch(error => {
        console.error(
          `Re-ask claim for ${recipientId} could not be released.`,
          error,
        );
      });
    }
  }

  private trackBackgroundWork(work: Promise<unknown>): void {
    const tracked = work.finally(() => this.backgroundWork.delete(tracked));
    this.backgroundWork.add(tracked);
  }

  /** Resolves once every tracked background task has settled. For tests. */
  async settleBackgroundWork(): Promise<void> {
    while (this.backgroundWork.size > 0) {
      await Promise.allSettled([...this.backgroundWork]);
    }
  }

  // Returns true when the assistant answered, false when it failed and the
  // user was sent the command guide instead.
  private async replyConversationally(
    context: TurnContext,
    textMessage: string,
  ): Promise<boolean> {
    const existingConversationId = await this.foundryConversationIdAccessor.get(
      context,
      undefined,
    );
    const commandNames = SSOCommandMap.commandNames();
    const locale = context.activity.locale;
    let result: Awaited<ReturnType<typeof runConversationalTurn>>;
    try {
      result = await runConversationalTurn(
        textMessage,
        existingConversationId,
        createReadOnlyTools(),
        context,
        commandNames,
      );
    } catch (error) {
      // A failed turn can leave a dangling/invalid Foundry conversation id;
      // clear it so the next message starts fresh. The failure is still logged
      // and recorded as a warning, but the commands do not need the
      // assistant, so the user gets them rather than a generic error.
      await this.foundryConversationIdAccessor.set(context, undefined);
      console.error(
        'The assistant failed; sending the command guide instead:',
        error,
      );
      recordActivity({
        activityType: 'chat.failed',
        title: 'Assistant unavailable · sent the command guide',
        level: 'warning',
        subject: 'assistant-unavailable',
        channel: 'teams',
        upstreamId: upstreamIdOf(context),
      });
      await context.sendActivity(
        assistantUnavailableGuide(commandNames, locale),
      );
      return false;
    }
    await this.foundryConversationIdAccessor.set(
      context,
      result.foundryConversationId,
    );
    await context.sendActivity(result.replyText || t(locale, 'agentNoReply'));
    return true;
  }

  async handleTeamsSigninVerifyState(
    context: TurnContext,
    query: SigninStateVerificationQuery,
  ) {
    if (!process.env.GRAPH_CONNECTION_NAME) return;
    const token = await getStoredGraphToken(context, query.state);
    const locale = context.activity.locale;
    await context.sendActivity(
      token
        ? t(locale, 'workSignalsConnected')
        : t(locale, 'signInFailed', { command: CONNECT_CALENDAR_COMMAND }),
    );
  }

  async handleTeamsSigninTokenExchange(
    _context: TurnContext,
    _query: SigninStateVerificationQuery,
  ) {
    try {
      // Your logic here for handling token exchange
    } catch (error) {
      console.error('Error in handleTeamsSigninTokenExchange:', error);
    }
  }
}
