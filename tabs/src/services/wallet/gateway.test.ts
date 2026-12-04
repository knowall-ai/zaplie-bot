import {
  errorResponse,
  installFetchMock,
  jsonResponse,
} from '../../testUtils/fetchMock';
import { apiRequest } from './gateway';
import { classifyError } from '../../utils/appErrors';
import { getMsalInstance } from '../msalClient';

jest.mock('../msalClient', () => {
  const instance = {
    getActiveAccount: jest.fn(),
    getAllAccounts: jest.fn(),
    acquireTokenSilent: jest.fn(),
  };

  return { getMsalInstance: () => instance };
});

const mockMsal = getMsalInstance() as unknown as {
  getActiveAccount: jest.Mock;
  getAllAccounts: jest.Mock;
  acquireTokenSilent: jest.Mock;
};

describe('lnbits gateway', () => {
  let mockFetch: jest.MockedFunction<typeof fetch>;

  beforeEach(() => {
    mockFetch = installFetchMock();
    mockMsal.getActiveAccount.mockReturnValue({ localAccountId: 'aad-1' });
    mockMsal.getAllAccounts.mockReturnValue([]);
    mockMsal.acquireTokenSilent.mockResolvedValue({
      idToken: 'entra-id-token',
    });
  });

  test('calls a same-origin path with an Entra token and no LNbits key', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse([{ id: 'wallet-1' }]));

    await expect(apiRequest('/wallets')).resolves.toEqual([{ id: 'wallet-1' }]);

    expect(mockFetch).toHaveBeenCalledWith('/api/wallet/wallets', {
      signal: expect.any(AbortSignal),
      headers: { Authorization: 'Bearer entra-id-token' },
    });
    expect(JSON.stringify(mockFetch.mock.calls)).not.toMatch(/X-Api-Key/i);
  });

  test('sends JSON bodies with a content type', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true }));

    await apiRequest('/zaps', {
      method: 'POST',
      body: JSON.stringify({ amount: 10 }),
    });

    expect(mockFetch.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      headers: {
        Authorization: 'Bearer entra-id-token',
        'Content-Type': 'application/json',
      },
    });
  });

  test('fails loudly when nobody is signed in', async () => {
    mockMsal.getActiveAccount.mockReturnValue(null);

    await expect(apiRequest('/wallets')).rejects.toThrow('Sign in is required');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('surfaces the error the gateway reports', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({ error: 'Wallet does not belong to this account' }),
    } as unknown as Response);

    await expect(apiRequest('/wallets/w1/payments')).rejects.toThrow(
      'Wallet does not belong to this account',
    );
  });

  test('aborts a stalled request instead of leaving the caller loading', async () => {
    jest.useFakeTimers();
    mockFetch.mockImplementationOnce(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          const { signal } = init as RequestInit;
          signal?.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          );
          // Advancing here guarantees the timeout was already scheduled.
          jest.advanceTimersByTime(30_000);
        }),
    );

    try {
      await expect(apiRequest('/wallets/w1/payments')).rejects.toThrow(
        'Request timed out after 30000ms',
      );
    } finally {
      jest.useRealTimers();
    }
  });

  test('a request that never reaches the gateway reads as an unreachable service', async () => {
    mockFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    const error = await apiRequest('/wallets').catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe('ServiceUnreachableError');
    expect((error as Error).message).toContain('Failed to fetch');
    expect(classifyError(error)).toBe('wallet-unreachable');
  });

  test('falls back to the status when the gateway sends no JSON', async () => {
    mockFetch.mockResolvedValueOnce(errorResponse(500));

    await expect(apiRequest('/wallets')).rejects.toThrow(
      'Request failed with status 500',
    );
  });
});

describe('the request timeout covers the body', () => {
  let mockFetch: jest.MockedFunction<typeof fetch>;

  beforeEach(() => {
    mockFetch = installFetchMock();
    mockMsal.getActiveAccount.mockReturnValue({ localAccountId: 'aad-1' });
    mockMsal.acquireTokenSilent.mockResolvedValue({
      idToken: 'entra-id-token',
    });
  });

  test('a response whose body never arrives rejects with the timeout error', async () => {
    jest.useFakeTimers();
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      // The headers came back; the body stalls past the deadline.
      json: () =>
        new Promise(() => {
          jest.advanceTimersByTime(30_000);
        }),
    } as unknown as Response);
    try {
      await expect(apiRequest('/wallets')).rejects.toThrow(
        'Request timed out after 30000ms',
      );
    } finally {
      jest.useRealTimers();
    }
  });

  test('an error response whose body never arrives rejects with the timeout error', async () => {
    jest.useFakeTimers();
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 502,
      json: () =>
        new Promise(() => {
          jest.advanceTimersByTime(30_000);
        }),
    } as unknown as Response);
    try {
      await expect(apiRequest('/wallets')).rejects.toThrow(
        'Request timed out after 30000ms',
      );
    } finally {
      jest.useRealTimers();
    }
  });
});
