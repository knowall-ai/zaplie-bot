import { BotCredentialsError, resolveBotCredentials } from './botCredentials';

const valid = {
  BOT_ID: '11111111-2222-4333-8444-555555555555',
  BOT_PASSWORD: 'not-a-real-secret',
  AAD_APP_TENANT_ID: '66666666-7777-4888-8999-aaaaaaaaaaaa',
};

describe('resolveBotCredentials', () => {
  test('returns the identity when every value is present', () => {
    expect(resolveBotCredentials(valid)).toEqual({
      appId: valid.BOT_ID,
      appPassword: valid.BOT_PASSWORD,
      tenantId: valid.AAD_APP_TENANT_ID,
    });
  });

  test.each(['BOT_ID', 'BOT_PASSWORD', 'AAD_APP_TENANT_ID'])(
    'refuses to start when %s is missing, empty or whitespace',
    name => {
      for (const value of [undefined, '', '   ']) {
        expect(() =>
          resolveBotCredentials({ ...valid, [name]: value }),
        ).toThrow(BotCredentialsError);
      }
      expect(() =>
        resolveBotCredentials({ ...valid, [name]: undefined }),
      ).toThrow(`${name} is not set`);
    },
  );

  test('refuses a BOT_ID that is not an application id', () => {
    for (const value of ['your-bot-id', '00000000', 'not a guid at all']) {
      expect(() => resolveBotCredentials({ ...valid, BOT_ID: value })).toThrow(
        'BOT_ID is not an Entra application id',
      );
    }
  });

  test('trims surrounding whitespace from the ids but keeps the password exact', () => {
    const resolved = resolveBotCredentials({
      ...valid,
      BOT_ID: `  ${valid.BOT_ID} `,
      AAD_APP_TENANT_ID: ` ${valid.AAD_APP_TENANT_ID}\n`,
      BOT_PASSWORD: ' pass with spaces ',
    });
    expect(resolved.appId).toBe(valid.BOT_ID);
    expect(resolved.tenantId).toBe(valid.AAD_APP_TENANT_ID);
    expect(resolved.appPassword).toBe(' pass with spaces ');
  });

  test('never echoes the password in an error', () => {
    try {
      resolveBotCredentials({ ...valid, BOT_ID: '' });
    } catch (error) {
      expect(String(error)).not.toContain(valid.BOT_PASSWORD);
    }
  });
});
