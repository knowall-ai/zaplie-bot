import { Response, Router } from 'express';
import { createHash, timingSafeEqual } from 'crypto';
import { getWebhookKeyHashes } from './services/fetchWebhookKeys';
import {
  clientKey,
  createRequestLimiter,
  RequestLimiter,
  rewardsRateLimit,
} from './services/requestLimiter';
import { RewardError } from './services/rewardsService';
import {
  IDEMPOTENCY_KEY_PATTERN,
  processReward,
  ProcessRewardDeps,
  ProcessRewardResult,
} from './services/processReward';

/**
 * True if the presented key matches `REWARDS_API_KEY` or the hash of any
 * active portal-managed key (created and revoked by admins in Automations).
 *
 * @throws RewardError 503 when no key is configured anywhere
 */
export const isAuthorizedRewardKey = async (
  providedKey: string,
): Promise<boolean> => {
  const envKey = process.env.REWARDS_API_KEY;
  if (envKey) {
    // Buffers, not strings: timingSafeEqual throws on byte-length mismatch.
    const provided = Buffer.from(providedKey);
    const expected = Buffer.from(envKey);
    if (
      provided.length === expected.length &&
      timingSafeEqual(provided, expected)
    ) {
      return true;
    }
  }
  const hashes = await getWebhookKeyHashes();
  if (!envKey && hashes.length === 0) {
    throw new RewardError(
      'rewards endpoint disabled: no API keys configured',
      503,
    );
  }
  const providedHash = createHash('sha256').update(providedKey).digest('hex');
  return hashes.includes(providedHash);
};

/** Shortest `REWARDS_API_KEY` that start-up accepts without a warning. */
export const MIN_REWARDS_API_KEY_LENGTH = 32;

/**
 * The start-up warning for a `REWARDS_API_KEY` too short to be a generated
 * key, or null when it is unset or long enough. Never includes the value. A
 * short key still works: refusing it would stop callers already using it.
 */
export const weakRewardsApiKeyWarning = (
  key: string | undefined,
): string | null => {
  if (!key || key.length >= MIN_REWARDS_API_KEY_LENGTH) {
    return null;
  }
  return (
    `REWARDS_API_KEY is shorter than ${MIN_REWARDS_API_KEY_LENGTH} characters: ` +
    'replace it with a generated key (openssl rand -hex 32) and update every caller.'
  );
};

export interface RewardsRouteDeps extends ProcessRewardDeps {
  isAuthorizedRewardKey?: (providedKey: string) => Promise<boolean>;
  limiter?: RequestLimiter;
}

/**
 * Sends a processReward result. A replay carries `Idempotency-Replayed: true`.
 */
export const sendRewardResult = (
  res: Response,
  result: ProcessRewardResult,
): void => {
  if (result.replayed) {
    res.set('Idempotency-Replayed', 'true');
  }
  res.status(result.status).json(result.body);
};

/**
 * Router for `POST /api/v1/rewards`, the deterministic automation path: no
 * LLM can trigger a payment here. Every request needs an `Idempotency-Key`,
 * claimed in the reward ledger before anything is paid, so a repeat replays
 * the first result instead of paying again.
 *
 * Each client gets `REWARDS_RATE_LIMIT` requests a minute. The check comes
 * first, before the key lookup and before the ledger: a 429 claims nothing
 * and pays nothing, so the caller repeats it later with the same key.
 *
 * @param deps the ledger, plus optional stand-ins for the reward services
 *   (tests only; each defaults to the real module)
 */
export const createRewardsRouter = (deps: RewardsRouteDeps): Router => {
  const {
    isAuthorizedRewardKey: isAuthorized = isAuthorizedRewardKey,
    limiter = createRequestLimiter({ limit: rewardsRateLimit() }),
  } = deps;
  const router = Router();

  router.post('/api/v1/rewards', async (req, res) => {
    const retryAfter = limiter.hit(clientKey(req.ip));
    if (retryAfter !== null) {
      res.set('Retry-After', String(retryAfter));
      res.status(429).json({
        error:
          'too many requests: this one was not processed, repeat it later with the same Idempotency-Key',
      });
      return;
    }
    try {
      if (!(await isAuthorized(req.header('x-api-key') ?? ''))) {
        res.status(401).json({ error: 'invalid API key' });
        return;
      }
    } catch (error) {
      if (error instanceof RewardError) {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      console.error('rewards key validation failed:', error);
      res.status(503).json({ error: 'rewards endpoint unavailable' });
      return;
    }

    // Required rather than derived from the body: only the caller knows what
    // makes two deliveries the same (for a merged PR,
    // `github:pull_request:<pull_request.id>:merged`, the key the signed
    // webhook uses too), and two genuine identical rewards must still both pay.
    const idempotencyKey = req.header('idempotency-key');
    if (!idempotencyKey) {
      res.status(400).json({ error: 'Idempotency-Key header is required' });
      return;
    }
    if (!IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
      res.status(400).json({ error: 'Idempotency-Key header is invalid' });
      return;
    }

    sendRewardResult(
      res,
      await processReward(deps, { idempotencyKey, body: req.body }),
    );
  });

  return router;
};
