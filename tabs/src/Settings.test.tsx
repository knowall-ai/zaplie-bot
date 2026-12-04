import React, { act, useEffect } from 'react';
import { createRoot, Root } from 'react-dom/client';
import Settings from './Settings';

const mockUseMsal = jest.fn();
const mockMounted = jest.fn();

jest.mock('@azure/msal-react', () => ({ useMsal: () => mockUseMsal() }));
jest.mock('react-router-dom', () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
    <a href={to}>{children}</a>
  ),
}));
jest.mock('./services/adminRole', () => ({
  ...jest.requireActual('./services/adminRole'),
  isSetupAdmin: () => false,
}));

// Each section stands in for one that loads its organisation's data on
// mount: a mount is a fresh load. A declaration, so the hoisted mocks below
// can call it.
function mockSection(name: string) {
  const Section = () => {
    useEffect(() => {
      mockMounted(name);
    }, []);
    return <div data-section={name} />;
  };
  return { __esModule: true, default: Section };
}
jest.mock('./components/RewardsNameSetting', () => mockSection('rewards'));
jest.mock('./components/BotPersonaSetting', () => mockSection('persona'));
jest.mock('./components/ConnectionsSetting', () => mockSection('connections'));
jest.mock('./components/DirectoryAdminSetting', () => mockSection('directory'));
jest.mock('./components/AdminsSetting', () => mockSection('admins'));

const accountA = { homeAccountId: 'a.home', tenantId: 'tenant-a' };
const accountB = { homeAccountId: 'b.home', tenantId: 'tenant-b' };

let container: HTMLDivElement;
let root: Root;

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  jest.clearAllMocks();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const mount = () => {
  root.render(<Settings />);
};

const renderAs = async (active: object) => {
  mockUseMsal.mockReturnValue({
    accounts: [accountA, accountB],
    instance: { getActiveAccount: () => active },
  });
  await act(async () => {
    mount();
  });
};

describe('Settings', () => {
  test('another active account starts every section again', async () => {
    await renderAs(accountA);
    expect(mockMounted).toHaveBeenCalledTimes(5);

    // The same account again: nothing starts over.
    await renderAs(accountA);
    expect(mockMounted).toHaveBeenCalledTimes(5);

    // Another account, while accounts[0] stays the same.
    await renderAs(accountB);
    expect(mockMounted).toHaveBeenCalledTimes(10);
    expect(mockMounted.mock.calls.slice(5).map(([name]) => name)).toEqual([
      'rewards',
      'persona',
      'connections',
      'directory',
      'admins',
    ]);
  });
});
