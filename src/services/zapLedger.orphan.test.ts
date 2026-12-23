// zapLedger.orphan.test.ts
//
// A `processing` record a bot crash left behind keeps its request and can be
// adopted as `unknown` for a re-ask
// (https://github.com/knowall-ai/zaplie-bot/issues/571).

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import {
  DEFAULT_SETTLE_LOCK_TIMEOUT_MS,
  ORPHANED_PROCESSING_AGE_MS,
  ZapLedger,
  zapCardKey,
  zapKey,
} from './zapLedger';

const tempDirectories: string[] = [];

const newStorePath = (): string => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zaplie-orphan-'));
  tempDirectories.push(directory);
  return path.join(directory, 'ledger.json');
};

const key = (recipientId: string): string =>
  zapKey({
    tenantId: 'tenant-1',
    conversationId: 'conv-1',
    cardId: 'card-1',
    recipientId,
    action: 'submitZaps',
  });

afterEach(() => {
  jest.restoreAllMocks();
  for (const directory of tempDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('a processing record a crash left behind (issue 571)', () => {
  const request = {
    amountSats: 21,
    memo: 'thanks',
    senderDigest: 'b'.repeat(64),
  };

  test('tryAcquire keeps the request on the processing record, and it survives a restart', async () => {
    const storePath = newStorePath();
    await new ZapLedger({ storePath }).tryAcquire(
      key('r1'),
      undefined,
      request,
    );
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(
      new ZapLedger({ storePath }).get(key('r1')),
    ).resolves.toMatchObject({ state: 'processing', request });
  });

  test('only an old processing record with a request is adopted as unknown, keeping its time and card', async () => {
    const storePath = newStorePath();
    let now = 1_000_000_000;
    const ledger = new ZapLedger({ storePath, now: () => now });
    const card = zapCardKey({
      tenantId: 't',
      conversationId: 'c',
      cardId: 'card',
      action: 'submitZaps',
    });
    await ledger.tryAcquire(key('r1'), card, request);
    await ledger.tryAcquire(key('r2'));
    await ledger.tryAcquire(key('r3'), undefined, request);
    await ledger.markUnknown(key('r3'), request);

    now += ORPHANED_PROCESSING_AGE_MS - 1;
    await expect(ledger.adoptOrphanedProcessing(key('r1'))).resolves.toBe(
      false,
    );
    now += 1;
    await expect(ledger.adoptOrphanedProcessing(key('r1'))).resolves.toBe(true);
    await expect(ledger.get(key('r1'))).resolves.toEqual({
      state: 'unknown',
      at: 1_000_000_000,
      request,
      card,
    });
    // No request, already unknown, or no record at all: left alone.
    await expect(ledger.adoptOrphanedProcessing(key('r2'))).resolves.toBe(
      false,
    );
    await expect(ledger.adoptOrphanedProcessing(key('r3'))).resolves.toBe(
      false,
    );
    await expect(ledger.adoptOrphanedProcessing(key('r4'))).resolves.toBe(
      false,
    );
    await expect(ledger.get(key('r2'))).resolves.toMatchObject({
      state: 'processing',
    });
  });

  test('a slow turn whose record was adopted meanwhile still records its payment', async () => {
    const storePath = newStorePath();
    let now = 1_000_000_000;
    const ledger = new ZapLedger({ storePath, now: () => now });
    await ledger.tryAcquire(key('r1'), undefined, request);
    now += ORPHANED_PROCESSING_AGE_MS;
    await ledger.adoptOrphanedProcessing(key('r1'));
    await ledger.markPaid(key('r1'), 'hash-1');
    await expect(ledger.get(key('r1'))).resolves.toMatchObject({
      state: 'paid',
      paymentHash: 'hash-1',
    });
  });

  test('the startup log counts a processing record with a request as one a resubmit can re-ask', async () => {
    const storePath = newStorePath();
    await new ZapLedger({ storePath }).tryAcquire(
      key('r1'),
      undefined,
      request,
    );
    await new ZapLedger({ storePath }).tryAcquire(key('r2'));
    const log = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    new ZapLedger({ storePath });
    expect(log.mock.calls[0][0]).toContain('holds 1 `processing`');
    expect(log.mock.calls[0][0]).toContain(
      '1 `unknown` or crash-left `processing` record(s)',
    );
  });

  test('the orphan age outlasts everything a live turn can spend on its record', () => {
    // The directory lookup (10 s), the payment request (25 s, counted twice
    // for margin) and the settle lock wait: about 11 minutes at worst.
    expect(ORPHANED_PROCESSING_AGE_MS).toBeGreaterThan(
      10_000 + 2 * 25_000 + DEFAULT_SETTLE_LOCK_TIMEOUT_MS,
    );
  });
});
