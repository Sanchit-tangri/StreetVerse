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
  SubscriptionDomainError,
  verifyStoreSubscriptionCheckout
} from '../services/subscriptions';
import {
  getSellerPayoutOverview,
  SettlementDomainError,
  submitSellerRouteOnboarding,
  syncSellerRouteAccountStatus
} from '../services/marketplaceSettlement';

function handleSellerBillingError(res: Response, err: unknown) {
  if (err instanceof SubscriptionDomainError || err instanceof SettlementDomainError) {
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

  // POST /api/v1/seller/stores/:storeId/billing/subscriptions/:subscriptionId/verify
  router.post(
    '/subscriptions/:subscriptionId/verify',
    requireStoreOwner,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const rl = await checkAndConsumeBillingRateLimit(redisClient, {
          action: 'verify',
          storeId: req.storeAccess!.storeId,
          sellerAccountId: req.auth!.sub
        });
        if (!rl.allowed) {
          res.setHeader('Retry-After', String(rl.retryAfterSeconds));
          return res.status(429).json({
            error: 'Too many subscription verification attempts. Please wait before trying again.',
            code: 'BILLING_RATE_LIMITED',
            retryAfterSeconds: rl.retryAfterSeconds
          });
        }

        const body = (req.body || {}) as Record<string, unknown>;
        const result = await verifyStoreSubscriptionCheckout(pool, config, client, {
          storeId: req.storeAccess!.storeId,
          subscriptionId: String(req.params.subscriptionId || '').trim(),
          razorpaySubscriptionId:
            typeof body.razorpaySubscriptionId === 'string' ? body.razorpaySubscriptionId : '',
          razorpayPaymentId: typeof body.razorpayPaymentId === 'string' ? body.razorpayPaymentId : '',
          razorpaySignature: typeof body.razorpaySignature === 'string' ? body.razorpaySignature : ''
        });
        return res.json({ success: true, ...result });
      } catch (err) {
        return handleSellerBillingError(res, err);
      }
    }
  );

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

  // GET /api/v1/seller/stores/:storeId/billing/payouts
  // OWNER-only Razorpay Route linked-account status & marketplace settlement ledger
  router.get('/payouts', requireStoreOwner, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const overview = await getSellerPayoutOverview(pool, config, req.storeAccess!.storeId);
      return res.json({ success: true, ...overview });
    } catch (err) {
      return handleSellerBillingError(res, err);
    }
  });

  // POST /api/v1/seller/stores/:storeId/billing/payouts/onboarding
  router.post('/payouts/onboarding', requireStoreOwner, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const payoutAccount = await submitSellerRouteOnboarding(pool, config, client, {
        storeId: req.storeAccess!.storeId,
        sellerAccountId: req.auth!.sub,
        body: (req.body || {}) as Record<string, unknown>
      });
      return res.status(200).json({ success: true, payoutAccount });
    } catch (err) {
      return handleSellerBillingError(res, err);
    }
  });

  // POST /api/v1/seller/stores/:storeId/billing/payouts/sync
  router.post('/payouts/sync', requireStoreOwner, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const payoutAccount = await syncSellerRouteAccountStatus(pool, config, client, {
        storeId: req.storeAccess!.storeId
      });
      return res.json({ success: true, payoutAccount });
    } catch (err) {
      return handleSellerBillingError(res, err);
    }
  });

  return router;
}
