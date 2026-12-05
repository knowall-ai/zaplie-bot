import {
  GraphRefusedError,
  listGroupMembers,
  removeGroupMember,
} from './graphAdmins';

jest.mock('./msalClient', () => ({
  getMsalInstance: () => ({
    getActiveAccount: () => ({ username: 'admin@example.com' }),
    getAllAccounts: () => [],
    acquireTokenSilent: async () => ({ accessToken: 'graph-token' }),
  }),
}));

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
