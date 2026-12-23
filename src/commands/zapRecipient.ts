import { ZapLedger, type ZapRequest } from '../services/zapLedger';
import { PaymentOutcomeUnknownError } from './sendZapCommand';

// Why a recipient was not paid, for the caller to put in the turn's
// language: a reason code, never English text.
export type RecipientFailure = 'no-receive-target' | 'self-zap';

export type RecipientOutcome =
  | { status: 'skipped' }
  | { status: 'paid'; label: string }
  | { status: 'failed'; label: string; reason?: RecipientFailure }
  | { status: 'needs-checking'; label: string };

export interface RecipientDeps {
  ledger: ZapLedger;
  entryKey: string;
  recipientId: string;
  // Typed as nullable on purpose: the directory lookup can legitimately miss.
  getReceiver: () => Promise<ZapRecipient | null>;
  validateReceiver?: (receiver: ZapRecipient) => RecipientFailure | null;
  pay: (receiver: ZapRecipient) => Promise<{ paymentHash: string }>;
  // What was asked (amount, memo, sender digest), kept with the entry from
  // the start, so a resubmit can ask the portal again with exactly that
  // request after an unknown answer or a crash mid-payment.
  request?: ZapRequest;
  // The card's key (zapCardKey), kept on the record.
  card?: string;
  // Runs once the payment is recorded as paid, for work that must neither
  // delay nor change that record (collecting the recipient for their
  // notification). A failure here is logged and the outcome stays paid.
  onPaid?: (receiver: ZapRecipient) => Promise<unknown>;
}

export interface ZapRecipient {
  id?: string;
  aadObjectId?: string;
  displayName?: string;
  // Registered a Lightning address or an invoice key in the portal.
  canReceive?: boolean;
}

export const validateSelfZap = (
  sender: Pick<ZapRecipient, 'id' | 'aadObjectId'>,
  receiver: Pick<ZapRecipient, 'id' | 'aadObjectId'>,
): RecipientFailure | null => {
  const sameUserId = Boolean(sender.id && receiver.id === sender.id);
  const sameAadObjectId = Boolean(
    sender.aadObjectId && receiver.aadObjectId === sender.aadObjectId,
  );
  return sameUserId || sameAadObjectId ? 'self-zap' : null;
};

// Recipient ids are Entra object ids (the people directory's key), which are
// plain tokens. The card's ids are client controlled and end up in portal
// directory paths, so anything else (a "/", "?", "%" or "..") is dropped here
// rather than trusted (https://github.com/knowall-ai/zaplie-bot/issues/441).
// They are lower-cased first: the directory keys people by the lower-case id,
// so two spellings of one id are one recipient, one ledger key and one
// idempotency key.
const LNBITS_USER_ID_PATTERN = /^[a-z0-9_-]{1,128}$/;

export const normalizeRecipientIds = (rawReceiverIds: unknown): string[] => {
  const submittedReceiverIds = Array.isArray(rawReceiverIds)
    ? rawReceiverIds
    : typeof rawReceiverIds === 'string'
      ? rawReceiverIds.split(',')
      : [];

  return Array.from(
    new Set(
      submittedReceiverIds
        .filter((id): id is string => typeof id === 'string')
        .map(id => id.trim().toLowerCase())
        .filter(id => LNBITS_USER_ID_PATTERN.test(id)),
    ),
  );
};

// Both helpers read the whole card's recipients in one store read rather than
// one read per recipient.
export const getPendingRecipientIds = async (
  ledger: ZapLedger,
  recipientIds: string[],
  entryKey: (recipientId: string) => string,
): Promise<string[]> => {
  const entries = await ledger.getMany(recipientIds.map(id => entryKey(id)));
  return recipientIds.filter(id => !entries.has(entryKey(id)));
};

export const hasUncertainRecipientOutcome = async (
  ledger: ZapLedger,
  recipientIds: string[],
  entryKey: (recipientId: string) => string,
): Promise<boolean> => {
  const entries = await ledger.getMany(recipientIds.map(id => entryKey(id)));
  return Array.from(entries.values()).some(
    entry => entry.state === 'processing' || entry.state === 'unknown',
  );
};

// True only when every one of these recipients has a `paid` record. A
// recipient with no record (never paid, or released) is unfinished work.
export const everyRecipientPaid = async (
  ledger: ZapLedger,
  recipientIds: string[],
  entryKey: (recipientId: string) => string,
): Promise<boolean> => {
  const entries = await ledger.getMany(recipientIds.map(id => entryKey(id)));
  return recipientIds.every(id => entries.get(entryKey(id))?.state === 'paid');
};

// One recipient of a zap card. Extracted from the submitZaps loop so the
// ledger transitions are exercised by tests rather than re-implemented in them.
export async function processZapRecipient({
  ledger,
  entryKey,
  recipientId,
  getReceiver,
  validateReceiver,
  pay,
  onPaid,
  request,
  card,
}: RecipientDeps): Promise<RecipientOutcome> {
  if (!(await ledger.tryAcquire(entryKey, card, request))) {
    return { status: 'skipped' };
  }

  let receiver;
  try {
    receiver = await getReceiver();
  } catch (error) {
    // Nothing was paid, so the slot must be freed for a retry.
    await ledger.releaseIfProcessing(entryKey);
    throw error;
  }

  const label = receiver?.displayName || `User ID: ${recipientId}`;

  if (!receiver) {
    await ledger.releaseIfProcessing(entryKey);
    return { status: 'failed', label };
  }
  if (!receiver.canReceive) {
    await ledger.releaseIfProcessing(entryKey);
    return { status: 'failed', label, reason: 'no-receive-target' };
  }

  const validationError = validateReceiver?.(receiver);
  if (validationError) {
    await ledger.releaseIfProcessing(entryKey);
    return { status: 'failed', label, reason: validationError };
  }

  let paid;
  try {
    paid = await pay(receiver);
  } catch (error) {
    if (error instanceof PaymentOutcomeUnknownError) {
      // The payment may already have settled, so a blind retry is unsafe; the
      // request is kept so a resubmit can ask the portal again with it.
      await ledger.markUnknown(entryKey, request);
      console.error(`Zap to ${recipientId} ended in an unknown state.`, error);
      return { status: 'needs-checking', label };
    }
    // Failed before reaching LNbits: safe to retry.
    await ledger.releaseIfProcessing(entryKey);
    console.error(`Zap to ${recipientId} failed before payment.`, error);
    return { status: 'failed', label };
  }

  // Recorded as soon as the hash is confirmed and before any card update, so a
  // UI failure cannot make a settled payment retryable.
  if (!(await ledger.markPaid(entryKey, paid.paymentHash))) {
    // A re-ask of this record (adopted while this turn was slow) already
    // recorded and reported the same payment: nothing new to say or do.
    return { status: 'skipped' };
  }
  if (onPaid) {
    try {
      await onPaid(receiver);
    } catch (error) {
      console.error(
        `Post-payment work for ${recipientId} failed; the payment stands.`,
        error,
      );
    }
  }
  return { status: 'paid', label };
}
