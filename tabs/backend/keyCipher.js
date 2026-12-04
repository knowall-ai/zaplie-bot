// filepath: tabs/backend/keyCipher.js
// Encrypts the NWC connection strings before they are written to the people
// store.
//
// AES-256-GCM with a 32-byte key from ZAPLIE_STORE_KEY (64 hex characters).
// In local development an unset variable falls back to a key generated once
// into secrets.json (secretsStore.js), which keeps it zero-config. That puts
// the key beside the data, so in a deployed backend the store refuses to seal
// or open anything without ZAPLIE_STORE_KEY rather than fall back: the
// connection strings would be encrypted in name only, and setting the
// variable later would orphan every string already sealed with the generated
// one. The server still starts (and logs the missing key, server.js); linking
// and provisioning check the key before anything is created
// (walletDirectory.js).
const crypto = require('crypto');
const { getOrCreateSecret } = require('./secretsStore');

const PREFIX = 'enc:v1:';
const KEY_ENV = 'ZAPLIE_STORE_KEY';
const KEY_PATTERN = /^[0-9a-f]{64}$/i;

class KeyCipherError extends Error {
  constructor(message) {
    super(message);
    this.name = 'KeyCipherError';
    this.status = 500;
  }
}

// NODE_ENV=production, or any Azure App Service instance (WEBSITE_SITE_NAME is
// set by the platform, whatever NODE_ENV says).
const isDeployed = (env = process.env) =>
  env.NODE_ENV === 'production' || Boolean(env.WEBSITE_SITE_NAME);

const loadKey = () => {
  if (isDeployed() && !String(process.env[KEY_ENV] || '').trim()) {
    throw new KeyCipherError(
      `${KEY_ENV} must be set in a deployed environment (openssl rand -hex 32, as a Key Vault reference)`,
    );
  }
  const hex = String(getOrCreateSecret(KEY_ENV, 32)).trim();
  if (!KEY_PATTERN.test(hex)) {
    throw new KeyCipherError(`${KEY_ENV} must be 64 hexadecimal characters (openssl rand -hex 32)`);
  }
  return Buffer.from(hex, 'hex');
};

/**
 * A cipher bound to one key. `keyProvider` is injectable so tests never touch
 * secrets.json; the default reads the key lazily, on first use.
 */
const createKeyCipher = ({ keyProvider = loadKey } = {}) => {
  let key = null;
  const currentKey = () => {
    if (!key) key = keyProvider();
    return key;
  };

  const encrypt = (plaintext) => {
    if (typeof plaintext !== 'string' || plaintext.length === 0) {
      throw new KeyCipherError('only a non-empty string can be encrypted');
    }
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', currentKey(), iv);
    const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${body.toString('base64')}`;
  };

  const decrypt = (sealed) => {
    if (typeof sealed !== 'string' || !sealed.startsWith(PREFIX)) {
      // A plaintext key in the store means it was written by hand or by
      // something else: refuse it rather than use it.
      throw new KeyCipherError('stored wallet key is not encrypted');
    }
    const [ivText, tagText, bodyText] = sealed.slice(PREFIX.length).split(':');
    try {
      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        currentKey(),
        Buffer.from(ivText, 'base64'),
      );
      decipher.setAuthTag(Buffer.from(tagText, 'base64'));
      return Buffer.concat([
        decipher.update(Buffer.from(bodyText, 'base64')),
        decipher.final(),
      ]).toString('utf8');
    } catch (_error) {
      // Never echo the ciphertext or the underlying OpenSSL message.
      throw new KeyCipherError(`stored wallet key could not be decrypted (wrong ${KEY_ENV}?)`);
    }
  };

  return { encrypt, decrypt, isSealed: (value) => typeof value === 'string' && value.startsWith(PREFIX) };
};

/**
 * What is wrong with ZAPLIE_STORE_KEY in a deployed backend, or null. Read at
 * start so the problem is in the log before anyone tries to onboard; never
 * includes the value.
 */
const storeKeyProblem = (env = process.env) => {
  if (!isDeployed(env)) return null;
  const value = String(env[KEY_ENV] || '').trim();
  if (!value) return `${KEY_ENV} is not set: linking and provisioning Allowance wallets will be refused`;
  if (!KEY_PATTERN.test(value)) return `${KEY_ENV} is not 64 hexadecimal characters: linking and provisioning Allowance wallets will be refused`;
  return null;
};

module.exports = { KeyCipherError, createKeyCipher, storeKeyProblem };
