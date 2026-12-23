// zapLedger.reaskClaim.test.ts
//
// The claim that lets only one re-ask of an unknown zap run at a time, across
// bot processes sharing the ledger file
// (https://github.com/knowall-ai/zaplie-bot/issues/623).

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import {
  REASK_CLAIM_TTL_MS,
  REASK_WINDOW_MS,
  ZapLedger,
  zapKey,
} from './zapLedger';

const tempDirectories: string[] = [];

const newStorePath = (): string => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zaplie-claim-'));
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

const sender = 'a'.repeat(64);
const request = { amountSats: 21, memo: 'thanks', senderDigest: sender };

afterEach(() => {
  jest.restoreAllMocks();
  for (const directory of tempDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// An `unknown` zap with its request, recorded at `at`.
const unknownZap = async (
  storePath: string,
  at: number,
  entryKey = key('r1'),
) => {
  const ledger = new ZapLedger({ storePath, now: () => at });
  await ledger.tryAcquire(entryKey);
  await ledger.markUnknown(entryKey, request);
};

describe('ZapLedger re-ask claim', () => {
  const at = 1_000_000_000;

  test('two ledger users on one ledger file: only one claims the re-ask', async () => {
    const storePath = newStorePath();
    await unknownZap(storePath, at);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const first = new ZapLedger({ storePath });
    const second = new ZapLedger({ storePath });

    const claims = await Promise.all([
      first.claimReask(key('r1'), sender, at + 1000),
      second.claimReask(key('r1'), sender, at + 1000),
    ]);

    expect(claims.filter(claim => claim !== undefined)).toEqual([request]);
    expect(claims.filter(claim => claim === undefined)).toHaveLength(1);
  });

  test('a released claim can be taken again, by any process', async () => {
    const storePath = newStorePath();
    await unknownZap(storePath, at);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    // Both clocks at the claim's time: the release's write prunes expired
    // claims, so on the real clock it would drop this one whether or not
    // the release removed it.
    const first = new ZapLedger({ storePath, now: () => at + 2 });
    const second = new ZapLedger({ storePath, now: () => at + 2 });

    await expect(first.claimReask(key('r1'), sender, at + 1)).resolves.toEqual(
      request,
    );
    await expect(
      second.claimReask(key('r1'), sender, at + 2),
    ).resolves.toBeUndefined();
    await first.releaseReaskClaim(key('r1'));
    await expect(second.claimReask(key('r1'), sender, at + 3)).resolves.toEqual(
      request,
    );
  });

  test('a claim a crashed process left is taken over once it is older than the claim TTL', async () => {
    const storePath = newStorePath();
    await unknownZap(storePath, at);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const crashed = new ZapLedger({ storePath });
    await crashed.claimReask(key('r1'), sender, at + 1);

    const next = new ZapLedger({ storePath });
    await expect(
      next.claimReask(key('r1'), sender, at + REASK_CLAIM_TTL_MS),
    ).resolves.toBeUndefined();
    await expect(
      next.claimReask(key('r1'), sender, at + 2 + REASK_CLAIM_TTL_MS),
    ).resolves.toEqual(request);
  });

  test('only an unknown entry of this sender, with its request, inside the window is claimed', async () => {
    const storePath = newStorePath();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const ledger = new ZapLedger({ storePath, now: () => at });
    // r1: unknown with its request; r2: unknown without one; r3: processing,
    // with its request (only adoption makes it re-askable); r4: paid; r5: no
    // record at all.
    await unknownZap(storePath, at);
    await ledger.tryAcquire(key('r2'));
    await ledger.markUnknown(key('r2'));
    await ledger.tryAcquire(key('r3'), undefined, request);
    await ledger.tryAcquire(key('r4'));
    await ledger.markPaid(key('r4'), 'hash-4');

    await expect(
      ledger.claimReask(key('r1'), 'b'.repeat(64), at + 1),
    ).resolves.toBeUndefined();
    await expect(
      ledger.claimReask(key('r1'), sender, at + REASK_WINDOW_MS + 1),
    ).resolves.toBeUndefined();
    for (const other of ['r2', 'r3', 'r4', 'r5']) {
      await expect(
        ledger.claimReask(key(other), sender, at + 1),
      ).resolves.toBeUndefined();
    }
    // None of those refusals left a claim behind.
    await expect(ledger.claimReask(key('r1'), sender, at + 1)).resolves.toEqual(
      request,
    );
  });

  test('claims live beside the ledger, never in its records', async () => {
    const storePath = newStorePath();
    await unknownZap(storePath, at);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const ledger = new ZapLedger({ storePath });
    const before = fs.readFileSync(storePath, 'utf8');
    await ledger.claimReask(key('r1'), sender, at + 1);
    expect(fs.readFileSync(storePath, 'utf8')).toBe(before);
    await ledger.releaseReaskClaim(key('r1'));
    expect(fs.readFileSync(storePath, 'utf8')).toBe(before);
  });
});
