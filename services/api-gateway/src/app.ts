import express, { Request, Response } from 'express';
import http from 'http';
import path from 'path';
import cors from 'cors';
import { Server as SocketIOServer } from 'socket.io';
import { GatewayConfig } from './config/env';
import { corsErrorHandler, createCorsOptions } from './config/cors';
import { createEmailService, EmailService, EmailTransporterLike } from './services/email';
import { createAuthRouter } from './routes/auth';
import { createSellerRouter } from './routes/seller';
import { createUserRouter } from './routes/user';
import { createLocationRouter } from './routes/location';
import { createSearchRouter, AiSearchFetcher } from './routes/search';
import { ConversationBroadcaster, createConversationsRouter } from './routes/conversations';
import { createOnboardingRouter } from './routes/onboarding';
import { createStorefrontRouter } from './routes/storefront';
import { createComplianceRouter } from './routes/compliance';
import { createStoreNotificationsRouter } from './routes/notifications';
import { createAdminRouter } from './routes/admin';
import { createAdminDeliveryRouter } from './routes/adminDeliveries';
import { createAdminFulfilmentRouter } from './routes/adminFulfilment';
import { createCatalogueRouter } from './routes/catalogue';
import { createInventoryRouter } from './routes/inventory';
import { createSellerOrderRouter } from './routes/sellerOrders';
import { createBuyerOrderRouter } from './routes/buyerOrders';
import { createSellerBillingRouter } from './routes/sellerBilling';
import { createRazorpayWebhookRouter } from './routes/subscriptionsWebhook';
import { createRazorpayPaymentWebhookRouter } from './routes/paymentsWebhook';
import { createRazorpayRouteWebhookRouter } from './routes/routeWebhook';
import { createRazorpayClient, RazorpayClient } from './services/razorpayClient';
import {
  createOrderPaymentWebhookWorker,
  OrderPaymentWebhookWorker
} from './services/orderPayments';
import {
  createOrderPaymentExpiryWorker,
  OrderPaymentExpiryWorker
} from './services/paymentExpiryWorker';
import {
  createRouteWebhookWorker,
  RouteWebhookWorker
} from './services/marketplaceSettlement';
import {
  createSubscriptionWebhookWorker,
  SubscriptionWebhookWorker
} from './services/subscriptions';
import {
  createNotificationOutboxWorker,
  NotificationOutboxWorker,
  OutboxWorkerOptions
} from './services/notificationOutbox';
import { createKycDocumentStorage, KycDocumentStorage } from './storage/kycDocumentStorage';
import { createStrictPgPool, StrictPgPool } from './db/postgres';
import { runMerchantMigrations } from './db/migrations';
import { runCustomerMigrations } from './db/migrations/customerMigrations';
import { GeocodeFetcher } from './services/geocoding';
import {
  attachDiscoverySocketHandlers,
  DiscoveryEventPublisher,
  NOOP_DISCOVERY_PUBLISHER
} from './realtime/discoverySocket';
import {
  closeManagedRedisClient,
  createManagedRedisClient,
  createRedisPubSubClient,
  ManagedRedisClient
} from './db/redis';
import { attachSecureChatSocketHandlers } from './realtime/chatSocket';
import { classifyHttpError, sanitizeErrorForLog } from './utils/infraErrors';
import { checkGatewayReadiness } from './utils/readiness';

export interface GatewayAppDeps {
  customerPool?: StrictPgPool;
  merchantPool?: StrictPgPool;
  redis?: ManagedRedisClient;
  redisPubClient?: ManagedRedisClient;
  redisSubClient?: ManagedRedisClient;
  enableRedisAdapter?: boolean;
  emailService?: EmailService;
  emailTransporter?: EmailTransporterLike | null;
  aiSearchFetcher?: AiSearchFetcher;
  geocodeFetcher?: GeocodeFetcher;
  discoveryPublisher?: DiscoveryEventPublisher;
  /** Override KYC document storage (inject a mock in tests). */
  kycStorage?: KycDocumentStorage;
  /** Explicitly enable/disable or override background MO-B4 notification outbox worker. */
  startNotificationWorker?: boolean;
  notificationWorkerOptions?: OutboxWorkerOptions;
  notificationWorker?: NotificationOutboxWorker;
  razorpayClient?: RazorpayClient;
  startSubscriptionWorker?: boolean;
  subscriptionWorker?: SubscriptionWebhookWorker;
  startOrderPaymentWorker?: boolean;
  orderPaymentWorker?: OrderPaymentWebhookWorker;
  startRouteWorker?: boolean;
  routeWorker?: RouteWebhookWorker;
  startOrderPaymentExpiryWorker?: boolean;
  orderPaymentExpiryWorker?: OrderPaymentExpiryWorker;
}

export interface GatewayShutdownOptions {
  timeoutMs?: number;
}

export interface GatewayShutdownResult {
  timedOut: boolean;
  poolErrors: string[];
  redisErrors: string[];
}

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10000;

export function createGatewayApp(config: GatewayConfig, deps: GatewayAppDeps = {}) {
  const app = express();
  const corsOptions = createCorsOptions(config.allowedOrigins);

  app.use(cors(corsOptions));
  app.use(corsErrorHandler);

  const hasInjectedPubSub = Boolean(deps.redisPubClient || deps.redisSubClient);
  if (Boolean(deps.redisPubClient) !== Boolean(deps.redisSubClient)) {
    throw new Error('Configuration error: Both redisPubClient and redisSubClient must be provided together.');
  }

  const ownsRedis = !deps.redis;
  const redis = deps.redis || createManagedRedisClient(config.redisUrl);
  const enableRedisAdapter =
    deps.enableRedisAdapter ?? (hasInjectedPubSub || !deps.redis);
  const ownsPubSub = enableRedisAdapter && !hasInjectedPubSub;
  const redisPubClient = enableRedisAdapter
    ? deps.redisPubClient || createRedisPubSubClient(config.redisUrl, 'pub')
    : null;
  const redisSubClient = enableRedisAdapter
    ? deps.redisSubClient || createRedisPubSubClient(config.redisUrl, 'sub')
    : null;

  const emailService =
    deps.emailService ||
    createEmailService({
      redisClient: redis,
      nodeEnv: config.nodeEnv,
      transporter: deps.emailTransporter
    });

  const ownsCustomerPool = !deps.customerPool;
  const ownsMerchantPool = !deps.merchantPool;
  const customerPool = deps.customerPool || createStrictPgPool(config.customerDbUrl, 'customer');
  const merchantPool = deps.merchantPool || createStrictPgPool(config.merchantDbUrl, 'merchant');
  const razorpayClient = deps.razorpayClient ?? createRazorpayClient(config);

  // CRITICAL: Register raw-body webhook routes BEFORE global express.json() so HMAC-SHA256
  // validates the original untouched HTTP request payload bytes.
  app.use('/api/v1/webhooks/razorpay/subscriptions', createRazorpayWebhookRouter(merchantPool, config));
  app.use('/api/v1/webhooks/razorpay/payments', createRazorpayPaymentWebhookRouter(merchantPool, config));
  app.use('/api/v1/webhooks/razorpay/route', createRazorpayRouteWebhookRouter(merchantPool, config));

  app.use(express.json());

  const kycStorage =
    deps.kycStorage ||
    createKycDocumentStorage(
      config.kycStorageDir || path.resolve(__dirname, '..', 'data', 'kyc-documents')
    );

  let conversationBroadcaster: ConversationBroadcaster | null = null;
  const lazyBroadcaster: ConversationBroadcaster = {
    emitNewMessage: (roomName, message) =>
      conversationBroadcaster
        ? conversationBroadcaster.emitNewMessage(roomName, message)
        : { realtimeDelivered: false }
  };

  let discoveryPublisher: DiscoveryEventPublisher | null = deps.discoveryPublisher ?? null;
  const lazyDiscoveryPublisher: DiscoveryEventPublisher = {
    emitStorefrontAvailabilityChanged: (payload) =>
      (discoveryPublisher ?? NOOP_DISCOVERY_PUBLISHER).emitStorefrontAvailabilityChanged(payload),
    emitStorefrontInventoryChanged: (payload) =>
      (discoveryPublisher ?? NOOP_DISCOVERY_PUBLISHER).emitStorefrontInventoryChanged(payload),
    emitStorefrontLocationChanged: (payload) =>
      (discoveryPublisher ?? NOOP_DISCOVERY_PUBLISHER).emitStorefrontLocationChanged(payload),
    emitMarketplaceDiscoveryInvalidated: (payload) =>
      (discoveryPublisher ?? NOOP_DISCOVERY_PUBLISHER).emitMarketplaceDiscoveryInvalidated(payload),
    emitBuyerAddressChanged: (buyerUserId, payload) =>
      (discoveryPublisher ?? NOOP_DISCOVERY_PUBLISHER).emitBuyerAddressChanged(buyerUserId, payload),
    emitOrderUpdated: (targets, payload) =>
      (discoveryPublisher ?? NOOP_DISCOVERY_PUBLISHER).emitOrderUpdated(targets, payload)
  };

  // Mount StreetVerse Authentication Router (Buyer & Seller)
  app.use('/api/v1/auth', createAuthRouter(customerPool, merchantPool, config, emailService));

  // Mount Authenticated Seller Store & RBAC Router
  app.use('/api/v1/seller', createSellerRouter(merchantPool, config));

  // Mount MO-A: Seller Onboarding & KYC Routes (OWNER-only)
  app.use(
    '/api/v1/seller/stores/:storeId/onboarding',
    createOnboardingRouter(merchantPool, config, kycStorage, lazyDiscoveryPublisher)
  );

  // Mount Phase 2.12: Owner-Only Storefront Availability Activation/Pause Routes
  app.use(
    '/api/v1/seller/stores/:storeId/storefront',
    createStorefrontRouter(merchantPool, config, lazyDiscoveryPublisher)
  );

  const notificationWorkerEnabled =
    deps.startNotificationWorker ?? Boolean(config.notificationWorkerEnabled);
  const notificationWorker: NotificationOutboxWorker =
    deps.notificationWorker ||
    createNotificationOutboxWorker(merchantPool, emailService, {
      enabled: notificationWorkerEnabled,
      pollIntervalMs: config.notificationWorkerPollMs,
      batchSize: config.notificationWorkerBatchSize,
      leaseDurationMs: config.notificationWorkerLeaseMs,
      maxAttempts: config.notificationWorkerMaxAttempts,
      baseRetryDelayMs: config.notificationWorkerBaseRetryMs,
      maxRetryDelayMs: config.notificationWorkerMaxRetryMs,
      ...(deps.notificationWorkerOptions || {})
    });

  // Mount MO-B3: Owner-Only Store Compliance & Corrective Response Routes
  app.use(
    '/api/v1/seller/stores/:storeId/compliance',
    createComplianceRouter(merchantPool, config)
  );

  // Mount MO-B4: Owner-Only Store Notification Routes
  app.use(
    '/api/v1/seller/stores/:storeId/notifications',
    createStoreNotificationsRouter(merchantPool, config)
  );

  // Mount Phase 2.11: Admin Fulfilment Approval, Demo Delivery Pricing & Unpaid/Expired Ops.
  // Registered before the general admin router so its scoped routes are matched first.
  app.use(
    '/api/v1/admin/fulfilment',
    createAdminFulfilmentRouter(merchantPool, config, razorpayClient, lazyDiscoveryPublisher)
  );

  // Mount Phase 2.4C: Admin Delivery Operations (simulated only).
  // Registered before the general admin router so its scoped routes are matched first.
  app.use(
    '/api/v1/admin/deliveries',
    createAdminDeliveryRouter(merchantPool, config, lazyDiscoveryPublisher)
  );

  // Mount MO-B1 / MO-B2 / MO-B3 / MO-B4 / 2.4A: Protected Admin Identity, Review, Compliance, Outbox & Billing Routes
  app.use(
    '/api/v1/admin',
    createAdminRouter(
      merchantPool,
      config,
      redis,
      kycStorage,
      () => notificationWorker.getTelemetry(),
      razorpayClient,
      lazyDiscoveryPublisher
    )
  );

  const subscriptionWorkerEnabled =
    deps.startSubscriptionWorker ?? Boolean(config.subscriptionWorkerEnabled);
  const subscriptionWorker: SubscriptionWebhookWorker =
    deps.subscriptionWorker ||
    createSubscriptionWebhookWorker(merchantPool, {
      enabled: subscriptionWorkerEnabled,
      pollIntervalMs: config.subscriptionWorkerPollMs,
      batchSize: config.subscriptionWorkerBatchSize,
      leaseDurationMs: config.subscriptionWorkerLeaseMs,
      razorpayClient
    });

  const orderPaymentWorkerEnabled =
    deps.startOrderPaymentWorker ?? Boolean(config.orderPaymentWorkerEnabled);
  const orderPaymentWorker: OrderPaymentWebhookWorker =
    deps.orderPaymentWorker ||
    createOrderPaymentWebhookWorker(merchantPool, {
      enabled: orderPaymentWorkerEnabled,
      pollIntervalMs: config.orderPaymentWorkerPollMs,
      batchSize: config.orderPaymentWorkerBatchSize,
      leaseDurationMs: config.orderPaymentWorkerLeaseMs,
      commissionConfig: config
    });

  const routeWorkerEnabled =
    deps.startRouteWorker ?? Boolean(config.routeWorkerEnabled);
  const routeWorker: RouteWebhookWorker =
    deps.routeWorker ||
    createRouteWebhookWorker(merchantPool, {
      enabled: routeWorkerEnabled,
      pollIntervalMs: config.routeWorkerPollMs,
      batchSize: config.routeWorkerBatchSize,
      leaseDurationMs: config.routeWorkerLeaseMs
    });

  const orderPaymentExpiryWorkerEnabled =
    deps.startOrderPaymentExpiryWorker ?? Boolean(config.orderPaymentExpiryWorkerEnabled);
  const orderPaymentExpiryWorker: OrderPaymentExpiryWorker =
    deps.orderPaymentExpiryWorker ||
    createOrderPaymentExpiryWorker(merchantPool, {
      enabled: orderPaymentExpiryWorkerEnabled,
      pollIntervalMs: config.orderPaymentExpiryWorkerPollMs,
      batchSize: config.orderPaymentExpiryWorkerBatchSize,
      leaseDurationMs: config.orderPaymentExpiryWorkerLeaseMs,
      expiryConfig: config
    });

  app.use(
    '/api/v1/seller/stores/:storeId/billing',
    createSellerBillingRouter(merchantPool, config, redis, razorpayClient)
  );

  app.use('/api/v1', createCatalogueRouter(merchantPool, config, lazyDiscoveryPublisher));

  // Mount Phase 2.13: Public Nominatim Address Geocoding Utility
  app.use('/api/v1/location', createLocationRouter({ geocodeFetcher: deps.geocodeFetcher }));

  // Mount Phase 2.2A: Seller Store-Scoped Inventory & Online Stock Allocation Routes
  app.use(
    '/api/v1/seller/stores/:storeId/inventory',
    createInventoryRouter(merchantPool, config, lazyDiscoveryPublisher)
  );

  // Mount Phase 2.3A: Seller Store-Scoped Order Management Routes
  app.use(
    '/api/v1/seller/stores/:storeId/orders',
    createSellerOrderRouter(merchantPool, config, lazyDiscoveryPublisher)
  );

  // Mount Phase 2.3A: Buyer Cart, Checkout & Order Routes
  app.use(
    '/api/v1/buyer',
    createBuyerOrderRouter(merchantPool, config, {
      customerPool,
      razorpayClient,
      redis,
      discoveryPublisher: lazyDiscoveryPublisher
    })
  );

  // Mount PostgreSQL-Backed Authenticated Conversations & Messaging Router
  app.use(
    '/api/v1/conversations',
    createConversationsRouter(customerPool, merchantPool, config, lazyBroadcaster)
  );

  // Mount User Settings Router (JWT protected)
  app.use(
    '/api/user',
    createUserRouter(customerPool, config, emailService, {
      geocodeFetcher: deps.geocodeFetcher,
      discoveryPublisher: lazyDiscoveryPublisher
    })
  );

  // Mount AI Search Proxy Router
  app.use('/api/v1/search', createSearchRouter(merchantPool, config.aiEngineUrl, deps.aiSearchFetcher));

  // =========================================================================
  // 1. BOOKING OPERATIONS TEMPORARILY DISABLED (PENDING STAGE 2 DB CONSOLIDATION)
  // =========================================================================
  const BOOKING_UNAVAILABLE_RESPONSE = {
    success: false,
    code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
    error: 'Booking is temporarily unavailable while booking storage is being consolidated. Please try again later.'
  };

  /**
   * Temporarily disabled: locking and confirming slots requires coordinated writes across
   * Merchant DB (service_slots) and Customer DB (booking_receipts). Returns 503 without
   * mutating slots, storing receipts, touching Redis locks, or fabricating tokens.
   */
  app.post('/api/v1/bookings/lock-slot', (_req: Request, res: Response) => {
    return res.status(503).json(BOOKING_UNAVAILABLE_RESPONSE);
  });

  app.post('/api/v1/bookings/confirm-payment', (_req: Request, res: Response) => {
    return res.status(503).json(BOOKING_UNAVAILABLE_RESPONSE);
  });

  // Process liveness endpoint: reports healthy whenever the Express gateway process is alive.
  // Never queries PostgreSQL or Redis so transient dependency outages do not mark the process dead.
  app.get('/api/health', (_req, res) => {
    res.status(200).json({
      status: 'healthy',
      service: 'StreetVerse API Gateway & Realtime Hub',
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString()
    });
  });

  // Dependency readiness endpoint: checks Customer DB, Merchant DB, and shared Redis
  // using existing managed instances within bounded timeouts. Returns 503 if any is down.
  app.get('/api/ready', async (_req: Request, res: Response) => {
    const readiness = await checkGatewayReadiness({
      customerPool,
      merchantPool,
      redis
    });

    if (!readiness.ready) {
      return res.status(503).json({
        status: readiness.status,
        ready: false,
        code: 'SERVICE_UNAVAILABLE',
        error: 'One or more required infrastructure dependencies are unavailable.',
        checks: readiness.checks,
        timestamp: readiness.timestamp
      });
    }

    return res.status(200).json({
      status: readiness.status,
      ready: true,
      checks: readiness.checks,
      timestamp: readiness.timestamp
    });
  });

  // Live server telemetry: consistent with dependency readiness (never fakes HTTP 200 or stats on outage)
  app.get('/api/v1/server/node-status', async (_req: Request, res: Response) => {
    const readiness = await checkGatewayReadiness({
      customerPool,
      merchantPool,
      redis
    });

    if (!readiness.ready) {
      return res.status(503).json({
        success: false,
        status: readiness.status,
        ready: false,
        code: 'SERVICE_UNAVAILABLE',
        error: 'Required infrastructure dependencies are unavailable.',
        checks: readiness.checks,
        timestamp: readiness.timestamp
      });
    }

    try {
      const [custCount, merchCount, itemsCount] = await Promise.all([
        customerPool.query('SELECT count(*)::int as count FROM users'),
        merchantPool.query('SELECT count(*)::int as count FROM merchants'),
        merchantPool.query('SELECT count(*)::int as count FROM inventory_items')
      ]);

      return res.status(200).json({
        success: true,
        status: 'ready',
        ready: true,
        checks: readiness.checks,
        node: {
          service: 'StreetVerse API Gateway & Realtime Hub',
          stats: {
            users: Number(custCount.rows[0]?.count ?? 0),
            merchants: Number(merchCount.rows[0]?.count ?? 0),
            inventoryItems: Number(itemsCount.rows[0]?.count ?? 0)
          },
          uptimeSeconds: Math.floor(process.uptime()),
          timestamp: new Date().toISOString()
        }
      });
    } catch (err: unknown) {
      const mapped = classifyHttpError(err);
      if (mapped.status === 503) {
        return res.status(503).json({
          success: false,
          status: 'not_ready',
          ready: false,
          code: mapped.code,
          error: mapped.message,
          timestamp: new Date().toISOString()
        });
      }
      console.error(`[Node Status Error]: ${sanitizeErrorForLog(err)}`);
      return res.status(500).json({
        success: false,
        code: 'INTERNAL_ERROR',
        error: 'Internal server error.'
      });
    }
  });

  // =========================================================================
  // 2. SECURE AUTHENTICATED SOCKET.IO CHAT DISPATCHER (Customer PG + Redis Pub/Sub)
  // =========================================================================
  const server = http.createServer(app);
  const io = new SocketIOServer(server, {
    cors: corsOptions
  });

  const chatHub = attachSecureChatSocketHandlers({
    io,
    config,
    customerPool,
    merchantPool,
    redisPubClient,
    redisSubClient,
    enableRedisAdapter
  });
  conversationBroadcaster = chatHub.broadcaster;

  if (!deps.discoveryPublisher) {
    const discoveryHub = attachDiscoverySocketHandlers({
      io,
      config,
      customerPool,
      merchantPool,
      isFanoutReady: chatHub.isFanoutReady,
      enableRedisAdapter
    });
    discoveryPublisher = discoveryHub.publisher;
  }

  server.once('listening', () => {
    void chatHub.ensurePubSubReady();
    notificationWorker.start();
    subscriptionWorker.start();
    orderPaymentWorker.start();
    routeWorker.start();
    orderPaymentExpiryWorker.start();
  });

  let shutdownPromise: Promise<GatewayShutdownResult> | null = null;

  /**
   * Gracefully stops accepting new HTTP connections, drains active requests within a bounded
   * timeout, and closes application-owned PostgreSQL pools and owned Redis clients (OTP + Pub/Sub)
   * without closing caller-injected test resources.
   */
  const shutdown = async (options: GatewayShutdownOptions = {}): Promise<GatewayShutdownResult> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    const timeoutMs =
      typeof options.timeoutMs === 'number' && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_SHUTDOWN_TIMEOUT_MS;

    shutdownPromise = (async () => {
      let timedOut = false;
      const ioClosePromise = io.close().catch(() => { });

      if (server.listening) {
        timedOut = await new Promise<boolean>((resolve) => {
          let settled = false;
          const finish = (didTimeout: boolean) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(didTimeout);
          };

          const timer = setTimeout(() => {
            server.closeAllConnections?.();
            finish(true);
          }, timeoutMs);
          timer.unref?.();

          // Stop accepting new connections immediately and drain active requests; drop idle keep-alives
          server.close(() => finish(false));
          server.closeIdleConnections?.();
          void ioClosePromise;
        });
      }

      // Allow RedisAdapter.close() unsubscribe calls to finish before quitting Pub/Sub sockets
      await Promise.race([
        ioClosePromise,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 1000);
          t.unref?.();
        })
      ]);

      // Drain active outbox & webhook workers cleanly before closing PostgreSQL pools
      const [workerStopRes, subStopRes] = await Promise.all([
        notificationWorker.stop(Math.min(timeoutMs, 4000)).catch(() => ({ timedOut: true })),
        subscriptionWorker.stop(Math.min(timeoutMs, 4000)).catch(() => ({ timedOut: true }))
      ]);
      const paymentStopRes = await orderPaymentWorker
        .stop(Math.min(timeoutMs, 4000))
        .catch(() => ({ timedOut: true }));
      const expiryStopRes = await orderPaymentExpiryWorker
        .stop(Math.min(timeoutMs, 4000))
        .catch(() => ({ timedOut: true }));
      await routeWorker.stop().catch(() => {});
      if (workerStopRes.timedOut || subStopRes.timedOut || paymentStopRes.timedOut || expiryStopRes.timedOut) {
        timedOut = true;
      }

      const poolErrors: string[] = [];
      const redisErrors: string[] = [];
      const closeOwnedPool = async (pool: StrictPgPool, label: string, owned: boolean) => {
        if (!owned) return;
        try {
          await pool.end();
        } catch (err) {
          const code =
            err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
              ? (err as { code: string }).code
              : 'UNKNOWN';
          const safeLog = `[PostgreSQL:${label}] Pool shutdown failed (code=${code}): ${sanitizeErrorForLog(err)}`;
          console.error(safeLog);
          poolErrors.push(safeLog);
        }
      };

      const settled = await Promise.allSettled([
        closeOwnedPool(customerPool, 'customer', ownsCustomerPool),
        closeOwnedPool(merchantPool, 'merchant', ownsMerchantPool),
        closeManagedRedisClient(redis, ownsRedis),
        closeManagedRedisClient(redisPubClient, ownsPubSub),
        closeManagedRedisClient(redisSubClient, ownsPubSub)
      ]);
      for (const redisOutcome of settled.slice(2)) {
        if (redisOutcome.status === 'fulfilled' && redisOutcome.value) {
          redisErrors.push(redisOutcome.value);
        } else if (redisOutcome.status === 'rejected') {
          redisErrors.push(`[Redis] Shutdown failed unexpectedly: ${sanitizeErrorForLog(redisOutcome.reason)}`);
        }
      }

      return { timedOut, poolErrors, redisErrors };
    })();

    return shutdownPromise;
  };

  return {
    app,
    server,
    io,
    redis,
    redisPubClient,
    redisSubClient,
    customerPool,
    merchantPool,
    emailService,
    notificationWorker,
    subscriptionWorker,
    orderPaymentWorker,
    orderPaymentExpiryWorker,
    routeWorker,
    ensurePubSubReady: chatHub.ensurePubSubReady,
    shutdown
  };
}

export function registerShutdownSignals(
  shutdown: (options?: GatewayShutdownOptions) => Promise<GatewayShutdownResult>,
  options: {
    targetProcess?: Pick<NodeJS.Process, 'once' | 'removeListener'>;
    onExit?: (exitCode: number) => void;
    timeoutMs?: number;
  } = {}
): () => void {
  const proc = options.targetProcess || process;
  const exit = options.onExit || ((code: number) => process.exit(code));
  let handlingSignal = false;

  const handleSignal = (signal: NodeJS.Signals) => {
    if (handlingSignal) return;
    handlingSignal = true;
    console.log(`[StreetVerse Gateway] Received ${signal}. Initiating graceful shutdown...`);
    shutdown({ timeoutMs: options.timeoutMs })
      .then((res) => {
        if (res.timedOut) {
          console.warn(
            '[StreetVerse Gateway] Graceful shutdown timeout reached; remaining HTTP connections were closed.'
          );
        }
        exit(res.poolErrors.length > 0 || res.redisErrors.length > 0 ? 1 : 0);
      })
      .catch((err) => {
        console.error(`[StreetVerse Gateway] Graceful shutdown error: ${sanitizeErrorForLog(err)}`);
        exit(1);
      });
  };

  const onSigTerm = () => handleSignal('SIGTERM');
  const onSigInt = () => handleSignal('SIGINT');

  proc.once('SIGTERM', onSigTerm);
  proc.once('SIGINT', onSigInt);

  return () => {
    proc.removeListener('SIGTERM', onSigTerm);
    proc.removeListener('SIGINT', onSigInt);
  };
}

export async function startGatewayServer(
  config: GatewayConfig,
  deps: GatewayAppDeps & { skipMigrations?: boolean } = {}
): Promise<http.Server & { shutdown: (options?: GatewayShutdownOptions) => Promise<GatewayShutdownResult> }> {
  if (!deps.skipMigrations) {
    const ownsMigrationPool = !deps.merchantPool;
    const migrationPool = deps.merchantPool || createStrictPgPool(config.merchantDbUrl, 'merchant');
    const ownsCustomerMigrationPool = !deps.customerPool;
    const customerMigrationPool =
      deps.customerPool || createStrictPgPool(config.customerDbUrl, 'customer');
    try {
      await runMerchantMigrations(migrationPool);
      await runCustomerMigrations(customerMigrationPool);
    } finally {
      if (ownsMigrationPool) {
        await migrationPool.end().catch(() => { });
      }
      if (ownsCustomerMigrationPool) {
        await customerMigrationPool.end().catch(() => { });
      }
    }
  }

  const { server, shutdown } = createGatewayApp(config, deps);
  const cleanupSignals = registerShutdownSignals(shutdown);
  server.once('close', cleanupSignals);

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.removeListener('listening', onListening);
      void shutdown().finally(() => reject(err));
    };
    const onListening = () => {
      server.removeListener('error', onError);
      console.log(
        `[StreetVerse Gateway] Listening on http://localhost:${config.port} (env=${config.nodeEnv}, allowedOrigins=${config.allowedOrigins.length})`
      );
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(config.port);
  });

  return Object.assign(server, { shutdown });
}
