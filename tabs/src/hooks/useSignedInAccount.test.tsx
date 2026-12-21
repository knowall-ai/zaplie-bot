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

  test('refreshed role claims for the same account hand back the new account', async () => {
    let claims: { roles?: string[]; wids?: string[] } = {
      roles: ['Zaplie.User'],
      wids: ['w1'],
    };
    // MSAL builds a new object, with new claim arrays, on every read.
    mockUseMsal.mockReturnValue({
      instance: {
        getActiveAccount: () => ({
          homeAccountId: 'b.t2',
          tenantId: 't2',
          idTokenClaims: {
            roles: claims.roles && [...claims.roles],
            wids: claims.wids && [...claims.wids],
          },
        }),
      },
      accounts: [],
    });

    await render();
    // The same claims read again are the same account: no new object.
    claims = { roles: ['Zaplie.User'], wids: ['w1'] };
    await render();
    expect(seen).toHaveLength(1);

    // Zaplie.Admin granted: the token is refreshed for the same account.
    claims = { roles: ['Zaplie.User', 'Zaplie.Admin'], wids: ['w1'] };
    await render();
    expect(seen).toHaveLength(2);
    expect(
      (seen[1] as { idTokenClaims: { roles: string[] } }).idTokenClaims.roles,
    ).toContain('Zaplie.Admin');
    // The same roles in another order: still the same account.
    claims = { roles: ['Zaplie.Admin', 'Zaplie.User'], wids: ['w1'] };
    await render();
    expect(seen).toHaveLength(2);

    // A directory role revoked.
    claims = { roles: ['Zaplie.Admin', 'Zaplie.User'], wids: [] };
    await render();
    expect(seen).toHaveLength(3);
    expect(
      (seen[2] as { idTokenClaims: { wids: string[] } }).idTokenClaims.wids,
    ).toEqual([]);
  });
});
