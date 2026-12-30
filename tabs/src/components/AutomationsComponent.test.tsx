import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from '@jest/globals';
import AutomationsComponent from './AutomationsComponent';
import type { AutomationsStats } from '../services/automationsStatsService';
import type { WebhookKey } from '../services/webhookKeysService';
import type { GithubSetupStatus } from '../services/setupService';

interface MsalContextStub {
  instance: Record<string, unknown>;
  accounts: { homeAccountId: string }[];
}

const mockUseMsal = jest.fn<MsalContextStub, []>();
const mockAcquireIdToken = jest.fn<Promise<string>, [unknown?]>();
const mockToastError = jest.fn<void, unknown[]>();
const mockToastSuccess = jest.fn<void, unknown[]>();
const mockGetGithubConnection = jest.fn<
  Promise<{ connected: boolean }>,
  [string]
>();
const mockGetAutomationsStats = jest.fn<Promise<AutomationsStats>, [string]>();
const mockGetWebhookKeys = jest.fn<Promise<WebhookKey[]>, [string]>();
const mockCreateWebhookKey = jest.fn<
  Promise<{ key: string; id: string }>,
  []
>();
const mockConfirmWebhookKeyShown = jest.fn<Promise<void>, [string, string]>();
const mockIsAdmin = jest.fn<boolean, []>();
const mockGetGithubSetupStatus = jest.fn<
  Promise<GithubSetupStatus>,
  [string]
>();
const mockStartGithubAppCreation = jest.fn<
  Promise<void>,
  [string, string | undefined]
>();

jest.mock('@azure/msal-react', () => ({
  useMsal: () => mockUseMsal(),
}));

jest.mock('../services/adminRole', () => ({
  ...require('@jest/globals').jest.requireActual('../services/adminRole'),
  acquireIdToken: (_instance: unknown, account: unknown) =>
    mockAcquireIdToken(account),
  isZaplieAdmin: () => mockIsAdmin(),
}));

jest.mock('../services/setupService', () => ({
  getGithubSetupStatus: (idToken: string) => mockGetGithubSetupStatus(idToken),
  startGithubAppCreation: (idToken: string, organization?: string) =>
    mockStartGithubAppCreation(idToken, organization),
}));

const mockGetRewardPolicy = jest.fn<Promise<unknown>, [string]>();
const mockUpdateRewardAmounts = jest.fn<
  Promise<{ rewardAmounts: Record<string, number> }>,
  [string, Record<string, number>]
>();

jest.mock('../apiService', () => ({
  getAutomations: () => Promise.resolve({ repos: [] }),
  updateAutomations: () => Promise.resolve({ repos: [] }),
  getRewardPolicy: (idToken: string) => mockGetRewardPolicy(idToken),
  updateRewardPolicy: () => Promise.reject(new Error('not used')),
  getPeople: () => Promise.resolve([]),
  updateRewardAmounts: (idToken: string, amounts: Record<string, number>) =>
    mockUpdateRewardAmounts(idToken, amounts),
  getAllowanceStatus: () =>
    Promise.resolve({
      policy: {
        version: 1,
        enabled: false,
        amountSats: null,
        period: null,
        anchorWeekday: null,
        anchorDay: null,
        anchorTime: null,
        timezone: null,
        memo: '',
        payLink: { minSats: null, maxSats: null, commentChars: 0 },
        overwriteDrift: false,
        excludedOids: [],
        updatedAt: null,
        updatedBy: null,
      },
      maxAmountSats: 100000,
      fund: { configured: false, wallets: [], health: null },
      lastRun: null,
      lastAdminApply: null,
      running: false,
      timer: {
        enabled: true,
        disabled: false,
        invalid: false,
        intervalMinutes: 360,
      },
    }),
  updateAllowancePolicy: () => Promise.reject(new Error('not used')),
  previewAllowanceSync: () => Promise.reject(new Error('not used')),
  applyAllowanceSync: () => Promise.reject(new Error('not used')),
}));

const unconfiguredPolicy = {
  rewardAmounts: {},
  maxAmountSats: 10000,
  rewardPolicy: { version: 1, levels: {}, overrides: {}, budget: null },
};

jest.mock('../services/connectionsService', () => ({
  getGithubConnection: (idToken: string) => mockGetGithubConnection(idToken),
  getGithubInstallUrl: () => Promise.resolve('https://github.test/install'),
}));

jest.mock('../services/automationsStatsService', () => ({
  getAutomationsStats: (idToken: string) => mockGetAutomationsStats(idToken),
}));

jest.mock('../services/webhookKeysService', () => ({
  getWebhookKeys: (idToken: string) => mockGetWebhookKeys(idToken),
  createWebhookKey: () => mockCreateWebhookKey(),
  confirmWebhookKeyShown: (idToken: string, id: string) =>
    mockConfirmWebhookKeyShown(idToken, id),
  revokeWebhookKey: () => Promise.resolve(),
}));

jest.mock('react-toastify', () => ({
  ToastContainer: () => null,
  toast: {
    error: (...args: unknown[]) => mockToastError(...args),
    success: (...args: unknown[]) => mockToastSuccess(...args),
  },
}));

const webhookKey: WebhookKey = {
  id: '6f0b1e2c-6a4d-4c1a-9a0d-0b6a9c2f1e33',
  label: 'Treasury payout runner',
  last4: 'a1b2',
  createdAt: '2026-08-01T10:00:00.000Z',
  revokedAt: null,
};

const emptyStats: AutomationsStats = {
  paidSatsThisMonth: 0,
  paymentsThisMonth: 0,
  runsByEventType: {},
  engagementByAudience: { teammates: [], copilots: [], customers: [] },
  recentPayments: [],
};

const createdStatus: GithubSetupStatus = {
  created: true,
  slug: 'zaplie-rewards-abcd',
  htmlUrl: 'https://github.com/apps/zaplie-rewards-abcd',
  source: 'manifest',
  installationReady: true,
};

let container: HTMLDivElement;
let root: Root;

function mountAutomations(): void {
  root.render(<AutomationsComponent />);
}

const renderAutomations = async () => {
  await act(async () => {
    mountAutomations();
  });
  // Let the two load effects settle.
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
};

beforeEach(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  jest.clearAllMocks();
  mockUseMsal.mockReturnValue({
    instance: {},
    accounts: [{ homeAccountId: 'account-1' }],
  });
  mockAcquireIdToken.mockResolvedValue('id-token');
  mockIsAdmin.mockReturnValue(true);
  mockGetGithubSetupStatus.mockResolvedValue(createdStatus);
  mockGetGithubConnection.mockResolvedValue({ connected: true });
  mockGetWebhookKeys.mockResolvedValue([webhookKey]);
  mockCreateWebhookKey.mockResolvedValue({ key: 'zpl_x', id: 'id' });
  mockConfirmWebhookKeyShown.mockResolvedValue();
  mockGetRewardPolicy.mockResolvedValue(unconfiguredPolicy);
  mockUpdateRewardAmounts.mockResolvedValue({
    rewardAmounts: { githubPrMergedSats: 21 },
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

describe('AutomationsComponent panel independence', () => {
  test('renders the other panels while stats is still pending', async () => {
    // Never resolves: under Promise.all/allSettled the banner and the key list
    // would still be waiting here, so this is what proves they are independent
    // rather than merely tolerant of a rejection in the same microtask.
    mockGetAutomationsStats.mockReturnValue(new Promise(() => undefined));

    await renderAutomations();

    expect(container.textContent).toContain('App installed');
    expect(container.textContent).toContain(webhookKey.label);
    // Stats itself is still loading, so no error state yet.
    expect(container.textContent).toContain('Loading recipient activity');
    expect(mockToastError).not.toHaveBeenCalled();
  });

  test('the API keys card says GitHub uses the signed webhook and names what is still manual', async () => {
    mockGetAutomationsStats.mockResolvedValue(emptyStats);

    await renderAutomations();

    const card = container.querySelector(
      '[data-testid="logic-apps-pilot-card"]',
    );
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain('Reward API keys');
    expect(card?.textContent).toContain('signed webhook');
    expect(card?.textContent).toContain('The Logic App template is legacy.');
    expect(card?.textContent).toContain(
      'Uncertain payment outcomes are still reconciled by an operator.',
    );
    expect(card?.textContent).not.toContain('Draft — not production ready');
  });

  test('shows the weekly allowances panel, read-only for a non-admin', async () => {
    mockGetAutomationsStats.mockResolvedValue(emptyStats);
    mockIsAdmin.mockReturnValue(false);

    await renderAutomations();

    const panel = container.querySelector('[aria-label="Weekly allowances"]');
    expect(panel).not.toBeNull();
    expect(panel?.textContent).toContain(
      'Off: no allowance is created or paid.',
    );
    expect(panel?.querySelector('input')).toBeNull();
    expect(panel?.textContent).not.toContain('Preview sync');
  });

  test('a rule with no saved amount says it pays nothing', async () => {
    mockGetAutomationsStats.mockResolvedValue(emptyStats);

    await renderAutomations();

    expect(container.textContent).toContain(
      'Not set: pays nothing unless a person has an override',
    );
    expect(container.textContent).toContain('Set amount');
  });

  test('saving one amount sends only that rule', async () => {
    mockGetAutomationsStats.mockResolvedValue(emptyStats);
    await renderAutomations();

    const setButton = Array.from(container.querySelectorAll('button')).find(
      button => button.textContent === 'Set amount',
    ) as HTMLButtonElement;
    await act(async () => {
      setButton.click();
    });
    const input = container.querySelector(
      'input[type="number"]',
    ) as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(input, '21');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const save = Array.from(container.querySelectorAll('button')).find(
      button => button.textContent === 'Save',
    ) as HTMLButtonElement;
    await act(async () => {
      save.click();
    });

    expect(mockUpdateRewardAmounts).toHaveBeenCalledWith('id-token', {
      githubPrMergedSats: 21,
    });
  });

  test('an amount above the per-reward cap is refused before it is sent', async () => {
    mockGetAutomationsStats.mockResolvedValue(emptyStats);
    await renderAutomations();

    const setButton = Array.from(container.querySelectorAll('button')).find(
      button => button.textContent === 'Set amount',
    ) as HTMLButtonElement;
    await act(async () => {
      setButton.click();
    });
    const input = container.querySelector(
      'input[type="number"]',
    ) as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(input, '10001');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const save = Array.from(container.querySelectorAll('button')).find(
      button => button.textContent === 'Save',
    ) as HTMLButtonElement;
    await act(async () => {
      save.click();
    });

    expect(mockUpdateRewardAmounts).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith(
      'Reward amount cannot exceed the per-reward cap of 10,000 sats.',
    );
  });

  test('renders the reward policy panel with the budget unset', async () => {
    mockGetAutomationsStats.mockResolvedValue(emptyStats);

    await renderAutomations();

    expect(container.textContent).toContain('Reward policy');
    expect(container.textContent).toContain(
      'Nothing pays until a budget is set.',
    );
  });

  test('a rule with no saved amount is listed as not set, so an admin can set it', async () => {
    // /api/reward-amounts returns only saved amounts (none here), never defaults.
    mockGetAutomationsStats.mockResolvedValue(emptyStats);

    await renderAutomations();

    expect(container.textContent).toContain(
      'Not set: pays nothing unless a person has an override',
    );
    expect(
      Array.from(container.querySelectorAll('button')).some(
        button => button.textContent === 'Set amount',
      ),
    ).toBe(true);
  });

  test('shows a stats-only error and keeps the other panels when stats rejects', async () => {
    mockGetAutomationsStats.mockRejectedValue(
      new Error('Automations stats response is malformed.'),
    );

    await renderAutomations();

    expect(container.textContent).toContain('App installed');
    expect(container.textContent).toContain(webhookKey.label);
    // Stats gets its own, non-blocking error state.
    expect(container.textContent).toContain(
      'Recipient activity is unavailable right now.',
    );
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    // No generic connection toast: the connection call succeeded.
    expect(mockToastError).not.toHaveBeenCalledWith(
      'Could not load connection status.',
    );
  });

  test('still renders API keys when the GitHub connection rejects', async () => {
    mockGetAutomationsStats.mockResolvedValue(emptyStats);
    mockGetGithubConnection.mockRejectedValue(new Error('502 from GitHub'));

    await renderAutomations();

    expect(container.textContent).toContain(webhookKey.label);
    expect(mockToastError).toHaveBeenCalledWith(
      'Could not load connection status.',
    );
    // The previous account's banner must not survive a failed reload.
    expect(container.textContent).toContain('Not connected yet');
  });

  test('drops the previous key labels when the key request rejects', async () => {
    mockGetAutomationsStats.mockResolvedValue(emptyStats);
    mockGetWebhookKeys.mockRejectedValue(new Error('403'));

    await renderAutomations();

    expect(container.textContent).not.toContain(webhookKey.label);
    expect(mockToastError).toHaveBeenCalledWith('Could not load the API keys.');
  });

  test('clears the previous account state when a reload for a new account fails', async () => {
    // Load one account successfully first, so the assertions below are about
    // state actually being cleared rather than never having been set.
    mockGetAutomationsStats.mockResolvedValue(emptyStats);
    await renderAutomations();
    expect(container.textContent).toContain('App installed');
    expect(container.textContent).toContain(webhookKey.label);

    // Switch account and fail every request for the new one.
    mockUseMsal.mockReturnValue({
      instance: {},
      accounts: [{ homeAccountId: 'account-2' }],
    });
    mockGetGithubConnection.mockRejectedValue(new Error('403'));
    mockGetAutomationsStats.mockRejectedValue(new Error('403'));
    mockGetWebhookKeys.mockRejectedValue(new Error('403'));

    await renderAutomations();

    expect(container.textContent).toContain('Not connected yet');
    expect(container.textContent).not.toContain(webhookKey.label);
    expect(container.textContent).toContain(
      'Recipient activity is unavailable right now.',
    );
  });

  test('acts as the active account, not the first cached one', async () => {
    const first = { homeAccountId: 'account-1' };
    const active = { homeAccountId: 'account-2' };
    mockUseMsal.mockReturnValue({
      instance: { getActiveAccount: () => active },
      accounts: [first, active],
    });
    mockGetAutomationsStats.mockResolvedValue(emptyStats);

    await renderAutomations();

    expect(mockAcquireIdToken).toHaveBeenCalled();
    for (const [account] of mockAcquireIdToken.mock.calls) {
      expect(account).toBe(active);
    }
  });

  test('drops the previous account state before the new loads settle', async () => {
    mockGetAutomationsStats.mockResolvedValue(emptyStats);
    await renderAutomations();
    expect(container.textContent).toContain('App installed');
    expect(container.textContent).toContain(webhookKey.label);

    // Switch account and let every request hang. Nothing settles, so this can
    // only pass if the state is reset on the account change itself.
    mockUseMsal.mockReturnValue({
      instance: {},
      accounts: [{ homeAccountId: 'account-2' }],
    });
    const pending = () => new Promise(() => undefined);
    mockGetGithubConnection.mockImplementation(pending as never);
    mockGetAutomationsStats.mockImplementation(pending as never);
    mockGetWebhookKeys.mockImplementation(pending as never);

    await renderAutomations();

    expect(container.textContent).toContain('Not connected yet');
    expect(container.textContent).not.toContain(webhookKey.label);
  });
});

// React tracks an input's value itself, so set it through the native setter
// and dispatch the event React listens for.
const typeInto = (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
};

const findButton = (label: string) =>
  Array.from(container.querySelectorAll('button')).find(
    button => button.textContent === label,
  );

describe('AutomationsComponent GitHub App setup', () => {
  beforeEach(() => {
    mockGetAutomationsStats.mockResolvedValue(emptyStats);
    mockStartGithubAppCreation.mockResolvedValue(undefined);
  });

  afterEach(() => {
    window.history.replaceState({}, '', '/');
  });

  test('an admin can create the app before it exists, and cannot connect repositories yet', async () => {
    mockGetGithubSetupStatus.mockResolvedValue({
      created: false,
      source: 'none',
      installationReady: false,
    });

    await renderAutomations();

    expect(container.textContent).toContain('GitHub App: not created');
    const connect = findButton('Connect repositories');
    expect(connect?.disabled).toBe(true);
    expect(container.textContent).toContain(
      'Create the Zaplie GitHub App first',
    );

    const create = findButton('Create the Zaplie GitHub App');
    expect(create).toBeDefined();
    await act(async () => {
      create?.click();
    });

    // Empty organisation: GitHub registers it under the admin's own account.
    expect(mockStartGithubAppCreation).toHaveBeenCalledWith(
      'id-token',
      undefined,
    );
    expect(findButton('Redirecting to GitHub...')?.disabled).toBe(true);
  });

  test('the organisation entered is passed on so the App can be installed there', async () => {
    mockGetGithubSetupStatus.mockResolvedValue({
      created: false,
      source: 'none',
      installationReady: false,
    });

    await renderAutomations();
    const input = container.querySelector<HTMLInputElement>(
      'input[placeholder="your-org"]',
    );
    expect(input).not.toBeNull();
    expect(container.textContent).toContain(
      'GitHub organisation that owns the repositories',
    );
    await act(async () => {
      typeInto(input as HTMLInputElement, '  knowall-ai ');
    });
    await act(async () => {
      findButton('Create the Zaplie GitHub App')?.click();
    });

    expect(mockStartGithubAppCreation).toHaveBeenCalledWith(
      'id-token',
      'knowall-ai',
    );
  });

  test('an organisation the server rejects gets a specific toast', async () => {
    mockGetGithubSetupStatus.mockResolvedValue({
      created: false,
      source: 'none',
      installationReady: false,
    });
    mockStartGithubAppCreation.mockRejectedValue(
      Object.assign(new Error('Request failed with status code 400'), {
        isAxiosError: true,
        response: { status: 400 },
      }),
    );

    await renderAutomations();
    await act(async () => {
      typeInto(
        container.querySelector<HTMLInputElement>(
          'input[placeholder="your-org"]',
        ) as HTMLInputElement,
        'not/an/org',
      );
    });
    await act(async () => {
      findButton('Create the Zaplie GitHub App')?.click();
    });

    expect(mockToastError).toHaveBeenCalledWith(
      'Enter the organisation as its GitHub login, like knowall-ai.',
    );
    expect(findButton('Create the Zaplie GitHub App')?.disabled).toBe(false);
  });

  test('a failed start re-enables the create button with a toast', async () => {
    mockGetGithubSetupStatus.mockResolvedValue({
      created: false,
      source: 'none',
      installationReady: false,
    });
    mockStartGithubAppCreation.mockRejectedValue(new Error('403'));

    await renderAutomations();
    await act(async () => {
      findButton('Create the Zaplie GitHub App')?.click();
    });

    expect(mockToastError).toHaveBeenCalledWith(
      'Could not start creating the GitHub App.',
    );
    expect(findButton('Create the Zaplie GitHub App')?.disabled).toBe(false);
  });

  test('an admin sees the created app linked to GitHub', async () => {
    await renderAutomations();

    const link = container.querySelector(
      'a[href="https://github.com/apps/zaplie-rewards-abcd"]',
    );
    expect(link?.textContent).toBe('zaplie-rewards-abcd');
    expect(findButton('Create the Zaplie GitHub App')).toBeUndefined();
    expect(findButton('Connect repositories')?.disabled).toBe(false);
  });

  test('an env-configured app needs no creation', async () => {
    mockGetGithubSetupStatus.mockResolvedValue({
      created: false,
      source: 'env',
      installationReady: true,
    });

    await renderAutomations();

    expect(container.textContent).toContain(
      'GitHub App: configured by environment',
    );
    expect(findButton('Create the Zaplie GitHub App')).toBeUndefined();
    expect(findButton('Connect repositories')?.disabled).toBe(false);
  });

  test('a partial env configuration keeps repositories blocked', async () => {
    // Say GITHUB_APP_SLUG alone: the server reports source env, but listing
    // the installation's repositories would need the App key.
    mockGetGithubSetupStatus.mockResolvedValue({
      created: false,
      source: 'env',
      installationReady: false,
    });

    await renderAutomations();

    expect(container.textContent).toContain(
      'GitHub App: environment configuration is incomplete',
    );
    expect(container.textContent).not.toContain('configured by environment');
    expect(findButton('Connect repositories')?.disabled).toBe(true);
    expect(findButton('Create the Zaplie GitHub App')).toBeDefined();
  });

  test('an unreadable env key file offers no creation, only the override', async () => {
    // Env wins over the store, so an App created now would not be used.
    mockGetGithubSetupStatus.mockResolvedValue({
      created: false,
      source: 'env',
      installationReady: false,
      envKeyUnreadable: true,
    });

    await renderAutomations();

    expect(container.textContent).toContain(
      'GITHUB_APP_PRIVATE_KEY_PATH cannot be read',
    );
    expect(container.textContent).not.toContain('configuration is incomplete');
    expect(findButton('Connect repositories')?.disabled).toBe(true);
    expect(findButton('Create the Zaplie GitHub App')).toBeUndefined();
  });

  test('a non-admin sees no setup block', async () => {
    mockIsAdmin.mockReturnValue(false);

    await renderAutomations();

    expect(mockGetGithubSetupStatus).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('App created');
    expect(container.textContent).not.toContain('GitHub App: not created');
    expect(findButton('Create the Zaplie GitHub App')).toBeUndefined();
  });

  test('?setup=github_created toasts once and is stripped from the URL', async () => {
    window.history.replaceState(
      {},
      '',
      '/automations?setup=github_created&tab=rules',
    );

    await renderAutomations();

    expect(mockToastSuccess).toHaveBeenCalledWith(
      'GitHub App created. You can connect repositories now.',
    );
    expect(window.location.search).toBe('?tab=rules');
  });

  test('?setup=github_error toasts an error and is stripped from the URL', async () => {
    window.history.replaceState({}, '', '/automations?setup=github_error');

    await renderAutomations();

    expect(mockToastError).toHaveBeenCalledWith(
      'Creating the GitHub App failed. Please try again.',
    );
    expect(window.location.search).toBe('');
  });
});

describe('API keys that were never shown', () => {
  const NOT_SHOWN = 'Not shown';

  beforeEach(() => {
    mockGetAutomationsStats.mockResolvedValue(emptyStats);
  });

  const showOtherPage = () => root.render(<p>Signed in as someone else</p>);

  const startCreating = async () => {
    const input = container.querySelector<HTMLInputElement>(
      'input[placeholder^="Key label"]',
    );
    if (!input) throw new Error('Expected the key label field');
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Smoke test');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const button = Array.from(container.querySelectorAll('button')).find(
      candidate => candidate.textContent === 'Create key',
    );
    if (!button) throw new Error('Expected the Create key button');
    await act(async () => {
      button.click();
    });
  };

  test('a key is confirmed once its plaintext is on screen, then the list reloads', async () => {
    await renderAutomations();
    let onScreen: boolean | undefined;
    mockConfirmWebhookKeyShown.mockImplementation(() => {
      onScreen = container.textContent?.includes('zpl_x');
      return Promise.resolve();
    });
    mockGetWebhookKeys.mockClear();

    await startCreating();

    expect(mockConfirmWebhookKeyShown.mock.calls).toEqual([['id-token', 'id']]);
    expect(onScreen).toBe(true);
    expect(mockGetWebhookKeys).toHaveBeenCalledTimes(1);
  });

  test('a failed confirmation keeps the plaintext and still reloads the list', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockConfirmWebhookKeyShown.mockRejectedValue(new Error('503'));
    await renderAutomations();
    mockGetWebhookKeys.mockClear();

    await startCreating();

    expect(container.textContent).toContain('zpl_x');
    expect(mockGetWebhookKeys).toHaveBeenCalledTimes(1);
    expect(mockToastError).not.toHaveBeenCalled();
  });

  test('a key created while the page unmounts is never confirmed as shown', async () => {
    let finishCreate: (created: { key: string; id: string }) => void = () =>
      undefined;
    mockCreateWebhookKey.mockReturnValue(
      new Promise(resolve => {
        finishCreate = resolve;
      }),
    );
    await renderAutomations();
    await startCreating();

    await act(async () => {
      showOtherPage();
    });
    await act(async () => {
      finishCreate({ key: 'zpl_x', id: 'id' });
    });

    expect(mockConfirmWebhookKeyShown).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('zpl_x');
  });

  test('an account switch right after the key appears leaves it unconfirmed', async () => {
    await renderAutomations();
    let finishToken: (token: string) => void = () => undefined;
    // The create call takes the first token; the confirmation waits for this one.
    mockAcquireIdToken.mockResolvedValueOnce('id-token').mockReturnValueOnce(
      new Promise(resolve => {
        finishToken = resolve;
      }),
    );
    await startCreating();
    expect(container.textContent).toContain('zpl_x');

    mockUseMsal.mockReturnValue({
      instance: {},
      accounts: [{ homeAccountId: 'account-2' }],
    });
    await renderAutomations();
    expect(container.textContent).not.toContain('zpl_x');
    await act(async () => {
      finishToken('id-token');
    });

    expect(mockConfirmWebhookKeyShown).not.toHaveBeenCalled();
  });

  test('Done does not stop the confirmation or the reload of the list', async () => {
    await renderAutomations();
    let finishToken: (token: string) => void = () => undefined;
    mockAcquireIdToken.mockResolvedValueOnce('id-token').mockReturnValueOnce(
      new Promise(resolve => {
        finishToken = resolve;
      }),
    );
    await startCreating();
    mockGetWebhookKeys.mockResolvedValue([
      webhookKey,
      {
        ...webhookKey,
        id: 'id',
        label: 'Brand new key',
        shownAt: '2026-08-01',
      },
    ]);
    const done = Array.from(container.querySelectorAll('button')).find(
      candidate => candidate.textContent === 'Done',
    );
    if (!done) throw new Error('Expected the Done button');
    await act(async () => {
      done.click();
    });
    await act(async () => {
      finishToken('id-token');
    });

    expect(mockConfirmWebhookKeyShown.mock.calls).toEqual([['id-token', 'id']]);
    expect(container.textContent).toContain('Brand new key');
  });

  test('a revoked key that was never shown leaves no hint', async () => {
    mockGetWebhookKeys.mockResolvedValue([
      webhookKey,
      { ...webhookKey, id: 'lost', shownAt: null, revokedAt: '2026-08-02' },
    ]);
    await renderAutomations();

    expect(container.textContent).toContain(webhookKey.label);
    expect(container.textContent).not.toContain(NOT_SHOWN);
  });

  test('the list marks a key that was never shown, next to its Revoke button', async () => {
    mockGetWebhookKeys.mockResolvedValue([
      { ...webhookKey, id: 'older', label: 'Older key' },
      { ...webhookKey, id: 'seen', label: 'Seen key', shownAt: '2026-08-01' },
      { ...webhookKey, id: 'lost', label: 'Lost key', shownAt: null },
    ]);
    await renderAutomations();

    const marked = Array.from(container.querySelectorAll('span')).filter(
      span => span.textContent === NOT_SHOWN,
    );
    expect(marked).toHaveLength(1);
    expect(marked[0].parentElement?.textContent).toContain('Lost key');
    expect(marked[0].parentElement?.querySelector('button')?.textContent).toBe(
      'Revoke',
    );
    expect(container.textContent).toContain('revoke it and create a new one');
  });

  test('no mark and no hint when every key was shown', async () => {
    await renderAutomations();

    expect(container.textContent).toContain(webhookKey.label);
    expect(container.textContent).not.toContain(NOT_SHOWN);
  });
});
