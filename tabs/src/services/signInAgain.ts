import { getMsalInstance } from './msalClient';
import { appUrl } from './appLocation';

// The way out of "Please sign in again". A cached account that can no longer
// get a token would send /login straight back to the feed (Login.tsx), so the
// local sign-in is cleared first; no request goes to Entra. clearCache() with
// no account clears every cached account and the active one (msal-browser
// 5.24: clearCacheOnLogout -> BrowserCacheManager.clear), so the feed cannot
// open as another cached person either. A full load, so MSAL React starts
// from the cleared cache.
export const signInAgain = async (
  go: (url: string) => void = url => window.location.assign(url),
): Promise<void> => {
  try {
    await getMsalInstance().clearCache();
  } catch {
    // The login page still opens.
  }
  go(appUrl('/login'));
};
