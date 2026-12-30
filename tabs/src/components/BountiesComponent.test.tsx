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
  ...jest.requireActual('../services/bounties'),
  listBounties: () => mockListBounties(),
  awardBounty: (...args: unknown[]) => mockAwardBounty(...args),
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

const button = (label: string, scope: ParentNode = container) =>
  Array.from(scope.querySelectorAll('button')).find(
    candidate => candidate.textContent?.trim() === label,
  );

const card = (id: string): HTMLElement => {
  const found = container.querySelector<HTMLElement>(
    `[data-testid="bounty-card-${id}"]`,
  );
  if (!found) throw new Error(`no card for bounty ${id}`);
  return found;
};

const setInput = (id: string, value: string) => {
  const input = container.querySelector(`#${id}`) as
    HTMLInputElement | HTMLTextAreaElement;
  // React tracks the value on the element: write past it, as typing does.
  Object.getOwnPropertyDescriptor(
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype,
    'value',
  )?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
};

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
        expect(card('b1').querySelector('select option[value]')).not.toBeNull();
        expect(
          card('b1').querySelector(`option[value="${POPPIE}"]`),
        ).not.toBeNull();
      });
      // Someone with no receive address cannot be picked.
      expect(
        (
          card('b1').querySelector(
            `option[value="${PENNIE}"]`,
          ) as HTMLOptionElement
        ).disabled,
      ).toBe(true);

      const select = card('b1').querySelector('select') as HTMLSelectElement;
      await act(async () => {
        select.value = POPPIE;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await act(async () => {
        button('Award', card('b1'))?.click();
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

  const pickWinnerAndAward = async () => {
    await eventually(() => {
      expect(
        card('b1').querySelector(`option[value="${POPPIE}"]`),
      ).not.toBeNull();
    });
    const select = card('b1').querySelector('select') as HTMLSelectElement;
    await act(async () => {
      select.value = POPPIE;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {
      button('Award', card('b1'))?.click();
    });
  };

  const rejection = (message: string, details?: unknown) =>
    Object.assign(new Error(message), { details });

  test('a refused (not_paid) award shows the error and keeps the bounty open', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
    mockAwardBounty.mockRejectedValue(
      rejection(
        'The prize was not paid: The wallet budget for this period is used up. The bounty is still open.',
        {
          outcome: 'not_paid',
          bounty: {
            ...openBounty,
            note: 'Award to Poppie failed: budget used up',
          },
        },
      ),
    );
    try {
      await renderBounties();
      await pickWinnerAndAward();
      await eventually(() => {
        expect(
          card('b1').querySelector('[role="alert"]')?.textContent,
        ).toContain('The prize was not paid');
      });
      expect(button('Award', card('b1'))).toBeDefined();
      expect(card('b1').textContent).toContain('Award to Poppie failed');
      expect(mockAwardBounty).toHaveBeenCalledTimes(1);
      // The state came with the error: no reload needed.
      expect(mockListBounties).toHaveBeenCalledTimes(1);
    } finally {
      confirmSpy.mockRestore();
    }
  });

  test('an award with an unknown outcome shows the locked state and offers no second award', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
    mockAwardBounty.mockRejectedValue(
      rejection('The prize may have been paid. Do not award it again.', {
        outcome: 'unknown',
        bounty: {
          ...openBounty,
          status: 'awarding',
          award: {
            winnerOid: POPPIE,
            winnerName: 'Poppie',
            awardedAt: null,
            amountSats: 2100,
          },
        },
      }),
    );
    try {
      await renderBounties();
      await pickWinnerAndAward();
      await eventually(() => {
        expect(card('b1').textContent).toContain('Payment pending');
      });
      expect(card('b1').querySelector('[role="alert"]')?.textContent).toContain(
        'Do not award it again',
      );
      expect(button('Award', card('b1'))).toBeUndefined();
      expect(button('Cancel bounty', card('b1'))).toBeUndefined();
      expect(mockAwardBounty).toHaveBeenCalledTimes(1);
    } finally {
      confirmSpy.mockRestore();
    }
  });

  const pendingBounty: Bounty = {
    ...openBounty,
    status: 'awarding',
    award: {
      winnerOid: POPPIE,
      winnerName: 'Poppie',
      awardedAt: null,
      amountSats: 2100,
    },
  };

  test('an admin checks a pending award: it repeats the award for the recorded winner, with no prompt', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    mockListBounties.mockResolvedValue({
      bounties: [pendingBounty],
      maxPrizeSats: 10000,
    });
    const confirmSpy = jest.spyOn(window, 'confirm');
    mockAwardBounty.mockResolvedValue({
      bounty: {
        ...pendingBounty,
        status: 'awarded',
        award: {
          ...pendingBounty.award!,
          awardedAt: '2026-12-11T12:30:00.000Z',
        },
      },
    });
    try {
      await renderBounties();
      await eventually(() => {
        expect(button('Check payment', card('b1'))).toBeDefined();
      });
      // Only the payment check: no winner picker, no second award.
      expect(card('b1').querySelector('select')).toBeNull();
      expect(button('Award', card('b1'))).toBeUndefined();
      await act(async () => {
        button('Check payment', card('b1'))?.click();
      });
      await eventually(() => {
        expect(container.textContent).toContain('No open bounties right now.');
      });
      expect(mockAwardBounty).toHaveBeenCalledTimes(1);
      expect(mockAwardBounty).toHaveBeenCalledWith('b1', POPPIE, {
        checkOnly: true,
      });
      // It never starts a new payment, so there is nothing to confirm.
      expect(confirmSpy).not.toHaveBeenCalled();
    } finally {
      confirmSpy.mockRestore();
    }
  });

  test('a check that is still pending says why and keeps the button', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    mockListBounties.mockResolvedValue({
      bounties: [pendingBounty],
      maxPrizeSats: 10000,
    });
    mockAwardBounty.mockRejectedValue(
      rejection(
        'The prize may have been paid but this could not be confirmed.',
        {
          outcome: 'unknown',
          bounty: {
            ...pendingBounty,
            note: 'Waiting for the Treasury payment',
          },
        },
      ),
    );
    await renderBounties();
    await eventually(() => {
      expect(button('Check payment', card('b1'))).toBeDefined();
    });
    await act(async () => {
      button('Check payment', card('b1'))?.click();
    });
    await eventually(() => {
      expect(card('b1').querySelector('[role="alert"]')?.textContent).toContain(
        'could not be confirmed',
      );
    });
    expect(card('b1').textContent).toContain('Payment pending');
    expect(card('b1').textContent).toContain(
      'Waiting for the Treasury payment',
    );
    expect(button('Check payment', card('b1'))).toBeDefined();
    expect(mockAwardBounty).toHaveBeenCalledTimes(1);
  });

  test('no Check payment for people without the admin role, or for a pending bounty with no known winner', async () => {
    mockListBounties.mockResolvedValue({
      bounties: [pendingBounty, { ...pendingBounty, id: 'b3', award: null }],
      maxPrizeSats: 10000,
    });
    await renderBounties();
    await eventually(() => {
      expect(card('b1').textContent).toContain('Payment pending');
    });
    expect(button('Check payment')).toBeUndefined();

    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    mockIsZaplieAdmin.mockReturnValue(true);
    await renderBounties();
    await eventually(() => {
      expect(button('Check payment', card('b1'))).toBeDefined();
    });
    expect(card('b3').textContent).toContain('Payment pending');
    expect(button('Check payment', card('b3'))).toBeUndefined();
  });

  test('a failed award without a state (a timeout) reloads the list instead of retrying', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
    mockAwardBounty.mockRejectedValue(
      new Error('Request timed out after 90000ms'),
    );
    try {
      await renderBounties();
      await eventually(() => {
        expect(mockListBounties).toHaveBeenCalledTimes(1);
      });
      // Meanwhile the payment went through on the server.
      mockListBounties.mockResolvedValue({
        bounties: [
          {
            ...openBounty,
            status: 'awarded',
            award: {
              winnerOid: POPPIE,
              winnerName: 'Poppie',
              awardedAt: '2026-12-11T12:30:00.000Z',
              amountSats: 2100,
            },
          },
        ],
        maxPrizeSats: 10000,
      });
      await pickWinnerAndAward();
      await eventually(() => {
        expect(mockListBounties).toHaveBeenCalledTimes(2);
        expect(container.textContent).toContain('No open bounties right now.');
      });
      expect(mockAwardBounty).toHaveBeenCalledTimes(1);
    } finally {
      confirmSpy.mockRestore();
    }
  });

  test('a failed cancel reloads the list, so a cancel that did go through shows', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
    mockCancelBounty.mockRejectedValue(
      new Error('Request timed out after 30000ms'),
    );
    try {
      await renderBounties();
      await eventually(() => {
        expect(button('Cancel bounty', card('b1'))).toBeTruthy();
      });
      mockListBounties.mockResolvedValue({
        bounties: [
          {
            ...openBounty,
            status: 'cancelled',
            cancelledAt: '2026-12-11T12:30:00.000Z',
          },
        ],
        maxPrizeSats: 10000,
      });
      await act(async () => {
        button('Cancel bounty', card('b1'))?.click();
      });
      await eventually(() => {
        expect(mockListBounties).toHaveBeenCalledTimes(2);
        expect(container.textContent).toContain('No open bounties right now.');
      });
      expect(mockCancelBounty).toHaveBeenCalledTimes(1);
    } finally {
      confirmSpy.mockRestore();
    }
  });

  test('the deadline icon is hidden from assistive technology', async () => {
    await renderBounties();
    await eventually(() => {
      const icon = card('b1').querySelector('li [aria-hidden="true"]');
      expect(icon?.textContent).toBe('◷');
      expect(icon?.parentElement?.textContent).toContain('No time restriction');
    });
  });

  test('a bounty created while the first list is loading is not wiped by it', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    let answerList: (value: unknown) => void = () => undefined;
    mockListBounties.mockReturnValueOnce(
      new Promise(resolve => {
        answerList = resolve;
      }),
    );
    const created: Bounty = {
      ...openBounty,
      id: 'b-new',
      title: 'Brand new bounty',
    };
    mockCreateBounty.mockResolvedValue({ bounty: created });
    try {
      await renderBounties();
      await act(async () => {
        button('New bounty')?.click();
      });
      await act(async () => {
        setInput('bounty-title', 'Brand new bounty');
        setInput('bounty-prize', '2100');
      });
      await act(async () => {
        button('Create bounty')?.click();
      });
      await eventually(() => {
        expect(mockCreateBounty).toHaveBeenCalledTimes(1);
        expect(container.textContent).toContain('Brand new bounty');
      });
      // The list answers now, with what the server had before the create.
      await act(async () => {
        answerList({ bounties: [openBounty], maxPrizeSats: 10000 });
      });
      await settle();
      expect(container.textContent).toContain('Brand new bounty');
      expect(container.textContent).toContain('Win the KnowAll quiz');
    } finally {
      answerList({ bounties: [], maxPrizeSats: 10000 });
    }
  });

  test('the form cannot be closed while its bounty is being created, and can after a failure', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    let fail: (error: Error) => void = () => undefined;
    mockCreateBounty.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );
    await renderBounties();
    await act(async () => {
      button('New bounty')?.click();
    });
    await act(async () => {
      setInput('bounty-title', 'Slow bounty');
      setInput('bounty-prize', '21');
    });
    await act(async () => {
      button('Create bounty')?.click();
    });
    expect(button('Close')?.disabled).toBe(true);
    await act(async () => {
      button('Close')?.click();
    });
    expect(container.querySelector('#bounty-title')).not.toBeNull();

    await act(async () => {
      fail(new Error('the portal is busy'));
    });
    // The draft and the reason stay; the form can be used or closed again.
    const title = container.querySelector('#bounty-title') as HTMLInputElement;
    expect(title.value).toBe('Slow bounty');
    expect(title.disabled).toBe(false);
    expect(container.textContent).toContain('the portal is busy');
    expect(button('Close')?.disabled).toBe(false);
  });

  test.each([
    ['bounty-title', 'A title'],
    ['bounty-description', 'Some words'],
    ['bounty-prize', '22'],
    ['bounty-deadline', '2099-01-01'],
  ])('editing %s clears the form error', async (field, value) => {
    mockIsZaplieAdmin.mockReturnValue(true);
    await renderBounties();
    await act(async () => {
      button('New bounty')?.click();
    });
    await act(async () => {
      button('Create bounty')?.click();
    });
    const form = container.querySelector(
      'form[aria-label="New bounty"]',
    ) as HTMLFormElement;
    expect(form.querySelector('[role="alert"]')?.textContent).toBe(
      'Give the bounty a title.',
    );
    await act(async () => {
      setInput(field, value);
    });
    expect(form.querySelector('[role="alert"]')).toBeNull();
    expect(mockCreateBounty).not.toHaveBeenCalled();
  });

  test('a failed directory request says so and can be retried', async () => {
    mockIsZaplieAdmin.mockReturnValue(true);
    const people = await mockListDirectoryPeople();
    mockListDirectoryPeople.mockRejectedValueOnce(
      new Error('the Zaplie directory is unavailable'),
    );
    await renderBounties();
    await eventually(() => {
      expect(
        Array.from(container.querySelectorAll('[role="alert"]')).some(alert =>
          alert.textContent?.includes(
            'Winners cannot be picked: the Zaplie directory is unavailable',
          ),
        ),
      ).toBe(true);
    });
    expect(container.textContent).toContain('People could not be loaded');
    mockListDirectoryPeople.mockResolvedValue(people);
    await act(async () => {
      button('Reload people')?.click();
    });
    await eventually(() => {
      expect(
        card('b1').querySelector(`option[value="${POPPIE}"]`),
      ).not.toBeNull();
    });
    expect(container.textContent).not.toContain('Winners cannot be picked');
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
