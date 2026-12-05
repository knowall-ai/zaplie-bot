import { loginRequest } from '../authConfig';
import { getMsalInstance } from '../msalClient';
import { apiUrl } from '../appLocation';
import { ApiError, ServiceUnreachableError } from '../../utils/appErrors';
import { assertAccountUnchanged, isWrite } from '../accountGuard';

// No wallet backend is ever reached from the browser: every call below goes to the
// same-origin Express gateway, which holds the credentials server-side.
const API_BASE = apiUrl('/api/wallet');

// Long enough for a Lightning payment, short enough that a stalled gateway
// cannot leave a payment caller loading with neither success nor failure.
const REQUEST_TIMEOUT_MS = 30_000;

const getIdToken = async (): Promise<string> => {
  const msalInstance = getMsalInstance();
  const account =
    msalInstance.getActiveAccount() || msalInstance.getAllAccounts()[0];
  if (!account) {
    throw new Error('Sign in is required');
  }
  const response = await msalInstance.acquireTokenSilent({
    ...loginRequest,
    account,
  });
  if (!response.idToken) {
    throw new Error('Authentication did not return an ID token');
  }
  return response.idToken;
};

export const apiRequest = async <T>(
  path: string,
  init: RequestInit = {},
): Promise<T> => apiRequestAt<T>(API_BASE, path, init);

// The same signed-in, time-limited request against another backend area
// (the people directory lives at /api/directory).
export const apiRequestAt = async <T>(
  base: string,
  path: string,
  init: RequestInit = {},
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<T> => {
  // Refused after an account change (services/accountGuard.ts), and again
  // once the token arrives: the account can change while it is acquired.
  if (isWrite(init.method)) assertAccountUnchanged();
  const token = await getIdToken();
  if (isWrite(init.method)) assertAccountUnchanged();
  const controller = new AbortController();
  const timedOut = () => new Error(`Request timed out after ${timeoutMs}ms`);
  // The deadline covers the body as well as the headers: a response whose
  // body stalls must not leave the caller loading.
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      controller.abort();
      reject(timedOut());
    }, timeoutMs);
  });
  // Never an unhandled rejection when the request settles first.
  deadline.catch(() => undefined);
  try {
    let response: Response;
    try {
      response = await Promise.race([
        fetch(`${base}${path}`, {
          ...init,
          signal: controller.signal,
          headers: {
            Authorization: `Bearer ${token}`,
            ...(init.body ? { 'Content-Type': 'application/json' } : {}),
            ...init.headers,
          },
        }),
        deadline,
      ]);
    } catch (error) {
      if (controller.signal.aborted) throw timedOut();
      // fetch itself rejected: the request never reached the gateway. Named,
      // so screens show the unavailable state instead of a generic error.
      throw new ServiceUnreachableError(error);
    }
    if (!response.ok) {
      let message = `Request failed with status ${response.status}`;
      try {
        const body = (await Promise.race([response.json(), deadline])) as {
          error?: string;
        };
        if (body.error) message = body.error;
      } catch {
        if (controller.signal.aborted) throw timedOut();
        // Keep the status-only message for a non-JSON response.
      }
      // The status travels with the error, so screens can tell a session that
      // ended (401) from an outage (502/503) and show the right state.
      throw new ApiError(message, response.status);
    }
    try {
      return (await Promise.race([response.json(), deadline])) as T;
    } catch (error) {
      if (controller.signal.aborted) throw timedOut();
      throw error;
    }
  } finally {
    clearTimeout(timeout);
  }
};
