import {
  AuthorizedSellerStore,
  isPlausibleJwtFormat,
  SellerRole
} from './sellerSession';
import { requestSellerJson, SellerApiCallResult } from './sellerOnboarding';

/**
 * Seller Owner Subscription Billing API Client (`apps/seller-web`).
 *
 * Security & Domain Invariants:
 * - Billing operations are OWNER-only. Staff attempting to access billing
 *   receives a 403 from the backend; this client also pre-checks.
 * - Never exposes Razorpay secret keys or any sensitive credential to the browser.
 * - `short_url` from Razorpay hosted page is returned as-is for the user to open.
 * - Subscription ACTIVE status is ONLY granted by the `subscription.activated` webhook,
 *   never by creation or by this client.
 * - Zero hardcoded plan prices; all pricing comes from the backend.
 */

export type SubscriptionBillingPeriod = 'MONTHLY' | 'YEARLY';
export type SubscriptionPlanStatus = 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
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

export type SubscriptionInvoiceStatus = 'CHARGED' | 'PAID' | 'FAILED' | 'PENDING';

export interface SellerBillingPlan {
  id: string;
  planCode: string;
  displayName: string;
  description: string | null;
  billingPeriod: SubscriptionBillingPeriod;
  intervalCount: number;
  priceMinor: number;
  currency: 'INR';
  providerEnv: ProviderEnv;
  status: SubscriptionPlanStatus;
  createdAt: string;
  updatedAt: string;
}

export interface SellerStoreSubscription {
  id: string;
  merchantId: string;
  planId: string;
  createdBySellerAccountId: string;
  provider: 'RAZORPAY';
  providerEnv: ProviderEnv;
  razorpaySubscriptionId: string | null;
  providerStatus: string;
  localStatus: LocalSubscriptionStatus;
  hasActiveEntitlement: boolean;
  planCodeSnapshot: string;
  planNameSnapshot: string;
  billingPeriodSnapshot: SubscriptionBillingPeriod;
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

export interface SellerSubscriptionInvoice {
  id: string;
  subscriptionId: string;
  merchantId: string;
  providerEnv: ProviderEnv;
  razorpayInvoiceId: string | null;
  razorpayPaymentId: string | null;
  amountMinor: number;
  currency: 'INR';
  status: SubscriptionInvoiceStatus;
  billingStart: string | null;
  billingEnd: string | null;
  paidAt: string | null;
  createdAt: string;
}

export interface StoreSubscriptionOverviewResponse {
  success: true;
  storeId: string;
  providerEnv: ProviderEnv;
  providerConfigured: boolean;
  razorpayKeyId?: string | null;
  razorpayRouteEnabled?: boolean;
  subscriptionEnforcementEnabled: boolean;
  hasActiveEntitlement: boolean;
  currentSubscription: SellerStoreSubscription | null;
  history: SellerStoreSubscription[];
  invoices: SellerSubscriptionInvoice[];
  availablePlans: SellerBillingPlan[];
}

export interface CreateSubscriptionResponse {
  success: true;
  subscription: SellerStoreSubscription;
  idempotentReplay?: boolean;
}

export interface VerifySubscriptionCheckoutResponse {
  success: true;
  subscription: SellerStoreSubscription;
  alreadyActive: boolean;
  checkoutVerified: true;
}

export interface CancelSubscriptionResponse {
  success: true;
  subscription: SellerStoreSubscription;
}

/** Format price from minor units (paise) to INR display string */
export function formatInrFromMinor(amountMinor: number | null | undefined): string {
  const safeMinor = typeof amountMinor === 'number' && Number.isFinite(amountMinor) ? amountMinor : 0;
  const rupees = safeMinor / 100;
  return `₹${rupees.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Human-readable billing period label */
export function formatBillingPeriodLabel(period: SubscriptionBillingPeriod, intervalCount: number): string {
  if (period === 'MONTHLY') {
    return intervalCount === 1 ? 'Monthly' : `Every ${intervalCount} months`;
  }
  return intervalCount === 1 ? 'Yearly' : `Every ${intervalCount} years`;
}

/** Human-friendly local subscription status label */
export function formatLocalSubscriptionStatus(status: LocalSubscriptionStatus | string): string {
  switch (status) {
    case 'AWAITING_AUTHORISATION':
      return 'Awaiting Authorisation';
    case 'AUTHORISED_PENDING_ACTIVATION':
      return 'Authorised — Pending Activation';
    case 'ACTIVE':
      return 'Active';
    case 'PAYMENT_ATTENTION_REQUIRED':
      return 'Payment Attention Required';
    case 'HALTED':
      return 'Halted';
    case 'CANCELLED':
      return 'Cancelled';
    case 'COMPLETED':
      return 'Completed';
    case 'EXPIRED':
      return 'Expired';
    case 'CREATION_FAILED':
      return 'Creation Failed';
    default:
      return String(status);
  }
}

/** Returns true if status means the store currently has access */
export function isEntitled(status: LocalSubscriptionStatus | null | undefined): boolean {
  return status === 'ACTIVE';
}

/** Returns true if the subscription is in a terminal state */
export function isTerminalSubscriptionStatus(status: LocalSubscriptionStatus): boolean {
  return ['CANCELLED', 'COMPLETED', 'EXPIRED', 'CREATION_FAILED'].includes(status);
}

function guardBillingOwner<T>(
  token: string | null | undefined,
  activeStore: AuthorizedSellerStore | null | undefined,
  requiredRole: SellerRole = 'OWNER'
): SellerApiCallResult<T> | null {
  if (!isPlausibleJwtFormat(token)) {
    return {
      ok: false,
      status: 401,
      data: null,
      error: 'Seller authentication is required. Please sign in again.',
      code: 'AUTH_REQUIRED',
      authExpired: true,
      forbidden: false
    };
  }
  if (!activeStore || !activeStore.id) {
    return {
      ok: false,
      status: 400,
      data: null,
      error: 'Please select an authorized store first.',
      code: 'STORE_REQUIRED',
      authExpired: false,
      forbidden: false
    };
  }
  if (activeStore.role !== requiredRole) {
    return {
      ok: false,
      status: 403,
      data: null,
      error: `Billing management requires OWNER role for ${activeStore.businessName} (your role: ${activeStore.role}). Contact the store owner.`,
      code: 'BILLING_OWNER_REQUIRED',
      authExpired: false,
      forbidden: true
    };
  }
  return null;
}

/**
 * Fetch the subscription billing overview for the active store.
 * Returns available plans, current subscription, invoice history.
 */
export async function fetchStoreSubscriptionOverview(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<StoreSubscriptionOverviewResponse>> {
  const denied = guardBillingOwner<StoreSubscriptionOverviewResponse>(params.token, params.activeStore);
  if (denied) return denied;

  return requestSellerJson<StoreSubscriptionOverviewResponse>({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/billing`,
    signal: params.signal,
    fetchImpl: params.fetchImpl
  });
}

/**
 * Create a new store subscription.
 * Only one non-terminal subscription per store is allowed (409 if violated).
 * idempotencyKey prevents duplicate creation on retry.
 */
export async function createStoreSubscriptionApi(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  planId: string;
  idempotencyKey?: string;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<CreateSubscriptionResponse>> {
  const denied = guardBillingOwner<CreateSubscriptionResponse>(params.token, params.activeStore);
  if (denied) return denied;

  if (!params.planId || !params.planId.trim()) {
    return {
      ok: false,
      status: 400,
      data: null,
      error: 'A plan must be selected to start a subscription.',
      code: 'PLAN_REQUIRED',
      authExpired: false,
      forbidden: false
    };
  }

  const headers: Record<string, string> = {};
  if (params.idempotencyKey) {
    headers['Idempotency-Key'] = params.idempotencyKey.trim();
  }

  return requestSellerJson<CreateSubscriptionResponse>({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/billing/subscriptions`,
    method: 'POST',
    headers: Object.keys(headers).length > 0 ? headers : undefined,
    body: {
      planId: params.planId.trim(),
      ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey.trim() } : {})
    },
    fetchImpl: params.fetchImpl
  });
}

/**
 * Verify a completed Razorpay Subscription Checkout callback server-side.
 * Never trusts client-side success without HMAC-SHA256 verification and provider fetch.
 */
export async function verifyStoreSubscriptionCheckoutApi(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  subscriptionId: string;
  razorpaySubscriptionId: string;
  razorpayPaymentId: string;
  razorpaySignature: string;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<VerifySubscriptionCheckoutResponse>> {
  const denied = guardBillingOwner<VerifySubscriptionCheckoutResponse>(params.token, params.activeStore);
  if (denied) return denied;

  if (!params.subscriptionId || !params.razorpaySubscriptionId || !params.razorpayPaymentId || !params.razorpaySignature) {
    return {
      ok: false,
      status: 400,
      data: null,
      error: 'Missing Razorpay subscription verification details.',
      code: 'INVALID_INPUT',
      authExpired: false,
      forbidden: false
    };
  }

  return requestSellerJson<VerifySubscriptionCheckoutResponse>({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/billing/subscriptions/${encodeURIComponent(params.subscriptionId.trim())}/verify`,
    method: 'POST',
    body: {
      razorpaySubscriptionId: params.razorpaySubscriptionId.trim(),
      razorpayPaymentId: params.razorpayPaymentId.trim(),
      razorpaySignature: params.razorpaySignature.trim()
    },
    fetchImpl: params.fetchImpl
  });
}

/**
 * Cancel an existing store subscription.
 * cancelAtCycleEnd=true: cancels at end of current billing cycle (graceful).
 * cancelAtCycleEnd=false: cancels immediately.
 */
export async function cancelStoreSubscriptionApi(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  subscriptionId: string;
  cancelAtCycleEnd: boolean;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<CancelSubscriptionResponse>> {
  const denied = guardBillingOwner<CancelSubscriptionResponse>(params.token, params.activeStore);
  if (denied) return denied;

  if (!params.subscriptionId || !params.subscriptionId.trim()) {
    return {
      ok: false,
      status: 400,
      data: null,
      error: 'Subscription ID is required to cancel.',
      code: 'SUBSCRIPTION_ID_REQUIRED',
      authExpired: false,
      forbidden: false
    };
  }

  return requestSellerJson<CancelSubscriptionResponse>({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/billing/subscriptions/${encodeURIComponent(params.subscriptionId.trim())}/cancel`,
    method: 'POST',
    body: { cancelAtCycleEnd: params.cancelAtCycleEnd },
    fetchImpl: params.fetchImpl
  });
}

export function getSellerBillingErrorMessage(
  result: Pick<SellerApiCallResult<unknown>, 'error' | 'code' | 'status'>,
  fallback: string
): string {
  switch (result.code) {
    case 'SUBSCRIPTION_ALREADY_EXISTS':
      return 'This store already has an active or pending subscription. You can only have one subscription at a time.';
    case 'PLAN_NOT_FOUND':
      return 'The selected plan is no longer available. Please refresh and choose another plan.';
    case 'PLAN_NOT_ACTIVE':
      return 'The selected plan is not currently available for new subscriptions.';
    case 'SUBSCRIPTION_NOT_FOUND':
      return 'Subscription was not found for this store.';
    case 'SUBSCRIPTION_NOT_CANCELLABLE':
      return 'This subscription cannot be cancelled because it is already in a terminal state.';
    case 'CANCEL_AT_CYCLE_END_UNAVAILABLE':
      return result.error || 'End-of-cycle cancellation is only available after authorisation or activation. Use immediate cancellation instead.';
    case 'PROVIDER_SUBSCRIPTION_MISSING':
      return result.error || 'Subscription does not have a confirmed Razorpay subscription ID yet.';
    case 'PROVIDER_ENVIRONMENT_MISMATCH':
      return result.error || 'Selected plan does not match the active billing environment.';
    case 'IDEMPOTENCY_KEY_CONFLICT':
      return result.error || 'This billing request key was already used for a different plan.';
    case 'PROVIDER_NOT_CONFIGURED':
      return 'Subscription billing is not yet configured by the platform. Please contact support.';
    case 'INVALID_CHECKOUT_SIGNATURE':
    case 'SUBSCRIPTION_MISMATCH':
      return result.error || 'Subscription payment signature could not be verified with Razorpay.';
    case 'BILLING_RATE_LIMITED':
      return result.error || 'Too many billing requests. Please wait a moment and try again.';
    case 'BILLING_OWNER_REQUIRED':
      return result.error || 'Only the store owner can manage billing.';
    default:
      return result.error || fallback;
  }
}

// ===========================================================================
// Workstream C: Seller Payout Account (Razorpay Route) & Settlement Ledger
// ===========================================================================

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

export type PayoutActivationStatus =
  | 'INACTIVE'
  | 'PENDING_KYC'
  | 'ACTIVATED'
  | 'SUSPENDED'
  | 'DISABLED';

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
  legalPanLast4?: string | null;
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
  razorpayPaymentId: string;
  currency: 'INR';
  grossAmountMinor: number;
  commissionStatus: 'UNCONFIGURED' | 'DISABLED' | 'APPLIED';
  commissionBps: number;
  platformCommissionMinor: number;
  sellerPayableMinor: number;
  transferredAmountMinor: number;
  refundedAmountMinor: number;
  reversedAmountMinor: number;
  providerTransferFeesMinor?: number;
  providerTransferTaxMinor?: number;
  recipientSettlementStatus: 'NOT_STARTED' | 'PENDING' | 'ON_HOLD' | 'SETTLED';
  recipientSettlementId?: string | null;
  settlementStatus: string;
  holdReason: string | null;
  lastError: string | null;
  eligibleAt: string | null;
  settledAt: string | null;
  createdAt: string;
}

export interface SellerPayoutOverviewResponse {
  success: true;
  storeId: string;
  providerEnv: ProviderEnv;
  routeEnabled: boolean;
  linkedAccountApiEnabled: boolean;
  providerConfigured: boolean;
  commissionPolicy: {
    enabled: boolean;
    bps: number;
    status: 'UNCONFIGURED' | 'DISABLED' | 'APPLIED';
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
  refunds: Array<{
    id: string;
    orderId: string;
    razorpayRefundId: string | null;
    amountMinor: number;
    reason: string;
    refundStatus: string;
    reversalStatus: string;
    reversalAmountMinor: number;
    createdAt: string;
  }>;
  ledgerEntries: Array<{
    id: string;
    entryType: string;
    direction: 'CREDIT' | 'DEBIT' | 'INFO';
    amountMinor: number;
    referenceCode: string | null;
    notes: string | null;
    createdAt: string;
  }>;
}

export async function fetchSellerPayoutOverview(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<SellerPayoutOverviewResponse>> {
  const denied = guardBillingOwner<SellerPayoutOverviewResponse>(params.token, params.activeStore);
  if (denied) return denied;

  return requestSellerJson<SellerPayoutOverviewResponse>({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/billing/payouts`,
    fetchImpl: params.fetchImpl
  });
}

export async function submitSellerRouteOnboardingApi(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  payload: {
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
  };
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<{ success: true; payoutAccount: SellerPayoutAccountRecord }>> {
  const denied = guardBillingOwner<{ success: true; payoutAccount: SellerPayoutAccountRecord }>(
    params.token,
    params.activeStore
  );
  if (denied) return denied;

  return requestSellerJson({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/billing/payouts/onboarding`,
    method: 'POST',
    body: params.payload,
    fetchImpl: params.fetchImpl
  });
}

export async function syncSellerRouteAccountApi(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<{ success: true; payoutAccount: SellerPayoutAccountRecord }>> {
  const denied = guardBillingOwner<{ success: true; payoutAccount: SellerPayoutAccountRecord }>(
    params.token,
    params.activeStore
  );
  if (denied) return denied;

  return requestSellerJson({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/billing/payouts/sync`,
    method: 'POST',
    body: {},
    fetchImpl: params.fetchImpl
  });
}
