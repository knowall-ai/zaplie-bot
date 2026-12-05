import { useRef } from 'react';
import { useMsal } from '@azure/msal-react';
import { accountKey, signedInAccount } from '../services/adminRole';

// The account a section's API calls are made with: the active one, else the
// first cached (services/adminRole.ts), as the API gateway chooses. MSAL
// builds a new object on every getActiveAccount(), so the same account is
// handed back as the same object: an effect that depends on it runs again
// only when the account itself changes.
export const useSignedInAccount = () => {
  const { instance, accounts } = useMsal();
  const account = signedInAccount(instance, accounts);
  const held = useRef(account);
  if (accountKey(held.current) !== accountKey(account)) held.current = account;
  return { instance, account: held.current };
};
