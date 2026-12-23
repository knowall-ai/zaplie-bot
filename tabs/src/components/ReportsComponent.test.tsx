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
import ReportsComponent from './ReportsComponent';

const mockUseMsal = jest.fn<
  { instance: Record<string, unknown>; accounts: unknown[] },
  []
>();
const mockAcquireIdToken = jest.fn<Promise<string>, [unknown]>();
const mockGetReports = jest.fn<Promise<unknown>, [string]>();

jest.mock('@azure/msal-react', () => ({
  useMsal: () => mockUseMsal(),
}));

jest.mock('../services/adminRole', () => ({
  ...require('@jest/globals').jest.requireActual('../services/adminRole'),
  acquireIdToken: (_instance: unknown, account: unknown) =>
    mockAcquireIdToken(account),
}));

jest.mock('../services/reportsService', () => ({
  getReports: (idToken: string) => mockGetReports(idToken),
}));

describe('ReportsComponent', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    jest.clearAllMocks();
    mockAcquireIdToken.mockResolvedValue('id-token');
    // Never settles: only who asked matters here.
    mockGetReports.mockImplementation(() => new Promise(() => undefined));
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

  test('loads the reports as the active account, not the first cached one', async () => {
    const first = { homeAccountId: 'first' };
    const active = { homeAccountId: 'active' };
    mockUseMsal.mockReturnValue({
      instance: { getActiveAccount: () => active },
      accounts: [first, active],
    });

    // root.render is the react-dom client API, not a Testing Library util, so act is required here.
    // eslint-disable-next-line testing-library/no-unnecessary-act
    await act(async () => {
      root.render(<ReportsComponent />);
    });

    expect(mockAcquireIdToken).toHaveBeenCalledTimes(1);
    expect(mockAcquireIdToken.mock.calls[0][0]).toBe(active);
  });
});
