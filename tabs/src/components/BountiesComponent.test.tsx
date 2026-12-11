import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import BountiesComponent from './BountiesComponent';
import type { Bounty } from '../services/bounties';

const mockIsZaplieAdmin = jest.fn();
const mockListBounties = jest.fn();
const mockAwardBounty = jest.fn();
const mockCancelBounty = jest.fn();
const mockCreateBounty = jest.fn();
const mockListDirectoryPeople = jest.fn();

jest.mock('@azure/msal-react', () => ({
  useMsal: () => ({
    instance: { getActiveAccount: () => null },
    accounts: [{ localAccountId: 'aad-1' }],
  }),
}));

jest.mock('../services/adminRole', () => ({
  isZaplieAdmin: () => mockIsZaplieAdmin(),
  signedInAccount: () => ({ localAccountId: 'aad-1' }),
}));

jest.mock('../services/bounties', () => ({
  MAX_BOUNTY_TITLE_LENGTH: 120,
  MAX_BOUNTY_DESCRIPTION_LENGTH: 2000,
  listBounties: () => mockListBounties(),
  awardBounty: (id: string, oid: string) => mockAwardBounty(id, oid),
  cancelBounty: (id: string) => mockCancelBounty(id),
  createBounty: (input: unknown) => mockCreateBounty(input),
}));

jest.mock('../services/directory', () => ({
  listDirectoryPeople: () => mockListDirectoryPeople(),
}));

const POPPIE = '00000000-0000-4000-8000-000000000001';
const PENNIE = '00000000-0000-4000-8000-000000000003';

const openBounty: Bounty = {
  id: 'b1',
  title: 'Win the KnowAll quiz',
  description: 'Top score on Friday.',
  prizeSats: 2100,
  deadline: null,
  status: 'open',
  createdAt: '2026-12-11T12:00:00.000Z',
  cancelledAt: null,
  award: null,
  note: null,
};

const awardedBounty: Bounty = {
  ...openBounty,
  id: 'b2',
  title: 'Ship the bounty page',
  status: 'awarded',
  award: {
    winnerOid: POPPIE,
    winnerName: 'Poppie',
    awardedAt: '2026-12-10T09:00:00.000Z',
    amountSats: 5000,
  },
  prizeSats: 5000,
};

let container: HTMLDivElement;
let root: Root;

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

const button = (label: string) =>
  Array.from(container.querySelectorAll('button')).find(
    candidate => candidate.textContent?.trim() === label,
  );

const mountBounties = () => {
  root.render(<BountiesComponent />);
};

const renderBounties = async () => {
  await act(async () => {
    mountBounties();
  });
};

describe('BountiesComponent', () => {
  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    jest.clearAllMocks();
    mockIsZaplieAdmin.mockReturnValue(false);
    mockListBounties.mockResolvedValue({
      bounties: [openBounty, awardedBounty],
      maxPrizeSats: 10000,
    });
    mockListDirectoryPeople.mockResolvedValue({
      provisioners: [],
      people: [
        {
          oid: POPPIE,
          displayName: 'Poppie',
          email: '',
          allowanceWalletId: null,
          allowanceSource: null,
          allowanceLightningAddress: null,
          receive: { lightningAddress: 'poppie@wallet.example' },
        },
        {
          oid: PENNIE,
          displayName: 'Pennie',
          email: '',
          allowanceWalletId: null,
          allowanceSource: null,
          allowanceLightningAddress: null,
          receive: { lightningAddress: null },
        },
      ],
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

  test('shows open bounties and the awarded history to everyone, without admin controls', async () => {
    await renderBounties();
    await eventually(() => {
      expect(container.textContent).toContain('Win the KnowAll quiz');
    });
    expect(container.textContent).toContain('Top score on Friday.');
    expect(container.textContent).toContain('No time restriction');
    expect(container.textContent).toContain('2,100');
    // History: who won, when, how much.
    const row = Array.from(container.querySelectorAll('tbody tr')).find(tr =>
      tr.textContent?.includes('Ship the bounty page'),
    );
    expect(row?.textContent).toContain('Awarded');
    expect(row?.textContent).toContain('Poppie');
    expect(row?.textContent).toContain('5,000');
    expect(row?.textContent).toContain('2026');

    expect(button('New bounty')).toBeUndefined();
    expect(button('Award')).toBeUndefined();
    expect(button('Cancel bounty')).toBeUndefined();
    expect(mockListDirectoryPeople).not.toHaveBeenCalled();
  });

  test('an admin awards a bounty to a person who can receive', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
    mockAwardBounty.mockResolvedValue({
      bounty: {
        ...openBounty,
        status: 'awarded',
        award: {
          winnerOid: POPPIE,
          winnerName: 'Poppie',
          awardedAt: '2026-12-11T12:30:00.000Z',
          amountSats: 2100,
        },
      },
    });
    try {
      await renderBounties();
      await eventually(() => {
        expect(container.querySelector('select option[value]')).not.toBeNull();
        expect(
          container.querySelector(`option[value="${POPPIE}"]`),
        ).not.toBeNull();
      });
      // Someone with no receive address cannot be picked.
      expect(
        (
          container.querySelector(
            `option[value="${PENNIE}"]`,
          ) as HTMLOptionElement
        ).disabled,
      ).toBe(true);

      const select = container.querySelector('select') as HTMLSelectElement;
      await act(async () => {
        select.value = POPPIE;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await act(async () => {
        button('Award')?.click();
      });
      await eventually(() => {
        expect(mockAwardBounty).toHaveBeenCalledWith('b1', POPPIE);
      });
      expect(confirmSpy).toHaveBeenCalled();
      await eventually(() => {
        expect(container.textContent).toContain('No open bounties right now.');
      });
    } finally {
      confirmSpy.mockRestore();
    }
  });

  test('a failed award shows the error and keeps the bounty open', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
    mockAwardBounty.mockRejectedValue(
      new Error(
        'The prize was not paid: The wallet budget for this period is used up.. The bounty is still open.',
      ),
    );
    try {
      await renderBounties();
      await eventually(() => {
        expect(
          container.querySelector(`option[value="${POPPIE}"]`),
        ).not.toBeNull();
      });
      const select = container.querySelector('select') as HTMLSelectElement;
      await act(async () => {
        select.value = POPPIE;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await act(async () => {
        button('Award')?.click();
      });
      await eventually(() => {
        expect(
          container.querySelector('[role="alert"]')?.textContent,
        ).toContain('The prize was not paid');
      });
      expect(button('Award')).toBeDefined();
      expect(container.textContent).toContain('Win the KnowAll quiz');
    } finally {
      confirmSpy.mockRestore();
    }
  });

  test('a load failure says so and offers a retry', async () => {
    mockListBounties.mockRejectedValueOnce(
      new Error('bounties are unavailable'),
    );
    await renderBounties();
    await eventually(() => {
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        'bounties are unavailable',
      );
    });
    await act(async () => {
      button('Try again')?.click();
    });
    await eventually(() => {
      expect(container.textContent).toContain('Win the KnowAll quiz');
    });
  });
});
