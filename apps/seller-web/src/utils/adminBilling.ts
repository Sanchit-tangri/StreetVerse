import {
  AdminAccountPublic,
  AdminApiResult,
  AdminPermission,
  hasAdminPermission,
  requestAdminJson
} from './adminSession';

/**
 * Admin Merchant Subscription Plans API Client (`apps/seller-web`).
 * Reuses `requestAdminJson` (`streetverse_admin_token`) exclusively.
 * Zero hardcoded plan prices or client-side pricing invention.
 */

export type SubscriptionBillingPeriod = 'MONTHLY' | 'YEARLY';
export type SubscriptionPlanStatus = 'DRAFT' | 'ACTIVE' | 'ARCHIVED';

export interface AdminSubscriptionPlanRecord {
  id: string;
  planCode: string;
  displayName: string;
  description: string | null;
  billingPeriod: SubscriptionBillingPeriod;
  intervalCount: number;
  priceMinor: number;
  currency: 'INR';
  providerEnv: 'test' | 'live';
  razorpayPlanId: string;
  status: SubscriptionPlanStatus;
  providerVerifiedAt: string | null;
  createdByAdminId: string;
  archivedAt: string | null;
  subscriptionCounts?: Record<string, number>;
  createdAt: string;
  updatedAt: string;
}

export interface AdminSubscriptionPlansListResponse {
  success: true;
  providerEnv: 'test' | 'live';
  providerConfigured: boolean;
  subscriptionEnforcementEnabled: boolean;
  plans: AdminSubscriptionPlanRecord[];
  statusTotals: Record<string, number>;
}

export interface CreateAdminSubscriptionPlanPayload {
  planCode: string;
  displayName: string;
  description?: string;
  billingPeriod: SubscriptionBillingPeriod;
  intervalCount: number;
  priceMinor: number;
  razorpayPlanId: string;
  activate: boolean;
}

function guardPermission<T>(
  token: string,
  admin: AdminAccountPublic | null | undefined,
  permission: AdminPermission
): AdminApiResult<T> | null {
  if (!token || !admin) {
    return {
      ok: false,
      status: 401,
      data: null,
      error: 'Admin authentication required.',
      code: 'ADMIN_AUTH_REQUIRED',
      authExpired: true,
      forbidden: false
    };
  }
  if (!hasAdminPermission(admin, permission)) {
    return {
      ok: false,
      status: 403,
      data: null,
      error: `Missing required Admin permission: ${permission}.`,
      code: 'ADMIN_PERMISSION_REQUIRED',
      authExpired: false,
      forbidden: true
    };
  }
  return null;
}

export async function fetchAdminSubscriptionPlans(params: {
  apiUrl: string;
  token: string;
  admin: AdminAccountPublic | null | undefined;
}): Promise<AdminApiResult<AdminSubscriptionPlansListResponse>> {
  const denied = guardPermission<AdminSubscriptionPlansListResponse>(params.token, params.admin, 'KYC_QUEUE_READ');
  if (denied) return denied;
  return requestAdminJson<AdminSubscriptionPlansListResponse>({
    apiUrl: params.apiUrl,
    token: params.token,
    path: '/api/v1/admin/subscription-plans'
  });
}

export async function createAdminSubscriptionPlanApi(params: {
  apiUrl: string;
  token: string;
  admin: AdminAccountPublic | null | undefined;
  payload: CreateAdminSubscriptionPlanPayload;
}): Promise<AdminApiResult<{ success: true; plan: AdminSubscriptionPlanRecord }>> {
  const denied = guardPermission<{ success: true; plan: AdminSubscriptionPlanRecord }>(
    params.token,
    params.admin,
    'SUBSCRIPTION_PLAN_MANAGE'
  );
  if (denied) return denied;
  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: '/api/v1/admin/subscription-plans',
    method: 'POST',
    body: params.payload
  });
}

export async function activateAdminSubscriptionPlanApi(params: {
  apiUrl: string;
  token: string;
  admin: AdminAccountPublic | null | undefined;
  planId: string;
}): Promise<AdminApiResult<{ success: true; plan: AdminSubscriptionPlanRecord }>> {
  const denied = guardPermission<{ success: true; plan: AdminSubscriptionPlanRecord }>(
    params.token,
    params.admin,
    'SUBSCRIPTION_PLAN_MANAGE'
  );
  if (denied) return denied;
  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/admin/subscription-plans/${encodeURIComponent(params.planId)}/activate`,
    method: 'POST',
    body: {}
  });
}

export async function archiveAdminSubscriptionPlanApi(params: {
  apiUrl: string;
  token: string;
  admin: AdminAccountPublic | null | undefined;
  planId: string;
}): Promise<AdminApiResult<{ success: true; plan: AdminSubscriptionPlanRecord }>> {
  const denied = guardPermission<{ success: true; plan: AdminSubscriptionPlanRecord }>(
    params.token,
    params.admin,
    'SUBSCRIPTION_PLAN_MANAGE'
  );
  if (denied) return denied;
  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/admin/subscription-plans/${encodeURIComponent(params.planId)}/archive`,
    method: 'POST',
    body: {}
  });
}

// ===========================================================================
// Workstream C: Admin Finance, Settlement & Route Reconciliation Clients
// ===========================================================================

export interface AdminFinanceOverviewResponse {
  success: true;
  providerEnv: 'test' | 'live';
  routeEnabled: boolean;
  linkedAccountApiEnabled: boolean;
  providerConfigured: boolean;
  subscriptionEnforcementEnabled: boolean;
  commissionPolicy: {
    enabled: boolean;
    bps: number;
    status: 'UNCONFIGURED' | 'DISABLED' | 'APPLIED';
  };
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
    payoutAccount: {
      id: string;
      razorpayAccountId: string | null;
      razorpayProductId?: string | null;
      onboardingMode?: string;
      verificationSource?: string;
      onboardingStatus: string;
      activationStatus: string;
      bankIfscPrefix: string | null;
      bankAccountLast4: string | null;
      clarificationReason: string | null;
      lastSyncedAt: string | null;
    } | null;
  }>;
  obligations: Array<{
    id: string;
    orderId: string;
    merchantId: string;
    merchantName?: string;
    razorpayPaymentId: string;
    grossAmountMinor: number;
    commissionStatus: string;
    platformCommissionMinor: number;
    sellerPayableMinor: number;
    transferredAmountMinor: number;
    refundedAmountMinor: number;
    reversedAmountMinor: number;
    providerTransferFeesMinor?: number;
    recipientSettlementStatus?: string;
    recipientSettlementId?: string | null;
    settlementStatus: string;
    lastError: string | null;
    createdAt: string;
  }>;
  refunds: Array<{
    id: string;
    orderId: string;
    merchantId: string;
    razorpayRefundId: string | null;
    amountMinor: number;
    reason: string;
    refundStatus: string;
    reversalStatus: string;
    reversalAmountMinor: number;
    createdAt: string;
  }>;
  recentLedger: Array<{
    id: string;
    merchantId: string;
    orderId: string | null;
    entryType: string;
    direction: 'CREDIT' | 'DEBIT' | 'INFO';
    amountMinor: number;
    referenceCode: string | null;
    notes: string | null;
    createdAt: string;
  }>;
}

export async function fetchAdminFinanceOverview(params: {
  apiUrl: string;
  token: string;
  admin: AdminAccountPublic | null | undefined;
  status?: string;
}): Promise<AdminApiResult<AdminFinanceOverviewResponse>> {
  const denied = guardPermission<AdminFinanceOverviewResponse>(params.token, params.admin, 'KYC_QUEUE_READ');
  if (denied) return denied;
  const qs = params.status ? `?status=${encodeURIComponent(params.status)}` : '';
  return requestAdminJson<AdminFinanceOverviewResponse>({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/admin/finance/overview${qs}`
  });
}

export async function syncAdminSellerPayoutAccountApi(params: {
  apiUrl: string;
  token: string;
  admin: AdminAccountPublic | null | undefined;
  storeId: string;
}): Promise<AdminApiResult<{ success: true }>> {
  const denied = guardPermission<{ success: true }>(params.token, params.admin, 'SUBSCRIPTION_PLAN_MANAGE');
  if (denied) return denied;
  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/admin/finance/stores/${encodeURIComponent(params.storeId)}/payout-account/sync`,
    method: 'POST',
    body: {}
  });
}

export async function linkAdminSellerPayoutAccountApi(params: {
  apiUrl: string;
  token: string;
  admin: AdminAccountPublic | null | undefined;
  storeId: string;
  razorpayAccountId: string;
  razorpayProductId?: string;
  dashboardConfirmedActivated?: boolean;
  bankAccountLast4Hint?: string;
  bankIfscPrefixHint?: string;
  beneficiaryName?: string;
}): Promise<AdminApiResult<{ success: true }>> {
  const denied = guardPermission<{ success: true }>(params.token, params.admin, 'SUBSCRIPTION_PLAN_MANAGE');
  if (denied) return denied;
  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/admin/finance/stores/${encodeURIComponent(params.storeId)}/payout-account/link`,
    method: 'POST',
    body: {
      razorpayAccountId: params.razorpayAccountId,
      ...(params.razorpayProductId ? { razorpayProductId: params.razorpayProductId } : {}),
      dashboardConfirmedActivated: Boolean(params.dashboardConfirmedActivated),
      ...(params.bankAccountLast4Hint ? { bankAccountLast4Hint: params.bankAccountLast4Hint } : {}),
      ...(params.bankIfscPrefixHint ? { bankIfscPrefixHint: params.bankIfscPrefixHint } : {}),
      ...(params.beneficiaryName ? { beneficiaryName: params.beneficiaryName } : {})
    }
  });
}

export async function syncAdminTransferSettlementApi(params: {
  apiUrl: string;
  token: string;
  admin: AdminAccountPublic | null | undefined;
  obligationId: string;
}): Promise<AdminApiResult<{ success: true }>> {
  const denied = guardPermission<{ success: true }>(params.token, params.admin, 'SUBSCRIPTION_PLAN_MANAGE');
  if (denied) return denied;
  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/admin/finance/obligations/${encodeURIComponent(params.obligationId)}/sync-transfer`,
    method: 'POST',
    body: {}
  });
}

export async function executeAdminSettlementTransferApi(params: {
  apiUrl: string;
  token: string;
  admin: AdminAccountPublic | null | undefined;
  obligationId: string;
}): Promise<AdminApiResult<{ success: true; reconciliationRequired?: boolean }>> {
  const denied = guardPermission<{ success: true; reconciliationRequired?: boolean }>(
    params.token,
    params.admin,
    'SUBSCRIPTION_PLAN_MANAGE'
  );
  if (denied) return denied;
  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/admin/finance/obligations/${encodeURIComponent(params.obligationId)}/transfer`,
    method: 'POST',
    body: {}
  });
}

export async function reconcileAdminTransferApi(params: {
  apiUrl: string;
  token: string;
  admin: AdminAccountPublic | null | undefined;
  obligationId: string;
}): Promise<AdminApiResult<{ success: true; reconciled: boolean; resolvedStatus: string }>> {
  const denied = guardPermission<{ success: true; reconciled: boolean; resolvedStatus: string }>(
    params.token,
    params.admin,
    'SUBSCRIPTION_PLAN_MANAGE'
  );
  if (denied) return denied;
  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/admin/finance/obligations/${encodeURIComponent(params.obligationId)}/reconcile`,
    method: 'POST',
    body: {}
  });
}

export async function initiateAdminOrderRefundApi(params: {
  apiUrl: string;
  token: string;
  admin: AdminAccountPublic | null | undefined;
  orderId: string;
  amountMinor?: number;
  reason: string;
  allowClawbackAdvance?: boolean;
}): Promise<AdminApiResult<{ success: true }>> {
  const denied = guardPermission<{ success: true }>(params.token, params.admin, 'SUBSCRIPTION_PLAN_MANAGE');
  if (denied) return denied;
  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/admin/finance/orders/${encodeURIComponent(params.orderId)}/refund`,
    method: 'POST',
    body: {
      ...(params.amountMinor !== undefined ? { amountMinor: params.amountMinor } : {}),
      reason: params.reason,
      allowClawbackAdvance: Boolean(params.allowClawbackAdvance)
    }
  });
}
