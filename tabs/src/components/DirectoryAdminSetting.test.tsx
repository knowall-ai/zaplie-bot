import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import DirectoryAdminSetting from './DirectoryAdminSetting';

const mockIsZaplieAdmin = jest.fn();
const mockList = jest.fn();
const mockLink = jest.fn();
const mockProvision = jest.fn();
const mockRemove = jest.fn();
const mockMarkComplete = jest.fn();
const mockToastSuccess = jest.fn();
const mockGetTenantMe = jest.fn();
const mockMsal: {
  instance: { getActiveAccount: () => unknown };
  accounts: unknown[];
} = { instance: { getActiveAccount: () => null }, accounts: [{}] };

jest.mock('@azure/msal-react', () => ({
  useMsal: () => mockMsal,
}));

jest.mock('../services/adminRole', () => ({
  ...jest.requireActual('../services/adminRole'),
  isZaplieAdmin: (account: unknown) => mockIsZaplieAdmin(account),
}));

jest.mock('../services/directory', () => ({
  listDirectoryPeople: () => mockList(),
  linkAllowanceWallet: (oid: string, link: unknown) => mockLink(oid, link),
  provisionPeople: (request: unknown) => mockProvision(request),
  removePerson: (oid: string) => mockRemove(oid),
  markPeopleListComplete: () => mockMarkComplete(),
}));

// Add people reads the organisation's saved defaults.
jest.mock('../services/tenant', () => ({
  getTenantMe: () => mockGetTenantMe(),
}));

jest.mock('react-toastify', () => ({
  toast: { success: (...args: unknown[]) => mockToastSuccess(...args) },
}));

const OID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const person = {
  oid: OID,
  displayName: 'Ada',
  email: '',
  allowanceWalletId: null,
  allowanceSource: null,
  allowanceLightningAddress: null,
  receive: { lightningAddress: null },
};

let container: HTMLDivElement;
let root: Root;

const settle = async () => {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
};

const mount = () => {
  root.render(<DirectoryAdminSetting />);
};

const render = async () => {
  await act(async () => {
    mount();
  });
  await settle();
};

// The dialog renders in a portal on document.body, outside `container`.
const setInput = async (id: string, value: string) => {
  const input = document.querySelector<HTMLInputElement>(`#${id}`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

const setValue = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

const button = (label: string) =>
  Array.from(document.body.querySelectorAll('button')).find(
    candidate => candidate.textContent === label,
  )!;

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  jest.clearAllMocks();
  mockMsal.instance = { getActiveAccount: () => null };
  mockMsal.accounts = [{}];
  // No saved defaults unless a test says so: the dialog keeps its own.
  mockGetTenantMe.mockRejectedValue(new Error('not loaded'));
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const byLabel = (text: string) => {
  const label = Array.from(document.querySelectorAll('label')).find(
    candidate => candidate.textContent === text,
  )!;
  return document.getElementById(label.htmlFor) as HTMLInputElement;
};

const keyDown = async (key: string, init: KeyboardEventInit = {}) => {
  await act(async () => {
    document.activeElement!.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, ...init }),
    );
  });
};

const dialog = () => document.querySelector('[role="dialog"]');

const TOKEN = 'lnbits-acl-token-short-lived-0123456789';
const NWC = `nostr+walletconnect://${'b'.repeat(64)}?relay=wss%3A%2F%2Fbank.example&secret=${'c'.repeat(64)}`;

const openDialog = async () => {
  await act(async () => {
    button('Add people').click();
  });
};

describe('DirectoryAdminSetting', () => {
  test("Add people starts from the organisation's saved budget and period", async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    mockList.mockResolvedValue({ provisioners: ['lnbits'], people: [person] });
    mockGetTenantMe.mockResolvedValue({
      settings: {
        provisioner: { defaultBudgetSats: 50000, defaultPeriod: 'monthly' },
      },
    });
    mockProvision.mockResolvedValue({ results: [] });

    await render();
    await openDialog();
    await settle();

    expect(
      document.querySelector<HTMLInputElement>('#provision-budget')!.value,
    ).toBe('50000');
    expect(
      document.querySelector<HTMLSelectElement>('#provision-period')!.value,
    ).toBe('monthly');
    await setInput('provision-token', TOKEN);
    await act(async () => {
      button('Create wallets').click();
    });
    await settle();
    expect(mockProvision).toHaveBeenCalledWith(
      expect.objectContaining({ budgetSats: 50000, period: 'monthly' }),
    );
  });

  test('Add people keeps 25000 and weekly when the saved defaults cannot be read', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    mockList.mockResolvedValue({ provisioners: ['lnbits'], people: [person] });

    await render();
    await openDialog();
    await settle();

    expect(mockGetTenantMe).toHaveBeenCalled();
    expect(
      document.querySelector<HTMLInputElement>('#provision-budget')!.value,
    ).toBe('25000');
    expect(
      document.querySelector<HTMLSelectElement>('#provision-period')!.value,
    ).toBe('weekly');
    expect(document.querySelector('[role="alert"]')).toBe(null);
  });

  const pendingDefaults = () => {
    const answer: {
      resolve: (value: unknown) => void;
      reject: (reason: unknown) => void;
    } = { resolve: () => undefined, reject: () => undefined };
    mockGetTenantMe.mockReturnValue(
      new Promise((resolve, reject) => {
        answer.resolve = resolve;
        answer.reject = reject;
      }),
    );
    return answer;
  };

  test('Create wallets waits for the saved defaults before anything is sent', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    mockList.mockResolvedValue({ provisioners: ['lnbits'], people: [person] });
    mockProvision.mockResolvedValue({ results: [] });
    const defaults = pendingDefaults();

    await render();
    await openDialog();
    await setInput('provision-token', TOKEN);
    expect(button('Create wallets').disabled).toBe(true);
    await act(async () => {
      button('Create wallets').click();
    });
    expect(mockProvision).not.toHaveBeenCalled();

    await act(async () => {
      defaults.resolve({
        settings: {
          provisioner: { defaultBudgetSats: 50000, defaultPeriod: 'monthly' },
        },
      });
    });
    await settle();
    expect(button('Create wallets').disabled).toBe(false);
    await act(async () => {
      button('Create wallets').click();
    });
    await settle();
    expect(mockProvision).toHaveBeenCalledTimes(1);
    expect(mockProvision).toHaveBeenCalledWith(
      expect.objectContaining({ budgetSats: 50000, period: 'monthly' }),
    );
  });

  test('Create wallets opens with 25000 and weekly once the saved defaults fail to load', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    mockList.mockResolvedValue({ provisioners: ['lnbits'], people: [person] });
    mockProvision.mockResolvedValue({ results: [] });
    const defaults = pendingDefaults();

    await render();
    await openDialog();
    await setInput('provision-token', TOKEN);
    expect(button('Create wallets').disabled).toBe(true);

    await act(async () => {
      defaults.reject(new Error('not loaded'));
    });
    await settle();
    expect(button('Create wallets').disabled).toBe(false);
    await act(async () => {
      button('Create wallets').click();
    });
    await settle();
    expect(mockProvision).toHaveBeenCalledWith(
      expect.objectContaining({ budgetSats: 25000, period: 'weekly' }),
    );
  });

  test('renders nothing, and reads nothing, for a non-admin', async () => {
    mockIsZaplieAdmin.mockReturnValue(false);

    await render();

    expect(container.innerHTML).toBe('');
    expect(mockList).not.toHaveBeenCalled();
  });

  test('provisioner mode sends the pending people, budget and token once, then forgets the token', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    mockList.mockResolvedValue({ provisioners: ['lnbits'], people: [person] });
    mockProvision.mockResolvedValue({
      results: [
        {
          oid: OID,
          displayName: 'Ada',
          status: 'provisioned',
          lightningAddress: 'zaplie-0f8fad5bd9cb@bank.example',
        },
      ],
    });

    await render();
    await openDialog();
    expect(document.querySelector('[data-testid="provisioner-mode"]')).not.toBe(
      null,
    );
    await setInput('provision-token', TOKEN);
    await setInput('provision-budget', '30000');
    await act(async () => {
      button('Create wallets').click();
    });
    await settle();

    expect(mockProvision).toHaveBeenCalledWith({
      provisioner: 'lnbits',
      token: TOKEN,
      people: [{ oid: OID, displayName: 'Ada' }],
      budgetSats: 30000,
      period: 'weekly',
    });
    expect(
      document.querySelector<HTMLInputElement>('#provision-token')!.value,
    ).toBe('');
    expect(document.body.textContent).toContain(
      'zaplie-0f8fad5bd9cb@bank.example',
    );
    expect(document.body.textContent).not.toContain(TOKEN);
  });

  test('a failed person is reported with the backend message', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    mockList.mockResolvedValue({ provisioners: ['lnbits'], people: [person] });
    mockProvision.mockResolvedValue({
      results: [
        {
          oid: OID,
          displayName: 'Ada',
          status: 'failed',
          message:
            'Creating the wallet: LNbits refused the token (expired, or missing that permission)',
        },
      ],
    });

    await render();
    await openDialog();
    await setInput('provision-token', TOKEN);
    await act(async () => {
      button('Create wallets').click();
    });
    await settle();

    const row = document.querySelector('[data-status="failed"]');
    expect(row?.textContent).toContain('LNbits refused the token');
  });

  test('manual mode links each pasted NWC connection and clears it', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    mockList.mockResolvedValue({ provisioners: [], people: [person] });
    mockLink.mockResolvedValue({
      person: {
        ...person,
        allowanceLightningAddress: 'zaplie-ada@bank.example',
      },
      balanceSats: 0,
    });

    await render();
    await openDialog();
    // Without a provisioner only the manual mode is offered.
    expect(document.querySelector('[data-testid="manual-mode"]')).not.toBe(
      null,
    );
    const nwcInput = document.querySelector<HTMLInputElement>(
      'input[aria-label="NWC connection for Ada"]',
    )!;
    const addressInput = document.querySelector<HTMLInputElement>(
      'input[aria-label="Lightning address for Ada"]',
    )!;
    await setValue(nwcInput, NWC);
    await setValue(addressInput, 'zaplie-ada@bank.example');
    await act(async () => {
      button('Link wallets').click();
    });
    await settle();

    expect(mockLink).toHaveBeenCalledWith(OID, {
      nwcUrl: NWC,
      lightningAddress: 'zaplie-ada@bank.example',
      displayName: 'Ada',
    });
    expect(
      document.querySelector('[data-status="provisioned"]')?.textContent,
    ).toContain('zaplie-ada@bank.example');
    expect(document.body.textContent).not.toContain('c'.repeat(64));
    // The connection string is gone from the field itself, not just hidden.
    expect(
      document.querySelector<HTMLInputElement>(
        'input[aria-label="NWC connection for Ada"]',
      )!.value,
    ).toBe('');
  });

  test('someone who has not signed in yet can be added by Entra object id', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    mockList.mockResolvedValue({ provisioners: ['lnbits'], people: [] });
    mockProvision.mockResolvedValue({ results: [] });
    const NEW = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

    await render();
    await openDialog();
    await setValue(byLabel('Entra object id'), NEW);
    await setValue(byLabel('Display name'), 'Bea');
    await act(async () => {
      button('Add to list').click();
    });
    await setInput('provision-token', TOKEN);
    await act(async () => {
      button('Create wallets').click();
    });
    await settle();

    expect(mockProvision).toHaveBeenCalledWith(
      expect.objectContaining({ people: [{ oid: NEW, displayName: 'Bea' }] }),
    );
  });

  test('lists people in a spaced table with a "Not set up" pill', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    mockList.mockResolvedValue({ provisioners: ['lnbits'], people: [person] });

    await render();

    const row = container.querySelector(`[data-testid="person-row-${OID}"]`)!;
    const cell = (name: string) =>
      row.querySelector(`[data-testid="${name}"]`)?.textContent;
    expect(cell('person-name')).toBe('Ada');
    expect(cell('person-allowance')).toBe('Not set up');
    expect(cell('person-receive')).toBe('Not set up');
    expect(container.textContent).toContain(
      '1 waiting for an Allowance wallet',
    );
  });

  test('the dialog is a focus-trapped modal that Esc closes', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    mockList.mockResolvedValue({ provisioners: ['lnbits'], people: [person] });

    await render();
    const opener = button('Add people');
    await act(async () => {
      opener.focus();
      opener.click();
    });

    expect(dialog()?.getAttribute('aria-modal')).toBe('true');
    expect(dialog()?.contains(document.activeElement)).toBe(true);
    const focusables = Array.from(
      dialog()!.querySelectorAll<HTMLElement>('button:not([disabled])'),
    );
    await act(async () => {
      focusables[focusables.length - 1].focus();
    });
    await keyDown('Tab');
    expect(dialog()?.contains(document.activeElement)).toBe(true);

    await keyDown('Escape');
    await settle();
    expect(dialog()).toBe(null);
    expect(document.activeElement).toBe(opener);
  });

  test('the token field is hidden by default and can be shown', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    mockList.mockResolvedValue({ provisioners: ['lnbits'], people: [person] });

    await render();
    await openDialog();
    const token = document.querySelector<HTMLInputElement>('#provision-token')!;
    expect(token.type).toBe('password');
    await act(async () => {
      button('Show').click();
    });
    expect(token.type).toBe('text');
    // Plain words, no raw API paths; details live in the runbook.
    expect(dialog()?.textContent).not.toContain('/api/v1');
    expect(
      dialog()?.querySelector('a[href*="LNBITS_MIGRATION.adoc"]'),
    ).not.toBe(null);
  });

  test('search narrows the people list by name', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    mockList.mockResolvedValue({
      provisioners: ['lnbits'],
      people: [
        person,
        {
          ...person,
          oid: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
          displayName: 'Bea',
        },
      ],
    });

    await render();
    await openDialog();
    await setValue(
      document.querySelector<HTMLInputElement>(
        'input[aria-label="Search people"]',
      )!,
      'bea',
    );

    const names = Array.from(
      dialog()!.querySelectorAll('ul[aria-label="People to add"] label'),
    ).map(label => label.textContent);
    expect(names).toEqual(['Bea']);
  });
});

describe('DirectoryAdminSetting wave 1', () => {
  const BEA = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
  const linked = {
    ...person,
    allowanceWalletId: 'nwc_ada',
    allowanceSource: 'operator',
    allowanceLightningAddress: 'zaplie-ada@bank.example',
  };
  const bea = { ...person, oid: BEA, displayName: 'Bea' };

  const rowOf = (oid: string) =>
    container.querySelector(`[data-testid="person-row-${oid}"]`);
  const confirmButton = (label: string) =>
    Array.from(dialog()?.querySelectorAll('button') || []).find(
      candidate => candidate.textContent === label,
    )!;

  test('the budget is whole digits within the cap before anything is sent', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    mockList.mockResolvedValue({ provisioners: ['lnbits'], people: [person] });
    mockProvision.mockResolvedValue({ results: [] });

    await render();
    await openDialog();
    await setInput('provision-token', TOKEN);
    for (const bad of ['1e5', '1.5', '0', '10000001', '25 000', '-5', '']) {
      await setInput('provision-budget', bad);
      expect(button('Create wallets').disabled).toBe(true);
      await act(async () => {
        button('Create wallets').click();
      });
    }
    expect(mockProvision).not.toHaveBeenCalled();

    await setInput('provision-budget', '25000');
    expect(button('Create wallets').disabled).toBe(false);
    await act(async () => {
      button('Create wallets').click();
    });
    await settle();
    expect(mockProvision).toHaveBeenCalledWith(
      expect.objectContaining({ budgetSats: 25000 }),
    );
  });

  test('a provisioning request that times out clears the token and the busy state', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    mockList.mockResolvedValue({ provisioners: ['lnbits'], people: [person] });
    mockProvision.mockRejectedValue(
      new Error('Request timed out after 300000ms'),
    );

    await render();
    await openDialog();
    await setInput('provision-token', TOKEN);
    await act(async () => {
      button('Create wallets').click();
    });
    await settle();

    expect(dialog()?.textContent).toContain('Request timed out after 300000ms');
    expect(
      document.querySelector<HTMLInputElement>('#provision-token')!.value,
    ).toBe('');
    expect(
      document
        .querySelector<HTMLInputElement>('#provision-budget')!
        .closest('fieldset')!.disabled,
    ).toBe(false);
  });

  test('Remove asks first; Cancel sends nothing', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    mockList.mockResolvedValue({ provisioners: [], people: [linked, bea] });

    await render();
    await act(async () => {
      rowOf(OID)!
        .querySelector<HTMLButtonElement>('[data-testid="remove-person"]')!
        .click();
    });

    const text = dialog()?.textContent || '';
    expect(text).toContain('Remove Ada from Zaplie?');
    expect(text).toContain('Their allowance stops');
    expect(text).toContain('forgets their wallet connection');
    expect(text).toContain('balance stays in LNbits');
    expect(text).toContain('Nobody else is affected');
    await act(async () => {
      confirmButton('Cancel').click();
    });
    await settle();
    expect(dialog()).toBe(null);
    expect(mockRemove).not.toHaveBeenCalled();
    expect(rowOf(OID)).not.toBe(null);
  });

  test('confirming sends one DELETE and the row goes', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    mockList
      .mockResolvedValueOnce({ provisioners: [], people: [linked, bea] })
      .mockResolvedValueOnce({ provisioners: [], people: [bea] });
    mockRemove.mockResolvedValue({ removed: true });

    await render();
    await act(async () => {
      rowOf(OID)!
        .querySelector<HTMLButtonElement>('[data-testid="remove-person"]')!
        .click();
    });
    await act(async () => {
      confirmButton('Remove from Zaplie').click();
    });
    await settle();

    expect(mockRemove).toHaveBeenCalledTimes(1);
    expect(mockRemove).toHaveBeenCalledWith(OID);
    expect(dialog()).toBe(null);
    expect(rowOf(OID)).toBe(null);
    expect(rowOf(BEA)).not.toBe(null);
  });

  test('a failed DELETE shows the error and keeps the row', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    mockList.mockResolvedValue({ provisioners: [], people: [linked, bea] });
    mockRemove.mockRejectedValue(new Error('not in the directory'));

    await render();
    await act(async () => {
      rowOf(OID)!
        .querySelector<HTMLButtonElement>('[data-testid="remove-person"]')!
        .click();
    });
    await act(async () => {
      confirmButton('Remove from Zaplie').click();
    });
    await settle();

    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe(
      'not in the directory',
    );
    expect(rowOf(OID)).not.toBe(null);
    expect(mockList).toHaveBeenCalledTimes(1);
  });

  test('only the latest directory refresh is shown', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    let answerStale: (view: unknown) => void = () => undefined;
    mockList
      .mockResolvedValueOnce({ provisioners: [], people: [linked, bea] })
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            answerStale = resolve;
          }),
      )
      .mockResolvedValueOnce({ provisioners: [], people: [bea] });
    mockRemove.mockResolvedValue({ removed: true });

    await render();
    // Closing Add people starts a refresh that answers late, with Ada in it.
    await act(async () => {
      button('Add people').click();
    });
    await keyDown('Escape');
    await settle();
    // Removing Ada starts a newer refresh, which answers first.
    await act(async () => {
      rowOf(OID)!
        .querySelector<HTMLButtonElement>('[data-testid="remove-person"]')!
        .click();
    });
    await act(async () => {
      confirmButton('Remove from Zaplie').click();
    });
    await settle();
    expect(rowOf(OID)).toBe(null);

    await act(async () => {
      answerStale({ provisioners: [], people: [linked, bea] });
    });
    await settle();
    expect(mockList).toHaveBeenCalledTimes(3);
    expect(rowOf(OID)).toBe(null);
    expect(rowOf(BEA)).not.toBe(null);
  });

  test('marking the list complete is its own action, explained before it is sent', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    mockList
      .mockResolvedValueOnce({
        provisioners: [],
        people: [linked],
        complete: false,
      })
      .mockResolvedValueOnce({
        provisioners: [],
        people: [linked],
        complete: true,
      });
    mockMarkComplete.mockResolvedValue({ complete: true });

    await render();
    await act(async () => {
      button('Mark the people list complete').click();
    });
    const text = dialog()?.textContent || '';
    expect(text).toContain(
      'every allowance schedule for someone who is not in this list is treated as a leaver',
    );
    expect(text).toContain('deleted at the next allowance sync');
    await act(async () => {
      confirmButton('Cancel').click();
    });
    expect(mockMarkComplete).not.toHaveBeenCalled();

    await act(async () => {
      button('Mark the people list complete').click();
    });
    await act(async () => {
      confirmButton('Mark complete').click();
    });
    await settle();
    expect(mockMarkComplete).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('The people list is complete');
    expect(
      Array.from(container.querySelectorAll('button')).some(
        candidate => candidate.textContent === 'Mark the people list complete',
      ),
    ).toBe(false);
  });

  test('the admin gate reads the active account, as the API gateway does', async () => {
    const admin = { name: 'admin' };
    const other = { name: 'other' };
    mockMsal.instance = { getActiveAccount: () => admin };
    mockMsal.accounts = [other, admin];
    mockIsZaplieAdmin.mockImplementation(account => account === admin);
    mockList.mockResolvedValue({ provisioners: [], people: [person] });

    await render();

    expect(mockIsZaplieAdmin).toHaveBeenCalledWith(admin);
    expect(button('Add people')).toBeTruthy();
  });
});

describe('DirectoryAdminSetting and a change of account', () => {
  const accountA = { homeAccountId: 'a.home', tenantId: 'tenant-a' };
  const accountB = { homeAccountId: 'b.home', tenantId: 'tenant-b' };
  const BEA = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
  const bea = { ...person, oid: BEA, displayName: 'Bea' };
  const linked = {
    ...person,
    allowanceWalletId: 'nwc_ada',
    allowanceSource: 'operator',
    allowanceLightningAddress: 'zaplie-ada@bank.example',
  };

  const rowOf = (oid: string) =>
    container.querySelector(`[data-testid="person-row-${oid}"]`);
  const confirmButton = (label: string) =>
    Array.from(dialog()?.querySelectorAll('button') || []).find(
      candidate => candidate.textContent === label,
    )!;
  const alertText = () =>
    dialog()?.querySelector('[role="alert"]')?.textContent || '';

  // Two cached admin accounts; `switchTo` changes the active one the way
  // another tab does: MSAL's cache changes, nothing here renders.
  let active: object;
  const twoAccounts = () => {
    active = accountA;
    mockMsal.instance = { getActiveAccount: () => active };
    mockMsal.accounts = [accountA, accountB];
  };
  const switchTo = (account: object) => {
    active = account;
  };

  test("another account sees its own organisation's directory", async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    twoAccounts();
    mockList.mockResolvedValue({ provisioners: [], people: [person] });
    await render();
    expect(rowOf(OID)).not.toBe(null);

    switchTo(accountB);
    mockList.mockResolvedValue({ provisioners: [], people: [bea] });
    await act(async () => {
      mount();
    });
    await settle();

    expect(rowOf(OID)).toBe(null);
    expect(rowOf(BEA)).not.toBe(null);
  });

  test('Mark complete is refused when the active account changed', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    twoAccounts();
    mockList.mockResolvedValue({
      provisioners: [],
      people: [linked],
      complete: false,
    });
    mockMarkComplete.mockResolvedValue({ complete: true });
    await render();
    await act(async () => {
      button('Mark the people list complete').click();
    });

    switchTo(accountB);
    await act(async () => {
      confirmButton('Mark complete').click();
    });
    await settle();
    expect(mockMarkComplete).not.toHaveBeenCalled();
    expect(alertText()).toContain('account changed');
  });

  test('Remove is refused when the active account changed', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    twoAccounts();
    mockList.mockResolvedValue({ provisioners: [], people: [linked, bea] });
    mockRemove.mockResolvedValue({ removed: true });
    await render();
    await act(async () => {
      rowOf(OID)!
        .querySelector<HTMLButtonElement>('[data-testid="remove-person"]')!
        .click();
    });

    switchTo(accountB);
    await act(async () => {
      confirmButton('Remove from Zaplie').click();
    });
    await settle();
    expect(mockRemove).not.toHaveBeenCalled();
    expect(alertText()).toContain('account changed');
  });

  test('Create wallets is refused when the active account changed', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    twoAccounts();
    mockList.mockResolvedValue({ provisioners: ['lnbits'], people: [person] });
    mockProvision.mockResolvedValue({ results: [] });
    await render();
    await openDialog();
    await setInput('provision-token', TOKEN);

    switchTo(accountB);
    await act(async () => {
      button('Create wallets').click();
    });
    await settle();
    expect(mockProvision).not.toHaveBeenCalled();
    expect(alertText()).toContain('account changed');
  });

  test('Link wallets is refused when the active account changed', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    twoAccounts();
    mockList.mockResolvedValue({ provisioners: [], people: [person] });
    mockLink.mockResolvedValue({ person, balanceSats: 0 });
    await render();
    await openDialog();
    await setValue(
      document.querySelector<HTMLInputElement>(
        'input[aria-label="NWC connection for Ada"]',
      )!,
      NWC,
    );

    switchTo(accountB);
    await act(async () => {
      button('Link wallets').click();
    });
    await settle();
    expect(mockLink).not.toHaveBeenCalled();
    expect(alertText()).toContain('account changed');
  });
  test('Link wallets stops before the next person once the active account changed', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    twoAccounts();
    mockList.mockResolvedValue({ provisioners: [], people: [person, bea] });
    let answerFirst: (value: unknown) => void = () => undefined;
    mockLink
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            answerFirst = resolve;
          }),
      )
      .mockResolvedValue({ person: bea, balanceSats: 0 });
    await render();
    await openDialog();
    for (const name of ['Ada', 'Bea']) {
      await setValue(
        document.querySelector<HTMLInputElement>(
          `input[aria-label="NWC connection for ${name}"]`,
        )!,
        NWC,
      );
    }

    await act(async () => {
      button('Link wallets').click();
    });
    expect(mockLink).toHaveBeenCalledTimes(1);
    // Another tab signs in as someone else while Ada's link is pending.
    switchTo(accountB);
    await act(async () => {
      answerFirst({ person, balanceSats: 0 });
    });
    await settle();

    expect(mockLink).toHaveBeenCalledTimes(1);
    expect(alertText()).toContain('account changed');
    expect(
      document.querySelector('[data-status="failed"]')?.textContent,
    ).toContain('Bea');
  });
  test('a refresh made under another account is refused writes once the first account is back', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    twoAccounts();
    mockList.mockResolvedValue({ provisioners: [], people: [linked] });
    mockRemove.mockResolvedValue({ removed: true });
    await render();
    await openDialog();

    // Another tab makes B active; closing Add people refreshes the list,
    // which goes out with B's token and shows B's directory.
    switchTo(accountB);
    mockList.mockResolvedValue({ provisioners: [], people: [bea] });
    await act(async () => {
      button('Cancel').click();
    });
    await settle();
    expect(rowOf(BEA)).not.toBe(null);

    // A is active again: the list on screen is still B's.
    switchTo(accountA);
    await act(async () => {
      rowOf(BEA)!
        .querySelector<HTMLButtonElement>('[data-testid="remove-person"]')!
        .click();
    });
    await act(async () => {
      confirmButton('Remove from Zaplie').click();
    });
    await settle();
    expect(mockRemove).not.toHaveBeenCalled();
    expect(alertText()).toContain('account changed');
  });
  test('Add people ignores saved defaults that answer under another account', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    twoAccounts();
    mockList.mockResolvedValue({ provisioners: ['lnbits'], people: [person] });
    let answer: (value: unknown) => void = () => undefined;
    mockGetTenantMe.mockReturnValue(
      new Promise(resolve => {
        answer = resolve;
      }),
    );
    mockProvision.mockResolvedValue({ results: [] });
    await render();
    await openDialog();

    // B becomes active before the defaults answer, with B's defaults.
    switchTo(accountB);
    await act(async () => {
      answer({
        settings: {
          provisioner: { defaultBudgetSats: 99999, defaultPeriod: 'monthly' },
        },
      });
    });
    await settle();
    // A is active again: the dialog must not carry B's defaults.
    switchTo(accountA);

    expect(
      document.querySelector<HTMLInputElement>('#provision-budget')!.value,
    ).toBe('25000');
    expect(
      document.querySelector<HTMLSelectElement>('#provision-period')!.value,
    ).toBe('weekly');
    await setInput('provision-token', TOKEN);
    await act(async () => {
      button('Create wallets').click();
    });
    await settle();
    expect(mockProvision).toHaveBeenCalledWith(
      expect.objectContaining({ budgetSats: 25000, period: 'weekly' }),
    );
  });
});
