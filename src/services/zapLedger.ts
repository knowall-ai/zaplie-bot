import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { DataDirError, resolveDataDir } from './dataDir';
import {
  ensureDataDirectory,
  isErrnoException,
  LedgerFile,
  recoverStaleLock,
  resolveStaleLockMs,
  sweepStaleTemporaries,
  validateDuration,
  withStoreLock,
  writeAtomically,
} from './ledgerFile';

const STORE_VERSION = 1;
const STORE_FILENAME = 'bot-zap-ledger.json';
const DEFAULT_LOCK_RETRY_MS = 20;
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
// A transition that records an already-settled payment can never be safely
// abandoned: giving up leaves the recipient `processing` forever, which no
// retry may clear. It waits far longer than a submit does, and says so
// periodically instead of failing quietly.
export const DEFAULT_SETTLE_LOCK_TIMEOUT_MS = 10 * 60 * 1000;
// Every write re-serialises the whole store, so an unbounded file eventually
// makes each transition slow enough to queue submits past the lock timeout.
// A `paid` record only has to outlive the card that produced it; ninety days
// is far beyond any adaptive card anyone will still click. `processing` and
// `unknown` are never pruned - they are the ones a human still has to settle.
const DEFAULT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const HASH_PATTERN = /^[a-f0-9]{64}$/;
// How long after the first attempt a resubmitted card may ask the portal again
// about an `unknown` zap (and, once the card holds any record, pay anyone new).
// The portal must remember a paid key longer than this, or a late re-ask would
// be new work: it refuses ZAP_IDEMPOTENCY_TTL_DAYS below 2
// (tabs/backend/zapIdempotencyStore.js). After the window an admin reconciles.
export const REASK_WINDOW_MS = 24 * 60 * 60 * 1000;
// A `processing` record this old was left by a bot process that stopped
// between writing it and recording the portal's answer (a restart, a deploy,
// an out-of-memory kill): no live turn still holds it. Longer than everything
// a live turn can spend on it, about 11 minutes at worst: the directory
// lookup (10 s), the payment request (25 s, counted twice for margin) and the
// settle lock wait (DEFAULT_SETTLE_LOCK_TIMEOUT_MS, 10 min), so a slow
// payment is never mistaken for an orphan. Only such a record that kept its
// request can be re-asked from the card, like an `unknown` one.
export const ORPHANED_PROCESSING_AGE_MS = 15 * 60 * 1000;
// How long a re-ask claim holds (claimReask). Longer than a re-ask can take:
// the payment request (25 s) and the settle lock wait of recording its answer
// (10 min). A claim older than this was left by a process that stopped
// mid-re-ask and is taken over.
export const REASK_CLAIM_TTL_MS = 15 * 60 * 1000;
const CLAIMS_VERSION = 1;
const IDENTIFIER_PATTERN = /^\S{1,256}$/;
const KEY_PART_MAX_LENGTH = 1_024;

export type ZapEntryState = 'processing' | 'paid' | 'unknown';

// What an `unknown` zap asked the portal for, so a resubmitted card can ask
// again with exactly that request and the same idempotency key (the portal
// replays its stored outcome and never pays twice). The memo is the sender's
// own text, kept because the portal's request digest includes it; the sender
// is kept only as a digest, enough to refuse a re-ask from anyone else.
export interface ZapRequest {
  amountSats: number;
  memo: string;
  senderDigest: string;
}

export interface ZapEntry {
  state: ZapEntryState;
  paymentHash?: string;
  at: number;
  request?: ZapRequest;
  // The card the record belongs to (zapCardKey: a digest, never the raw
  // ids), so a card can stay in place while any of its records is unsettled,
  // including a recipient left out of a later submit. Records written before
  // it existed have none and stay valid.
  card?: string;
}

const MAX_MEMO_LENGTH = 500;

const validateRequest = (value: unknown): ZapRequest => {
  if (
    !isRecord(value) ||
    Object.keys(value).sort().join(',') !== 'amountSats,memo,senderDigest' ||
    typeof value.amountSats !== 'number' ||
    !Number.isSafeInteger(value.amountSats) ||
    value.amountSats <= 0 ||
    typeof value.memo !== 'string' ||
    value.memo.length > MAX_MEMO_LENGTH ||
    typeof value.senderDigest !== 'string' ||
    !HASH_PATTERN.test(value.senderDigest)
  ) {
    throw new ZapLedgerError('Zap ledger request is invalid');
  }
  return {
    amountSats: value.amountSats,
    memo: value.memo,
    senderDigest: value.senderDigest,
  };
};

interface ZapStore {
  version: typeof STORE_VERSION;
  records: Record<string, ZapEntry>;
}

export interface ZapKeyParts {
  tenantId: string;
  conversationId: string;
  cardId: string;
  recipientId: string;
  action: string;
}

export type ZapCardKeyParts = Omit<ZapKeyParts, 'recipientId'>;

export interface ZapLedgerOptions {
  storePath?: string;
  lockRetryMs?: number;
  lockTimeoutMs?: number;
  // Lock wait for transitions that record an outcome LNbits has already
  // decided. Separate from lockTimeoutMs on purpose: a submit may fail, a
  // settled payment may not.
  settleLockTimeoutMs?: number;
  // How long a `paid` record is kept. 0 disables pruning entirely.
  retentionMs?: number;
  // At startup a lock file older than this is removed as crash-left. Defaults
  // to ZAPLIE_LEDGER_STALE_LOCK_MS, else 30 s. 0 disables it.
  staleLockMs?: number;
  now?: () => number;
}

export class ZapLedgerError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'ZapLedgerError';
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasControlCharacter = (value: string): boolean =>
  Array.from(value).some(character => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint <= 31 || codePoint === 127;
  });

const requireKeyPart = (name: string, value: unknown): string => {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > KEY_PART_MAX_LENGTH ||
    hasControlCharacter(value)
  ) {
    throw new ZapLedgerError(`Zap ledger ${name} is invalid`);
  }
  return value;
};

// The digest binds the logical Teams action without writing tenant, activity,
// conversation, or recipient identifiers to disk. JSON encoding avoids the
// delimiter collisions possible with concatenated untrusted identifiers.
export const zapKey = (parts: ZapKeyParts): string => {
  const scope = [
    requireKeyPart('tenant id', parts.tenantId),
    requireKeyPart('conversation id', parts.conversationId),
    requireKeyPart('card id', parts.cardId),
    requireKeyPart('recipient id', parts.recipientId),
    requireKeyPart('action', parts.action),
  ];
  return createHash('sha256')
    .update(`zaplie:bot-zap:v1\u0000${JSON.stringify(scope)}`)
    .digest('hex');
};

const CARD_KEY_PARTS = ['tenantId', 'conversationId', 'cardId', 'action'];

// One card's digest, kept on each of its records (`card`). Same encoding as
// zapKey with its own prefix, so a card key is never a record key. Exactly
// the four parts: a misspelt one (`cardID`) or a record's `recipientId` is
// refused rather than ignored, so it can never quietly name another card.
export const zapCardKey = (parts: ZapCardKeyParts): string => {
  const unknown = Object.keys(parts).filter(
    key => !CARD_KEY_PARTS.includes(key),
  );
  if (unknown.length > 0) {
    throw new ZapLedgerError(
      `Zap card key has unknown parts: ${unknown.join(', ')}`,
    );
  }
  const scope = [
    requireKeyPart('tenant id', parts.tenantId),
    requireKeyPart('conversation id', parts.conversationId),
    requireKeyPart('card id', parts.cardId),
    requireKeyPart('action', parts.action),
  ];
  return createHash('sha256')
    .update(`zaplie:bot-zap-card:v1\u0000${JSON.stringify(scope)}`)
    .digest('hex');
};

// The ledger resolves ZAPLIE_DATA_DIR through the shared resolver so every
// on-disk store agrees: one rule, one place to change it. Resolution
// failures are re-raised as ZapLedgerError so every caller of this module sees
// a single error type.
export const resolveZapLedgerStorePath = (
  environment: NodeJS.ProcessEnv = process.env,
  workingDirectory = process.cwd(),
): string => {
  try {
    return path.join(
      resolveDataDir(environment, workingDirectory),
      STORE_FILENAME,
    );
  } catch (error) {
    if (error instanceof DataDirError) {
      throw new ZapLedgerError(error.message, error);
    }
    throw error;
  }
};

const validateCard = (value: unknown): string => {
  if (typeof value !== 'string' || !HASH_PATTERN.test(value)) {
    throw new ZapLedgerError('Zap ledger card is invalid');
  }
  return value;
};

const validateEntry = (value: unknown): ZapEntry => {
  if (!isRecord(value)) {
    throw new ZapLedgerError('Zap ledger entry is invalid');
  }
  // Optional on every state: checked here, then left out of the shape checks.
  const card = value.card === undefined ? undefined : validateCard(value.card);
  const withCard = (entry: ZapEntry): ZapEntry =>
    card === undefined ? entry : { ...entry, card };
  const keys = Object.keys(value)
    .filter(name => name !== 'card')
    .sort();
  const state = value.state;
  const at = value.at;
  if (
    (state !== 'processing' && state !== 'paid' && state !== 'unknown') ||
    typeof at !== 'number' ||
    !Number.isSafeInteger(at) ||
    at < 0
  ) {
    throw new ZapLedgerError('Zap ledger entry is invalid');
  }

  if (state === 'paid') {
    if (
      typeof value.paymentHash !== 'string' ||
      !IDENTIFIER_PATTERN.test(value.paymentHash) ||
      keys.join(',') !== 'at,paymentHash,state'
    ) {
      throw new ZapLedgerError('Zap ledger paid entry is invalid');
    }
    return withCard({ state, at, paymentHash: value.paymentHash });
  }

  // An `unknown` or `processing` entry may carry its request (entries written
  // before it existed do not, and stay valid). A `processing` one keeps it
  // from the start, so a crash before the portal's answer can be re-asked.
  if (keys.join(',') === 'at,request,state') {
    return withCard({ state, at, request: validateRequest(value.request) });
  }
  if (keys.join(',') !== 'at,state') {
    throw new ZapLedgerError('Zap ledger unsettled entry is invalid');
  }
  return withCard({ state, at });
};

const validateStore = (value: unknown, storePath?: string): ZapStore => {
  // A newer schema is the one invalid store an operator can act on, so say
  // which file it is and what wrote it rather than failing generically.
  if (
    isRecord(value) &&
    typeof value.version === 'number' &&
    value.version > STORE_VERSION
  ) {
    throw new ZapLedgerError(
      `Zap ledger ${storePath ?? STORE_FILENAME} was written by a newer ` +
        `version of the bot (store version ${value.version}, this build ` +
        `understands ${STORE_VERSION}); deploy that version or restore a ` +
        'compatible backup - do not delete the file, it records real payments',
    );
  }
  if (
    !isRecord(value) ||
    value.version !== STORE_VERSION ||
    !isRecord(value.records) ||
    Object.keys(value).sort().join(',') !== 'records,version'
  ) {
    throw new ZapLedgerError('Zap ledger data is invalid');
  }

  const records: Record<string, ZapEntry> = {};
  for (const [key, entry] of Object.entries(value.records)) {
    if (!HASH_PATTERN.test(key)) {
      throw new ZapLedgerError('Zap ledger key is invalid');
    }
    records[key] = validateEntry(entry);
  }
  return { version: STORE_VERSION, records };
};

const readStore = (storePath: string): ZapStore => {
  try {
    const raw = fs.readFileSync(storePath, 'utf8');
    return validateStore(JSON.parse(raw) as unknown, storePath);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return { version: STORE_VERSION, records: {} };
    }
    if (error instanceof ZapLedgerError) {
      throw error;
    }
    throw new ZapLedgerError('Zap ledger data could not be read', error);
  }
};

// The re-asks in flight, by ledger key: when each was claimed. Kept in a file
// of its own beside the ledger (written under the ledger's lock), so the
// records keep their shape and an older build ignores it.
interface ReaskClaims {
  version: typeof CLAIMS_VERSION;
  claims: Record<string, number>;
}

const readClaims = (claimsPath: string): ReaskClaims => {
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(claimsPath, 'utf8')) as unknown;
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return { version: CLAIMS_VERSION, claims: {} };
    }
    throw new ZapLedgerError('Zap re-ask claims could not be read', error);
  }
  if (
    !isRecord(value) ||
    value.version !== CLAIMS_VERSION ||
    !isRecord(value.claims) ||
    Object.entries(value.claims).some(
      ([claimKey, at]) =>
        !HASH_PATTERN.test(claimKey) ||
        typeof at !== 'number' ||
        !Number.isSafeInteger(at) ||
        at < 0,
    )
  ) {
    throw new ZapLedgerError('Zap re-ask claims are invalid');
  }
  return {
    version: CLAIMS_VERSION,
    claims: { ...(value.claims as Record<string, number>) },
  };
};

export class ZapLedger {
  readonly storePath: string;
  readonly lockPath: string;
  readonly claimsPath: string;
  private readonly lockTimeoutMs: number;
  private readonly settleLockTimeoutMs: number;
  private readonly retentionMs: number;
  private readonly now: () => number;
  private readonly file: LedgerFile;

  constructor(options: ZapLedgerOptions = {}) {
    this.storePath = options.storePath ?? resolveZapLedgerStorePath();
    this.lockPath = `${this.storePath}.lock`;
    this.claimsPath = `${this.storePath}.reask-claims`;
    const lockRetryMs = validateDuration(
      ZapLedgerError,
      'Zap ledger lock retry duration',
      options.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS,
    );
    this.lockTimeoutMs = validateDuration(
      ZapLedgerError,
      'Zap ledger lock timeout',
      options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
    );
    this.settleLockTimeoutMs = validateDuration(
      ZapLedgerError,
      'Zap ledger settle lock timeout',
      options.settleLockTimeoutMs ?? DEFAULT_SETTLE_LOCK_TIMEOUT_MS,
    );
    this.retentionMs = validateDuration(
      ZapLedgerError,
      'Zap ledger retention window',
      options.retentionMs ?? DEFAULT_RETENTION_MS,
    );
    const staleLockMs = resolveStaleLockMs(
      ZapLedgerError,
      'Zap ledger stale lock threshold',
      options.staleLockMs,
    );
    this.now = options.now ?? Date.now;
    this.file = {
      storePath: this.storePath,
      lockPath: this.lockPath,
      label: 'Zap ledger',
      lockTimeoutImpact: 'every zap submission fails',
      lockRetryMs,
      errorType: ZapLedgerError,
      activityChannel: 'teams',
    };
    ensureDataDirectory(this.file);
    // Once per process, outside the lock: a crash temporary is a startup
    // condition, not something to look for on every payment.
    sweepStaleTemporaries(this.storePath, this.timestamp());
    // Same for a lock left by a process that died holding it (an App Service
    // restart): without this, every zap fails until someone deletes it by
    // hand. Records are untouched; the count below says what needs checking.
    recoverStaleLock(this.file, this.timestamp(), staleLockMs);
    // Atomic replacements make an unlocked startup read safe. Validating here
    // keeps a corrupt or unreadable canonical store from producing a healthy
    // bot that discovers the problem only when someone tries to move money.
    const store = readStore(this.storePath);
    const unsettled = Object.values(store.records).filter(
      entry => entry.state !== 'paid',
    );
    // An `unknown` or `processing` record that kept its request can be
    // re-asked by the sender resubmitting the card (for REASK_WINDOW_MS; a
    // `processing` one once it is ORPHANED_PROCESSING_AGE_MS old); the rest
    // only by hand.
    const reaskable = unsettled.filter(
      entry =>
        entry.request !== undefined &&
        this.timestamp() - entry.at <= REASK_WINDOW_MS,
    ).length;
    const byHand = unsettled.length - reaskable;
    if (unsettled.length > 0) {
      // A count only: the keys are digests of Teams identifiers.
      console.error(
        `Zap ledger ${this.storePath} holds ${byHand} \`processing\` or ` +
          '`unknown` record(s) to reconcile by hand with LNbits and ' +
          `${reaskable} \`unknown\` or crash-left \`processing\` record(s) ` +
          'with a stored request, which ' +
          'the sender can resubmit within 24 hours of the first attempt (the ' +
          'bot asks the portal again with the same key; after that, reconcile ' +
          'by hand); each blocks its recipient until it is resolved ' +
          '(docs/DEPLOYMENT.adoc).',
      );
    }
  }

  // `card` (zapCardKey) is kept on the record and on every later state of it.
  // `request` is kept from the start, so a record a crash leaves `processing`
  // can be re-asked (adoptOrphanedProcessing).
  async tryAcquire(
    key: string,
    card?: string,
    request?: ZapRequest,
  ): Promise<boolean> {
    this.validateKey(key);
    const cardKey = card === undefined ? undefined : validateCard(card);
    const kept = request === undefined ? undefined : validateRequest(request);
    return this.withStoreLock(async () => {
      const store = readStore(this.storePath);
      if (store.records[key]) {
        return false;
      }
      store.records[key] = {
        state: 'processing',
        at: this.timestamp(),
        ...(kept ? { request: kept } : {}),
        ...(cardKey ? { card: cardKey } : {}),
      };
      await this.writeStore(store);
      return true;
    });
  }

  // True when this call recorded the payment; false when the entry was
  // already `paid` with this hash (a re-ask of an adopted record got there
  // first), so the caller reports nothing new.
  async markPaid(key: string, paymentHash: string): Promise<boolean> {
    this.validateKey(key);
    if (!IDENTIFIER_PATTERN.test(paymentHash)) {
      throw new ZapLedgerError('Zap ledger payment hash is invalid');
    }
    return this.withStoreLock(async () => {
      const store = readStore(this.storePath);
      const existing = store.records[key];
      if (existing?.state === 'paid' && existing.paymentHash === paymentHash) {
        return false;
      }
      // `unknown` too: a turn slower than ORPHANED_PROCESSING_AGE_MS whose
      // record another turn adopted as an orphan meanwhile. The portal paid
      // this key, so the payment is recorded rather than lost.
      if (existing?.state !== 'processing' && existing?.state !== 'unknown') {
        throw new ZapLedgerError(
          'Zap ledger entry is not processing and cannot be marked paid',
        );
      }
      store.records[key] = {
        state: 'paid',
        paymentHash,
        at: this.timestamp(),
        ...(existing.card ? { card: existing.card } : {}),
      };
      await this.writeStore(store);
      // The payment is already settled at LNbits, so this transition waits far
      // longer than a submit: abandoning it would leave the recipient
      // `processing` forever, and no retry may clear that.
      return true;
    }, this.settleLockTimeoutMs);
  }

  // A payment whose outcome could not be determined must not be retried
  // blind: it may have settled. `processing` and `unknown` records are never
  // pruned; only `paid` ones are, after the retention period. With its
  // request kept, the sender can resubmit the card within REASK_WINDOW_MS and
  // the bot asks the portal again with the same key (paid or not paid then
  // settles the record). Without a request, or after the window, an `unknown`
  // record stays until a human reconciles it against LNbits and edits or
  // removes it deliberately.
  async markUnknown(key: string, request?: ZapRequest): Promise<void> {
    this.validateKey(key);
    const kept = request === undefined ? undefined : validateRequest(request);
    await this.withStoreLock(async () => {
      const store = readStore(this.storePath);
      const existing = store.records[key];
      if (existing?.state === 'unknown') {
        return;
      }
      if (existing?.state !== 'processing') {
        throw new ZapLedgerError(
          'Zap ledger entry is not processing and cannot be marked unknown',
        );
      }
      // The time of the first attempt, which the re-ask window counts from.
      store.records[key] = {
        state: 'unknown',
        at: existing.at,
        ...(kept ? { request: kept } : {}),
        ...(existing.card ? { card: existing.card } : {}),
      };
      await this.writeStore(store);
      // Same reasoning as markPaid: the payment may have settled, so this
      // record is not optional.
    }, this.settleLockTimeoutMs);
  }

  // A `processing` record older than ORPHANED_PROCESSING_AGE_MS that kept its
  // request was left by a process that stopped mid-payment. It becomes
  // `unknown` with that request, its first attempt time and its card, so the
  // sender's resubmit asks the portal again with the same key, exactly as for
  // a payment whose answer was lost. Resolves true only when this call moved
  // it; anything else (no record, a younger or request-less `processing`, any
  // other state) is left alone.
  async adoptOrphanedProcessing(key: string): Promise<boolean> {
    this.validateKey(key);
    return this.withStoreLock(async () => {
      const store = readStore(this.storePath);
      const existing = store.records[key];
      if (
        existing?.state !== 'processing' ||
        existing.request === undefined ||
        this.timestamp() - existing.at < ORPHANED_PROCESSING_AGE_MS
      ) {
        return false;
      }
      store.records[key] = {
        state: 'unknown',
        at: existing.at,
        request: existing.request,
        ...(existing.card ? { card: existing.card } : {}),
      };
      await this.writeStore(store);
      return true;
    });
  }

  // Claims the re-ask of an `unknown` zap for this caller, across every bot
  // process sharing the ledger: resolves its stored request when the entry is
  // `unknown`, kept its request, belongs to this sender, is inside the re-ask
  // window at `now`, and no live claim (younger than REASK_CLAIM_TTL_MS) holds
  // it; otherwise undefined, and nothing is claimed. Decided under the ledger
  // lock, on the store as it is then. The caller releases the claim
  // (releaseReaskClaim) once the re-ask is over.
  async claimReask(
    key: string,
    senderDigest: string,
    now: number = this.timestamp(),
  ): Promise<ZapRequest | undefined> {
    this.validateKey(key);
    return this.withStoreLock(async () => {
      const entry = readStore(this.storePath).records[key];
      if (
        entry?.state !== 'unknown' ||
        entry.request === undefined ||
        entry.request.senderDigest !== senderDigest ||
        now - entry.at > REASK_WINDOW_MS
      ) {
        return undefined;
      }
      const store = readClaims(this.claimsPath);
      const claimedAt = store.claims[key];
      if (claimedAt !== undefined && now - claimedAt <= REASK_CLAIM_TTL_MS) {
        return undefined;
      }
      store.claims[key] = now;
      await this.writeClaims(store, now);
      return { ...entry.request };
    });
  }

  // Ends this caller's re-ask claim, whatever the re-ask's outcome.
  async releaseReaskClaim(key: string): Promise<void> {
    this.validateKey(key);
    await this.withStoreLock(async () => {
      const store = readClaims(this.claimsPath);
      if (store.claims[key] === undefined) {
        return;
      }
      delete store.claims[key];
      await this.writeClaims(store, this.timestamp());
    });
  }

  // The portal, asked again with the same key, confirmed an `unknown` zap was
  // paid. Resolves true only when this call wrote the record, so only that
  // turn reports the payment and notifies the recipient:
  // - unknown: recorded as paid, true;
  // - none (another turn released it meanwhile): the portal confirmed this
  //   key, so the payment is recorded rather than lost, true;
  // - paid with the same hash: false (another turn recorded it);
  // - processing: false (a new submit holds the same portal key and records
  //   the same replay itself);
  // - paid with another hash: a contradiction, ZapLedgerError.
  async resolveUnknownPaid(key: string, paymentHash: string): Promise<boolean> {
    this.validateKey(key);
    if (!IDENTIFIER_PATTERN.test(paymentHash)) {
      throw new ZapLedgerError('Zap ledger payment hash is invalid');
    }
    return this.withStoreLock(async () => {
      const store = readStore(this.storePath);
      const existing = store.records[key];
      if (existing?.state === 'paid') {
        if (existing.paymentHash === paymentHash) {
          return false;
        }
        throw new ZapLedgerError(
          'Zap ledger entry is paid with another payment hash',
        );
      }
      if (existing?.state === 'processing') {
        return false;
      }
      store.records[key] = {
        state: 'paid',
        paymentHash,
        at: this.timestamp(),
        ...(existing?.card ? { card: existing.card } : {}),
      };
      await this.writeStore(store);
      return true;
    }, this.settleLockTimeoutMs);
  }

  // The portal, asked again with the same key, said the `unknown` zap was not
  // paid: the recipient is released so the card can be submitted again.
  // Anything but an `unknown` entry is left alone.
  async releaseUnknown(key: string): Promise<void> {
    this.validateKey(key);
    await this.withStoreLock(async () => {
      const store = readStore(this.storePath);
      if (store.records[key]?.state !== 'unknown') {
        return;
      }
      delete store.records[key];
      await this.writeStore(store);
    });
  }

  // Only a recipient that definitively never reached the payment call may be
  // released. Paid and uncertain records remain permanent barriers.
  async releaseIfProcessing(key: string): Promise<void> {
    this.validateKey(key);
    await this.withStoreLock(async () => {
      const store = readStore(this.storePath);
      if (store.records[key]?.state !== 'processing') {
        return;
      }
      delete store.records[key];
      await this.writeStore(store);
    });
  }

  // Reads are deliberately lock-free. Every write replaces the store with an
  // atomic same-directory rename, so a reader sees either the previous
  // canonical file or the next one, never a partial write. Taking the
  // exclusive lock here would queue card rendering behind the payment path and
  // pay for a lock file fsync per lookup for no added safety.
  async get(key: string): Promise<ZapEntry | undefined> {
    this.validateKey(key);
    const entry = readStore(this.storePath).records[key];
    return entry ? { ...entry } : undefined;
  }

  // One store read for a whole card instead of one per recipient. Absent keys
  // are simply missing from the result.
  async getMany(keys: string[]): Promise<Map<string, ZapEntry>> {
    for (const key of keys) {
      this.validateKey(key);
    }
    const store = readStore(this.storePath);
    const entries = new Map<string, ZapEntry>();
    for (const key of keys) {
      const entry = store.records[key];
      if (entry) {
        entries.set(key, { ...entry });
      }
    }
    return entries;
  }

  // True while any record of this card is `processing` or `unknown`, whoever
  // the current submit selected. Lock-free, like get().
  async hasUnsettledOnCard(card: string): Promise<boolean> {
    const cardKey = validateCard(card);
    return Object.values(readStore(this.storePath).records).some(
      entry => entry.card === cardKey && entry.state !== 'paid',
    );
  }

  private timestamp(): number {
    const value = this.now();
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new ZapLedgerError('Zap ledger timestamp is invalid');
    }
    return value;
  }

  private validateKey(key: string): void {
    if (!HASH_PATTERN.test(key)) {
      throw new ZapLedgerError('Zap ledger key is invalid');
    }
  }

  private withStoreLock<T>(
    operation: () => Promise<T>,
    timeoutMs = this.lockTimeoutMs,
  ): Promise<T> {
    return withStoreLock(this.file, operation, timeoutMs);
  }
  // Bounded by construction: every write drops `paid` records past the
  // retention window, so the file cannot grow until a transition outlasts the
  // lock timeout. Pruning here rather than on a timer keeps it on the path
  // that already holds the exclusive lock.
  private prune(store: ZapStore): ZapStore {
    if (this.retentionMs === 0) {
      return store;
    }
    const cutoff = this.timestamp() - this.retentionMs;
    for (const [key, entry] of Object.entries(store.records)) {
      // Only `paid`: `processing` and `unknown` are unfinished business and
      // outlive any window until a human settles them.
      if (entry.state === 'paid' && entry.at < cutoff) {
        delete store.records[key];
      }
    }
    return store;
  }

  // Expired claims are dropped on every write, so the file stays small.
  private async writeClaims(store: ReaskClaims, now: number): Promise<void> {
    for (const [claimKey, at] of Object.entries(store.claims)) {
      if (now - at > REASK_CLAIM_TTL_MS) {
        delete store.claims[claimKey];
      }
    }
    await writeAtomically(
      { ...this.file, storePath: this.claimsPath },
      `${JSON.stringify(store, null, 2)}\n`,
    );
  }

  private async writeStore(store: ZapStore): Promise<void> {
    // Validate our own output too: a bad transition must never replace the last
    // known-good file.
    const canonical = validateStore(this.prune(store), this.storePath);
    await writeAtomically(this.file, `${JSON.stringify(canonical, null, 2)}\n`);
  }
}
