// localeStore.ts
//
// The Teams language each person last used with the bot, so a message the bot
// sends them outside a conversation turn (the "you were zapped" notification)
// can be in that language. A proactive send has no `activity.locale` for the
// recipient; this is the last one their own turns carried. Unknown means
// English, as before (issue 512).
//
// One small JSON file under ZAPLIE_DATA_DIR. The key is a digest of the
// person's Entra object id, never the id itself, and the value is only the
// language tag Teams sent ("es-MX"). Best effort by contract: nothing here
// throws, because a language is never worth failing a turn or a notification
// over. Writes are synchronous read-modify-write with an atomic rename, so
// one process never interleaves; two processes can lose each other's latest
// tag, which only means English until that person's next message.

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { resolveDataDir } from './dataDir';

const STORE_FILENAME = 'bot-locales.json';
const STORE_VERSION = 1;
// A BCP 47 tag as Teams sends it: "es", "es-MX", "zh-Hant-TW". An
// underscore ("es_MX") is read as a hyphen, as resolveLocale reads it.
const LOCALE_TAG = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8}){0,3}$/;
const DIGEST = /^[a-f0-9]{64}$/;

export interface LocaleMemory {
  get(aadObjectId: string | undefined): string | undefined;
  remember(aadObjectId: string | undefined, locale: unknown): void;
}

interface LocaleFile {
  version: typeof STORE_VERSION;
  locales: Record<string, string>;
}

export const isLocaleTag = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length <= 35 &&
  LOCALE_TAG.test(value.replace(/_/g, '-'));

// A file that is there but is not a store this version can read: garbage,
// empty, `null`, another shape or a future version. Distinct from an I/O
// error, so `remember` can start the store again instead of failing forever.
class MalformedStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MalformedStoreError';
  }
}

// Entra object ids are compared case-insensitively everywhere else too.
export const localeKey = (aadObjectId: string): string =>
  createHash('sha256')
    .update(`zaplie:locale:v1\u0000${aadObjectId.trim().toLowerCase()}`)
    .digest('hex');

export class LocaleStore implements LocaleMemory {
  constructor(readonly storePath: string) {}

  get(aadObjectId: string | undefined): string | undefined {
    if (!aadObjectId) return undefined;
    try {
      return this.read().locales[localeKey(aadObjectId)];
    } catch (error) {
      console.warn(
        'The language store could not be read; using English.',
        error instanceof Error ? error.message : String(error),
      );
      return undefined;
    }
  }

  remember(aadObjectId: string | undefined, locale: unknown): void {
    if (!aadObjectId || !isLocaleTag(locale)) return;
    const tag = locale.replace(/_/g, '-');
    try {
      let store: LocaleFile;
      try {
        store = this.read();
      } catch (error) {
        if (!(error instanceof MalformedStoreError)) throw error;
        // Only languages are lost, and each comes back with its person's
        // next turn: start again rather than stay on English for everyone
        // with a warning on every turn. Other I/O errors still only warn.
        console.warn(
          `${STORE_FILENAME} could not be read (${error.message}); starting it again.`,
        );
        store = { version: STORE_VERSION, locales: {} };
      }
      const key = localeKey(aadObjectId);
      // Every turn passes through here: write only when the tag changed.
      if (store.locales[key] === tag) return;
      store.locales[key] = tag;
      fs.mkdirSync(path.dirname(this.storePath), {
        recursive: true,
        mode: 0o700,
      });
      const temporary = `${this.storePath}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, `${JSON.stringify(store, null, 2)}\n`, {
        mode: 0o600,
      });
      fs.renameSync(temporary, this.storePath);
    } catch (error) {
      console.warn(
        'The language store could not be written; that person gets English notifications for now.',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private read(): LocaleFile {
    let raw: string;
    try {
      raw = fs.readFileSync(this.storePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { version: STORE_VERSION, locales: {} };
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new MalformedStoreError('not JSON');
    }
    const locales =
      parsed && typeof parsed === 'object'
        ? (parsed as { locales?: unknown }).locales
        : undefined;
    if (
      (parsed as { version?: unknown })?.version !== STORE_VERSION ||
      !locales ||
      typeof locales !== 'object' ||
      Array.isArray(locales)
    ) {
      throw new MalformedStoreError('not a version 1 store');
    }
    // Only well-formed entries are read; anything else is dropped on the
    // next write rather than trusted.
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(locales)) {
      if (DIGEST.test(key) && isLocaleTag(value)) {
        clean[key] = value.replace(/_/g, '-');
      }
    }
    return { version: STORE_VERSION, locales: clean };
  }
}

// Where ZAPLIE_DATA_DIR cannot be resolved (a test, a misconfigured run), the
// language is simply not remembered.
const NO_MEMORY: LocaleMemory = {
  get: () => undefined,
  remember: () => undefined,
};

let defaultStore: LocaleMemory | undefined;

export const defaultLocaleStore = (): LocaleMemory => {
  if (!defaultStore) {
    try {
      defaultStore = new LocaleStore(
        path.join(resolveDataDir(), STORE_FILENAME),
      );
    } catch (error) {
      console.warn(
        'No data directory for the language store; notifications stay in English.',
        error instanceof Error ? error.message : String(error),
      );
      defaultStore = NO_MEMORY;
    }
  }
  return defaultStore;
};

export const resetDefaultLocaleStoreForTests = (): void => {
  defaultStore = undefined;
};
