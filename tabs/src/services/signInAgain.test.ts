import { signInAgain } from './signInAgain';

const mockClearCache = jest.fn();
jest.mock('./msalClient', () => ({
  getMsalInstance: () => ({ clearCache: () => mockClearCache() }),
}));

beforeEach(() => {
  mockClearCache.mockReset();
});

describe('signInAgain', () => {
  test('clears the cached sign-in, then opens the login page', async () => {
    const order: string[] = [];
    mockClearCache.mockImplementation(async () => {
      order.push('clear');
    });
    const go = jest.fn((url: string) => {
      order.push(`go ${url}`);
    });

    await signInAgain(go);

    expect(go).toHaveBeenCalledTimes(1);
    expect(go.mock.calls[0][0]).toMatch(/\/login$/);
    expect(order[0]).toBe('clear');
    expect(order[1]).toMatch(/^go .*\/login$/);
  });

  test('still opens the login page when the cache cannot be cleared', async () => {
    mockClearCache.mockRejectedValue(new Error('storage unavailable'));
    const go = jest.fn();

    await signInAgain(go);

    expect(go).toHaveBeenCalledTimes(1);
    expect(go.mock.calls[0][0]).toMatch(/\/login$/);
  });
});
