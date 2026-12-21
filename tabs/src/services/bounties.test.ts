import { createBounty, NewBounty } from './bounties';

const mockApiRequestAt = jest.fn();
jest.mock('./wallet/gateway', () => ({
  apiRequestAt: (...args: unknown[]) => mockApiRequestAt(...args),
}));

const valid: NewBounty = {
  title: 'Win the quiz',
  description: '',
  prizeSats: 21,
  deadline: null,
};

describe('createBounty', () => {
  beforeEach(() => {
    mockApiRequestAt.mockReset();
    mockApiRequestAt.mockResolvedValue({ bounty: { id: 'b1' } });
  });

  test('sends a valid bounty as it is', async () => {
    await createBounty(valid, 21);
    await createBounty(valid, null);
    expect(mockApiRequestAt).toHaveBeenCalledTimes(2);
    const [, path, init] = mockApiRequestAt.mock.calls[0];
    expect(path).toBe('/');
    expect(JSON.parse(init.body)).toEqual(valid);
  });

  test.each([
    ['an unknown field', { ...valid, status: 'awarded' }],
    ['a negative prize', { ...valid, prizeSats: -1 }],
    ['a zero prize', { ...valid, prizeSats: 0 }],
    ['a fractional prize', { ...valid, prizeSats: 1.5 }],
    ['a prize above the cap', { ...valid, prizeSats: 101 }],
  ])('refuses %s without a request', async (_name, bounty) => {
    await expect(createBounty(bounty as NewBounty, 100)).rejects.toThrow();
    expect(mockApiRequestAt).not.toHaveBeenCalled();
  });
});
