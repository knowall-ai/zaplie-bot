const PLACEHOLDER = 'your-secret-token';
const LOCAL_BACKEND_URL = 'http://localhost:5000/api';

export const tabBackendAuthHeader = (): string => {
  const token = process.env.TAB_BACKEND_TOKEN;
  if (!token || token === PLACEHOLDER) {
    throw new Error(
      'TAB_BACKEND_TOKEN is not set to a real value. Generate one with `openssl rand -hex 32`.',
    );
  }
  return token;
};

// Every request carries TAB_BACKEND_TOKEN, which can make the portal pay.
// It goes over https only. The one exception is a portal on this machine
// during development: plain http to a loopback host never leaves it.
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const parseUrl = (value: string): URL | null => {
  try {
    return new URL(value);
  } catch {
    return null;
  }
};

export const tabBackendApiUrl = (): string => {
  const url = process.env.WEBSITE_API_URL;
  const production = process.env.NODE_ENV === 'production';
  if (url) {
    const parsed = parseUrl(url);
    if (parsed?.protocol !== 'https:') {
      if (production) {
        throw new Error('WEBSITE_API_URL must use https in production.');
      }
      if (
        parsed?.protocol !== 'http:' ||
        !LOOPBACK_HOSTS.has(parsed.hostname)
      ) {
        throw new Error(
          'WEBSITE_API_URL must use https; plain http is accepted only for localhost, 127.0.0.1 or [::1].',
        );
      }
    }
    return url.replace(/\/$/, '');
  }
  if (production) {
    throw new Error('WEBSITE_API_URL is required in production.');
  }
  return LOCAL_BACKEND_URL;
};
