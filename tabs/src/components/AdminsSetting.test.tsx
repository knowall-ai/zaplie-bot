import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import AdminsSetting from './AdminsSetting';

const mockIsZaplieAdmin = jest.fn();
const mockGetTenantMe = jest.fn();
const mockList = jest.fn();
const mockCanManage = jest.fn();
const mockAdd = jest.fn();
const mockRemove = jest.fn();
const mockUseMsal = jest.fn();

jest.mock('@azure/msal-react', () => ({ useMsal: () => mockUseMsal() }));
jest.mock('../services/adminRole', () => ({
  // The real choice of account, so the test sees which one is checked.
  signedInAccount: jest.requireActual('../services/adminRole').signedInAccount,
  accountKey: jest.requireActual('../services/adminRole').accountKey,
  isZaplieAdmin: (account: unknown) => mockIsZaplieAdmin(account),
}));
// The router's Link, as a plain element that says where it points: the
// link must keep the portal's base path, which only the router adds.
jest.mock('react-router-dom', () => ({
  Link: ({
    to,
    children,
    ...rest
  }: {
    to: string;
    children: React.ReactNode;
  }) => (
    <a data-router-link={to} {...rest}>
      {children}
    </a>
  ),
}));
jest.mock('../services/tenant', () => ({
  getTenantMe: () => mockGetTenantMe(),
  groupMembersLink: (id: string) => `https://entra.example/groups/${id}`,
  enterpriseAppUsersLink: () => 'https://entra.example/app',
}));
jest.mock('../services/graphAdmins', () => {
  class GraphPermissionMissingError extends Error {}
  class GraphRefusedError extends Error {}
  return {
    GraphPermissionMissingError,
    GraphRefusedError,
    listGroupMembers: (id: string) => mockList(id),
    canManageMembers: () => mockCanManage(),
    addGroupMember: (id: string, upn: string) => mockAdd(id, upn),
    removeGroupMember: (id: string, member: string) => mockRemove(id, member),
  };
});

const GROUP = 'abcdef01-2345-4678-9abc-def012345678';
const tenant = (adminsGroupId: string | null) => ({
  tid: 't',
  isHomeTenant: true,
  actingAsPlatform: false,
  roles: { zaplieAdmin: true, setupAdmin: true, platformOperator: false },
  clientId: 'c',
  settings: {
    adminsGroupId,
    guestAllowlist: [],
    provisioner: { defaultBudgetSats: 25000, defaultPeriod: 'weekly' },
  },
});

let container: HTMLDivElement;
let root: Root;
const settle = async () => {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
};
const mount = () => {
  root.render(<AdminsSetting />);
};
const render = async () => {
  await act(async () => {
    mount();
  });
  await settle();
};

beforeEach(() => {
  jest.clearAllMocks();
  mockUseMsal.mockReturnValue({ accounts: [{}] });
  mockIsZaplieAdmin.mockReturnValue(true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('AdminsSetting', () => {
  test('the admin check reads the active account, not the first cached one', async () => {
    const member = { username: 'member@example.com' };
    const admin = { username: 'admin@example.com' };
    mockUseMsal.mockReturnValue({
      accounts: [member, admin],
      instance: { getActiveAccount: () => admin },
    });
    mockIsZaplieAdmin.mockImplementation(account => account === admin);
    mockGetTenantMe.mockResolvedValue(tenant(null));
    await render();

    expect(container.querySelector('#admins-heading')?.textContent).toBe(
      'Admins',
    );
  });

  test('without a group it points to the setup page', async () => {
    mockGetTenantMe.mockResolvedValue(tenant(null));
    await render();
    const note = container.querySelector('[data-testid="admins-no-group"]');
    expect(note).not.toBe(null);
    expect(note?.querySelector('[data-router-link="/setup"]')).not.toBe(null);
    expect(mockList).not.toHaveBeenCalled();
  });

  test('without GroupMember.Read.All it explains and links to Entra', async () => {
    const { GraphPermissionMissingError } = jest.requireMock(
      '../services/graphAdmins',
    ) as {
      GraphPermissionMissingError: new () => Error;
    };
    mockGetTenantMe.mockResolvedValue(tenant(GROUP));
    mockList.mockRejectedValue(new GraphPermissionMissingError());
    mockCanManage.mockResolvedValue(false);
    await render();
    const note = container.querySelector(
      '[data-testid="admins-no-permission"]',
    );
    expect(note?.textContent).toContain('GroupMember.Read.All');
    expect(note?.querySelector('a')?.getAttribute('href')).toContain(GROUP);
  });

  test('when Graph refuses the read it says so, not that the permission is missing', async () => {
    const { GraphRefusedError } = jest.requireMock(
      '../services/graphAdmins',
    ) as {
      GraphRefusedError: new () => Error;
    };
    mockGetTenantMe.mockResolvedValue(tenant(GROUP));
    mockList.mockRejectedValue(new GraphRefusedError());
    mockCanManage.mockResolvedValue(true);
    await render();
    const note = container.querySelector('[data-testid="admins-refused"]');
    expect(note).not.toBe(null);
    expect(note?.textContent).not.toContain('GroupMember.Read.All');
    expect(note?.querySelector('a')?.getAttribute('href')).toContain(GROUP);
    expect(
      container.querySelector('[data-testid="admins-no-permission"]'),
    ).toBe(null);
  });

  test('read-only when the write permission is missing', async () => {
    mockGetTenantMe.mockResolvedValue(tenant(GROUP));
    mockList.mockResolvedValue([
      { id: 'u1', displayName: 'Ada', userPrincipalName: 'ada@example.test' },
    ]);
    mockCanManage.mockResolvedValue(false);
    await render();
    const row = container.querySelector(
      'table[aria-label="Zaplie admins"] tbody tr',
    );
    expect(row?.textContent).toBe('Adaada@example.test');
    expect(row?.querySelector('button')).toBe(null);
    expect(
      container.querySelector('[data-testid="admins-read-only"]'),
    ).not.toBe(null);
    expect(container.querySelector('button[aria-label="Remove Ada"]')).toBe(
      null,
    );
  });

  test('adds and removes members when Graph allows it', async () => {
    mockGetTenantMe.mockResolvedValue(tenant(GROUP));
    mockList.mockResolvedValue([
      { id: 'u1', displayName: 'Ada', userPrincipalName: 'ada@example.test' },
    ]);
    mockCanManage.mockResolvedValue(true);
    mockAdd.mockResolvedValue(undefined);
    mockRemove.mockResolvedValue(undefined);
    await render();

    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="New admin\'s sign-in name"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'bea@example.test');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(button => button.textContent === 'Add admin')!
        .click();
    });
    await settle();
    expect(mockAdd).toHaveBeenCalledWith(GROUP, 'bea@example.test');

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Remove Ada"]')!
        .click();
    });
    await settle();
    expect(mockRemove).toHaveBeenCalledWith(GROUP, 'u1');
  });

  const accountA = { homeAccountId: 'a.t1', tenantId: 't1' };
  const accountB = { homeAccountId: 'b.t2', tenantId: 't2' };
  const GROUP_B = '12345678-9abc-4def-8123-456789abcdef';
  const ada = { id: 'u1', displayName: 'Ada', userPrincipalName: 'ada@a.test' };
  const bea = { id: 'u2', displayName: 'Bea', userPrincipalName: 'bea@b.test' };

  test("another account sees its own organisation's admins", async () => {
    mockUseMsal.mockReturnValue({ accounts: [accountA] });
    mockGetTenantMe.mockResolvedValue(tenant(GROUP));
    mockList.mockResolvedValue([ada]);
    mockCanManage.mockResolvedValue(true);
    mockRemove.mockResolvedValue(undefined);
    await render();
    expect(container.textContent).toContain('Ada');

    mockUseMsal.mockReturnValue({ accounts: [accountB] });
    mockGetTenantMe.mockResolvedValue(tenant(GROUP_B));
    mockList.mockResolvedValue([bea]);
    await act(async () => {
      mount();
    });
    await settle();

    expect(container.textContent).not.toContain('Ada');
    expect(container.textContent).toContain('Bea');
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Remove Bea"]')!
        .click();
    });
    await settle();
    expect(mockRemove).toHaveBeenCalledWith(GROUP_B, 'u2');
  });

  test('add and remove are refused when the active account changed without a render', async () => {
    let active: object = accountA;
    mockUseMsal.mockReturnValue({
      accounts: [accountA, accountB],
      instance: { getActiveAccount: () => active },
    });
    mockGetTenantMe.mockResolvedValue(tenant(GROUP));
    mockList.mockResolvedValue([ada]);
    mockCanManage.mockResolvedValue(true);
    mockRemove.mockResolvedValue(undefined);
    await render();

    // Another tab signs in as someone else: MSAL's cache changes, nothing
    // here renders.
    active = accountB;
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Remove Ada"]')!
        .click();
    });
    await settle();
    expect(mockRemove).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'account changed',
    );
  });

  test('renders nothing for a non-admin', async () => {
    mockIsZaplieAdmin.mockReturnValue(false);
    await render();
    expect(container.innerHTML).toBe('');
    expect(mockGetTenantMe).not.toHaveBeenCalled();
  });
});
