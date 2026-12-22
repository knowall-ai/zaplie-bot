// peopleDirectory.ts
//
// The bot's only way to people and money. The portal backend owns Zaplie's
// people directory and every wallet connection
// (tabs/backend/directoryRoutes.js, /api/directory/internal/*, shared
// TAB_BACKEND_TOKEN). The bot holds no wallet credential at all: no LNbits
// login, no wallet key, no NWC connection.
//
//   * ensurePerson  - the turn's sender, added on their first turn;
//   * listPeople / getPerson - names, Entra ids, whether they can receive;
//   * payZap        - the portal pays a zap from the sender's Allowance
//                     wallet to another directory member, both named by
//                     Entra id: the bot never supplies an invoice or address;
//   * payReward     - the portal pays an automation reward from the Treasury
//                     to a directory member;
//   * getBalances   - the sender's Allowance balance (and budget, if the
//                     wallet reports one);
//   * listZaps      - Zaplie's record of every zap and reward it paid.
import { tabBackendApiUrl, tabBackendAuthHeader } from './internalAuth';
import { isRecord } from '../utils/typeGuards';

const DIRECTORY_TIMEOUT_MS = 10000;
// A payment waits for the wallet (NWC over a relay) and the recipient's
// Lightning address, so it gets longer than a read. It is longer than the 15
// seconds Teams gives a card submit: when a payment is that slow Teams shows
// its own error while the turn carries on, records the payment and sends its
// reply (issue 573).
const PAYMENT_TIMEOUT_MS = 25000;
// After an uncertain answer the same request (same key) is posted again this
// many times: the portal replays its stored outcome or joins the payment still
// in flight, and never pays twice. Further re-asks happen when the card is
// submitted again.
const REASK_ATTEMPTS = 1;

// The person was removed from Zaplie by an admin: refused until re-added.
export class PersonRemovedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PersonRemovedError';
  }
}

interface DirectoryPerson {
  oid: string;
  displayName: string;
  email: string;
  allowanceWalletId: string | null;
  receive: { lightningAddress: string | null };
}

// The portal refused before anything was paid: retrying (once the cause is
// fixed) is safe. `message` is the portal's wording, safe to show the sender.
export class PaymentNotSentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PaymentNotSentError';
  }
}

// The request could not be built (WEBSITE_API_URL or TAB_BACKEND_TOKEN):
// nothing left this process. Never PaymentNotSentError: on a re-ask that
// would release a hold on an earlier payment that may have settled.
export class PaymentNotAttemptedError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'PaymentNotAttemptedError';
  }
}

// The payment may have left: the portal could not say, or the bot never got
// its answer. Never retried blind; reconciled by the payment records.
export class PaymentOutcomeUncertainError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'PaymentOutcomeUncertainError';
  }
}

const directoryFetch = async (
  route: string,
  init: RequestInit = {},
  timeoutMs = DIRECTORY_TIMEOUT_MS,
): Promise<Response> =>
  fetch(`${tabBackendApiUrl()}/directory/internal${route}`, {
    ...init,
    headers: {
      Authorization: tabBackendAuthHeader(),
      ...(init.body === undefined
        ? {}
        : { 'Content-Type': 'application/json' }),
      ...init.headers,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });

const readJson = async (response: Response, what: string): Promise<unknown> => {
  if (!response.ok) {
    throw new Error(`${what} failed (status: ${response.status})`);
  }
  return response.json();
};

const stringOrNull = (value: unknown): boolean =>
  value === null || typeof value === 'string';

// Every field the bot reads is checked here, so a malformed answer fails
// loudly instead of reaching a card or a payment as the wrong type.
const toPerson = (value: unknown, what: string): DirectoryPerson => {
  if (
    !isRecord(value) ||
    typeof value.oid !== 'string' ||
    value.oid === '' ||
    typeof value.displayName !== 'string' ||
    !(value.email === undefined || stringOrNull(value.email)) ||
    !(
      value.allowanceWalletId === undefined ||
      stringOrNull(value.allowanceWalletId)
    ) ||
    !isRecord(value.receive) ||
    !(
      value.receive.lightningAddress === undefined ||
      stringOrNull(value.receive.lightningAddress)
    )
  ) {
    throw new Error(`${what}: the directory returned an invalid person`);
  }
  return {
    oid: value.oid,
    displayName: value.displayName,
    email: typeof value.email === 'string' ? value.email : '',
    allowanceWalletId:
      typeof value.allowanceWalletId === 'string'
        ? value.allowanceWalletId
        : null,
    receive: {
      lightningAddress:
        typeof value.receive.lightningAddress === 'string'
          ? value.receive.lightningAddress
          : null,
    },
  };
};

const toUser = (person: DirectoryPerson): User => ({
  id: person.oid,
  displayName: person.displayName || person.oid,
  profileImg: '',
  aadObjectId: person.oid,
  email: person.email || '',
  allowanceWallet:
    typeof person.allowanceWalletId === 'string' && person.allowanceWalletId
      ? { id: person.allowanceWalletId }
      : null,
  canReceive: Boolean(person.receive.lightningAddress),
});

export interface EnsuredPerson {
  user: User;
  // No Allowance wallet yet: an operator has not linked one. The person can
  // still receive.
  awaitingOperator: boolean;
}

/** Adds the turn's sender to the directory (provisioning when possible). */
export async function ensurePerson(input: {
  aadObjectId: string;
  displayName?: string;
  email?: string;
}): Promise<EnsuredPerson> {
  const response = await directoryFetch('/people/ensure', {
    method: 'POST',
    body: JSON.stringify({
      aadObjectId: input.aadObjectId,
      ...(input.displayName ? { displayName: input.displayName } : {}),
      ...(input.email ? { email: input.email } : {}),
    }),
  });
  if (response.status === 403) {
    const refusal: unknown = await response
      .clone()
      .json()
      .catch(() => null);
    if (isRecord(refusal) && refusal.code === 'REMOVED') {
      throw new PersonRemovedError(
        typeof refusal.error === 'string'
          ? refusal.error
          : 'Removed from Zaplie by an administrator.',
      );
    }
  }
  const body = await readJson(response, 'ensurePerson');
  if (!isRecord(body)) {
    throw new Error('ensurePerson: the directory returned no body');
  }
  return {
    user: toUser(toPerson(body.person, 'ensurePerson')),
    awaitingOperator: body.awaitingOperator === true,
  };
}

/** Everyone in the directory. */
export async function listPeople(): Promise<User[]> {
  const body = await readJson(await directoryFetch('/people'), 'listPeople');
  if (!isRecord(body) || !Array.isArray(body.people)) {
    throw new Error('listPeople: the directory returned no people array');
  }
  return body.people.map(person => toUser(toPerson(person, 'listPeople')));
}

/** One person by Entra object id, or null when they are not registered. */
export async function getPerson(oid: string): Promise<User | null> {
  const response = await directoryFetch(`/people/${encodeURIComponent(oid)}`);
  if (response.status === 404) {
    return null;
  }
  const body = await readJson(response, 'getPerson');
  if (!isRecord(body)) {
    throw new Error('getPerson: the directory returned no body');
  }
  return toUser(toPerson(body.person, 'getPerson'));
}

type PaymentAnswer =
  | { kind: 'paid'; paymentHash: string }
  | { kind: 'not_paid'; message: string }
  | { kind: 'uncertain'; message: string; cause?: unknown };

// One request to a payment route. The portal's `outcome` decides. Anything
// without an explicit 'not_paid' (a timeout, a dropped connection, a body
// that does not parse, 'unknown') may have paid, so it is uncertain. A
// 'not_paid' for a reused key is uncertain too: the key's first payment may
// have paid, so "not sent" would invite a second one.
const askToPay = async (
  route: string,
  body: string,
): Promise<PaymentAnswer> => {
  let response: Response;
  try {
    response = await directoryFetch(
      route,
      { method: 'POST', body },
      PAYMENT_TIMEOUT_MS,
    );
  } catch (error) {
    return {
      kind: 'uncertain',
      message: 'The payment request did not get an answer from the portal.',
      cause: error,
    };
  }
  const answer: unknown = await response.json().catch(() => null);
  if (
    response.ok &&
    isRecord(answer) &&
    answer.outcome === 'paid' &&
    typeof answer.paymentHash === 'string' &&
    answer.paymentHash !== ''
  ) {
    return { kind: 'paid', paymentHash: answer.paymentHash };
  }
  const message =
    isRecord(answer) && typeof answer.error === 'string'
      ? answer.error
      : `The payment failed (status: ${response.status}).`;
  if (
    isRecord(answer) &&
    answer.outcome === 'not_paid' &&
    answer.code !== 'IDEMPOTENCY_KEY_REUSED'
  ) {
    return { kind: 'not_paid', message };
  }
  return { kind: 'uncertain', message };
};

// Shared by both payment routes. The request body is built once: a re-ask
// is byte-for-byte the first request, same idempotency key included.
const pay = async (route: string, payload: object): Promise<string> => {
  try {
    tabBackendApiUrl();
    tabBackendAuthHeader();
  } catch (error) {
    throw new PaymentNotAttemptedError(
      'The portal connection is not configured, so no payment was requested.',
      error,
    );
  }
  const body = JSON.stringify(payload);
  let answer = await askToPay(route, body);
  for (
    let reask = 0;
    reask < REASK_ATTEMPTS && answer.kind === 'uncertain';
    reask += 1
  ) {
    answer = await askToPay(route, body);
  }
  if (answer.kind === 'paid') {
    return answer.paymentHash;
  }
  if (answer.kind === 'not_paid') {
    throw new PaymentNotSentError(answer.message);
  }
  throw new PaymentOutcomeUncertainError(answer.message, answer.cause);
};

// A local refusal, before any request. Deliberately a plain RangeError and
// never PaymentNotSentError: on a re-ask, "not sent" releases the hold on a
// payment that may have settled, while any other error leaves it unknown.
// The ceilings are not repeated here: the bot checks them before (zapBudget,
// the rewards service) and the portal after, under its own setting.
const requirePositiveWholeSats = (amountSats: unknown): number => {
  if (
    typeof amountSats !== 'number' ||
    !Number.isSafeInteger(amountSats) ||
    amountSats <= 0
  ) {
    throw new RangeError('The payment amount must be a whole number above 0.');
  }
  return amountSats;
};

/**
 * Pays a zap from the sender's Allowance wallet to another directory member.
 * `idempotencyKey` must stay the same for every retry of one zap, so the
 * portal pays it at most once. Resolves the payment hash. The body is built
 * from the named fields only, in a fixed order.
 */
export const payZap = async (input: {
  senderOid: string;
  recipientOid: string;
  amountSats: number;
  memo: string;
  idempotencyKey: string;
}): Promise<string> => {
  const amountSats = requirePositiveWholeSats(input.amountSats);
  return pay('/zaps', {
    senderOid: input.senderOid,
    recipientOid: input.recipientOid,
    amountSats,
    memo: input.memo,
    idempotencyKey: input.idempotencyKey,
  });
};

export interface RewardDetails {
  eventType?: string;
  repo?: string;
  source?: string;
  baseSats?: number;
  bonusSats?: number;
  level?: string;
}

/**
 * Pays an automation reward from the Treasury to a directory member. The body
 * is built from the named fields only, in a fixed order.
 */
export const payReward = async (input: {
  recipientOid: string;
  recipientLabel: string;
  amountSats: number;
  memo: string;
  reward: RewardDetails;
  idempotencyKey: string;
}): Promise<string> => {
  const amountSats = requirePositiveWholeSats(input.amountSats);
  return pay('/rewards', {
    recipientOid: input.recipientOid,
    recipientLabel: input.recipientLabel,
    amountSats,
    memo: input.memo,
    reward: input.reward,
    idempotencyKey: input.idempotencyKey,
  });
};

export interface PersonBalances {
  allowanceSats: number | null;
  // Only when the wallet reports its NWC budget (LNbits does not).
  budgetRemainingSats: number | null;
}

/** Live Allowance balance; null when there is no wallet or it is unreadable. */
export async function getBalances(oid: string): Promise<PersonBalances> {
  const body = await readJson(
    await directoryFetch(`/people/${encodeURIComponent(oid)}/balances`),
    'getBalances',
  );
  const sats = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;
  if (!isRecord(body)) {
    throw new Error('getBalances: the directory returned no body');
  }
  const budget = isRecord(body.budget) ? body.budget : null;
  const total = sats(budget?.totalSats);
  const used = sats(budget?.usedSats);
  // The portal works the remainder out in msat; an older portal sends only
  // total and used.
  const remaining = sats(budget?.remainingSats);
  return {
    allowanceSats: sats(body.allowanceSats),
    budgetRemainingSats:
      remaining !== null
        ? remaining
        : total !== null && used !== null
          ? Math.max(0, total - used)
          : null,
  };
}

export interface ZapRecord {
  paymentHash: string;
  kind: 'zap' | 'reward';
  time: number; // Unix seconds
  amountSats: number;
  memo: string;
  // displayName is not checked by listZaps (so it is whatever the portal
  // sent) and nothing reads it.
  from: { oid: string | null; displayName?: unknown };
  to: { oid: string | null; displayName?: unknown };
}

/** Every zap and reward Zaplie paid, newest first, optionally since a time. */
const MAX_SINCE_SECONDS = 999_999_999_999;

export async function listZaps(sinceSeconds?: number): Promise<ZapRecord[]> {
  // Omitted means everything. Otherwise the portal's own rule
  // (directoryRoutes.js): a whole number of seconds from 1 to 999999999999.
  if (
    sinceSeconds !== undefined &&
    (!Number.isSafeInteger(sinceSeconds) ||
      sinceSeconds < 1 ||
      sinceSeconds > MAX_SINCE_SECONDS)
  ) {
    throw new RangeError(
      'listZaps: since must be a whole number of seconds from 1 to 999999999999.',
    );
  }
  const query = sinceSeconds === undefined ? '' : `?since=${sinceSeconds}`;
  const body = await readJson(
    await directoryFetch(`/zaps${query}`),
    'listZaps',
  );
  if (!isRecord(body) || !Array.isArray(body.zaps)) {
    throw new Error('listZaps: the directory returned no zaps array');
  }
  const party = (value: unknown): boolean =>
    isRecord(value) && (value.oid === null || typeof value.oid === 'string');
  // A bad row is dropped, not thrown: one unreadable record must not blank
  // the leaderboard or the history. The portal writes and validates these
  // rows itself, so a dropped row is a portal defect: it is counted in the log.
  const rows: unknown[] = body.zaps;
  const zaps = rows.filter(
    (zap): zap is ZapRecord =>
      isRecord(zap) &&
      typeof zap.paymentHash === 'string' &&
      (zap.kind === 'zap' || zap.kind === 'reward') &&
      typeof zap.amountSats === 'number' &&
      typeof zap.time === 'number' &&
      (zap.memo === undefined || typeof zap.memo === 'string') &&
      party(zap.from) &&
      party(zap.to),
  );
  const dropped = rows.length - zaps.length;
  if (dropped > 0) {
    console.warn(`listZaps: dropped ${dropped} unreadable zap record(s).`);
  }
  return zaps.map(zap =>
    typeof zap.memo === 'string' ? zap : { ...zap, memo: '' },
  );
}
