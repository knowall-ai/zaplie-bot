import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { isLocaleTag, localeKey, LocaleStore } from './localeStore';

const dirs: string[] = [];
const newStorePath = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaplie-locales-'));
  dirs.push(dir);
  return path.join(dir, 'bot-locales.json');
};

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  jest.restoreAllMocks();
});

describe('LocaleStore', () => {
  test('remembers the last language a person used, across restarts', () => {
    const storePath = newStorePath();
    const store = new LocaleStore(storePath);
    expect(store.get('aad-bob')).toBeUndefined();
    store.remember('aad-bob', 'es-MX');
    store.remember('AAD-BOB', 'es-ES');
    expect(new LocaleStore(storePath).get('aad-bob')).toBe('es-ES');
    expect(new LocaleStore(storePath).get('aad-carol')).toBeUndefined();
  });

  test('the file holds a digest of the id and the tag only', () => {
    const storePath = newStorePath();
    new LocaleStore(storePath).remember('secret-aad-object-id', 'es-MX');
    const raw = fs.readFileSync(storePath, 'utf8');
    expect(raw).not.toContain('secret-aad-object-id');
    expect(raw).toContain(localeKey('secret-aad-object-id'));
    expect(raw).toContain('es-MX');
  });

  test.each([
    ['garbage', '{ broken'],
    ['an empty file', ''],
    ['null', 'null'],
    ['a future version', JSON.stringify({ version: 2, locales: {} })],
    ['another shape', JSON.stringify({ version: 1, locales: [] })],
  ])('a store holding %s is started again by the next turn', (_name, raw) => {
    const warn = jest
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);
    const storePath = newStorePath();
    fs.writeFileSync(storePath, raw);
    const store = new LocaleStore(storePath);
    expect(store.get('aad-bob')).toBeUndefined();
    store.remember('aad-bob', 'es-MX');
    expect(store.get('aad-bob')).toBe('es-MX');
    // Recovered: the next turns neither warn nor rewrite.
    warn.mockClear();
    store.remember('aad-bob', 'es-MX');
    expect(store.get('aad-bob')).toBe('es-MX');
    expect(warn).not.toHaveBeenCalled();
  });

  test('an I/O error other than a bad file is not overwritten, only warned about', () => {
    const warn = jest
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);
    const storePath = newStorePath();
    // A directory where the file should be: reading it fails with EISDIR.
    fs.mkdirSync(storePath);
    const store = new LocaleStore(storePath);
    expect(() => store.remember('aad-bob', 'es-MX')).not.toThrow();
    expect(fs.statSync(storePath).isDirectory()).toBe(true);
    expect(warn).toHaveBeenCalled();
  });

  test('an underscore tag is read as its hyphen form', () => {
    const storePath = newStorePath();
    const store = new LocaleStore(storePath);
    store.remember('aad-bob', 'es_MX');
    expect(store.get('aad-bob')).toBe('es-MX');
  });

  test('anything that is not a language tag is ignored', () => {
    const storePath = newStorePath();
    const store = new LocaleStore(storePath);
    for (const bad of [
      undefined,
      '',
      'x',
      'es MX',
      'es-MX; drop',
      7,
      'a'.repeat(40),
    ]) {
      store.remember('aad-bob', bad);
    }
    store.remember(undefined, 'es-MX');
    expect(fs.existsSync(storePath)).toBe(false);
    expect(isLocaleTag('zh-Hant-TW')).toBe(true);
  });

  test('an unchanged language is not written again', () => {
    const storePath = newStorePath();
    const store = new LocaleStore(storePath);
    store.remember('aad-bob', 'es-MX');
    const old = new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(storePath, old, old);
    store.remember('aad-bob', 'es-MX');
    expect(fs.statSync(storePath).mtime.getTime()).toBe(old.getTime());
    store.remember('aad-bob', 'en-GB');
    expect(fs.statSync(storePath).mtime.getTime()).not.toBe(old.getTime());
  });

  test('an unreadable or malformed file never throws: English, and the turn goes on', () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const storePath = newStorePath();
    fs.writeFileSync(storePath, '{ broken');
    const store = new LocaleStore(storePath);
    expect(store.get('aad-bob')).toBeUndefined();
    expect(() => store.remember('aad-bob', 'es-MX')).not.toThrow();
    fs.writeFileSync(storePath, JSON.stringify({ version: 1, locales: [] }));
    expect(store.get('aad-bob')).toBeUndefined();
    // A bad entry is dropped, the good one read.
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        version: 1,
        locales: { [localeKey('aad-bob')]: 'es-MX', nope: 'es-MX' },
      }),
    );
    expect(store.get('aad-bob')).toBe('es-MX');
  });
});
