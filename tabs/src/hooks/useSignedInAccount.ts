import { useRef } from 'react';
import { AccountInfo } from '@azure/msal-browser';
import { useMsal } from '@azure/msal-react';
import { accountKey, signedInAccount } from '../services/adminRole';

const sortedClaim = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(String).sort() : [];

// The account and the role claims the controls are chosen from (roles for
// Zaplie.Admin, wids for directory roles): a refreshed token for the same
// account that grants or revokes a role is a different identity here.
const identityOf = (account: AccountInfo | undefined): string => {
  const claims = account?.idTokenClaims as
    { roles?: unknown; wids?: unknown } | undefined;
  return JSON.stringify([
    accountKey(account),
    sortedClaim(claims?.roles),
    sortedClaim(claims?.wids),
  ]);
};

// The account a section's API calls are made with: the active one, else the
// first cached (services/adminRole.ts), as the API gateway chooses. MSAL
// builds a new object on every getActiveAccount(), so the same account with
// the same role claims is handed back as the same object: an effect that
// depends on it runs again only when the account or its roles change.
export const useSignedInAccount = () => {
  const { instance, accounts } = useMsal();
  const account = signedInAccount(instance, accounts);
  const held = useRef(account);
  if (identityOf(held.current) !== identityOf(account)) held.current = account;
  return { instance, account: held.current };
};
