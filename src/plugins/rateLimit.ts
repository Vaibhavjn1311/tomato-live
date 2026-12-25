import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppConfig } from '../config';
import { Errors } from '../errors';
import { verifyJwt } from '../modules/auth/jwt';

declare module 'fastify' {
  interface FastifyContextConfig {
    rateLimitBucket?: 'default' | 'location' | 'support';
  }
}

interface BucketEntry {
  timestamps: number[];
}

/**
 * Bonus: Sliding-window rate limiter with per-route buckets.
 * Keys by authenticated user ID when available, otherwise client IP.
 * Returns 429 Too Many Requests with Retry-After and X-RateLimit-* headers.
 */
export function registerRateLimitPlugin(app: FastifyInstance, config: AppConfig): void {
  if (!config.rateLimitEnabled) return;

  const buckets = new Map<string, BucketEntry>();
  const windowMs = config.rateLimitWindowMs;

  const cleanup = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [key, entry] of buckets.entries()) {
      while (entry.timestamps.length > 0 && entry.timestamps[0] <= cutoff) {
        entry.timestamps.shift();
      }
      if (entry.timestamps.length === 0) {
        buckets.delete(key);
      }
    }
  }, windowMs);
  cleanup.unref();

  app.addHook('onClose', async () => {
    clearInterval(cleanup);
  });

  app.addHook('onRequest', async (req: FastifyRequest, reply) => {
    const urlPath = req.url.split('?')[0];
    if (
      urlPath === '/' ||
      urlPath === '/styles.css' ||
      urlPath === '/app.js' ||
      urlPath === '/favicon.ico' ||
      urlPath === '/health' ||
      urlPath.startsWith('/docs')
    ) {
      return;
    }

    const bucketType = req.routeOptions?.config?.rateLimitBucket ?? 'default';
    const max =
      bucketType === 'location'
        ? config.rateLimitLocationMax
        : bucketType === 'support'
          ? config.rateLimitSupportMax
          : config.rateLimitDefaultMax;

    const authHeader = req.headers.authorization;
    let userSub: string | undefined;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      const verified = verifyJwt(authHeader.slice(7).trim(), config.jwtSecret);
      if (verified) userSub = verified.sub;
    }
    const identity = userSub ?? req.ip ?? 'unknown';
    const key = `${bucketType}:${identity}`;
    const now = Date.now();
    const cutoff = now - windowMs;

    let entry = buckets.get(key);
    if (!entry) {
      entry = { timestamps: [] };
      buckets.set(key, entry);
    }

    while (entry.timestamps.length > 0 && entry.timestamps[0] <= cutoff) {
      entry.timestamps.shift();
    }

    const remaining = Math.max(0, max - entry.timestamps.length - 1);
    reply.header('X-RateLimit-Limit', String(max));
    reply.header('X-RateLimit-Remaining', String(remaining));

    if (entry.timestamps.length >= max) {
      const oldest = entry.timestamps[0];
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      reply.header('Retry-After', String(retryAfterSec));
      throw Errors.tooManyRequests(
        `Rate limit exceeded for '${bucketType}' bucket (${max} requests per ${Math.round(windowMs / 1000)}s). Retry after ${retryAfterSec}s.`,
        { bucket: bucketType, limit: max, retry_after_seconds: retryAfterSec }
      );
    }

    entry.timestamps.push(now);
  });
}
