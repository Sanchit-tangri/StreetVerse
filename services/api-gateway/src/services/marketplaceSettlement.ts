import crypto from 'crypto';
import { GatewayConfig } from '../config/env';
import { StrictPgClient, StrictPgPool, withPgTransaction } from '../db/postgres';
import {
  RazorpayClient,
  RazorpayLinkedAccountEntity,
  RazorpayProviderError,
  RazorpayRefundEntity,
  RazorpayRouteProductEntity,
  RazorpayTransferEntity,
  RazorpayTransferReversalEntity,
  resolveRazorpayCredentials,
  scrubRazorpayPayload,
  verifyRazorpayWebhookSignature
} from './razorpayClient';
import { sanitizeErrorForLog } from '../utils/infraErrors';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_REGEX = /^[0-9+\-\s()]{8,20}$/;
const IFSC_REGEX = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const ACCOUNT_NUMBER_REGEX = /^[0-9]{6,22}$/;

export type ProviderEnv = 'test' | 'live';
export type CommissionStatus = 'UNCONFIGURED' | 'DISABLED' | 'APPLIED';
export type PayoutOnboardingMode = 'DASHBOARD_MANUAL' | 'ROUTE_V2_API';
export type PayoutVerificationSource =
  | 'NONE'
  | 'RAZORPAY_API'
  | 'RAZORPAY_WEBHOOK'
  | 'ADMIN_DASHBOARD_CONFIRMATION';
export type PayoutOnboardingStatus =
  | 'NOT_STARTED'
  | 'DRAFT'
  | 'PENDING_DASHBOARD_CREATION'
  | 'SUBMITTED'
  | 'UNDER_REVIEW'
  | 'NEEDS_CLARIFICATION'
  | 'ACTIVATED'
  | 'SUSPENDED'
  | 'FAILED';
export type PayoutActivationStatus = 'INACTIVE' | 'PENDING_KYC' | 'ACTIVATED' | 'SUSPENDED' | 'DISABLED';
export type RecipientSettlementStatus = 'NOT_STARTED' | 'PENDING' | 'ON_HOLD' | 'SETTLED';
export type SettlementStatus =
  | 'PENDING_ELIGIBILITY'
  | 'ELIGIBLE'
  | 'ON_HOLD'
  | 'TRANSFER_PENDING'
  | 'TRANSFERRED'
  | 'PARTIALLY_REFUNDED'
  | 'REFUNDED_BEFORE_TRANSFER'
  | 'REFUNDED_AND_REVERSED'
  | 'RECONCILIATION_REQUIRED'
  | 'CLAWBACK_REQUIRED'
  | 'CANCELLED';

export type TransferAttemptStatus =
  | 'CREATED'
  | 'PENDING'
  | 'PROCESSED'
  | 'FAILED'
  | 'REVERSED'
  | 'PARTIALLY_REVERSED'
  | 'RECONCILIATION_REQUIRED';

export type MarketplaceRefundStatus = 'PENDING' | 'PROCESSED' | 'FAILED' | 'RECONCILIATION_REQUIRED';
export type MarketplaceReversalStatus =
  | 'NOT_REQUIRED'
  | 'PENDING'
  | 'PROCESSED'
  | 'FAILED'
  | 'RECONCILIATION_REQUIRED'
  | 'CLAWBACK_REQUIRED';

export class SettlementDomainError extends Error {
  public readonly code: string;
  public readonly status: number;
  public readonly details?: Record<string, unknown>;

  constructor(code: string, status: number, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'SettlementDomainError';
    this.code = code;
    this.status = status;
    this.details = details;
    Object.setPrototypeOf(this, SettlementDomainError.prototype);
  }
}

export interface MarketplaceSplitResult {
  grossAmountMinor: number;
  commissionStatus: CommissionStatus;
  commissionBps: number;
  platformCommissionMinor: number;
  sellerPayableMinor: number;
}

export interface SellerPayoutAccountRecord {
  id: string;
  merchantId: string;
  provider: 'RAZORPAY';
  providerEnv: ProviderEnv;
  razorpayAccountId: string | null;
  razorpayStakeholderId: string | null;
  razorpayProductId: string | null;
  referenceId: string;
  legalBusinessName: string;
  businessType: string;
  contactName: string;
  contactEmail: string;
  contactPhone: string;
  beneficiaryName: string | null;
  bankIfscPrefix: string | null;
  bankAccountLast4: string | null;
  legalPanLast4: string | null;
  onboardingMode: PayoutOnboardingMode;
  verificationSource: PayoutVerificationSource;
  onboardingStatus: PayoutOnboardingStatus;
  activationStatus: PayoutActivationStatus;
  clarificationReason: string | null;
  lastSyncedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SettlementObligationRecord {
  id: string;
  orderId: string;
  merchantId: string;
  merchantName?: string;
  paymentAttemptId: string | null;
  provider: 'RAZORPAY';
  providerEnv: ProviderEnv;
  razorpayPaymentId: string;
  currency: 'INR';
  grossAmountMinor: number;
  commissionStatus: CommissionStatus;
  commissionBps: number;
  platformCommissionMinor: number;
  sellerPayableMinor: number;
  transferredAmountMinor: number;
  refundedAmountMinor: number;
  reversedAmountMinor: number;
  providerTransferFeesMinor: number;
  providerTransferTaxMinor: number;
  recipientSettlementStatus: RecipientSettlementStatus;
  recipientSettlementId: string | null;
  settlementStatus: SettlementStatus;
  holdReason: string | null;
  lastError: string | null;
  eligibleAt: string | null;
  settledAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MarketplaceRefundSummaryRecord {
  id: string;
  orderId: string;
  obligationId: string;
  merchantId: string;
  providerEnv: ProviderEnv;
  razorpayPaymentId: string;
  razorpayRefundId: string | null;
  amountMinor: number;
  currency: 'INR';
  reason: string;
  refundStatus: MarketplaceRefundStatus;
  reversalRequired: boolean;
  reversalStatus: MarketplaceReversalStatus;
  razorpayReversalId: string | null;
  reversalAmountMinor: number;
  failureCode: string | null;
  failureReason: string | null;
  initiatedByActorType: string;
  processedAt: string | null;
  createdAt: string;
}

export interface FinancialLedgerEntryRecord {
  id: string;
  providerEnv: ProviderEnv;
  merchantId: string;
  orderId: string | null;
  obligationId: string | null;
  transferAttemptId: string | null;
  refundId: string | null;
  entryType: string;
  direction: 'CREDIT' | 'DEBIT' | 'INFO';
  amountMinor: number;
  currency: 'INR';
  referenceCode: string | null;
  notes: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

// ===========================================================================
// Pure Domain Calculators & Validators
// ===========================================================================

/**
 * Computes deterministic integer-paise marketplace split.
 * Commission stays strictly 0 (`UNCONFIGURED` or `DISABLED`) unless explicitly enabled
 * and configured with a positive integer basis-point rate.
 */
export function computeMarketplaceSplitMinor(params: {
  grossAmountMinor: number;
  platformCommissionEnabled?: boolean;
  platformCommissionBps?: number;
}): MarketplaceSplitResult {
  const { grossAmountMinor } = params;
  if (!Number.isSafeInteger(grossAmountMinor) || grossAmountMinor <= 0) {
    throw new SettlementDomainError(
      'INVALID_GROSS_AMOUNT',
      400,
      'Gross captured amount must be a positive integer in INR paise.'
    );
  }

  const enabled = Boolean(params.platformCommissionEnabled);
  const rawBps = params.platformCommissionBps ?? 0;

  if (!Number.isInteger(rawBps) || rawBps < 0 || rawBps > 10000) {
    throw new SettlementDomainError(
      'INVALID_COMMISSION_CONFIG',
      500,
      'Configured platform commission basis points must be an integer between 0 and 10000.'
    );
  }

  if (!enabled || rawBps === 0) {
    return {
      grossAmountMinor,
      commissionStatus: enabled ? 'DISABLED' : 'UNCONFIGURED',
      commissionBps: 0,
      platformCommissionMinor: 0,
      sellerPayableMinor: grossAmountMinor
    };
  }

  const platformCommissionMinor = Math.floor((grossAmountMinor * rawBps) / 10000);
  const sellerPayableMinor = grossAmountMinor - platformCommissionMinor;
  return {
    grossAmountMinor,
    commissionStatus: 'APPLIED',
    commissionBps: rawBps,
    platformCommissionMinor,
    sellerPayableMinor
  };
}

/**
 * Maps Razorpay Route Linked Account + Product statuses into explicit decoupled StreetVerse states.
 * Never infers activation from StreetVerse internal store verification (`merchants.is_verified`).
 */
export function mapRazorpayRouteAccountStatus(params: {
  account?: Partial<RazorpayLinkedAccountEntity> | null;
  product?: Partial<RazorpayRouteProductEntity> | null;
}): {
  onboardingStatus: PayoutOnboardingStatus;
  activationStatus: PayoutActivationStatus;
  clarificationReason: string | null;
} {
  const prodStatus = String(params.product?.activation_status || '').trim().toLowerCase();
  const acctStatus = String(params.account?.status || '').trim().toLowerCase();

  let clarificationReason: string | null = null;
  if (Array.isArray(params.product?.requirements) && params.product!.requirements!.length > 0) {
    const reqTexts = params.product!.requirements!
      .map((r) => String(r?.field_reference || r?.reason_code || r?.description || '').trim())
      .filter(Boolean);
    if (reqTexts.length > 0) {
      clarificationReason = reqTexts.slice(0, 4).join('; ').slice(0, 400);
    }
  }

  if (acctStatus === 'suspended' || prodStatus === 'suspended') {
    return {
      onboardingStatus: 'SUSPENDED',
      activationStatus: 'SUSPENDED',
      clarificationReason
    };
  }

  switch (prodStatus) {
    case 'activated':
      return {
        onboardingStatus: 'ACTIVATED',
        activationStatus: 'ACTIVATED',
        clarificationReason: null
      };
    case 'under_review':
      return {
        onboardingStatus: 'UNDER_REVIEW',
        activationStatus: 'PENDING_KYC',
        clarificationReason
      };
    case 'needs_clarification':
      return {
        onboardingStatus: 'NEEDS_CLARIFICATION',
        activationStatus: 'INACTIVE',
        clarificationReason: clarificationReason || 'Razorpay Route requires additional KYC clarification.'
      };
    case 'rejected':
    case 'disabled':
      return {
        onboardingStatus: 'FAILED',
        activationStatus: 'DISABLED',
        clarificationReason
      };
    case 'requested':
      return {
        onboardingStatus: 'SUBMITTED',
        activationStatus: 'PENDING_KYC',
        clarificationReason
      };
    default:
      break;
  }

  if (acctStatus === 'activated') {
    return {
      onboardingStatus: 'SUBMITTED',
      activationStatus: 'PENDING_KYC',
      clarificationReason: 'Linked account active; Route settlement product awaiting activation.'
    };
  }
  if (acctStatus === 'created') {
    return {
      onboardingStatus: 'SUBMITTED',
      activationStatus: 'PENDING_KYC',
      clarificationReason
    };
  }
  return {
    onboardingStatus: 'DRAFT',
    activationStatus: 'INACTIVE',
    clarificationReason
  };
}

export interface TransferEligibilityInput {
  routeEnabled: boolean;
  orderStatus: string;
  paymentStatus: string;
  deliverySimulationStatus?: string | null;
  settlementStatus: SettlementStatus;
  sellerPayableMinor: number;
  transferredAmountMinor: number;
  refundedAmountMinor: number;
  commissionStatus: CommissionStatus;
  payoutAccount: {
    onboardingStatus: PayoutOnboardingStatus;
    activationStatus: PayoutActivationStatus;
    razorpayAccountId: string | null;
  } | null;
}

export type TransferEligibilityResult =
  | { eligible: true; transferAmountMinor: number }
  | { eligible: false; code: string; message: string; status: number };

/**
 * Pure settlement transfer eligibility validator.
 * Rejects transfers when Route flag is off, linked account is unactivated, order is not ACCEPTED+CAPTURED,
 * delivery has an active exception/cancellation, or balance has already been refunded/transferred.
 */
export function evaluateTransferEligibility(input: TransferEligibilityInput): TransferEligibilityResult {
  if (!input.routeEnabled) {
    return {
      eligible: false,
      code: 'ROUTE_NOT_ENABLED',
      message: 'Razorpay Route settlement transfers are disabled pending platform activation.',
      status: 503
    };
  }

  if (input.orderStatus !== 'ACCEPTED') {
    return {
      eligible: false,
      code: 'ORDER_NOT_SETTLEABLE',
      message: `Settlement is blocked while order status is ${input.orderStatus}.`,
      status: 409
    };
  }

  if (input.paymentStatus !== 'COMPLETED') {
    return {
      eligible: false,
      code: 'PAYMENT_NOT_CAPTURED',
      message: 'Only orders with verified captured payment can be settled.',
      status: 409
    };
  }

  if (
    input.deliverySimulationStatus === 'DELIVERY_EXCEPTION' ||
    input.deliverySimulationStatus === 'CANCELLED'
  ) {
    return {
      eligible: false,
      code: 'DELIVERY_HOLD_ACTIVE',
      message: `Settlement held because delivery status is ${input.deliverySimulationStatus}.`,
      status: 409
    };
  }

  if (!input.payoutAccount || !input.payoutAccount.razorpayAccountId) {
    return {
      eligible: false,
      code: 'LINKED_ACCOUNT_NOT_CONFIGURED',
      message: 'Seller does not have a Razorpay Route linked account onboarded.',
      status: 409
    };
  }

  if (
    input.payoutAccount.onboardingStatus !== 'ACTIVATED' ||
    input.payoutAccount.activationStatus !== 'ACTIVATED'
  ) {
    return {
      eligible: false,
      code: 'LINKED_ACCOUNT_NOT_ACTIVATED',
      message: `Seller linked account is not activated by Razorpay Route (onboarding=${input.payoutAccount.onboardingStatus}, activation=${input.payoutAccount.activationStatus}).`,
      status: 409
    };
  }

  if (
    input.settlementStatus === 'TRANSFERRED' ||
    input.settlementStatus === 'REFUNDED_BEFORE_TRANSFER' ||
    input.settlementStatus === 'REFUNDED_AND_REVERSED' ||
    input.settlementStatus === 'CANCELLED'
  ) {
    return {
      eligible: false,
      code: 'OBLIGATION_ALREADY_SETTLED_OR_CLOSED',
      message: `Settlement obligation is closed in status ${input.settlementStatus}.`,
      status: 409
    };
  }

  if (
    input.settlementStatus === 'TRANSFER_PENDING' ||
    input.settlementStatus === 'RECONCILIATION_REQUIRED' ||
    input.settlementStatus === 'CLAWBACK_REQUIRED'
  ) {
    return {
      eligible: false,
      code: 'SETTLEMENT_IN_PROGRESS_OR_RECONCILIATION',
      message: `Settlement cannot be retried directly while status is ${input.settlementStatus}. Reconcile first.`,
      status: 409
    };
  }

  const remainingPayable = Math.max(
    0,
    input.sellerPayableMinor - input.refundedAmountMinor - input.transferredAmountMinor
  );
  if (remainingPayable <= 0) {
    return {
      eligible: false,
      code: 'ZERO_TRANSFERABLE_BALANCE',
      message: 'No net seller payable balance remains for transfer.',
      status: 409
    };
  }

  return { eligible: true, transferAmountMinor: remainingPayable };
}

function toIsoNullable(val: unknown): string | null {
  if (!val) return null;
  const d = val instanceof Date ? val : new Date(String(val));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function toIsoRequired(val: unknown): string {
  return toIsoNullable(val) ?? new Date(0).toISOString();
}

function mapPayoutAccountRow(r: any): SellerPayoutAccountRecord {
  return {
    id: String(r.id),
    merchantId: String(r.merchant_id),
    provider: 'RAZORPAY',
    providerEnv: r.provider_env as ProviderEnv,
    razorpayAccountId: r.razorpay_account_id ? String(r.razorpay_account_id) : null,
    razorpayStakeholderId: r.razorpay_stakeholder_id ? String(r.razorpay_stakeholder_id) : null,
    razorpayProductId: r.razorpay_product_id ? String(r.razorpay_product_id) : null,
    referenceId: String(r.reference_id),
    legalBusinessName: String(r.legal_business_name),
    businessType: String(r.business_type),
    contactName: String(r.contact_name),
    contactEmail: String(r.contact_email),
    contactPhone: String(r.contact_phone),
    beneficiaryName: r.beneficiary_name ? String(r.beneficiary_name) : null,
    bankIfscPrefix: r.bank_ifsc_prefix ? String(r.bank_ifsc_prefix) : null,
    bankAccountLast4: r.bank_account_last4 ? String(r.bank_account_last4) : null,
    legalPanLast4: r.legal_pan_last4 ? String(r.legal_pan_last4) : null,
    onboardingMode: (r.onboarding_mode || 'DASHBOARD_MANUAL') as PayoutOnboardingMode,
    verificationSource: (r.verification_source || 'NONE') as PayoutVerificationSource,
    onboardingStatus: r.onboarding_status as PayoutOnboardingStatus,
    activationStatus: r.activation_status as PayoutActivationStatus,
    clarificationReason: r.clarification_reason ? String(r.clarification_reason) : null,
    lastSyncedAt: toIsoNullable(r.last_synced_at),
    createdAt: toIsoRequired(r.created_at),
    updatedAt: toIsoRequired(r.updated_at)
  };
}

function mapObligationRow(r: any): SettlementObligationRecord {
  return {
    id: String(r.id),
    orderId: String(r.order_id),
    merchantId: String(r.merchant_id),
    ...(r.merchant_name !== undefined ? { merchantName: String(r.merchant_name) } : {}),
    paymentAttemptId: r.payment_attempt_id ? String(r.payment_attempt_id) : null,
    provider: 'RAZORPAY',
    providerEnv: r.provider_env as ProviderEnv,
    razorpayPaymentId: String(r.razorpay_payment_id),
    currency: 'INR',
    grossAmountMinor: Number(r.gross_amount_minor),
    commissionStatus: r.commission_status as CommissionStatus,
    commissionBps: Number(r.commission_bps),
    platformCommissionMinor: Number(r.platform_commission_minor),
    sellerPayableMinor: Number(r.seller_payable_minor),
    transferredAmountMinor: Number(r.transferred_amount_minor),
    refundedAmountMinor: Number(r.refunded_amount_minor),
    reversedAmountMinor: Number(r.reversed_amount_minor),
    providerTransferFeesMinor: Number(r.provider_transfer_fees_minor ?? 0),
    providerTransferTaxMinor: Number(r.provider_transfer_tax_minor ?? 0),
    recipientSettlementStatus: (r.recipient_settlement_status || 'NOT_STARTED') as RecipientSettlementStatus,
    recipientSettlementId: r.recipient_settlement_id ? String(r.recipient_settlement_id) : null,
    settlementStatus: r.settlement_status as SettlementStatus,
    holdReason: r.hold_reason ? String(r.hold_reason) : null,
    lastError: r.last_error ? String(r.last_error) : null,
    eligibleAt: toIsoNullable(r.eligible_at),
    settledAt: toIsoNullable(r.settled_at),
    createdAt: toIsoRequired(r.created_at),
    updatedAt: toIsoRequired(r.updated_at)
  };
}

function mapRefundRow(r: any): MarketplaceRefundSummaryRecord {
  return {
    id: String(r.id),
    orderId: String(r.order_id),
    obligationId: String(r.obligation_id),
    merchantId: String(r.merchant_id),
    providerEnv: r.provider_env as ProviderEnv,
    razorpayPaymentId: String(r.razorpay_payment_id),
    razorpayRefundId: r.razorpay_refund_id ? String(r.razorpay_refund_id) : null,
    amountMinor: Number(r.amount_minor),
    currency: 'INR',
    reason: String(r.reason),
    refundStatus: r.refund_status as MarketplaceRefundStatus,
    reversalRequired: Boolean(r.reversal_required),
    reversalStatus: r.reversal_status as MarketplaceReversalStatus,
    razorpayReversalId: r.razorpay_reversal_id ? String(r.razorpay_reversal_id) : null,
    reversalAmountMinor: Number(r.reversal_amount_minor),
    failureCode: r.failure_code ? String(r.failure_code) : null,
    failureReason: r.failure_reason ? String(r.failure_reason) : null,
    initiatedByActorType: String(r.initiated_by_actor_type),
    processedAt: toIsoNullable(r.processed_at),
    createdAt: toIsoRequired(r.created_at)
  };
}

function mapLedgerRow(r: any): FinancialLedgerEntryRecord {
  return {
    id: String(r.id),
    providerEnv: r.provider_env as ProviderEnv,
    merchantId: String(r.merchant_id),
    orderId: r.order_id ? String(r.order_id) : null,
    obligationId: r.obligation_id ? String(r.obligation_id) : null,
    transferAttemptId: r.transfer_attempt_id ? String(r.transfer_attempt_id) : null,
    refundId: r.refund_id ? String(r.refund_id) : null,
    entryType: String(r.entry_type),
    direction: r.direction as 'CREDIT' | 'DEBIT' | 'INFO',
    amountMinor: Number(r.amount_minor),
    currency: 'INR',
    referenceCode: r.reference_code ? String(r.reference_code) : null,
    notes: r.notes ? String(r.notes) : null,
    metadata:
      r.metadata && typeof r.metadata === 'object' ? (r.metadata as Record<string, unknown>) : {},
    createdAt: toIsoRequired(r.created_at)
  };
}

function isProviderRouteSupported(client: RazorpayClient): boolean {
  return Boolean(
    typeof client.createLinkedAccount === 'function' &&
      typeof client.createPaymentTransfer === 'function' &&
      typeof client.createPaymentRefund === 'function'
  );
}

function mapProviderErrorToSettlement(err: unknown): SettlementDomainError {
  if (err instanceof SettlementDomainError) return err;
  if (err instanceof RazorpayProviderError) {
    return new SettlementDomainError(err.code, err.status, err.message);
  }
  return new SettlementDomainError('PROVIDER_UNAVAILABLE', 502, 'Razorpay Route request failed.');
}

async function appendLedgerEntry(
  client: StrictPgClient,
  params: {
    providerEnv: ProviderEnv;
    merchantId: string;
    orderId?: string | null;
    obligationId?: string | null;
    transferAttemptId?: string | null;
    refundId?: string | null;
    entryType: string;
    direction: 'CREDIT' | 'DEBIT' | 'INFO';
    amountMinor: number;
    referenceCode?: string | null;
    notes?: string | null;
    metadata?: Record<string, unknown>;
  }
): Promise<void> {
  await client.query(
    `INSERT INTO financial_ledger_entries
       (provider_env, merchant_id, order_id, obligation_id, transfer_attempt_id, refund_id,
        entry_type, direction, amount_minor, currency, reference_code, notes, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'INR', $10, $11, $12::jsonb)`,
    [
      params.providerEnv,
      params.merchantId,
      params.orderId ?? null,
      params.obligationId ?? null,
      params.transferAttemptId ?? null,
      params.refundId ?? null,
      params.entryType,
      params.direction,
      params.amountMinor,
      params.referenceCode ?? null,
      params.notes ?? null,
      JSON.stringify(scrubRazorpayPayload(params.metadata ?? {}))
    ]
  );
}

// ===========================================================================
// Transactional Capture Integration Hook (called by orderPayments.ts)
// ===========================================================================

export async function recordOrderCapturedSettlementObligation(
  client: StrictPgClient,
  config: Pick<GatewayConfig, 'platformCommissionEnabled' | 'platformCommissionBps'>,
  params: {
    orderId: string;
    merchantId: string;
    paymentAttemptId: string;
    razorpayPaymentId: string;
    providerEnv: ProviderEnv;
    grossAmountMinor: number;
  }
): Promise<{ recorded: boolean; obligationId?: string }> {
  const tblCheck = await client.query(
    `SELECT to_regclass('public.marketplace_settlement_obligations') AS tbl`
  );
  if (!tblCheck.rows[0]?.tbl) {
    return { recorded: false };
  }

  const split = computeMarketplaceSplitMinor({
    grossAmountMinor: params.grossAmountMinor,
    platformCommissionEnabled: config.platformCommissionEnabled,
    platformCommissionBps: config.platformCommissionBps
  });

  const payoutRes = await client.query(
    `SELECT onboarding_status, activation_status, razorpay_account_id
     FROM seller_payout_accounts
     WHERE merchant_id = $1 AND provider = 'RAZORPAY' AND provider_env = $2
     LIMIT 1`,
    [params.merchantId, params.providerEnv]
  );
  const payout = payoutRes.rows[0];
  const accountActivated = Boolean(
    payout &&
      payout.onboarding_status === 'ACTIVATED' &&
      payout.activation_status === 'ACTIVATED' &&
      payout.razorpay_account_id
  );
  const initialStatus: SettlementStatus = accountActivated ? 'ELIGIBLE' : 'PENDING_ELIGIBILITY';

  const insertRes = await client.query(
    `INSERT INTO marketplace_settlement_obligations
       (order_id, merchant_id, payment_attempt_id, provider, provider_env, razorpay_payment_id,
        currency, gross_amount_minor, commission_status, commission_bps,
        platform_commission_minor, seller_payable_minor, settlement_status,
        eligible_at)
     VALUES ($1, $2, $3, 'RAZORPAY', $4, $5, 'INR', $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (order_id) DO NOTHING
     RETURNING id`,
    [
      params.orderId,
      params.merchantId,
      params.paymentAttemptId,
      params.providerEnv,
      params.razorpayPaymentId,
      split.grossAmountMinor,
      split.commissionStatus,
      split.commissionBps,
      split.platformCommissionMinor,
      split.sellerPayableMinor,
      initialStatus,
      accountActivated ? new Date() : null
    ]
  );

  if (insertRes.rows.length === 0) {
    return { recorded: false };
  }

  const obligationId = String(insertRes.rows[0].id);

  await appendLedgerEntry(client, {
    providerEnv: params.providerEnv,
    merchantId: params.merchantId,
    orderId: params.orderId,
    obligationId,
    entryType: 'PAYMENT_CAPTURED',
    direction: 'CREDIT',
    amountMinor: split.grossAmountMinor,
    referenceCode: params.razorpayPaymentId,
    notes: 'Verified buyer UPI payment captured into platform custody.',
    metadata: {
      paymentAttemptId: params.paymentAttemptId
    }
  });

  await appendLedgerEntry(client, {
    providerEnv: params.providerEnv,
    merchantId: params.merchantId,
    orderId: params.orderId,
    obligationId,
    entryType: 'SELLER_PAYABLE_RECORDED',
    direction: 'INFO',
    amountMinor: split.sellerPayableMinor,
    referenceCode: params.razorpayPaymentId,
    notes:
      split.commissionStatus === 'APPLIED'
        ? `Seller payable obligation recorded (${split.commissionBps} bps commission).`
        : 'Seller payable obligation recorded (platform commission unconfigured/disabled = 0).',
    metadata: {
      grossAmountMinor: split.grossAmountMinor,
      platformCommissionMinor: split.platformCommissionMinor,
      commissionStatus: split.commissionStatus
    }
  });

  return { recorded: true, obligationId };
}

// ===========================================================================
// Seller Payout Account Onboarding, Status Sync & Overview
// ===========================================================================

export interface SellerPayoutOverview {
  storeId: string;
  providerEnv: ProviderEnv;
  routeEnabled: boolean;
  linkedAccountApiEnabled: boolean;
  providerConfigured: boolean;
  commissionPolicy: {
    enabled: boolean;
    bps: number;
    status: CommissionStatus;
  };
  streetverseKyc: {
    isVerified: boolean;
    businessName: string;
  };
  payoutAccount: SellerPayoutAccountRecord | null;
  summary: {
    capturedOrdersCount: number;
    grossCapturedMinor: number;
    commissionMinor: number;
    sellerPayableMinor: number;
    pendingSettlementMinor: number;
    transferredMinor: number;
    refundedMinor: number;
    reversedMinor: number;
    reconciliationCount: number;
    clawbackCount: number;
  };
  obligations: SettlementObligationRecord[];
  refunds: MarketplaceRefundSummaryRecord[];
  ledgerEntries: FinancialLedgerEntryRecord[];
}

export async function getSellerPayoutOverview(
  pool: StrictPgPool,
  config: Pick<
    GatewayConfig,
    'razorpayMode' | 'razorpayKeyId' | 'razorpayKeySecret' | 'razorpayRouteEnabled' | 'razorpayRouteLinkedAccountApiEnabled' | 'platformCommissionEnabled' | 'platformCommissionBps'
  >,
  storeId: string
): Promise<SellerPayoutOverview> {
  if (!UUID_REGEX.test(storeId)) {
    throw new SettlementDomainError('INVALID_STORE_ID', 400, 'Valid store UUID is required.');
  }

  const providerEnv: ProviderEnv = config.razorpayMode === 'live' ? 'live' : 'test';
  let providerConfigured = false;
  try {
    resolveRazorpayCredentials(config);
    providerConfigured = true;
  } catch {
    providerConfigured = false;
  }

  const storeRes = await pool.query(
    `SELECT id, business_name, COALESCE(is_verified, false) AS is_verified
     FROM merchants
     WHERE id = $1
     LIMIT 1`,
    [storeId]
  );
  if (storeRes.rows.length === 0) {
    throw new SettlementDomainError('STORE_NOT_FOUND', 404, 'Store not found.');
  }
  const storeRow = storeRes.rows[0];

  const [acctRes, oblRes, refundsRes, ledgerRes] = await Promise.all([
    pool.query(
      `SELECT * FROM seller_payout_accounts
       WHERE merchant_id = $1 AND provider = 'RAZORPAY' AND provider_env = $2
       LIMIT 1`,
      [storeId, providerEnv]
    ),
    pool.query(
      `SELECT * FROM marketplace_settlement_obligations
       WHERE merchant_id = $1 AND provider_env = $2
       ORDER BY created_at DESC, id DESC
       LIMIT 40`,
      [storeId, providerEnv]
    ),
    pool.query(
      `SELECT * FROM marketplace_refunds
       WHERE merchant_id = $1 AND provider_env = $2
       ORDER BY created_at DESC, id DESC
       LIMIT 40`,
      [storeId, providerEnv]
    ),
    pool.query(
      `SELECT * FROM financial_ledger_entries
       WHERE merchant_id = $1 AND provider_env = $2
       ORDER BY created_at DESC, id DESC
       LIMIT 50`,
      [storeId, providerEnv]
    )
  ]);

  const aggRes = await pool.query(
    `SELECT
       COUNT(*)::int AS captured_orders_count,
       COALESCE(SUM(gross_amount_minor), 0)::bigint AS gross_captured_minor,
       COALESCE(SUM(platform_commission_minor), 0)::bigint AS commission_minor,
       COALESCE(SUM(seller_payable_minor), 0)::bigint AS seller_payable_minor,
       COALESCE(SUM(transferred_amount_minor), 0)::bigint AS transferred_minor,
       COALESCE(SUM(refunded_amount_minor), 0)::bigint AS refunded_minor,
       COALESCE(SUM(reversed_amount_minor), 0)::bigint AS reversed_minor,
       COALESCE(SUM(GREATEST(0, seller_payable_minor - refunded_amount_minor - transferred_amount_minor)), 0)::bigint AS pending_settlement_minor,
       COUNT(*) FILTER (WHERE settlement_status = 'RECONCILIATION_REQUIRED')::int AS reconciliation_count,
       COUNT(*) FILTER (WHERE settlement_status = 'CLAWBACK_REQUIRED')::int AS clawback_count
     FROM marketplace_settlement_obligations
     WHERE merchant_id = $1 AND provider_env = $2`,
    [storeId, providerEnv]
  );

  const agg = aggRes.rows[0] || {};
  const commissionEnabled = Boolean(config.platformCommissionEnabled);
  const bps = commissionEnabled ? Number(config.platformCommissionBps ?? 0) : 0;

  return {
    storeId,
    providerEnv,
    routeEnabled: Boolean(config.razorpayRouteEnabled),
    linkedAccountApiEnabled: Boolean(config.razorpayRouteLinkedAccountApiEnabled),
    providerConfigured,
    commissionPolicy: {
      enabled: commissionEnabled,
      bps,
      status: !commissionEnabled ? 'UNCONFIGURED' : bps > 0 ? 'APPLIED' : 'DISABLED'
    },
    streetverseKyc: {
      isVerified: Boolean(storeRow.is_verified),
      businessName: String(storeRow.business_name)
    },
    payoutAccount: acctRes.rows[0] ? mapPayoutAccountRow(acctRes.rows[0]) : null,
    summary: {
      capturedOrdersCount: Number(agg.captured_orders_count || 0),
      grossCapturedMinor: Number(agg.gross_captured_minor || 0),
      commissionMinor: Number(agg.commission_minor || 0),
      sellerPayableMinor: Number(agg.seller_payable_minor || 0),
      pendingSettlementMinor: Number(agg.pending_settlement_minor || 0),
      transferredMinor: Number(agg.transferred_minor || 0),
      refundedMinor: Number(agg.refunded_minor || 0),
      reversedMinor: Number(agg.reversed_amount_minor ?? agg.reversed_minor ?? 0),
      reconciliationCount: Number(agg.reconciliation_count || 0),
      clawbackCount: Number(agg.clawback_count || 0)
    },
    obligations: oblRes.rows.map(mapObligationRow),
    refunds: refundsRes.rows.map(mapRefundRow),
    ledgerEntries: ledgerRes.rows.map(mapLedgerRow)
  };
}

export interface SubmitRouteOnboardingInput {
  legalBusinessName: string;
  businessType: string;
  contactName: string;
  contactEmail: string;
  contactPhone: string;
  beneficiaryName?: string;
  accountNumber?: string;
  ifscCode?: string;
  bankAccountLast4Hint?: string;
  bankIfscPrefixHint?: string;
  pan?: string;
  profileCategory?: string;
  profileSubcategory?: string;
  registeredAddress?: {
    street1: string;
    street2?: string;
    city: string;
    state: string;
    postalCode: string;
  };
}

export function parseRouteOnboardingInput(
  body: Record<string, unknown>,
  options: { requireFullBankForApi?: boolean } = {}
): SubmitRouteOnboardingInput {
  const requireFull = options.requireFullBankForApi !== false;
  const legalBusinessName =
    typeof body.legalBusinessName === 'string' ? body.legalBusinessName.trim() : '';
  const businessType =
    typeof body.businessType === 'string' && body.businessType.trim()
      ? body.businessType.trim().toLowerCase()
      : 'proprietorship';
  const contactName = typeof body.contactName === 'string' ? body.contactName.trim() : '';
  const contactEmail = typeof body.contactEmail === 'string' ? body.contactEmail.trim() : '';
  const contactPhone = typeof body.contactPhone === 'string' ? body.contactPhone.trim() : '';
  const beneficiaryName =
    typeof body.beneficiaryName === 'string' && body.beneficiaryName.trim()
      ? body.beneficiaryName.trim()
      : undefined;
  const accountNumber =
    typeof body.accountNumber === 'string' && body.accountNumber.trim()
      ? body.accountNumber.replace(/\s+/g, '')
      : undefined;
  const ifscCode =
    typeof body.ifscCode === 'string' && body.ifscCode.trim()
      ? body.ifscCode.trim().toUpperCase()
      : undefined;
  const bankAccountLast4Hint =
    typeof body.bankAccountLast4Hint === 'string' && /^[0-9]{4}$/.test(body.bankAccountLast4Hint.trim())
      ? body.bankAccountLast4Hint.trim()
      : undefined;
  const bankIfscPrefixHint =
    typeof body.bankIfscPrefixHint === 'string' && /^[A-Z]{4}$/i.test(body.bankIfscPrefixHint.trim())
      ? `${body.bankIfscPrefixHint.trim().toUpperCase()}••••`
      : undefined;
  const pan = typeof body.pan === 'string' && body.pan.trim() ? body.pan.trim().toUpperCase() : undefined;
  const profileCategory =
    typeof body.profileCategory === 'string' && body.profileCategory.trim()
      ? body.profileCategory.trim().slice(0, 64)
      : undefined;
  const profileSubcategory =
    typeof body.profileSubcategory === 'string' && body.profileSubcategory.trim()
      ? body.profileSubcategory.trim().slice(0, 64)
      : undefined;

  let registeredAddress: SubmitRouteOnboardingInput['registeredAddress'];
  if (body.registeredAddress && typeof body.registeredAddress === 'object') {
    const rawAddr = body.registeredAddress as Record<string, unknown>;
    const street1 = typeof rawAddr.street1 === 'string' ? rawAddr.street1.trim() : '';
    const city = typeof rawAddr.city === 'string' ? rawAddr.city.trim() : '';
    const state = typeof rawAddr.state === 'string' ? rawAddr.state.trim() : '';
    const postalCode = typeof rawAddr.postalCode === 'string' ? rawAddr.postalCode.trim() : '';
    if (street1 && city && state && postalCode) {
      registeredAddress = {
        street1,
        street2: typeof rawAddr.street2 === 'string' && rawAddr.street2.trim() ? rawAddr.street2.trim() : undefined,
        city,
        state,
        postalCode
      };
    }
  }

  if (legalBusinessName.length < 2 || legalBusinessName.length > 200) {
    throw new SettlementDomainError('INVALID_INPUT', 400, 'legalBusinessName must be 2-200 characters.');
  }
  if (contactName.length < 2 || contactName.length > 150) {
    throw new SettlementDomainError('INVALID_INPUT', 400, 'contactName must be 2-150 characters.');
  }
  if (!EMAIL_REGEX.test(contactEmail)) {
    throw new SettlementDomainError('INVALID_INPUT', 400, 'A valid contactEmail is required.');
  }
  if (!PHONE_REGEX.test(contactPhone)) {
    throw new SettlementDomainError('INVALID_INPUT', 400, 'A valid contactPhone is required.');
  }

  if (requireFull) {
    if (!beneficiaryName || beneficiaryName.length < 2 || beneficiaryName.length > 150) {
      throw new SettlementDomainError('INVALID_INPUT', 400, 'beneficiaryName must be 2-150 characters.');
    }
    if (!accountNumber || !ACCOUNT_NUMBER_REGEX.test(accountNumber)) {
      throw new SettlementDomainError('INVALID_INPUT', 400, 'Bank accountNumber must be 6-22 digits.');
    }
    if (!ifscCode || !IFSC_REGEX.test(ifscCode)) {
      throw new SettlementDomainError('INVALID_INPUT', 400, 'Valid 11-character IFSC code is required.');
    }
  } else {
    if (accountNumber && !ACCOUNT_NUMBER_REGEX.test(accountNumber)) {
      throw new SettlementDomainError('INVALID_INPUT', 400, 'Bank accountNumber must be 6-22 digits.');
    }
    if (ifscCode && !IFSC_REGEX.test(ifscCode)) {
      throw new SettlementDomainError('INVALID_INPUT', 400, 'Valid 11-character IFSC code is required.');
    }
  }

  if (pan && !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) {
    throw new SettlementDomainError('INVALID_INPUT', 400, 'PAN format is invalid.');
  }

  return {
    legalBusinessName,
    businessType,
    contactName,
    contactEmail,
    contactPhone,
    beneficiaryName,
    accountNumber,
    ifscCode,
    bankAccountLast4Hint,
    bankIfscPrefixHint,
    pan,
    profileCategory,
    profileSubcategory,
    registeredAddress
  };
}

export async function submitSellerRouteOnboarding(
  pool: StrictPgPool,
  config: Pick<GatewayConfig, 'razorpayMode' | 'razorpayRouteEnabled' | 'razorpayRouteLinkedAccountApiEnabled'>,
  razorpayClient: RazorpayClient,
  params: {
    storeId: string;
    sellerAccountId: string;
    body: Record<string, unknown>;
  }
): Promise<SellerPayoutAccountRecord> {
  if (!UUID_REGEX.test(params.storeId) || !UUID_REGEX.test(params.sellerAccountId)) {
    throw new SettlementDomainError('INVALID_INPUT', 400, 'Valid storeId and sellerAccountId UUIDs are required.');
  }
  if (!config.razorpayRouteEnabled) {
    throw new SettlementDomainError(
      'ROUTE_NOT_ENABLED',
      503,
      'Razorpay Route linked-account onboarding is currently disabled pending platform activation.'
    );
  }
  const providerEnv: ProviderEnv = config.razorpayMode === 'live' ? 'live' : 'test';
  const useV2OnboardingApi = Boolean(config.razorpayRouteLinkedAccountApiEnabled);

  if (useV2OnboardingApi) {
    if (!razorpayClient.isConfigured()) {
      throw new SettlementDomainError(
        'PROVIDER_NOT_CONFIGURED',
        503,
        `Razorpay Route is not configured for ${providerEnv} mode.`
      );
    }
    if (razorpayClient.mode !== providerEnv) {
      throw new SettlementDomainError(
        'PROVIDER_ENVIRONMENT_MISMATCH',
        503,
        'Razorpay client environment does not match active gateway mode.'
      );
    }
    if (!isProviderRouteSupported(razorpayClient)) {
      throw new SettlementDomainError(
        'PROVIDER_ROUTE_UNSUPPORTED',
        503,
        'Razorpay Route adapter methods are unavailable on this client.'
      );
    }
  }

  const input = parseRouteOnboardingInput(params.body, {
    requireFullBankForApi: useV2OnboardingApi
  });
  const maskedIfscPrefix = input.ifscCode
    ? `${input.ifscCode.slice(0, 4)}••••`
    : input.bankIfscPrefixHint ?? null;
  const last4 = input.accountNumber
    ? input.accountNumber.slice(-4)
    : input.bankAccountLast4Hint ?? null;
  const legalPanLast4 = input.pan ? input.pan.slice(-4) : null;
  const referenceId = `sv_merch_${params.storeId.replace(/-/g, '').slice(0, 20)}`;

  // Persist local metadata cleanly before external calls (or final record for Dashboard-assisted mode)
  const draftRow = await withPgTransaction(pool, async (client) => {
    const mRes = await client.query(`SELECT id FROM merchants WHERE id = $1 FOR UPDATE`, [params.storeId]);
    if (mRes.rows.length === 0) {
      throw new SettlementDomainError('STORE_NOT_FOUND', 404, 'Store not found.');
    }

    const existingRes = await client.query(
      `SELECT * FROM seller_payout_accounts
       WHERE merchant_id = $1 AND provider = 'RAZORPAY' AND provider_env = $2
       FOR UPDATE`,
      [params.storeId, providerEnv]
    );

    const initialMode: PayoutOnboardingMode = useV2OnboardingApi ? 'ROUTE_V2_API' : 'DASHBOARD_MANUAL';
    const initialOnboardingStatus: PayoutOnboardingStatus = useV2OnboardingApi
      ? 'DRAFT'
      : 'PENDING_DASHBOARD_CREATION';

    if (existingRes.rows[0]) {
      const existing = existingRes.rows[0];
      const keepStatus = existing.razorpay_account_id
        ? String(existing.onboarding_status)
        : initialOnboardingStatus;
      const upd = await client.query(
        `UPDATE seller_payout_accounts
         SET legal_business_name = $1,
             business_type = $2,
             contact_name = $3,
             contact_email = $4,
             contact_phone = $5,
             beneficiary_name = COALESCE($6, beneficiary_name),
             bank_ifsc_prefix = COALESCE($7, bank_ifsc_prefix),
             bank_account_last4 = COALESCE($8, bank_account_last4),
             legal_pan_last4 = COALESCE($9, legal_pan_last4),
             onboarding_mode = CASE WHEN razorpay_account_id IS NULL THEN $10 ELSE onboarding_mode END,
             onboarding_status = $11,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $12
         RETURNING *`,
        [
          input.legalBusinessName,
          input.businessType,
          input.contactName,
          input.contactEmail,
          input.contactPhone,
          input.beneficiaryName ?? null,
          maskedIfscPrefix,
          last4,
          legalPanLast4,
          initialMode,
          keepStatus,
          String(existing.id)
        ]
      );
      return upd.rows[0];
    }

    const ins = await client.query(
      `INSERT INTO seller_payout_accounts
         (merchant_id, provider, provider_env, reference_id, legal_business_name, business_type,
          contact_name, contact_email, contact_phone, beneficiary_name, bank_ifsc_prefix, bank_account_last4,
          legal_pan_last4, onboarding_mode, verification_source, onboarding_status, activation_status,
          created_by_seller_account_id)
       VALUES ($1, 'RAZORPAY', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'NONE', $14, 'INACTIVE', $15)
       RETURNING *`,
      [
        params.storeId,
        providerEnv,
        referenceId,
        input.legalBusinessName,
        input.businessType,
        input.contactName,
        input.contactEmail,
        input.contactPhone,
        input.beneficiaryName ?? null,
        maskedIfscPrefix,
        last4,
        legalPanLast4,
        initialMode,
        initialOnboardingStatus,
        params.sellerAccountId
      ]
    );
    return ins.rows[0];
  });

  // Dashboard-assisted mode: DO NOT call POST /v2/accounts (avoids 403/onboarding_not_enabled and never misleads sellers)
  if (!useV2OnboardingApi) {
    return mapPayoutAccountRow(draftRow);
  }

  const payoutId = String(draftRow.id);
  let accountId: string | null = draftRow.razorpay_account_id ? String(draftRow.razorpay_account_id) : null;
  let stakeholderId: string | null = draftRow.razorpay_stakeholder_id
    ? String(draftRow.razorpay_stakeholder_id)
    : null;
  let productId: string | null = draftRow.razorpay_product_id ? String(draftRow.razorpay_product_id) : null;

  let accountEntity: RazorpayLinkedAccountEntity | null = null;
  let productEntity: RazorpayRouteProductEntity | null = null;

  try {
    if (!accountId) {
      const profilePayload =
        input.profileCategory || input.profileSubcategory || input.registeredAddress
          ? {
              ...(input.profileCategory ? { category: input.profileCategory } : {}),
              ...(input.profileSubcategory ? { subcategory: input.profileSubcategory } : {}),
              ...(input.registeredAddress
                ? {
                    addresses: {
                      registered: {
                        street1: input.registeredAddress.street1,
                        ...(input.registeredAddress.street2 ? { street2: input.registeredAddress.street2 } : {}),
                        city: input.registeredAddress.city,
                        state: input.registeredAddress.state,
                        postal_code: input.registeredAddress.postalCode,
                        country: 'IN'
                      }
                    }
                  }
                : {})
            }
          : undefined;
      accountEntity = await razorpayClient.createLinkedAccount!({
        email: input.contactEmail,
        phone: input.contactPhone,
        legalBusinessName: input.legalBusinessName,
        businessType: input.businessType,
        contactName: input.contactName,
        referenceId,
        ...(profilePayload ? { profile: profilePayload } : {}),
        ...(input.pan ? { legalInfo: { pan: input.pan } } : {}),
        notes: {
          streetverse_store_id: params.storeId
        }
      });
      accountId = accountEntity.id;
      await pool.query(
        `UPDATE seller_payout_accounts
         SET razorpay_account_id = $1,
             onboarding_mode = 'ROUTE_V2_API',
             verification_source = 'RAZORPAY_API',
             onboarding_status = 'SUBMITTED',
             activation_status = 'PENDING_KYC',
             provider_payload_summary = $2::jsonb,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $3`,
        [accountId, JSON.stringify(scrubRazorpayPayload(accountEntity)), payoutId]
      );
    } else if (razorpayClient.fetchLinkedAccount) {
      accountEntity = await razorpayClient.fetchLinkedAccount(accountId);
    }

    if (!stakeholderId && razorpayClient.createStakeholder) {
      const sh = await razorpayClient.createStakeholder(accountId, {
        name: input.contactName,
        email: input.contactEmail,
        phonePrimary: input.contactPhone,
        pan: input.pan,
        relationship: { executive: true }
      });
      stakeholderId = sh.id;
      await pool.query(
        `UPDATE seller_payout_accounts
         SET razorpay_stakeholder_id = $1, updated_at = CURRENT_TIMESTAMP
         WHERE id = $2`,
        [stakeholderId, payoutId]
      );
    }

    if (!productId && razorpayClient.requestRouteProduct) {
      productEntity = await razorpayClient.requestRouteProduct(accountId, {
        productName: 'route',
        tncAccepted: true
      });
      productId = productEntity.id;
      await pool.query(
        `UPDATE seller_payout_accounts
         SET razorpay_product_id = $1, updated_at = CURRENT_TIMESTAMP
         WHERE id = $2`,
        [productId, payoutId]
      );
    }

    if (productId && razorpayClient.updateRouteProduct && input.accountNumber && input.ifscCode && input.beneficiaryName) {
      productEntity = await razorpayClient.updateRouteProduct(accountId, productId, {
        beneficiaryName: input.beneficiaryName,
        accountNumber: input.accountNumber,
        ifscCode: input.ifscCode
      });
    }
  } catch (err) {
    throw mapProviderErrorToSettlement(err);
  }

  const mappedState = mapRazorpayRouteAccountStatus({
    account: accountEntity,
    product: productEntity
  });

  const finalRes = await pool.query(
    `UPDATE seller_payout_accounts
     SET onboarding_status = $1,
         activation_status = $2,
         verification_source = 'RAZORPAY_API',
         clarification_reason = $3,
         provider_payload_summary = $4::jsonb,
         last_synced_at = CURRENT_TIMESTAMP,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $5
     RETURNING *`,
    [
      mappedState.onboardingStatus,
      mappedState.activationStatus,
      mappedState.clarificationReason,
      JSON.stringify(
        scrubRazorpayPayload({
          account: accountEntity,
          product: productEntity
        })
      ),
      payoutId
    ]
  );

  if (mappedState.onboardingStatus === 'ACTIVATED' && mappedState.activationStatus === 'ACTIVATED') {
    await promoteStoreObligationsOnAccountActivation(pool, params.storeId, providerEnv);
  }

  return mapPayoutAccountRow(finalRes.rows[0]);
}

/**
 * Admin-assisted Dashboard onboarding linker:
 * Records the real Razorpay Linked Account ID (`acc_...`) created inside Razorpay Dashboard -> Route -> Accounts,
 * validates against `GET /v2/accounts/:id` when supported/enabled, and never treats StreetVerse KYC as activation.
 */
export async function linkSellerRouteAccountByAdmin(
  pool: StrictPgPool,
  config: Pick<GatewayConfig, 'razorpayMode' | 'razorpayRouteEnabled'>,
  razorpayClient: RazorpayClient,
  params: {
    storeId: string;
    adminId: string;
    razorpayAccountId: string;
    razorpayProductId?: string;
    dashboardConfirmedActivated?: boolean;
    bankAccountLast4Hint?: string;
    bankIfscPrefixHint?: string;
    beneficiaryName?: string;
  }
): Promise<SellerPayoutAccountRecord> {
  if (!UUID_REGEX.test(params.storeId) || !UUID_REGEX.test(params.adminId)) {
    throw new SettlementDomainError('INVALID_INPUT', 400, 'Valid storeId and adminId UUIDs are required.');
  }
  const accountId = typeof params.razorpayAccountId === 'string' ? params.razorpayAccountId.trim() : '';
  if (!/^acc_[A-Za-z0-9]{6,40}$/.test(accountId)) {
    throw new SettlementDomainError(
      'INVALID_RAZORPAY_ACCOUNT_ID',
      400,
      'razorpayAccountId must start with "acc_" followed by alphanumeric characters.'
    );
  }
  const productId =
    typeof params.razorpayProductId === 'string' && params.razorpayProductId.trim()
      ? params.razorpayProductId.trim()
      : null;
  if (productId && !/^(acc_prd_|prd_)[A-Za-z0-9]{6,40}$/.test(productId)) {
    throw new SettlementDomainError(
      'INVALID_RAZORPAY_PRODUCT_ID',
      400,
      'razorpayProductId must be a valid Razorpay product ID (e.g. acc_prd_...).'
    );
  }

  const providerEnv: ProviderEnv = config.razorpayMode === 'live' ? 'live' : 'test';
  let accountEntity: RazorpayLinkedAccountEntity | null = null;
  let productEntity: RazorpayRouteProductEntity | null = null;
  let verifiedViaApi = false;

  if (razorpayClient.isConfigured() && razorpayClient.fetchLinkedAccount) {
    try {
      accountEntity = await razorpayClient.fetchLinkedAccount(accountId);
      verifiedViaApi = true;
      if (productId && razorpayClient.fetchRouteProduct) {
        productEntity = await razorpayClient.fetchRouteProduct(accountId, productId);
      }
    } catch (err) {
      if (err instanceof RazorpayProviderError && err.code === 'PROVIDER_NOT_FOUND') {
        throw new SettlementDomainError(
          'LINKED_ACCOUNT_NOT_FOUND_ON_PROVIDER',
          404,
          `Razorpay reported account ${accountId} does not exist in ${providerEnv} mode.`
        );
      }
      // If Onboarding Read APIs return 403/400 (onboarding_not_enabled on standard merchant keys), fall back cleanly
      // without fabricating API verification.
      if (!(err instanceof RazorpayProviderError && err.code === 'PROVIDER_BAD_REQUEST')) {
        throw mapProviderErrorToSettlement(err);
      }
    }
  }

  let onboardingStatus: PayoutOnboardingStatus = 'UNDER_REVIEW';
  let activationStatus: PayoutActivationStatus = 'PENDING_KYC';
  let verificationSource: PayoutVerificationSource = 'NONE';
  let clarificationReason: string | null = null;

  if (verifiedViaApi && (productEntity || accountEntity)) {
    const mapped = mapRazorpayRouteAccountStatus({
      account: accountEntity,
      product: productEntity
    });
    onboardingStatus = mapped.onboardingStatus;
    activationStatus = mapped.activationStatus;
    clarificationReason = mapped.clarificationReason;
    verificationSource = 'RAZORPAY_API';

    // If GET /v2/accounts succeeded without product_id, only promote to ACTIVATED if Admin also explicitly
    // confirmed Dashboard Route Product activation AND Razorpay account status itself is activated.
    if (!productEntity && accountEntity?.status === 'activated' && params.dashboardConfirmedActivated) {
      onboardingStatus = 'ACTIVATED';
      activationStatus = 'ACTIVATED';
      clarificationReason = null;
    }
  } else if (params.dashboardConfirmedActivated) {
    onboardingStatus = 'ACTIVATED';
    activationStatus = 'ACTIVATED';
    verificationSource = 'ADMIN_DASHBOARD_CONFIRMATION';
  }

  const last4 =
    typeof params.bankAccountLast4Hint === 'string' && /^[0-9]{4}$/.test(params.bankAccountLast4Hint.trim())
      ? params.bankAccountLast4Hint.trim()
      : null;
  const ifscPrefix =
    typeof params.bankIfscPrefixHint === 'string' && /^[A-Z]{4}$/i.test(params.bankIfscPrefixHint.trim())
      ? `${params.bankIfscPrefixHint.trim().toUpperCase()}••••`
      : null;
  const beneficiary =
    typeof params.beneficiaryName === 'string' && params.beneficiaryName.trim()
      ? params.beneficiaryName.trim().slice(0, 150)
      : null;

  const updated = await withPgTransaction(pool, async (client) => {
    const mRes = await client.query(
      `SELECT id, business_name, owner_phone, owner_email FROM merchants WHERE id = $1 FOR UPDATE`,
      [params.storeId]
    );
    if (mRes.rows.length === 0) {
      throw new SettlementDomainError('STORE_NOT_FOUND', 404, 'Store not found.');
    }
    const store = mRes.rows[0];

    const existingRes = await client.query(
      `SELECT * FROM seller_payout_accounts
       WHERE merchant_id = $1 AND provider = 'RAZORPAY' AND provider_env = $2
       FOR UPDATE`,
      [params.storeId, providerEnv]
    );

    if (existingRes.rows[0]) {
      const upd = await client.query(
        `UPDATE seller_payout_accounts
         SET razorpay_account_id = $1,
             razorpay_product_id = COALESCE($2, razorpay_product_id),
             onboarding_mode = 'DASHBOARD_MANUAL',
             verification_source = $3,
             onboarding_status = $4,
             activation_status = $5,
             clarification_reason = $6,
             beneficiary_name = COALESCE($7, beneficiary_name),
             bank_account_last4 = COALESCE($8, bank_account_last4),
             bank_ifsc_prefix = COALESCE($9, bank_ifsc_prefix),
             provider_payload_summary = $10::jsonb,
             last_synced_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $11
         RETURNING *`,
        [
          accountId,
          productId,
          verificationSource,
          onboardingStatus,
          activationStatus,
          clarificationReason,
          beneficiary,
          last4,
          ifscPrefix,
          JSON.stringify(
            scrubRazorpayPayload({
              linkedByAdminId: params.adminId,
              account: accountEntity,
              product: productEntity
            })
          ),
          String(existingRes.rows[0].id)
        ]
      );
      return upd.rows[0];
    }

    // Create record linked to Dashboard-created Razorpay account even if seller hadn't submitted intake yet
    const ownerRes = await client.query(
      `SELECT sm.seller_account_id, sa.email, sa.phone
       FROM store_memberships sm
       JOIN seller_accounts sa ON sa.id = sm.seller_account_id
       WHERE sm.merchant_id = $1 AND sm.role = 'OWNER' AND sm.status = 'ACTIVE'
       ORDER BY sm.created_at ASC LIMIT 1`,
      [params.storeId]
    );
    const ownerId = ownerRes.rows[0]?.seller_account_id;
    if (!ownerId) {
      throw new SettlementDomainError(
        'STORE_OWNER_NOT_FOUND',
        409,
        'Store must have an active OWNER seller account before linking a payout account.'
      );
    }

    const refId = `sv_merch_${params.storeId.replace(/-/g, '').slice(0, 20)}`;
    const ins = await client.query(
      `INSERT INTO seller_payout_accounts
         (merchant_id, provider, provider_env, razorpay_account_id, razorpay_product_id, reference_id,
          legal_business_name, business_type, contact_name, contact_email, contact_phone,
          beneficiary_name, bank_ifsc_prefix, bank_account_last4,
          onboarding_mode, verification_source, onboarding_status, activation_status,
          clarification_reason, provider_payload_summary, last_synced_at, created_by_seller_account_id)
       VALUES ($1, 'RAZORPAY', $2, $3, $4, $5, $6, 'proprietorship', $6, $7, $8,
               $9, $10, $11, 'DASHBOARD_MANUAL', $12, $13, $14, $15, $16::jsonb, CURRENT_TIMESTAMP, $17)
       RETURNING *`,
      [
        params.storeId,
        providerEnv,
        accountId,
        productId,
        refId,
        accountEntity?.legal_business_name || String(store.business_name),
        accountEntity?.email || ownerRes.rows[0]?.email || store.owner_email || 'owner@streetverse.local',
        accountEntity?.phone || ownerRes.rows[0]?.phone || store.owner_phone || '0000000000',
        beneficiary,
        ifscPrefix,
        last4,
        verificationSource,
        onboardingStatus,
        activationStatus,
        clarificationReason,
        JSON.stringify(
          scrubRazorpayPayload({
            linkedByAdminId: params.adminId,
            account: accountEntity,
            product: productEntity
          })
        ),
        String(ownerId)
      ]
    );
    return ins.rows[0];
  });

  if (onboardingStatus === 'ACTIVATED' && activationStatus === 'ACTIVATED') {
    await promoteStoreObligationsOnAccountActivation(pool, params.storeId, providerEnv);
  }

  return mapPayoutAccountRow(updated);
}

async function promoteStoreObligationsOnAccountActivation(
  pool: StrictPgPool,
  storeId: string,
  providerEnv: ProviderEnv
): Promise<void> {
  await pool.query(
    `UPDATE marketplace_settlement_obligations o
     SET settlement_status = 'ELIGIBLE',
         eligible_at = COALESCE(eligible_at, CURRENT_TIMESTAMP),
         updated_at = CURRENT_TIMESTAMP
     FROM buyer_orders bo
     WHERE o.order_id = bo.id
       AND o.merchant_id = $1
       AND o.provider_env = $2
       AND o.settlement_status = 'PENDING_ELIGIBILITY'
       AND bo.status = 'ACCEPTED'
       AND bo.payment_status = 'COMPLETED'`,
    [storeId, providerEnv]
  );
}

export async function syncSellerRouteAccountStatus(
  pool: StrictPgPool,
  config: Pick<GatewayConfig, 'razorpayMode' | 'razorpayRouteEnabled'>,
  razorpayClient: RazorpayClient,
  params: { storeId: string }
): Promise<SellerPayoutAccountRecord> {
  if (!UUID_REGEX.test(params.storeId)) {
    throw new SettlementDomainError('INVALID_STORE_ID', 400, 'Valid store UUID is required.');
  }
  const providerEnv: ProviderEnv = config.razorpayMode === 'live' ? 'live' : 'test';
  if (!razorpayClient.isConfigured() || !razorpayClient.fetchLinkedAccount) {
    throw new SettlementDomainError(
      'PROVIDER_NOT_CONFIGURED',
      503,
      `Razorpay Route is not configured for ${providerEnv} mode.`
    );
  }

  const acctRes = await pool.query(
    `SELECT * FROM seller_payout_accounts
     WHERE merchant_id = $1 AND provider = 'RAZORPAY' AND provider_env = $2
     LIMIT 1`,
    [params.storeId, providerEnv]
  );
  if (acctRes.rows.length === 0 || !acctRes.rows[0].razorpay_account_id) {
    throw new SettlementDomainError(
      'LINKED_ACCOUNT_NOT_CONFIGURED',
      404,
      'No Razorpay Linked Account exists yet for this store.'
    );
  }

  const row = acctRes.rows[0];
  let accountEntity: RazorpayLinkedAccountEntity | null = null;
  let productEntity: RazorpayRouteProductEntity | null = null;
  try {
    accountEntity = await razorpayClient.fetchLinkedAccount(String(row.razorpay_account_id));
    if (row.razorpay_product_id && razorpayClient.fetchRouteProduct) {
      productEntity = await razorpayClient.fetchRouteProduct(
        String(row.razorpay_account_id),
        String(row.razorpay_product_id)
      );
    }
  } catch (err) {
    throw mapProviderErrorToSettlement(err);
  }

  const mappedState = mapRazorpayRouteAccountStatus({
    account: accountEntity,
    product: productEntity
  });

  const upd = await pool.query(
    `UPDATE seller_payout_accounts
     SET onboarding_status = $1,
         activation_status = $2,
         verification_source = 'RAZORPAY_API',
         clarification_reason = $3,
         provider_payload_summary = $4::jsonb,
         last_synced_at = CURRENT_TIMESTAMP,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $5
     RETURNING *`,
    [
      mappedState.onboardingStatus,
      mappedState.activationStatus,
      mappedState.clarificationReason,
      JSON.stringify(scrubRazorpayPayload({ account: accountEntity, product: productEntity })),
      String(row.id)
    ]
  );

  if (mappedState.onboardingStatus === 'ACTIVATED' && mappedState.activationStatus === 'ACTIVATED') {
    await promoteStoreObligationsOnAccountActivation(pool, params.storeId, providerEnv);
  }

  return mapPayoutAccountRow(upd.rows[0]);
}

// ===========================================================================
// Settlement Transfer Execution & Ambiguity Reconciliation
// ===========================================================================

export async function executeOrderSettlementTransfer(
  pool: StrictPgPool,
  config: Pick<GatewayConfig, 'razorpayMode' | 'razorpayRouteEnabled'>,
  razorpayClient: RazorpayClient,
  params: {
    obligationId: string;
    idempotencyKey?: string;
    actorType: 'ADMIN' | 'SELLER' | 'SYSTEM';
    actorId?: string | null;
  }
): Promise<{
  obligation: SettlementObligationRecord;
  transferId: string | null;
  razorpayTransferId: string | null;
  reconciliationRequired: boolean;
  idempotentReplay: boolean;
}> {
  if (!UUID_REGEX.test(params.obligationId)) {
    throw new SettlementDomainError('INVALID_OBLIGATION_ID', 400, 'Valid obligation UUID is required.');
  }
  const providerEnv: ProviderEnv = config.razorpayMode === 'live' ? 'live' : 'test';
  const idempotencyKey =
    typeof params.idempotencyKey === 'string' && params.idempotencyKey.trim().length >= 8
      ? params.idempotencyKey.trim().slice(0, 120)
      : `trf_${params.obligationId.replace(/-/g, '')}`;

  if (!config.razorpayRouteEnabled) {
    throw new SettlementDomainError(
      'ROUTE_NOT_ENABLED',
      503,
      'Razorpay Route settlement transfers are disabled pending platform activation.'
    );
  }
  if (!razorpayClient.isConfigured() || !razorpayClient.createPaymentTransfer) {
    throw new SettlementDomainError(
      'PROVIDER_NOT_CONFIGURED',
      503,
      `Razorpay Route is not configured for ${providerEnv} mode.`
    );
  }

  // Phase 1 TX: Lock obligation, inspect active transfers, reserve transfer row local-first
  const prep = await withPgTransaction(pool, async (client) => {
    const oblRes = await client.query(
      `SELECT * FROM marketplace_settlement_obligations
       WHERE id = $1 AND provider_env = $2
       FOR UPDATE`,
      [params.obligationId, providerEnv]
    );
    if (oblRes.rows.length === 0) {
      throw new SettlementDomainError('OBLIGATION_NOT_FOUND', 404, 'Settlement obligation not found.');
    }
    const obl = oblRes.rows[0];

    // Check idempotency key replay first
    const existingByKey = await client.query(
      `SELECT * FROM marketplace_transfer_attempts
       WHERE obligation_id = $1 AND idempotency_key = $2
       LIMIT 1`,
      [params.obligationId, idempotencyKey]
    );
    if (existingByKey.rows[0]) {
      const t = existingByKey.rows[0];
      if (t.status === 'PROCESSED' || t.status === 'PENDING' || t.status === 'RECONCILIATION_REQUIRED') {
        return {
          replay: true as const,
          obligation: mapObligationRow(obl),
          transferAttemptId: String(t.id),
          razorpayTransferId: t.razorpay_transfer_id ? String(t.razorpay_transfer_id) : null,
          reconciliationRequired: t.status === 'RECONCILIATION_REQUIRED'
        };
      }
    }

    const orderRes = await client.query(
      `SELECT o.status, o.payment_status,
              (SELECT ds.status FROM delivery_simulations ds WHERE ds.order_id = o.id LIMIT 1) AS delivery_status
       FROM buyer_orders o
       WHERE o.id = $1`,
      [String(obl.order_id)]
    );
    const orderRow = orderRes.rows[0];
    if (!orderRow) {
      throw new SettlementDomainError('ORDER_NOT_FOUND', 404, 'Associated order not found.');
    }

    const payoutRes = await client.query(
      `SELECT * FROM seller_payout_accounts
       WHERE merchant_id = $1 AND provider = 'RAZORPAY' AND provider_env = $2
       LIMIT 1`,
      [String(obl.merchant_id), providerEnv]
    );
    const payoutRow = payoutRes.rows[0] || null;

    const eligibility = evaluateTransferEligibility({
      routeEnabled: Boolean(config.razorpayRouteEnabled),
      orderStatus: String(orderRow.status),
      paymentStatus: String(orderRow.payment_status),
      deliverySimulationStatus: orderRow.delivery_status ? String(orderRow.delivery_status) : null,
      settlementStatus: obl.settlement_status as SettlementStatus,
      sellerPayableMinor: Number(obl.seller_payable_minor),
      transferredAmountMinor: Number(obl.transferred_amount_minor),
      refundedAmountMinor: Number(obl.refunded_amount_minor),
      commissionStatus: obl.commission_status as CommissionStatus,
      payoutAccount: payoutRow
        ? {
            onboardingStatus: payoutRow.onboarding_status as PayoutOnboardingStatus,
            activationStatus: payoutRow.activation_status as PayoutActivationStatus,
            razorpayAccountId: payoutRow.razorpay_account_id ? String(payoutRow.razorpay_account_id) : null
          }
        : null
    });

    if (!eligibility.eligible) {
      throw new SettlementDomainError(eligibility.code, eligibility.status, eligibility.message);
    }

    const insRes = await client.query(
      `INSERT INTO marketplace_transfer_attempts
         (obligation_id, order_id, merchant_id, payout_account_id, provider_env,
          idempotency_key, razorpay_payment_id, razorpay_account_id, amount_minor,
          currency, status, initiated_by_actor_type, initiated_by_actor_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'INR', 'PENDING', $10, $11)
       RETURNING id`,
      [
        params.obligationId,
        String(obl.order_id),
        String(obl.merchant_id),
        String(payoutRow!.id),
        providerEnv,
        idempotencyKey,
        String(obl.razorpay_payment_id),
        String(payoutRow!.razorpay_account_id),
        eligibility.transferAmountMinor,
        params.actorType,
        params.actorId ?? null
      ]
    );
    const attemptId = String(insRes.rows[0].id);

    await client.query(
      `UPDATE marketplace_settlement_obligations
       SET settlement_status = 'TRANSFER_PENDING', last_error = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [params.obligationId]
    );

    await appendLedgerEntry(client, {
      providerEnv,
      merchantId: String(obl.merchant_id),
      orderId: String(obl.order_id),
      obligationId: params.obligationId,
      transferAttemptId: attemptId,
      entryType: 'TRANSFER_INITIATED',
      direction: 'INFO',
      amountMinor: eligibility.transferAmountMinor,
      referenceCode: idempotencyKey,
      notes: 'Local settlement transfer intent locked prior to Razorpay Route API call.'
    });

    return {
      replay: false as const,
      transferAttemptId: attemptId,
      orderId: String(obl.order_id),
      merchantId: String(obl.merchant_id),
      razorpayPaymentId: String(obl.razorpay_payment_id),
      razorpayAccountId: String(payoutRow!.razorpay_account_id),
      amountMinor: eligibility.transferAmountMinor
    };
  });

  if (prep.replay) {
    return {
      obligation: prep.obligation,
      transferId: prep.transferAttemptId,
      razorpayTransferId: prep.razorpayTransferId,
      reconciliationRequired: prep.reconciliationRequired,
      idempotentReplay: true
    };
  }

  // Phase 2: External Razorpay Route Transfer Call (outside DB locks)
  let providerItem: RazorpayTransferEntity | null = null;
  let providerErr: SettlementDomainError | null = null;
  try {
    const resp = await razorpayClient.createPaymentTransfer!(prep.razorpayPaymentId, {
      transfers: [
        {
          account: prep.razorpayAccountId,
          amount: prep.amountMinor,
          currency: 'INR',
          notes: {
            streetverse_order_id: prep.orderId,
            streetverse_obligation_id: params.obligationId,
            streetverse_attempt_id: prep.transferAttemptId,
            idempotency_key: idempotencyKey
          }
        }
      ]
    });
    providerItem = resp?.items?.[0] ?? null;
    if (!providerItem || !providerItem.id) {
      providerErr = new SettlementDomainError(
        'PROVIDER_UNAVAILABLE',
        502,
        'Razorpay Route transfer response missing transfer item.'
      );
    }
  } catch (err) {
    providerErr = mapProviderErrorToSettlement(err);
  }

  // Phase 3 TX: Commit final or reconciliation state cleanly
  return withPgTransaction(pool, async (client) => {
    const oblRes = await client.query(
      `SELECT * FROM marketplace_settlement_obligations WHERE id = $1 FOR UPDATE`,
      [params.obligationId]
    );
    const obl = oblRes.rows[0];

    if (providerItem && providerItem.id) {
      const itemStatus = String(providerItem.status || 'created').toLowerCase();
      const itemFees = Number.isFinite(Number(providerItem.fees)) ? Math.max(0, Math.trunc(Number(providerItem.fees))) : 0;
      const itemTax = Number.isFinite(Number(providerItem.tax)) ? Math.max(0, Math.trunc(Number(providerItem.tax))) : 0;
      const rawSettleStatus = String(providerItem.settlement_status || 'pending').toLowerCase();
      const mappedRecipStatus: RecipientSettlementStatus =
        rawSettleStatus === 'settled' ? 'SETTLED' : rawSettleStatus === 'on_hold' ? 'ON_HOLD' : 'PENDING';
      const recipSettleId = providerItem.recipient_settlement_id ? String(providerItem.recipient_settlement_id) : null;

      if (itemStatus === 'failed') {
        const failReason =
          providerItem.error?.description || 'Razorpay Route transfer reported failed status.';
        await client.query(
          `UPDATE marketplace_transfer_attempts
           SET status = 'FAILED',
               razorpay_transfer_id = $1,
               failure_code = $2,
               failure_reason = $3,
               provider_payload_summary = $4::jsonb,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $5`,
          [
            providerItem.id,
            providerItem.error?.code || 'TRANSFER_FAILED',
            failReason,
            JSON.stringify(scrubRazorpayPayload(providerItem)),
            prep.transferAttemptId
          ]
        );
        const updObl = await client.query(
          `UPDATE marketplace_settlement_obligations
           SET settlement_status = 'ELIGIBLE', last_error = $1, updated_at = CURRENT_TIMESTAMP
           WHERE id = $2
           RETURNING *`,
          [failReason, params.obligationId]
        );
        await appendLedgerEntry(client, {
          providerEnv,
          merchantId: prep.merchantId,
          orderId: prep.orderId,
          obligationId: params.obligationId,
          transferAttemptId: prep.transferAttemptId,
          entryType: 'TRANSFER_FAILED',
          direction: 'INFO',
          amountMinor: prep.amountMinor,
          referenceCode: providerItem.id,
          notes: failReason
        });
        return {
          obligation: mapObligationRow(updObl.rows[0]),
          transferId: prep.transferAttemptId,
          razorpayTransferId: providerItem.id,
          reconciliationRequired: false,
          idempotentReplay: false
        };
      }

      // Transfer request accepted/created/pending on Razorpay — wait for transfer.processed / fetchTransfer
      // before treating the linked account as credited (`TRANSFERRED`).
      if (itemStatus !== 'processed') {
        const localAttemptStatus: TransferAttemptStatus = itemStatus === 'created' ? 'CREATED' : 'PENDING';
        await client.query(
          `UPDATE marketplace_transfer_attempts
           SET status = $1,
               razorpay_transfer_id = $2,
               settlement_status_provider = $3,
               recipient_settlement_id = $4,
               provider_fees_minor = $5,
               provider_tax_minor = $6,
               on_hold = $7,
               on_hold_until = $8,
               provider_payload_summary = $9::jsonb,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $10`,
          [
            localAttemptStatus,
            providerItem.id,
            rawSettleStatus,
            recipSettleId,
            itemFees,
            itemTax,
            Boolean(providerItem.on_hold),
            providerItem.on_hold_until ?? null,
            JSON.stringify(scrubRazorpayPayload(providerItem)),
            prep.transferAttemptId
          ]
        );
        const updObl = await client.query(
          `UPDATE marketplace_settlement_obligations
           SET settlement_status = 'TRANSFER_PENDING',
               recipient_settlement_status = $1,
               recipient_settlement_id = COALESCE($2, recipient_settlement_id),
               last_error = NULL,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $3
           RETURNING *`,
          [mappedRecipStatus, recipSettleId, params.obligationId]
        );
        return {
          obligation: mapObligationRow(updObl.rows[0]),
          transferId: prep.transferAttemptId,
          razorpayTransferId: providerItem.id,
          reconciliationRequired: false,
          idempotentReplay: false
        };
      }

      await client.query(
        `UPDATE marketplace_transfer_attempts
         SET status = 'PROCESSED',
             razorpay_transfer_id = $1,
             settlement_status_provider = $2,
             recipient_settlement_id = $3,
             provider_fees_minor = $4,
             provider_tax_minor = $5,
             on_hold = $6,
             on_hold_until = $7,
             provider_payload_summary = $8::jsonb,
             processed_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $9`,
        [
          providerItem.id,
          rawSettleStatus,
          recipSettleId,
          itemFees,
          itemTax,
          Boolean(providerItem.on_hold),
          providerItem.on_hold_until ?? null,
          JSON.stringify(scrubRazorpayPayload(providerItem)),
          prep.transferAttemptId
        ]
      );

      const newTransferred = Number(obl.transferred_amount_minor) + prep.amountMinor;
      const updObl = await client.query(
        `UPDATE marketplace_settlement_obligations
         SET transferred_amount_minor = $1,
             provider_transfer_fees_minor = provider_transfer_fees_minor + $2,
             provider_transfer_tax_minor = provider_transfer_tax_minor + $3,
             recipient_settlement_status = $4,
             recipient_settlement_id = COALESCE($5, recipient_settlement_id),
             settlement_status = 'TRANSFERRED',
             last_error = NULL,
             settled_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $6
         RETURNING *`,
        [newTransferred, itemFees, itemTax, mappedRecipStatus, recipSettleId, params.obligationId]
      );

      await appendLedgerEntry(client, {
        providerEnv,
        merchantId: prep.merchantId,
        orderId: prep.orderId,
        obligationId: params.obligationId,
        transferAttemptId: prep.transferAttemptId,
        entryType: 'TRANSFER_PROCESSED',
        direction: 'DEBIT',
        amountMinor: prep.amountMinor,
        referenceCode: providerItem.id,
        notes: `Transferred ${prep.amountMinor} paise to Route account ${prep.razorpayAccountId} (provider fees=${itemFees}, bank settlement=${mappedRecipStatus}).`,
        metadata: {
          providerFeesMinor: itemFees,
          providerTaxMinor: itemTax,
          recipientSettlementStatus: mappedRecipStatus,
          recipientSettlementId: recipSettleId
        }
      });

      if (mappedRecipStatus === 'SETTLED') {
        await appendLedgerEntry(client, {
          providerEnv,
          merchantId: prep.merchantId,
          orderId: prep.orderId,
          obligationId: params.obligationId,
          transferAttemptId: prep.transferAttemptId,
          entryType: 'TRANSFER_BANK_SETTLED',
          direction: 'INFO',
          amountMinor: prep.amountMinor,
          referenceCode: recipSettleId || providerItem.id,
          notes: 'Razorpay Route reported linked-account bank settlement completed.'
        });
      }

      return {
        obligation: mapObligationRow(updObl.rows[0]),
        transferId: prep.transferAttemptId,
        razorpayTransferId: providerItem.id,
        reconciliationRequired: false,
        idempotentReplay: false
      };
    }

    // Handle deterministic 4xx vs ambiguous timeout/5xx
    const isDeterministicReject =
      providerErr?.code === 'PROVIDER_BAD_REQUEST' || providerErr?.code === 'PROVIDER_NOT_FOUND';

    if (isDeterministicReject) {
      await client.query(
        `UPDATE marketplace_transfer_attempts
         SET status = 'FAILED',
             failure_code = $1,
             failure_reason = $2,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $3`,
        [providerErr!.code, providerErr!.message, prep.transferAttemptId]
      );
      const updObl = await client.query(
        `UPDATE marketplace_settlement_obligations
         SET settlement_status = 'ELIGIBLE',
             last_error = $1,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $2
         RETURNING *`,
        [providerErr!.message, params.obligationId]
      );
      await appendLedgerEntry(client, {
        providerEnv,
        merchantId: prep.merchantId,
        orderId: prep.orderId,
        obligationId: params.obligationId,
        transferAttemptId: prep.transferAttemptId,
        entryType: 'TRANSFER_FAILED',
        direction: 'INFO',
        amountMinor: prep.amountMinor,
        referenceCode: idempotencyKey,
        notes: providerErr!.message
      });
      throw providerErr!;
    }

    // Timeout / 5xx network ambiguity -> NEVER discard attempt or allow blind duplicate transfer
    const msg =
      providerErr?.message ||
      'Transfer creation response lost; reconciliation against Razorpay required before retry.';
    await client.query(
      `UPDATE marketplace_transfer_attempts
       SET status = 'RECONCILIATION_REQUIRED',
           failure_code = $1,
           failure_reason = $2,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $3`,
      [providerErr?.code || 'PROVIDER_AMBIGUOUS', msg, prep.transferAttemptId]
    );
    const updObl = await client.query(
      `UPDATE marketplace_settlement_obligations
       SET settlement_status = 'RECONCILIATION_REQUIRED',
           last_error = $1,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2
       RETURNING *`,
      [msg, params.obligationId]
    );
    await appendLedgerEntry(client, {
      providerEnv,
      merchantId: prep.merchantId,
      orderId: prep.orderId,
      obligationId: params.obligationId,
      transferAttemptId: prep.transferAttemptId,
      entryType: 'RECONCILIATION_FLAGGED',
      direction: 'INFO',
      amountMinor: prep.amountMinor,
      referenceCode: idempotencyKey,
      notes: msg
    });

    return {
      obligation: mapObligationRow(updObl.rows[0]),
      transferId: prep.transferAttemptId,
      razorpayTransferId: null,
      reconciliationRequired: true,
      idempotentReplay: false
    };
  });
}

export async function reconcileSettlementTransfer(
  pool: StrictPgPool,
  config: Pick<GatewayConfig, 'razorpayMode'>,
  razorpayClient: RazorpayClient,
  params: { obligationId: string }
): Promise<{
  reconciled: boolean;
  resolvedStatus: SettlementStatus;
  razorpayTransferId: string | null;
}> {
  if (!UUID_REGEX.test(params.obligationId)) {
    throw new SettlementDomainError('INVALID_OBLIGATION_ID', 400, 'Valid obligation UUID is required.');
  }
  const providerEnv: ProviderEnv = config.razorpayMode === 'live' ? 'live' : 'test';
  if (!razorpayClient.isConfigured() || !razorpayClient.fetchPaymentTransfers) {
    throw new SettlementDomainError('PROVIDER_NOT_CONFIGURED', 503, 'Razorpay client unavailable.');
  }

  const oblRes = await pool.query(
    `SELECT * FROM marketplace_settlement_obligations
     WHERE id = $1 AND provider_env = $2
     LIMIT 1`,
    [params.obligationId, providerEnv]
  );
  if (oblRes.rows.length === 0) {
    throw new SettlementDomainError('OBLIGATION_NOT_FOUND', 404, 'Settlement obligation not found.');
  }
  const obl = oblRes.rows[0];

  const attemptRes = await pool.query(
    `SELECT * FROM marketplace_transfer_attempts
     WHERE obligation_id = $1 AND status IN ('PENDING', 'RECONCILIATION_REQUIRED')
     ORDER BY created_at DESC LIMIT 1`,
    [params.obligationId]
  );
  if (attemptRes.rows.length === 0) {
    return {
      reconciled: false,
      resolvedStatus: obl.settlement_status as SettlementStatus,
      razorpayTransferId: null
    };
  }
  const attempt = attemptRes.rows[0];

  let providerTransfers: RazorpayTransferEntity[] = [];
  try {
    providerTransfers = await razorpayClient.fetchPaymentTransfers(String(obl.razorpay_payment_id));
  } catch (err) {
    throw mapProviderErrorToSettlement(err);
  }

  const match = providerTransfers.find((t) => {
    if (attempt.razorpay_transfer_id && t.id === attempt.razorpay_transfer_id) return true;
    const notes = t.notes || {};
    if (String(notes.streetverse_attempt_id || '') === String(attempt.id)) return true;
    if (String(notes.idempotency_key || '') === String(attempt.idempotency_key)) return true;
    return false;
  });

  return withPgTransaction(pool, async (client) => {
    const lockedOblRes = await client.query(
      `SELECT * FROM marketplace_settlement_obligations WHERE id = $1 FOR UPDATE`,
      [params.obligationId]
    );
    const lockedObl = lockedOblRes.rows[0];

    if (!match) {
      await client.query(
        `UPDATE marketplace_transfer_attempts
         SET status = 'FAILED',
             failure_code = 'NOT_FOUND_ON_PROVIDER',
             failure_reason = 'Reconciliation found no transfer created on Razorpay; safe to retry transfer.',
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [String(attempt.id)]
      );
      await client.query(
        `UPDATE marketplace_settlement_obligations
         SET settlement_status = 'ELIGIBLE',
             last_error = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [params.obligationId]
      );
      await appendLedgerEntry(client, {
        providerEnv,
        merchantId: String(lockedObl.merchant_id),
        orderId: String(lockedObl.order_id),
        obligationId: params.obligationId,
        transferAttemptId: String(attempt.id),
        entryType: 'TRANSFER_FAILED',
        direction: 'INFO',
        amountMinor: Number(attempt.amount_minor),
        referenceCode: String(attempt.idempotency_key),
        notes: 'Reconciliation confirmed no provider transfer exists; obligation reopened for settlement.'
      });
      return {
        reconciled: true,
        resolvedStatus: 'ELIGIBLE' as SettlementStatus,
        razorpayTransferId: null
      };
    }

    if (String(match.status || '').toLowerCase() === 'failed') {
      await client.query(
        `UPDATE marketplace_transfer_attempts
         SET status = 'FAILED',
             razorpay_transfer_id = $1,
             failure_code = $2,
             failure_reason = $3,
             provider_payload_summary = $4::jsonb,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $5`,
        [
          match.id,
          match.error?.code || 'TRANSFER_FAILED',
          match.error?.description || 'Provider reported transfer failure.',
          JSON.stringify(scrubRazorpayPayload(match)),
          String(attempt.id)
        ]
      );
      await client.query(
        `UPDATE marketplace_settlement_obligations
         SET settlement_status = 'ELIGIBLE', updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [params.obligationId]
      );
      return {
        reconciled: true,
        resolvedStatus: 'ELIGIBLE' as SettlementStatus,
        razorpayTransferId: match.id
      };
    }

    const matchStatus = String(match.status || 'created').toLowerCase();
    const matchFees = Number.isFinite(Number(match.fees)) ? Math.max(0, Math.trunc(Number(match.fees))) : 0;
    const matchTax = Number.isFinite(Number(match.tax)) ? Math.max(0, Math.trunc(Number(match.tax))) : 0;
    const rawSettleStatus = String(match.settlement_status || 'pending').toLowerCase();
    const mappedRecipStatus: RecipientSettlementStatus =
      rawSettleStatus === 'settled' ? 'SETTLED' : rawSettleStatus === 'on_hold' ? 'ON_HOLD' : 'PENDING';
    const recipSettleId = match.recipient_settlement_id ? String(match.recipient_settlement_id) : null;

    if (matchStatus !== 'processed') {
      await client.query(
        `UPDATE marketplace_transfer_attempts
         SET status = $1,
             razorpay_transfer_id = $2,
             settlement_status_provider = $3,
             recipient_settlement_id = $4,
             provider_fees_minor = $5,
             provider_tax_minor = $6,
             provider_payload_summary = $7::jsonb,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $8`,
        [
          matchStatus === 'created' ? 'CREATED' : 'PENDING',
          match.id,
          rawSettleStatus,
          recipSettleId,
          matchFees,
          matchTax,
          JSON.stringify(scrubRazorpayPayload(match)),
          String(attempt.id)
        ]
      );
      await client.query(
        `UPDATE marketplace_settlement_obligations
         SET settlement_status = 'TRANSFER_PENDING',
             recipient_settlement_status = $1,
             recipient_settlement_id = COALESCE($2, recipient_settlement_id),
             last_error = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $3`,
        [mappedRecipStatus, recipSettleId, params.obligationId]
      );
      return {
        reconciled: true,
        resolvedStatus: 'TRANSFER_PENDING' as SettlementStatus,
        razorpayTransferId: match.id
      };
    }

    // Found processed transfer on Razorpay -> reconcile locally as PROCESSED
    await client.query(
      `UPDATE marketplace_transfer_attempts
       SET status = 'PROCESSED',
           razorpay_transfer_id = $1,
           settlement_status_provider = $2,
           recipient_settlement_id = $3,
           provider_fees_minor = $4,
           provider_tax_minor = $5,
           provider_payload_summary = $6::jsonb,
           processed_at = COALESCE(processed_at, CURRENT_TIMESTAMP),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $7`,
      [
        match.id,
        rawSettleStatus,
        recipSettleId,
        matchFees,
        matchTax,
        JSON.stringify(scrubRazorpayPayload(match)),
        String(attempt.id)
      ]
    );
    const newTransferred = Number(lockedObl.transferred_amount_minor) + Number(attempt.amount_minor);
    await client.query(
      `UPDATE marketplace_settlement_obligations
       SET transferred_amount_minor = LEAST(seller_payable_minor, $1),
           provider_transfer_fees_minor = provider_transfer_fees_minor + $2,
           provider_transfer_tax_minor = provider_transfer_tax_minor + $3,
           recipient_settlement_status = $4,
           recipient_settlement_id = COALESCE($5, recipient_settlement_id),
           settlement_status = 'TRANSFERRED',
           last_error = NULL,
           settled_at = COALESCE(settled_at, CURRENT_TIMESTAMP),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $6`,
      [newTransferred, matchFees, matchTax, mappedRecipStatus, recipSettleId, params.obligationId]
    );
    await appendLedgerEntry(client, {
      providerEnv,
      merchantId: String(lockedObl.merchant_id),
      orderId: String(lockedObl.order_id),
      obligationId: params.obligationId,
      transferAttemptId: String(attempt.id),
      entryType: 'TRANSFER_PROCESSED',
      direction: 'DEBIT',
      amountMinor: Number(attempt.amount_minor),
      referenceCode: match.id,
      notes: 'Reconciled pre-existing Razorpay transfer without creating duplicate transfer.'
    });
    return {
      reconciled: true,
      resolvedStatus: 'TRANSFERRED' as SettlementStatus,
      razorpayTransferId: match.id
    };
  });
}

/**
 * Queries `GET /v1/transfers/:id?expand[]=recipient_settlement` to advance
 * pending/created Route transfers to `PROCESSED` and track recipient bank settlement (`settled` / `setl_...`).
 */
export async function syncTransferSettlementStatus(
  pool: StrictPgPool,
  config: Pick<GatewayConfig, 'razorpayMode'>,
  razorpayClient: RazorpayClient,
  params: { obligationId: string }
): Promise<SettlementObligationRecord> {
  if (!UUID_REGEX.test(params.obligationId)) {
    throw new SettlementDomainError('INVALID_OBLIGATION_ID', 400, 'Valid obligation UUID is required.');
  }
  const providerEnv: ProviderEnv = config.razorpayMode === 'live' ? 'live' : 'test';
  if (!razorpayClient.isConfigured() || !razorpayClient.fetchTransfer) {
    throw new SettlementDomainError('PROVIDER_NOT_CONFIGURED', 503, 'Razorpay client unavailable.');
  }

  const attemptRes = await pool.query(
    `SELECT * FROM marketplace_transfer_attempts
     WHERE obligation_id = $1 AND provider_env = $2 AND razorpay_transfer_id IS NOT NULL
       AND status IN ('CREATED', 'PENDING', 'PROCESSED', 'PARTIALLY_REVERSED')
     ORDER BY created_at DESC LIMIT 1`,
    [params.obligationId, providerEnv]
  );
  if (attemptRes.rows.length === 0) {
    throw new SettlementDomainError(
      'TRANSFER_NOT_FOUND',
      404,
      'No provider transfer ID exists on this obligation to sync.'
    );
  }
  const attempt = attemptRes.rows[0];
  let entity: RazorpayTransferEntity;
  try {
    entity = await razorpayClient.fetchTransfer(String(attempt.razorpay_transfer_id), {
      expandRecipientSettlement: true
    });
  } catch (err) {
    throw mapProviderErrorToSettlement(err);
  }

  return withPgTransaction(pool, async (client) => {
    const lockedOblRes = await client.query(
      `SELECT * FROM marketplace_settlement_obligations WHERE id = $1 FOR UPDATE`,
      [params.obligationId]
    );
    const lockedObl = lockedOblRes.rows[0];
    const prevAttemptStatus = String(attempt.status);
    const prevRecipStatus = String(lockedObl.recipient_settlement_status || 'PENDING');

    const pStatus = String(entity.status || 'pending').toLowerCase();
    const rawSettleStatus = String(entity.settlement_status || 'pending').toLowerCase();
    const mappedRecipStatus: RecipientSettlementStatus =
      rawSettleStatus === 'settled' ? 'SETTLED' : rawSettleStatus === 'on_hold' ? 'ON_HOLD' : 'PENDING';
    const recipSettleId = entity.recipient_settlement_id ? String(entity.recipient_settlement_id) : null;
    const itemFees = Number.isFinite(Number(entity.fees)) ? Math.max(0, Math.trunc(Number(entity.fees))) : 0;
    const itemTax = Number.isFinite(Number(entity.tax)) ? Math.max(0, Math.trunc(Number(entity.tax))) : 0;

    if (pStatus === 'failed') {
      const failReason = entity.error?.description || 'Razorpay reported transfer failure.';
      await client.query(
        `UPDATE marketplace_transfer_attempts SET status = 'FAILED', failure_reason = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
        [failReason, String(attempt.id)]
      );
      const upd = await client.query(
        `UPDATE marketplace_settlement_obligations
         SET settlement_status = 'ELIGIBLE', last_error = $1, updated_at = CURRENT_TIMESTAMP
         WHERE id = $2 RETURNING *`,
        [failReason, params.obligationId]
      );
      return mapObligationRow(upd.rows[0]);
    }

    const nextAttemptStatus: TransferAttemptStatus =
      pStatus === 'processed'
        ? 'PROCESSED'
        : pStatus === 'reversed'
          ? 'REVERSED'
          : pStatus === 'partially_reversed'
            ? 'PARTIALLY_REVERSED'
            : pStatus === 'created'
              ? 'CREATED'
              : 'PENDING';

    await client.query(
      `UPDATE marketplace_transfer_attempts
       SET status = $1,
           settlement_status_provider = $2,
           recipient_settlement_id = COALESCE($3, recipient_settlement_id),
           provider_fees_minor = GREATEST(provider_fees_minor, $4),
           provider_tax_minor = GREATEST(provider_tax_minor, $5),
           on_hold = $6,
           on_hold_until = $7,
           processed_at = COALESCE(processed_at, $8::timestamptz),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $9`,
      [
        nextAttemptStatus,
        rawSettleStatus,
        recipSettleId,
        itemFees,
        itemTax,
        Boolean(entity.on_hold),
        entity.on_hold_until ?? null,
        nextAttemptStatus === 'PROCESSED' ? new Date() : null,
        String(attempt.id)
      ]
    );

    const becameProcessed =
      nextAttemptStatus === 'PROCESSED' && (prevAttemptStatus === 'CREATED' || prevAttemptStatus === 'PENDING');
    const newTransferred = becameProcessed
      ? Math.min(Number(lockedObl.seller_payable_minor), Number(lockedObl.transferred_amount_minor) + Number(attempt.amount_minor))
      : Number(lockedObl.transferred_amount_minor);

    const nextOblStatus: SettlementStatus = becameProcessed
      ? 'TRANSFERRED'
      : (lockedObl.settlement_status as SettlementStatus);

    const upd = await client.query(
      `UPDATE marketplace_settlement_obligations
       SET transferred_amount_minor = $1,
           provider_transfer_fees_minor = GREATEST(provider_transfer_fees_minor, $2),
           provider_transfer_tax_minor = GREATEST(provider_transfer_tax_minor, $3),
           recipient_settlement_status = $4,
           recipient_settlement_id = COALESCE($5, recipient_settlement_id),
           settlement_status = $6,
           settled_at = COALESCE(settled_at, $7::timestamptz),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $8
       RETURNING *`,
      [
        newTransferred,
        itemFees,
        itemTax,
        mappedRecipStatus,
        recipSettleId,
        nextOblStatus,
        nextOblStatus === 'TRANSFERRED' ? new Date() : null,
        params.obligationId
      ]
    );

    if (becameProcessed) {
      await appendLedgerEntry(client, {
        providerEnv,
        merchantId: String(lockedObl.merchant_id),
        orderId: String(lockedObl.order_id),
        obligationId: params.obligationId,
        transferAttemptId: String(attempt.id),
        entryType: 'TRANSFER_PROCESSED',
        direction: 'DEBIT',
        amountMinor: Number(attempt.amount_minor),
        referenceCode: String(attempt.razorpay_transfer_id),
        notes: 'Async transfer transitioned to processed during status sync.'
      });
    }
    if (mappedRecipStatus === 'SETTLED' && prevRecipStatus !== 'SETTLED') {
      await appendLedgerEntry(client, {
        providerEnv,
        merchantId: String(lockedObl.merchant_id),
        orderId: String(lockedObl.order_id),
        obligationId: params.obligationId,
        transferAttemptId: String(attempt.id),
        entryType: 'TRANSFER_BANK_SETTLED',
        direction: 'INFO',
        amountMinor: Number(attempt.amount_minor),
        referenceCode: recipSettleId || String(attempt.razorpay_transfer_id),
        notes: 'Bank settlement verified via Razorpay transfer sync.'
      });
    }

    return mapObligationRow(upd.rows[0]);
  });
}

// ===========================================================================
// Refunds & Route Transfer Reversals
// ===========================================================================

export async function initiateOrderRefund(
  pool: StrictPgPool,
  config: Pick<GatewayConfig, 'razorpayMode'>,
  razorpayClient: RazorpayClient,
  params: {
    orderId: string;
    amountMinor?: number;
    reason: string;
    idempotencyKey?: string;
    actorType: 'ADMIN' | 'SELLER' | 'SYSTEM';
    actorId?: string | null;
    allowClawbackAdvance?: boolean;
  }
): Promise<{
  refund: MarketplaceRefundSummaryRecord;
  obligation: SettlementObligationRecord;
  idempotentReplay: boolean;
}> {
  if (!UUID_REGEX.test(params.orderId)) {
    throw new SettlementDomainError('INVALID_ORDER_ID', 400, 'Valid order UUID is required.');
  }
  const reason = typeof params.reason === 'string' ? params.reason.trim().slice(0, 300) : '';
  if (reason.length < 3) {
    throw new SettlementDomainError('INVALID_INPUT', 400, 'Refund reason must be at least 3 characters.');
  }
  const providerEnv: ProviderEnv = config.razorpayMode === 'live' ? 'live' : 'test';
  const idempotencyKey =
    typeof params.idempotencyKey === 'string' && params.idempotencyKey.trim().length >= 8
      ? params.idempotencyKey.trim().slice(0, 120)
      : `ref_${crypto.createHash('sha256').update(`${params.orderId}:${reason}:${params.amountMinor ?? 'full'}`).digest('hex').slice(0, 24)}`;

  if (!razorpayClient.isConfigured() || !razorpayClient.createPaymentRefund) {
    throw new SettlementDomainError('PROVIDER_NOT_CONFIGURED', 503, 'Razorpay client unavailable for refunds.');
  }

  const prep = await withPgTransaction(pool, async (client) => {
    const oblRes = await client.query(
      `SELECT * FROM marketplace_settlement_obligations
       WHERE order_id = $1 AND provider_env = $2
       FOR UPDATE`,
      [params.orderId, providerEnv]
    );
    if (oblRes.rows.length === 0) {
      throw new SettlementDomainError(
        'OBLIGATION_NOT_FOUND',
        404,
        'No captured settlement obligation exists for this order.'
      );
    }
    const obl = oblRes.rows[0];

    const existingRefRes = await client.query(
      `SELECT * FROM marketplace_refunds
       WHERE order_id = $1 AND idempotency_key = $2
       LIMIT 1`,
      [params.orderId, idempotencyKey]
    );
    if (existingRefRes.rows[0]) {
      return {
        replay: true as const,
        refund: mapRefundRow(existingRefRes.rows[0]),
        obligation: mapObligationRow(obl)
      };
    }

    const activePendingRes = await client.query(
      `SELECT id FROM marketplace_refunds
       WHERE order_id = $1 AND refund_status IN ('PENDING', 'RECONCILIATION_REQUIRED')
       LIMIT 1`,
      [params.orderId]
    );
    if (activePendingRes.rows.length > 0) {
      throw new SettlementDomainError(
        'REFUND_ALREADY_IN_PROGRESS',
        409,
        'Another refund or reconciliation is already in progress for this order.'
      );
    }

    const maxRefundable = Number(obl.gross_amount_minor) - Number(obl.refunded_amount_minor);
    const refundAmountMinor = params.amountMinor !== undefined ? Number(params.amountMinor) : maxRefundable;
    if (!Number.isSafeInteger(refundAmountMinor) || refundAmountMinor <= 0 || refundAmountMinor > maxRefundable) {
      throw new SettlementDomainError(
        'INVALID_REFUND_AMOUNT',
        400,
        `Refund amount must be between 1 and remaining captured balance (${maxRefundable} paise).`
      );
    }

    const activeTransferRes = await client.query(
      `SELECT * FROM marketplace_transfer_attempts
       WHERE obligation_id = $1 AND status IN ('PROCESSED', 'PARTIALLY_REVERSED')
       ORDER BY created_at DESC LIMIT 1`,
      [String(obl.id)]
    );
    const activeTransfer = activeTransferRes.rows[0] || null;

    const unreversedTransferred = Math.max(
      0,
      Number(obl.transferred_amount_minor) - Number(obl.reversed_amount_minor)
    );
    const reversalAmountNeeded = activeTransfer ? Math.min(refundAmountMinor, unreversedTransferred) : 0;

    const refIns = await client.query(
      `INSERT INTO marketplace_refunds
         (order_id, obligation_id, merchant_id, provider_env, idempotency_key,
          razorpay_payment_id, amount_minor, currency, reason, refund_status,
          reversal_required, reversal_status, reversal_amount_minor,
          initiated_by_actor_type, initiated_by_actor_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'INR', $8, 'PENDING', $9, $10, $11, $12, $13)
       RETURNING *`,
      [
        params.orderId,
        String(obl.id),
        String(obl.merchant_id),
        providerEnv,
        idempotencyKey,
        String(obl.razorpay_payment_id),
        refundAmountMinor,
        reason,
        reversalAmountNeeded > 0,
        reversalAmountNeeded > 0 ? 'PENDING' : 'NOT_REQUIRED',
        reversalAmountNeeded,
        params.actorType,
        params.actorId ?? null
      ]
    );
    const refundRow = refIns.rows[0];

    await appendLedgerEntry(client, {
      providerEnv,
      merchantId: String(obl.merchant_id),
      orderId: params.orderId,
      obligationId: String(obl.id),
      refundId: String(refundRow.id),
      entryType: 'REFUND_INITIATED',
      direction: 'INFO',
      amountMinor: refundAmountMinor,
      referenceCode: idempotencyKey,
      notes: reason
    });

    return {
      replay: false as const,
      refundId: String(refundRow.id),
      obligationId: String(obl.id),
      merchantId: String(obl.merchant_id),
      grossAmountMinor: Number(obl.gross_amount_minor),
      priorRefundedMinor: Number(obl.refunded_amount_minor),
      priorReversedMinor: Number(obl.reversed_amount_minor),
      transferredAmountMinor: Number(obl.transferred_amount_minor),
      razorpayPaymentId: String(obl.razorpay_payment_id),
      refundAmountMinor,
      reversalRequired: reversalAmountNeeded > 0,
      reversalAmountNeeded,
      transferAttemptId: activeTransfer ? String(activeTransfer.id) : null,
      razorpayTransferId: activeTransfer?.razorpay_transfer_id ? String(activeTransfer.razorpay_transfer_id) : null
    };
  });

  if (prep.replay) {
    return { refund: prep.refund, obligation: prep.obligation, idempotentReplay: true };
  }

  let reversalResult: RazorpayTransferReversalEntity | null = null;
  let reversalClawbackRequired = false;
  let reversalFailureErr: SettlementDomainError | null = null;

  // Step 1 (if already transferred): Attempt transfer reversal first
  if (prep.reversalRequired && prep.razorpayTransferId && razorpayClient.createTransferReversal) {
    try {
      reversalResult = await razorpayClient.createTransferReversal(prep.razorpayTransferId, {
        amount: prep.reversalAmountNeeded,
        notes: {
          streetverse_order_id: params.orderId,
          streetverse_refund_id: prep.refundId
        }
      });
    } catch (err) {
      const mapped = mapProviderErrorToSettlement(err);
      const isInsufficientBalance =
        mapped.code === 'PROVIDER_BAD_REQUEST' && /insufficient|balance|reversal/i.test(mapped.message);
      if (isInsufficientBalance && params.allowClawbackAdvance) {
        reversalClawbackRequired = true;
        reversalFailureErr = mapped;
      } else if (mapped.code === 'PROVIDER_TIMEOUT' || mapped.code === 'PROVIDER_UNAVAILABLE') {
        await markRefundReconciliation(pool, prep, mapped.code, mapped.message);
        throw mapped;
      } else {
        await markRefundFailed(pool, prep, mapped.code, mapped.message, true);
        if (isInsufficientBalance) {
          throw new SettlementDomainError(
            'INSUFFICIENT_SELLER_BALANCE_FOR_REVERSAL',
            409,
            'Seller Route linked account lacks sufficient balance for transfer reversal.'
          );
        }
        throw mapped;
      }
    }
  }

  // Step 2: Execute buyer payment refund
  let refundEntity: RazorpayRefundEntity | null = null;
  try {
    refundEntity = await razorpayClient.createPaymentRefund!(prep.razorpayPaymentId, {
      amount: prep.refundAmountMinor,
      receipt: prep.refundId,
      notes: {
        streetverse_order_id: params.orderId,
        streetverse_refund_id: prep.refundId,
        reason
      }
    });
  } catch (err) {
    const mapped = mapProviderErrorToSettlement(err);
    if (mapped.code === 'PROVIDER_TIMEOUT' || mapped.code === 'PROVIDER_UNAVAILABLE' || reversalResult) {
      await markRefundReconciliation(
        pool,
        prep,
        mapped.code,
        reversalResult
          ? `Transfer reversed (${reversalResult.id}), but buyer refund call failed/ambiguous: ${mapped.message}`
          : mapped.message
      );
      throw mapped;
    }
    await markRefundFailed(pool, prep, mapped.code, mapped.message, false);
    throw mapped;
  }

  // Step 3 TX: Persist processed refund, reversal & updated settlement status cleanly
  return withPgTransaction(pool, async (client) => {
    const oblRes = await client.query(
      `SELECT * FROM marketplace_settlement_obligations WHERE id = $1 FOR UPDATE`,
      [prep.obligationId]
    );
    const obl = oblRes.rows[0];
    const newRefunded = Number(obl.refunded_amount_minor) + prep.refundAmountMinor;
    const newReversed = Number(obl.reversed_amount_minor) + (reversalResult ? prep.reversalAmountNeeded : 0);

    const nextSettlementStatus: SettlementStatus = reversalClawbackRequired
      ? 'CLAWBACK_REQUIRED'
      : newRefunded >= Number(obl.gross_amount_minor)
        ? prep.transferredAmountMinor > 0
          ? 'REFUNDED_AND_REVERSED'
          : 'REFUNDED_BEFORE_TRANSFER'
        : 'PARTIALLY_REFUNDED';

    const refStatus: MarketplaceRefundStatus =
      String(refundEntity?.status || '').toLowerCase() === 'processed' ? 'PROCESSED' : 'PENDING';
    const revStatus: MarketplaceReversalStatus = !prep.reversalRequired
      ? 'NOT_REQUIRED'
      : reversalClawbackRequired
        ? 'CLAWBACK_REQUIRED'
        : 'PROCESSED';

    const refUpd = await client.query(
      `UPDATE marketplace_refunds
       SET razorpay_refund_id = $1,
           refund_status = $2,
           reversal_status = $3,
           razorpay_reversal_id = $4,
           provider_payload_summary = $5::jsonb,
           failure_code = $6,
           failure_reason = $7,
           processed_at = COALESCE($8, processed_at),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $9
       RETURNING *`,
      [
        refundEntity!.id,
        refStatus,
        revStatus,
        reversalResult?.id ?? null,
        JSON.stringify(scrubRazorpayPayload({ refund: refundEntity, reversal: reversalResult })),
        reversalFailureErr?.code ?? null,
        reversalFailureErr?.message ?? null,
        refStatus === 'PROCESSED' ? new Date() : null,
        prep.refundId
      ]
    );

    if (reversalResult && prep.transferAttemptId) {
      const fullyReversed = newReversed >= Number(obl.transferred_amount_minor);
      await client.query(
        `UPDATE marketplace_transfer_attempts
         SET status = $1, updated_at = CURRENT_TIMESTAMP
         WHERE id = $2`,
        [fullyReversed ? 'REVERSED' : 'PARTIALLY_REVERSED', prep.transferAttemptId]
      );
    }

    const oblUpd = await client.query(
      `UPDATE marketplace_settlement_obligations
       SET refunded_amount_minor = $1,
           reversed_amount_minor = $2,
           settlement_status = $3,
           last_error = $4,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $5
       RETURNING *`,
      [
        newRefunded,
        newReversed,
        nextSettlementStatus,
        reversalClawbackRequired ? 'Buyer refunded via platform balance; seller linked-account clawback required.' : null,
        prep.obligationId
      ]
    );

    await appendLedgerEntry(client, {
      providerEnv,
      merchantId: prep.merchantId,
      orderId: params.orderId,
      obligationId: prep.obligationId,
      transferAttemptId: prep.transferAttemptId,
      refundId: prep.refundId,
      entryType: 'REFUND_PROCESSED',
      direction: 'DEBIT',
      amountMinor: prep.refundAmountMinor,
      referenceCode: refundEntity!.id,
      notes: `Buyer refund processed (${refStatus}).`
    });

    if (reversalResult) {
      await appendLedgerEntry(client, {
        providerEnv,
        merchantId: prep.merchantId,
        orderId: params.orderId,
        obligationId: prep.obligationId,
        transferAttemptId: prep.transferAttemptId,
        refundId: prep.refundId,
        entryType: 'TRANSFER_REVERSED',
        direction: 'CREDIT',
        amountMinor: prep.reversalAmountNeeded,
        referenceCode: reversalResult.id,
        notes: 'Seller transfer reversed for buyer refund.'
      });
    } else if (reversalClawbackRequired) {
      await appendLedgerEntry(client, {
        providerEnv,
        merchantId: prep.merchantId,
        orderId: params.orderId,
        obligationId: prep.obligationId,
        transferAttemptId: prep.transferAttemptId,
        refundId: prep.refundId,
        entryType: 'CLAWBACK_REQUIRED',
        direction: 'INFO',
        amountMinor: prep.reversalAmountNeeded,
        referenceCode: refundEntity!.id,
        notes: 'Seller account lacked balance during refund reversal; manual clawback required.'
      });
    }

    return {
      refund: mapRefundRow(refUpd.rows[0]),
      obligation: mapObligationRow(oblUpd.rows[0]),
      idempotentReplay: false
    };
  });
}

async function markRefundFailed(
  pool: StrictPgPool,
  prep: {
    refundId: string;
    obligationId: string;
    merchantId: string;
    refundAmountMinor: number;
    orderId?: string;
    transferAttemptId: string | null;
  },
  code: string,
  message: string,
  reversalFailed: boolean
) {
  await withPgTransaction(pool, async (client) => {
    const res = await client.query(
      `UPDATE marketplace_refunds
       SET refund_status = 'FAILED',
           reversal_status = CASE WHEN $1 THEN 'FAILED' ELSE reversal_status END,
           failure_code = $2,
           failure_reason = $3,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $4
       RETURNING order_id, provider_env`,
      [reversalFailed, code, message, prep.refundId]
    );
    const row = res.rows[0];
    if (row) {
      await appendLedgerEntry(client, {
        providerEnv: row.provider_env as ProviderEnv,
        merchantId: prep.merchantId,
        orderId: String(row.order_id),
        obligationId: prep.obligationId,
        transferAttemptId: prep.transferAttemptId,
        refundId: prep.refundId,
        entryType: reversalFailed ? 'TRANSFER_REVERSAL_FAILED' : 'REFUND_FAILED',
        direction: 'INFO',
        amountMinor: prep.refundAmountMinor,
        referenceCode: code,
        notes: message
      });
    }
  });
}

async function markRefundReconciliation(
  pool: StrictPgPool,
  prep: {
    refundId: string;
    obligationId: string;
    merchantId: string;
    refundAmountMinor: number;
    transferAttemptId: string | null;
  },
  code: string,
  message: string
) {
  await withPgTransaction(pool, async (client) => {
    const res = await client.query(
      `UPDATE marketplace_refunds
       SET refund_status = 'RECONCILIATION_REQUIRED',
           reversal_status = CASE WHEN reversal_required THEN 'RECONCILIATION_REQUIRED' ELSE reversal_status END,
           failure_code = $1,
           failure_reason = $2,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $3
       RETURNING order_id, provider_env`,
      [code, message, prep.refundId]
    );
    await client.query(
      `UPDATE marketplace_settlement_obligations
       SET settlement_status = 'RECONCILIATION_REQUIRED',
           last_error = $1,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [message, prep.obligationId]
    );
    const row = res.rows[0];
    if (row) {
      await appendLedgerEntry(client, {
        providerEnv: row.provider_env as ProviderEnv,
        merchantId: prep.merchantId,
        orderId: String(row.order_id),
        obligationId: prep.obligationId,
        transferAttemptId: prep.transferAttemptId,
        refundId: prep.refundId,
        entryType: 'RECONCILIATION_FLAGGED',
        direction: 'INFO',
        amountMinor: prep.refundAmountMinor,
        referenceCode: code,
        notes: message
      });
    }
  });
}

export async function getOrderRefundSummaries(
  pool: StrictPgPool,
  orderId: string,
  providerEnv: ProviderEnv
): Promise<{
  totalRefundedMinor: number;
  refunds: MarketplaceRefundSummaryRecord[];
}> {
  const tblCheck = await pool.query(`SELECT to_regclass('public.marketplace_refunds') AS tbl`);
  if (!tblCheck.rows[0]?.tbl) {
    return { totalRefundedMinor: 0, refunds: [] };
  }
  const res = await pool.query(
    `SELECT * FROM marketplace_refunds
     WHERE order_id = $1 AND provider_env = $2
       AND refund_status IN ('PENDING', 'PROCESSED', 'RECONCILIATION_REQUIRED')
     ORDER BY created_at DESC, id DESC`,
    [orderId, providerEnv]
  );
  const refunds = res.rows.map(mapRefundRow);
  const totalRefundedMinor = refunds
    .filter((r) => r.refundStatus === 'PROCESSED' || r.refundStatus === 'PENDING')
    .reduce((acc, r) => acc + r.amountMinor, 0);
  return { totalRefundedMinor, refunds };
}

// ===========================================================================
// Route Webhook Receiver & Durable Processing Worker
// ===========================================================================

const KNOWN_ROUTE_WEBHOOK_EVENTS = new Set([
  'transfer.processed',
  'transfer.failed',
  'transfer.reversed',
  'settlement.processed',
  'refund.created',
  'refund.processed',
  'refund.failed',
  'product.route.under_review',
  'product.route.needs_clarification',
  'product.route.activated',
  'account.under_review',
  'account.needs_clarification',
  'account.activated',
  'account.updated',
  'account.suspended'
]);

export async function ingestRazorpayRouteWebhook(
  pool: StrictPgPool,
  config: Pick<GatewayConfig, 'razorpayMode' | 'razorpayRouteWebhookSecret'>,
  params: {
    rawBody: Buffer;
    signatureHeader: string | string[] | undefined;
    eventIdHeader?: string | string[] | undefined;
  }
): Promise<{ accepted: true; deduplicated: boolean; eventName: string }> {
  const sigResult = verifyRazorpayWebhookSignature({
    rawBody: params.rawBody,
    signatureHeader: params.signatureHeader,
    webhookSecret: config.razorpayRouteWebhookSecret
  });
  if (!sigResult.valid) {
    throw new SettlementDomainError('INVALID_WEBHOOK_SIGNATURE', 400, sigResult.reason);
  }

  let payload: any;
  try {
    payload = JSON.parse(params.rawBody.toString('utf8'));
  } catch {
    throw new SettlementDomainError('INVALID_WEBHOOK_PAYLOAD', 400, 'Malformed webhook JSON payload.');
  }

  const eventName = typeof payload?.event === 'string' ? payload.event.trim() : '';
  if (!eventName) {
    throw new SettlementDomainError('INVALID_WEBHOOK_PAYLOAD', 400, 'Missing webhook event name.');
  }

  const providerEnv: ProviderEnv = config.razorpayMode === 'live' ? 'live' : 'test';
  const rawEvHeader = Array.isArray(params.eventIdHeader) ? params.eventIdHeader[0] : params.eventIdHeader;
  const fallbackHash = crypto.createHash('sha256').update(params.rawBody).digest('hex').slice(0, 48);
  const razorpayEventId =
    (typeof rawEvHeader === 'string' && rawEvHeader.trim()) ||
    (typeof payload?.id === 'string' && payload.id.trim()) ||
    `hash_${fallbackHash}`;

  const transferEntity = payload?.payload?.transfer?.entity;
  const settlementEntity = payload?.payload?.settlement?.entity;
  const refundEntity = payload?.payload?.refund?.entity;
  const accountEntity = payload?.payload?.account?.entity;
  const productEntity = payload?.payload?.product?.entity;

  const entityId =
    transferEntity?.id || settlementEntity?.id || refundEntity?.id || productEntity?.id || accountEntity?.id || null;
  const entityAccountId =
    accountEntity?.id || transferEntity?.recipient || productEntity?.account_id || null;

  const eventCreatedAt =
    typeof payload?.created_at === 'number' && Number.isFinite(payload.created_at)
      ? Math.trunc(payload.created_at)
      : null;

  const scrubbed = scrubRazorpayPayload(payload);

  const insertRes = await pool.query(
    `INSERT INTO route_webhook_events
       (provider_env, razorpay_event_id, event_name, entity_id, entity_account_id,
        event_created_at, verified_payload, signature_verified, processing_status)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, true, 'PENDING')
     ON CONFLICT (provider_env, razorpay_event_id) DO NOTHING
     RETURNING id`,
    [
      providerEnv,
      razorpayEventId.slice(0, 120),
      eventName.slice(0, 80),
      entityId ? String(entityId).slice(0, 80) : null,
      entityAccountId ? String(entityAccountId).slice(0, 80) : null,
      eventCreatedAt,
      JSON.stringify(scrubbed)
    ]
  );

  return {
    accepted: true,
    deduplicated: insertRes.rows.length === 0,
    eventName
  };
}

export async function processRouteWebhookBatch(
  pool: StrictPgPool,
  options: { workerId?: string; batchSize?: number; leaseDurationMs?: number } = {}
): Promise<{
  claimedCount: number;
  processedCount: number;
  ignoredUnknownCount: number;
  retryingCount: number;
  terminalFailedCount: number;
}> {
  const workerId = options.workerId || `route-wh-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const batchSize = Math.max(1, Math.min(100, options.batchSize ?? 20));
  const leaseDurationMs = Math.max(1000, options.leaseDurationMs ?? 30000);

  const claimed = await withPgTransaction(pool, async (client) => {
    const sel = await client.query(
      `SELECT id FROM route_webhook_events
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
      `UPDATE route_webhook_events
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

  const stats = {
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
      if (!KNOWN_ROUTE_WEBHOOK_EVENTS.has(eventName)) {
        await pool.query(
          `UPDATE route_webhook_events
           SET processing_status = 'IGNORED_UNKNOWN',
               locked_by = NULL,
               lease_expires_at = NULL,
               processed_at = CURRENT_TIMESTAMP,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $1 AND locked_by = $2`,
          [webhookId, workerId]
        );
        stats.ignoredUnknownCount++;
        continue;
      }

      const payload = row.verified_payload || {};
      await withPgTransaction(pool, async (client) => {
        if (eventName.startsWith('account.') || eventName.startsWith('product.route.')) {
          const accountObj = payload?.payload?.account?.entity as RazorpayLinkedAccountEntity | undefined;
          const productObj = payload?.payload?.product?.entity as RazorpayRouteProductEntity | undefined;
          const acctId = accountObj?.id || row.entity_account_id;
          if (acctId) {
            const mapped = mapRazorpayRouteAccountStatus({
              account: accountObj || (eventName === 'account.under_review' ? { status: 'created' } : undefined),
              product:
                productObj ||
                (eventName === 'product.route.activated' || eventName === 'account.activated'
                  ? { activation_status: 'activated' }
                  : eventName === 'product.route.under_review' || eventName === 'account.under_review'
                    ? { activation_status: 'under_review' }
                    : eventName === 'product.route.needs_clarification'
                      ? { activation_status: 'needs_clarification' }
                      : eventName === 'account.suspended'
                        ? { activation_status: 'suspended' }
                        : undefined)
            });
            const acctUpd = await client.query(
              `UPDATE seller_payout_accounts
               SET onboarding_status = $1,
                   activation_status = $2,
                   verification_source = 'RAZORPAY_WEBHOOK',
                   clarification_reason = COALESCE($3, clarification_reason),
                   last_synced_at = CURRENT_TIMESTAMP,
                   updated_at = CURRENT_TIMESTAMP
               WHERE provider_env = $4 AND razorpay_account_id = $5
               RETURNING merchant_id`,
              [
                mapped.onboardingStatus,
                mapped.activationStatus,
                mapped.clarificationReason,
                providerEnv,
                String(acctId)
              ]
            );
            if (
              acctUpd.rows[0] &&
              mapped.onboardingStatus === 'ACTIVATED' &&
              mapped.activationStatus === 'ACTIVATED'
            ) {
              await client.query(
                `UPDATE marketplace_settlement_obligations o
                 SET settlement_status = 'ELIGIBLE',
                     eligible_at = COALESCE(eligible_at, CURRENT_TIMESTAMP),
                     updated_at = CURRENT_TIMESTAMP
                 FROM buyer_orders bo
                 WHERE o.order_id = bo.id
                   AND o.merchant_id = $1
                   AND o.provider_env = $2
                   AND o.settlement_status = 'PENDING_ELIGIBILITY'
                   AND bo.status = 'ACCEPTED'
                   AND bo.payment_status = 'COMPLETED'`,
                [String(acctUpd.rows[0].merchant_id), providerEnv]
              );
            }
          }
        } else if (eventName.startsWith('transfer.')) {
          const tEntity = payload?.payload?.transfer?.entity as RazorpayTransferEntity | undefined;
          const rzpTransferId = tEntity?.id || row.entity_id;
          if (rzpTransferId) {
            const trRes = await client.query(
              `SELECT * FROM marketplace_transfer_attempts
               WHERE provider_env = $1 AND razorpay_transfer_id = $2
               FOR UPDATE`,
              [providerEnv, String(rzpTransferId)]
            );
            if (trRes.rows[0]) {
              const tr = trRes.rows[0];
              if (eventName === 'transfer.processed') {
                const rawSettleStatus = String(tEntity?.settlement_status || 'pending').toLowerCase();
                const mappedRecipStatus: RecipientSettlementStatus =
                  rawSettleStatus === 'settled' ? 'SETTLED' : rawSettleStatus === 'on_hold' ? 'ON_HOLD' : 'PENDING';
                const recipSettleId = tEntity?.recipient_settlement_id ? String(tEntity.recipient_settlement_id) : null;
                const prevStatus = String(tr.status);
                await client.query(
                  `UPDATE marketplace_transfer_attempts
                   SET status = 'PROCESSED',
                       settlement_status_provider = $1,
                       recipient_settlement_id = COALESCE($2, recipient_settlement_id),
                       processed_at = COALESCE(processed_at, CURRENT_TIMESTAMP),
                       updated_at = CURRENT_TIMESTAMP
                   WHERE id = $3 AND status IN ('CREATED', 'PENDING', 'RECONCILIATION_REQUIRED', 'PROCESSED')`,
                  [rawSettleStatus, recipSettleId, String(tr.id)]
                );
                await client.query(
                  `UPDATE marketplace_settlement_obligations
                   SET transferred_amount_minor = GREATEST(transferred_amount_minor, $1),
                       recipient_settlement_status = $2,
                       recipient_settlement_id = COALESCE($3, recipient_settlement_id),
                       settlement_status = CASE WHEN settlement_status IN ('PENDING_ELIGIBILITY','ELIGIBLE','TRANSFER_PENDING','RECONCILIATION_REQUIRED') THEN 'TRANSFERRED' ELSE settlement_status END,
                       settled_at = COALESCE(settled_at, CURRENT_TIMESTAMP),
                       updated_at = CURRENT_TIMESTAMP
                   WHERE id = $4`,
                  [Number(tr.amount_minor), mappedRecipStatus, recipSettleId, String(tr.obligation_id)]
                );
                if (prevStatus !== 'PROCESSED') {
                  await appendLedgerEntry(client, {
                    providerEnv,
                    merchantId: String(tr.merchant_id),
                    orderId: String(tr.order_id),
                    obligationId: String(tr.obligation_id),
                    transferAttemptId: String(tr.id),
                    entryType: 'TRANSFER_PROCESSED',
                    direction: 'DEBIT',
                    amountMinor: Number(tr.amount_minor),
                    referenceCode: String(rzpTransferId),
                    notes: 'Transfer processed webhook received from Razorpay Route.'
                  });
                }
              } else if (eventName === 'transfer.reversed') {
                const reversedMinor = Number.isFinite(Number(tEntity?.amount_reversed))
                  ? Math.min(Number(tr.amount_minor), Math.max(0, Math.trunc(Number(tEntity?.amount_reversed))))
                  : Number(tr.amount_minor);
                const fullyReversed = reversedMinor >= Number(tr.amount_minor);
                await client.query(
                  `UPDATE marketplace_transfer_attempts
                   SET status = $1,
                       updated_at = CURRENT_TIMESTAMP
                   WHERE id = $2`,
                  [fullyReversed ? 'REVERSED' : 'PARTIALLY_REVERSED', String(tr.id)]
                );
                await client.query(
                  `UPDATE marketplace_settlement_obligations
                   SET reversed_amount_minor = GREATEST(reversed_amount_minor, LEAST(transferred_amount_minor, $1)),
                       settlement_status = CASE WHEN refunded_amount_minor >= gross_amount_minor AND $1 >= transferred_amount_minor THEN 'REFUNDED_AND_REVERSED' ELSE settlement_status END,
                       updated_at = CURRENT_TIMESTAMP
                   WHERE id = $2`,
                  [reversedMinor, String(tr.obligation_id)]
                );
                await appendLedgerEntry(client, {
                  providerEnv,
                  merchantId: String(tr.merchant_id),
                  orderId: String(tr.order_id),
                  obligationId: String(tr.obligation_id),
                  transferAttemptId: String(tr.id),
                  entryType: 'TRANSFER_REVERSED',
                  direction: 'CREDIT',
                  amountMinor: reversedMinor,
                  referenceCode: String(rzpTransferId),
                  notes: 'Transfer reversed webhook processed from Razorpay Route.'
                });
              } else if (eventName === 'transfer.failed') {
                await client.query(
                  `UPDATE marketplace_transfer_attempts
                   SET status = 'FAILED',
                       failure_reason = $1,
                       updated_at = CURRENT_TIMESTAMP
                   WHERE id = $2`,
                  [tEntity?.error?.description || 'Transfer failed via webhook.', String(tr.id)]
                );
                await client.query(
                  `UPDATE marketplace_settlement_obligations
                   SET settlement_status = 'ELIGIBLE', last_error = $1, updated_at = CURRENT_TIMESTAMP
                   WHERE id = $2 AND settlement_status = 'TRANSFER_PENDING'`,
                  [tEntity?.error?.description || 'Transfer failed via webhook.', String(tr.obligation_id)]
                );
              }
            }
          }
        } else if (eventName === 'settlement.processed') {
          const sEntity = payload?.payload?.settlement?.entity;
          const setlId = sEntity?.id ? String(sEntity.id) : row.entity_id ? String(row.entity_id) : null;
          if (setlId) {
            const matchedObs = await client.query(
              `UPDATE marketplace_settlement_obligations
               SET recipient_settlement_status = 'SETTLED',
                   recipient_settlement_id = $1,
                   updated_at = CURRENT_TIMESTAMP
               WHERE provider_env = $2 AND recipient_settlement_id = $1 AND recipient_settlement_status <> 'SETTLED'
               RETURNING id, merchant_id, order_id, transferred_amount_minor`,
              [setlId, providerEnv]
            );
            for (const mo of matchedObs.rows) {
              await appendLedgerEntry(client, {
                providerEnv,
                merchantId: String(mo.merchant_id),
                orderId: String(mo.order_id),
                obligationId: String(mo.id),
                entryType: 'TRANSFER_BANK_SETTLED',
                direction: 'INFO',
                amountMinor: Number(mo.transferred_amount_minor),
                referenceCode: setlId,
                notes: 'Settlement processed webhook confirmed bank settlement.'
              });
            }
          }
        } else if (eventName.startsWith('refund.')) {
          const rEntity = payload?.payload?.refund?.entity as RazorpayRefundEntity | undefined;
          const rzpRefundId = rEntity?.id || row.entity_id;
          if (rzpRefundId) {
            const rfRes = await client.query(
              `SELECT * FROM marketplace_refunds
               WHERE provider_env = $1 AND razorpay_refund_id = $2
               FOR UPDATE`,
              [providerEnv, String(rzpRefundId)]
            );
            if (rfRes.rows[0]) {
              const rf = rfRes.rows[0];
              if (eventName === 'refund.processed') {
                await client.query(
                  `UPDATE marketplace_refunds
                   SET refund_status = 'PROCESSED',
                       processed_at = COALESCE(processed_at, CURRENT_TIMESTAMP),
                       updated_at = CURRENT_TIMESTAMP
                   WHERE id = $1`,
                  [String(rf.id)]
                );
              } else if (eventName === 'refund.failed') {
                const prevRefundStatus = String(rf.refund_status);
                await client.query(
                  `UPDATE marketplace_refunds
                   SET refund_status = 'FAILED',
                       failure_reason = 'Refund failed at provider.',
                       updated_at = CURRENT_TIMESTAMP
                   WHERE id = $1`,
                  [String(rf.id)]
                );
                if (prevRefundStatus === 'PENDING' || prevRefundStatus === 'PROCESSED') {
                  await client.query(
                    `UPDATE marketplace_settlement_obligations
                     SET refunded_amount_minor = GREATEST(0, refunded_amount_minor - $1),
                         last_error = 'Refund webhook reported failure; obligation balance restored for review.',
                         updated_at = CURRENT_TIMESTAMP
                     WHERE id = $2`,
                    [Number(rf.amount_minor), String(rf.obligation_id)]
                  );
                  await appendLedgerEntry(client, {
                    providerEnv,
                    merchantId: String(rf.merchant_id),
                    orderId: String(rf.order_id),
                    obligationId: String(rf.obligation_id),
                    refundId: String(rf.id),
                    entryType: 'REFUND_FAILED',
                    direction: 'INFO',
                    amountMinor: Number(rf.amount_minor),
                    referenceCode: String(rzpRefundId),
                    notes: 'Razorpay refund.failed webhook reverted pending refund balance.'
                  });
                }
              }
            }
          }
        }

        await client.query(
          `UPDATE route_webhook_events
           SET processing_status = 'PROCESSED',
               locked_by = NULL,
               lease_expires_at = NULL,
               processed_at = CURRENT_TIMESTAMP,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $1`,
          [webhookId]
        );
      });

      stats.processedCount++;
    } catch (err) {
      const msg = sanitizeErrorForLog(err);
      const isTerminal = attempts >= maxAttempts;
      await pool.query(
        `UPDATE route_webhook_events
         SET processing_status = $1,
             locked_by = NULL,
             lease_expires_at = NULL,
             next_attempt_at = CURRENT_TIMESTAMP + ($2::bigint * INTERVAL '1 millisecond'),
             last_error = $3,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $4`,
        [isTerminal ? 'TERMINAL_FAILED' : 'RETRYING', Math.min(60000, 2000 * 2 ** attempts), msg, webhookId]
      );
      if (isTerminal) {
        stats.terminalFailedCount++;
      } else {
        stats.retryingCount++;
      }
    }
  }

  return stats;
}

export interface RouteWebhookWorker {
  start(): void;
  stop(): Promise<void>;
  runOnce(): ReturnType<typeof processRouteWebhookBatch>;
}

export function createRouteWebhookWorker(
  pool: StrictPgPool,
  options: { enabled?: boolean; pollIntervalMs?: number; batchSize?: number; leaseDurationMs?: number } = {}
): RouteWebhookWorker {
  const enabled = Boolean(options.enabled);
  const pollMs = Math.max(1000, options.pollIntervalMs ?? 5000);
  let timer: NodeJS.Timeout | null = null;
  let running = false;

  async function runOnce() {
    if (running) {
      return {
        claimedCount: 0,
        processedCount: 0,
        ignoredUnknownCount: 0,
        retryingCount: 0,
        terminalFailedCount: 0
      };
    }
    running = true;
    try {
      return await processRouteWebhookBatch(pool, {
        batchSize: options.batchSize,
        leaseDurationMs: options.leaseDurationMs
      });
    } finally {
      running = false;
    }
  }

  return {
    start() {
      if (!enabled || timer) return;
      timer = setInterval(() => {
        void runOnce().catch((err) => {
          console.error('[RouteWebhookWorker] batch error:', sanitizeErrorForLog(err));
        });
      }, pollMs);
      if (typeof timer.unref === 'function') timer.unref();
    },
    async stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
    runOnce
  };
}

// ===========================================================================
// Admin Finance Overview & Reconciliation Queue Queries
// ===========================================================================

export async function getAdminFinanceOverview(
  pool: StrictPgPool,
  config: Pick<
    GatewayConfig,
    'razorpayMode' | 'razorpayKeyId' | 'razorpayKeySecret' | 'razorpayRouteEnabled' | 'razorpayRouteLinkedAccountApiEnabled' | 'platformCommissionEnabled' | 'platformCommissionBps' | 'subscriptionEnforcementEnabled'
  >,
  params: { status?: string; limit?: number } = {}
): Promise<{
  providerEnv: ProviderEnv;
  routeEnabled: boolean;
  linkedAccountApiEnabled: boolean;
  providerConfigured: boolean;
  subscriptionEnforcementEnabled: boolean;
  commissionPolicy: { enabled: boolean; bps: number; status: CommissionStatus };
  subscriptionsSummary: {
    activeCount: number;
    awaitingAuthCount: number;
    attentionRequiredCount: number;
    haltedCount: number;
  };
  paymentsAndSettlementSummary: {
    capturedOrdersCount: number;
    grossCapturedMinor: number;
    commissionMinor: number;
    sellerPayableMinor: number;
    transferredMinor: number;
    pendingSettlementMinor: number;
    refundedMinor: number;
    reversedMinor: number;
    reconciliationCount: number;
    clawbackCount: number;
  };
  sellerAccounts: Array<{
    merchantId: string;
    businessName: string;
    streetverseIsVerified: boolean;
    payoutAccount: SellerPayoutAccountRecord | null;
  }>;
  obligations: SettlementObligationRecord[];
  refunds: MarketplaceRefundSummaryRecord[];
  recentLedger: FinancialLedgerEntryRecord[];
}> {
  const providerEnv: ProviderEnv = config.razorpayMode === 'live' ? 'live' : 'test';
  let providerConfigured = false;
  try {
    resolveRazorpayCredentials(config);
    providerConfigured = true;
  } catch {
    providerConfigured = false;
  }

  const limit = Math.max(1, Math.min(100, Number(params.limit || 40)));
  const statusFilter = typeof params.status === 'string' && params.status.trim() ? params.status.trim() : null;

  const [subAggRes, payAggRes, accountsRes, obligationsRes, refundsRes, ledgerRes] = await Promise.all([
    pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE local_status = 'ACTIVE')::int AS active_count,
         COUNT(*) FILTER (WHERE local_status IN ('AWAITING_AUTHORISATION', 'AUTHORISED_PENDING_ACTIVATION'))::int AS awaiting_count,
         COUNT(*) FILTER (WHERE local_status = 'PAYMENT_ATTENTION_REQUIRED')::int AS attention_count,
         COUNT(*) FILTER (WHERE local_status = 'HALTED')::int AS halted_count
       FROM store_subscriptions
       WHERE provider_env = $1`,
      [providerEnv]
    ),
    pool.query(
      `SELECT
         COUNT(*)::int AS captured_orders_count,
         COALESCE(SUM(gross_amount_minor), 0)::bigint AS gross_captured_minor,
         COALESCE(SUM(platform_commission_minor), 0)::bigint AS commission_minor,
         COALESCE(SUM(seller_payable_minor), 0)::bigint AS seller_payable_minor,
         COALESCE(SUM(transferred_amount_minor), 0)::bigint AS transferred_minor,
         COALESCE(SUM(GREATEST(0, seller_payable_minor - refunded_amount_minor - transferred_amount_minor)), 0)::bigint AS pending_settlement_minor,
         COALESCE(SUM(refunded_amount_minor), 0)::bigint AS refunded_minor,
         COALESCE(SUM(reversed_amount_minor), 0)::bigint AS reversed_minor,
         COUNT(*) FILTER (WHERE settlement_status = 'RECONCILIATION_REQUIRED')::int AS reconciliation_count,
         COUNT(*) FILTER (WHERE settlement_status = 'CLAWBACK_REQUIRED')::int AS clawback_count
       FROM marketplace_settlement_obligations
       WHERE provider_env = $1`,
      [providerEnv]
    ),
    pool.query(
      `SELECT m.id AS merchant_id, m.business_name, COALESCE(m.is_verified, false) AS is_verified,
              spa.*
       FROM merchants m
       LEFT JOIN seller_payout_accounts spa
         ON spa.merchant_id = m.id AND spa.provider = 'RAZORPAY' AND spa.provider_env = $1
       ORDER BY m.created_at DESC
       LIMIT 50`,
      [providerEnv]
    ),
    pool.query(
      `SELECT o.*, m.business_name AS merchant_name
       FROM marketplace_settlement_obligations o
       JOIN merchants m ON m.id = o.merchant_id
       WHERE o.provider_env = $1
         ${statusFilter ? 'AND o.settlement_status = $2' : ''}
       ORDER BY o.created_at DESC, o.id DESC
       LIMIT ${limit}`,
      statusFilter ? [providerEnv, statusFilter] : [providerEnv]
    ),
    pool.query(
      `SELECT * FROM marketplace_refunds
       WHERE provider_env = $1
       ORDER BY created_at DESC, id DESC
       LIMIT ${limit}`,
      [providerEnv]
    ),
    pool.query(
      `SELECT * FROM financial_ledger_entries
       WHERE provider_env = $1
       ORDER BY created_at DESC, id DESC
       LIMIT 60`,
      [providerEnv]
    )
  ]);

  const subAgg = subAggRes.rows[0] || {};
  const payAgg = payAggRes.rows[0] || {};
  const commissionEnabled = Boolean(config.platformCommissionEnabled);
  const bps = commissionEnabled ? Number(config.platformCommissionBps ?? 0) : 0;

  return {
    providerEnv,
    routeEnabled: Boolean(config.razorpayRouteEnabled),
    linkedAccountApiEnabled: Boolean(config.razorpayRouteLinkedAccountApiEnabled),
    providerConfigured,
    subscriptionEnforcementEnabled: Boolean(config.subscriptionEnforcementEnabled),
    commissionPolicy: {
      enabled: commissionEnabled,
      bps,
      status: !commissionEnabled ? 'UNCONFIGURED' : bps > 0 ? 'APPLIED' : 'DISABLED'
    },
    subscriptionsSummary: {
      activeCount: Number(subAgg.active_count || 0),
      awaitingAuthCount: Number(subAgg.awaiting_count || 0),
      attentionRequiredCount: Number(subAgg.attention_count || 0),
      haltedCount: Number(subAgg.halted_count || 0)
    },
    paymentsAndSettlementSummary: {
      capturedOrdersCount: Number(payAgg.captured_orders_count || 0),
      grossCapturedMinor: Number(payAgg.gross_captured_minor || 0),
      commissionMinor: Number(payAgg.commission_minor || 0),
      sellerPayableMinor: Number(payAgg.seller_payable_minor || 0),
      transferredMinor: Number(payAgg.transferred_minor || 0),
      pendingSettlementMinor: Number(payAgg.pending_settlement_minor || 0),
      refundedMinor: Number(payAgg.refunded_minor || 0),
      reversedMinor: Number(payAgg.reversed_minor || 0),
      reconciliationCount: Number(payAgg.reconciliation_count || 0),
      clawbackCount: Number(payAgg.clawback_count || 0)
    },
    sellerAccounts: accountsRes.rows.map((r: any) => ({
      merchantId: String(r.merchant_id),
      businessName: String(r.business_name),
      streetverseIsVerified: Boolean(r.is_verified),
      payoutAccount: r.id ? mapPayoutAccountRow(r) : null
    })),
    obligations: obligationsRes.rows.map(mapObligationRow),
    refunds: refundsRes.rows.map(mapRefundRow),
    recentLedger: ledgerRes.rows.map(mapLedgerRow)
  };
}
