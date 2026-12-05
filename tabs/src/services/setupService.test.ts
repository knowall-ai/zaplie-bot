import axios, { AxiosAdapter } from 'axios';
import { startGithubAppCreation } from './setupService';
import {
  AccountChangedError,
  resetAccountGuardForTests,
  startAccountGuard,
} from './accountGuard';
import { getMsalInstance } from './msalClient';

jest.mock('./msalClient', () => {
  const instance = {
    getActiveAccount: jest.fn(),
    getAllAccounts: jest.fn(),
    addEventCallback: jest.fn(),
  };
  return { getMsalInstance: () => instance };
});

const mockMsal = getMsalInstance() as unknown as {
  getActiveAccount: jest.Mock;
  getAllAccounts: jest.Mock;
};

const A = { homeAccountId: 'a.t1', localAccountId: 'a', tenantId: 't1' };
const B = { homeAccountId: 'b.t2', localAccountId: 'b', tenantId: 't2' };

const signInAs = (account: typeof A) => {
  mockMsal.getActiveAccount.mockReturnValue(account);
  mockMsal.getAllAccounts.mockReturnValue([account]);
};

describe('startGithubAppCreation and the account guard', () => {
  const originalAdapter = axios.defaults.adapter;
  let reload: jest.Mock;
  let submit: jest.SpyInstance;
  let onManifest: () => void;

  beforeEach(() => {
    onManifest = () => undefined;
    axios.defaults.adapter = (async config => {
      onManifest();
      return {
        data: {
          action: 'https://github.com/settings/apps/new',
          manifest: '{"name":"Zaplie"}',
        },
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
      };
    }) as AxiosAdapter;
    submit = jest
      .spyOn(HTMLFormElement.prototype, 'submit')
      .mockImplementation(() => undefined);
    signInAs(A);
    reload = jest.fn();
    startAccountGuard(getMsalInstance(), { reload });
  });

  afterEach(() => {
    resetAccountGuardForTests();
    axios.defaults.adapter = originalAdapter;
    submit.mockRestore();
    document.body.querySelectorAll('form').forEach(form => form.remove());
  });

  test('the GitHub App form is not posted after a change', async () => {
    // The account changes while the manifest is being fetched.
    onManifest = () => signInAs(B);

    await expect(startGithubAppCreation('token')).rejects.toBeInstanceOf(
      AccountChangedError,
    );
    expect(document.body.querySelector('form')).toBeNull();
    expect(submit).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  test('a change before the start is refused before the manifest is fetched', async () => {
    const fetched = jest.fn();
    onManifest = fetched;
    signInAs(B);

    await expect(startGithubAppCreation('token')).rejects.toBeInstanceOf(
      AccountChangedError,
    );
    expect(fetched).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  test('with no change the form is posted', async () => {
    await expect(startGithubAppCreation('token')).resolves.toBeUndefined();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('form')?.action).toBe(
      'https://github.com/settings/apps/new',
    );
  });
});
