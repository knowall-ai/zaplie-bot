import {
  ApiError,
  classifyError,
  newReferenceId,
  reportClientError,
  ServiceUnreachableError,
} from './appErrors';

describe('classifyError', () => {
  test.each([
    [new ApiError('invalid token', 401), 'signed-out'],
    [new Error('Sign in is required'), 'signed-out'],
    [new ApiError('not a member of this organisation', 403), 'not-member'],
    [
      new ApiError('No Zaplie wallet is linked to this account', 403),
      'not-member',
    ],
    [new ApiError('Zaplie.Admin role required', 403), 'forbidden'],
    [
      new ApiError('an administrator of this organisation is required', 403),
      'forbidden',
    ],
    [new ApiError('not available for this organisation yet', 403), 'forbidden'],
    [
      new ApiError('The wallet service is unavailable', 502),
      'wallet-unreachable',
    ],
    [new Error('NWC get_balance timed out'), 'wallet-unreachable'],
    [new ApiError('not_found', 404), 'not-found'],
    [new Error('boom'), 'unknown'],
    ['string', 'unknown'],
  ])('%s is %s', (error, kind) => {
    expect(classifyError(error)).toBe(kind);
  });

  test('a request that never reached the service is unreachable; any other TypeError is not', () => {
    expect(
      classifyError(
        new ServiceUnreachableError(new TypeError('Failed to fetch')),
      ),
    ).toBe('wallet-unreachable');
    // A bug in a screen is not an outage.
    expect(
      classifyError(new TypeError('Cannot read properties of undefined')),
    ).toBe('unknown');
    expect(classifyError(new TypeError('Failed to fetch'))).toBe('unknown');
    // Whatever words the message of a bug happens to contain.
    expect(
      classifyError(
        new TypeError("Cannot read properties of undefined (reading 'relay')"),
      ),
    ).toBe('unknown');
    expect(classifyError(new ReferenceError('NWC is not defined'))).toBe(
      'unknown',
    );
    expect(classifyError(new Error('NWC get_balance timed out'))).toBe(
      'wallet-unreachable',
    );
  });

  test('reference ids are short and unambiguous', () => {
    const ids = new Set(Array.from({ length: 50 }, newReferenceId));
    for (const id of Array.from(ids)) expect(id).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    expect(ids.size).toBeGreaterThan(45);
  });
});

describe('reportClientError', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  test('a report posts the reference id to the backend', () => {
    const mockFetch = jest.fn().mockResolvedValue({ ok: true, status: 204 });
    global.fetch = mockFetch as unknown as typeof fetch;

    reportClientError({
      referenceId: 'AB12CD34',
      kind: 'render',
      route: '/wallet',
      message: 'x'.repeat(400),
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/api\/client-errors$/);
    expect(init.method).toBe('POST');
    const body = JSON.parse(String(init.body));
    expect(body.referenceId).toBe('AB12CD34');
    expect(body.message).toHaveLength(300);
  });
});
