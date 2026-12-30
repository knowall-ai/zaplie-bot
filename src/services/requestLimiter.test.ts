import { afterEach, describe, expect, test } from '@jest/globals';
import {
  clientKey,
  createRequestLimiter,
  DEFAULT_REWARDS_RATE_LIMIT,
  rewardsRateLimit,
} from './requestLimiter';

describe('rewardsRateLimit', () => {
  const saved = process.env.REWARDS_RATE_LIMIT;
  afterEach(() => {
    if (saved === undefined) delete process.env.REWARDS_RATE_LIMIT;
    else process.env.REWARDS_RATE_LIMIT = saved;
  });

  test('is the default when unset, else the configured number', () => {
    delete process.env.REWARDS_RATE_LIMIT;
    expect(rewardsRateLimit()).toBe(DEFAULT_REWARDS_RATE_LIMIT);
    process.env.REWARDS_RATE_LIMIT = '5';
    expect(rewardsRateLimit()).toBe(5);
  });

  test('a malformed value throws instead of switching the limit off', () => {
    process.env.REWARDS_RATE_LIMIT = '0';
    expect(() => rewardsRateLimit()).toThrow(/REWARDS_RATE_LIMIT/);
  });
});

describe('clientKey', () => {
  test.each([
    ['203.0.113.7:51234', '203.0.113.7'],
    ['203.0.113.7', '203.0.113.7'],
    ['::ffff:203.0.113.7', '203.0.113.7'],
    ['[2001:db8:1:2::9]:443', '2001:db8:1:2::/64'],
    ['2001:0DB8:0001:0002:aaaa:bbbb:cccc:dddd', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
    [undefined, 'unknown'],
  ])('%s is counted as %s', (address, expected) => {
    expect(clientKey(address)).toBe(expected);
  });
});

describe('createRequestLimiter', () => {
  test('allows the limit, then says how long to wait, then starts again', () => {
    let at = 1_000;
    const limiter = createRequestLimiter({
      limit: 2,
      windowMs: 60_000,
      now: () => at,
    });
    expect(limiter.hit('a')).toBeNull();
    expect(limiter.hit('a')).toBeNull();
    at += 15_000;
    expect(limiter.hit('a')).toBe(45);
    expect(limiter.hit('b')).toBeNull();
    at += 45_000;
    expect(limiter.hit('a')).toBeNull();
  });

  test('a clock set back starts a new window instead of locking a client out', () => {
    let at = 100_000;
    const limiter = createRequestLimiter({ limit: 1, now: () => at });
    limiter.hit('a');
    expect(limiter.hit('a')).not.toBeNull();
    at = 0;
    expect(limiter.hit('a')).toBeNull();
  });

  test('when full, a new client waits and nobody gets a fresh allowance', () => {
    let at = 0;
    const limiter = createRequestLimiter({
      limit: 1,
      windowMs: 60_000,
      maxClients: 2,
      now: () => at,
    });
    limiter.hit('a');
    at = 20_000;
    limiter.hit('b');
    expect(limiter.hit('c')).toBe(40);
    expect(limiter.hit('a')).toBe(40);
    at = 60_000;
    expect(limiter.hit('c')).toBeNull();
    expect(limiter.hit('b')).toBe(20);
    expect(limiter.hit('a')).toBe(20);
  });

  test('refuses options that would leave clients without a limit', () => {
    for (const bad of [
      { limit: 0 },
      { limit: 1.5 },
      { limit: 1, windowMs: 0 },
      { limit: 1, maxClients: 0 },
    ]) {
      expect(() => createRequestLimiter(bad)).toThrow(/positive integer/);
    }
  });
});
