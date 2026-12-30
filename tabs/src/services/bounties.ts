import { apiUrl } from './appLocation';
import { apiRequestAt } from './wallet/gateway';

// Bounties (tabs/backend/bountyRoutes.js). Everyone signed in reads them; a
// Zaplie.Admin creates, awards and cancels. An award is paid by the backend
// from the Treasury to the winner's registered Lightning address: the
// browser only names the winner by Entra id.
const BOUNTIES_BASE = apiUrl('/api/bounties');
// A Lightning payment can take a while; the backend never pays twice for one
// bounty, so a slow answer is safe to reload and check.
const AWARD_TIMEOUT_MS = 90_000;

export type BountyStatus = 'open' | 'awarding' | 'awarded' | 'cancelled';

export interface Bounty {
  id: string;
  title: string;
  description: string;
  prizeSats: number;
  deadline: string | null;
  status: BountyStatus;
  createdAt: string;
  cancelledAt: string | null;
  award: {
    winnerOid: string;
    winnerName: string;
    awardedAt: string | null;
    amountSats: number;
  } | null;
  // Why the last award did not go through, or why one is locked.
  note: string | null;
}

export interface BountyList {
  bounties: Bounty[];
  maxPrizeSats: number | null;
}

export interface NewBounty {
  title: string;
  description: string;
  prizeSats: number;
  deadline: string | null;
}

export const MAX_BOUNTY_TITLE_LENGTH = 120;
export const MAX_BOUNTY_DESCRIPTION_LENGTH = 2000;

export const listBounties = (): Promise<BountyList> =>
  apiRequestAt<BountyList>(BOUNTIES_BASE, '/');

const NEW_BOUNTY_KEYS = ['title', 'description', 'prizeSats', 'deadline'];

// Catches a caller's mistake before it is sent; the backend still decides.
// `maxPrizeSats` is the ceiling listBounties returned (null when it is unknown).
export const createBounty = async (
  bounty: NewBounty,
  maxPrizeSats: number | null,
): Promise<{ bounty: Bounty }> => {
  const unknown = Object.keys(bounty).filter(
    key => !NEW_BOUNTY_KEYS.includes(key),
  );
  if (unknown.length > 0) {
    throw new Error(`A bounty has no field "${unknown[0]}".`);
  }
  if (!Number.isSafeInteger(bounty.prizeSats) || bounty.prizeSats <= 0) {
    throw new Error('The prize must be a whole number above 0.');
  }
  if (maxPrizeSats !== null && bounty.prizeSats > maxPrizeSats) {
    throw new Error(`The prize cannot be more than ${maxPrizeSats}.`);
  }
  return apiRequestAt(BOUNTIES_BASE, '/', {
    method: 'POST',
    body: JSON.stringify(bounty),
  });
};

const AWARD_OPTION_KEYS = ['checkOnly'];

// checkOnly: only resume an award already pending for this winner. The
// backend answers 409 NOT_AWARDING, and pays nothing, if the bounty is open
// again or pending for someone else.
export const awardBounty = async (
  id: string,
  winnerOid: string,
  options: { checkOnly?: boolean } = {},
): Promise<{ bounty: Bounty }> => {
  // A dropped or falsy bad flag would turn a check into a real award.
  const unknown = Object.keys(options).filter(
    key => !AWARD_OPTION_KEYS.includes(key),
  );
  if (unknown.length > 0) {
    throw new Error(`An award has no option "${unknown[0]}".`);
  }
  if (
    options.checkOnly !== undefined &&
    typeof options.checkOnly !== 'boolean'
  ) {
    throw new Error('checkOnly must be true or false.');
  }
  return apiRequestAt(
    BOUNTIES_BASE,
    `/${encodeURIComponent(id)}/award`,
    {
      method: 'POST',
      body: JSON.stringify(
        options.checkOnly ? { winnerOid, checkOnly: true } : { winnerOid },
      ),
    },
    AWARD_TIMEOUT_MS,
  );
};

export const cancelBounty = (id: string): Promise<{ bounty: Bounty }> =>
  apiRequestAt(BOUNTIES_BASE, `/${encodeURIComponent(id)}/cancel`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
