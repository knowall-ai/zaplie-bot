import axios, { AxiosAdapter } from 'axios';
import { EventType } from '@azure/msal-browser';
import {
  AccountChangedError,
  assertAccountUnchanged,
  isWrite,
  resetAccountGuardForTests,
  startAccountGuard,
} from './accountGuard';
import { getBotPersona, updateBotPersona } from '../apiService';
import { getMsalInstance } from './msalClient';

jest.mock('./msalClient', () => {
  const instance = {
    getActiveAccount: jest.fn(),
    getAllAccounts: jest.fn(),
    acquireTokenSilent: jest.fn(),
    addEventCallback: jest.fn(),
    removeEventCallback: jest.fn(),
  };

  return { getMsalInstance: () => instance };
});

const mockMsal = getMsalInstance() as unknown as {
  getActiveAccount: jest.Mock;
  getAllAccounts: jest.Mock;
  addEventCallback: jest.Mock;
};

const A = { homeAccountId: 'a.t1', localAccountId: 'a', tenantId: 't1' };
const B = { homeAccountId: 'b.t2', localAccountId: 'b', tenantId: 't2' };
const NOTICE = 'The signed-in account changed. Reloading…';

const signInAs = (account: typeof A | null) => {
  mockMsal.getActiveAccount.mockReturnValue(account);
  mockMsal.getAllAccounts.mockReturnValue(account ? [account] : []);
};

const start = () => {
  const reload = jest.fn();
  startAccountGuard(getMsalInstance(), { reload });
  return reload;
};

// What another tab's setActiveAccount looks like here: MSAL writes the
// active-account filter to localStorage as plain JSON.
const storageEvent = (
  account: typeof A | null,
  init: Partial<StorageEventInit> = {},
) =>
  window.dispatchEvent(
    new StorageEvent('storage', {
      key: 'msal.client.active-account-filters',
      newValue: account ? JSON.stringify(account) : null,
      storageArea: window.localStorage,
      ...init,
    }),
  );

// The callback the guard registered with MSAL (ACTIVE_ACCOUNT_CHANGED,
// LOGIN_SUCCESS, LOGOUT_SUCCESS), as this tab or another tab's broadcast
// would fire it.
const msalEvent = (eventType: string) => {
  const [callback] = mockMsal.addEventCallback.mock.calls[0];
  callback({ eventType, payload: null });
};

const refused = () => {
  try {
    assertAccountUnchanged();
    return false;
  } catch (error) {
    expect(error).toBeInstanceOf(AccountChangedError);
    return true;
  }
};

afterEach(() => {
  resetAccountGuardForTests();
  mockMsal.addEventCallback.mockReset();
});

describe('account guard', () => {
  test('a change in another tab stops the page and reloads it', () => {
    signInAs(A);
    const reload = start();

    signInAs(B);
    storageEvent(B);

    expect(reload).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain(NOTICE);
    expect(document.body.querySelector('[role="alert"]')?.textContent).toBe(
      NOTICE,
    );
    expect(() => assertAccountUnchanged()).toThrow(AccountChangedError);
    expect(() => assertAccountUnchanged()).toThrow(
      'The signed-in account changed',
    );
  });

  test('listens to the MSAL account events', () => {
    signInAs(A);
    start();

    expect(mockMsal.addEventCallback).toHaveBeenCalledWith(
      expect.any(Function),
      expect.arrayContaining([
        EventType.ACTIVE_ACCOUNT_CHANGED,
        EventType.LOGIN_SUCCESS,
        EventType.LOGOUT_SUCCESS,
      ]),
    );
  });

  test('is a no-op until it is started', () => {
    signInAs(A);
    signInAs(B);

    expect(() => assertAccountUnchanged()).not.toThrow();
    expect(document.body.textContent).not.toContain(NOTICE);
  });

  test('starting twice registers once', () => {
    signInAs(A);
    start();
    start();

    expect(mockMsal.addEventCallback).toHaveBeenCalledTimes(1);
  });

  test('only writes are checked', () => {
    expect(isWrite()).toBe(false);
    expect(isWrite('get')).toBe(false);
    expect(isWrite('HEAD')).toBe(false);
    expect(isWrite('options')).toBe(false);
    expect(isWrite('post')).toBe(true);
    expect(isWrite('PUT')).toBe(true);
    expect(isWrite('patch')).toBe(true);
    expect(isWrite('DELETE')).toBe(true);
  });

  describe('state machine', () => {
    test('a page that loaded signed out adopts the first sign-in without a reload', () => {
      signInAs(null);
      const reload = start();

      signInAs(A);
      msalEvent(EventType.LOGIN_SUCCESS);
      storageEvent(A);

      expect(reload).not.toHaveBeenCalled();
      expect(refused()).toBe(false);
      expect(document.body.textContent).not.toContain(NOTICE);
    });

    test('a first sign-in seen first by a write is adopted too', () => {
      signInAs(null);
      const reload = start();

      signInAs(A);

      expect(refused()).toBe(false);
      expect(reload).not.toHaveBeenCalled();
    });

    test('signing out in this tab refuses writes without a reload; the next sign-in reloads', () => {
      signInAs(A);
      const reload = start();

      signInAs(null);
      msalEvent(EventType.LOGOUT_SUCCESS);

      expect(reload).not.toHaveBeenCalled();
      expect(refused()).toBe(true);
      expect(reload).not.toHaveBeenCalled();

      signInAs(B);
      msalEvent(EventType.ACTIVE_ACCOUNT_CHANGED);

      expect(reload).toHaveBeenCalledTimes(1);
      expect(refused()).toBe(true);
    });

    test('a sign-out in another tab reloads this one', () => {
      signInAs(A);
      const reload = start();

      signInAs(null);
      storageEvent(null);

      expect(reload).toHaveBeenCalledTimes(1);
      expect(refused()).toBe(true);
    });

    test('A to B and back to A before the handler runs still reloads', () => {
      signInAs(A);
      const reload = start();

      // The event carries B; by the time it is handled the live account is
      // A again.
      storageEvent(B);

      expect(reload).toHaveBeenCalledTimes(1);
      expect(refused()).toBe(true);
    });

    test('the same account with new claims (a token refresh) changes nothing', () => {
      signInAs(A);
      const reload = start();

      signInAs({ ...A, idTokenClaims: { roles: ['Zaplie.Admin'] } } as never);
      msalEvent(EventType.LOGIN_SUCCESS);
      msalEvent(EventType.ACTIVE_ACCOUNT_CHANGED);
      storageEvent({ ...A });

      expect(reload).not.toHaveBeenCalled();
      expect(refused()).toBe(false);
    });

    test('storage events that are not MSAL localStorage keys are ignored', () => {
      signInAs(A);
      const reload = start();

      storageEvent(B, { key: 'zaplie.theme' });
      storageEvent(B, { storageArea: window.sessionStorage });

      expect(reload).not.toHaveBeenCalled();
      expect(refused()).toBe(false);
    });

    test('a page restored from the back/forward cache after a switch reloads', () => {
      signInAs(A);
      const reload = start();

      signInAs(B);
      window.dispatchEvent(
        new PageTransitionEvent('pageshow', { persisted: false }),
      );
      expect(reload).not.toHaveBeenCalled();

      window.dispatchEvent(
        new PageTransitionEvent('pageshow', { persisted: true }),
      );
      expect(reload).toHaveBeenCalledTimes(1);
    });

    test('two signals reload once and show one notice', () => {
      signInAs(A);
      const reload = start();

      signInAs(B);
      storageEvent(B);
      msalEvent(EventType.ACTIVE_ACCOUNT_CHANGED);
      expect(refused()).toBe(true);

      expect(reload).toHaveBeenCalledTimes(1);
      expect(document.body.querySelectorAll('[role="alert"]')).toHaveLength(1);
    });
  });
});

describe('axios writes', () => {
  const originalAdapter = axios.defaults.adapter;
  let adapter: jest.Mock;

  beforeEach(() => {
    adapter = jest.fn(async config => ({
      data: { botPersona: 'x' },
      status: 200,
      statusText: 'OK',
      headers: {},
      config,
    }));
    axios.defaults.adapter = adapter as unknown as AxiosAdapter;
  });

  afterEach(() => {
    axios.defaults.adapter = originalAdapter;
  });

  test('an axios write after a switch in another tab is refused; a read is not', async () => {
    signInAs(A);
    const reload = start();

    signInAs(B);

    await expect(updateBotPersona('token', 'draft')).rejects.toBeInstanceOf(
      AccountChangedError,
    );
    expect(adapter).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledTimes(1);

    await expect(getBotPersona('token')).resolves.toEqual({
      botPersona: 'x',
    });
    expect(adapter).toHaveBeenCalledTimes(1);
  });

  test('an axios write with no change goes out', async () => {
    signInAs(A);
    start();

    await expect(updateBotPersona('token', 'draft')).resolves.toEqual({
      botPersona: 'x',
    });
    expect(adapter).toHaveBeenCalledTimes(1);
  });
});
