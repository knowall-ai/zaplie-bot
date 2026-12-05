import axios from 'axios';
import { EventType, IPublicClientApplication } from '@azure/msal-browser';
import { accountKey, signedInAccount } from './adminRole';
import { getMsalInstance } from './msalClient';

// One account per page load. The portal records the account it loaded with;
// when the signed-in account changes (in this tab, or in another tab through
// the shared MSAL cache in localStorage) every write is refused and the page
// reloads, so nothing loaded for one account is saved as another.
//
// Three signals, none of them enough alone: the MSAL event callback (this
// tab, and other tabs' events relayed over MSAL's BroadcastChannel), the
// `storage` event (another tab wrote the active-account filter), and a live
// read at the moment each write is sent, which waits for no event.

const NOTICE = 'The signed-in account changed. Reloading…';
const NOTICE_ID = 'zaplie-account-changed';

export class AccountChangedError extends Error {
  constructor() {
    super(NOTICE);
    this.name = 'AccountChangedError';
  }
}

type Source = 'msal' | 'storage' | 'request' | 'pageshow';

// null: the guard is not started (auth pop-up pages, unit tests). '': the
// page loaded signed out. Otherwise the accountKey the page loaded with.
let pinned: string | null = null;
// Never goes back to false: only a page load unpins.
let changed = false;
let reloading = false;
let reload: () => void = () => window.location.reload();
let stop: (() => void) | null = null;

// The account requests are made with: the same choice as the gateway.
const liveKey = (): string => {
  const instance = getMsalInstance();
  return accountKey(signedInAccount(instance, instance.getAllAccounts()));
};

// Plain DOM, not React: it shows even if the app is mid-error, and it needs
// no change to App.tsx.
const reloadOnce = () => {
  if (reloading) return;
  reloading = true;
  const notice = document.createElement('div');
  notice.id = NOTICE_ID;
  notice.setAttribute('role', 'alert');
  notice.textContent = NOTICE;
  Object.assign(notice.style, {
    position: 'fixed',
    top: '0',
    right: '0',
    bottom: '0',
    left: '0',
    zIndex: '2147483647',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: '16px',
    textAlign: 'center',
    font: '16px system-ui, sans-serif',
    background: 'Canvas',
    color: 'CanvasText',
  });
  document.body.appendChild(notice);
  reload();
};

const observe = (source: Source) => {
  if (pinned === null) return;
  const live = liveKey();
  if (changed) {
    // This tab signed out earlier without a reload: the next sign-in
    // starts a fresh page.
    if (live) reloadOnce();
    return;
  }
  if (live === pinned) return;
  if (pinned === '') {
    // The first sign-in on a page that loaded signed out: nothing was
    // loaded for anyone yet.
    pinned = live;
    return;
  }
  changed = true;
  // This tab is signing out: logoutRedirect or the Teams sign-out pop-up
  // finishes it, and a reload here could cancel the redirect to Entra.
  if (live === '' && source !== 'storage') return;
  reloadOnce();
};

const onStorage = (event: StorageEvent) => {
  if (event.storageArea !== window.localStorage) return;
  if (event.key !== null && !event.key.startsWith('msal.')) return;
  if (event.key?.endsWith('.active-account-filters') && event.newValue) {
    // The account the other tab chose, whatever the live value is by now
    // (catches A to B and back to A before this handler runs).
    try {
      const filter = JSON.parse(event.newValue) as {
        homeAccountId?: unknown;
        tenantId?: unknown;
      };
      if (
        typeof filter?.homeAccountId === 'string' &&
        typeof filter?.tenantId === 'string'
      ) {
        const key = `${filter.homeAccountId}|${filter.tenantId}`;
        if (pinned && !changed && key !== pinned) {
          changed = true;
          reloadOnce();
        }
      }
    } catch {
      // Not the JSON MSAL writes: the live check below still runs.
    }
  }
  observe('storage');
};

// A page restored from the back/forward cache missed its storage events.
const onPageShow = (event: PageTransitionEvent) => {
  if (event.persisted) observe('pageshow');
};

export const isWrite = (method?: string): boolean =>
  !['GET', 'HEAD', 'OPTIONS'].includes((method || 'GET').toUpperCase());

/** Throws AccountChangedError when the account changed since the page loaded. */
export const assertAccountUnchanged = (): void => {
  if (pinned === null) return;
  observe('request');
  if (changed) throw new AccountChangedError();
};

export const startAccountGuard = (
  instance: IPublicClientApplication,
  options: { reload?: () => void } = {},
): void => {
  if (stop) return;
  if (options.reload) reload = options.reload;
  pinned = liveKey();
  const callbackId = instance.addEventCallback(
    () => observe('msal'),
    [
      EventType.ACTIVE_ACCOUNT_CHANGED,
      EventType.LOGIN_SUCCESS,
      EventType.LOGOUT_SUCCESS,
    ],
  );
  window.addEventListener('storage', onStorage);
  window.addEventListener('pageshow', onPageShow);
  // Every axios call (apiService and the services) passes a token the
  // component acquired: only a request interceptor covers them all.
  // Optional chaining: tests replace axios with jest.mock('axios').
  const interceptor = axios.interceptors?.request?.use(config => {
    if (isWrite(config.method)) assertAccountUnchanged();
    return config;
  });
  stop = () => {
    if (callbackId) instance.removeEventCallback?.(callbackId);
    window.removeEventListener('storage', onStorage);
    window.removeEventListener('pageshow', onPageShow);
    if (interceptor !== undefined) {
      axios.interceptors?.request?.eject(interceptor);
    }
  };
};

export const resetAccountGuardForTests = (): void => {
  stop?.();
  stop = null;
  pinned = null;
  changed = false;
  reloading = false;
  reload = () => window.location.reload();
  document.getElementById(NOTICE_ID)?.remove();
};
