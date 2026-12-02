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

export interface RazorpayLinkedAccountEntity {
  id: string;
  type?: string;
  status?: string;
  email?: string;
  phone?: string;
  legal_business_name?: string;
  business_type?: string;
  reference_id?: string;
  notes?: Record<string, unknown>;
  created_at?: number;
}

export interface RazorpayStakeholderEntity {
  id: string;
  entity?: string;
  name?: string;
  email?: string;
  kyc?: { pan?: string };
}

export interface RazorpayRouteProductEntity {
  id: string;
  product_name?: string;
  activation_status?: string;
  requested_configuration?: Record<string, unknown>;
  active_configuration?: Record<string, unknown>;
  requirements?: Array<Record<string, unknown>>;
  tnc?: { id?: string; accepted?: boolean; accepted_at?: number };
}

export interface RazorpayTransferEntity {
  id: string;
  entity: string;
  status?: string;
  source?: string;
  recipient?: string;
  amount: number;
  currency: string;
  amount_reversed?: number;
  fees?: number;
  tax?: number;
  on_hold?: boolean;
  on_hold_until?: number | null;
  settlement_status?: 'pending' | 'on_hold' | 'settled' | string;
  recipient_settlement_id?: string | null;
  linked_account_notes?: string[];
  notes?: Record<string, unknown>;
  error?: { code?: string; description?: string; reason?: string } | null;
  processed_at?: number | null;
  created_at?: number;
}

export interface RazorpayTransferReversalEntity {
  id: string;
  entity: string;
  transfer_id: string;
  amount: number;
  currency: string;
  status?: string;
  notes?: Record<string, unknown>;
  created_at?: number;
}

export interface RazorpayRefundEntity {
  id: string;
  entity: string;
  amount: number;
  currency: string;
  payment_id: string;
  status: string;
  speed_requested?: string;
  speed_processed?: string;
  notes?: Record<string, unknown>;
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

  // Razorpay Route v2 Linked Accounts & Route Product Configuration (optional on minimal mocks)
  createLinkedAccount?(params: {
    email: string;
    phone: string;
    legalBusinessName: string;
    businessType: string;
    contactName: string;
    referenceId: string;
    profile?: Record<string, unknown>;
    legalInfo?: Record<string, unknown>;
    notes?: Record<string, string>;
  }): Promise<RazorpayLinkedAccountEntity>;
  fetchLinkedAccount?(accountId: string): Promise<RazorpayLinkedAccountEntity>;
  createStakeholder?(
    accountId: string,
    params: {
      name: string;
      email: string;
      phonePrimary?: string;
      pan?: string;
      relationship?: { director?: boolean; executive?: boolean };
    }
  ): Promise<RazorpayStakeholderEntity>;
  requestRouteProduct?(
    accountId: string,
    params?: { productName?: 'route'; tncAccepted?: boolean }
  ): Promise<RazorpayRouteProductEntity>;
  fetchRouteProduct?(accountId: string, productId: string): Promise<RazorpayRouteProductEntity>;
  updateRouteProduct?(
    accountId: string,
    productId: string,
    params: {
      beneficiaryName: string;
      accountNumber: string;
      ifscCode: string;
    }
  ): Promise<RazorpayRouteProductEntity>;

  // Razorpay Route Transfers & Reversals + Refunds
  createPaymentTransfer?(
    paymentId: string,
    params: {
      transfers: Array<{
        account: string;
        amount: number;
        currency: 'INR';
        notes?: Record<string, string>;
        linked_account_notes?: string[];
        on_hold?: boolean;
        on_hold_until?: number;
      }>;
    }
  ): Promise<{ entity?: string; count?: number; items: RazorpayTransferEntity[] }>;
  fetchPaymentTransfers?(paymentId: string): Promise<RazorpayTransferEntity[]>;
  fetchTransfer?(transferId: string, options?: { expandRecipientSettlement?: boolean }): Promise<RazorpayTransferEntity>;
  createTransferReversal?(
    transferId: string,
    params: { amount: number; notes?: Record<string, string> }
  ): Promise<RazorpayTransferReversalEntity>;
  createPaymentRefund?(
    paymentId: string,
    params: {
      amount?: number;
      speed?: 'normal' | 'optimum';
      reverseAll?: boolean;
      notes?: Record<string, string>;
      receipt?: string;
    }
  ): Promise<RazorpayRefundEntity>;
  fetchRefund?(refundId: string): Promise<RazorpayRefundEntity>;
  fetchPaymentRefunds?(paymentId: string): Promise<RazorpayRefundEntity[]>;
}

const SENSITIVE_INSTRUMENT_KEYS = new Set([
  'card',
  'card_id',
  'upi',
  'vpa',
  'token_id',
  'token',
  'bank',
  'bank_account',
  'bank_details',
  'beneficiary_account_number',
  'settlements',
  'netbanking',
  'wallet',
  'account_number',
  'ifsc',
  'ifsc_code',
  'pan',
  'gstin',
  'cin',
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

/**
 * Builds the canonical Razorpay Subscription Checkout signature payload: `<subscription_id>|<payment_id>`.
 */
export function buildSubscriptionCheckoutSignaturePayload(params: {
  razorpaySubscriptionId: string;
  razorpayPaymentId: string;
}): string {
  return `${params.razorpaySubscriptionId.trim()}|${params.razorpayPaymentId.trim()}`;
}

/**
 * Verifies the `razorpay_signature` returned by Razorpay Subscription Checkout using
 * HMAC-SHA256 over `<subscription_id>|<payment_id>` keyed with `RAZORPAY_KEY_SECRET`,
 * compared in constant time. Secrets never leave the server.
 */
export function verifySubscriptionCheckoutSignature(params: {
  razorpaySubscriptionId: string;
  razorpayPaymentId: string;
  signature: string | string[] | undefined;
  keySecret: string | undefined;
}): { valid: true } | { valid: false; reason: string } {
  const secret = typeof params.keySecret === 'string' ? params.keySecret.trim() : '';
  if (!secret) {
    return { valid: false, reason: 'Razorpay key secret is not configured.' };
  }

  const subId = typeof params.razorpaySubscriptionId === 'string' ? params.razorpaySubscriptionId.trim() : '';
  const paymentId = typeof params.razorpayPaymentId === 'string' ? params.razorpayPaymentId.trim() : '';
  if (!subId || subId.length > 80 || !paymentId || paymentId.length > 80) {
    return { valid: false, reason: 'Razorpay subscription and payment IDs are required.' };
  }

  const rawSig = Array.isArray(params.signature) ? params.signature[0] : params.signature;
  const trimmedSig = typeof rawSig === 'string' ? rawSig.trim().toLowerCase() : '';
  if (!trimmedSig || !/^[0-9a-f]{64}$/.test(trimmedSig)) {
    return { valid: false, reason: 'Missing or malformed razorpay_signature.' };
  }

  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(buildSubscriptionCheckoutSignaturePayload({ razorpaySubscriptionId: subId, razorpayPaymentId: paymentId }))
    .digest('hex')
    .toLowerCase();

  const actualBuf = Buffer.from(trimmedSig, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) {
    return { valid: false, reason: 'Subscription checkout signature length mismatch.' };
  }
  if (!crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    return { valid: false, reason: 'Subscription checkout signature mismatch.' };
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
  const baseRoot = baseUrl.endsWith('/v1') ? baseUrl.slice(0, -3) : baseUrl;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;

  async function requestFullUrl<T>(
    method: 'GET' | 'POST' | 'PATCH',
    fullUrl: string,
    body?: Record<string, unknown>
  ): Promise<T> {
    const creds = resolveRazorpayCredentials(config);
    const basicToken = Buffer.from(`${creds.keyId}:${creds.keySecret}`, 'utf8').toString('base64');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetchImpl(fullUrl, {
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

  function request<T>(method: 'GET' | 'POST' | 'PATCH', reqPath: string, body?: Record<string, unknown>): Promise<T> {
    return requestFullUrl<T>(method, `${baseUrl}${reqPath}`, body);
  }

  function requestV2<T>(method: 'GET' | 'POST' | 'PATCH', reqPath: string, body?: Record<string, unknown>): Promise<T> {
    return requestFullUrl<T>(method, `${baseRoot}/v2${reqPath}`, body);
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
    },
    createLinkedAccount(params): Promise<RazorpayLinkedAccountEntity> {
      return requestV2<RazorpayLinkedAccountEntity>('POST', '/accounts', {
        email: params.email,
        phone: params.phone,
        type: 'route',
        legal_business_name: params.legalBusinessName,
        business_type: params.businessType,
        contact_name: params.contactName,
        reference_id: params.referenceId,
        ...(params.profile ? { profile: params.profile } : {}),
        ...(params.legalInfo ? { legal_info: params.legalInfo } : {}),
        ...(params.notes ? { notes: params.notes } : {})
      });
    },
    fetchLinkedAccount(accountId: string): Promise<RazorpayLinkedAccountEntity> {
      return requestV2<RazorpayLinkedAccountEntity>('GET', `/accounts/${encodeURIComponent(accountId)}`);
    },
    createStakeholder(accountId: string, params): Promise<RazorpayStakeholderEntity> {
      return requestV2<RazorpayStakeholderEntity>(
        'POST',
        `/accounts/${encodeURIComponent(accountId)}/stakeholders`,
        {
          name: params.name,
          email: params.email,
          ...(params.relationship ? { relationship: params.relationship } : {}),
          ...(params.phonePrimary ? { phone: { primary: params.phonePrimary } } : {}),
          ...(params.pan ? { kyc: { pan: params.pan } } : {})
        }
      );
    },
    requestRouteProduct(accountId: string, params = {}): Promise<RazorpayRouteProductEntity> {
      return requestV2<RazorpayRouteProductEntity>(
        'POST',
        `/accounts/${encodeURIComponent(accountId)}/products`,
        {
          product_name: params.productName ?? 'route',
          tnc_accepted: params.tncAccepted ?? true
        }
      );
    },
    fetchRouteProduct(accountId: string, productId: string): Promise<RazorpayRouteProductEntity> {
      return requestV2<RazorpayRouteProductEntity>(
        'GET',
        `/accounts/${encodeURIComponent(accountId)}/products/${encodeURIComponent(productId)}`
      );
    },
    updateRouteProduct(accountId: string, productId: string, params): Promise<RazorpayRouteProductEntity> {
      return requestV2<RazorpayRouteProductEntity>(
        'PATCH',
        `/accounts/${encodeURIComponent(accountId)}/products/${encodeURIComponent(productId)}`,
        {
          settlements: {
            account_number: params.accountNumber,
            ifsc_code: params.ifscCode,
            beneficiary_name: params.beneficiaryName
          },
          tnc_accepted: true
        }
      );
    },
    createPaymentTransfer(paymentId: string, params) {
      return request<{ entity?: string; count?: number; items: RazorpayTransferEntity[] }>(
        'POST',
        `/payments/${encodeURIComponent(paymentId)}/transfers`,
        { transfers: params.transfers }
      );
    },
    async fetchPaymentTransfers(paymentId: string): Promise<RazorpayTransferEntity[]> {
      const res = await request<{ entity?: string; items?: RazorpayTransferEntity[] }>(
        'GET',
        `/payments/${encodeURIComponent(paymentId)}/transfers`
      );
      return Array.isArray(res?.items) ? res.items : [];
    },
    fetchTransfer(transferId: string, options?: { expandRecipientSettlement?: boolean }): Promise<RazorpayTransferEntity> {
      const suffix = options?.expandRecipientSettlement ? '?expand[]=recipient_settlement' : '';
      return request<RazorpayTransferEntity>('GET', `/transfers/${encodeURIComponent(transferId)}${suffix}`);
    },
    createTransferReversal(transferId: string, params): Promise<RazorpayTransferReversalEntity> {
      return request<RazorpayTransferReversalEntity>(
        'POST',
        `/transfers/${encodeURIComponent(transferId)}/reversals`,
        {
          amount: params.amount,
          ...(params.notes ? { notes: params.notes } : {})
        }
      );
    },
    createPaymentRefund(paymentId: string, params): Promise<RazorpayRefundEntity> {
      return request<RazorpayRefundEntity>('POST', `/payments/${encodeURIComponent(paymentId)}/refund`, {
        ...(params.amount !== undefined ? { amount: params.amount } : {}),
        ...(params.speed ? { speed: params.speed } : {}),
        ...(params.reverseAll ? { reverse_all: true } : {}),
        ...(params.receipt ? { receipt: params.receipt } : {}),
        ...(params.notes ? { notes: params.notes } : {})
      });
    },
    fetchRefund(refundId: string): Promise<RazorpayRefundEntity> {
      return request<RazorpayRefundEntity>('GET', `/refunds/${encodeURIComponent(refundId)}`);
    },
    async fetchPaymentRefunds(paymentId: string): Promise<RazorpayRefundEntity[]> {
      const res = await request<{ entity?: string; items?: RazorpayRefundEntity[] }>(
        'GET',
        `/payments/${encodeURIComponent(paymentId)}/refunds`
      );
      return Array.isArray(res?.items) ? res.items : [];
    }
  };
}
