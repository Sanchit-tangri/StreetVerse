import crypto from 'crypto';
import { StrictPgClient, StrictPgPool, withPgTransaction } from '../db/postgres';
import { GatewayConfig } from '../config/env';
import { parseCartUuid } from './cart';
import { getOrderDetail, Order } from './orders';
import { sanitizeErrorForLog } from '../utils/infraErrors';
import { appendOrderFulfilmentAudit, hasActiveDemoPaymentRecord } from './fulfilment';
import {
  getOrderRefundSummaries,
  MarketplaceRefundSummaryRecord,
  recordOrderCapturedSettlementObligation
} from './marketplaceSettlement';
import {
  RazorpayClient,
  RazorpayOrderEntity,
  RazorpayPaymentEntity,
  RazorpayProviderError,
  resolveRazorpayCredentials,
  scrubRazorpayPayload,
  verifyCheckoutPaymentSignature,
  verifyRazorpayWebhookSignature
} from './razorpayClient';

/**
 * Phase 2.4B: Buyer UPI Order Payments (Razorpay Standard Checkout).
 *
 * Invariants:
 * - A local `order_payment_attempts` row is persisted BEFORE the Razorpay Order call.
 * - Provider order amounts are validated against the server-computed payable total (integer paise).
 * - `buyer_orders.payment_status` only becomes COMPLETED after a verified captured payment
 *   (Checkout signature + provider fetch, or a signed webhook).
 * - Authorized is NEVER treated as captured.
 * - CAPTURED never regresses to FAILED.
 * - Secrets never leave the server; only the public `key_id` is returned to the browser.
 */

export class OrderPaymentDomainError extends Error {
  public readonly status: 400 | 404 | 409 | 422 | 502 | 503 | 504;
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    status: 400 | 404 | 409 | 422 | 502 | 503 | 504,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'OrderPaymentDomainError';
    this.status = status;
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, OrderPaymentDomainError.prototype);
  }
}

export const ORDER_PAYMENT_ATTEMPT_STATUSES = [
  'CREATED',
  'PENDING',
  'AUTHORIZED',
  'CAPTURED',
  'FAILED',
  'CANCELLED',
  'EXPIRED',
  'RECONCILIATION_REQUIRED'
] as const;

export type OrderPaymentAttemptStatus = (typeof ORDER_PAYMENT_ATTEMPT_STATUSES)[number];
export type ProviderEnv = 'test' | 'live';

const ACTIVE_ATTEMPT_STATUSES = ['CREATED', 'PENDING', 'AUTHORIZED', 'RECONCILIATION_REQUIRED'] as const;

export interface OrderPaymentAttemptView {
  id: string;
  orderId: string;
  status: OrderPaymentAttemptStatus;
  amountMinor: number;
  currency: 'INR';
  providerEnv: ProviderEnv;
  attemptNumber: number;
  razorpayOrderId: string | null;
  razorpayPaymentId: string | null;
  providerStatus: string | null;
  failureCode: string | null;
  failureDescription: string | null;
  checkoutSignatureVerified: boolean;
  authorizedAt: string | null;
  capturedAt: string | null;
  failedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OrderPaymentCheckoutConfig {
  keyId: string;
  razorpayOrderId: string;
  amountMinor: number;
  currency: 'INR';
  name: string;
  description: string;
  orderId: string;
  storeName: string;
  attemptId: string;
}

export interface CreateOrderPaymentResult {
  replay: boolean;
  resumed: boolean;
  reconciled: boolean;
  checkout: OrderPaymentCheckoutConfig;
  attempt: OrderPaymentAttemptView;
}

export interface OrderPaymentStatusView {
  orderId: string;
  storeId: string;
  storeName: string;
  orderStatus: string;
  fulfilmentOption: string;
  fulfilmentApprovalStatus: string;
  fulfilmentStage: string;
  paymentMethod: string;
  paymentStatus: string;
  paymentDueAt: string | null;
  paymentExpiredAt: string | null;
  lateCaptureReconciliationRequired: boolean;
  subtotalMinor: number;
  deliveryFeeStatus: string;
  deliveryFeeMinor: number | null;
  totalMinor: number;
  payableAmountMinor: number | null;
  canPay: boolean;
  blockedCode: string | null;
  blockedMessage: string | null;
  providerConfigured: boolean;
  razorpayKeyId: string | null;
  currency: 'INR';
  latestAttempt: OrderPaymentAttemptView | null;
  resumeCheckout: OrderPaymentCheckoutConfig | null;
  isDemoPaymentApproved?: boolean;
  demoPaymentApproval?: {
    approvalMode: 'DEMO_MANUAL';
    isDemo: true;
    status: 'APPROVED';
    reason: string;
    approvedAt: string;
  } | null;
  refundSummary?: {
    totalRefundedMinor: number;
    refunds: MarketplaceRefundSummaryRecord[];
  };
}

export interface OrderPaymentEligibilityInput {
  orderStatus: string;
  paymentMethod: string;
  paymentStatus: string;
  deliveryFeeStatus: string;
  deliveryFeeMinor: number | null;
  subtotalMinor: number;
  totalMinor: number;
  paymentDueAt?: string | Date | null;
  paymentExpiredAt?: string | Date | null;
  demoPaymentApproved?: boolean;
  nowMs?: number;
}

export type OrderPaymentEligibilityResult =
  | { eligible: true; amountMinor: number }
  | { eligible: false; code: string; message: string; status: 409 | 422 };

// ===========================================================================
// Input Parsing & Validation
// ===========================================================================

const MAX_ID_LENGTH = 80;
const HEX_64 = /^[0-9a-f]{64}$/i;

export function parsePaymentIdempotencyKey(bodyValue: unknown, headerValue: unknown): string | null {
  const raw =
    bodyValue !== undefined && bodyValue !== null
      ? bodyValue
      : typeof headerValue === 'string'
        ? headerValue
        : Array.isArray(headerValue)
          ? headerValue[0]
          : null;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new OrderPaymentDomainError('INVALID_IDEMPOTENCY_KEY', 400, 'Idempotency key must be a string.');
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > 120) {
    throw new OrderPaymentDomainError(
      'INVALID_IDEMPOTENCY_KEY',
      400,
      'Idempotency key must not exceed 120 characters.'
    );
  }
  return trimmed;
}

export interface ParsedPaymentVerification {
  razorpayOrderId: string;
  razorpayPaymentId: string;
  razorpaySignature: string;
}

export function parsePaymentVerificationInput(body: Record<string, unknown>): ParsedPaymentVerification {
  const b = body || {};
  const readString = (camel: unknown, snake: unknown): string => {
    const raw = typeof camel === 'string' && camel.trim() ? camel : snake;
    return typeof raw === 'string' ? raw.trim() : '';
  };
  const orderId = readString(b.razorpayOrderId, b.razorpay_order_id);
  const paymentId = readString(b.razorpayPaymentId, b.razorpay_payment_id);
  const signature = readString(b.razorpaySignature, b.razorpay_signature);

  if (!orderId || orderId.length > MAX_ID_LENGTH) {
    throw new OrderPaymentDomainError('INVALID_PAYMENT_VERIFICATION', 400, 'razorpayOrderId is required.');
  }
  if (!paymentId || paymentId.length > MAX_ID_LENGTH) {
    throw new OrderPaymentDomainError('INVALID_PAYMENT_VERIFICATION', 400, 'razorpayPaymentId is required.');
  }
  if (!signature || signature.length > 256 || !HEX_64.test(signature)) {
    throw new OrderPaymentDomainError(
      'INVALID_PAYMENT_VERIFICATION',
      400,
      'razorpaySignature must be a 64-character hex HMAC digest.'
    );
  }
  return { razorpayOrderId: orderId, razorpayPaymentId: paymentId, razorpaySignature: signature.toLowerCase() };
}

// ===========================================================================
// Eligibility (pure, exported for tests)
// ===========================================================================

export function evaluateOrderPaymentEligibility(
  input: OrderPaymentEligibilityInput
): OrderPaymentEligibilityResult {
  if (input.paymentMethod !== 'UPI') {
    return {
      eligible: false,
      code: 'PAYMENT_METHOD_UNSUPPORTED',
      message: 'Only UPI orders can be paid online. Cash on Delivery orders are settled on delivery.',
      status: 409
    };
  }

  if (input.orderStatus === 'REJECTED' || input.orderStatus === 'CANCELLED' || input.orderStatus === 'EXPIRED') {
    return {
      eligible: false,
      code: 'ORDER_NOT_PAYABLE',
      message: `This order can no longer be paid because it is ${input.orderStatus}.`,
      status: 409
    };
  }

  if (input.orderStatus !== 'ACCEPTED') {
    return {
      eligible: false,
      code: 'PAYMENT_NOT_ALLOWED_BEFORE_ACCEPTANCE',
      message: 'Payment becomes available only after the store accepts your order.',
      status: 409
    };
  }

  if (input.paymentExpiredAt) {
    return {
      eligible: false,
      code: 'ORDER_NOT_PAYABLE',
      message: 'This order can no longer be paid because its payment deadline expired.',
      status: 409
    };
  }

  if (input.paymentStatus === 'COMPLETED') {
    return {
      eligible: false,
      code: 'ORDER_ALREADY_PAID',
      message: 'This order has already been paid.',
      status: 409
    };
  }

  if (input.demoPaymentApproved) {
    return {
      eligible: false,
      code: 'DEMO_PAYMENT_ALREADY_APPROVED',
      message:
        'Demo payment has already been approved by Admin for demonstration. Real online payment is neither required nor allowed.',
      status: 409
    };
  }

  if (input.paymentDueAt) {
    const dueMs =
      input.paymentDueAt instanceof Date
        ? input.paymentDueAt.getTime()
        : new Date(String(input.paymentDueAt)).getTime();
    const nowMs = input.nowMs ?? Date.now();
    if (Number.isFinite(dueMs) && nowMs >= dueMs) {
      return {
        eligible: false,
        code: 'ORDER_PAYMENT_WINDOW_EXPIRED',
        message: 'The payment deadline for this accepted order has expired.',
        status: 409
      };
    }
  }

  if (
    input.deliveryFeeStatus !== 'CONFIGURED' ||
    input.deliveryFeeMinor === null ||
    !Number.isSafeInteger(input.deliveryFeeMinor) ||
    input.deliveryFeeMinor < 0
  ) {
    return {
      eligible: false,
      code: 'PAYMENT_TOTAL_UNFINALIZED',
      message:
        'The payable total for this order is not finalized yet (delivery fee is not configured). Online payment is unavailable.',
      status: 409
    };
  }

  const expectedTotal = input.subtotalMinor + input.deliveryFeeMinor;
  if (
    !Number.isSafeInteger(input.totalMinor) ||
    input.totalMinor <= 0 ||
    input.totalMinor !== expectedTotal
  ) {
    return {
      eligible: false,
      code: 'PAYMENT_TOTAL_UNFINALIZED',
      message: 'The payable total for this order is not finalized yet. Online payment is unavailable.',
      status: 409
    };
  }

  return { eligible: true, amountMinor: input.totalMinor };
}

// ===========================================================================
// Provider Entity Validation (pure, exported for tests)
// ===========================================================================

export function validateRazorpayOrderForAttempt(params: {
  providerOrder: RazorpayOrderEntity | null | undefined;
  expectedAmountMinor: number;
}): { ok: true } | { ok: false; reason: string } {
  const order = params.providerOrder;
  if (!order || typeof order !== 'object') {
    return { ok: false, reason: 'Provider order response is missing.' };
  }
  if (typeof order.id !== 'string' || !order.id.trim() || order.id.length > MAX_ID_LENGTH) {
    return { ok: false, reason: 'Provider order ID is missing or malformed.' };
  }
  if (order.entity !== 'order') {
    return { ok: false, reason: 'Provider response is not an order entity.' };
  }
  if (!Number.isSafeInteger(order.amount) || order.amount !== params.expectedAmountMinor) {
    return { ok: false, reason: 'Provider order amount does not match the server payable total.' };
  }
  if (order.currency !== 'INR') {
    return { ok: false, reason: 'Provider order currency is not INR.' };
  }
  if (order.status === 'paid') {
    return { ok: false, reason: 'Provider order is already paid and requires reconciliation.' };
  }
  if (order.status !== 'created' && order.status !== 'attempted') {
    return { ok: false, reason: `Unexpected provider order status "${order.status}".` };
  }
  return { ok: true };
}

export type PaymentValidationFailureCode =
  | 'PAYMENT_ORDER_MISMATCH'
  | 'PAYMENT_AMOUNT_MISMATCH'
  | 'PAYMENT_CURRENCY_MISMATCH'
  | 'PAYMENT_NOT_CAPTURED'
  | 'PAYMENT_PROVIDER_FAILED';

export function validateRazorpayPaymentForAttempt(params: {
  payment: RazorpayPaymentEntity | null | undefined;
  expectedOrderId: string;
  expectedAmountMinor: number;
}): { ok: true } | { ok: false; code: PaymentValidationFailureCode; reason: string } {
  const payment = params.payment;
  if (!payment || typeof payment !== 'object' || typeof payment.id !== 'string' || !payment.id.trim()) {
    return { ok: false, code: 'PAYMENT_ORDER_MISMATCH', reason: 'Provider payment response is missing.' };
  }
  if (payment.order_id !== params.expectedOrderId) {
    return {
      ok: false,
      code: 'PAYMENT_ORDER_MISMATCH',
      reason: 'Provider payment belongs to a different Razorpay order.'
    };
  }
  if (!Number.isSafeInteger(payment.amount) || payment.amount !== params.expectedAmountMinor) {
    return {
      ok: false,
      code: 'PAYMENT_AMOUNT_MISMATCH',
      reason: 'Provider payment amount does not match the payable total.'
    };
  }
  if (payment.currency !== 'INR') {
    return {
      ok: false,
      code: 'PAYMENT_CURRENCY_MISMATCH',
      reason: 'Provider payment currency is not INR.'
    };
  }
  if (payment.status === 'failed') {
    return {
      ok: false,
      code: 'PAYMENT_PROVIDER_FAILED',
      reason: 'Provider reports this payment attempt as failed.'
    };
  }
  if (payment.status !== 'captured' || payment.captured !== true) {
    return {
      ok: false,
      code: 'PAYMENT_NOT_CAPTURED',
      reason: 'Provider payment is not captured yet. Authorized payments are never treated as captured.'
    };
  }
  return { ok: true };
}

// ===========================================================================
// Internal Helpers
// ===========================================================================

function toIso(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

function toIsoRequired(val: unknown): string {
  if (val instanceof Date) return val.toISOString();
  return String(val ?? new Date().toISOString());
}

function toSafeInt(val: unknown): number | null {
  return Number.isSafeInteger(val) ? Number(val) : null;
}

function pickString(val: unknown, maxLen = 200): string | null {
  return typeof val === 'string' && val.trim() ? val.trim().slice(0, maxLen) : null;
}

function mapAttemptRow(row: any): OrderPaymentAttemptView {
  return {
    id: String(row.id),
    orderId: String(row.order_id),
    status: row.status as OrderPaymentAttemptStatus,
    amountMinor: Number(row.amount_minor),
    currency: 'INR',
    providerEnv: row.provider_env as ProviderEnv,
    attemptNumber: Number(row.attempt_number),
    razorpayOrderId: row.razorpay_order_id ? String(row.razorpay_order_id) : null,
    razorpayPaymentId: row.razorpay_payment_id ? String(row.razorpay_payment_id) : null,
    providerStatus: row.provider_status ? String(row.provider_status) : null,
    failureCode: row.failure_code ? String(row.failure_code) : null,
    failureDescription: row.failure_description ? String(row.failure_description) : null,
    checkoutSignatureVerified: Boolean(row.checkout_signature_verified),
    authorizedAt: toIso(row.authorized_at),
    capturedAt: toIso(row.captured_at),
    failedAt: toIso(row.failed_at),
    createdAt: toIsoRequired(row.created_at),
    updatedAt: toIsoRequired(row.updated_at)
  };
}

function mapProviderError(err: unknown): OrderPaymentDomainError {
  if (err instanceof RazorpayProviderError) {
    switch (err.code) {
      case 'PROVIDER_NOT_CONFIGURED':
        return new OrderPaymentDomainError('PROVIDER_NOT_CONFIGURED', 503, err.message);
      case 'PROVIDER_ENVIRONMENT_MISMATCH':
        return new OrderPaymentDomainError('PROVIDER_ENVIRONMENT_MISMATCH', 503, err.message);
      case 'PROVIDER_TIMEOUT':
        return new OrderPaymentDomainError(
          'PAYMENT_PROVIDER_TIMEOUT',
          504,
          'The payment provider did not respond in time. Your payment attempt was recorded and will be reconciled; retry shortly.'
        );
      case 'PROVIDER_UNAVAILABLE':
        return new OrderPaymentDomainError(
          'PAYMENT_PROVIDER_UNAVAILABLE',
          502,
          'The payment provider is temporarily unavailable. Retry shortly.'
        );
      case 'PROVIDER_NOT_FOUND':
      case 'PROVIDER_BAD_REQUEST':
      default:
        return new OrderPaymentDomainError(
          'PAYMENT_PROVIDER_REJECTED',
          502,
          'The payment provider rejected this request.'
        );
    }
  }
  return new OrderPaymentDomainError('PAYMENT_PROVIDER_UNAVAILABLE', 502, 'Payment provider request failed.');
}

async function lockOrderForPayment(
  client: Pick<StrictPgClient, 'query'>,
  params: { buyerId: string; orderId: string }
): Promise<any> {
  const res = await client.query(
    `SELECT o.id, o.buyer_id, o.store_id, o.status, o.payment_method, o.payment_status,
            o.subtotal_minor, o.delivery_fee_status, o.delivery_fee_minor, o.total_minor,
            o.payment_due_at, o.payment_expired_at, o.fulfilment_option,
            o.fulfilment_approval_status, o.fulfilment_stage,
            m.business_name AS store_name
     FROM buyer_orders o
     JOIN merchants m ON m.id = o.store_id
     WHERE o.id = $1 AND o.buyer_id = $2
     FOR UPDATE OF o`,
    [params.orderId, params.buyerId]
  );
  if (res.rows.length === 0) {
    throw new OrderPaymentDomainError('ORDER_NOT_FOUND', 404, 'Order not found.');
  }
  return res.rows[0];
}

function eligibilityFromOrderRow(row: any): OrderPaymentEligibilityResult {
  return evaluateOrderPaymentEligibility({
    orderStatus: String(row.status),
    paymentMethod: String(row.payment_method),
    paymentStatus: String(row.payment_status),
    deliveryFeeStatus: String(row.delivery_fee_status),
    deliveryFeeMinor: row.delivery_fee_minor === null || row.delivery_fee_minor === undefined
      ? null
      : Number(row.delivery_fee_minor),
    subtotalMinor: Number(row.subtotal_minor),
    totalMinor: Number(row.total_minor),
    paymentDueAt: row.payment_due_at ?? null,
    paymentExpiredAt: row.payment_expired_at ?? null
  });
}

function assertEligibleOrThrow(row: any): number {
  const eligibility = eligibilityFromOrderRow(row);
  if (!eligibility.eligible) {
    throw new OrderPaymentDomainError(eligibility.code, eligibility.status, eligibility.message);
  }
  return eligibility.amountMinor;
}

async function loadLatestAttempt(
  client: Pick<StrictPgClient, 'query'>,
  orderId: string
): Promise<any | null> {
  const res = await client.query(
    `SELECT * FROM order_payment_attempts
     WHERE order_id = $1
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    [orderId]
  );
  return res.rows[0] ?? null;
}

function buildCheckoutConfig(params: {
  keyId: string;
  row: any;
  storeName: string;
}): OrderPaymentCheckoutConfig {
  const row = params.row;
  return {
    keyId: params.keyId,
    razorpayOrderId: String(row.razorpay_order_id),
    amountMinor: Number(row.amount_minor),
    currency: 'INR',
    name: 'StreetVerse',
    description: `Order ${String(row.order_id).slice(0, 8)} — ${params.storeName}`.slice(0, 200),
    orderId: String(row.order_id),
    storeName: params.storeName,
    attemptId: String(row.id)
  };
}

/**
 * Queues a BUYER-targeted transactional outbox event with idempotent de-duplication.
 * Captured notifications are unique per order; failed notifications are unique per attempt.
 */
async function queueOrderPaymentBuyerEvent(
  client: Pick<StrictPgClient, 'query'>,
  params: {
    merchantId: string;
    orderId: string;
    eventType: 'ORDER_PAYMENT_CAPTURED' | 'ORDER_PAYMENT_FAILED';
    payload: Record<string, unknown>;
    dedupeAttemptId?: string | null;
  }
): Promise<void> {
  await client.query(
    `INSERT INTO owner_notification_events
       (merchant_id, event_type, payload, recipient_role, owner_seller_account_id)
     SELECT $1::uuid, $2::varchar, $3::jsonb, 'BUYER', NULL
     WHERE NOT EXISTS (
       SELECT 1 FROM owner_notification_events e
       WHERE e.merchant_id = $1::uuid
         AND e.event_type = $2::varchar
         AND e.recipient_role = 'BUYER'
         AND e.payload->>'orderId' = $4::text
         AND ($5::text IS NULL OR e.payload->>'attemptId' = $5::text)
     )`,
    [params.merchantId, params.eventType, JSON.stringify(params.payload), params.orderId, params.dedupeAttemptId ?? null]
  );
}

/**
 * Queues the store OWNER notification for a verified captured order payment.
 * De-duplicated to exactly one owner notification per paid order, even when the
 * Checkout verification path and webhook path race each other.
 */
async function queueOrderPaymentOwnerEvent(
  client: Pick<StrictPgClient, 'query'>,
  params: {
    merchantId: string;
    orderId: string;
    payload: Record<string, unknown>;
  }
): Promise<void> {
  await client.query(
    `INSERT INTO owner_notification_events
       (merchant_id, event_type, payload, recipient_role, owner_seller_account_id)
     SELECT sm.merchant_id, 'ORDER_PAYMENT_CAPTURED', $2::jsonb, 'OWNER', sa.id
     FROM store_memberships sm
     JOIN seller_accounts sa ON sa.id = sm.seller_account_id AND sa.status = 'ACTIVE'
     WHERE sm.merchant_id = $1::uuid
       AND sm.role = 'OWNER'
       AND sm.status = 'ACTIVE'
       AND NOT EXISTS (
         SELECT 1 FROM owner_notification_events e
         WHERE e.merchant_id = $1::uuid
           AND e.event_type = 'ORDER_PAYMENT_CAPTURED'
           AND e.recipient_role = 'OWNER'
           AND e.payload->>'orderId' = $3::text
       )
     ORDER BY sm.created_at ASC
     LIMIT 1`,
    [params.merchantId, JSON.stringify(params.payload), params.orderId]
  );
}

// ===========================================================================
// Create Payment Attempt
// ===========================================================================

type CreateDecision =
  | { kind: 'replay'; row: any; orderRow: any }
  | { kind: 'inProgress'; row: any; orderRow: any }
  | { kind: 'ambiguous'; row: any; orderRow: any }
  | { kind: 'create'; row: any; orderRow: any }
  | { kind: 'failed'; row: any; orderRow: any };

/**
 * A freshly inserted CREATED attempt is in the middle of its provider call. It must never be
 * reconciled or superseded by a concurrent request inside this window, otherwise two Razorpay
 * Orders could be created for one local attempt. The window is strictly longer than the
 * provider HTTP timeout, so any CREATED attempt older than this can only be an orphan from a
 * crashed process and is safe to reconcile by receipt.
 */
const ATTEMPT_PREPARE_WINDOW_SECONDS = 20;

export async function createOrderPaymentAttempt(
  pool: StrictPgPool,
  config: Pick<GatewayConfig, 'razorpayMode' | 'razorpayKeyId' | 'razorpayKeySecret'>,
  razorpayClient: RazorpayClient,
  params: { buyerId: string; orderId: string; idempotencyKey: string | null }
): Promise<CreateOrderPaymentResult> {
  const buyerId = parseCartUuid(params.buyerId, 'buyerId');
  const orderId = parseCartUuid(params.orderId, 'orderId');

  // Fail fast when credentials are absent so no orphan local attempt is created.
  let keyId = '';
  try {
    keyId = resolveRazorpayCredentials(config).keyId;
  } catch (err) {
    throw mapProviderError(err);
  }

  const providerEnv: ProviderEnv = config.razorpayMode === 'live' ? 'live' : 'test';

  for (let pass = 0; pass < 3; pass++) {
    const decision = await withPgTransaction(pool, async (client): Promise<CreateDecision> => {
      const orderRow = await lockOrderForPayment(client, { buyerId, orderId });
      const hasDemoActive = await hasActiveDemoPaymentRecord(client, orderId);
      if (hasDemoActive) {
        throw new OrderPaymentDomainError(
          'DEMO_PAYMENT_ALREADY_APPROVED',
          409,
          'Demo payment has already been approved by Admin for demonstration. Real online payment cannot be initiated.'
        );
      }
      const amountMinor = assertEligibleOrThrow(orderRow);

      if (params.idempotencyKey) {
        const keyRes = await client.query(
          `SELECT *, (created_at > CURRENT_TIMESTAMP - ($3::int * INTERVAL '1 second')) AS is_preparing
           FROM order_payment_attempts
           WHERE order_id = $1 AND idempotency_key = $2
             AND status NOT IN ('FAILED', 'CANCELLED', 'EXPIRED')
           ORDER BY created_at DESC, id DESC
           LIMIT 1
           FOR UPDATE`,
          [orderId, params.idempotencyKey, ATTEMPT_PREPARE_WINDOW_SECONDS]
        );
        const keyAttempt = keyRes.rows[0];
        if (keyAttempt) {
          if (keyAttempt.status === 'CAPTURED') {
            throw new OrderPaymentDomainError('ORDER_ALREADY_PAID', 409, 'This order has already been paid.');
          }
          if (keyAttempt.razorpay_order_id) {
            return { kind: 'replay', row: keyAttempt, orderRow };
          }
          if (keyAttempt.status === 'CREATED' && keyAttempt.is_preparing) {
            return { kind: 'inProgress', row: keyAttempt, orderRow };
          }
          if (keyAttempt.status === 'RECONCILIATION_REQUIRED' || keyAttempt.status === 'CREATED') {
            return { kind: 'ambiguous', row: keyAttempt, orderRow };
          }
          return { kind: 'failed', row: keyAttempt, orderRow };
        }
      }

      const activeRes = await client.query(
        `SELECT *, (created_at > CURRENT_TIMESTAMP - ($3::int * INTERVAL '1 second')) AS is_preparing
         FROM order_payment_attempts
         WHERE order_id = $1 AND status = ANY($2::text[])
         ORDER BY created_at DESC, id DESC
         LIMIT 1
         FOR UPDATE`,
        [orderId, [...ACTIVE_ATTEMPT_STATUSES], ATTEMPT_PREPARE_WINDOW_SECONDS]
      );
      const activeAttempt = activeRes.rows[0];
      if (activeAttempt) {
        if (activeAttempt.razorpay_order_id) {
          return { kind: 'replay', row: activeAttempt, orderRow };
        }
        if (activeAttempt.status === 'CREATED' && activeAttempt.is_preparing) {
          return { kind: 'inProgress', row: activeAttempt, orderRow };
        }
        return { kind: 'ambiguous', row: activeAttempt, orderRow };
      }

      const countRes = await client.query(
        `SELECT COUNT(*)::int AS total FROM order_payment_attempts WHERE order_id = $1`,
        [orderId]
      );
      const attemptNumber = Number(countRes.rows[0]?.total ?? 0) + 1;

      const insertRes = await client.query(
        `INSERT INTO order_payment_attempts
           (order_id, buyer_id, merchant_id, provider_env, payment_method, currency,
            amount_minor, status, attempt_number, idempotency_key)
         VALUES ($1, $2, $3, $4, 'UPI', 'INR', $5, 'CREATED', $6, $7)
         RETURNING *`,
        [
          orderId,
          buyerId,
          String(orderRow.store_id),
          providerEnv,
          amountMinor,
          attemptNumber,
          params.idempotencyKey
        ]
      );
      return { kind: 'create', row: insertRes.rows[0], orderRow };
    });

    if (decision.kind === 'replay') {
      return {
        replay: true,
        resumed: true,
        reconciled: false,
        checkout: buildCheckoutConfig({ keyId, row: decision.row, storeName: String(decision.orderRow.store_name) }),
        attempt: mapAttemptRow(decision.row)
      };
    }

    if (decision.kind === 'failed') {
      throw new OrderPaymentDomainError(
        'PAYMENT_ATTEMPT_FAILED',
        409,
        'The previous payment attempt failed. Start a new payment attempt.',
        { attempt: mapAttemptRow(decision.row) }
      );
    }

    if (decision.kind === 'inProgress') {
      throw new OrderPaymentDomainError(
        'PAYMENT_IN_PROGRESS',
        409,
        'A payment for this order is already being prepared. Please retry in a few seconds.'
      );
    }

    if (decision.kind === 'ambiguous') {
      const reconciliation = await reconcileAmbiguousAttempt(pool, razorpayClient, {
        providerEnv,
        attempt: decision.row
      });
      if (reconciliation.kind === 'adopted') {
        if (!['PENDING', 'AUTHORIZED'].includes(String(reconciliation.row.status))) {
          throw new OrderPaymentDomainError(
            'PAYMENT_RECONCILIATION_REQUIRED',
            409,
            'The previous payment attempt is already paid or being reconciled. Please contact support.'
          );
        }
        return {
          replay: false,
          resumed: true,
          reconciled: true,
          checkout: buildCheckoutConfig({
            keyId,
            row: reconciliation.row,
            storeName: String(decision.orderRow.store_name)
          }),
          attempt: mapAttemptRow(reconciliation.row)
        };
      }
      // Provider definitively has no order for this receipt: mark the ambiguous attempt
      // failed and fall through to create a fresh attempt.
      continue;
    }

    // decision.kind === 'create'
    try {
      const providerOrder = await razorpayClient.createOrder({
        amountMinor: Number(decision.row.amount_minor),
        currency: 'INR',
        receipt: String(decision.row.local_reference),
        notes: {
          order_id: orderId,
          attempt_id: String(decision.row.id)
        }
      });

      const validation = validateRazorpayOrderForAttempt({
        providerOrder,
        expectedAmountMinor: Number(decision.row.amount_minor)
      });
      if (!validation.ok) {
        await markAttemptReconciliationRequired(pool, String(decision.row.id), 'PROVIDER_ORDER_MISMATCH', validation.reason);
        throw new OrderPaymentDomainError(
          'PAYMENT_PROVIDER_MISMATCH',
          502,
          'The payment provider returned an order that does not match this payment. Please retry later.'
        );
      }

      const updatedRes = await pool.query(
        `UPDATE order_payment_attempts
         SET razorpay_order_id = $1,
             provider_status = $2,
             status = 'PENDING',
             provider_payload_summary = $3::jsonb,
             failure_code = NULL,
             failure_description = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $4
           AND status IN ('CREATED', 'RECONCILIATION_REQUIRED', 'PENDING')
         RETURNING *`,
        [
          providerOrder.id,
          providerOrder.status,
          JSON.stringify(scrubRazorpayPayload({ id: providerOrder.id, status: providerOrder.status, amount: providerOrder.amount, currency: providerOrder.currency })),
          String(decision.row.id)
        ]
      );

      const updatedRow = updatedRes.rows[0];
      if (!updatedRow) {
        await markAttemptReconciliationRequired(
          pool,
          String(decision.row.id),
          'PROVIDER_ORDER_NOT_PERSISTED',
          'The provider order was created but the local attempt could not be marked pending.'
        ).catch(() => {});
        throw new OrderPaymentDomainError(
          'PAYMENT_RECONCILIATION_REQUIRED',
          409,
          'The payment provider order requires reconciliation. Please retry shortly.'
        );
      }
      return {
        replay: false,
        resumed: false,
        reconciled: false,
        checkout: buildCheckoutConfig({ keyId, row: updatedRow, storeName: String(decision.orderRow.store_name) }),
        attempt: mapAttemptRow(updatedRow)
      };
    } catch (err) {
      if (err instanceof OrderPaymentDomainError) throw err;

      const mapped = mapProviderError(err);
      const ambiguous =
        mapped.code === 'PAYMENT_PROVIDER_TIMEOUT' || mapped.code === 'PAYMENT_PROVIDER_UNAVAILABLE';

      if (ambiguous) {
        await markAttemptReconciliationRequired(
          pool,
          String(decision.row.id),
          mapped.code,
          'Provider outcome is unknown after a timeout/unavailable response.'
        ).catch(() => {});
      } else {
        await pool
          .query(
            `UPDATE order_payment_attempts
             SET status = 'FAILED',
                 failure_code = $1,
                 failure_description = $2,
                 failed_at = COALESCE(failed_at, CURRENT_TIMESTAMP),
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $3 AND status <> 'CAPTURED'`,
            [mapped.code, mapped.message.slice(0, 500), String(decision.row.id)]
          )
          .catch(() => {});
      }
      throw mapped;
    }
  }

  throw new OrderPaymentDomainError(
    'PAYMENT_RECONCILIATION_REQUIRED',
    409,
    'A previous payment attempt is still being reconciled with the payment provider. Retry shortly.'
  );
}

async function markAttemptReconciliationRequired(
  pool: Pick<StrictPgPool, 'query'>,
  attemptId: string,
  failureCode: string,
  failureDescription: string
): Promise<void> {
  await pool.query(
    `UPDATE order_payment_attempts
     SET status = 'RECONCILIATION_REQUIRED',
         failure_code = $1,
         failure_description = $2,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $3 AND status <> 'CAPTURED'`,
    [failureCode.slice(0, 80), failureDescription.slice(0, 500), attemptId]
  );
}

/**
 * Reconciles an attempt whose provider outcome is unknown (e.g. create timeout) by looking
 * up the Razorpay order using the locally-generated `receipt`. Never blindly creates a second
 * provider order.
 */
async function reconcileAmbiguousAttempt(
  pool: StrictPgPool,
  razorpayClient: RazorpayClient,
  params: { providerEnv: ProviderEnv; attempt: any }
): Promise<{ kind: 'adopted'; row: any } | { kind: 'none' }> {
  const attempt = params.attempt;

  if (attempt.razorpay_order_id) {
    return { kind: 'adopted', row: attempt };
  }

  if (!razorpayClient.isConfigured()) {
    await markAttemptReconciliationRequired(
      pool,
      String(attempt.id),
      'PROVIDER_NOT_CONFIGURED',
      'Razorpay is not configured; cannot reconcile the pending attempt.'
    );
    throw new OrderPaymentDomainError(
      'PROVIDER_NOT_CONFIGURED',
      503,
      'Online payments are not configured on this server.'
    );
  }

  let orders: RazorpayOrderEntity[];
  try {
    orders = await razorpayClient.findOrdersByReceipt(String(attempt.local_reference));
  } catch (err) {
    const mapped = mapProviderError(err);
    await markAttemptReconciliationRequired(
      pool,
      String(attempt.id),
      mapped.code,
      'Unable to reconcile the previous payment attempt with the provider.'
    ).catch(() => {});
    throw mapped;
  }

  const matching = orders.filter(
    (o) =>
      o &&
      typeof o.id === 'string' &&
      o.amount === Number(attempt.amount_minor) &&
      o.currency === 'INR'
  );

  if (matching.length === 1) {
    try {
      const updatedRes = await pool.query(
         `UPDATE order_payment_attempts
          SET razorpay_order_id = $1,
              provider_status = $2::text,
              status = CASE WHEN $2::text = 'paid' THEN 'RECONCILIATION_REQUIRED' ELSE 'PENDING' END,
              provider_payload_summary = $3::jsonb,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = $4
          RETURNING *`,
        [
          matching[0].id,
          matching[0].status,
          JSON.stringify(scrubRazorpayPayload({ id: matching[0].id, status: matching[0].status, amount: matching[0].amount, currency: matching[0].currency, reconciled: true })),
          String(attempt.id)
        ]
      );
      return { kind: 'adopted', row: updatedRes.rows[0] };
    } catch (err: any) {
      if (err?.code === '23505') {
        throw new OrderPaymentDomainError(
          'PAYMENT_RECONCILIATION_REQUIRED',
          409,
          'This payment attempt could not be reconciled safely. Please contact support.'
        );
      }
      throw err;
    }
  }

  if (matching.length > 1) {
    await markAttemptReconciliationRequired(
      pool,
      String(attempt.id),
      'AMBIGUOUS_PROVIDER_MULTIPLE_ORDERS',
      'Multiple provider orders matched the local receipt; manual reconciliation required.'
    );
    throw new OrderPaymentDomainError(
      'PAYMENT_RECONCILIATION_REQUIRED',
      409,
      'Multiple payment attempts were detected. Please contact support before retrying.'
    );
  }

  // Provider definitively has no order for this receipt.
  await pool.query(
    `UPDATE order_payment_attempts
     SET status = 'FAILED',
         failure_code = 'AMBIGUOUS_PROVIDER_OUTCOME_NO_ORDER',
         failure_description = 'No provider order exists for the recorded local receipt.',
         failed_at = COALESCE(failed_at, CURRENT_TIMESTAMP),
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $1 AND status <> 'CAPTURED'`,
    [String(attempt.id)]
  );
  return { kind: 'none' };
}

// ===========================================================================
// Verify Checkout Payment
// ===========================================================================

export interface VerifyOrderPaymentResult {
  order: Order;
  payment: OrderPaymentAttemptView;
  alreadyCompleted: boolean;
}

export async function verifyOrderPayment(
  pool: StrictPgPool,
  config: Pick<GatewayConfig, 'razorpayMode' | 'razorpayKeyId' | 'razorpayKeySecret'> &
    Partial<Pick<GatewayConfig, 'platformCommissionEnabled' | 'platformCommissionBps'>>,
  razorpayClient: RazorpayClient,
  params: {
    buyerId: string;
    orderId: string;
    razorpayOrderId: string;
    razorpayPaymentId: string;
    razorpaySignature: string;
  }
): Promise<VerifyOrderPaymentResult> {
  const buyerId = parseCartUuid(params.buyerId, 'buyerId');
  const orderId = parseCartUuid(params.orderId, 'orderId');

  const attemptRes = await pool.query(
    `SELECT a.*, o.buyer_id, o.store_id, o.status AS order_status, o.payment_status AS order_payment_status,
            o.total_minor, m.business_name AS store_name
     FROM order_payment_attempts a
     JOIN buyer_orders o ON o.id = a.order_id
     JOIN merchants m ON m.id = o.store_id
     WHERE a.order_id = $1 AND a.razorpay_order_id = $2 AND o.buyer_id = $3
     LIMIT 1`,
    [orderId, params.razorpayOrderId, buyerId]
  );
  if (attemptRes.rows.length === 0) {
    throw new OrderPaymentDomainError('PAYMENT_ATTEMPT_NOT_FOUND', 404, 'Payment attempt not found for this order.');
  }
  const attempt = attemptRes.rows[0];
  // The persisted provider order id is authoritative; the client value only selected the row.
  const storedRazorpayOrderId = String(attempt.razorpay_order_id);

  if (attempt.status === 'CAPTURED') {
    if (String(attempt.razorpay_payment_id) === params.razorpayPaymentId) {
      const order = await getOrderDetail(pool, { buyerId, orderId });
      return { order, payment: mapAttemptRow(attempt), alreadyCompleted: true };
    }
    throw new OrderPaymentDomainError(
      'PAYMENT_ALREADY_CAPTURED',
      409,
      'A different payment has already been captured for this order. Please contact support.'
    );
  }

  if (attempt.order_payment_status === 'COMPLETED') {
    throw new OrderPaymentDomainError('ORDER_ALREADY_PAID', 409, 'This order has already been paid.');
  }

  if (await hasActiveDemoPaymentRecord(pool, orderId)) {
    throw new OrderPaymentDomainError(
      'DEMO_PAYMENT_ALREADY_APPROVED',
      409,
      'Demo payment has already been approved by Admin for demonstration. Real payment verification is blocked.'
    );
  }

  let keySecret = '';
  try {
    keySecret = resolveRazorpayCredentials(config).keySecret;
  } catch (err) {
    throw mapProviderError(err);
  }

  const signatureCheck = verifyCheckoutPaymentSignature({
    razorpayOrderId: storedRazorpayOrderId,
    razorpayPaymentId: params.razorpayPaymentId,
    signature: params.razorpaySignature,
    keySecret
  });
  if (!signatureCheck.valid) {
    throw new OrderPaymentDomainError('INVALID_PAYMENT_SIGNATURE', 400, 'Payment signature verification failed.');
  }

  // Durable audit trail: the Checkout HMAC was verified against the stored provider order id.
  await pool.query(
    `UPDATE order_payment_attempts
     SET checkout_signature_verified = true,
         checkout_signature_verified_at = COALESCE(checkout_signature_verified_at, CURRENT_TIMESTAMP),
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $1`,
    [String(attempt.id)]
  );

  let providerPayment: RazorpayPaymentEntity;
  try {
    providerPayment = await razorpayClient.fetchPayment(params.razorpayPaymentId);
  } catch (err) {
    throw mapProviderError(err);
  }

  const validation = validateRazorpayPaymentForAttempt({
    payment: providerPayment,
    expectedOrderId: storedRazorpayOrderId,
    expectedAmountMinor: Number(attempt.amount_minor)
  });

  if (!validation.ok) {
    if (validation.code === 'PAYMENT_NOT_CAPTURED') {
      await pool.query(
        `UPDATE order_payment_attempts
         SET status = CASE WHEN status IN ('CREATED','PENDING') THEN 'AUTHORIZED' ELSE status END,
             provider_status = $1,
             authorized_at = COALESCE(authorized_at, CURRENT_TIMESTAMP),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $2 AND status <> 'CAPTURED'`,
        [pickString(providerPayment.status, 40), String(attempt.id)]
      );
      throw new OrderPaymentDomainError(
        'PAYMENT_NOT_CAPTURED',
        409,
        'The payment is authorized but not captured yet. Payment confirmation is pending.'
      );
    }

    if (validation.code === 'PAYMENT_PROVIDER_FAILED') {
      await pool.query(
        `UPDATE order_payment_attempts
         SET status = 'FAILED',
             provider_status = $1,
             failure_code = $2,
             failure_description = $3,
             failed_at = COALESCE(failed_at, CURRENT_TIMESTAMP),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $4 AND status <> 'CAPTURED'`,
        [
          pickString(providerPayment.status, 40),
          pickString(providerPayment.error_code, 80) ?? 'PAYMENT_PROVIDER_FAILED',
          pickString(providerPayment.error_description, 500) ?? 'Provider reports the payment as failed.',
          String(attempt.id)
        ]
      );
      throw new OrderPaymentDomainError('PAYMENT_PROVIDER_FAILED', 409, 'The payment attempt failed at the provider.');
    }

    await markAttemptReconciliationRequired(
      pool,
      String(attempt.id),
      validation.code,
      validation.reason
    ).catch(() => {});
    throw new OrderPaymentDomainError(
      'PAYMENT_PROVIDER_MISMATCH',
      422,
      'The provider payment does not match this order and was not applied.'
    );
  }

  try {
    const outcome = await withPgTransaction(pool, async (client) => {
      // Lock order: attempt first, then buyer order. The webhook worker follows the same
      // attempt -> order lock ordering so Checkout verification and webhook capture cannot
      // deadlock each other when they race for the same payment.
      const lockedAttemptRes = await client.query(
        `SELECT * FROM order_payment_attempts WHERE id = $1 FOR UPDATE`,
        [String(attempt.id)]
      );
      const lockedAttempt = lockedAttemptRes.rows[0];
      if (!lockedAttempt) {
        throw new OrderPaymentDomainError('PAYMENT_ATTEMPT_NOT_FOUND', 404, 'Payment attempt not found.');
      }
      if (lockedAttempt.status === 'CAPTURED') {
        if (String(lockedAttempt.razorpay_payment_id) === params.razorpayPaymentId) {
          return { alreadyCompleted: true as const, attemptId: String(lockedAttempt.id) };
        }
        throw new OrderPaymentDomainError(
          'PAYMENT_ALREADY_CAPTURED',
          409,
          'A different payment has already been captured for this attempt.'
        );
      }

      const orderRow = await client.query(
        `SELECT id, buyer_id, store_id, status, payment_method, payment_status, total_minor,
                payment_due_at, payment_expired_at, fulfilment_option, fulfilment_approval_status, fulfilment_stage
         FROM buyer_orders
         WHERE id = $1 AND buyer_id = $2
         FOR UPDATE`,
        [orderId, buyerId]
      );
      if (await hasActiveDemoPaymentRecord(client, orderId)) {
        throw new OrderPaymentDomainError(
          'DEMO_PAYMENT_ALREADY_APPROVED',
          409,
          'Demo payment has already been approved by Admin for demonstration. Real payment verification is blocked.'
        );
      }
      if (orderRow.rows.length === 0) {
        throw new OrderPaymentDomainError('ORDER_NOT_FOUND', 404, 'Order not found.');
      }
      const order = orderRow.rows[0];

      if (order.payment_status === 'COMPLETED') {
        const captured = await client.query(
          `SELECT razorpay_payment_id FROM order_payment_attempts
           WHERE order_id = $1 AND status = 'CAPTURED'
           LIMIT 1`,
          [orderId]
        );
        if (captured.rows[0] && String(captured.rows[0].razorpay_payment_id) === params.razorpayPaymentId) {
          return { lateExpiredCapture: false as const, alreadyCompleted: true as const, attemptId: String(attempt.id) };
        }
        throw new OrderPaymentDomainError(
          'PAYMENT_ALREADY_CAPTURED',
          409,
          'A different payment has already been captured for this order. Please contact support.'
        );
      }

      if (order.status === 'EXPIRED' || order.payment_expired_at !== null) {
        await client.query(
          `UPDATE order_payment_attempts
           SET status = 'RECONCILIATION_REQUIRED',
               razorpay_payment_id = $1,
               provider_status = $2,
               provider_payload_summary = $3::jsonb,
               failure_code = 'LATE_CAPTURE_ON_EXPIRED_ORDER',
               failure_description = 'Provider payment captured after order payment deadline expired.',
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $4 AND status <> 'CAPTURED'`,
          [
            params.razorpayPaymentId,
            pickString(providerPayment.status, 40) ?? 'captured',
            JSON.stringify(
              scrubRazorpayPayload({
                id: providerPayment.id,
                order_id: providerPayment.order_id,
                status: providerPayment.status,
                amount: providerPayment.amount,
                currency: providerPayment.currency,
                method: providerPayment.method
              })
            ),
            String(lockedAttempt.id)
          ]
        );
        await client.query(
          `UPDATE buyer_orders
           SET late_capture_reconciliation_required = true,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $1`,
          [orderId]
        );
        await client.query(
          `UPDATE buyer_unpaid_expiry_events
           SET late_capture_reconciliation_required = true
           WHERE order_id = $1`,
          [orderId]
        );
        await appendOrderFulfilmentAudit(client, {
          orderId,
          action: 'LATE_CAPTURE_ON_EXPIRED_ORDER',
          previousStage: String(order.fulfilment_stage || 'EXPIRED'),
          newStage: String(order.fulfilment_stage || 'EXPIRED'),
          previousApprovalStatus: String(order.fulfilment_approval_status || 'NOT_APPLICABLE'),
          newApprovalStatus: String(order.fulfilment_approval_status || 'NOT_APPLICABLE'),
          actorType: 'SYSTEM',
          actorId: null,
          reason: 'Provider capture verified after payment expiry; flagged for Admin reconciliation/refund.',
          metadata: { razorpayPaymentId: params.razorpayPaymentId, attemptId: String(lockedAttempt.id) }
        });
        return { lateExpiredCapture: true as const, alreadyCompleted: false as const, attemptId: String(lockedAttempt.id) };
      }

      if (order.status !== 'ACCEPTED') {
        throw new OrderPaymentDomainError(
          'ORDER_NOT_PAYABLE',
          409,
          `This order can no longer be paid because it is ${order.status}.`
        );
      }

      if (Number(lockedAttempt.amount_minor) !== Number(order.total_minor)) {
        throw new OrderPaymentDomainError(
          'PAYMENT_TOTAL_CHANGED',
          409,
          'The order total changed after this payment attempt was created. Please start a new payment attempt.'
        );
      }

      await client.query(
        `UPDATE order_payment_attempts
         SET status = 'CAPTURED',
             razorpay_payment_id = $1,
             provider_status = $2,
             provider_payload_summary = $3::jsonb,
             failure_code = NULL,
             failure_description = NULL,
             captured_at = COALESCE(captured_at, CURRENT_TIMESTAMP),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $4`,
        [
          params.razorpayPaymentId,
          pickString(providerPayment.status, 40) ?? 'captured',
          JSON.stringify(
            scrubRazorpayPayload({
              id: providerPayment.id,
              order_id: providerPayment.order_id,
              status: providerPayment.status,
              amount: providerPayment.amount,
              currency: providerPayment.currency,
              method: providerPayment.method
            })
          ),
          String(lockedAttempt.id)
        ]
      );

      await client.query(
        `UPDATE buyer_orders
         SET payment_status = 'COMPLETED',
             payment_captured_at = COALESCE(payment_captured_at, CURRENT_TIMESTAMP),
             fulfilment_approval_status = CASE
               WHEN fulfilment_approval_status = 'NOT_APPLICABLE' THEN 'PENDING_APPROVAL'
               ELSE fulfilment_approval_status
             END,
             fulfilment_stage = CASE
               WHEN fulfilment_stage IN ('PLACED', 'AWAITING_PAYMENT') THEN 'PAID_AWAITING_APPROVAL'
               ELSE fulfilment_stage
             END,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [orderId]
      );

      await appendOrderFulfilmentAudit(client, {
        orderId,
        action: 'ORDER_PAYMENT_CAPTURED',
        previousStage: String(order.fulfilment_stage || 'AWAITING_PAYMENT'),
        newStage: 'PAID_AWAITING_APPROVAL',
        previousApprovalStatus: String(order.fulfilment_approval_status || 'NOT_APPLICABLE'),
        newApprovalStatus: 'PENDING_APPROVAL',
        actorType: 'BUYER',
        actorId: buyerId,
        metadata: {
          razorpayPaymentId: params.razorpayPaymentId,
          attemptId: String(lockedAttempt.id),
          amountMinor: Number(lockedAttempt.amount_minor)
        }
      });

      await recordOrderCapturedSettlementObligation(client, config, {
        orderId,
        merchantId: String(order.store_id),
        paymentAttemptId: String(lockedAttempt.id),
        razorpayPaymentId: params.razorpayPaymentId,
        providerEnv: lockedAttempt.provider_env as ProviderEnv,
        grossAmountMinor: Number(lockedAttempt.amount_minor)
      });

      await queueOrderPaymentBuyerEvent(client, {
        merchantId: String(order.store_id),
        orderId,
        eventType: 'ORDER_PAYMENT_CAPTURED',
        payload: {
          orderId,
          attemptId: String(lockedAttempt.id),
          amountMinor: Number(lockedAttempt.amount_minor),
          currency: 'INR',
          paymentMethod: 'UPI'
        }
      });

      await queueOrderPaymentOwnerEvent(client, {
        merchantId: String(order.store_id),
        orderId,
        payload: {
          orderId,
          attemptId: String(lockedAttempt.id),
          amountMinor: Number(lockedAttempt.amount_minor),
          currency: 'INR',
          paymentMethod: 'UPI'
        }
      });

      return { lateExpiredCapture: false as const, alreadyCompleted: false as const, attemptId: String(lockedAttempt.id) };
    });

    if (outcome.lateExpiredCapture) {
      throw new OrderPaymentDomainError(
        'LATE_CAPTURE_ON_EXPIRED_ORDER',
        409,
        'This order payment deadline expired before verification completed. The captured provider charge has been flagged for Admin refund/reconciliation.'
      );
    }

    const order = await getOrderDetail(pool, { buyerId, orderId });
    const refreshed = await pool.query(`SELECT * FROM order_payment_attempts WHERE id = $1`, [outcome.attemptId]);
    return {
      order,
      payment: mapAttemptRow(refreshed.rows[0]),
      alreadyCompleted: outcome.alreadyCompleted
    };
  } catch (err: any) {
    if (err instanceof OrderPaymentDomainError) throw err;
    if (err?.code === '23505') {
      const captured = await pool.query(
        `SELECT razorpay_payment_id FROM order_payment_attempts
         WHERE order_id = $1 AND status = 'CAPTURED'
         LIMIT 1`,
        [orderId]
      );
      if (captured.rows[0] && String(captured.rows[0].razorpay_payment_id) === params.razorpayPaymentId) {
        const order = await getOrderDetail(pool, { buyerId, orderId });
        return {
          order,
          payment: mapAttemptRow(attempt),
          alreadyCompleted: true
        };
      }
      throw new OrderPaymentDomainError(
        'PAYMENT_ALREADY_CAPTURED',
        409,
        'A different payment has already been captured for this order. Please contact support.'
      );
    }
    throw err;
  }
}

// ===========================================================================
// Buyer Payment Status Read
// ===========================================================================

export async function getOrderPaymentStatus(
  pool: StrictPgPool,
  config: Pick<GatewayConfig, 'razorpayMode' | 'razorpayKeyId' | 'razorpayKeySecret'>,
  params: { buyerId: string; orderId: string }
): Promise<OrderPaymentStatusView> {
  const buyerId = parseCartUuid(params.buyerId, 'buyerId');
  const orderId = parseCartUuid(params.orderId, 'orderId');

  const orderRes = await pool.query(
    `SELECT o.id, o.store_id, o.status, o.payment_method, o.payment_status, o.subtotal_minor,
            o.delivery_fee_status, o.delivery_fee_minor, o.total_minor,
            o.fulfilment_option, o.fulfilment_approval_status, o.fulfilment_stage,
            o.payment_due_at, o.payment_expired_at, o.late_capture_reconciliation_required,
            m.business_name AS store_name
     FROM buyer_orders o
     JOIN merchants m ON m.id = o.store_id
     WHERE o.id = $1 AND o.buyer_id = $2`,
    [orderId, buyerId]
  );
  if (orderRes.rows.length === 0) {
    throw new OrderPaymentDomainError('ORDER_NOT_FOUND', 404, 'Order not found.');
  }
  const order = orderRes.rows[0];

  let providerConfigured = false;
  let razorpayKeyId: string | null = null;
  try {
    const creds = resolveRazorpayCredentials(config);
    providerConfigured = true;
    razorpayKeyId = creds.keyId;
  } catch {
    providerConfigured = false;
  }

  const latestAttemptRow = await loadLatestAttempt(pool, orderId);
  const demoPaymentApproved = await hasActiveDemoPaymentRecord(pool, orderId);
  const demoApprovalRes = demoPaymentApproved
    ? await pool.query(
        `SELECT 'DEMO_MANUAL'::text AS approval_mode,
                e.is_demo,
                'APPROVED'::text AS status,
                e.reason,
                e.created_at AS approved_at
         FROM demo_order_payment_events e
         WHERE e.order_id = $1 AND e.is_demo = true
         ORDER BY e.created_at DESC, e.id DESC
         LIMIT 1`,
        [orderId]
      )
    : { rows: [] as any[] };
  const legacyDemoRes =
    demoPaymentApproved && demoApprovalRes.rows.length === 0
      ? await pool.query(
          `SELECT approval_mode, is_demo, status, reason, approved_at
           FROM demo_order_payment_approvals
           WHERE order_id = $1 AND approval_mode = 'DEMO_MANUAL' AND is_demo = true AND status = 'APPROVED'
           LIMIT 1`,
          [orderId]
        )
      : demoApprovalRes;
  const demoRow = legacyDemoRes.rows[0] ?? null;
  const eligibility = evaluateOrderPaymentEligibility({
    orderStatus: String(order.status),
    paymentMethod: String(order.payment_method),
    paymentStatus: String(order.payment_status),
    deliveryFeeStatus: String(order.delivery_fee_status),
    deliveryFeeMinor:
      order.delivery_fee_minor === null || order.delivery_fee_minor === undefined
        ? null
        : Number(order.delivery_fee_minor),
    subtotalMinor: Number(order.subtotal_minor),
    totalMinor: Number(order.total_minor),
    paymentDueAt: order.payment_due_at ?? null,
    paymentExpiredAt: order.payment_expired_at ?? null,
    demoPaymentApproved
  });
  const providerEnv: ProviderEnv = config.razorpayMode === 'live' ? 'live' : 'test';
  const refundSummary = await getOrderRefundSummaries(pool, orderId, providerEnv);

  let resumeCheckout: OrderPaymentCheckoutConfig | null = null;
  if (
    !demoPaymentApproved &&
    latestAttemptRow &&
    latestAttemptRow.razorpay_order_id &&
    providerConfigured &&
    razorpayKeyId &&
    ['PENDING', 'AUTHORIZED'].includes(String(latestAttemptRow.status))
  ) {
    resumeCheckout = buildCheckoutConfig({
      keyId: razorpayKeyId,
      row: latestAttemptRow,
      storeName: String(order.store_name)
    });
  }

  return {
    orderId,
    storeId: String(order.store_id),
    storeName: String(order.store_name),
    orderStatus: String(order.status),
    fulfilmentOption: String(order.fulfilment_option || 'PRIORITY_DELIVERY'),
    fulfilmentApprovalStatus: String(order.fulfilment_approval_status || 'NOT_APPLICABLE'),
    fulfilmentStage: String(order.fulfilment_stage || 'PLACED'),
    paymentMethod: String(order.payment_method),
    paymentStatus: String(order.payment_status),
    paymentDueAt: order.payment_due_at ? new Date(order.payment_due_at).toISOString() : null,
    paymentExpiredAt: order.payment_expired_at ? new Date(order.payment_expired_at).toISOString() : null,
    lateCaptureReconciliationRequired: Boolean(order.late_capture_reconciliation_required),
    subtotalMinor: Number(order.subtotal_minor),
    deliveryFeeStatus: String(order.delivery_fee_status),
    deliveryFeeMinor:
      order.delivery_fee_minor === null || order.delivery_fee_minor === undefined
        ? null
        : Number(order.delivery_fee_minor),
    totalMinor: Number(order.total_minor),
    payableAmountMinor: eligibility.eligible ? eligibility.amountMinor : null,
    canPay: eligibility.eligible,
    blockedCode: eligibility.eligible ? null : eligibility.code,
    blockedMessage: eligibility.eligible ? null : eligibility.message,
    providerConfigured,
    razorpayKeyId,
    currency: 'INR',
    latestAttempt: latestAttemptRow ? mapAttemptRow(latestAttemptRow) : null,
    resumeCheckout,
    isDemoPaymentApproved: demoPaymentApproved,
    demoPaymentApproval: demoRow
      ? {
          approvalMode: 'DEMO_MANUAL',
          isDemo: true,
          status: 'APPROVED',
          reason: String(demoRow.reason),
          approvedAt: new Date(demoRow.approved_at).toISOString()
        }
      : null,
    refundSummary
  };
}

// ===========================================================================
// Webhook Ingest (raw-body verified, durable separate inbox)
// ===========================================================================

export async function ingestRazorpayPaymentWebhook(
  pool: StrictPgPool,
  config: Pick<GatewayConfig, 'razorpayMode' | 'razorpayPaymentWebhookSecret'>,
  params: {
    rawBody: Buffer;
    signatureHeader: string | string[] | undefined;
    eventIdHeader: string | string[] | undefined;
  }
): Promise<{
  ok: boolean;
  status: number;
  code: string;
  duplicate?: boolean;
  webhookRecordId?: string;
  error?: string;
}> {
  const providerEnv: ProviderEnv = config.razorpayMode === 'live' ? 'live' : 'test';
  const webhookSecret = config.razorpayPaymentWebhookSecret?.trim();
  if (!webhookSecret) {
    return {
      ok: false,
      status: 503,
      code: 'WEBHOOK_NOT_CONFIGURED',
      error: 'Razorpay payment webhook secret is not configured.'
    };
  }

  const sigCheck = verifyRazorpayWebhookSignature({
    rawBody: params.rawBody,
    signatureHeader: params.signatureHeader,
    webhookSecret
  });
  if (!sigCheck.valid) {
    return { ok: false, status: 400, code: 'INVALID_WEBHOOK_SIGNATURE', error: sigCheck.reason };
  }

  const rawEventId = Array.isArray(params.eventIdHeader) ? params.eventIdHeader[0] : params.eventIdHeader;
  const eventId = typeof rawEventId === 'string' ? rawEventId.trim() : '';
  if (!eventId || eventId.length > 120) {
    return {
      ok: false,
      status: 400,
      code: 'MISSING_EVENT_ID',
      error: 'Valid x-razorpay-event-id header is required.'
    };
  }

  let parsedPayload: any;
  try {
    parsedPayload = JSON.parse(params.rawBody.toString('utf8'));
  } catch {
    return { ok: false, status: 400, code: 'INVALID_WEBHOOK_PAYLOAD', error: 'Webhook body must be valid JSON.' };
  }

  if (
    !parsedPayload ||
    typeof parsedPayload !== 'object' ||
    typeof parsedPayload.event !== 'string' ||
    !parsedPayload.event.trim()
  ) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_WEBHOOK_PAYLOAD',
      error: 'Webhook JSON missing required event name.'
    };
  }

  const eventName = parsedPayload.event.trim().slice(0, 80);
  const paymentEntity = parsedPayload?.payload?.payment?.entity;
  const orderEntity = parsedPayload?.payload?.order?.entity;
  const entityPaymentId = pickString(paymentEntity?.id, MAX_ID_LENGTH);
  const entityOrderId =
    pickString(paymentEntity?.order_id, MAX_ID_LENGTH) ?? pickString(orderEntity?.id, MAX_ID_LENGTH);
  const eventCreatedAt = toSafeInt(parsedPayload.created_at);

  const scrubbed = scrubRazorpayPayload(parsedPayload);

  try {
    const insRes = await pool.query(
      `INSERT INTO order_payment_webhook_events
         (provider_env, razorpay_event_id, event_name, entity_payment_id, entity_order_id,
          event_created_at, verified_payload, signature_verified)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, true)
       ON CONFLICT (provider_env, razorpay_event_id) DO NOTHING
       RETURNING id`,
      [providerEnv, eventId, eventName, entityPaymentId, entityOrderId, eventCreatedAt, JSON.stringify(scrubbed)]
    );

    if (insRes.rows.length === 0) {
      return { ok: true, status: 200, code: 'DUPLICATE_EVENT_ACKNOWLEDGED', duplicate: true };
    }
    return {
      ok: true,
      status: 200,
      code: 'WEBHOOK_ACCEPTED',
      duplicate: false,
      webhookRecordId: String(insRes.rows[0].id)
    };
  } catch (err) {
    console.error(`[RazorpayPaymentWebhook] Durable persistence failed: ${sanitizeErrorForLog(err)}`);
    return {
      ok: false,
      status: 503,
      code: 'WEBHOOK_PERSISTENCE_FAILED',
      error: 'Temporary storage error while persisting verified webhook event.'
    };
  }
}

// ===========================================================================
// Webhook Worker
// ===========================================================================

const KNOWN_PAYMENT_EVENTS = new Set([
  'payment.authorized',
  'payment.failed',
  'payment.captured',
  'order.paid'
]);

export interface PaymentWebhookBatchStats {
  claimedCount: number;
  processedCount: number;
  ignoredUnknownCount: number;
  retryingCount: number;
  terminalFailedCount: number;
  reconciliationExceptionCount: number;
}

export async function processOrderPaymentWebhookBatch(
  pool: StrictPgPool,
  options: {
    workerId?: string;
    batchSize?: number;
    leaseDurationMs?: number;
    commissionConfig?: Partial<Pick<GatewayConfig, 'platformCommissionEnabled' | 'platformCommissionBps'>>;
    injectFailureOnce?: (webhookRowId: string) => Promise<void>;
  } = {}
): Promise<PaymentWebhookBatchStats> {
  const workerId = options.workerId || `rzp-pay-wh-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const batchSize = Math.max(1, Math.min(100, options.batchSize ?? 20));
  const leaseDurationMs = Math.max(1000, options.leaseDurationMs ?? 30000);

  const claimed = await withPgTransaction(pool, async (client) => {
    const sel = await client.query(
      `SELECT id FROM order_payment_webhook_events
       WHERE (
         (processing_status IN ('PENDING', 'RETRYING') AND next_attempt_at <= CURRENT_TIMESTAMP)
         OR (processing_status = 'PROCESSING' AND lease_expires_at IS NOT NULL AND lease_expires_at <= CURRENT_TIMESTAMP)
       )
       ORDER BY COALESCE(event_created_at, 0) ASC, received_at ASC, id ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [batchSize]
    );
    if (sel.rows.length === 0) return [];

    const ids = sel.rows.map((r) => String(r.id));
    const upd = await client.query(
      `UPDATE order_payment_webhook_events
       SET processing_status = 'PROCESSING',
           locked_by = $1,
           lease_expires_at = CURRENT_TIMESTAMP + ($2::bigint * INTERVAL '1 millisecond'),
           processing_attempts = processing_attempts + 1,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ANY($3::uuid[])
       RETURNING *`,
      [workerId, leaseDurationMs, ids]
    );
    return upd.rows;
  });

  const stats: PaymentWebhookBatchStats = {
    claimedCount: claimed.length,
    processedCount: 0,
    ignoredUnknownCount: 0,
    retryingCount: 0,
    terminalFailedCount: 0,
    reconciliationExceptionCount: 0
  };

  const finalize = async (
    webhookId: string,
    status: 'PROCESSED' | 'IGNORED_UNKNOWN' | 'TERMINAL_FAILED',
    lastError: string | null
  ) => {
    await pool.query(
      `UPDATE order_payment_webhook_events
       SET processing_status = $1,
           last_error = $2,
           locked_by = NULL,
           lease_expires_at = NULL,
           processed_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $3 AND locked_by = $4 AND processing_status = 'PROCESSING'`,
      [status, lastError ? lastError.slice(0, 400) : null, webhookId, workerId]
    );
  };

  for (const row of claimed) {
    const webhookId = String(row.id);
    const eventName = String(row.event_name);
    const providerEnv = row.provider_env as ProviderEnv;
    const attempts = Number(row.processing_attempts);
    const maxAttempts = Number(row.max_attempts || 5);

    try {
      if (options.injectFailureOnce) {
        await options.injectFailureOnce(webhookId);
      }

      if (!KNOWN_PAYMENT_EVENTS.has(eventName)) {
        await finalize(webhookId, 'IGNORED_UNKNOWN', `Unhandled payment event "${eventName}".`);
        stats.ignoredUnknownCount++;
        continue;
      }

      const payload = row.verified_payload || {};
      const paymentEntity = payload?.payload?.payment?.entity as Record<string, any> | undefined;
      const orderEntity = payload?.payload?.order?.entity as Record<string, any> | undefined;
      const rzpOrderId =
        pickString(paymentEntity?.order_id, MAX_ID_LENGTH) ??
        pickString(orderEntity?.id, MAX_ID_LENGTH) ??
        pickString(row.entity_order_id, MAX_ID_LENGTH);
      const eventCreatedAt = toSafeInt(row.event_created_at);

      if (!rzpOrderId) {
        await finalize(webhookId, 'IGNORED_UNKNOWN', 'No Razorpay order ID present in event payload.');
        stats.ignoredUnknownCount++;
        continue;
      }

      const outcome = await withPgTransaction(pool, async (client) => {
        const leaseCheck = await client.query(
          `SELECT id FROM order_payment_webhook_events
           WHERE id = $1 AND locked_by = $2 AND processing_status = 'PROCESSING'
           FOR UPDATE`,
          [webhookId, workerId]
        );
        if (leaseCheck.rows.length === 0) {
          throw new Error('WEBHOOK_LEASE_LOST');
        }

        const attemptRes = await client.query(
          `SELECT * FROM order_payment_attempts
           WHERE provider_env = $1 AND razorpay_order_id = $2
           FOR UPDATE`,
          [providerEnv, rzpOrderId]
        );
        if (attemptRes.rows.length === 0) {
          return { kind: 'ignored' as const, error: 'Orphaned payment event: no local payment attempt for provider order.' };
        }
        const attempt = attemptRes.rows[0];

        const lastEventAt =
          attempt.last_provider_event_at === null || attempt.last_provider_event_at === undefined
            ? null
            : Number(attempt.last_provider_event_at);

        if (eventCreatedAt !== null && lastEventAt !== null && eventCreatedAt < lastEventAt) {
          return { kind: 'stale' as const };
        }

        const nextEventAt =
          eventCreatedAt !== null
            ? lastEventAt !== null
              ? Math.max(eventCreatedAt, lastEventAt)
              : eventCreatedAt
            : lastEventAt;

        const paymentId = pickString(paymentEntity?.id, MAX_ID_LENGTH);
        const providerAmount = toSafeInt(paymentEntity?.amount) ?? toSafeInt(orderEntity?.amount);
        const providerCurrency = pickString(paymentEntity?.currency, 8) ?? pickString(orderEntity?.currency, 8);

        if (eventName === 'payment.authorized') {
          if (attempt.status === 'CAPTURED') {
            return { kind: 'noop' as const };
          }
          if (['CREATED', 'PENDING', 'RECONCILIATION_REQUIRED'].includes(String(attempt.status))) {
            await client.query(
              `UPDATE order_payment_attempts
               SET status = 'AUTHORIZED',
                   provider_status = $1,
                   authorized_at = COALESCE(authorized_at, CURRENT_TIMESTAMP),
                   last_provider_event_at = $2,
                   updated_at = CURRENT_TIMESTAMP
               WHERE id = $3 AND status <> 'CAPTURED'`,
              [pickString(paymentEntity?.status, 40) ?? 'authorized', nextEventAt, String(attempt.id)]
            );
          }
          return { kind: 'applied' as const };
        }

        if (eventName === 'payment.failed') {
          if (attempt.status === 'CAPTURED') {
            return { kind: 'noop' as const };
          }
          const failureCode = pickString(paymentEntity?.error_code, 80) ?? 'PAYMENT_PROVIDER_FAILED';
          const failureDescription =
            pickString(paymentEntity?.error_description, 500) ?? 'The payment attempt failed at the provider.';

          await client.query(
            `UPDATE order_payment_attempts
             SET status = 'FAILED',
                 provider_status = $1,
                 failure_code = $2,
                 failure_description = $3,
                 failed_at = COALESCE(failed_at, CURRENT_TIMESTAMP),
                 last_provider_event_at = $4,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $5 AND status <> 'CAPTURED'`,
            [pickString(paymentEntity?.status, 40) ?? 'failed', failureCode, failureDescription, nextEventAt, String(attempt.id)]
          );

          const orderRes = await client.query(
            `SELECT o.id, o.store_id, o.payment_status
             FROM buyer_orders o
             WHERE o.id = $1`,
            [String(attempt.order_id)]
          );
          const orderRow = orderRes.rows[0];
          if (orderRow && orderRow.payment_status !== 'COMPLETED') {
            await queueOrderPaymentBuyerEvent(client, {
              merchantId: String(orderRow.store_id),
              orderId: String(orderRow.id),
              eventType: 'ORDER_PAYMENT_FAILED',
              payload: {
                orderId: String(orderRow.id),
                attemptId: String(attempt.id),
                reason: failureDescription,
                paymentMethod: 'UPI'
              },
              dedupeAttemptId: String(attempt.id)
            });
          }
          return { kind: 'applied' as const };
        }

        // payment.captured | order.paid
        if (providerAmount === null || providerAmount !== Number(attempt.amount_minor) || providerCurrency !== 'INR') {
          if (attempt.status !== 'CAPTURED') {
            await client.query(
              `UPDATE order_payment_attempts
               SET status = 'RECONCILIATION_REQUIRED',
                   provider_status = $1,
                   failure_code = 'PROVIDER_AMOUNT_MISMATCH',
                   failure_description = $2,
                   last_provider_event_at = $3,
                   updated_at = CURRENT_TIMESTAMP
               WHERE id = $4 AND status <> 'CAPTURED'`,
              [
                pickString(paymentEntity?.status, 40) ?? 'captured',
                `Provider reported amount=${String(providerAmount)} currency=${String(providerCurrency)}; expected amount=${Number(attempt.amount_minor)} currency=INR.`,
                nextEventAt,
                String(attempt.id)
              ]
            );
          }
          return {
            kind: 'terminal' as const,
            error: 'PROVIDER_AMOUNT_OR_CURRENCY_MISMATCH',
            reconciliation: true
          };
        }

        if (!paymentId) {
          return { kind: 'terminal' as const, error: 'MISSING_PAYMENT_ID', reconciliation: true };
        }

        if (attempt.status === 'CAPTURED') {
          if (String(attempt.razorpay_payment_id) === paymentId) {
            return { kind: 'noop' as const };
          }
          return {
            kind: 'terminal' as const,
            error: 'DUPLICATE_CAPTURE_DIFFERENT_PAYMENT_ID',
            reconciliation: true
          };
        }

        const otherCaptured = await client.query(
          `SELECT razorpay_payment_id FROM order_payment_attempts
           WHERE order_id = $1 AND status = 'CAPTURED'
           LIMIT 1`,
          [String(attempt.order_id)]
        );
        if (otherCaptured.rows.length > 0) {
          await client.query(
            `UPDATE order_payment_attempts
             SET status = 'RECONCILIATION_REQUIRED',
                 provider_status = $1,
                 failure_code = 'ORDER_ALREADY_CAPTURED_BY_ANOTHER_PAYMENT',
                 failure_description = 'Another payment attempt for this order was already captured.',
                 last_provider_event_at = $2,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $3 AND status <> 'CAPTURED'`,
            [pickString(paymentEntity?.status, 40) ?? 'captured', nextEventAt, String(attempt.id)]
          );
          return {
            kind: 'terminal' as const,
            error: 'ORDER_ALREADY_CAPTURED_BY_ANOTHER_PAYMENT',
            reconciliation: true
          };
        }

        const lockedOrderRes = await client.query(
          `SELECT id, status, payment_expired_at, fulfilment_approval_status, fulfilment_stage
           FROM buyer_orders
           WHERE id = $1
           FOR UPDATE`,
          [String(attempt.order_id)]
        );
        const lockedOrder = lockedOrderRes.rows[0];
        if (!lockedOrder || lockedOrder.status === 'EXPIRED' || lockedOrder.payment_expired_at !== null || lockedOrder.status !== 'ACCEPTED') {
          await client.query(
            `UPDATE order_payment_attempts
             SET status = 'RECONCILIATION_REQUIRED',
                 razorpay_payment_id = $1,
                 provider_status = $2,
                 provider_payload_summary = $3::jsonb,
                 failure_code = 'LATE_CAPTURE_ON_EXPIRED_ORDER',
                 failure_description = 'Webhook payment.captured received for expired or non-accepted order.',
                 last_provider_event_at = $4,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $5 AND status <> 'CAPTURED'`,
            [
              paymentId,
              pickString(paymentEntity?.status, 40) ?? 'captured',
              JSON.stringify(
                scrubRazorpayPayload({
                  id: paymentId,
                  order_id: rzpOrderId,
                  status: pickString(paymentEntity?.status, 40),
                  amount: providerAmount,
                  currency: providerCurrency,
                  method: pickString(paymentEntity?.method, 40)
                })
              ),
              nextEventAt,
              String(attempt.id)
            ]
          );
          if (lockedOrder) {
            await client.query(
              `UPDATE buyer_orders
               SET late_capture_reconciliation_required = true,
                   updated_at = CURRENT_TIMESTAMP
               WHERE id = $1`,
              [String(attempt.order_id)]
            );
            await client.query(
              `UPDATE buyer_unpaid_expiry_events
               SET late_capture_reconciliation_required = true
               WHERE order_id = $1`,
              [String(attempt.order_id)]
            );
            await appendOrderFulfilmentAudit(client, {
              orderId: String(attempt.order_id),
              action: 'LATE_CAPTURE_ON_EXPIRED_ORDER',
              previousStage: String(lockedOrder.fulfilment_stage || 'EXPIRED'),
              newStage: String(lockedOrder.fulfilment_stage || 'EXPIRED'),
              previousApprovalStatus: String(lockedOrder.fulfilment_approval_status || 'NOT_APPLICABLE'),
              newApprovalStatus: String(lockedOrder.fulfilment_approval_status || 'NOT_APPLICABLE'),
              actorType: 'SYSTEM',
              actorId: null,
              reason: 'Webhook capture received on expired or non-accepted order; flagged for reconciliation.',
              metadata: { razorpayPaymentId: paymentId, attemptId: String(attempt.id) }
            });
          }
          return {
            kind: 'terminal' as const,
            error: 'LATE_CAPTURE_ON_EXPIRED_ORDER',
            reconciliation: true
          };
        }

        await client.query(
          `UPDATE order_payment_attempts
           SET status = 'CAPTURED',
               razorpay_payment_id = $1,
               provider_status = $2,
               provider_payload_summary = $3::jsonb,
               failure_code = NULL,
               failure_description = NULL,
               captured_at = COALESCE(captured_at, CURRENT_TIMESTAMP),
               last_provider_event_at = $4,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $5`,
          [
            paymentId,
            pickString(paymentEntity?.status, 40) ?? 'captured',
            JSON.stringify(
              scrubRazorpayPayload({
                id: paymentId,
                order_id: rzpOrderId,
                status: pickString(paymentEntity?.status, 40),
                amount: providerAmount,
                currency: providerCurrency,
                method: pickString(paymentEntity?.method, 40)
              })
            ),
            nextEventAt,
            String(attempt.id)
          ]
        );

        await client.query(
          `UPDATE buyer_orders
           SET payment_status = 'COMPLETED',
               payment_captured_at = COALESCE(payment_captured_at, CURRENT_TIMESTAMP),
               fulfilment_approval_status = CASE
                 WHEN fulfilment_approval_status = 'NOT_APPLICABLE' THEN 'PENDING_APPROVAL'
                 ELSE fulfilment_approval_status
               END,
               fulfilment_stage = CASE
                 WHEN fulfilment_stage IN ('PLACED', 'AWAITING_PAYMENT') THEN 'PAID_AWAITING_APPROVAL'
                 ELSE fulfilment_stage
               END,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $1`,
          [String(attempt.order_id)]
        );

        await appendOrderFulfilmentAudit(client, {
          orderId: String(attempt.order_id),
          action: 'ORDER_PAYMENT_CAPTURED_WEBHOOK',
          previousStage: String(lockedOrder.fulfilment_stage || 'AWAITING_PAYMENT'),
          newStage: 'PAID_AWAITING_APPROVAL',
          previousApprovalStatus: String(lockedOrder.fulfilment_approval_status || 'NOT_APPLICABLE'),
          newApprovalStatus: 'PENDING_APPROVAL',
          actorType: 'SYSTEM',
          actorId: null,
          metadata: { razorpayPaymentId: paymentId, attemptId: String(attempt.id) }
        });

        await recordOrderCapturedSettlementObligation(client, options.commissionConfig ?? {}, {
          orderId: String(attempt.order_id),
          merchantId: String(attempt.merchant_id),
          paymentAttemptId: String(attempt.id),
          razorpayPaymentId: paymentId,
          providerEnv,
          grossAmountMinor: Number(attempt.amount_minor)
        });

        await queueOrderPaymentBuyerEvent(client, {
          merchantId: String(attempt.merchant_id),
          orderId: String(attempt.order_id),
          eventType: 'ORDER_PAYMENT_CAPTURED',
          payload: {
            orderId: String(attempt.order_id),
            attemptId: String(attempt.id),
            amountMinor: Number(attempt.amount_minor),
            currency: 'INR',
            paymentMethod: 'UPI'
          }
        });

        await queueOrderPaymentOwnerEvent(client, {
          merchantId: String(attempt.merchant_id),
          orderId: String(attempt.order_id),
          payload: {
            orderId: String(attempt.order_id),
            attemptId: String(attempt.id),
            amountMinor: Number(attempt.amount_minor),
            currency: 'INR',
            paymentMethod: 'UPI'
          }
        });

        return { kind: 'captured' as const };
      });

      if (outcome.kind === 'ignored') {
        await finalize(webhookId, 'IGNORED_UNKNOWN', outcome.error);
        stats.ignoredUnknownCount++;
      } else if (outcome.kind === 'terminal') {
        await finalize(webhookId, 'TERMINAL_FAILED', outcome.error);
        stats.terminalFailedCount++;
        if (outcome.reconciliation) stats.reconciliationExceptionCount++;
      } else {
        await finalize(webhookId, 'PROCESSED', null);
        stats.processedCount++;
      }
    } catch (err: any) {
      const hitTerminal = attempts >= maxAttempts;
      const errMsg = sanitizeErrorForLog(err).slice(0, 400);
      await pool
        .query(
          `UPDATE order_payment_webhook_events
           SET processing_status = $1,
               locked_by = NULL,
               lease_expires_at = NULL,
               last_error = $2,
               next_attempt_at = CURRENT_TIMESTAMP + INTERVAL '5 seconds',
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $3 AND locked_by = $4 AND processing_status = 'PROCESSING'`,
          [hitTerminal ? 'TERMINAL_FAILED' : 'RETRYING', errMsg, webhookId, workerId]
        )
        .catch(() => {});

      if (hitTerminal) stats.terminalFailedCount++;
      else stats.retryingCount++;
    }
  }

  return stats;
}

export interface OrderPaymentWebhookWorker {
  start(): void;
  stop(timeoutMs?: number): Promise<{ timedOut: boolean }>;
  runOnce(): Promise<PaymentWebhookBatchStats>;
}

export function createOrderPaymentWebhookWorker(
  pool: StrictPgPool,
  options: {
    enabled?: boolean;
    pollIntervalMs?: number;
    batchSize?: number;
    leaseDurationMs?: number;
    commissionConfig?: Partial<Pick<GatewayConfig, 'platformCommissionEnabled' | 'platformCommissionBps'>>;
  } = {}
): OrderPaymentWebhookWorker {
  const enabled = Boolean(options.enabled);
  const pollIntervalMs = Math.max(100, options.pollIntervalMs ?? 5000);
  let timer: NodeJS.Timeout | null = null;
  let running = false;
  let activePromise: Promise<PaymentWebhookBatchStats> | null = null;

  const runOnce = async () => {
    if (activePromise) return activePromise;
    activePromise = processOrderPaymentWebhookBatch(pool, {
      batchSize: options.batchSize,
      leaseDurationMs: options.leaseDurationMs,
      commissionConfig: options.commissionConfig
    }).finally(() => {
      activePromise = null;
    });
    return activePromise;
  };

  return {
    start() {
      if (!enabled || running) return;
      running = true;
      timer = setInterval(() => {
        if (!running) return;
        void runOnce().catch((e) => {
          console.error(`[OrderPaymentWebhookWorker] Poll error: ${sanitizeErrorForLog(e)}`);
        });
      }, pollIntervalMs);
      timer.unref?.();
    },
    async stop(timeoutMs = 3000) {
      running = false;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (!activePromise) return { timedOut: false };
      let timedOut = false;
      await Promise.race([
        activePromise.catch(() => {}),
        new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            timedOut = true;
            resolve();
          }, timeoutMs);
          t.unref?.();
        })
      ]);
      return { timedOut };
    },
    runOnce
  };
}
