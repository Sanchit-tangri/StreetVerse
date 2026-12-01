import { Response, Router } from 'express';
import { StrictPgPool } from '../db/postgres';
import { ManagedRedisClient } from '../db/redis';
import { GatewayConfig } from '../config/env';
import { AuthenticatedRequest, requireSellerJwt, requireStoreMembership } from '../middleware/authJwt';
import { classifyHttpError } from '../utils/infraErrors';
import { createRazorpayClient, RazorpayClient } from '../services/razorpayClient';
import { checkAndConsumeBillingRateLimit } from '../services/subscriptionRateLimit';
import {
  cancelStoreSubscription,
  createStoreSubscription,
  getStoreSubscriptionOverview,
  SubscriptionDomainError
} from '../services/subscriptions';

function handleSellerBillingError(res: Response, err: unknown) {
  if (err instanceof SubscriptionDomainError) {
    return res.status(err.status).json({
      error: err.message,
      code: err.code,
      ...(err.details ? { details: err.details } : {})
    });
  }
  const pgErr = err as { code?: string };
  if (pgErr?.code === '23505') {
    return res.status(409).json({
      error: 'Store already has an active or pending subscription attempt.',
      code: 'SUBSCRIPTION_ALREADY_EXISTS'
    });
  }
  const mapped = classifyHttpError(err, { treatInvalidInputAs400: true });
  return res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
}

export function createSellerBillingRouter(
  pool: StrictPgPool,
  config: GatewayConfig,
  redisClient: Partial<ManagedRedisClient> | null,
  razorpayClient?: RazorpayClient
): Router {
  const router = Router({ mergeParams: true });
  const client = razorpayClient ?? createRazorpayClient(config);

  router.use(requireSellerJwt(config));

  // Strictly OWNER-only billing access verified against Merchant DB memberships
  const requireStoreOwner = requireStoreMembership(pool, {
    allowedRoles: ['OWNER'],
    getStoreId: (req) => req.params.storeId
  });

  // GET /api/v1/seller/stores/:storeId/billing
  router.get('/', requireStoreOwner, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const overview = await getStoreSubscriptionOverview(pool, config, req.storeAccess!.storeId);
      return res.json({ success: true, ...overview });
    } catch (err) {
      return handleSellerBillingError(res, err);
    }
  });

  // POST /api/v1/seller/stores/:storeId/billing/subscriptions
  router.post('/subscriptions', requireStoreOwner, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const rl = await checkAndConsumeBillingRateLimit(redisClient, {
        action: 'create',
        storeId: req.storeAccess!.storeId,
        sellerAccountId: req.auth!.sub
      });
      if (!rl.allowed) {
        res.setHeader('Retry-After', String(rl.retryAfterSeconds));
        return res.status(429).json({
          error: 'Too many subscription creation attempts. Please wait before trying again.',
          code: 'BILLING_RATE_LIMITED',
          retryAfterSeconds: rl.retryAfterSeconds
        });
      }

      const body = (req.body || {}) as { planId?: unknown; idempotencyKey?: unknown };
      const headerIdem = req.headers['idempotency-key'];
      const idempotencyKey =
        typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
          ? body.idempotencyKey.trim()
          : typeof headerIdem === 'string' && headerIdem.trim()
            ? headerIdem.trim()
            : null;

      const result = await createStoreSubscription(pool, config, client, {
        storeId: req.storeAccess!.storeId,
        sellerAccountId: req.auth!.sub,
        planId: String(body.planId || '').trim(),
        idempotencyKey
      });
      return res.status(result.idempotentReplay ? 200 : 201).json({
        success: true,
        ...result
      });
    } catch (err) {
      return handleSellerBillingError(res, err);
    }
  });

  // POST /api/v1/seller/stores/:storeId/billing/subscriptions/:subscriptionId/cancel
  router.post(
    '/subscriptions/:subscriptionId/cancel',
    requireStoreOwner,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const rl = await checkAndConsumeBillingRateLimit(redisClient, {
          action: 'cancel',
          storeId: req.storeAccess!.storeId,
          sellerAccountId: req.auth!.sub
        });
        if (!rl.allowed) {
          res.setHeader('Retry-After', String(rl.retryAfterSeconds));
          return res.status(429).json({
            error: 'Too many subscription cancellation attempts. Please wait before trying again.',
            code: 'BILLING_RATE_LIMITED',
            retryAfterSeconds: rl.retryAfterSeconds
          });
        }

        const body = (req.body || {}) as { cancelAtCycleEnd?: unknown };
        const subscription = await cancelStoreSubscription(pool, config, client, {
          storeId: req.storeAccess!.storeId,
          sellerAccountId: req.auth!.sub,
          subscriptionId: String(req.params.subscriptionId || '').trim(),
          cancelAtCycleEnd: body.cancelAtCycleEnd === true
        });
        return res.json({ success: true, subscription });
      } catch (err) {
        return handleSellerBillingError(res, err);
      }
    }
  );

  return router;
}
