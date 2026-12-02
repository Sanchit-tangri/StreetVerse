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
