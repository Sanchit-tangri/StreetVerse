import crypto from 'crypto';
import { GatewayConfig } from '../config/env';
import { StrictPgClient, StrictPgPool, withPgTransaction } from '../db/postgres';
import { UUID_REGEX } from './inventory';
import {
  RazorpayClient,
  RazorpayPaymentEntity,
  RazorpayPlanEntity,
  RazorpayProviderError,
  RazorpaySubscriptionEntity,
  resolveRazorpayCredentials,
  scrubRazorpayPayload,
  verifyRazorpayWebhookSignature,
  verifySubscriptionCheckoutSignature
} from './razorpayClient';
import { sanitizeErrorForLog } from '../utils/infraErrors';

// ===========================================================================
// Types & Domain Errors
// ===========================================================================

export const BILLING_PERIODS = ['MONTHLY', 'YEARLY'] as const;
export type BillingPeriod = (typeof BILLING_PERIODS)[number];

export type PlanStatus = 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
export type ProviderEnv = 'test' | 'live';

export type LocalSubscriptionStatus =
  | 'AWAITING_AUTHORISATION'
  | 'AUTHORISED_PENDING_ACTIVATION'
  | 'ACTIVE'
  | 'PAYMENT_ATTENTION_REQUIRED'
  | 'HALTED'
  | 'CANCELLED'
  | 'COMPLETED'
  | 'EXPIRED'
  | 'CREATION_FAILED';

export type ProviderSubscriptionStatus =
  | 'PENDING_INIT'
  | 'FAILED_INIT'
  | 'created'
  | 'authenticated'
  | 'active'
  | 'pending'
  | 'halted'
  | 'cancelled'
  | 'completed'
  | 'expired';

export class SubscriptionDomainError extends Error {
  public readonly code: string;
  public readonly status: 400 | 403 | 404 | 409 | 422 | 502 | 503 | 504;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    status: 400 | 403 | 404 | 409 | 422 | 502 | 503 | 504,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'SubscriptionDomainError';
    this.code = code;
    this.status = status;
    this.details = details;
    Object.setPrototypeOf(this, SubscriptionDomainError.prototype);
  }
}

export interface MerchantSubscriptionPlan {
  id: string;
  planCode: string;
  displayName: string;
  description: string | null;
  billingPeriod: BillingPeriod;
  intervalCount: number;
  priceMinor: number;
  currency: 'INR';
  providerEnv: ProviderEnv;
  razorpayPlanId: string;
  status: PlanStatus;
  providerVerifiedAt: string | null;
  providerPlanSnapshot: Record<string, unknown>;
  createdByAdminId: string;
  archivedByAdminId: string | null;
  archivedAt: string | null;
  subscriptionCounts?: Record<string, number>;
  createdAt: string;
  updatedAt: string;
}

export interface StoreSubscriptionRecord {
  id: string;
  merchantId: string;
  planId: string;
  createdBySellerAccountId: string;
  provider: 'RAZORPAY';
  providerEnv: ProviderEnv;
  razorpaySubscriptionId: string | null;
  providerStatus: ProviderSubscriptionStatus;
  localStatus: LocalSubscriptionStatus;
  hasActiveEntitlement: boolean;
  planCodeSnapshot: string;
  planNameSnapshot: string;
  billingPeriodSnapshot: BillingPeriod;
  intervalCountSnapshot: number;
  priceMinorSnapshot: number;
  currencySnapshot: 'INR';
  totalCount: number;
  paidCount: number;
  shortUrl: string | null;
  cancelAtCycleEnd: boolean;
  currentStart: string | null;
  currentEnd: string | null;
  nextChargeAt: string | null;
  activatedAt: string | null;
  haltedAt: string | null;
  cancelledAt: string | null;
  endedAt: string | null;
  providerErrorSummary: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SubscriptionInvoiceRecord {
  id: string;
  subscriptionId: string;
  merchantId: string;
  providerEnv: ProviderEnv;
  razorpayInvoiceId: string | null;
  razorpayPaymentId: string | null;
  amountMinor: number;
  currency: 'INR';
  status: 'CHARGED' | 'PAID' | 'FAILED' | 'PENDING';
  billingStart: string | null;
  billingEnd: string | null;
  paidAt: string | null;
  createdAt: string;
}

export interface SellerStoreBillingOverview {
  storeId: string;
  providerEnv: ProviderEnv;
  providerConfigured: boolean;
  razorpayKeyId: string | null;
  razorpayRouteEnabled: boolean;
  subscriptionEnforcementEnabled: boolean;
  hasActiveEntitlement: boolean;
  currentSubscription: StoreSubscriptionRecord | null;
  history: StoreSubscriptionRecord[];
  invoices: SubscriptionInvoiceRecord[];
  availablePlans: MerchantSubscriptionPlan[];
}

// ===========================================================================
// Helpers & Pure Domain Rules
// ===========================================================================

const PLAN_CODE_REGEX = /^[A-Z0-9][A-Z0-9_-]{1,62}$/;
const RAZORPAY_PLAN_ID_REGEX = /^plan_[A-Za-z0-9]{4,60}$/;

const TERMINAL_LOCAL_STATUSES = new Set<LocalSubscriptionStatus>([
  'CANCELLED',
  'COMPLETED',
  'EXPIRED',
  'CREATION_FAILED'
]);

const NON_TERMINAL_LOCAL_STATUSES = [
  'AWAITING_AUTHORISATION',
  'AUTHORISED_PENDING_ACTIVATION',
  'ACTIVE',
  'PAYMENT_ATTENTION_REQUIRED',
  'HALTED'
] as const;

export function mapProviderToLocalSubscriptionStatus(
  providerStatus: string
): LocalSubscriptionStatus {
  switch (String(providerStatus || '').trim()) {
    case 'PENDING_INIT':
    case 'created':
      return 'AWAITING_AUTHORISATION';
    case 'authenticated':
      return 'AUTHORISED_PENDING_ACTIVATION';
    case 'active':
      return 'ACTIVE';
    case 'pending':
      return 'PAYMENT_ATTENTION_REQUIRED';
    case 'halted':
      return 'HALTED';
    case 'cancelled':
      return 'CANCELLED';
    case 'completed':
      return 'COMPLETED';
    case 'expired':
      return 'EXPIRED';
    case 'FAILED_INIT':
      return 'CREATION_FAILED';
    default:
      return 'AWAITING_AUTHORISATION';
  }
}

export function isSubscriptionActiveEntitlement(status: LocalSubscriptionStatus | null | undefined): boolean {
  return status === 'ACTIVE';
}

/**
 * Computes explicit Razorpay `total_count` bound for recurring cycles within the
 * configured max years ceiling (Razorpay allows max 100 years / max 1200 monthly cycles).
 */
export function computeRecurringTotalCount(params: {
  billingPeriod: BillingPeriod;
  intervalCount: number;
  maxYears?: number;
}): number {
  const maxYears = Math.min(100, Math.max(1, params.maxYears ?? 10));
  const cyclesPerYear = params.billingPeriod === 'MONTHLY' ? 12 : 1;
  const total = Math.floor((maxYears * cyclesPerYear) / Math.max(1, params.intervalCount));
  return Math.max(1, total);
}

function toIsoNullable(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

function toIsoRequired(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  return String(v ?? new Date().toISOString());
}

function unixToDate(unixSeconds: unknown): Date | null {
  if (typeof unixSeconds === 'number' && Number.isFinite(unixSeconds) && unixSeconds > 0) {
    return new Date(unixSeconds * 1000);
  }
  return null;
}

function mapPlanRow(r: any, counts?: Record<string, number>): MerchantSubscriptionPlan {
  return {
    id: String(r.id),
    planCode: String(r.plan_code),
    displayName: String(r.display_name),
    description: r.description ?? null,
    billingPeriod: r.billing_period as BillingPeriod,
    intervalCount: Number(r.interval_count),
    priceMinor: Number(r.price_minor),
    currency: 'INR',
    providerEnv: r.provider_env as ProviderEnv,
    razorpayPlanId: String(r.razorpay_plan_id),
    status: r.status as PlanStatus,
    providerVerifiedAt: toIsoNullable(r.provider_verified_at),
    providerPlanSnapshot: (r.provider_plan_snapshot && typeof r.provider_plan_snapshot === 'object'
      ? r.provider_plan_snapshot
      : {}) as Record<string, unknown>,
    createdByAdminId: String(r.created_by_admin_id),
    archivedByAdminId: r.archived_by_admin_id ? String(r.archived_by_admin_id) : null,
    archivedAt: toIsoNullable(r.archived_at),
    ...(counts ? { subscriptionCounts: counts } : {}),
    createdAt: toIsoRequired(r.created_at),
    updatedAt: toIsoRequired(r.updated_at)
  };
}

function mapSubscriptionRow(r: any): StoreSubscriptionRecord {
  const localStatus = r.local_status as LocalSubscriptionStatus;
  return {
    id: String(r.id),
    merchantId: String(r.merchant_id),
    planId: String(r.plan_id),
    createdBySellerAccountId: String(r.created_by_seller_account_id),
    provider: 'RAZORPAY',
    providerEnv: r.provider_env as ProviderEnv,
    razorpaySubscriptionId: r.razorpay_subscription_id ? String(r.razorpay_subscription_id) : null,
    providerStatus: r.provider_status as ProviderSubscriptionStatus,
    localStatus,
    hasActiveEntitlement: isSubscriptionActiveEntitlement(localStatus),
    planCodeSnapshot: String(r.plan_code_snapshot),
    planNameSnapshot: String(r.plan_name_snapshot),
    billingPeriodSnapshot: r.billing_period_snapshot as BillingPeriod,
    intervalCountSnapshot: Number(r.interval_count_snapshot),
    priceMinorSnapshot: Number(r.price_minor_snapshot),
    currencySnapshot: 'INR',
    totalCount: Number(r.total_count),
    paidCount: Number(r.paid_count),
    shortUrl: r.short_url ?? null,
    cancelAtCycleEnd: Boolean(r.cancel_at_cycle_end),
    currentStart: toIsoNullable(r.current_start),
    currentEnd: toIsoNullable(r.current_end),
    nextChargeAt: toIsoNullable(r.next_charge_at),
    activatedAt: toIsoNullable(r.activated_at),
    haltedAt: toIsoNullable(r.halted_at),
    cancelledAt: toIsoNullable(r.cancelled_at),
    endedAt: toIsoNullable(r.ended_at),
    providerErrorSummary: r.provider_error_summary ?? null,
    createdAt: toIsoRequired(r.created_at),
    updatedAt: toIsoRequired(r.updated_at)
  };
}

function mapInvoiceRow(r: any): SubscriptionInvoiceRecord {
  return {
    id: String(r.id),
    subscriptionId: String(r.subscription_id),
    merchantId: String(r.merchant_id),
    providerEnv: r.provider_env as ProviderEnv,
    razorpayInvoiceId: r.razorpay_invoice_id ?? null,
    razorpayPaymentId: r.razorpay_payment_id ?? null,
    amountMinor: Number(r.amount_minor),
    currency: 'INR',
    status: r.status,
    billingStart: toIsoNullable(r.billing_start),
    billingEnd: toIsoNullable(r.billing_end),
    paidAt: toIsoNullable(r.paid_at),
    createdAt: toIsoRequired(r.created_at)
  };
}

function parsePlanInput(raw: Record<string, unknown>): {
  planCode: string;
  displayName: string;
  description: string | null;
  billingPeriod: BillingPeriod;
  intervalCount: number;
  priceMinor: number;
  razorpayPlanId: string;
  activate: boolean;
} {
  const planCode = typeof raw.planCode === 'string' ? raw.planCode.trim().toUpperCase() : '';
  if (!PLAN_CODE_REGEX.test(planCode)) {
    throw new SubscriptionDomainError(
      'INVALID_PLAN_CODE',
      400,
      'planCode must be 2–63 characters of uppercase letters, digits, underscores, or hyphens.'
    );
  }

  const displayName = typeof raw.displayName === 'string' ? raw.displayName.trim() : '';
  if (displayName.length < 2 || displayName.length > 160) {
    throw new SubscriptionDomainError('INVALID_INPUT', 400, 'displayName must be between 2 and 160 characters.');
  }

  const description =
    typeof raw.description === 'string' && raw.description.trim()
      ? raw.description.trim().slice(0, 600)
      : null;

  const billingPeriodRaw =
    typeof raw.billingPeriod === 'string' ? raw.billingPeriod.trim().toUpperCase() : '';
  if (!BILLING_PERIODS.includes(billingPeriodRaw as BillingPeriod)) {
    throw new SubscriptionDomainError('INVALID_INPUT', 400, 'billingPeriod must be MONTHLY or YEARLY.');
  }
  const billingPeriod = billingPeriodRaw as BillingPeriod;

  const intervalCount = raw.intervalCount !== undefined ? Number(raw.intervalCount) : 1;
  if (!Number.isSafeInteger(intervalCount) || intervalCount < 1 || intervalCount > 12) {
    throw new SubscriptionDomainError('INVALID_INPUT', 400, 'intervalCount must be an integer between 1 and 12.');
  }

  const priceMinor = Number(raw.priceMinor);
  if (!Number.isSafeInteger(priceMinor) || priceMinor <= 0 || priceMinor > 100_000_000) {
    throw new SubscriptionDomainError(
      'INVALID_PRICE',
      400,
      'priceMinor must be a positive integer in INR paise (never invented or zero).'
    );
  }

  const razorpayPlanId =
    typeof raw.razorpayPlanId === 'string' ? raw.razorpayPlanId.trim() : '';
  if (!RAZORPAY_PLAN_ID_REGEX.test(razorpayPlanId)) {
    throw new SubscriptionDomainError(
      'INVALID_PROVIDER_PLAN_ID',
      400,
      'razorpayPlanId must be a valid Razorpay Plan ID (e.g., plan_...).'
    );
  }

  return {
    planCode,
    displayName,
    description,
    billingPeriod,
    intervalCount,
    priceMinor,
    razorpayPlanId,
    activate: raw.activate === true
  };
}

/**
 * Verifies a server-fetched Razorpay Plan strictly matches the Admin's declared amount,
 * INR currency, billing period, and billing interval before registration/activation.
 */
export function assertRazorpayPlanMatchesConfig(params: {
  providerPlan: RazorpayPlanEntity;
  expectedBillingPeriod: BillingPeriod;
  expectedIntervalCount: number;
  expectedPriceMinor: number;
}): void {
  const { providerPlan, expectedBillingPeriod, expectedIntervalCount, expectedPriceMinor } = params;
  const actualPeriod = String(providerPlan.period || '').trim().toLowerCase();
  const expectedRzpPeriod = expectedBillingPeriod === 'MONTHLY' ? 'monthly' : 'yearly';
  if (actualPeriod !== expectedRzpPeriod) {
    throw new SubscriptionDomainError(
      'PROVIDER_PLAN_MISMATCH',
      422,
      `Razorpay plan period mismatch: expected "${expectedRzpPeriod}", got "${actualPeriod}".`
    );
  }
  if (Number(providerPlan.interval) !== expectedIntervalCount) {
    throw new SubscriptionDomainError(
      'PROVIDER_PLAN_MISMATCH',
      422,
      `Razorpay plan interval mismatch: expected ${expectedIntervalCount}, got ${providerPlan.interval}.`
    );
  }
  const itemCurrency = String(providerPlan.item?.currency || '').trim().toUpperCase();
  if (itemCurrency !== 'INR') {
    throw new SubscriptionDomainError(
      'PROVIDER_PLAN_MISMATCH',
      422,
      `Razorpay plan currency mismatch: expected INR, got "${itemCurrency}".`
    );
  }
  const itemAmount = Number(providerPlan.item?.amount);
  if (itemAmount !== expectedPriceMinor) {
    throw new SubscriptionDomainError(
      'PROVIDER_PLAN_MISMATCH',
      422,
      `Razorpay plan amount mismatch: expected ${expectedPriceMinor} paise, got ${itemAmount} paise.`
    );
  }
}

async function queueSubscriptionOwnerNotification(
  client: StrictPgClient,
  params: {
    merchantId: string;
    eventType:
      | 'SUBSCRIPTION_AUTHORISATION_REQUIRED'
      | 'SUBSCRIPTION_ACTIVATED'
      | 'SUBSCRIPTION_CHARGED'
      | 'SUBSCRIPTION_PAYMENT_FAILED'
      | 'SUBSCRIPTION_HALTED'
      | 'SUBSCRIPTION_CANCELLED'
      | 'SUBSCRIPTION_COMPLETED'
      | 'SUBSCRIPTION_EXPIRED';
    payload: Record<string, unknown>;
  }
): Promise<void> {
  await client.query(
    `INSERT INTO owner_notification_events
       (merchant_id, event_type, payload, recipient_role, owner_seller_account_id)
     SELECT sm.merchant_id, $2, $3::jsonb, 'OWNER', sa.id
     FROM store_memberships sm
     JOIN seller_accounts sa ON sa.id = sm.seller_account_id AND sa.status = 'ACTIVE'
     WHERE sm.merchant_id = $1
       AND sm.role = 'OWNER'
       AND sm.status = 'ACTIVE'
     ORDER BY sm.created_at ASC
     LIMIT 1`,
    [params.merchantId, params.eventType, JSON.stringify(params.payload)]
  );
}

// ===========================================================================
// Feature-Flag Enforcement Helper (Explicitly OFF by default in Phase 2.4A)
// ===========================================================================

export async function isStoreSubscriptionEntitlementActive(
  pool: Pick<StrictPgPool, 'query'>,
  config: Pick<GatewayConfig, 'subscriptionEnforcementEnabled' | 'razorpayMode'>,
  storeId: string
): Promise<{ enforcementEnabled: boolean; entitled: boolean; reason: string | null }> {
  if (!config.subscriptionEnforcementEnabled) {
    return { enforcementEnabled: false, entitled: true, reason: null };
  }
  const envMode: ProviderEnv = config.razorpayMode === 'live' ? 'live' : 'test';
  const res = await pool.query(
    `SELECT id FROM store_subscriptions
     WHERE merchant_id = $1 AND provider_env = $2 AND local_status = 'ACTIVE'
     LIMIT 1`,
    [storeId, envMode]
  );
  if (res.rows.length > 0) {
    return { enforcementEnabled: true, entitled: true, reason: null };
  }
  return {
    enforcementEnabled: true,
    entitled: false,
    reason: 'SUBSCRIPTION_ENTITLEMENT_REQUIRED'
  };
}

// ===========================================================================
// Admin Plan Management Services
// ===========================================================================

export async function listAdminSubscriptionPlans(
  pool: StrictPgPool,
  config: Pick<GatewayConfig, 'razorpayMode' | 'razorpayKeyId' | 'razorpayKeySecret' | 'subscriptionEnforcementEnabled'>
): Promise<{
  providerEnv: ProviderEnv;
  providerConfigured: boolean;
  subscriptionEnforcementEnabled: boolean;
  plans: MerchantSubscriptionPlan[];
  statusTotals: Record<string, number>;
}> {
  const providerEnv: ProviderEnv = config.razorpayMode === 'live' ? 'live' : 'test';
  const providerConfigured = Boolean(
    config.razorpayKeyId?.trim() &&
      config.razorpayKeySecret?.trim() &&
      !(providerEnv === 'test' && config.razorpayKeyId.trim().startsWith('rzp_live_')) &&
      !(providerEnv === 'live' && config.razorpayKeyId.trim().startsWith('rzp_test_'))
  );

  const plansRes = await pool.query(
    `SELECT * FROM merchant_subscription_plans
     ORDER BY CASE status WHEN 'ACTIVE' THEN 1 WHEN 'DRAFT' THEN 2 ELSE 3 END, created_at DESC`
  );

  const countsRes = await pool.query(
    `SELECT plan_id, local_status, COUNT(*)::int AS cnt
     FROM store_subscriptions
     GROUP BY plan_id, local_status`
  );

  const planCountsMap = new Map<string, Record<string, number>>();
  const statusTotals: Record<string, number> = {};
  for (const row of countsRes.rows) {
    const pid = String(row.plan_id);
    const st = String(row.local_status);
    const cnt = Number(row.cnt);
    const entry = planCountsMap.get(pid) ?? {};
    entry[st] = (entry[st] ?? 0) + cnt;
    planCountsMap.set(pid, entry);
    statusTotals[st] = (statusTotals[st] ?? 0) + cnt;
  }

  return {
    providerEnv,
    providerConfigured,
    subscriptionEnforcementEnabled: Boolean(config.subscriptionEnforcementEnabled),
    plans: plansRes.rows.map((r) => mapPlanRow(r, planCountsMap.get(String(r.id)) ?? {})),
    statusTotals
  };
}

export async function createAdminSubscriptionPlan(
  pool: StrictPgPool,
  config: Pick<GatewayConfig, 'razorpayMode'>,
  razorpayClient: RazorpayClient,
  params: { adminId: string; body: Record<string, unknown> }
): Promise<MerchantSubscriptionPlan> {
  if (!UUID_REGEX.test(params.adminId)) {
    throw new SubscriptionDomainError('INVALID_ADMIN', 400, 'Invalid admin actor ID.');
  }
  const input = parsePlanInput(params.body);
  const providerEnv: ProviderEnv = config.razorpayMode === 'live' ? 'live' : 'test';

  if (razorpayClient.mode !== providerEnv) {
    throw new SubscriptionDomainError(
      'PROVIDER_ENVIRONMENT_MISMATCH',
      400,
      'Razorpay client environment does not match active gateway mode.'
    );
  }

  // Server-side verification against Razorpay BEFORE inserting verified plan
  let providerPlan: RazorpayPlanEntity;
  try {
    providerPlan = await razorpayClient.fetchPlan(input.razorpayPlanId);
  } catch (err) {
    if (err instanceof RazorpayProviderError) {
      throw new SubscriptionDomainError(err.code, err.status, err.message);
    }
    throw err;
  }

  assertRazorpayPlanMatchesConfig({
    providerPlan,
    expectedBillingPeriod: input.billingPeriod,
    expectedIntervalCount: input.intervalCount,
    expectedPriceMinor: input.priceMinor
  });

  const scrubbedSnapshot = scrubRazorpayPayload(providerPlan) as unknown as Record<string, unknown>;
  const initialStatus: PlanStatus = input.activate ? 'ACTIVE' : 'DRAFT';

  try {
    return await withPgTransaction(pool, async (client) => {
      const insertRes = await client.query(
        `INSERT INTO merchant_subscription_plans
           (plan_code, display_name, description, billing_period, interval_count,
            price_minor, currency, provider_env, razorpay_plan_id, status,
            provider_verified_at, provider_plan_snapshot, created_by_admin_id)
         VALUES ($1, $2, $3, $4, $5, $6, 'INR', $7, $8, $9, CURRENT_TIMESTAMP, $10::jsonb, $11)
         RETURNING *`,
        [
          input.planCode,
          input.displayName,
          input.description,
          input.billingPeriod,
          input.intervalCount,
          input.priceMinor,
          providerEnv,
          input.razorpayPlanId,
          initialStatus,
          JSON.stringify(scrubbedSnapshot),
          params.adminId
        ]
      );
      const plan = mapPlanRow(insertRes.rows[0], {});

      await client.query(
        `INSERT INTO subscription_admin_audit_events (admin_id, plan_id, event_type, metadata)
         VALUES ($1, $2, $3, $4::jsonb)`,
        [
          params.adminId,
          plan.id,
          input.activate ? 'PLAN_CREATED_AND_ACTIVATED' : 'PLAN_CREATED_DRAFT',
          JSON.stringify({
            planCode: plan.planCode,
            razorpayPlanId: plan.razorpayPlanId,
            providerEnv: plan.providerEnv,
            priceMinor: plan.priceMinor,
            billingPeriod: plan.billingPeriod,
            intervalCount: plan.intervalCount
          })
        ]
      );

      return plan;
    });
  } catch (err: any) {
    if (err?.code === '23505') {
      throw new SubscriptionDomainError(
        'DUPLICATE_PLAN',
        409,
        'A subscription plan with this planCode or Razorpay Plan ID already exists for this environment.'
      );
    }
    throw err;
  }
}

export async function verifyAndActivateAdminPlan(
  pool: StrictPgPool,
  config: Pick<GatewayConfig, 'razorpayMode'>,
  razorpayClient: RazorpayClient,
  params: { adminId: string; planId: string }
): Promise<MerchantSubscriptionPlan> {
  if (!UUID_REGEX.test(params.planId)) {
    throw new SubscriptionDomainError('INVALID_PLAN_ID', 400, 'Invalid plan UUID.');
  }
  const providerEnv: ProviderEnv = config.razorpayMode === 'live' ? 'live' : 'test';

  const existingRes = await pool.query(`SELECT * FROM merchant_subscription_plans WHERE id = $1`, [params.planId]);
  if (existingRes.rows.length === 0) {
    throw new SubscriptionDomainError('PLAN_NOT_FOUND', 404, 'Subscription plan not found.');
  }
  const existing = existingRes.rows[0];
  if (existing.provider_env !== providerEnv) {
    throw new SubscriptionDomainError(
      'PROVIDER_ENVIRONMENT_MISMATCH',
      409,
      `Cannot activate ${existing.provider_env} plan while gateway is in ${providerEnv} mode.`
    );
  }
  if (existing.status === 'ARCHIVED') {
    throw new SubscriptionDomainError('PLAN_ARCHIVED', 409, 'Archived plans cannot be re-activated. Create a new plan version.');
  }

  let providerPlan: RazorpayPlanEntity;
  try {
    providerPlan = await razorpayClient.fetchPlan(String(existing.razorpay_plan_id));
  } catch (err) {
    if (err instanceof RazorpayProviderError) {
      throw new SubscriptionDomainError(err.code, err.status, err.message);
    }
    throw err;
  }

  assertRazorpayPlanMatchesConfig({
    providerPlan,
    expectedBillingPeriod: existing.billing_period as BillingPeriod,
    expectedIntervalCount: Number(existing.interval_count),
    expectedPriceMinor: Number(existing.price_minor)
  });

  const scrubbed = scrubRazorpayPayload(providerPlan);

  return withPgTransaction(pool, async (client) => {
    const updRes = await client.query(
      `UPDATE merchant_subscription_plans
       SET status = 'ACTIVE',
           provider_verified_at = COALESCE(provider_verified_at, CURRENT_TIMESTAMP),
           provider_plan_snapshot = $1::jsonb,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2
       RETURNING *`,
      [JSON.stringify(scrubbed), params.planId]
    );
    const plan = mapPlanRow(updRes.rows[0]);

    await client.query(
      `INSERT INTO subscription_admin_audit_events (admin_id, plan_id, event_type, metadata)
       VALUES ($1, $2, 'PLAN_VERIFIED_AND_ACTIVATED', $3::jsonb)`,
      [
        params.adminId,
        plan.id,
        JSON.stringify({ razorpayPlanId: plan.razorpayPlanId, providerEnv: plan.providerEnv })
      ]
    );
    return plan;
  });
}

export async function archiveAdminSubscriptionPlan(
  pool: StrictPgPool,
  params: { adminId: string; planId: string }
): Promise<MerchantSubscriptionPlan> {
  if (!UUID_REGEX.test(params.planId)) {
    throw new SubscriptionDomainError('INVALID_PLAN_ID', 400, 'Invalid plan UUID.');
  }

  return withPgTransaction(pool, async (client) => {
    const curRes = await client.query(
      `SELECT * FROM merchant_subscription_plans WHERE id = $1 FOR UPDATE`,
      [params.planId]
    );
    if (curRes.rows.length === 0) {
      throw new SubscriptionDomainError('PLAN_NOT_FOUND', 404, 'Subscription plan not found.');
    }
    if (curRes.rows[0].status === 'ARCHIVED') {
      return mapPlanRow(curRes.rows[0]);
    }

    const updRes = await client.query(
      `UPDATE merchant_subscription_plans
       SET status = 'ARCHIVED',
           archived_by_admin_id = $1,
           archived_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2
       RETURNING *`,
      [params.adminId, params.planId]
    );
    const plan = mapPlanRow(updRes.rows[0]);

    await client.query(
      `INSERT INTO subscription_admin_audit_events (admin_id, plan_id, event_type, metadata)
       VALUES ($1, $2, 'PLAN_ARCHIVED', $3::jsonb)`,
      [
        params.adminId,
        plan.id,
        JSON.stringify({ planCode: plan.planCode, providerEnv: plan.providerEnv })
      ]
    );
    return plan;
  });
}

// ===========================================================================
// Seller Owner Subscription Operations
// ===========================================================================

export async function getStoreSubscriptionOverview(
  pool: StrictPgPool,
  config: Pick<GatewayConfig, 'razorpayMode' | 'razorpayKeyId' | 'razorpayKeySecret' | 'subscriptionEnforcementEnabled'> &
    Partial<Pick<GatewayConfig, 'razorpayRouteEnabled'>>,
  storeId: string
): Promise<SellerStoreBillingOverview> {
  if (!UUID_REGEX.test(storeId)) {
    throw new SubscriptionDomainError('INVALID_STORE_ID', 400, 'Valid store UUID is required.');
  }
  const providerEnv: ProviderEnv = config.razorpayMode === 'live' ? 'live' : 'test';
  let resolvedKeyId: string | null = null;
  try {
    resolvedKeyId = resolveRazorpayCredentials(config).keyId;
  } catch {
    resolvedKeyId = null;
  }
  const providerConfigured = Boolean(resolvedKeyId);

  const [subsRes, invRes, plansRes] = await Promise.all([
    pool.query(
      `SELECT * FROM store_subscriptions
       WHERE merchant_id = $1 AND provider_env = $2
       ORDER BY created_at DESC, id DESC
       LIMIT 30`,
      [storeId, providerEnv]
    ),
    pool.query(
      `SELECT * FROM subscription_invoices
       WHERE merchant_id = $1 AND provider_env = $2
       ORDER BY created_at DESC, id DESC
       LIMIT 50`,
      [storeId, providerEnv]
    ),
    pool.query(
      `SELECT * FROM merchant_subscription_plans
       WHERE provider_env = $1 AND status = 'ACTIVE' AND provider_verified_at IS NOT NULL
       ORDER BY price_minor ASC, created_at DESC`,
      [providerEnv]
    )
  ]);

  const subs = subsRes.rows.map(mapSubscriptionRow);
  const currentSubscription =
    subs.find((s) => (NON_TERMINAL_LOCAL_STATUSES as readonly string[]).includes(s.localStatus)) ?? null;

  return {
    storeId,
    providerEnv,
    providerConfigured,
    razorpayKeyId: resolvedKeyId,
    razorpayRouteEnabled: Boolean(config.razorpayRouteEnabled),
    subscriptionEnforcementEnabled: Boolean(config.subscriptionEnforcementEnabled),
    hasActiveEntitlement: currentSubscription?.localStatus === 'ACTIVE',
    currentSubscription,
    history: subs,
    invoices: invRes.rows.map(mapInvoiceRow),
    availablePlans: plansRes.rows.map((r) => mapPlanRow(r))
  };
}

export async function createStoreSubscription(
  pool: StrictPgPool,
  config: Pick<GatewayConfig, 'razorpayMode' | 'razorpayRecurringMaxYears'>,
  razorpayClient: RazorpayClient,
  params: {
    storeId: string;
    sellerAccountId: string;
    planId: string;
    idempotencyKey?: string | null;
  }
): Promise<{ subscription: StoreSubscriptionRecord; idempotentReplay: boolean }> {
  if (!UUID_REGEX.test(params.storeId) || !UUID_REGEX.test(params.planId)) {
    throw new SubscriptionDomainError('INVALID_INPUT', 400, 'Valid storeId and planId UUIDs are required.');
  }

  const providerEnv: ProviderEnv = config.razorpayMode === 'live' ? 'live' : 'test';
  const idempotencyKey =
    typeof params.idempotencyKey === 'string' && params.idempotencyKey.trim()
      ? params.idempotencyKey.trim().slice(0, 120)
      : null;

  if (!razorpayClient.isConfigured()) {
    throw new SubscriptionDomainError(
      'PROVIDER_NOT_CONFIGURED',
      503,
      `Razorpay subscription billing is not configured for ${providerEnv} mode. Please ask an administrator to configure provider keys.`
    );
  }
  if (razorpayClient.mode !== providerEnv) {
    throw new SubscriptionDomainError(
      'PROVIDER_ENVIRONMENT_MISMATCH',
      503,
      'Razorpay client environment does not match gateway configuration.'
    );
  }

  // Phase 1 TX: Atomically lock store, validate plan, guard against duplicate current subscriptions & idempotency
  const prep = await withPgTransaction(pool, async (client) => {
    const storeRes = await client.query(
      `SELECT id, business_name FROM merchants WHERE id = $1 FOR UPDATE`,
      [params.storeId]
    );
    if (storeRes.rows.length === 0) {
      throw new SubscriptionDomainError('STORE_NOT_FOUND', 404, 'Store not found.');
    }

    if (idempotencyKey) {
      const existingIdem = await client.query(
        `SELECT * FROM store_subscriptions
         WHERE merchant_id = $1 AND idempotency_key = $2`,
        [params.storeId, idempotencyKey]
      );
      if (existingIdem.rows.length > 0) {
        const row = existingIdem.rows[0];
        if (String(row.plan_id) !== params.planId) {
          throw new SubscriptionDomainError(
            'IDEMPOTENCY_KEY_CONFLICT',
            409,
            'Idempotency key was already used for a different subscription plan.'
          );
        }
        return { replay: mapSubscriptionRow(row), pendingInit: null };
      }
    }

    const activeRes = await client.query(
      `SELECT id, local_status FROM store_subscriptions
       WHERE merchant_id = $1 AND provider_env = $2
         AND local_status IN ('AWAITING_AUTHORISATION','AUTHORISED_PENDING_ACTIVATION','ACTIVE','PAYMENT_ATTENTION_REQUIRED','HALTED')
       LIMIT 1`,
      [params.storeId, providerEnv]
    );
    if (activeRes.rows.length > 0) {
      throw new SubscriptionDomainError(
        'SUBSCRIPTION_ALREADY_EXISTS',
        409,
        `Store already has an active or pending subscription (${activeRes.rows[0].local_status}). Complete or cancel the existing subscription first.`,
        { existingSubscriptionId: String(activeRes.rows[0].id), localStatus: String(activeRes.rows[0].local_status) }
      );
    }

    const planRes = await client.query(
      `SELECT * FROM merchant_subscription_plans WHERE id = $1`,
      [params.planId]
    );
    if (planRes.rows.length === 0) {
      throw new SubscriptionDomainError('PLAN_NOT_FOUND', 404, 'Subscription plan not found.');
    }
    const plan = planRes.rows[0];
    if (plan.provider_env !== providerEnv) {
      throw new SubscriptionDomainError(
        'PROVIDER_ENVIRONMENT_MISMATCH',
        409,
        `Selected plan belongs to "${plan.provider_env}" environment, not active "${providerEnv}" mode.`
      );
    }
    if (plan.status !== 'ACTIVE' || !plan.provider_verified_at) {
      throw new SubscriptionDomainError(
        'PLAN_NOT_ACTIVE',
        409,
        'Selected subscription plan is not active or provider-verified.'
      );
    }

    const totalCount = computeRecurringTotalCount({
      billingPeriod: plan.billing_period as BillingPeriod,
      intervalCount: Number(plan.interval_count),
      maxYears: config.razorpayRecurringMaxYears
    });

    const insertRes = await client.query(
      `INSERT INTO store_subscriptions
         (merchant_id, plan_id, created_by_seller_account_id, provider, provider_env,
          provider_status, local_status, plan_code_snapshot, plan_name_snapshot,
          billing_period_snapshot, interval_count_snapshot, price_minor_snapshot,
          currency_snapshot, total_count, idempotency_key)
       VALUES ($1, $2, $3, 'RAZORPAY', $4, 'PENDING_INIT', 'AWAITING_AUTHORISATION',
               $5, $6, $7, $8, $9, 'INR', $10, $11)
       RETURNING *`,
      [
        params.storeId,
        plan.id,
        params.sellerAccountId,
        providerEnv,
        plan.plan_code,
        plan.display_name,
        plan.billing_period,
        plan.interval_count,
        plan.price_minor,
        totalCount,
        idempotencyKey
      ]
    );

    return {
      replay: null,
      pendingInit: {
        localSubscriptionId: String(insertRes.rows[0].id),
        razorpayPlanId: String(plan.razorpay_plan_id),
        planName: String(plan.display_name),
        storeName: String(storeRes.rows[0].business_name),
        totalCount,
        priceMinor: Number(plan.price_minor)
      }
    };
  });

  if (prep.replay) {
    return { subscription: prep.replay, idempotentReplay: true };
  }

  const init = prep.pendingInit!;

  // Outbound Razorpay subscription creation (external HTTP outside DB lock)
  // Using customer_notify=false because StreetVerse sends idempotent Owner alerts via transactional outbox.
  try {
    const rzpSub = await razorpayClient.createSubscription({
      planId: init.razorpayPlanId,
      totalCount: init.totalCount,
      customerNotify: false,
      notes: {
        merchant_id: params.storeId,
        local_subscription_id: init.localSubscriptionId,
        provider_env: providerEnv
      }
    });

    const mappedLocal = mapProviderToLocalSubscriptionStatus(rzpSub.status);
    // Security rule: never mark ACTIVE merely at creation time even if mock unexpectedly says created/etc.
    const safeLocal: LocalSubscriptionStatus =
      mappedLocal === 'ACTIVE' ? 'AWAITING_AUTHORISATION' : mappedLocal;
    const safeProviderStatus: ProviderSubscriptionStatus =
      rzpSub.status === 'active' ? 'created' : ((rzpSub.status as ProviderSubscriptionStatus) || 'created');

    const finalized = await withPgTransaction(pool, async (client) => {
      const upd = await client.query(
        `UPDATE store_subscriptions
         SET razorpay_subscription_id = $1,
             provider_status = $2,
             local_status = $3,
             short_url = $4,
             total_count = COALESCE($5, total_count),
             paid_count = COALESCE($6, paid_count),
             current_start = COALESCE($7, current_start),
             current_end = COALESCE($8, current_end),
             next_charge_at = COALESCE($9, next_charge_at),
             last_provider_synced_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $10
         RETURNING *`,
        [
          String(rzpSub.id),
          safeProviderStatus,
          safeLocal,
          rzpSub.short_url ?? null,
          Number.isSafeInteger(rzpSub.total_count) && rzpSub.total_count > 0 ? rzpSub.total_count : null,
          Number.isSafeInteger(rzpSub.paid_count) && rzpSub.paid_count >= 0 ? rzpSub.paid_count : null,
          unixToDate(rzpSub.current_start),
          unixToDate(rzpSub.current_end),
          unixToDate(rzpSub.charge_at),
          init.localSubscriptionId
        ]
      );

      await queueSubscriptionOwnerNotification(client, {
        merchantId: params.storeId,
        eventType: 'SUBSCRIPTION_AUTHORISATION_REQUIRED',
        payload: {
          subscriptionId: init.localSubscriptionId,
          razorpaySubscriptionId: String(rzpSub.id),
          businessName: init.storeName,
          planName: init.planName,
          priceMinor: init.priceMinor,
          shortUrl: rzpSub.short_url ?? null
        }
      });

      return mapSubscriptionRow(upd.rows[0]);
    });

    return { subscription: finalized, idempotentReplay: false };
  } catch (err: any) {
    // Compensating state update: release partial unique slot & preserve audit trail cleanly without inventing active state
    const errSummary = sanitizeErrorForLog(err).slice(0, 280);
    await pool
      .query(
        `UPDATE store_subscriptions
         SET provider_status = 'FAILED_INIT',
             local_status = 'CREATION_FAILED',
             provider_error_summary = $1,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $2 AND provider_status = 'PENDING_INIT'`,
        [errSummary, init.localSubscriptionId]
      )
      .catch(() => {});

    if (err instanceof RazorpayProviderError) {
      throw new SubscriptionDomainError(err.code, err.status, err.message);
    }
    if (err instanceof SubscriptionDomainError) {
      throw err;
    }
    throw new SubscriptionDomainError(
      'PROVIDER_UNAVAILABLE',
      502,
      'Failed to initialize subscription with Razorpay.'
    );
  }
}

export async function cancelStoreSubscription(
  pool: StrictPgPool,
  config: Pick<GatewayConfig, 'razorpayMode'>,
  razorpayClient: RazorpayClient,
  params: {
    storeId: string;
    sellerAccountId: string;
    subscriptionId: string;
    cancelAtCycleEnd: boolean;
  }
): Promise<StoreSubscriptionRecord> {
  if (!UUID_REGEX.test(params.storeId) || !UUID_REGEX.test(params.subscriptionId)) {
    throw new SubscriptionDomainError('INVALID_INPUT', 400, 'Valid storeId and subscriptionId UUIDs are required.');
  }

  const providerEnv: ProviderEnv = config.razorpayMode === 'live' ? 'live' : 'test';
  const curRes = await pool.query(
    `SELECT ss.*, m.business_name AS store_name
     FROM store_subscriptions ss
     JOIN merchants m ON m.id = ss.merchant_id
     WHERE ss.id = $1 AND ss.merchant_id = $2 AND ss.provider_env = $3`,
    [params.subscriptionId, params.storeId, providerEnv]
  );
  if (curRes.rows.length === 0) {
    throw new SubscriptionDomainError('SUBSCRIPTION_NOT_FOUND', 404, 'Subscription not found for this store.');
  }
  const cur = curRes.rows[0];
  const localStatus = cur.local_status as LocalSubscriptionStatus;
  if (TERMINAL_LOCAL_STATUSES.has(localStatus)) {
    throw new SubscriptionDomainError(
      'SUBSCRIPTION_NOT_CANCELLABLE',
      409,
      `Subscription is already in terminal state ${localStatus}.`
    );
  }

  if (params.cancelAtCycleEnd && localStatus !== 'ACTIVE' && localStatus !== 'AUTHORISED_PENDING_ACTIVATION') {
    throw new SubscriptionDomainError(
      'CANCEL_AT_CYCLE_END_UNAVAILABLE',
      409,
      'End-of-cycle cancellation is only supported after subscription authorisation/activation. Use immediate cancellation instead.'
    );
  }

  if (!cur.razorpay_subscription_id) {
    throw new SubscriptionDomainError(
      'PROVIDER_SUBSCRIPTION_MISSING',
      409,
      'Subscription has no confirmed Razorpay subscription ID yet.'
    );
  }

  let rzpRes: RazorpaySubscriptionEntity;
  try {
    rzpRes = await razorpayClient.cancelSubscription(String(cur.razorpay_subscription_id), {
      cancelAtCycleEnd: params.cancelAtCycleEnd
    });
  } catch (err) {
    if (err instanceof RazorpayProviderError) {
      throw new SubscriptionDomainError(err.code, err.status, err.message);
    }
    throw err;
  }

  return withPgTransaction(pool, async (client) => {
    const locked = await client.query(
      `SELECT * FROM store_subscriptions WHERE id = $1 FOR UPDATE`,
      [params.subscriptionId]
    );
    const existing = locked.rows[0];
    const nextProviderStatus = String(rzpRes.status || (params.cancelAtCycleEnd ? existing.provider_status : 'cancelled'));
    const nextLocalStatus =
      params.cancelAtCycleEnd && nextProviderStatus !== 'cancelled'
        ? (existing.local_status as LocalSubscriptionStatus)
        : mapProviderToLocalSubscriptionStatus(nextProviderStatus);

    const upd = await client.query(
      `UPDATE store_subscriptions
       SET provider_status = $1,
           local_status = $2::varchar,
           cancel_at_cycle_end = $3,
           cancelled_at = CASE WHEN $2::text = 'CANCELLED' THEN COALESCE(cancelled_at, CURRENT_TIMESTAMP) ELSE cancelled_at END,
           ended_at = CASE WHEN $2::text = 'CANCELLED' THEN COALESCE(ended_at, CURRENT_TIMESTAMP) ELSE ended_at END,
           last_provider_synced_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $4
       RETURNING *`,
      [nextProviderStatus, nextLocalStatus, params.cancelAtCycleEnd, params.subscriptionId]
    );

    if (nextLocalStatus === 'CANCELLED') {
      await queueSubscriptionOwnerNotification(client, {
        merchantId: params.storeId,
        eventType: 'SUBSCRIPTION_CANCELLED',
        payload: {
          subscriptionId: params.subscriptionId,
          razorpaySubscriptionId: String(cur.razorpay_subscription_id),
          businessName: cur.store_name,
          planName: existing.plan_name_snapshot,
          cancelAtCycleEnd: false
        }
      });
    }

    return mapSubscriptionRow(upd.rows[0]);
  });
}

export async function verifyStoreSubscriptionCheckout(
  pool: StrictPgPool,
  config: Pick<GatewayConfig, 'razorpayMode' | 'razorpayKeyId' | 'razorpayKeySecret'>,
  razorpayClient: RazorpayClient,
  params: {
    storeId: string;
    subscriptionId: string;
    razorpaySubscriptionId: string;
    razorpayPaymentId: string;
    razorpaySignature: string;
  }
): Promise<{
  subscription: StoreSubscriptionRecord;
  alreadyActive: boolean;
  checkoutVerified: true;
}> {
  if (!UUID_REGEX.test(params.storeId) || !UUID_REGEX.test(params.subscriptionId)) {
    throw new SubscriptionDomainError('INVALID_INPUT', 400, 'Valid storeId and subscriptionId UUIDs are required.');
  }

  const rzpSubId = typeof params.razorpaySubscriptionId === 'string' ? params.razorpaySubscriptionId.trim() : '';
  const rzpPayId = typeof params.razorpayPaymentId === 'string' ? params.razorpayPaymentId.trim() : '';
  const rzpSig = typeof params.razorpaySignature === 'string' ? params.razorpaySignature.trim() : '';

  if (!rzpSubId || !rzpPayId || !rzpSig) {
    throw new SubscriptionDomainError(
      'INVALID_INPUT',
      400,
      'razorpaySubscriptionId, razorpayPaymentId, and razorpaySignature are required.'
    );
  }

  const providerEnv: ProviderEnv = config.razorpayMode === 'live' ? 'live' : 'test';
  let creds: { mode: 'test' | 'live'; keyId: string; keySecret: string };
  try {
    creds = resolveRazorpayCredentials(config);
  } catch (err) {
    if (err instanceof RazorpayProviderError) {
      throw new SubscriptionDomainError(err.code, err.status, err.message);
    }
    throw err;
  }

  if (!razorpayClient.isConfigured()) {
    throw new SubscriptionDomainError('PROVIDER_NOT_CONFIGURED', 503, 'Razorpay subscription billing is not configured.');
  }
  if (razorpayClient.mode !== providerEnv) {
    throw new SubscriptionDomainError(
      'PROVIDER_ENVIRONMENT_MISMATCH',
      503,
      'Razorpay client environment does not match gateway configuration.'
    );
  }

  const curRes = await pool.query(
    `SELECT ss.*, m.business_name AS store_name
     FROM store_subscriptions ss
     JOIN merchants m ON m.id = ss.merchant_id
     WHERE ss.id = $1 AND ss.merchant_id = $2 AND ss.provider_env = $3`,
    [params.subscriptionId, params.storeId, providerEnv]
  );
  if (curRes.rows.length === 0) {
    throw new SubscriptionDomainError('SUBSCRIPTION_NOT_FOUND', 404, 'Subscription not found for this store.');
  }
  const cur = curRes.rows[0];
  const storedSubId = typeof cur.razorpay_subscription_id === 'string' ? cur.razorpay_subscription_id.trim() : '';
  if (!storedSubId || storedSubId !== rzpSubId) {
    throw new SubscriptionDomainError(
      'SUBSCRIPTION_MISMATCH',
      400,
      'Returned Razorpay subscription ID does not match the store subscription record.'
    );
  }

  const sigCheck = verifySubscriptionCheckoutSignature({
    razorpaySubscriptionId: storedSubId,
    razorpayPaymentId: rzpPayId,
    signature: rzpSig,
    keySecret: creds.keySecret
  });
  if (!sigCheck.valid) {
    throw new SubscriptionDomainError('INVALID_CHECKOUT_SIGNATURE', 400, sigCheck.reason);
  }

  let authoritativeSub: RazorpaySubscriptionEntity;
  try {
    authoritativeSub = await razorpayClient.fetchSubscription(storedSubId);
  } catch (err) {
    if (err instanceof RazorpayProviderError) {
      throw new SubscriptionDomainError(err.code, err.status, err.message);
    }
    throw err;
  }

  let authoritativePayment: RazorpayPaymentEntity | null = null;
  try {
    authoritativePayment = await razorpayClient.fetchPayment(rzpPayId);
  } catch {
    authoritativePayment = null;
  }

  return withPgTransaction(pool, async (client) => {
    const lockedRes = await client.query(
      `SELECT * FROM store_subscriptions WHERE id = $1 FOR UPDATE`,
      [params.subscriptionId]
    );
    const existing = lockedRes.rows[0];
    const existingLocal = existing.local_status as LocalSubscriptionStatus;

    const candidateProviderStatus = String(authoritativeSub.status || existing.provider_status);
    const candidateLocal = mapProviderToLocalSubscriptionStatus(candidateProviderStatus);

    let shouldUpdateStatus = true;
    if (TERMINAL_LOCAL_STATUSES.has(existingLocal) && !TERMINAL_LOCAL_STATUSES.has(candidateLocal)) {
      shouldUpdateStatus = false;
    }
    const curRank = EARLY_LIFECYCLE_RANK[String(existing.provider_status)] ?? -1;
    const newRank = EARLY_LIFECYCLE_RANK[candidateProviderStatus] ?? -1;
    if (curRank > 0 && newRank > 0 && newRank < curRank) {
      shouldUpdateStatus = false;
    }

    if (authoritativePayment && authoritativePayment.status === 'captured' && authoritativePayment.captured === true) {
      await client.query(
        `INSERT INTO subscription_invoices
           (subscription_id, merchant_id, provider_env, razorpay_invoice_id, razorpay_payment_id,
            amount_minor, currency, status, billing_start, billing_end, paid_at, provider_payload_summary)
         VALUES ($1, $2, $3, $4, $5, $6, 'INR', 'CHARGED', $7, $8, CURRENT_TIMESTAMP, $9::jsonb)
         ON CONFLICT (provider_env, razorpay_payment_id) WHERE razorpay_payment_id IS NOT NULL DO NOTHING`,
        [
          existing.id,
          existing.merchant_id,
          providerEnv,
          authoritativePayment.invoice_id ?? null,
          rzpPayId,
          Number.isSafeInteger(authoritativePayment.amount)
            ? Number(authoritativePayment.amount)
            : Number(existing.price_minor_snapshot),
          unixToDate(authoritativeSub.current_start),
          unixToDate(authoritativeSub.current_end),
          JSON.stringify(scrubRazorpayPayload({ source: 'checkout_verify', paymentId: rzpPayId }))
        ]
      );
    }

    let finalRow = existing;
    if (shouldUpdateStatus) {
      const nextActivatedAt = candidateLocal === 'ACTIVE' ? new Date() : null;
      const nextEndedAt = ['CANCELLED', 'COMPLETED', 'EXPIRED'].includes(candidateLocal) ? new Date() : null;

      const updRes = await client.query(
        `UPDATE store_subscriptions
         SET provider_status = $1,
             local_status = $2,
             paid_count = GREATEST(paid_count, COALESCE($3::int, paid_count)),
             current_start = COALESCE($4::timestamptz, current_start),
             current_end = COALESCE($5::timestamptz, current_end),
             next_charge_at = COALESCE($6::timestamptz, next_charge_at),
             activated_at = COALESCE(activated_at, $7::timestamptz),
             ended_at = COALESCE(ended_at, $8::timestamptz),
             last_provider_synced_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $9
         RETURNING *`,
        [
          candidateProviderStatus,
          candidateLocal,
          typeof authoritativeSub.paid_count === 'number' && authoritativeSub.paid_count >= 0
            ? authoritativeSub.paid_count
            : null,
          unixToDate(authoritativeSub.current_start),
          unixToDate(authoritativeSub.current_end),
          unixToDate(authoritativeSub.charge_at),
          nextActivatedAt,
          nextEndedAt,
          existing.id
        ]
      );
      finalRow = updRes.rows[0];

      if (candidateLocal === 'ACTIVE' && existingLocal !== 'ACTIVE') {
        await queueSubscriptionOwnerNotification(client, {
          merchantId: String(existing.merchant_id),
          eventType: 'SUBSCRIPTION_ACTIVATED',
          payload: {
            subscriptionId: String(existing.id),
            razorpaySubscriptionId: storedSubId,
            razorpayPaymentId: rzpPayId,
            businessName: String(cur.store_name),
            planName: String(existing.plan_name_snapshot),
            priceMinor: Number(existing.price_minor_snapshot),
            localStatus: candidateLocal
          }
        });
      }
    }

    const mapped = mapSubscriptionRow(finalRow);
    return {
      subscription: mapped,
      alreadyActive: existingLocal === 'ACTIVE' && mapped.localStatus === 'ACTIVE',
      checkoutVerified: true
    };
  });
}

// ===========================================================================
// Webhook Receipt & Durable Processing Worker
// ===========================================================================

export async function ingestRazorpaySubscriptionWebhook(
  pool: StrictPgPool,
  config: Pick<GatewayConfig, 'razorpayMode' | 'razorpaySubscriptionWebhookSecret'>,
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
  const webhookSecret = config.razorpaySubscriptionWebhookSecret?.trim();
  if (!webhookSecret) {
    return {
      ok: false,
      status: 503,
      code: 'WEBHOOK_NOT_CONFIGURED',
      error: 'Razorpay subscription webhook secret is not configured.'
    };
  }

  const sigCheck = verifyRazorpayWebhookSignature({
    rawBody: params.rawBody,
    signatureHeader: params.signatureHeader,
    webhookSecret
  });
  if (!sigCheck.valid) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_WEBHOOK_SIGNATURE',
      error: sigCheck.reason
    };
  }

  const rawEventId = Array.isArray(params.eventIdHeader)
    ? params.eventIdHeader[0]
    : params.eventIdHeader;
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
    return {
      ok: false,
      status: 400,
      code: 'INVALID_WEBHOOK_PAYLOAD',
      error: 'Webhook body must be valid JSON.'
    };
  }

  if (!parsedPayload || typeof parsedPayload !== 'object' || typeof parsedPayload.event !== 'string' || !parsedPayload.event.trim()) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_WEBHOOK_PAYLOAD',
      error: 'Webhook JSON missing required event name.'
    };
  }

  const eventName = parsedPayload.event.trim().slice(0, 80);
  const subIdRaw = parsedPayload?.payload?.subscription?.entity?.id ?? parsedPayload?.payload?.invoice?.entity?.subscription_id ?? null;
  const entitySubscriptionId = typeof subIdRaw === 'string' && subIdRaw.trim() ? subIdRaw.trim().slice(0, 80) : null;
  const eventCreatedAt =
    typeof parsedPayload.created_at === 'number' && Number.isSafeInteger(parsedPayload.created_at)
      ? parsedPayload.created_at
      : null;

  const scrubbed = scrubRazorpayPayload(parsedPayload);

  try {
    const insRes = await pool.query(
      `INSERT INTO razorpay_webhook_events
         (provider_env, razorpay_event_id, event_name, entity_subscription_id,
          event_created_at, verified_payload, signature_verified)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, true)
       ON CONFLICT (provider_env, razorpay_event_id) DO NOTHING
       RETURNING id`,
      [providerEnv, eventId, eventName, entitySubscriptionId, eventCreatedAt, JSON.stringify(scrubbed)]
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
    console.error(`[RazorpayWebhook] Durable persistence failed: ${sanitizeErrorForLog(err)}`);
    return {
      ok: false,
      status: 503,
      code: 'WEBHOOK_PERSISTENCE_FAILED',
      error: 'Temporary storage error while persisting verified webhook event.'
    };
  }
}

const KNOWN_SUBSCRIPTION_EVENTS = new Set([
  'subscription.authenticated',
  'subscription.activated',
  'subscription.charged',
  'subscription.pending',
  'subscription.halted',
  'subscription.cancelled',
  'subscription.completed',
  'subscription.expired',
  'invoice.payment_failed'
]);

const EARLY_LIFECYCLE_RANK: Record<string, number> = {
  PENDING_INIT: 0,
  created: 1,
  authenticated: 2,
  active: 3
};

export interface WebhookBatchStats {
  claimedCount: number;
  processedCount: number;
  ignoredUnknownCount: number;
  retryingCount: number;
  terminalFailedCount: number;
}

export async function processRazorpayWebhookBatch(
  pool: StrictPgPool,
  options: {
    workerId?: string;
    batchSize?: number;
    leaseDurationMs?: number;
    razorpayClient?: RazorpayClient;
    injectFailureOnce?: (webhookRowId: string) => Promise<void>;
  } = {}
): Promise<WebhookBatchStats> {
  const workerId = options.workerId || `rzp-wh-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const batchSize = Math.max(1, Math.min(100, options.batchSize ?? 20));
  const leaseDurationMs = Math.max(1000, options.leaseDurationMs ?? 30000);

  const claimed = await withPgTransaction(pool, async (client) => {
    const sel = await client.query(
      `SELECT id FROM razorpay_webhook_events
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
      `UPDATE razorpay_webhook_events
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

  const stats: WebhookBatchStats = {
    claimedCount: claimed.length,
    processedCount: 0,
    ignoredUnknownCount: 0,
    retryingCount: 0,
    terminalFailedCount: 0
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

      if (!KNOWN_SUBSCRIPTION_EVENTS.has(eventName)) {
        await pool.query(
          `UPDATE razorpay_webhook_events
           SET processing_status = 'IGNORED_UNKNOWN',
               locked_by = NULL,
               lease_expires_at = NULL,
               processed_at = CURRENT_TIMESTAMP,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $1 AND locked_by = $2 AND processing_status = 'PROCESSING'`,
          [webhookId, workerId]
        );
        stats.ignoredUnknownCount++;
        continue;
      }

      const payload = row.verified_payload || {};
      const subEntity = payload?.payload?.subscription?.entity as RazorpaySubscriptionEntity | undefined;
      const paymentEntity = payload?.payload?.payment?.entity as Record<string, any> | undefined;
      const invoiceEntity = payload?.payload?.invoice?.entity as Record<string, any> | undefined;

      const rzpSubId =
        (typeof subEntity?.id === 'string' && subEntity.id.trim()) ||
        (typeof invoiceEntity?.subscription_id === 'string' && invoiceEntity.subscription_id.trim()) ||
        (typeof row.entity_subscription_id === 'string' && row.entity_subscription_id.trim()) ||
        null;

      // Optional provider reconciliation when subscription status is missing on payment/invoice-only events
      let authoritativeSub: RazorpaySubscriptionEntity | undefined = subEntity;
      if ((!authoritativeSub || !authoritativeSub.status) && rzpSubId && options.razorpayClient?.isConfigured()) {
        try {
          authoritativeSub = await options.razorpayClient.fetchSubscription(rzpSubId);
        } catch {
          // Proceed cleanly with webhook payload if optional provider sync fails temporarily
        }
      }

      await withPgTransaction(pool, async (client) => {
        // Re-verify worker lease ownership inside transaction
        const leaseCheck = await client.query(
          `SELECT id FROM razorpay_webhook_events
           WHERE id = $1 AND locked_by = $2 AND processing_status = 'PROCESSING'
           FOR UPDATE`,
          [webhookId, workerId]
        );
        if (leaseCheck.rows.length === 0) {
          throw new Error('WEBHOOK_LEASE_LOST');
        }

        if (!rzpSubId) {
          await client.query(
            `UPDATE razorpay_webhook_events
             SET processing_status = 'IGNORED_UNKNOWN',
                 last_error = 'No subscription ID present in event payload.',
                 locked_by = NULL,
                 lease_expires_at = NULL,
                 processed_at = CURRENT_TIMESTAMP,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1`,
            [webhookId]
          );
          return;
        }

        const subRes = await client.query(
          `SELECT ss.*, m.business_name AS store_name
           FROM store_subscriptions ss
           JOIN merchants m ON m.id = ss.merchant_id
           WHERE ss.provider_env = $1 AND ss.razorpay_subscription_id = $2
           FOR UPDATE OF ss`,
          [providerEnv, rzpSubId]
        );

        if (subRes.rows.length === 0) {
          // Orphaned/foreign Razorpay subscription ID not belonging to any StreetVerse store
          await client.query(
            `UPDATE razorpay_webhook_events
             SET processing_status = 'IGNORED_UNKNOWN',
                 last_error = 'No matching store_subscriptions row found for provider subscription ID.',
                 locked_by = NULL,
                 lease_expires_at = NULL,
                 processed_at = CURRENT_TIMESTAMP,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1`,
            [webhookId]
          );
          return;
        }

        const existing = subRes.rows[0];
        const existingLocal = existing.local_status as LocalSubscriptionStatus;
        const incomingCreatedAt =
          row.event_created_at !== null && row.event_created_at !== undefined
            ? Number(row.event_created_at)
            : null;
        const lastCreatedAt =
          existing.last_event_created_at !== null && existing.last_event_created_at !== undefined
            ? Number(existing.last_event_created_at)
            : null;

        // Idempotent Invoice Recording for payment events (`subscription.charged` / `invoice.payment_failed`)
        if (eventName === 'subscription.charged') {
          const paymentId = typeof paymentEntity?.id === 'string' ? paymentEntity.id.trim() : null;
          const invoiceId = typeof invoiceEntity?.id === 'string' ? invoiceEntity.id.trim() : null;
          const amountMinor = Number.isSafeInteger(paymentEntity?.amount)
            ? Number(paymentEntity!.amount)
            : Number.isSafeInteger(invoiceEntity?.amount)
              ? Number(invoiceEntity!.amount)
              : Number(existing.price_minor_snapshot);

          if (paymentId) {
            await client.query(
              `INSERT INTO subscription_invoices
                 (subscription_id, merchant_id, provider_env, razorpay_invoice_id, razorpay_payment_id,
                  amount_minor, currency, status, billing_start, billing_end, paid_at, provider_payload_summary)
               VALUES ($1, $2, $3, $4, $5, $6, 'INR', 'CHARGED', $7, $8, CURRENT_TIMESTAMP, $9::jsonb)
               ON CONFLICT (provider_env, razorpay_payment_id) WHERE razorpay_payment_id IS NOT NULL DO NOTHING`,
              [
                existing.id,
                existing.merchant_id,
                providerEnv,
                invoiceId,
                paymentId,
                Math.max(0, amountMinor),
                unixToDate(authoritativeSub?.current_start),
                unixToDate(authoritativeSub?.current_end),
                JSON.stringify({ eventId: row.razorpay_event_id, eventName })
              ]
            );
          } else if (invoiceId) {
            await client.query(
              `INSERT INTO subscription_invoices
                 (subscription_id, merchant_id, provider_env, razorpay_invoice_id, razorpay_payment_id,
                  amount_minor, currency, status, billing_start, billing_end, paid_at, provider_payload_summary)
               VALUES ($1, $2, $3, $4, NULL, $5, 'INR', 'CHARGED', $6, $7, CURRENT_TIMESTAMP, $8::jsonb)
               ON CONFLICT (provider_env, razorpay_invoice_id, status)
               WHERE razorpay_invoice_id IS NOT NULL AND razorpay_payment_id IS NULL DO NOTHING`,
              [
                existing.id,
                existing.merchant_id,
                providerEnv,
                invoiceId,
                Math.max(0, amountMinor),
                unixToDate(authoritativeSub?.current_start),
                unixToDate(authoritativeSub?.current_end),
                JSON.stringify({ eventId: row.razorpay_event_id, eventName })
              ]
            );
          }
        } else if (eventName === 'invoice.payment_failed' || eventName === 'subscription.pending') {
          const paymentId = typeof paymentEntity?.id === 'string' ? paymentEntity.id.trim() : null;
          const invoiceId = typeof invoiceEntity?.id === 'string' ? invoiceEntity.id.trim() : null;
          const amountMinor = Number.isSafeInteger(paymentEntity?.amount)
            ? Number(paymentEntity!.amount)
            : Number(existing.price_minor_snapshot);

          if (paymentId || invoiceId) {
            await client.query(
              `INSERT INTO subscription_invoices
                 (subscription_id, merchant_id, provider_env, razorpay_invoice_id, razorpay_payment_id,
                  amount_minor, currency, status, provider_payload_summary)
               VALUES ($1, $2, $3, $4, $5, $6, 'INR', 'FAILED', $7::jsonb)
               ON CONFLICT DO NOTHING`,
              [
                existing.id,
                existing.merchant_id,
                providerEnv,
                invoiceId,
                paymentId,
                Math.max(0, amountMinor),
                JSON.stringify({ eventId: row.razorpay_event_id, eventName })
              ]
            );
          }
        }

        // Determine candidate status transition
        let candidateProviderStatus = String(authoritativeSub?.status || '');
        if (!candidateProviderStatus) {
          if (eventName === 'subscription.authenticated') candidateProviderStatus = 'authenticated';
          else if (eventName === 'subscription.activated' || eventName === 'subscription.charged') candidateProviderStatus = 'active';
          else if (eventName === 'subscription.pending' || eventName === 'invoice.payment_failed') candidateProviderStatus = 'pending';
          else if (eventName === 'subscription.halted') candidateProviderStatus = 'halted';
          else if (eventName === 'subscription.cancelled') candidateProviderStatus = 'cancelled';
          else if (eventName === 'subscription.completed') candidateProviderStatus = 'completed';
          else if (eventName === 'subscription.expired') candidateProviderStatus = 'expired';
        }
        const candidateLocal = mapProviderToLocalSubscriptionStatus(candidateProviderStatus);

        // Guard 1: Terminal states cannot be reopened by older or non-terminal webhooks
        let shouldApplyStateTransition = true;
        if (TERMINAL_LOCAL_STATUSES.has(existingLocal) && !TERMINAL_LOCAL_STATUSES.has(candidateLocal)) {
          shouldApplyStateTransition = false;
        }
        // Guard 2: Stale event timestamp must never downgrade newer state
        if (incomingCreatedAt !== null && lastCreatedAt !== null && incomingCreatedAt < lastCreatedAt) {
          shouldApplyStateTransition = false;
        }
        // Guard 3: Never let delayed `subscription.authenticated` downgrade `ACTIVE` -> `AUTHORISED_PENDING_ACTIVATION`
        const curRank = EARLY_LIFECYCLE_RANK[String(existing.provider_status)] ?? -1;
        const newRank = EARLY_LIFECYCLE_RANK[candidateProviderStatus] ?? -1;
        if (curRank > 0 && newRank > 0 && newRank < curRank) {
          shouldApplyStateTransition = false;
        }

        if (shouldApplyStateTransition) {
          const nextLastCreated =
            incomingCreatedAt !== null
              ? lastCreatedAt !== null
                ? Math.max(incomingCreatedAt, lastCreatedAt)
                : incomingCreatedAt
              : lastCreatedAt;

          await client.query(
            `UPDATE store_subscriptions
             SET provider_status = $1,
                 local_status = $2::varchar,
                 paid_count = GREATEST(paid_count, COALESCE($3::int, paid_count)),
                 current_start = COALESCE($4::timestamptz, current_start),
                 current_end = COALESCE($5::timestamptz, current_end),
                 next_charge_at = COALESCE($6::timestamptz, next_charge_at),
                 activated_at = CASE WHEN $2::text = 'ACTIVE' THEN COALESCE(activated_at, CURRENT_TIMESTAMP) ELSE activated_at END,
                 halted_at = CASE WHEN $2::text = 'HALTED' THEN COALESCE(halted_at, CURRENT_TIMESTAMP) ELSE halted_at END,
                 cancelled_at = CASE WHEN $2::text = 'CANCELLED' THEN COALESCE(cancelled_at, CURRENT_TIMESTAMP) ELSE cancelled_at END,
                 ended_at = CASE WHEN $2::text IN ('CANCELLED','COMPLETED','EXPIRED') THEN COALESCE(ended_at, CURRENT_TIMESTAMP) ELSE ended_at END,
                 last_event_created_at = $7,
                 last_provider_synced_at = CURRENT_TIMESTAMP,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $8`,
            [
              candidateProviderStatus,
              candidateLocal,
              typeof authoritativeSub?.paid_count === 'number' && authoritativeSub.paid_count >= 0
                ? authoritativeSub.paid_count
                : null,
              unixToDate(authoritativeSub?.current_start),
              unixToDate(authoritativeSub?.current_end),
              unixToDate(authoritativeSub?.charge_at),
              nextLastCreated,
              existing.id
            ]
          );

          // Queue appropriate idempotent Owner notification (inside SAME transaction as webhook mark-PROCESSED!)
          let notifType:
            | 'SUBSCRIPTION_ACTIVATED'
            | 'SUBSCRIPTION_CHARGED'
            | 'SUBSCRIPTION_PAYMENT_FAILED'
            | 'SUBSCRIPTION_HALTED'
            | 'SUBSCRIPTION_CANCELLED'
            | 'SUBSCRIPTION_COMPLETED'
            | 'SUBSCRIPTION_EXPIRED'
            | null = null;

          if (eventName === 'subscription.activated' && candidateLocal === 'ACTIVE') {
            notifType = 'SUBSCRIPTION_ACTIVATED';
          } else if (eventName === 'subscription.charged') {
            notifType = 'SUBSCRIPTION_CHARGED';
          } else if (eventName === 'subscription.pending' || eventName === 'invoice.payment_failed') {
            notifType = 'SUBSCRIPTION_PAYMENT_FAILED';
          } else if (eventName === 'subscription.halted') {
            notifType = 'SUBSCRIPTION_HALTED';
          } else if (eventName === 'subscription.cancelled') {
            notifType = 'SUBSCRIPTION_CANCELLED';
          } else if (eventName === 'subscription.completed') {
            notifType = 'SUBSCRIPTION_COMPLETED';
          } else if (eventName === 'subscription.expired') {
            notifType = 'SUBSCRIPTION_EXPIRED';
          }

          if (notifType) {
            await queueSubscriptionOwnerNotification(client, {
              merchantId: String(existing.merchant_id),
              eventType: notifType,
              payload: {
                subscriptionId: String(existing.id),
                razorpaySubscriptionId: rzpSubId,
                razorpayEventId: String(row.razorpay_event_id),
                businessName: String(existing.store_name),
                planName: String(existing.plan_name_snapshot),
                priceMinor: Number(existing.price_minor_snapshot),
                localStatus: candidateLocal
              }
            });
          }
        }

        await client.query(
          `UPDATE razorpay_webhook_events
           SET processing_status = 'PROCESSED',
               locked_by = NULL,
               lease_expires_at = NULL,
               last_error = NULL,
               processed_at = CURRENT_TIMESTAMP,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $1`,
          [webhookId]
        );
      });

      stats.processedCount++;
    } catch (err: any) {
      const hitTerminal = attempts >= maxAttempts;
      const errMsg = sanitizeErrorForLog(err).slice(0, 400);
      await pool
        .query(
          `UPDATE razorpay_webhook_events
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

export interface SubscriptionWebhookWorker {
  start(): void;
  stop(timeoutMs?: number): Promise<{ timedOut: boolean }>;
  runOnce(): Promise<WebhookBatchStats>;
}

export function createSubscriptionWebhookWorker(
  pool: StrictPgPool,
  options: {
    enabled?: boolean;
    pollIntervalMs?: number;
    batchSize?: number;
    leaseDurationMs?: number;
    razorpayClient?: RazorpayClient;
  } = {}
): SubscriptionWebhookWorker {
  const enabled = Boolean(options.enabled);
  const pollIntervalMs = Math.max(100, options.pollIntervalMs ?? 5000);
  let timer: NodeJS.Timeout | null = null;
  let running = false;
  let activePromise: Promise<WebhookBatchStats> | null = null;

  const runOnce = async () => {
    if (activePromise) return activePromise;
    activePromise = processRazorpayWebhookBatch(pool, {
      batchSize: options.batchSize,
      leaseDurationMs: options.leaseDurationMs,
      razorpayClient: options.razorpayClient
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
          console.error(`[SubscriptionWebhookWorker] Poll error: ${sanitizeErrorForLog(e)}`);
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
