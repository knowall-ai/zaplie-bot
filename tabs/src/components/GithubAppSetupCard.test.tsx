import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { AxiosError, AxiosHeaders } from 'axios';
import GithubAppSetupCard from './GithubAppSetupCard';

const mockUseMsal = jest.fn();
const mockAcquireIdToken = jest.fn();
const mockGetStatus = jest.fn();
const mockStartCreation = jest.fn();
const mockToastError = jest.fn();

jest.mock('@azure/msal-react', () => ({
  useMsal: () => mockUseMsal(),
}));

jest.mock('../services/adminRole', () => ({
  ...jest.requireActual('../services/adminRole'),
  acquireIdToken: (_instance: unknown, account: unknown) =>
    mockAcquireIdToken(account),
}));

jest.mock('../services/setupService', () => ({
  getGithubSetupStatus: (idToken: string) => mockGetStatus(idToken),
  startGithubAppCreation: (idToken: string, organization?: string) =>
    mockStartCreation(idToken, organization),
}));

jest.mock('react-toastify', () => ({
  toast: {
    success: jest.fn(),
    error: (...args: unknown[]) => mockToastError(...args),
  },
}));

let container: HTMLDivElement;
let root: Root;

// root.render is the react-dom client API, not a Testing Library util.
const mountCard = () => {
  root.render(<GithubAppSetupCard onStatus={jest.fn()} />);
};

const settle = async () => {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
};

const mount = async () => {
  await act(async () => {
    mountCard();
  });
  await settle();
};

const createButton = () => {
  const button = Array.from(container.querySelectorAll('button')).find(
    candidate => candidate.textContent?.includes('GitHub'),
  );
  if (!button) throw new Error('The create button was not rendered.');
  return button;
};

const typeOrganization = async (value: string) => {
  const input = container.querySelector('input');
  if (!input) throw new Error('The organisation input was not rendered.');
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

describe('GithubAppSetupCard create', () => {
  // Two accounts in the MSAL cache: the active one is the second.
  const active = { localAccountId: 'aad-2' };

  beforeEach(async () => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    jest.clearAllMocks();
    mockUseMsal.mockReturnValue({
      instance: { getActiveAccount: () => active },
      accounts: [{ localAccountId: 'aad-1' }, active],
    });
    mockAcquireIdToken.mockResolvedValue('id-token');
    mockGetStatus.mockResolvedValue({
      created: false,
      source: 'store',
      installationReady: false,
    });
    mockStartCreation.mockResolvedValue(undefined);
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

  test('starts creation as the active account, for the trimmed organisation', async () => {
    await mount();
    await typeOrganization('  knowall-ai  ');
    await act(async () => {
      createButton().click();
    });
    await settle();

    expect(mockStartCreation).toHaveBeenCalledWith('id-token', 'knowall-ai');
    expect(mockAcquireIdToken).toHaveBeenLastCalledWith(active);
    expect(mockAcquireIdToken).not.toHaveBeenCalledWith({
      localAccountId: 'aad-1',
    });
    // Navigating away: the button stays disabled until the page leaves.
    expect(createButton().disabled).toBe(true);
  });

  test('an empty organisation creates the App under the signed-in GitHub account', async () => {
    await mount();
    await typeOrganization('   ');
    await act(async () => {
      createButton().click();
    });
    await settle();

    expect(mockStartCreation).toHaveBeenCalledWith('id-token', undefined);
  });

  test('a refused organisation says how to write it and enables the button again', async () => {
    mockStartCreation.mockRejectedValueOnce(
      new AxiosError('Bad Request', '400', undefined, undefined, {
        status: 400,
        statusText: 'Bad Request',
        headers: {},
        config: { headers: new AxiosHeaders() },
        data: {},
      }),
    );
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await mount();
    await typeOrganization('not a login');
    await act(async () => {
      createButton().click();
    });
    await settle();

    expect(mockToastError).toHaveBeenCalledWith(
      'Enter the organisation as its GitHub login, like knowall-ai.',
    );
    expect(createButton().disabled).toBe(false);
  });

  test('any other failure says creation could not start', async () => {
    mockStartCreation.mockRejectedValueOnce(new Error('network'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await mount();
    await act(async () => {
      createButton().click();
    });
    await settle();

    expect(mockToastError).toHaveBeenCalledWith(
      'Could not start creating the GitHub App.',
    );
    expect(createButton().disabled).toBe(false);
  });
});
