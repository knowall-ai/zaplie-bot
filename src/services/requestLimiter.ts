import { positiveIntFromEnv } from './envNumbers';

/** Requests one client may make in a window when `REWARDS_RATE_LIMIT` is unset. */
export const DEFAULT_REWARDS_RATE_LIMIT = 120;
/** The window, in milliseconds. */
export const REWARDS_RATE_WINDOW_MS = 60_000;
/** Clients remembered at once; when full, a new client waits for a free place. */
export const MAX_TRACKED_CLIENTS = 10_000;

/**
 * Requests per minute from `REWARDS_RATE_LIMIT`. A malformed value throws: a
 * typo must not silently switch the limit off.
 */
export const rewardsRateLimit = (): number =>
  positiveIntFromEnv('REWARDS_RATE_LIMIT', DEFAULT_REWARDS_RATE_LIMIT);

/**
 * The client an address belongs to. Azure App Service writes `ip:port` in
 * X-Forwarded-For, with a new port per connection, so the port is dropped. An
 * IPv6 client is counted by its /64, the smallest block one customer gets.
 */
export const clientKey = (address: string | undefined): string => {
  const raw = (address ?? '').trim().toLowerCase();
  const ip = raw
    .replace(/^\[([^\]]+)\](?::\d+)?$/, '$1')
    .replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, '$1')
    .replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/, '$1');
  if (!ip.includes(':')) {
    return ip || 'unknown';
  }
  const [head, tail] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups =
    tail === undefined
      ? left
      : [
          ...left,
          ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill(
            '0',
          ),
          ...right,
        ];
  return `${groups
    .slice(0, 4)
    .map(group => group.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
};

export interface RequestLimiter {
  /** Counts one request. Null when allowed, else whole seconds to wait. */
  hit: (client: string) => number | null;
}

/**
 * A fixed-window counter per client, kept in memory: a restart clears it.
 * It limits load, not guessing: the API key does that.
 */
export const createRequestLimiter = ({
  limit,
  windowMs = REWARDS_RATE_WINDOW_MS,
  maxClients = MAX_TRACKED_CLIENTS,
  now = Date.now,
}: {
  limit: number;
  windowMs?: number;
  maxClients?: number;
  now?: () => number;
}): RequestLimiter => {
  for (const [name, value] of Object.entries({ limit, windowMs, maxClients })) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error(`${name} must be a positive integer`);
    }
  }
  // Insertion order is start order, so the first entry is the oldest window.
  const windows = new Map<string, { start: number; count: number }>();
  return {
    hit: client => {
      const at = now();
      const current = windows.get(client);
      if (current && at - current.start < windowMs && at >= current.start) {
        current.count += 1;
        return current.count <= limit
          ? null
          : Math.max(1, Math.ceil((current.start + windowMs - at) / 1000));
      }
      windows.delete(client);
      if (windows.size >= maxClients) {
        for (const [other, { start }] of windows) {
          if (at - start >= windowMs || at < start) {
            windows.delete(other);
          }
        }
      }
      if (windows.size >= maxClients) {
        // Every window still counts: dropping one would give its client a
        // fresh allowance, so the new client waits for the oldest to end.
        const [oldest] = windows.values();
        return Math.max(1, Math.ceil((oldest.start + windowMs - at) / 1000));
      }
      windows.set(client, { start: at, count: 1 });
      return null;
    },
  };
};
