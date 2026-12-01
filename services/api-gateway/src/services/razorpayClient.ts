import crypto from 'crypto';
import { GatewayConfig } from '../config/env';

/**
 * Official Razorpay Subscriptions REST Client & Webhook Signature Verifier.
 *
 * Security & Scope Boundaries:
 * - Runs strictly server-side using HTTP Basic auth (`RAZORPAY_KEY_ID:RAZORPAY_KEY_SECRET`).
 * - Validates key prefix against `RAZORPAY_MODE` (`test` vs `live`) to prevent cross-env accidents.
 * - Fails explicitly with `PROVIDER_NOT_CONFIGURED` (503) when credentials are absent (never simulates active billing).
 * - Redacts payment instruments (card, vpa, bank, tokens) and credentials from persisted snapshots/logs.
 */

const RAZORPAY_API_BASE = 'https://api.razorpay.com/v1';
const DEFAULT_PROVIDER_TIMEOUT_MS = 10000;

export interface RazorpayPlanEntity {
  id: string;
  entity: string;
  interval: number;
  period: string;
  item: {
    id?: string;
    name: string;
    amount: number;
    currency: string;
    description?: string | null;
  };
  notes?: Record<string, unknown>;
  created_at?: number;
}

export interface RazorpaySubscriptionEntity {
  id: string;
  entity: string;
  plan_id: string;
  status: string;
  current_start: number | null;
  current_end: number | null;
  ended_at: number | null;
  quantity: number;
  notes?: Record<string, unknown>;
  charge_at: number | null;
  start_at: number | null;
  end_at: number | null;
  paid_count: number;
  total_count: number;
  remaining_count?: number;
  short_url: string | null;
  expire_by?: number | null;
  created_at?: number;
}

export interface RazorpayOrderEntity {
  id: string;
  entity: string;
  amount: number;
  amount_paid?: number;
  amount_due?: number;
  currency: string;
  receipt?: string | null;
  status: string;
  notes?: Record<string, unknown>;
  created_at?: number;
}

export interface RazorpayPaymentEntity {
  id: string;
  entity: string;
  amount: number;
  currency: string;
  status: string;
  order_id: string | null;
  invoice_id?: string | null;
  method?: string;
  captured: boolean;
  amount_refunded?: number;
  error_code?: string | null;
  error_description?: string | null;
  created_at?: number;
}

export class RazorpayProviderError extends Error {
  public readonly code:
    | 'PROVIDER_NOT_CONFIGURED'
    | 'PROVIDER_ENVIRONMENT_MISMATCH'
    | 'PROVIDER_TIMEOUT'
    | 'PROVIDER_UNAVAILABLE'
    | 'PROVIDER_BAD_REQUEST'
    | 'PROVIDER_NOT_FOUND';
  public readonly status: 400 | 404 | 502 | 503 | 504;

  constructor(
    code: RazorpayProviderError['code'],
    status: 400 | 404 | 502 | 503 | 504,
    message: string
  ) {
    super(message);
    this.name = 'RazorpayProviderError';
    this.code = code;
    this.status = status;
    Object.setPrototypeOf(this, RazorpayProviderError.prototype);
  }
}

export interface RazorpayClient {
  readonly mode: 'test' | 'live';
  isConfigured(): boolean;
  fetchPlan(planId: string): Promise<RazorpayPlanEntity>;
  createSubscription(params: {
    planId: string;
    totalCount: number;
    customerNotify: boolean;
    notes?: Record<string, string>;
    expireByUnix?: number;
  }): Promise<RazorpaySubscriptionEntity>;
  fetchSubscription(subscriptionId: string): Promise<RazorpaySubscriptionEntity>;
  cancelSubscription(
    subscriptionId: string,
    params: { cancelAtCycleEnd: boolean }
  ): Promise<RazorpaySubscriptionEntity>;
  createOrder(params: {
    amountMinor: number;
    currency: 'INR';
    receipt: string;
    notes?: Record<string, string>;
  }): Promise<RazorpayOrderEntity>;
  fetchOrder(orderId: string): Promise<RazorpayOrderEntity>;
  fetchPayment(paymentId: string): Promise<RazorpayPaymentEntity>;
  findOrdersByReceipt(receipt: string): Promise<RazorpayOrderEntity[]>;
}

const SENSITIVE_INSTRUMENT_KEYS = new Set([
  'card',
  'card_id',
  'upi',
  'vpa',
  'token_id',
  'token',
  'bank',
  'netbanking',
  'wallet',
  'account_number',
  'ifsc',
  'cvv',
  'pin',
  'secret',
  'key_secret',
  'authorization'
]);

/**
 * Strips payment instruments (cards, UPI VPA, bank accounts, tokens) and secrets
 * before storing webhook payloads or snapshots cleanly in PostgreSQL.
 */
export function scrubRazorpayPayload<T>(input: T, depth = 0): T {
  if (depth > 8 || input === null || input === undefined) {
    return input;
  }
  if (Array.isArray(input)) {
    return input.map((item) => scrubRazorpayPayload(item, depth + 1)) as unknown as T;
  }
  if (typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(input as Record<string, unknown>)) {
      const lower = key.toLowerCase();
      if (SENSITIVE_INSTRUMENT_KEYS.has(lower)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = scrubRazorpayPayload(val, depth + 1);
      }
    }
    return out as T;
  }
  return input;
}

/**
 * Verifies Razorpay's `X-Razorpay-Signature` HMAC-SHA256 hex digest computed over
 * the untouched raw HTTP request body bytes (`Buffer`), using constant-time comparison.
 */
export function verifyRazorpayWebhookSignature(params: {
  rawBody: Buffer;
  signatureHeader: string | string[] | undefined;
  webhookSecret: string | undefined;
}): { valid: true } | { valid: false; reason: string } {
  const secret = typeof params.webhookSecret === 'string' ? params.webhookSecret.trim() : '';
  if (!secret) {
    return { valid: false, reason: 'Webhook secret is not configured.' };
  }

  const rawSig = Array.isArray(params.signatureHeader)
    ? params.signatureHeader[0]
    : params.signatureHeader;
  const trimmedSig = typeof rawSig === 'string' ? rawSig.trim().toLowerCase() : '';
  if (!trimmedSig || !/^[0-9a-f]{64}$/.test(trimmedSig)) {
    return { valid: false, reason: 'Missing or malformed X-Razorpay-Signature header.' };
  }

  if (!Buffer.isBuffer(params.rawBody) || params.rawBody.length === 0) {
    return { valid: false, reason: 'Webhook raw body is empty.' };
  }

  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(params.rawBody)
    .digest('hex')
    .toLowerCase();

  const actualBuf = Buffer.from(trimmedSig, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) {
    return { valid: false, reason: 'Webhook signature length mismatch.' };
  }

  if (!crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    return { valid: false, reason: 'Webhook signature mismatch.' };
  }

  return { valid: true };
}

/**
 * Builds the canonical Razorpay Standard Checkout signature payload: `<order_id>|<payment_id>`.
 * Exposed for tests and deterministic re-computation; never includes secrets.
 */
export function buildCheckoutSignaturePayload(params: {
  razorpayOrderId: string;
  razorpayPaymentId: string;
}): string {
  return `${params.razorpayOrderId.trim()}|${params.razorpayPaymentId.trim()}`;
}

/**
 * Verifies the `razorpay_signature` returned by Razorpay Standard Checkout using
 * HMAC-SHA256 over `<order_id>|<payment_id>` keyed with `RAZORPAY_KEY_SECRET`,
 * compared in constant time. Secrets never leave the server.
 */
export function verifyCheckoutPaymentSignature(params: {
  razorpayOrderId: string;
  razorpayPaymentId: string;
  signature: string | string[] | undefined;
  keySecret: string | undefined;
}): { valid: true } | { valid: false; reason: string } {
  const secret = typeof params.keySecret === 'string' ? params.keySecret.trim() : '';
  if (!secret) {
    return { valid: false, reason: 'Razorpay key secret is not configured.' };
  }

  const orderId = typeof params.razorpayOrderId === 'string' ? params.razorpayOrderId.trim() : '';
  const paymentId = typeof params.razorpayPaymentId === 'string' ? params.razorpayPaymentId.trim() : '';
  if (!orderId || orderId.length > 80 || !paymentId || paymentId.length > 80) {
    return { valid: false, reason: 'Razorpay order and payment IDs are required.' };
  }

  const rawSig = Array.isArray(params.signature) ? params.signature[0] : params.signature;
  const trimmedSig = typeof rawSig === 'string' ? rawSig.trim().toLowerCase() : '';
  if (!trimmedSig || !/^[0-9a-f]{64}$/.test(trimmedSig)) {
    return { valid: false, reason: 'Missing or malformed razorpay_signature.' };
  }

  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(buildCheckoutSignaturePayload({ razorpayOrderId: orderId, razorpayPaymentId: paymentId }))
    .digest('hex')
    .toLowerCase();

  const actualBuf = Buffer.from(trimmedSig, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) {
    return { valid: false, reason: 'Checkout signature length mismatch.' };
  }
  if (!crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    return { valid: false, reason: 'Checkout signature mismatch.' };
  }

  return { valid: true };
}

export interface CreateRazorpayClientOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  baseUrl?: string;
}

export function resolveRazorpayCredentials(config: Pick<GatewayConfig, 'razorpayMode' | 'razorpayKeyId' | 'razorpayKeySecret'>): {
  mode: 'test' | 'live';
  keyId: string;
  keySecret: string;
} {
  const mode: 'test' | 'live' = config.razorpayMode === 'live' ? 'live' : 'test';
  const keyId = (config.razorpayKeyId || '').trim();
  const keySecret = (config.razorpayKeySecret || '').trim();

  if (!keyId || !keySecret) {
    throw new RazorpayProviderError(
      'PROVIDER_NOT_CONFIGURED',
      503,
      `Razorpay payments are not configured for ${mode} mode. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET on the server.`
    );
  }

  if (mode === 'test' && keyId.startsWith('rzp_live_')) {
    throw new RazorpayProviderError(
      'PROVIDER_ENVIRONMENT_MISMATCH',
      503,
      'Live Razorpay key ID cannot be used while RAZORPAY_MODE=test.'
    );
  }
  if (mode === 'live' && keyId.startsWith('rzp_test_')) {
    throw new RazorpayProviderError(
      'PROVIDER_ENVIRONMENT_MISMATCH',
      503,
      'Test Razorpay key ID cannot be used while RAZORPAY_MODE=live.'
    );
  }

  return { mode, keyId, keySecret };
}

export function createRazorpayClient(
  config: Pick<GatewayConfig, 'razorpayMode' | 'razorpayKeyId' | 'razorpayKeySecret'>,
  options: CreateRazorpayClientOptions = {}
): RazorpayClient {
  const mode: 'test' | 'live' = config.razorpayMode === 'live' ? 'live' : 'test';
  const baseUrl = (options.baseUrl || RAZORPAY_API_BASE).replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;

  async function request<T>(method: 'GET' | 'POST', reqPath: string, body?: Record<string, unknown>): Promise<T> {
    const creds = resolveRazorpayCredentials(config);
    const basicToken = Buffer.from(`${creds.keyId}:${creds.keySecret}`, 'utf8').toString('base64');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetchImpl(`${baseUrl}${reqPath}`, {
        method,
        headers: {
          Authorization: `Basic ${basicToken}`,
          'Content-Type': 'application/json'
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal
      });

      let json: any = null;
      try {
        json = await res.json();
      } catch {
        json = null;
      }

      if (!res.ok) {
        const providerDesc =
          typeof json?.error?.description === 'string' && json.error.description.trim()
            ? json.error.description.trim()
            : `Razorpay API returned HTTP ${res.status}.`;
        if (res.status === 404) {
          throw new RazorpayProviderError('PROVIDER_NOT_FOUND', 404, providerDesc);
        }
        if (res.status >= 400 && res.status < 500) {
          throw new RazorpayProviderError('PROVIDER_BAD_REQUEST', 400, providerDesc);
        }
        throw new RazorpayProviderError('PROVIDER_UNAVAILABLE', 502, providerDesc);
      }

      return json as T;
    } catch (err: any) {
      if (err instanceof RazorpayProviderError) {
        throw err;
      }
      if (err?.name === 'AbortError') {
        throw new RazorpayProviderError(
          'PROVIDER_TIMEOUT',
          504,
          'Razorpay API request timed out.'
        );
      }
      throw new RazorpayProviderError(
        'PROVIDER_UNAVAILABLE',
        502,
        'Unable to reach Razorpay API right now.'
      );
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    mode,
    isConfigured(): boolean {
      try {
        resolveRazorpayCredentials(config);
        return true;
      } catch {
        return false;
      }
    },
    fetchPlan(planId: string): Promise<RazorpayPlanEntity> {
      return request<RazorpayPlanEntity>('GET', `/plans/${encodeURIComponent(planId)}`);
    },
    createSubscription(params: {
      planId: string;
      totalCount: number;
      customerNotify: boolean;
      notes?: Record<string, string>;
      expireByUnix?: number;
    }): Promise<RazorpaySubscriptionEntity> {
      const payload: Record<string, unknown> = {
        plan_id: params.planId,
        total_count: params.totalCount,
        quantity: 1,
        customer_notify: params.customerNotify,
        ...(params.expireByUnix ? { expire_by: params.expireByUnix } : {}),
        ...(params.notes ? { notes: params.notes } : {})
      };
      return request<RazorpaySubscriptionEntity>('POST', '/subscriptions', payload);
    },
    fetchSubscription(subscriptionId: string): Promise<RazorpaySubscriptionEntity> {
      return request<RazorpaySubscriptionEntity>('GET', `/subscriptions/${encodeURIComponent(subscriptionId)}`);
    },
    cancelSubscription(subscriptionId: string, params: { cancelAtCycleEnd: boolean }): Promise<RazorpaySubscriptionEntity> {
      return request<RazorpaySubscriptionEntity>('POST', `/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`, {
        cancel_at_cycle_end: params.cancelAtCycleEnd
      });
    },
    createOrder(params: {
      amountMinor: number;
      currency: 'INR';
      receipt: string;
      notes?: Record<string, string>;
    }): Promise<RazorpayOrderEntity> {
      const payload: Record<string, unknown> = {
        amount: params.amountMinor,
        currency: params.currency,
        receipt: params.receipt,
        ...(params.notes ? { notes: params.notes } : {})
      };
      return request<RazorpayOrderEntity>('POST', '/orders', payload);
    },
    fetchOrder(orderId: string): Promise<RazorpayOrderEntity> {
      return request<RazorpayOrderEntity>('GET', `/orders/${encodeURIComponent(orderId)}`);
    },
    fetchPayment(paymentId: string): Promise<RazorpayPaymentEntity> {
      return request<RazorpayPaymentEntity>('GET', `/payments/${encodeURIComponent(paymentId)}`);
    },
    async findOrdersByReceipt(receipt: string): Promise<RazorpayOrderEntity[]> {
      const res = await request<{ entity?: string; items?: RazorpayOrderEntity[] }>(
        'GET',
        `/orders?receipt=${encodeURIComponent(receipt)}&count=10`
      );
      return Array.isArray(res?.items) ? res.items : [];
    }
  };
}
