import React, { act, useEffect } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { useSignedInAccount } from './useSignedInAccount';

const mockUseMsal = jest.fn();
jest.mock('@azure/msal-react', () => ({ useMsal: () => mockUseMsal() }));

let container: HTMLDivElement;
let root: Root;
const seen: unknown[] = [];

const mount = () => {
  root.render(<Probe />);
};
const render = async () => {
  await act(async () => {
    mount();
  });
};

const Probe = () => {
  const { account } = useSignedInAccount();
  useEffect(() => {
    seen.push(account);
  }, [account]);
  return null;
};

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  seen.length = 0;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('useSignedInAccount', () => {
  test('the active account is used, and is the same object until it changes', async () => {
    let active = { homeAccountId: 'b.t2', tenantId: 't2' };
    // MSAL builds a new object on every getActiveAccount().
    mockUseMsal.mockReturnValue({
      instance: { getActiveAccount: () => ({ ...active }) },
      accounts: [{ homeAccountId: 'a.t1', tenantId: 't1' }],
    });

    await render();
    await render();
    await render();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual(active);

    active = { homeAccountId: 'c.t3', tenantId: 't3' };
    await render();
    expect(seen).toHaveLength(2);
    expect(seen[1]).toEqual(active);
  });
});
