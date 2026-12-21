import { getOrganizationName } from './tenant';

jest.mock('./msalClient', () => ({
  getMsalInstance: () => ({
    getActiveAccount: () => ({ username: 'admin@example.com' }),
    getAllAccounts: () => [],
    acquireTokenSilent: async () => ({ accessToken: 'graph-token' }),
  }),
}));
jest.mock('./wallet/gateway', () => ({ apiRequestAt: jest.fn() }));

const mockFetch = jest.fn();

beforeEach(() => {
  mockFetch.mockReset();
  global.fetch = mockFetch as unknown as typeof fetch;
});
afterEach(() => {
  jest.useRealTimers();
});

describe('getOrganizationName', () => {
  test('gives up on a body that never arrives, after the Graph deadline', async () => {
    jest.useFakeTimers();
    mockFetch.mockImplementation(async (_url: string, init: RequestInit) => ({
      ok: true,
      status: 200,
      // Headers arrived; the body only ends if the request is aborted.
      json: () =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    }));

    let settled = false;
    let name: string | null | undefined;
    const pending = getOrganizationName().then(value => {
      settled = true;
      name = value;
    });
    // Let the token and the request start (microtasks only: timers are fake).
    for (let i = 0; i < 50 && mockFetch.mock.calls.length === 0; i += 1) {
      await Promise.resolve();
    }
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(init.signal).toBeDefined();

    jest.advanceTimersByTime(15000);
    await pending;
    expect(settled).toBe(true);
    expect(name).toBe(null);
  });

  test('returns the organisation name, trimmed', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ value: [{ displayName: '  KnowAll AI ' }] }),
    });

    await expect(getOrganizationName()).resolves.toBe('KnowAll AI');
    expect(mockFetch.mock.calls[0][0]).toBe(
      'https://graph.microsoft.com/v1.0/organization?$select=displayName',
    );
  });
});
