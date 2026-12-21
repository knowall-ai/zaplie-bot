import {
  GraphRefusedError,
  addGroupMember,
  listGroupMembers,
  removeGroupMember,
} from './graphAdmins';
import {
  AccountChangedError,
  resetAccountGuardForTests,
  startAccountGuard,
} from './accountGuard';
import { getMsalInstance } from './msalClient';

let mockAccount: Record<string, string> = { username: 'admin@example.com' };

jest.mock('./msalClient', () => {
  const instance = {
    getActiveAccount: () => mockAccount,
    getAllAccounts: () => [],
    acquireTokenSilent: async () => ({ accessToken: 'graph-token' }),
    addEventCallback: () => 'callback-id',
  };
  return { getMsalInstance: () => instance };
});

const GROUP = 'abcdef01-2345-4678-9abc-def012345678';
const mockFetch = jest.fn();

beforeEach(() => {
  mockFetch.mockReset();
  global.fetch = mockFetch as unknown as typeof fetch;
});

describe('graphAdmins', () => {
  test('a member Graph returns without a name is listed by sign-in name, then id', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        value: [
          { id: 'id-1', displayName: null, userPrincipalName: null },
          { id: 'id-2', displayName: null, userPrincipalName: 'ann@x.example' },
        ],
      }),
    });

    const members = await listGroupMembers(GROUP);

    expect(members.map(member => member.displayName)).toEqual([
      'id-1',
      'ann@x.example',
    ]);
  });

  test('a Graph call that does not answer fails with a message', async () => {
    mockFetch.mockRejectedValue(new DOMException('timed out', 'TimeoutError'));

    await expect(listGroupMembers(GROUP)).rejects.toThrow(
      /did not answer in time/,
    );
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(init.signal).toBeDefined();
  });
  test('a 403 on the members read is a refusal, not a missing permission', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 403 });

    await expect(listGroupMembers(GROUP)).rejects.toBeInstanceOf(
      GraphRefusedError,
    );
  });

  test("removing a member accepts Graph's 204", async () => {
    const json = jest.fn();
    mockFetch.mockResolvedValue({ ok: true, status: 204, json });

    await expect(removeGroupMember(GROUP, 'id-1')).resolves.toBeUndefined();
    expect(json).not.toHaveBeenCalled();
  });
});

describe('the account guard on Graph writes', () => {
  const A = { homeAccountId: 'a.t1', localAccountId: 'a', tenantId: 't1' };
  const B = { homeAccountId: 'b.t2', localAccountId: 'b', tenantId: 't2' };
  let reload: jest.Mock;

  beforeEach(() => {
    mockAccount = A;
    reload = jest.fn();
    startAccountGuard(getMsalInstance(), { reload });
  });

  afterEach(() => {
    resetAccountGuardForTests();
    mockAccount = { username: 'admin@example.com' };
  });

  const writesSent = () =>
    mockFetch.mock.calls.filter(([, init]) =>
      ['POST', 'DELETE'].includes(
        String((init as RequestInit | undefined)?.method).toUpperCase(),
      ),
    );

  test('a Graph write after an account change is refused', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: 'user-x' }),
    });
    // Another tab switched the shared MSAL cache to B.
    mockAccount = B;

    await expect(removeGroupMember('g', 'm')).rejects.toBeInstanceOf(
      AccountChangedError,
    );
    await expect(addGroupMember('g', 'x@y')).rejects.toBeInstanceOf(
      AccountChangedError,
    );
    expect(writesSent()).toHaveLength(0);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  test('with no change, Graph writes go out', async () => {
    mockFetch.mockResolvedValue({ ok: true, status: 204, json: jest.fn() });

    await expect(removeGroupMember('g', 'm')).resolves.toBeUndefined();
    expect(writesSent()).toHaveLength(1);
    expect(reload).not.toHaveBeenCalled();
  });
});
