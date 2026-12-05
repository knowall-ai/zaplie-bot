import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import TenantSetup from './TenantSetup';

const mockIsSetupAdmin = jest.fn();
const mockGetTenantMe = jest.fn();
const mockSave = jest.fn();
const mockOrgName = jest.fn();
const mockUseMsal = jest.fn();

jest.mock('@azure/msal-react', () => ({ useMsal: () => mockUseMsal() }));
jest.mock('./services/adminRole', () => ({
  // The real choice of account, so the test sees which one is checked.
  signedInAccount: jest.requireActual('./services/adminRole').signedInAccount,
  accountKey: jest.requireActual('./services/adminRole').accountKey,
  isSetupAdmin: (account: unknown) => mockIsSetupAdmin(account),
}));
jest.mock('./services/tenant', () => ({
  getTenantMe: () => mockGetTenantMe(),
  saveTenantSetup: (patch: unknown) => mockSave(patch),
  getOrganizationName: () => mockOrgName(),
  enterpriseAppUsersLink: (clientId: string) =>
    `https://entra.example/app/${clientId}`,
}));

const GROUP = 'abcdef01-2345-4678-9abc-def012345678';
let container: HTMLDivElement;
let root: Root;
const settle = async () => {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
};
const mount = () => {
  root.render(
    <MemoryRouter>
      <TenantSetup />
    </MemoryRouter>,
  );
};
const render = async () => {
  await act(async () => {
    mount();
  });
  await settle();
};
const type = async (
  element: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) => {
  const proto =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  jest.clearAllMocks();
  mockUseMsal.mockReturnValue({ accounts: [{}] });
  mockOrgName.mockResolvedValue(null);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('TenantSetup', () => {
  test('is refused to people who are not administrators', async () => {
    mockIsSetupAdmin.mockReturnValue(false);
    await render();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Admins only',
    );
    expect(mockGetTenantMe).not.toHaveBeenCalled();
  });

  test('saves the admins group, guests and provisioner defaults for the organisation', async () => {
    mockIsSetupAdmin.mockReturnValue(true);
    mockGetTenantMe.mockResolvedValue({
      tid: 'tenant-1',
      clientId: 'client-1',
      settings: {
        adminsGroupId: null,
        guestAllowlist: [],
        provisioner: { defaultBudgetSats: 25000, defaultPeriod: 'weekly' },
      },
    });
    mockSave.mockResolvedValue({ settings: {} });
    await render();

    expect(
      container.querySelector('a[href="https://entra.example/app/client-1"]'),
    ).not.toBe(null);
    await type(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Zaplie Admins group object id"]',
      )!,
      GROUP,
    );
    await type(
      container.querySelector<HTMLTextAreaElement>('#setup-guests')!,
      '@partner.example\nann@partner.example',
    );
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(button => button.textContent === 'Save')!
        .click();
    });
    await settle();

    expect(mockSave).toHaveBeenCalledWith({
      adminsGroupId: GROUP,
      guestAllowlist: ['@partner.example', 'ann@partner.example'],
      provisioner: { defaultBudgetSats: 25000, defaultPeriod: 'weekly' },
    });
    expect(container.textContent).toContain('Saved.');
  });

  const tenantMe = {
    tid: 'tenant-1',
    clientId: 'client-1',
    settings: {
      adminsGroupId: null,
      guestAllowlist: [],
      provisioner: { defaultBudgetSats: 25000, defaultPeriod: 'weekly' },
    },
  };

  test('shows the organisation name from Graph, with the tenant id', async () => {
    mockIsSetupAdmin.mockReturnValue(true);
    mockGetTenantMe.mockResolvedValue(tenantMe);
    mockOrgName.mockResolvedValue('KnowAll AI');
    await render();

    const heading = container.querySelector('[data-testid="setup-tenant"]');
    expect(heading?.textContent).toContain('KnowAll AI');
    expect(heading?.textContent).toContain('tenant-1');
  });

  test('the group id is a single-line field that refuses a non-GUID', async () => {
    mockIsSetupAdmin.mockReturnValue(true);
    mockGetTenantMe.mockResolvedValue(tenantMe);
    await render();

    const input = container.querySelector<HTMLInputElement>('#setup-group')!;
    expect(input.tagName).toBe('INPUT');
    await type(input, 'not-a-guid');

    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "That isn't an object id",
    );
    const save = Array.from(container.querySelectorAll('button')).find(
      button => button.textContent === 'Save',
    )!;
    expect(save.disabled).toBe(true);
  });

  test('the admin check reads the active account, not the first cached one', async () => {
    const member = { username: 'member@example.com' };
    const admin = { username: 'admin@example.com' };
    mockUseMsal.mockReturnValue({
      accounts: [member, admin],
      instance: { getActiveAccount: () => admin },
    });
    mockIsSetupAdmin.mockImplementation(account => account === admin);
    mockGetTenantMe.mockResolvedValue(tenantMe);
    await render();

    expect(container.querySelector('#setup-group')).not.toBe(null);
    expect(container.textContent).not.toContain('Admins only');
  });

  const button = (label: string) =>
    Array.from(container.querySelectorAll('button')).find(
      candidate => candidate.textContent === label,
    );

  test('Save stays disabled until the settings have loaded, and after a failed load', async () => {
    mockIsSetupAdmin.mockReturnValue(true);
    mockGetTenantMe.mockRejectedValueOnce(new Error('Service unavailable'));
    await render();

    expect(container.textContent).toContain('Service unavailable');
    expect(button('Save')!.disabled).toBe(true);
    await act(async () => {
      button('Save')!.click();
    });
    expect(mockSave).not.toHaveBeenCalled();

    mockGetTenantMe.mockResolvedValue(tenantMe);
    expect(button('Try again')).toBeDefined();
    await act(async () => {
      button('Try again')!.click();
    });
    await settle();
    expect(button('Save')!.disabled).toBe(false);
    expect(button('Try again')).toBeUndefined();
  });

  const accountA = { homeAccountId: 'a.t1', tenantId: 't1' };
  const accountB = { homeAccountId: 'b.t2', tenantId: 't2' };
  const tenantFor = (tid: string, guest: string) => ({
    ...tenantMe,
    tid,
    settings: { ...tenantMe.settings, guestAllowlist: [guest] },
  });
  const switchTo = async (account: object) => {
    mockUseMsal.mockReturnValue({ accounts: [account] });
    await act(async () => {
      mount();
    });
    await settle();
  };

  test('another account starts the form again with its own organisation', async () => {
    mockIsSetupAdmin.mockReturnValue(true);
    mockUseMsal.mockReturnValue({ accounts: [accountA] });
    mockGetTenantMe.mockResolvedValue(tenantFor('t1', '@a.example'));
    mockSave.mockResolvedValue({ settings: {} });
    await render();
    expect(
      container.querySelector<HTMLTextAreaElement>('#setup-guests')!.value,
    ).toBe('@a.example');

    mockGetTenantMe.mockResolvedValue(tenantFor('t2', '@b.example'));
    await switchTo(accountB);

    expect(
      container.querySelector<HTMLTextAreaElement>('#setup-guests')!.value,
    ).toBe('@b.example');
    expect(
      container.querySelector('[data-testid="setup-tenant"]')?.textContent,
    ).toContain('t2');
    await act(async () => {
      button('Save')!.click();
    });
    await settle();
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(mockSave).toHaveBeenCalledWith(
      expect.objectContaining({ guestAllowlist: ['@b.example'] }),
    );
  });

  test("an answer for the previous account does not land in the new account's form", async () => {
    mockIsSetupAdmin.mockReturnValue(true);
    mockUseMsal.mockReturnValue({ accounts: [accountA] });
    let answerA: (value: unknown) => void = () => undefined;
    mockGetTenantMe.mockReturnValueOnce(
      new Promise(resolve => {
        answerA = resolve;
      }),
    );
    await render();

    mockGetTenantMe.mockResolvedValue(tenantFor('t2', '@b.example'));
    await switchTo(accountB);
    expect(
      container.querySelector<HTMLTextAreaElement>('#setup-guests')!.value,
    ).toBe('@b.example');

    await act(async () => {
      answerA(tenantFor('t1', '@a.example'));
    });
    await settle();
    expect(
      container.querySelector<HTMLTextAreaElement>('#setup-guests')!.value,
    ).toBe('@b.example');
  });

  test('Save is refused when the active account changed without a render', async () => {
    mockIsSetupAdmin.mockReturnValue(true);
    let active: object = accountA;
    mockUseMsal.mockReturnValue({
      accounts: [accountA, accountB],
      instance: { getActiveAccount: () => active },
    });
    mockGetTenantMe.mockResolvedValue(tenantFor('t1', '@a.example'));
    mockSave.mockResolvedValue({ settings: {} });
    await render();

    // Another tab signs in as someone else: MSAL's cache changes, nothing
    // here renders.
    active = accountB;
    await act(async () => {
      button('Save')!.click();
    });
    await settle();
    expect(mockSave).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'account changed',
    );
  });

  test("Try again under another account does not let the first account save that account's settings", async () => {
    mockIsSetupAdmin.mockReturnValue(true);
    let active: object = accountA;
    mockUseMsal.mockReturnValue({
      accounts: [accountA, accountB],
      instance: { getActiveAccount: () => active },
    });
    mockGetTenantMe.mockRejectedValueOnce(new Error('Service unavailable'));
    mockSave.mockResolvedValue({ settings: {} });
    await render();
    expect(button('Try again')).toBeDefined();

    // Another tab makes B active, nothing here renders, and the retry goes
    // out with B's token.
    active = accountB;
    mockGetTenantMe.mockResolvedValue(tenantFor('t2', '@b.example'));
    await act(async () => {
      button('Try again')!.click();
    });
    await settle();
    expect(
      container.querySelector<HTMLTextAreaElement>('#setup-guests')!.value,
    ).toBe('@b.example');

    // Back to A: the form on screen is B's, so A must not save it.
    active = accountA;
    await act(async () => {
      button('Save')!.click();
    });
    await settle();
    expect(mockSave).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'account changed',
    );
  });

  test('a retry whose account changed while it was loading is discarded', async () => {
    mockIsSetupAdmin.mockReturnValue(true);
    let active: object = accountA;
    mockUseMsal.mockReturnValue({
      accounts: [accountA, accountB],
      instance: { getActiveAccount: () => active },
    });
    mockGetTenantMe.mockRejectedValueOnce(new Error('Service unavailable'));
    mockSave.mockResolvedValue({ settings: {} });
    await render();

    let answer: (value: unknown) => void = () => undefined;
    mockGetTenantMe.mockReturnValueOnce(
      new Promise(resolve => {
        answer = resolve;
      }),
    );
    await act(async () => {
      button('Try again')!.click();
    });
    // The account changes while the retry is loading.
    active = accountB;
    await act(async () => {
      answer(tenantFor('t2', '@b.example'));
    });
    await settle();

    expect(
      container.querySelector<HTMLTextAreaElement>('#setup-guests')!.value,
    ).toBe('');
    expect(container.querySelector('[data-testid="setup-tenant"]')).toBe(null);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'account changed',
    );
    active = accountA;
    await act(async () => {
      button('Save')!.click();
    });
    await settle();
    expect(mockSave).not.toHaveBeenCalled();
  });

  const setupFields = () =>
    ['#setup-group', '#setup-guests', '#setup-budget', '#setup-period'].map(
      selector =>
        container.querySelector<
          HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
        >(selector)!,
    );

  test('the setup fields wait for the settings to load', async () => {
    mockIsSetupAdmin.mockReturnValue(true);
    let answer: (value: unknown) => void = () => undefined;
    mockGetTenantMe.mockReturnValueOnce(
      new Promise(resolve => {
        answer = resolve;
      }),
    );
    await render();
    for (const field of setupFields()) expect(field.disabled).toBe(true);

    await act(async () => {
      answer(tenantMe);
    });
    await settle();
    for (const field of setupFields()) expect(field.disabled).toBe(false);
  });

  test('the setup fields stay disabled after a failed load', async () => {
    mockIsSetupAdmin.mockReturnValue(true);
    mockGetTenantMe.mockRejectedValueOnce(new Error('Service unavailable'));
    await render();

    expect(container.textContent).toContain('Service unavailable');
    for (const field of setupFields()) expect(field.disabled).toBe(true);
  });

  test('a budget that is not a whole number of sats is refused, not truncated', async () => {
    mockIsSetupAdmin.mockReturnValue(true);
    mockGetTenantMe.mockResolvedValue(tenantMe);
    await render();

    const budget = container.querySelector<HTMLInputElement>('#setup-budget')!;
    for (const value of ['1e3', '1.5']) {
      await type(budget, value);
      expect(budget.getAttribute('aria-invalid')).toBe('true');
      expect(button('Save')!.disabled).toBe(true);
    }
    await type(budget, '50000');
    expect(budget.getAttribute('aria-invalid')).toBe('false');
    expect(button('Save')!.disabled).toBe(false);
  });
  test('Saved. goes when a field is edited', async () => {
    mockIsSetupAdmin.mockReturnValue(true);
    mockGetTenantMe.mockResolvedValue(tenantMe);
    mockSave.mockResolvedValue({ settings: tenantMe.settings });
    await render();

    await act(async () => {
      button('Save')!.click();
    });
    await settle();
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Saved.',
    );

    await type(
      container.querySelector<HTMLInputElement>('#setup-budget')!,
      '30000',
    );
    expect(
      Array.from(container.querySelectorAll('[role="status"]')).some(
        status => status.textContent === 'Saved.',
      ),
    ).toBe(false);
  });

  test('the fields wait while a save is in flight', async () => {
    mockIsSetupAdmin.mockReturnValue(true);
    mockGetTenantMe.mockResolvedValue(tenantMe);
    let answer: (value: unknown) => void = () => undefined;
    mockSave.mockReturnValueOnce(
      new Promise(resolve => {
        answer = resolve;
      }),
    );
    await render();

    await act(async () => {
      button('Save')!.click();
    });
    for (const field of setupFields()) expect(field.disabled).toBe(true);

    await act(async () => {
      answer({ settings: tenantMe.settings });
    });
    await settle();
    for (const field of setupFields()) expect(field.disabled).toBe(false);
    expect(container.textContent).toContain('Saved.');
  });
  test("the guest help names the deployment's list only on the home organisation", async () => {
    mockIsSetupAdmin.mockReturnValue(true);
    mockGetTenantMe.mockResolvedValue({ ...tenantMe, isHomeTenant: true });
    await render();
    expect(
      container.querySelector('#setup-guests-help')?.textContent,
    ).toContain('ZAPLIE_GUEST_ALLOWLIST');

    act(() => root.unmount());
    root = createRoot(container);
    mockGetTenantMe.mockResolvedValue({ ...tenantMe, isHomeTenant: false });
    await render();
    expect(
      container.querySelector('#setup-guests-help')?.textContent,
    ).not.toContain('ZAPLIE_GUEST_ALLOWLIST');
  });
});
