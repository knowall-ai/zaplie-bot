// zapHistoryService.ts
//
// "Who zapped whom, when, why, how much", from Zaplie's own record of every
// zap it paid (the portal's zap records, src/services/peopleDirectory.ts
// listZaps). Wallets are reached over NWC, which carries no LNbits `extra`,
// and each person's Private wallet is their own, so Zaplie's record is the
// source of truth: one entry per payment, keyed by payment hash, naming both
// people by Entra id. Automation rewards are recorded too and excluded here.

import { listPeople, listZaps } from './peopleDirectory';

export interface ZapActivity {
  from: User | null;
  to: User | null;
  amountSats: number;
  memo: string;
  time: Date;
}

export interface GetRecentZapsOptions {
  limit?: number;
  sinceTimestamp?: number; // Unix seconds
  userAadObjectId?: string; // matches zaps where the user is either sender or receiver
}

// What a team-wide read could not see. History now comes from one read of the
// portal's own records, so these are fixed values (not partial, nothing
// skipped or truncated), kept only for the callers' shape.
export interface ZapReadCoverage {
  partial: boolean; // always false
  skippedUsers: number; // always 0
  skippedWallets: number; // always 0
  truncated: boolean; // always false
}

export interface ZapActivityResult extends ZapReadCoverage {
  zaps: ZapActivity[];
}

const DEFAULT_LIMIT = 50;

export async function getZapActivity(
  options: GetRecentZapsOptions = {},
): Promise<ZapActivityResult> {
  const { limit = DEFAULT_LIMIT, sinceTimestamp, userAadObjectId } = options;

  const [users, records] = await Promise.all([
    listPeople(),
    // listZaps takes whole seconds; no window (or 0, as the filter below
    // reads it) asks for everything.
    listZaps(sinceTimestamp ? Math.floor(sinceTimestamp) : undefined),
  ]);
  const userById = new Map(users.map(user => [user.id.toLowerCase(), user]));
  const person = (oid: string | null): User | null =>
    oid ? (userById.get(oid.toLowerCase()) ?? null) : null;

  let activity: ZapActivity[] = records
    .filter(record => record.kind === 'zap')
    .map(record => ({
      from: person(record.from.oid),
      to: person(record.to.oid),
      amountSats: Math.floor(record.amountSats),
      memo: record.memo ?? '',
      time: new Date(record.time * 1000),
    }));

  if (sinceTimestamp) {
    activity = activity.filter(
      entry => Math.floor(entry.time.getTime() / 1000) >= sinceTimestamp,
    );
  }

  if (userAadObjectId) {
    const wanted = userAadObjectId.toLowerCase();
    activity = activity.filter(
      entry =>
        entry.from?.aadObjectId === wanted || entry.to?.aadObjectId === wanted,
    );
  }

  activity.sort((a, b) => b.time.getTime() - a.time.getTime());

  // One read of Zaplie's own records: nothing per wallet can be skipped or
  // truncated any more. The coverage fields stay for the callers' shape.
  return {
    zaps: activity.slice(0, limit),
    partial: false,
    skippedUsers: 0,
    skippedWallets: 0,
    truncated: false,
  };
}

// Back-compatible view for callers that only want the zaps. Prefer
// getZapActivity() where the caller can tell the user that a read was partial.
export async function getRecentZaps(
  options: GetRecentZapsOptions = {},
): Promise<ZapActivity[]> {
  return (await getZapActivity(options)).zaps;
}

export interface ZapLeaderboardEntry {
  user: User;
  zappedSats: number;
}

export interface ZapLeaderboard extends ZapReadCoverage {
  entries: ZapLeaderboardEntry[];
}

// Ranks recognition given, not money held: a Private wallet is the owner's own
// balance (Zaplie cannot read it), so only zaps count.
//
// It reads getZapActivity(), which counts the portal's own records of kind
// `zap` (rewards from the Treasury are left out), ranked by sats sent per
// person.
export async function getZapLeaderboard(
  options: { sinceTimestamp?: number } = {},
): Promise<ZapLeaderboard> {
  const activity = await getZapActivity({
    limit: Number.MAX_SAFE_INTEGER,
    sinceTimestamp: options.sinceTimestamp,
  });

  const totalsByUserId = new Map<string, ZapLeaderboardEntry>();
  for (const zap of activity.zaps) {
    // A sending wallet that resolves to no user cannot be ranked.
    if (!zap.from) continue;
    // Zapping yourself is not recognition, and counting it would let anyone
    // top the board by moving their own allowance into their own Private
    // wallet. Skipped here rather than in getZapActivity, because the feed
    // and a user's own history should still show the movement.
    if (zap.to && zap.to.id === zap.from.id) continue;
    const entry = totalsByUserId.get(zap.from.id);
    if (entry) {
      entry.zappedSats += zap.amountSats;
    } else {
      totalsByUserId.set(zap.from.id, {
        user: zap.from,
        zappedSats: zap.amountSats,
      });
    }
  }

  return {
    entries: Array.from(totalsByUserId.values()).sort(
      (a, b) =>
        b.zappedSats - a.zappedSats ||
        a.user.displayName.localeCompare(b.user.displayName),
    ),
    partial: activity.partial,
    skippedUsers: activity.skippedUsers,
    skippedWallets: activity.skippedWallets,
    truncated: activity.truncated,
  };
}
