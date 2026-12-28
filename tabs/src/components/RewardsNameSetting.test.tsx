import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import RewardsNameSetting, {
  REWARD_NAME_INPUT_TEST_ID,
} from './RewardsNameSetting';
import { RewardNameContext } from './RewardNameContext';
import { RewardNameError } from '../apiService';

const mockUseMsal = jest.fn();
const mockAcquireIdToken = jest.fn();
const mockIsZaplieAdmin = jest.fn();
// The reward-name field by its test id, not DOM order (CodeRabbit on PR 644).
const REWARD_NAME_INPUT = `[data-testid="${REWARD_NAME_INPUT_TEST_ID}"]`;
const mockUpdateRewardName = jest.fn();
const mockToastSuccess = jest.fn();
const mockToastError = jest.fn();

jest.mock('@azure/msal-react', () => ({
  useMsal: () => mockUseMsal(),
}));

jest.mock('../services/adminRole', () => ({
  ...jest.requireActual('../services/adminRole'),
  acquireIdToken: (_instance: unknown, account: unknown) =>
    mockAcquireIdToken(account),
  isZaplieAdmin: (account: unknown) => mockIsZaplieAdmin(account),
}));

jest.mock('../apiService', () => ({
  ...jest.requireActual('../apiService'),
  updateRewardName: (idToken: string, rewardName: string) =>
    mockUpdateRewardName(idToken, rewardName),
}));

jest.mock('react-toastify', () => ({
  toast: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: (...args: unknown[]) => mockToastError(...args),
  },
}));

let container: HTMLDivElement;
let root: Root;

const mountSetting = (value: React.ContextType<typeof RewardNameContext>) => {
  root.render(
    <RewardNameContext.Provider value={value}>
      <RewardsNameSetting />
    </RewardNameContext.Provider>,
  );
};

const renderSetting = async (
  value: React.ContextType<typeof RewardNameContext>,
) => {
  await act(async () => {
    mountSetting(value);
  });
};

const settle = async () => {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
};

const eventually = async (assertion: () => void) => {
  let lastError: unknown;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await settle();
    }
  }
  throw lastError;
};

const getButton = (label: string) => {
  const button = Array.from(container.querySelectorAll('button')).find(
    candidate => candidate.textContent?.trim() === label,
  );
  if (!button) throw new Error(`Button "${label}" was not rendered.`);
  return button;
};

const setInputValue = (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set;
  if (!setter) throw new Error('The input value setter is unavailable.');
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
};

describe('RewardsNameSetting', () => {
  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    jest.clearAllMocks();
    mockAcquireIdToken.mockResolvedValue('id-token');
    mockIsZaplieAdmin.mockReturnValue(true);
    mockUseMsal.mockReturnValue({
      instance: {},
      accounts: [{ localAccountId: 'aad-1' }],
    });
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

  test('shows the configuration failure and exposes retry', async () => {
    const retry = jest.fn();

    await renderSetting({
      rewardName: null,
      rewardNameLabel: 'sats',
      setRewardName: jest.fn(),
      isLoading: false,
      error: new Error('Configuration unavailable'),
      retry,
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "We couldn't load the current reward name.",
    );
    await act(async () => {
      getButton('Try again').click();
    });
    expect(retry).toHaveBeenCalledTimes(1);
  });

  test('normalizes and saves an admin edit into shared context', async () => {
    const setRewardName = jest.fn();
    mockUpdateRewardName.mockResolvedValue({ rewardName: 'Points' });

    await renderSetting({
      rewardName: 'Sats',
      rewardNameLabel: 'Sats',
      setRewardName,
      isLoading: false,
      error: null,
      retry: jest.fn(),
    });

    await act(async () => {
      getButton('Edit').click();
    });
    const input = container.querySelector<HTMLInputElement>(REWARD_NAME_INPUT);
    if (!input) throw new Error('Reward name input was not rendered.');
    await act(async () => {
      setInputValue(input, '  Points  ');
    });
    await act(async () => {
      getButton('Save').click();
    });

    await eventually(() => {
      expect(mockUpdateRewardName).toHaveBeenCalledWith(
        'id-token',
        '  Points  ',
      );
    });
    expect(setRewardName).toHaveBeenCalledWith('Points');
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Reward name saved.',
    );
  });

  test('checks the admin role of, and saves as, the active account', async () => {
    // Two accounts in the MSAL cache: the active one is the second.
    const active = { localAccountId: 'aad-2' };
    mockUseMsal.mockReturnValue({
      instance: { getActiveAccount: () => active },
      accounts: [{ localAccountId: 'aad-1' }, active],
    });
    mockUpdateRewardName.mockResolvedValue({ rewardName: 'Points' });

    await renderSetting({
      rewardName: 'Sats',
      rewardNameLabel: 'Sats',
      setRewardName: jest.fn(),
      isLoading: false,
      error: null,
      retry: jest.fn(),
    });
    expect(mockIsZaplieAdmin).toHaveBeenCalledWith(active);
    expect(mockIsZaplieAdmin).not.toHaveBeenCalledWith({
      localAccountId: 'aad-1',
    });

    await act(async () => {
      getButton('Edit').click();
    });
    const input = container.querySelector<HTMLInputElement>(REWARD_NAME_INPUT);
    if (!input) throw new Error('Reward name input was not rendered.');
    await act(async () => {
      setInputValue(input, 'Points');
    });
    await act(async () => {
      getButton('Save').click();
    });

    await eventually(() => {
      expect(mockUpdateRewardName).toHaveBeenCalledWith(
        expect.anything(),
        'Points',
      );
    });
    expect(mockAcquireIdToken).toHaveBeenCalledWith(active);
  });

  test('keeps a failed save visible and editable', async () => {
    mockUpdateRewardName.mockRejectedValue(new Error('backend unavailable'));

    await renderSetting({
      rewardName: 'Sats',
      rewardNameLabel: 'Sats',
      setRewardName: jest.fn(),
      isLoading: false,
      error: null,
      retry: jest.fn(),
    });

    await act(async () => {
      getButton('Edit').click();
    });
    await act(async () => {
      getButton('Save').click();
    });
    await eventually(() => {
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        "We couldn't save the reward name. Try again.",
      );
    });
    expect(
      (
        container.querySelector<HTMLInputElement>(
          REWARD_NAME_INPUT,
        ) as HTMLInputElement
      ).disabled,
    ).toBe(false);
    expect(mockToastError).toHaveBeenCalledWith('Error updating reward name.');
    // A failed request is not an invalid name, so the field is not flagged.
    expect(
      container
        .querySelector<HTMLInputElement>(REWARD_NAME_INPUT)
        ?.getAttribute('aria-invalid'),
    ).toBeNull();
  });

  test('passes the raw field value so a pasted control character is refused', async () => {
    mockUpdateRewardName.mockResolvedValue({ rewardName: 'Zaps' });

    await renderSetting({
      rewardName: 'Sats',
      rewardNameLabel: 'Sats',
      setRewardName: jest.fn(),
      isLoading: false,
      error: null,
      retry: jest.fn(),
    });

    await act(async () => {
      getButton('Edit').click();
    });
    const input = container.querySelector<HTMLInputElement>(REWARD_NAME_INPUT);
    if (!input) throw new Error('Reward name input was not rendered.');
    await act(async () => {
      setInputValue(input, '\tZaps');
    });
    await act(async () => {
      getButton('Save').click();
    });

    // trim() would drop the tab; updateRewardName checks before trimming.
    await eventually(() => {
      expect(mockUpdateRewardName).toHaveBeenCalledWith(
        expect.any(String),
        '\tZaps',
      );
    });
  });

  test('marks the field invalid when the name itself is blank', async () => {
    await renderSetting({
      rewardName: 'Sats',
      rewardNameLabel: 'Sats',
      setRewardName: jest.fn(),
      isLoading: false,
      error: null,
      retry: jest.fn(),
    });

    await act(async () => {
      getButton('Edit').click();
    });
    const input = container.querySelector<HTMLInputElement>(REWARD_NAME_INPUT);
    if (!input) throw new Error('Reward name input was not rendered.');
    await act(async () => {
      setInputValue(input, '   ');
    });
    await act(async () => {
      getButton('Save').click();
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'Enter a reward name before saving.',
    );
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(mockUpdateRewardName).not.toHaveBeenCalled();
  });

  test('keeps an in-progress edit when a provider retry resolves', async () => {
    await renderSetting({
      rewardName: 'Sats',
      rewardNameLabel: 'Sats',
      setRewardName: jest.fn(),
      isLoading: false,
      error: null,
      retry: jest.fn(),
    });

    await act(async () => {
      getButton('Edit').click();
    });
    const input = container.querySelector<HTMLInputElement>(REWARD_NAME_INPUT);
    if (!input) throw new Error('Reward name input was not rendered.');
    await act(async () => {
      setInputValue(input, 'Karma');
    });

    // A provider retry resolving mid-edit pushes a new context value through.
    await renderSetting({
      rewardName: 'Points',
      rewardNameLabel: 'Points',
      setRewardName: jest.fn(),
      isLoading: false,
      error: null,
      retry: jest.fn(),
    });

    expect(
      container.querySelector<HTMLInputElement>(REWARD_NAME_INPUT)?.value,
    ).toBe('Karma');
  });

  test('shows why a reward name was refused instead of the generic retry', async () => {
    const setRewardName = jest.fn();
    mockUpdateRewardName.mockRejectedValue(
      new RewardNameError('The reward name must be at most 32 characters.'),
    );

    await renderSetting({
      rewardName: 'Sats',
      rewardNameLabel: 'Sats',
      setRewardName,
      isLoading: false,
      error: null,
      retry: jest.fn(),
    });

    await act(async () => {
      getButton('Edit').click();
    });
    await act(async () => {
      getButton('Save').click();
    });
    await eventually(() => {
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        'The reward name must be at most 32 characters.',
      );
    });
    expect(setRewardName).not.toHaveBeenCalled();
    expect(
      (
        container.querySelector<HTMLInputElement>(
          REWARD_NAME_INPUT,
        ) as HTMLInputElement
      ).disabled,
    ).toBe(false);
    expect(
      container
        .querySelector<HTMLInputElement>(REWARD_NAME_INPUT)
        ?.getAttribute('aria-invalid'),
    ).toBe('true');
  });

  test('counts the characters left while editing, past the limit too', async () => {
    await renderSetting({
      rewardName: 'Sats',
      rewardNameLabel: 'Sats',
      setRewardName: jest.fn(),
      isLoading: false,
      error: null,
      retry: jest.fn(),
    });

    await act(async () => {
      getButton('Edit').click();
    });
    const count = () =>
      container.querySelector('#reward-name-count')?.textContent;
    expect(count()).toBe('28 characters left');

    const input = container.querySelector<HTMLInputElement>(REWARD_NAME_INPUT);
    if (!input) throw new Error('Reward name input was not rendered.');
    // An emoji is one character, as the backend counts it.
    await act(async () => {
      setInputValue(input, '🎉'.repeat(32));
    });
    expect(count()).toBe('0 characters left');

    await act(async () => {
      setInputValue(input, 'a'.repeat(33));
    });
    expect(count()).toBe('1 character over the limit');
  });
});
