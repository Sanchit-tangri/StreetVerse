import { Request } from 'express';
import { ManagedRedisClient, convertRedisCommandError, ensureRedisReady } from '../db/redis';
import { sanitizeErrorForLog } from '../utils/infraErrors';

/**
 * Rate limiter for Buyer order payment creation & verification.
 * Uses a Redis fixed window when Redis is ready, and falls back to a bounded in-memory
 * sliding window in test/dev so abuse safeguards remain active during Redis outages.
 */

export const ORDER_PAYMENT_CREATE_LIMIT_PER_WINDOW = 10;
export const ORDER_PAYMENT_VERIFY_LIMIT_PER_WINDOW = 20;
export const ORDER_PAYMENT_WINDOW_SECONDS = 300; // 5 minutes

export interface OrderPaymentRateLimitCheck {
  allowed: boolean;
  retryAfterSeconds: number;
}

const memoryWindows = new Map<string, { count: number; resetAtMs: number }>();

const INCR_EXPIRE_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 or redis.call('TTL', KEYS[1]) < 1 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
end
local ttl = redis.call('TTL', KEYS[1])
return {current, ttl}
`;

export function extractPaymentClientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  const first = Array.isArray(fwd) ? fwd[0] : typeof fwd === 'string' ? fwd.split(',')[0] : '';
  return (first || req.ip || 'unknown').trim().slice(0, 64);
}

export async function checkAndConsumeOrderPaymentRateLimit(
  redisClient: Partial<ManagedRedisClient> | null | undefined,
  params: {
    action: 'create' | 'verify';
    buyerId: string;
    orderId: string;
    maxAttempts?: number;
    windowSeconds?: number;
  }
): Promise<OrderPaymentRateLimitCheck> {
  const maxAttempts =
    params.maxAttempts ??
    (params.action === 'create'
      ? ORDER_PAYMENT_CREATE_LIMIT_PER_WINDOW
      : ORDER_PAYMENT_VERIFY_LIMIT_PER_WINDOW);
  const windowSeconds = params.windowSeconds ?? ORDER_PAYMENT_WINDOW_SECONDS;
  const key = `sv:order_pay_rl:${params.action}:${params.buyerId}:${params.orderId}`;

  if (redisClient && typeof (redisClient as ManagedRedisClient).eval === 'function') {
    try {
      await ensureRedisReady(redisClient as ManagedRedisClient);
      const res = (await (redisClient as ManagedRedisClient).eval(
        INCR_EXPIRE_LUA,
        1,
        key,
        String(windowSeconds)
      )) as [number, number];
      const count = Number(res?.[0] ?? 1);
      const ttl = Math.max(1, Number(res?.[1] ?? windowSeconds));
      if (count > maxAttempts) {
        return { allowed: false, retryAfterSeconds: ttl };
      }
      return { allowed: true, retryAfterSeconds: 0 };
    } catch (err) {
      const converted = convertRedisCommandError(err, 'order payment rate limit');
      console.warn(`[OrderPaymentRateLimit] Redis fallback (${sanitizeErrorForLog(converted)})`);
    }
  }

  const now = Date.now();
  const entry = memoryWindows.get(key);
  if (!entry || entry.resetAtMs <= now) {
    memoryWindows.set(key, { count: 1, resetAtMs: now + windowSeconds * 1000 });
    return { allowed: true, retryAfterSeconds: 0 };
  }
  entry.count += 1;
  if (entry.count > maxAttempts) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAtMs - now) / 1000))
    };
  }
  return { allowed: true, retryAfterSeconds: 0 };
}
