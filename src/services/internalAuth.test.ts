import { afterAll, beforeEach, describe, expect, test } from '@jest/globals';
import { tabBackendApiUrl, tabBackendAuthHeader } from './internalAuth';

const originalToken = process.env.TAB_BACKEND_TOKEN;
const originalApiUrl = process.env.WEBSITE_API_URL;
const originalNodeEnv = process.env.NODE_ENV;

describe('tabBackendAuthHeader', () => {
  beforeEach(() => {
    delete process.env.TAB_BACKEND_TOKEN;
    delete process.env.WEBSITE_API_URL;
    process.env.NODE_ENV = 'test';
  });

  afterAll(() => {
    if (originalToken === undefined) {
      delete process.env.TAB_BACKEND_TOKEN;
    } else {
      process.env.TAB_BACKEND_TOKEN = originalToken;
    }
    if (originalApiUrl === undefined) {
      delete process.env.WEBSITE_API_URL;
    } else {
      process.env.WEBSITE_API_URL = originalApiUrl;
    }
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });

  test('returns the configured shared secret', () => {
    process.env.TAB_BACKEND_TOKEN = 'test-token-not-placeholder';

    expect(tabBackendAuthHeader()).toBe('test-token-not-placeholder');
  });

  test('fails before making a request when the secret is missing', () => {
    expect(tabBackendAuthHeader).toThrow('TAB_BACKEND_TOKEN');
  });

  test('rejects the old public placeholder', () => {
    process.env.TAB_BACKEND_TOKEN = 'your-secret-token';

    expect(tabBackendAuthHeader).toThrow('TAB_BACKEND_TOKEN');
  });

  test('uses localhost only outside production', () => {
    expect(tabBackendApiUrl()).toBe('http://localhost:5000/api');
  });

  test('fails when WEBSITE_API_URL is absent in production', () => {
    process.env.NODE_ENV = 'production';

    expect(tabBackendApiUrl).toThrow('WEBSITE_API_URL');
  });

  test('normalizes a configured backend URL', () => {
    process.env.WEBSITE_API_URL = 'https://portal.example.test/api/';

    expect(tabBackendApiUrl()).toBe('https://portal.example.test/api');
  });
});

describe('tabBackendApiUrl and https', () => {
  const saved = {
    url: process.env.WEBSITE_API_URL,
    nodeEnv: process.env.NODE_ENV,
  };
  afterAll(() => {
    if (saved.url === undefined) delete process.env.WEBSITE_API_URL;
    else process.env.WEBSITE_API_URL = saved.url;
    if (saved.nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = saved.nodeEnv;
  });

  test('production refuses a URL that is not https', () => {
    process.env.NODE_ENV = 'production';
    for (const url of [
      'http://portal.example/api',
      'not a url',
      'ftp://portal.example',
    ]) {
      process.env.WEBSITE_API_URL = url;
      expect(tabBackendApiUrl).toThrow(/WEBSITE_API_URL must use https/);
    }
    process.env.WEBSITE_API_URL = 'https://portal.example/api/';
    expect(tabBackendApiUrl()).toBe('https://portal.example/api');
  });

  test('outside production a local http URL still works', () => {
    process.env.NODE_ENV = 'development';
    process.env.WEBSITE_API_URL = 'http://localhost:3978/api';
    expect(tabBackendApiUrl()).toBe('http://localhost:3978/api');
  });

  test('outside production a remote http URL is refused', () => {
    for (const nodeEnv of ['development', 'test']) {
      process.env.NODE_ENV = nodeEnv;
      for (const url of [
        'http://portal.example/api',
        'http://10.0.0.5:5000/api',
        'http://localhost.example/api',
        'http://localhost@portal.example/api',
        'ftp://localhost/api',
        'not a url',
      ]) {
        process.env.WEBSITE_API_URL = url;
        expect(tabBackendApiUrl).toThrow(/WEBSITE_API_URL must use https/);
      }
    }
  });

  test('outside production http is accepted for a loopback host only', () => {
    process.env.NODE_ENV = 'development';
    for (const [url, expected] of [
      ['http://localhost:5000/api/', 'http://localhost:5000/api'],
      ['http://LOCALHOST:5000/api', 'http://LOCALHOST:5000/api'],
      ['http://127.0.0.1:5000/api', 'http://127.0.0.1:5000/api'],
      ['http://[::1]:5000/api', 'http://[::1]:5000/api'],
      ['https://portal.example/api', 'https://portal.example/api'],
    ]) {
      process.env.WEBSITE_API_URL = url;
      expect(tabBackendApiUrl()).toBe(expected);
    }
  });

  test('production refuses http even for localhost', () => {
    process.env.NODE_ENV = 'production';
    process.env.WEBSITE_API_URL = 'http://localhost:5000/api';
    expect(tabBackendApiUrl).toThrow(
      /WEBSITE_API_URL must use https in production/,
    );
  });
});
