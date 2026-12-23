import { useEffect, useReducer } from 'react';
import { useMsal } from '@azure/msal-react';
import { EventType, type AccountInfo } from '@azure/msal-browser';
import { signedInAccount } from '../services/adminRole';

// The account requests are made with (signedInAccount), kept current when
// another tab changes the active account: MSAL announces that with
// ACTIVE_ACCOUNT_CHANGED, which useMsal does not re-render for.
export const useActiveAccount = (): AccountInfo | undefined => {
  const { instance, accounts } = useMsal();
  const [, rerender] = useReducer((count: number) => count + 1, 0);

  useEffect(() => {
    const id = instance.addEventCallback?.(message => {
      if (message.eventType === EventType.ACTIVE_ACCOUNT_CHANGED) {
        rerender();
      }
    });
    return () => {
      if (id) {
        instance.removeEventCallback(id);
      }
    };
  }, [instance]);

  return signedInAccount(instance, accounts);
};
