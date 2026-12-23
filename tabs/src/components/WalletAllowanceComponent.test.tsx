import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import WalletAllowanceCard from './WalletAllowanceComponent';
import { RewardNameContext } from './RewardNameContext';

const mockUseMsal = jest.fn();
const mockGetUsers = jest.fn();

jest.mock('@azure/msal-react', () => ({
  useMsal: () => mockUseMsal(),
}));

jest.mock('../services/wallet/users', () => ({
  getUsers: (filter: unknown) => mockGetUsers(filter),
  getAllowance: jest.fn(async () => null),
}));

jest.mock('../services/wallet/wallets', () => ({
  getUserWallets: jest.fn(async () => []),
}));

jest.mock('../services/wallet/payments', () => ({
  getWalletTransactionsSince: jest.fn(async () => []),
}));

jest.mock('./SendZapsPopup', () => () => null);

let container: HTMLDivElement;
let root: Root;

describe('WalletAllowanceCard', () => {
  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    jest.clearAllMocks();
    mockGetUsers.mockResolvedValue([]);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  test('reads the allowance of the active account, not the first cached one', async () => {
    // Two accounts in the MSAL cache: the active one is the second.
    const active = { localAccountId: 'aad-2' };
    const accounts = [{ localAccountId: 'aad-1' }, active];
    const instance = { getActiveAccount: () => active };
    mockUseMsal.mockReturnValue({ instance, accounts });

    const mountCard = () => {
      root.render(
        <RewardNameContext.Provider
          value={{
            rewardName: 'Sats',
            rewardNameLabel: 'Sats',
            setRewardName: jest.fn(),
            isLoading: false,
            error: null,
            retry: jest.fn(),
          }}
        >
          <WalletAllowanceCard />
        </RewardNameContext.Provider>,
      );
    };
    await act(async () => {
      mountCard();
    });

    expect(mockGetUsers).toHaveBeenCalledWith({ aadObjectId: 'aad-2' });
    expect(mockGetUsers).not.toHaveBeenCalledWith({ aadObjectId: 'aad-1' });
  });
});
