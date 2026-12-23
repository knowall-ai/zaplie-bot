// Exercises the production processZapRecipient used by the submitZaps loop,
// so a regression in the ledger transitions shows up here.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  expect,
  describe,
  test,
  jest,
  beforeEach,
  afterEach,
} from '@jest/globals';
import { ZapLedger, zapKey } from '../services/zapLedger';
import { PaymentOutcomeUnknownError } from './sendZapCommand';
import { validateZapSubmit } from './zapBudget';
import {
  getPendingRecipientIds,
  hasUncertainRecipientOutcome,
  normalizeRecipientIds,
  processZapRecipient,
  validateSelfZap,
  type ZapRecipient,
} from './zapRecipient';

const ENTRY_KEY = zapKey({
  tenantId: 'tenant-1',
  conversationId: 'conv-1',
  cardId: 'card-1',
  recipientId: 'alice',
  action: 'submitZaps',
});

const receiverOk = { displayName: 'Alice', canReceive: true };
const okPay = async () => ({ paymentHash: 'hash-1' });

const run = (
  ledger: ZapLedger,
  overrides: Partial<Parameters<typeof processZapRecipient>[0]> = {},
) =>
  processZapRecipient({
    ledger,
    entryKey: ENTRY_KEY,
    recipientId: 'alice',
    getReceiver: async () => receiverOk,
    pay: okPay,
    ...overrides,
  });

describe('processZapRecipient', () => {
  let ledger: ZapLedger;
  let dataDirectory: string;
  let storePath: string;
  beforeEach(() => {
    dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'zaplie-recipient-'));
    storePath = path.join(dataDirectory, 'ledger.json');
    ledger = new ZapLedger({ storePath });
  });
  afterEach(() => {
    fs.rmSync(dataDirectory, { recursive: true, force: true });
  });

  test('a confirmed payment records the hash', async () => {
    await expect(run(ledger)).resolves.toEqual({
      status: 'paid',
      label: 'Alice',
    });
    await expect(ledger.get(ENTRY_KEY)).resolves.toMatchObject({
      state: 'paid',
      paymentHash: 'hash-1',
    });
  });

  test('a slow turn whose zap a re-ask already recorded as paid reports nothing new', async () => {
    // The turn outlasted ORPHANED_PROCESSING_AGE_MS: a resubmit adopted its
    // record and the re-ask recorded the portal's answer (the same payment,
    // same key) before this turn got its own answer back.
    const request = {
      amountSats: 10,
      memo: 'thanks',
      senderDigest: 'a'.repeat(64),
    };
    const onPaid = jest.fn(async () => undefined);
    const outcome = await run(ledger, {
      request,
      onPaid,
      pay: async () => {
        const adopter = new ZapLedger({
          storePath,
          now: () => Date.now() + 60 * 60 * 1000,
        });
        await adopter.adoptOrphanedProcessing(ENTRY_KEY);
        await adopter.resolveUnknownPaid(ENTRY_KEY, 'hash-1');
        return { paymentHash: 'hash-1' };
      },
    });

    expect(outcome).toEqual({ status: 'skipped' });
    expect(onPaid).not.toHaveBeenCalled();
    await expect(ledger.get(ENTRY_KEY)).resolves.toMatchObject({
      state: 'paid',
      paymentHash: 'hash-1',
    });
  });

  test('a getReceiver failure frees the slot so a retry can pay', async () => {
    await expect(
      run(ledger, {
        getReceiver: async () => {
          throw new Error('LNbits unreachable');
        },
      }),
    ).rejects.toThrow('LNbits unreachable');

    await expect(ledger.get(ENTRY_KEY)).resolves.toBeUndefined();
    await expect(run(ledger)).resolves.toMatchObject({ status: 'paid' });
  });

  test('a null receiver frees the slot instead of throwing', async () => {
    await expect(
      run(ledger, { getReceiver: async () => null }),
    ).resolves.toEqual({
      status: 'failed',
      label: 'User ID: alice',
    });
    await expect(ledger.get(ENTRY_KEY)).resolves.toBeUndefined();
  });

  test('a recipient with no receive target frees the slot and says why', async () => {
    await expect(
      run(ledger, { getReceiver: async () => ({ displayName: 'Alice' }) }),
    ).resolves.toEqual({
      status: 'failed',
      label: 'Alice',
      reason: 'no-receive-target',
    });
    await expect(ledger.get(ENTRY_KEY)).resolves.toBeUndefined();
  });

  test('a recipient missing from the directory frees the slot', async () => {
    await expect(
      run(ledger, { getReceiver: async () => null }),
    ).resolves.toEqual({ status: 'failed', label: 'User ID: alice' });
    await expect(ledger.get(ENTRY_KEY)).resolves.toBeUndefined();
  });

  test('a forged self-zap is rejected before the payment call', async () => {
    const pay = jest.fn(okPay);

    await expect(
      run(ledger, {
        getReceiver: async () => ({ ...receiverOk, id: 'sender-1' }),
        validateReceiver: receiver =>
          validateSelfZap({ id: 'sender-1' }, receiver),
        pay,
      }),
    ).resolves.toEqual({
      status: 'failed',
      label: 'Alice',
      reason: 'self-zap',
    });

    expect(pay).not.toHaveBeenCalled();
    await expect(ledger.get(ENTRY_KEY)).resolves.toBeUndefined();
    expect(
      validateSelfZap(
        { aadObjectId: 'aad-sender' },
        { aadObjectId: 'aad-sender' },
      ),
    ).toBe('self-zap');
  });

  test('an unknown outcome keeps the original request with the entry', async () => {
    const request = {
      amountSats: 21,
      memo: 'thanks',
      senderDigest: 'd'.repeat(64),
    };
    await expect(
      run(ledger, {
        request,
        pay: async () => {
          throw new PaymentOutcomeUnknownError('no answer');
        },
      }),
    ).resolves.toMatchObject({ status: 'needs-checking' });
    await expect(ledger.get(ENTRY_KEY)).resolves.toEqual({
      state: 'unknown',
      at: expect.any(Number),
      request,
    });
  });

  test('an insufficient balance frees the slot so a retry can pay', async () => {
    await expect(
      run(ledger, {
        pay: async () => {
          throw new Error('You cannot send more than your available balance.');
        },
      }),
    ).resolves.toMatchObject({ status: 'failed' });

    await expect(ledger.get(ENTRY_KEY)).resolves.toBeUndefined();
    await expect(run(ledger)).resolves.toMatchObject({ status: 'paid' });
  });

  test('an ambiguous payment failure is kept as unknown and never retried', async () => {
    await expect(
      run(ledger, {
        pay: async () => {
          throw new PaymentOutcomeUnknownError(
            'LNbits timed out after sending',
          );
        },
      }),
    ).resolves.toMatchObject({ status: 'needs-checking' });

    await expect(ledger.get(ENTRY_KEY)).resolves.toMatchObject({
      state: 'unknown',
    });
    await expect(
      hasUncertainRecipientOutcome(ledger, ['alice'], () => ENTRY_KEY),
    ).resolves.toBe(true);

    const retryPay = jest.fn(okPay);
    await expect(run(ledger, { pay: retryPay })).resolves.toEqual({
      status: 'skipped',
    });
    expect(retryPay).not.toHaveBeenCalled();
  });

  test('a duplicated submit pays nobody', async () => {
    await run(ledger);

    const secondPay = jest.fn(okPay);
    await expect(run(ledger, { pay: secondPay })).resolves.toEqual({
      status: 'skipped',
    });
    expect(secondPay).not.toHaveBeenCalled();
  });

  test('a paid duplicate after restart never calls the payment dependency', async () => {
    await run(ledger);
    const afterRestart = new ZapLedger({ storePath });
    const secondPay = jest.fn(okPay);

    await expect(run(afterRestart, { pay: secondPay })).resolves.toEqual({
      status: 'skipped',
    });

    expect(secondPay).not.toHaveBeenCalled();
    await expect(afterRestart.get(ENTRY_KEY)).resolves.toMatchObject({
      state: 'paid',
      paymentHash: 'hash-1',
    });
  });

  test('a partial retry budgets only recipients that are still pending', async () => {
    await run(ledger);
    const entryKey = (recipientId: string) =>
      zapKey({
        tenantId: 'tenant-1',
        conversationId: 'conv-1',
        cardId: 'card-1',
        recipientId,
        action: 'submitZaps',
      });

    const pending = await getPendingRecipientIds(
      ledger,
      ['alice', 'bob'],
      entryKey,
    );

    expect(pending).toEqual(['bob']);
    expect(validateZapSubmit('100', pending.length, 100, 'Sats')).toBe(100);

    const retryPay = jest.fn(async () => ({ paymentHash: 'hash-bob' }));
    for (const recipientId of pending) {
      await processZapRecipient({
        ledger,
        entryKey: entryKey(recipientId),
        recipientId,
        getReceiver: async () => ({
          displayName: 'Bob',
          canReceive: true,
        }),
        pay: retryPay,
      });
    }

    expect(retryPay).toHaveBeenCalledTimes(1);
    await expect(ledger.get(entryKey('alice'))).resolves.toMatchObject({
      paymentHash: 'hash-1',
    });
    await expect(ledger.get(entryKey('bob'))).resolves.toMatchObject({
      paymentHash: 'hash-bob',
    });
  });

  test('normalizes and de-duplicates untrusted card recipient ids', () => {
    expect(normalizeRecipientIds([' alice ', 'alice', '', 42, 'bob'])).toEqual([
      'alice',
      'bob',
    ]);
    expect(normalizeRecipientIds('alice, bob,alice')).toEqual(['alice', 'bob']);
    expect(normalizeRecipientIds({ recipient: 'alice' })).toEqual([]);
  });

  test('two spellings of one Entra id are one recipient, in lower case', () => {
    expect(
      normalizeRecipientIds([
        '0F8FAD5B-D9CB-469F-A165-70867728950E',
        '0f8fad5b-d9cb-469f-a165-70867728950e',
      ]),
    ).toEqual(['0f8fad5b-d9cb-469f-a165-70867728950e']);
  });

  test('drops recipient ids that are not plain LNbits ids (#441)', () => {
    expect(
      normalizeRecipientIds([
        '0123abcd4567ef89',
        '../../../../api/v1/wallet?',
        'a/b',
        'x?all_wallets=true',
        '..%2F..%2Fapi',
        'with space',
        'a'.repeat(129),
        'user_1-ok',
      ]),
    ).toEqual(['0123abcd4567ef89', 'user_1-ok']);
    expect(normalizeRecipientIds('alice,../../x?,bob')).toEqual([
      'alice',
      'bob',
    ]);
  });

  test('a card update failure after payment does not re-enable the payment', async () => {
    await run(ledger);

    // updateActivity throwing is handled outside this function; the entry must
    // survive a release attempt untouched.
    await ledger.releaseIfProcessing(ENTRY_KEY);

    const secondPay = jest.fn(okPay);
    await expect(run(ledger, { pay: secondPay })).resolves.toEqual({
      status: 'skipped',
    });
    expect(secondPay).not.toHaveBeenCalled();
    await expect(ledger.get(ENTRY_KEY)).resolves.toMatchObject({
      paymentHash: 'hash-1',
    });
  });
});

describe('processZapRecipient onPaid', () => {
  let ledger: ZapLedger;
  let dataDirectory: string;
  beforeEach(() => {
    dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'zaplie-onpaid-'));
    ledger = new ZapLedger({
      storePath: path.join(dataDirectory, 'ledger.json'),
    });
  });
  afterEach(() => {
    fs.rmSync(dataDirectory, { recursive: true, force: true });
  });

  test('runs with the receiver only after the payment is recorded as paid', async () => {
    const seen: { receiver: ZapRecipient; recorded: unknown }[] = [];
    const onPaid = jest.fn(async (receiver: ZapRecipient) => {
      seen.push({ receiver, recorded: await ledger.get(ENTRY_KEY) });
    });

    await expect(run(ledger, { onPaid })).resolves.toEqual({
      status: 'paid',
      label: 'Alice',
    });

    expect(onPaid).toHaveBeenCalledTimes(1);
    expect(seen[0].receiver).toBe(receiverOk);
    expect(seen[0].recorded).toMatchObject({
      state: 'paid',
      paymentHash: 'hash-1',
    });
  });

  test('an onPaid failure is logged and the outcome and the record stay paid', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      run(ledger, {
        onPaid: async () => {
          throw new Error('Teams is down');
        },
      }),
    ).resolves.toEqual({ status: 'paid', label: 'Alice' });

    await expect(ledger.get(ENTRY_KEY)).resolves.toMatchObject({
      paymentHash: 'hash-1',
    });
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('alice'),
      expect.any(Error),
    );
    error.mockRestore();
  });

  test('never runs for a failed, unknown or skipped recipient', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const onPaid = jest.fn(async () => undefined);

    await run(ledger, {
      onPaid,
      pay: async () => {
        throw new Error('before payment');
      },
    });
    await run(ledger, {
      onPaid,
      pay: async () => {
        throw new PaymentOutcomeUnknownError('lost');
      },
    });
    await run(ledger, { onPaid });

    expect(onPaid).not.toHaveBeenCalled();
  });
});
