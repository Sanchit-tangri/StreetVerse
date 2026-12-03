import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';

export const VALID_NODE_ENVS = ['development', 'test', 'staging', 'production'] as const;
export type ValidNodeEnv = (typeof VALID_NODE_ENVS)[number];

export interface GatewayConfig {
  nodeEnv: ValidNodeEnv;
  port: number;
  allowedOrigins: string[];
  jwtSecret: string;
  jwtIssuer: string;
  jwtBuyerAudience: string;
  jwtSellerAudience: string;
  jwtAdminAudience?: string;
  jwtExpiresIn: string;
  jwtAdminExpiresIn?: string;
  redisUrl: string;
  customerDbUrl: string;
  merchantDbUrl: string;
  aiEngineUrl: string;
  /**
   * Absolute path to the private KYC document storage directory.
   * Files are written here and must NOT be reachable via Express static routes.
   * Defaults to `<gateway-root>/data/kyc-documents`.
   *
   * Limitation: at-rest encryption is not implemented in MO-A.
   * Production deployments must use an encrypted volume or SSE object storage.
   */
  kycStorageDir?: string;
  notificationWorkerEnabled?: boolean;
  notificationWorkerPollMs?: number;
  notificationWorkerBatchSize?: number;
  notificationWorkerLeaseMs?: number;
  notificationWorkerMaxAttempts?: number;
  notificationWorkerBaseRetryMs?: number;
  notificationWorkerMaxRetryMs?: number;
  razorpayMode?: 'test' | 'live';
  razorpayKeyId?: string;
  razorpayKeySecret?: string;
  razorpaySubscriptionWebhookSecret?: string;
  razorpayPaymentWebhookSecret?: string;
  razorpayRouteWebhookSecret?: string;
  razorpayRouteEnabled?: boolean;
  razorpayRouteLinkedAccountApiEnabled?: boolean;
  platformCommissionEnabled?: boolean;
  platformCommissionBps?: number;
  razorpayRecurringMaxYears?: number;
  subscriptionEnforcementEnabled?: boolean;
  subscriptionWorkerEnabled?: boolean;
  orderPaymentWorkerEnabled?: boolean;
  orderPaymentWorkerPollMs?: number;
  orderPaymentWorkerBatchSize?: number;
  orderPaymentWorkerLeaseMs?: number;
  routeWorkerEnabled?: boolean;
  routeWorkerPollMs?: number;
  routeWorkerBatchSize?: number;
  routeWorkerLeaseMs?: number;
  subscriptionWorkerPollMs?: number;
  subscriptionWorkerBatchSize?: number;
  subscriptionWorkerLeaseMs?: number;
  /**
   * Phase 2.4C internal delivery simulation. Disabled by default in production.
   * This flag never contacts an external courier provider.
   */
  deliverySimulationEnabled?: boolean;
  demoManualPaymentApprovalEnabled?: boolean;
  /**
   * Explicit Capstone Demonstration Operations mode. Enables simulated demo payments
   * and simulated delivery operations safely ONLY when Razorpay is in test mode and
   * Razorpay Route & platform commission remain strictly disabled.
   */
  capstoneDemoMode?: boolean;
  /**
   * Phase 2.11 payment expiry, reminder, and soft unpaid policy configuration.
   */
  orderPaymentExpiryMinutes?: number;
  orderPaymentReminderMinutes?: number;
  orderPaymentExpiryWorkerEnabled?: boolean;
  orderPaymentExpiryWorkerPollMs?: number;
  orderPaymentExpiryWorkerBatchSize?: number;
  orderPaymentExpiryWorkerLeaseMs?: number;
  unpaidOrderSoftRestrictionEnabled?: boolean;
  unpaidOrderSoftRestrictionThreshold?: number;
}

export interface LoadEnvOptions {
  gatewayEnvPath?: string;
  rootEnvPath?: string;
  targetEnv?: NodeJS.ProcessEnv;
  forceReload?: boolean;
}

export const MIN_JWT_SECRET_BYTES = 32;

const EXPOSED_OR_WEAK_SECRETS = new Set<string>([
  'streetverse-secure-jwt-capstone-token-secret-2026',
  'enterprise-test-secret-streetverse-2026',
  'test-secret-key-12345',
  'secret',
  'jwt-secret',
  'changeme',
  'dev-secret'
]);

const PLACEHOLDER_PATTERNS: RegExp[] = [
  /^YOUR_/i,
  /^CHANGE_ME/i,
  /^REPLACE_WITH/i,
  /^EXAMPLE_/i,
  /^TODO_/i,
  /^<.*>$/,
  /PLACEHOLDER/i
];

let envFilesLoaded = false;

/**
 * Resolves gateway and root .env file paths independently of process.cwd().
 */
export function resolveGatewayEnvPaths(baseDir: string = __dirname): {
  gatewayEnvPath: string;
  rootEnvPath: string;
} {
  return {
    gatewayEnvPath: path.resolve(baseDir, '..', '..', '.env'),
    rootEnvPath: path.resolve(baseDir, '..', '..', '..', '..', '.env')
  };
}

/**
 * Loads environment variables deterministically independent of process.cwd().
 * Priority: existing targetEnv (OS/platform env vars) > gateway .env > root .env.
 */
export function loadGatewayEnvFiles(options: LoadEnvOptions = {}): void {
  const usingDefaults =
    !options.gatewayEnvPath &&
    !options.rootEnvPath &&
    (!options.targetEnv || options.targetEnv === process.env);

  if (usingDefaults && envFilesLoaded && !options.forceReload) return;

  const defaults = resolveGatewayEnvPaths();
  const gatewayEnvPath = options.gatewayEnvPath ?? defaults.gatewayEnvPath;
  const rootEnvPath = options.rootEnvPath ?? defaults.rootEnvPath;
  const targetEnv = options.targetEnv ?? process.env;

  if (fs.existsSync(gatewayEnvPath)) {
    dotenv.config({ path: gatewayEnvPath, processEnv: targetEnv as Record<string, string>, override: false });
  }
  if (fs.existsSync(rootEnvPath)) {
    dotenv.config({ path: rootEnvPath, processEnv: targetEnv as Record<string, string>, override: false });
  }

  if (usingDefaults) {
    envFilesLoaded = true;
  }
}

/**
 * Validates NODE_ENV against accepted environments; defaults to development only when omitted.
 */
export function validateNodeEnv(rawNodeEnv: string | undefined): ValidNodeEnv {
  if (rawNodeEnv === undefined) {
    return 'development';
  }
  const normalized = rawNodeEnv.trim().toLowerCase();
  if (!normalized || !(VALID_NODE_ENVS as readonly string[]).includes(normalized)) {
    throw new Error(
      `Configuration error: Invalid NODE_ENV "${rawNodeEnv}". Allowed values: ${VALID_NODE_ENVS.join(', ')}.`
    );
  }
  return normalized as ValidNodeEnv;
}

/**
 * Validates JWT secret strength and rejects exposed defaults or placeholders.
 * Never includes the secret value in thrown error messages.
 */
export function validateJwtSecret(rawSecret: string | undefined): string {
  if (typeof rawSecret !== 'string') {
    throw new Error('Configuration error: JWT_SECRET is required.');
  }

  const trimmed = rawSecret.trim();
  if (!trimmed) {
    throw new Error('Configuration error: JWT_SECRET must not be empty.');
  }

  if (PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(trimmed))) {
    throw new Error('Configuration error: JWT_SECRET appears to be an unconfigured placeholder value.');
  }

  if (EXPOSED_OR_WEAK_SECRETS.has(trimmed.toLowerCase())) {
    throw new Error('Configuration error: JWT_SECRET matches a known insecure or exposed legacy secret.');
  }

  if (Buffer.byteLength(trimmed, 'utf8') < MIN_JWT_SECRET_BYTES) {
    throw new Error(`Configuration error: JWT_SECRET must be at least ${MIN_JWT_SECRET_BYTES} bytes long.`);
  }

  return trimmed;
}

/**
 * Parses and validates ALLOWED_ORIGINS according to environment rules.
 */
export function parseAllowedOrigins(rawOrigins: string | undefined, nodeEnv?: string): string[] {
  const envName = validateNodeEnv(nodeEnv);
  const isProdOrStaging = envName === 'production' || envName === 'staging';
  const isTest = envName === 'test';
  const raw = (rawOrigins ?? '').trim();

  if (!raw) {
    if (isProdOrStaging) {
      throw new Error(`Configuration error: ALLOWED_ORIGINS is required when NODE_ENV=${envName}.`);
    }
    if (isTest) {
      throw new Error('Configuration error: ALLOWED_ORIGINS must be explicitly configured when NODE_ENV=test.');
    }
    return ['http://localhost:3000', 'http://localhost:3001'];
  }

  const parts = raw.split(',').map((item) => item.trim());
  const normalizedOrigins: string[] = [];

  for (const part of parts) {
    if (!part) {
      throw new Error('Configuration error: ALLOWED_ORIGINS contains an empty entry.');
    }
    if (part === '*' || part.includes('*')) {
      throw new Error('Configuration error: Wildcard origins (*) are not permitted in ALLOWED_ORIGINS.');
    }
    if (part.includes('?') || part.includes('#')) {
      throw new Error(`Configuration error: Origin "${part}" must not contain query strings or fragments.`);
    }

    let parsed: URL;
    try {
      parsed = new URL(part);
    } catch {
      throw new Error(`Configuration error: "${part}" is not a valid URL origin.`);
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Configuration error: Origin "${part}" must use http or https.`);
    }
    if (isProdOrStaging && parsed.protocol !== 'https:') {
      throw new Error(`Configuration error: Origin "${part}" must use https in ${envName} environment.`);
    }
    if (parsed.username || parsed.password) {
      throw new Error(`Configuration error: Origin "${part}" must not contain embedded credentials.`);
    }
    if (parsed.pathname !== '/') {
      throw new Error(`Configuration error: Origin "${part}" must not contain a path.`);
    }
    if (parsed.search || parsed.hash) {
      throw new Error(`Configuration error: Origin "${part}" must not contain query strings or fragments.`);
    }

    if (!normalizedOrigins.includes(parsed.origin)) {
      normalizedOrigins.push(parsed.origin);
    }
  }

  if (normalizedOrigins.length === 0) {
    throw new Error('Configuration error: ALLOWED_ORIGINS must specify at least one valid origin.');
  }

  return normalizedOrigins;
}

/**
 * Pure configuration parser and validator accepting an injected environment object
 * so configuration behaviour can be unit-tested independently.
 */
export function parseGatewayConfig(env: NodeJS.ProcessEnv): GatewayConfig {
  const nodeEnv = validateNodeEnv(env.NODE_ENV);

  const rawPort = (env.PORT || '5000').trim();
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Configuration error: Invalid PORT value "${rawPort}".`);
  }

  const jwtSecret = validateJwtSecret(env.JWT_SECRET);
  const jwtIssuer = (env.JWT_ISSUER || 'streetverse-api').trim();
  const jwtBuyerAudience = (env.JWT_BUYER_AUDIENCE || 'streetverse-buyer').trim();
  const jwtSellerAudience = (env.JWT_SELLER_AUDIENCE || 'streetverse-seller').trim();
  const jwtAdminAudience = (env.JWT_ADMIN_AUDIENCE || 'streetverse-admin').trim();
  const jwtExpiresIn = (env.JWT_EXPIRES_IN || '7d').trim();
  const jwtAdminExpiresIn = (env.JWT_ADMIN_EXPIRES_IN || '8h').trim();

  if (!jwtIssuer) {
    throw new Error('Configuration error: JWT_ISSUER must not be empty.');
  }
  if (!jwtBuyerAudience || !jwtSellerAudience || !jwtAdminAudience) {
    throw new Error('Configuration error: JWT_BUYER_AUDIENCE, JWT_SELLER_AUDIENCE, and JWT_ADMIN_AUDIENCE must not be empty.');
  }
  if (
    jwtBuyerAudience === jwtSellerAudience ||
    jwtAdminAudience === jwtBuyerAudience ||
    jwtAdminAudience === jwtSellerAudience
  ) {
    throw new Error('Configuration error: JWT Buyer, Seller, and Admin audiences must be distinct.');
  }
  if (!jwtExpiresIn || !jwtAdminExpiresIn) {
    throw new Error('Configuration error: JWT_EXPIRES_IN and JWT_ADMIN_EXPIRES_IN must not be empty.');
  }

  const allowedOrigins = parseAllowedOrigins(env.ALLOWED_ORIGINS, nodeEnv);

  const parsePositiveIntOrDefault = (rawVal: string | undefined, fallback: number, name: string): number => {
    if (rawVal === undefined || rawVal.trim() === '') return fallback;
    const parsed = Number(rawVal.trim());
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new Error(`Configuration error: Invalid ${name} "${rawVal}". Must be a positive integer.`);
    }
    return parsed;
  };

  const rawWorkerEnabled = (env.NOTIFICATION_WORKER_ENABLED ?? '').trim().toLowerCase();
  const notificationWorkerEnabled = rawWorkerEnabled
    ? rawWorkerEnabled !== 'false' && rawWorkerEnabled !== '0'
    : nodeEnv !== 'test';

  const rawRzpMode = (env.RAZORPAY_MODE ?? 'test').trim().toLowerCase();
  if (rawRzpMode !== 'test' && rawRzpMode !== 'live') {
    throw new Error(`Configuration error: Invalid RAZORPAY_MODE "${env.RAZORPAY_MODE}". Allowed values: test, live.`);
  }
  const razorpayMode: 'test' | 'live' = rawRzpMode;
  const razorpayKeyId = (env.RAZORPAY_KEY_ID ?? '').trim();
  const razorpayKeySecret = (env.RAZORPAY_KEY_SECRET ?? '').trim();
  const razorpaySubscriptionWebhookSecret = (env.RAZORPAY_SUBSCRIPTION_WEBHOOK_SECRET ?? '').trim();
  const razorpayPaymentWebhookSecret = (env.RAZORPAY_PAYMENT_WEBHOOK_SECRET ?? '').trim();
  const razorpayRouteWebhookSecret = (env.RAZORPAY_ROUTE_WEBHOOK_SECRET ?? '').trim();

  const rawRouteEnabled = (env.RAZORPAY_ROUTE_ENABLED ?? '').trim().toLowerCase();
  const razorpayRouteEnabled = rawRouteEnabled === 'true' || rawRouteEnabled === '1';

  const rawRouteLinkedAcctApi = (env.RAZORPAY_ROUTE_LINKED_ACCOUNT_API_ENABLED ?? '').trim().toLowerCase();
  const razorpayRouteLinkedAccountApiEnabled =
    rawRouteLinkedAcctApi === 'true' || rawRouteLinkedAcctApi === '1';

  const rawCommissionEnabled = (env.PLATFORM_COMMISSION_ENABLED ?? '').trim().toLowerCase();
  const platformCommissionEnabled = rawCommissionEnabled === 'true' || rawCommissionEnabled === '1';

  const rawCommissionBpsStr = (env.PLATFORM_COMMISSION_BPS ?? '').trim();
  let platformCommissionBps = 0;
  if (rawCommissionBpsStr !== '') {
    const parsedBps = Number(rawCommissionBpsStr);
    if (!Number.isInteger(parsedBps) || parsedBps < 0 || parsedBps > 10000) {
      throw new Error(
        `Configuration error: Invalid PLATFORM_COMMISSION_BPS "${rawCommissionBpsStr}". Must be an integer between 0 and 10000.`
      );
    }
    if (!platformCommissionEnabled && parsedBps > 0) {
      throw new Error(
        'Configuration error: Non-zero PLATFORM_COMMISSION_BPS is forbidden when PLATFORM_COMMISSION_ENABLED is false.'
      );
    }
    platformCommissionBps = parsedBps;
  }

  if (razorpayKeyId) {
    if (razorpayMode === 'test' && razorpayKeyId.startsWith('rzp_live_')) {
      throw new Error('Configuration error: Live RAZORPAY_KEY_ID cannot be used when RAZORPAY_MODE=test.');
    }
    if (razorpayMode === 'live' && razorpayKeyId.startsWith('rzp_test_')) {
      throw new Error('Configuration error: Test RAZORPAY_KEY_ID cannot be used when RAZORPAY_MODE=live.');
    }
  }

  const razorpayRecurringMaxYears = parsePositiveIntOrDefault(
    env.RAZORPAY_RECURRING_MAX_YEARS,
    10,
    'RAZORPAY_RECURRING_MAX_YEARS'
  );
  if (razorpayRecurringMaxYears > 100) {
    throw new Error('Configuration error: RAZORPAY_RECURRING_MAX_YEARS cannot exceed Razorpay maximum (100).');
  }

  const rawSubEnf = (env.SUBSCRIPTION_ENFORCEMENT_ENABLED ?? '').trim().toLowerCase();
  const subscriptionEnforcementEnabled = rawSubEnf === 'true' || rawSubEnf === '1';

  const rawSubWorker = (env.SUBSCRIPTION_WORKER_ENABLED ?? '').trim().toLowerCase();
  const subscriptionWorkerEnabled = rawSubWorker
    ? rawSubWorker !== 'false' && rawSubWorker !== '0'
    : nodeEnv !== 'test';

  const rawCapstoneDemoMode = (env.CAPSTONE_DEMO_MODE ?? '').trim().toLowerCase();
  const capstoneDemoMode = rawCapstoneDemoMode === 'true' || rawCapstoneDemoMode === '1';

  if (capstoneDemoMode && razorpayMode === 'live') {
    throw new Error(
      'Configuration error: CAPSTONE_DEMO_MODE must never be enabled when RAZORPAY_MODE=live.'
    );
  }
  if (capstoneDemoMode && (razorpayRouteEnabled || platformCommissionEnabled)) {
    throw new Error(
      'Configuration error: CAPSTONE_DEMO_MODE requires RAZORPAY_ROUTE_ENABLED=false and PLATFORM_COMMISSION_ENABLED=false.'
    );
  }

  const rawDeliverySimulation = (env.DELIVERY_SIMULATION_ENABLED ?? '').trim().toLowerCase();
  const deliverySimulationEnabled = rawDeliverySimulation
    ? rawDeliverySimulation !== 'false' && rawDeliverySimulation !== '0'
    : capstoneDemoMode || nodeEnv !== 'production';

  const rawOrderPayWorker = (env.ORDER_PAYMENT_WORKER_ENABLED ?? '').trim().toLowerCase();
  const orderPaymentWorkerEnabled = rawOrderPayWorker
    ? rawOrderPayWorker !== 'false' && rawOrderPayWorker !== '0'
    : nodeEnv !== 'test';

  const rawRouteWorker = (env.ROUTE_WORKER_ENABLED ?? '').trim().toLowerCase();
  const routeWorkerEnabled = rawRouteWorker
    ? rawRouteWorker !== 'false' && rawRouteWorker !== '0'
    : nodeEnv !== 'test' && razorpayRouteEnabled;

  const rawExpiryWorker = (env.ORDER_PAYMENT_EXPIRY_WORKER_ENABLED ?? '').trim().toLowerCase();
  const orderPaymentExpiryWorkerEnabled = rawExpiryWorker
    ? rawExpiryWorker !== 'false' && rawExpiryWorker !== '0'
    : nodeEnv !== 'test';

  const orderPaymentExpiryMinutes = parsePositiveIntOrDefault(
    env.ORDER_PAYMENT_EXPIRY_MINUTES,
    15,
    'ORDER_PAYMENT_EXPIRY_MINUTES'
  );
  const orderPaymentReminderMinutes = parsePositiveIntOrDefault(
    env.ORDER_PAYMENT_REMINDER_MINUTES,
    5,
    'ORDER_PAYMENT_REMINDER_MINUTES'
  );
  const rawUnpaidRestriction = (env.UNPAID_ORDER_SOFT_RESTRICTION_ENABLED ?? '').trim().toLowerCase();
  const unpaidOrderSoftRestrictionEnabled =
    rawUnpaidRestriction === 'true' || rawUnpaidRestriction === '1';
  const rawDemoManualPayment = (env.DEMO_MANUAL_PAYMENT_APPROVAL_ENABLED ?? '').trim().toLowerCase();
  const explicitDemoManualPayment =
    rawDemoManualPayment === 'true' || rawDemoManualPayment === '1';
  if (nodeEnv === 'production' && explicitDemoManualPayment && !capstoneDemoMode) {
    throw new Error(
      'Configuration error: DEMO_MANUAL_PAYMENT_APPROVAL_ENABLED must never be enabled when NODE_ENV=production.'
    );
  }
  const demoManualPaymentApprovalEnabled = capstoneDemoMode || explicitDemoManualPayment;
  if (demoManualPaymentApprovalEnabled && razorpayMode === 'live') {
    throw new Error(
      'Configuration error: Demo manual payment approval must never be enabled when RAZORPAY_MODE=live.'
    );
  }
  const unpaidOrderSoftRestrictionThreshold = parsePositiveIntOrDefault(
    env.UNPAID_ORDER_SOFT_RESTRICTION_THRESHOLD,
    3,
    'UNPAID_ORDER_SOFT_RESTRICTION_THRESHOLD'
  );

  return {
    nodeEnv,
    port,
    allowedOrigins,
    jwtSecret,
    jwtIssuer,
    jwtBuyerAudience,
    jwtSellerAudience,
    jwtAdminAudience,
    jwtExpiresIn,
    jwtAdminExpiresIn,
    redisUrl: (env.REDIS_URL || 'redis://localhost:6380').trim(),
    customerDbUrl: (env.CUSTOMER_DB_URL || 'postgresql://postgres:postgres@localhost:5433/streetverse_customer_db').trim(),
    merchantDbUrl: (env.MERCHANT_DB_URL || 'postgresql://postgres:postgres@localhost:5434/streetverse_merchant_db').trim(),
    aiEngineUrl: (env.AI_ENGINE_URL || 'http://localhost:8000').trim(),
    kycStorageDir: (env.KYC_STORAGE_DIR || path.resolve(__dirname, '..', '..', 'data', 'kyc-documents')).trim(),
    notificationWorkerEnabled,
    notificationWorkerPollMs: parsePositiveIntOrDefault(env.NOTIFICATION_WORKER_POLL_MS, 5000, 'NOTIFICATION_WORKER_POLL_MS'),
    notificationWorkerBatchSize: parsePositiveIntOrDefault(env.NOTIFICATION_WORKER_BATCH_SIZE, 20, 'NOTIFICATION_WORKER_BATCH_SIZE'),
    notificationWorkerLeaseMs: parsePositiveIntOrDefault(env.NOTIFICATION_WORKER_LEASE_MS, 30000, 'NOTIFICATION_WORKER_LEASE_MS'),
    notificationWorkerMaxAttempts: parsePositiveIntOrDefault(env.NOTIFICATION_WORKER_MAX_ATTEMPTS, 5, 'NOTIFICATION_WORKER_MAX_ATTEMPTS'),
    notificationWorkerBaseRetryMs: parsePositiveIntOrDefault(env.NOTIFICATION_WORKER_BASE_RETRY_MS, 2000, 'NOTIFICATION_WORKER_BASE_RETRY_MS'),
    notificationWorkerMaxRetryMs: parsePositiveIntOrDefault(env.NOTIFICATION_WORKER_MAX_RETRY_MS, 60000, 'NOTIFICATION_WORKER_MAX_RETRY_MS'),
    razorpayMode,
    razorpayKeyId: razorpayKeyId || undefined,
    razorpayKeySecret: razorpayKeySecret || undefined,
    razorpaySubscriptionWebhookSecret: razorpaySubscriptionWebhookSecret || undefined,
    razorpayPaymentWebhookSecret: razorpayPaymentWebhookSecret || undefined,
    razorpayRouteWebhookSecret: razorpayRouteWebhookSecret || undefined,
    razorpayRouteEnabled,
    razorpayRouteLinkedAccountApiEnabled,
    platformCommissionEnabled,
    platformCommissionBps,
    razorpayRecurringMaxYears,
    subscriptionEnforcementEnabled,
    subscriptionWorkerEnabled,
    subscriptionWorkerPollMs: parsePositiveIntOrDefault(env.SUBSCRIPTION_WORKER_POLL_MS, 5000, 'SUBSCRIPTION_WORKER_POLL_MS'),
    subscriptionWorkerBatchSize: parsePositiveIntOrDefault(env.SUBSCRIPTION_WORKER_BATCH_SIZE, 20, 'SUBSCRIPTION_WORKER_BATCH_SIZE'),
    subscriptionWorkerLeaseMs: parsePositiveIntOrDefault(env.SUBSCRIPTION_WORKER_LEASE_MS, 30000, 'SUBSCRIPTION_WORKER_LEASE_MS'),
    orderPaymentWorkerEnabled,
    orderPaymentWorkerPollMs: parsePositiveIntOrDefault(env.ORDER_PAYMENT_WORKER_POLL_MS, 5000, 'ORDER_PAYMENT_WORKER_POLL_MS'),
    orderPaymentWorkerBatchSize: parsePositiveIntOrDefault(env.ORDER_PAYMENT_WORKER_BATCH_SIZE, 20, 'ORDER_PAYMENT_WORKER_BATCH_SIZE'),
    orderPaymentWorkerLeaseMs: parsePositiveIntOrDefault(env.ORDER_PAYMENT_WORKER_LEASE_MS, 30000, 'ORDER_PAYMENT_WORKER_LEASE_MS'),
    routeWorkerEnabled,
    routeWorkerPollMs: parsePositiveIntOrDefault(env.ROUTE_WORKER_POLL_MS, 5000, 'ROUTE_WORKER_POLL_MS'),
    routeWorkerBatchSize: parsePositiveIntOrDefault(env.ROUTE_WORKER_BATCH_SIZE, 20, 'ROUTE_WORKER_BATCH_SIZE'),
    routeWorkerLeaseMs: parsePositiveIntOrDefault(env.ROUTE_WORKER_LEASE_MS, 30000, 'ROUTE_WORKER_LEASE_MS'),
    deliverySimulationEnabled,
    demoManualPaymentApprovalEnabled,
    capstoneDemoMode,
    orderPaymentExpiryMinutes,
    orderPaymentReminderMinutes,
    orderPaymentExpiryWorkerEnabled,
    orderPaymentExpiryWorkerPollMs: parsePositiveIntOrDefault(
      env.ORDER_PAYMENT_EXPIRY_WORKER_POLL_MS,
      5000,
      'ORDER_PAYMENT_EXPIRY_WORKER_POLL_MS'
    ),
    orderPaymentExpiryWorkerBatchSize: parsePositiveIntOrDefault(
      env.ORDER_PAYMENT_EXPIRY_WORKER_BATCH_SIZE,
      20,
      'ORDER_PAYMENT_EXPIRY_WORKER_BATCH_SIZE'
    ),
    orderPaymentExpiryWorkerLeaseMs: parsePositiveIntOrDefault(
      env.ORDER_PAYMENT_EXPIRY_WORKER_LEASE_MS,
      30000,
      'ORDER_PAYMENT_EXPIRY_WORKER_LEASE_MS'
    ),
    unpaidOrderSoftRestrictionEnabled,
    unpaidOrderSoftRestrictionThreshold
  };
}

/**
 * Loads env files and returns validated runtime configuration.
 */
export function bootstrapGatewayConfig(): GatewayConfig {
  loadGatewayEnvFiles();
  return parseGatewayConfig(process.env);
}
