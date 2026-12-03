import { Response, Router } from 'express';
import { StrictPgPool } from '../db/postgres';
import { GatewayConfig } from '../config/env';
import { AuthenticatedRequest, requireBuyerJwt } from '../middleware/authJwt';
import { classifyHttpError } from '../utils/infraErrors';
import {
  acknowledgeCartPriceChanges,
  CartDomainError,
  checkoutPreview,
  clearCart,
  getCartWithItems,
  removeCartItem,
  upsertCartItem
} from '../services/cart';
import {
  cancelBuyerOrder,
  getOrderDetail,
  listBuyerOrders,
  OrderDomainError,
  parseOrderListQuery,
  parsePlaceOrderInput,
  placeOrder
} from '../services/orders';
import {
  createOrderPaymentAttempt,
  getOrderPaymentStatus,
  OrderPaymentDomainError,
  parsePaymentIdempotencyKey,
  parsePaymentVerificationInput,
  verifyOrderPayment
} from '../services/orderPayments';
import { checkAndConsumeOrderPaymentRateLimit } from '../services/orderPaymentRateLimit';
import {
  DeliveryDomainError,
  getBuyerOrderDelivery
} from '../services/deliveries';
import {
  FulfilmentDomainError,
  getBuyerUnpaidStatus,
  getFulfilmentOptionsWithPricing
} from '../services/fulfilment';
import { RazorpayClient, createRazorpayClient } from '../services/razorpayClient';
import { ManagedRedisClient } from '../db/redis';
import {
  listBuyerNotifications,
  markAllBuyerNotificationsRead,
  markBuyerNotificationRead
} from '../services/notificationOutbox';
import { DiscoveryEventPublisher, NOOP_DISCOVERY_PUBLISHER } from '../realtime/discoverySocket';

function handleOrderError(res: Response, err: unknown) {
  if (err instanceof CartDomainError) {
    return res.status(err.status).json({
      error: err.message,
      code: err.code,
      ...(err.details ? { details: err.details } : {})
    });
  }
  if (err instanceof OrderDomainError) {
    return res.status(err.status).json({
      error: err.message,
      code: err.code,
      ...(err.details ? { details: err.details } : {})
    });
  }
  if (err instanceof OrderPaymentDomainError) {
    return res.status(err.status).json({
      error: err.message,
      code: err.code,
      ...(err.details ? { details: err.details } : {})
    });
  }
  if (err instanceof DeliveryDomainError) {
    return res.status(err.status).json({
      error: err.message,
      code: err.code,
      ...(err.details ? { details: err.details } : {})
    });
  }
  if (err instanceof FulfilmentDomainError) {
    return res.status(err.status).json({
      error: err.message,
      code: err.code,
      ...(err.details ? { details: err.details } : {})
    });
  }
  const pgErr = err as { code?: string; constraint?: string };
  if (pgErr?.code === '23505') {
    if (String(pgErr.constraint || '').includes('idempotency')) {
      return res.status(409).json({
        error: 'Duplicate order placement request conflicted on idempotency key.',
        code: 'IDEMPOTENCY_KEY_CONFLICT'
      });
    }
    return res.status(409).json({
      error: 'Concurrent cart/order update conflict. Please retry.',
      code: 'CART_OR_ORDER_CONFLICT'
    });
  }
  const mapped = classifyHttpError(err, { treatInvalidInputAs400: true });
  return res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
}

export interface BuyerOrderRouterDeps {
  customerPool?: Pick<StrictPgPool, 'query'>;
  razorpayClient?: RazorpayClient;
  redis?: Partial<ManagedRedisClient> | null;
  discoveryPublisher?: DiscoveryEventPublisher;
}

export function createBuyerOrderRouter(
  pool: StrictPgPool,
  config: GatewayConfig,
  deps: BuyerOrderRouterDeps = {}
): Router {
  const router = Router({ mergeParams: true });
  const razorpayClient = deps.razorpayClient ?? createRazorpayClient(config);
  const discoveryPublisher = deps.discoveryPublisher ?? NOOP_DISCOVERY_PUBLISHER;

  router.use(requireBuyerJwt(config));

  async function handleGetCart(req: AuthenticatedRequest, res: Response, storeId?: string) {
    try {
      const cart = await getCartWithItems(pool, {
        buyerId: req.auth!.sub,
        storeId
      });
      return res.json({ success: true, cart });
    } catch (err) {
      return handleOrderError(res, err);
    }
  }

  async function handlePutCartItem(req: AuthenticatedRequest, res: Response, storeId?: string) {
    try {
      const body = (req.body || {}) as { quantity?: unknown; replaceCart?: unknown };
      const result = await upsertCartItem(pool, {
        buyerId: req.auth!.sub,
        storeId,
        listingId: String(req.params.listingId || '').trim(),
        quantity: body.quantity,
        replaceCart: body.replaceCart === true
      });
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleOrderError(res, err);
    }
  }

  async function handleRemoveCartItem(req: AuthenticatedRequest, res: Response, storeId?: string) {
    try {
      const result = await removeCartItem(pool, {
        buyerId: req.auth!.sub,
        storeId,
        listingId: String(req.params.listingId || '').trim()
      });
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleOrderError(res, err);
    }
  }

  async function handleClearCart(req: AuthenticatedRequest, res: Response, storeId?: string) {
    try {
      const result = await clearCart(pool, {
        buyerId: req.auth!.sub,
        storeId
      });
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleOrderError(res, err);
    }
  }

  async function handleCheckoutPreview(req: AuthenticatedRequest, res: Response, storeId?: string) {
    try {
      const fulfilmentOption =
        req.query?.fulfilmentOption ?? (req.body as { fulfilmentOption?: unknown } | undefined)?.fulfilmentOption;
      const preview = await checkoutPreview(pool, {
        buyerId: req.auth!.sub,
        storeId,
        fulfilmentOption
      });
      if (preview.hasChanges) {
        return res.status(409).json({
          success: false,
          code: 'CHECKOUT_REVIEW_REQUIRED',
          error: 'Some items in your cart have price or availability changes. Please review before placing your order.',
          preview
        });
      }
      return res.json({ success: true, preview });
    } catch (err) {
      return handleOrderError(res, err);
    }
  }

  async function resolveBuyerSnapshotAuth(auth: NonNullable<AuthenticatedRequest['auth']>) {
    let buyerAuth = auth;
    if (deps.customerPool) {
      try {
        const res = await deps.customerPool.query(
          `SELECT full_name, phone, email
           FROM users
           WHERE id = $1
           LIMIT 1`,
          [auth.sub]
        );
        if (res.rows.length > 0) {
          const row = res.rows[0] as {
            full_name?: string | null;
            phone?: string | null;
            email?: string | null;
          };
          buyerAuth = {
            ...auth,
            ...(typeof row.full_name === 'string' && row.full_name.trim()
              ? { fullName: row.full_name.trim() }
              : {}),
            ...(typeof row.phone === 'string' && row.phone.trim()
              ? { phone: row.phone.trim() }
              : {}),
            ...(typeof row.email === 'string' && row.email.trim()
              ? { email: row.email.trim().toLowerCase() }
              : {})
          };
        }
      } catch {
        // Customer DB lookup is non-blocking best-effort enrichment; fall back to verified JWT claims
        // so Merchant DB order placement remains resilient during isolated Customer DB outages.
      }
    }
    return buyerAuth;
  }

  async function handlePlaceOrder(req: AuthenticatedRequest, res: Response, storeIdParam?: string) {
    try {
      const buyerAuth = await resolveBuyerSnapshotAuth(req.auth!);
      const input = parsePlaceOrderInput({
        storeIdParam,
        body: (req.body || {}) as Record<string, unknown>,
        headerIdempotencyKey: req.headers['idempotency-key'],
        buyerAuth
      });
      const result = await placeOrder(pool, {
        buyerId: req.auth!.sub,
        input,
        expiryPolicyConfig: config
      });
      if (!result.idempotentReplay && result.order?.storeId) {
        discoveryPublisher.emitStorefrontInventoryChanged({
          storeId: result.order.storeId,
          availabilityStatus: 'UPDATED'
        });
        discoveryPublisher.emitOrderUpdated(
          { buyerId: result.order.buyerId, storeId: result.order.storeId },
          {
            orderId: result.order.id,
            storeId: result.order.storeId,
            action: 'ORDER_PLACED',
            orderStatus: result.order.status,
            fulfilmentStage: result.order.fulfilmentStage
          }
        );
      }
      return res.status(result.idempotentReplay ? 200 : 201).json({
        success: true,
        ...result
      });
    } catch (err) {
      return handleOrderError(res, err);
    }
  }

  // -------------------------------------------------------------------------
  // Global Active Cart Routes (`/api/v1/buyer/cart...`)
  // -------------------------------------------------------------------------
  router.get('/cart', (req: AuthenticatedRequest, res: Response) => handleGetCart(req, res));
  router.put('/cart/items/:listingId', (req: AuthenticatedRequest, res: Response) => handlePutCartItem(req, res));
  router.delete('/cart/items/:listingId', (req: AuthenticatedRequest, res: Response) => handleRemoveCartItem(req, res));
  router.delete('/cart', (req: AuthenticatedRequest, res: Response) => handleClearCart(req, res));
  router.post('/cart/acknowledge-price-changes', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await acknowledgeCartPriceChanges(pool, { buyerId: req.auth!.sub });
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleOrderError(res, err);
    }
  });
  router.get('/cart/checkout-preview', (req: AuthenticatedRequest, res: Response) => handleCheckoutPreview(req, res));
  router.post('/cart/checkout-preview', (req: AuthenticatedRequest, res: Response) => handleCheckoutPreview(req, res));
  router.get('/fulfilment/options', async (_req: AuthenticatedRequest, res: Response) => {
    try {
      const options = await getFulfilmentOptionsWithPricing(pool);
      return res.json({ success: true, options });
    } catch (err) {
      return handleOrderError(res, err);
    }
  });
  router.get('/unpaid-policy', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const policy = await getBuyerUnpaidStatus(pool, config, req.auth!.sub);
      return res.json({ success: true, policy });
    } catch (err) {
      return handleOrderError(res, err);
    }
  });
  router.post('/checkout/orders', (req: AuthenticatedRequest, res: Response) => handlePlaceOrder(req, res));

  // -------------------------------------------------------------------------
  // Store-Scoped Cart & Checkout Routes (`/api/v1/buyer/stores/:storeId/...`)
  // -------------------------------------------------------------------------
  router.get('/stores/:storeId/cart', (req: AuthenticatedRequest, res: Response) =>
    handleGetCart(req, res, String(req.params.storeId || '').trim())
  );
  router.put('/stores/:storeId/cart/items/:listingId', (req: AuthenticatedRequest, res: Response) =>
    handlePutCartItem(req, res, String(req.params.storeId || '').trim())
  );
  router.delete('/stores/:storeId/cart/items/:listingId', (req: AuthenticatedRequest, res: Response) =>
    handleRemoveCartItem(req, res, String(req.params.storeId || '').trim())
  );
  router.delete('/stores/:storeId/cart', (req: AuthenticatedRequest, res: Response) =>
    handleClearCart(req, res, String(req.params.storeId || '').trim())
  );
  router.post('/stores/:storeId/cart/acknowledge-price-changes', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await acknowledgeCartPriceChanges(pool, {
        buyerId: req.auth!.sub,
        storeId: String(req.params.storeId || '').trim()
      });
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleOrderError(res, err);
    }
  });
  router.get('/stores/:storeId/cart/checkout-preview', (req: AuthenticatedRequest, res: Response) =>
    handleCheckoutPreview(req, res, String(req.params.storeId || '').trim())
  );
  router.post('/stores/:storeId/cart/checkout-preview', (req: AuthenticatedRequest, res: Response) =>
    handleCheckoutPreview(req, res, String(req.params.storeId || '').trim())
  );
  router.post('/stores/:storeId/orders', (req: AuthenticatedRequest, res: Response) =>
    handlePlaceOrder(req, res, String(req.params.storeId || '').trim())
  );

  // -------------------------------------------------------------------------
  // Buyer Order Management (`/api/v1/buyer/orders...`)
  // -------------------------------------------------------------------------
  router.get('/orders', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const filters = parseOrderListQuery((req.query || {}) as Record<string, unknown>);
      const result = await listBuyerOrders(pool, {
        buyerId: req.auth!.sub,
        ...filters
      });
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleOrderError(res, err);
    }
  });

  router.get('/orders/:orderId', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const order = await getOrderDetail(pool, {
        buyerId: req.auth!.sub,
        orderId: String(req.params.orderId || '').trim()
      });
      return res.json({ success: true, order });
    } catch (err) {
      return handleOrderError(res, err);
    }
  });

  // Phase 2.4C: simulated third-party delivery (buyer-owned order only).
  router.get('/orders/:orderId/delivery', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await getBuyerOrderDelivery(pool, config, {
        buyerId: req.auth!.sub,
        orderId: String(req.params.orderId || '').trim()
      });
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleOrderError(res, err);
    }
  });

  router.post('/orders/:orderId/cancel', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const body = (req.body || {}) as { reason?: unknown };
      const result = await cancelBuyerOrder(pool, {
        buyerId: req.auth!.sub,
        orderId: String(req.params.orderId || '').trim(),
        reason: typeof body.reason === 'string' ? body.reason : undefined
      });
      if (result.order?.storeId) {
        discoveryPublisher.emitStorefrontInventoryChanged({
          storeId: result.order.storeId,
          availabilityStatus: 'UPDATED'
        });
        discoveryPublisher.emitOrderUpdated(
          { buyerId: result.order.buyerId, storeId: result.order.storeId },
          {
            orderId: result.order.id,
            storeId: result.order.storeId,
            action: 'BUYER_ORDER_CANCELLED',
            orderStatus: result.order.status,
            fulfilmentStage: result.order.fulfilmentStage
          }
        );
      }
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleOrderError(res, err);
    }
  });

  // -------------------------------------------------------------------------
  // Phase 2.4B: Buyer UPI Order Payments (Razorpay Standard Checkout)
  // -------------------------------------------------------------------------

  async function enforcePaymentRateLimit(
    req: AuthenticatedRequest,
    res: Response,
    action: 'create' | 'verify'
  ): Promise<boolean> {
    const orderId = String(req.params.orderId || '').trim();
    const limit = await checkAndConsumeOrderPaymentRateLimit(deps.redis ?? null, {
      action,
      buyerId: req.auth!.sub,
      orderId
    });
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSeconds));
      res.status(429).json({
        success: false,
        code: 'PAYMENT_RATE_LIMITED',
        error: 'Too many payment attempts. Please wait a few minutes before trying again.'
      });
      return false;
    }
    return true;
  }

  router.get('/orders/:orderId/payment', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const payment = await getOrderPaymentStatus(pool, config, {
        buyerId: req.auth!.sub,
        orderId: String(req.params.orderId || '').trim()
      });
      return res.json({ success: true, payment });
    } catch (err) {
      return handleOrderError(res, err);
    }
  });

  router.post('/orders/:orderId/payment', async (req: AuthenticatedRequest, res: Response) => {
    try {
      if (!(await enforcePaymentRateLimit(req, res, 'create'))) return;
      const body = (req.body || {}) as { idempotencyKey?: unknown };
      const idempotencyKey = parsePaymentIdempotencyKey(body.idempotencyKey, req.headers['idempotency-key']);
      const result = await createOrderPaymentAttempt(pool, config, razorpayClient, {
        buyerId: req.auth!.sub,
        orderId: String(req.params.orderId || '').trim(),
        idempotencyKey
      });
      return res.status(result.replay ? 200 : 201).json({ success: true, ...result });
    } catch (err) {
      return handleOrderError(res, err);
    }
  });

  router.post('/orders/:orderId/payment/verify', async (req: AuthenticatedRequest, res: Response) => {
    try {
      if (!(await enforcePaymentRateLimit(req, res, 'verify'))) return;
      const input = parsePaymentVerificationInput((req.body || {}) as Record<string, unknown>);
      const result = await verifyOrderPayment(pool, config, razorpayClient, {
        buyerId: req.auth!.sub,
        orderId: String(req.params.orderId || '').trim(),
        ...input
      });
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleOrderError(res, err);
    }
  });

  router.get('/notifications', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const limit = req.query.limit !== undefined ? Number(req.query.limit) : 20;
      const offset = req.query.offset !== undefined ? Number(req.query.offset) : 0;
      const result = await listBuyerNotifications(pool, {
        buyerId: req.auth!.sub,
        limit: Number.isFinite(limit) ? limit : 20,
        offset: Number.isFinite(offset) ? offset : 0
      });
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleOrderError(res, err);
    }
  });

  router.post('/notifications/read-all', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await markAllBuyerNotificationsRead(pool, { buyerId: req.auth!.sub });
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleOrderError(res, err);
    }
  });

  router.post('/notifications/:notificationId/read', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const notificationId = String(req.params.notificationId || '').trim();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(notificationId)) {
        return res.status(400).json({ error: 'Invalid notificationId UUID.', code: 'INVALID_INPUT' });
      }
      const result = await markBuyerNotificationRead(pool, {
        buyerId: req.auth!.sub,
        notificationId
      });
      if (!result.found) {
        return res.status(404).json({ error: 'Notification not found.', code: 'NOTIFICATION_NOT_FOUND' });
      }
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleOrderError(res, err);
    }
  });

  return router;
}
