import { AdminApiResult, requestAdminJson } from './adminSession';

export type FulfilmentOption = 'PRIORITY_DELIVERY' | 'ECO_DELIVERY' | 'STORE_PICKUP';
export type FulfilmentApprovalStatus = 'NOT_APPLICABLE' | 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED';
export type AdminFulfilmentSection = 'AWAITING_PAYMENT' | 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED' | 'ALL';
export type FulfilmentStage =
  | 'PLACED'
  | 'AWAITING_PAYMENT'
  | 'PAID_AWAITING_APPROVAL'
  | 'DEMO_PAID_AWAITING_APPROVAL'
  | 'APPROVED_FOR_PACKING'
  | 'PACKING'
  | 'READY_FOR_PICKUP'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'READY_FOR_COLLECTION'
  | 'COLLECTED'
  | 'REJECTED'
  | 'CANCELLED'
  | 'EXPIRED';

export interface AdminFulfilmentOrderItem {
  id: string;
  lineNumber: number;
  listingId: string;
  title: string;
  quantity: number;
  unitPriceMinor: number;
  lineTotalMinor: number;
}

export interface AdminFulfilmentRefundRecord {
  id: string;
  razorpayRefundId: string | null;
  refundStatus: string;
  amountMinor: number;
  currency: string;
  reason: string;
  failureReason: string | null;
  processedAt: string | null;
  createdAt: string;
}

export interface AdminFulfilmentAuditRecord {
  id: string;
  action: string;
  previousStage: string | null;
  newStage: string;
  previousApprovalStatus: string | null;
  newApprovalStatus: string | null;
  actorType: string;
  reason: string | null;
  createdAt: string;
}

export interface AdminFulfilmentOrder {
  orderId: string;
  storeId: string;
  storeName: string;
  storeAddress: string | null;
  storePincode: string | null;
  buyerId: string;
  buyerDisplayName: string;
  buyerContactHint: string | null;
  paymentMethod: string;
  paymentStatus: string;
  paymentProvider: string | null;
  paymentProviderEnv: string | null;
  paymentCurrency: string;
  capturedPaymentMethod: string | null;
  paymentVerifiedAt: string | null;
  checkoutSignatureVerified: boolean;
  orderStatus: string;
  fulfilmentOption: FulfilmentOption;
  fulfilmentOptionLabel: string;
  fulfilmentApprovalStatus: FulfilmentApprovalStatus;
  fulfilmentStage: FulfilmentStage;
  subtotalMinor: number;
  deliveryFeeStatus: 'UNCONFIGURED' | 'CONFIGURED';
  deliveryFeeMinor: number | null;
  totalMinor: number;
  paymentDueAt: string | null;
  paymentCapturedAt: string | null;
  paymentExpiredAt: string | null;
  fulfilmentApprovedAt: string | null;
  fulfilmentRejectedAt: string | null;
  fulfilmentRejectionReason: string | null;
  packingStartedAt: string | null;
  readyForCollectionAt: string | null;
  collectedAt: string | null;
  acceptedAt: string | null;
  cancelledAt: string | null;
  rejectedAt: string | null;
  lateCaptureReconciliationRequired: boolean;
  razorpayOrderId: string | null;
  razorpayPaymentId: string | null;
  capturedAttemptAmountMinor: number | null;
  deliveryId: string | null;
  deliveryStatus: string | null;
  deliveryReference: string | null;
  refundId: string | null;
  razorpayRefundId: string | null;
  refundStatus: string | null;
  refundAmountMinor: number | null;
  refundReason: string | null;
  refundFailureReason: string | null;
  refundProcessedAt: string | null;
  reservationStatus: 'RESERVED' | 'RELEASED' | 'CONSUMED' | 'MIXED' | 'NONE';
  reservedUnits: number;
  releasedUnits: number;
  consumedUnits: number;
  itemCount: number;
  totalUnits: number;
  items: AdminFulfilmentOrderItem[];
  canApprove: boolean;
  approveBlockedReason: string | null;
  isDemoPaymentApproved?: boolean;
  demoPaymentApproval?: {
    id: string;
    approvalMode: 'DEMO_MANUAL';
    isDemo: true;
    status: 'APPROVED';
    approvedByAdminId: string;
    approvedByEmail: string | null;
    approvedByName: string | null;
    reason: string;
    previousPaymentStatus: string;
    approvedAt: string;
  } | null;
  canApproveDemoPayment?: boolean;
  demoPaymentBlockedReason?: string | null;
  placedAt: string;
  updatedAt: string;
}

export interface AdminFulfilmentOrderDetail extends AdminFulfilmentOrder {
  addressSnapshot: {
    line1: string | null;
    city: string | null;
    pincode: string | null;
    landmark: string | null;
  } | null;
  refunds: AdminFulfilmentRefundRecord[];
  auditLogs: AdminFulfilmentAuditRecord[];
}

export interface AdminFulfilmentQueueSummary {
  awaitingPaymentCount: number;
  pendingApprovalCount: number;
  approvedCount: number;
  rejectedCount: number;
  storePickupReadyCount: number;
  storePickupCollectedCount: number;
  lateCaptureCount: number;
}

export interface AdminDemoPricingOption {
  option: FulfilmentOption;
  label: string;
  shortDescription: string;
  deliveryTypeLabel: string;
  requiresDeliveryAddress: boolean;
  supportsDeliverySimulation: boolean;
  icon: string;
  feeStatus: 'UNCONFIGURED' | 'CONFIGURED';
  feeMinor: number | null;
  note: string | null;
  updatedAt: string | null;
}

export interface AdminDemoPricingAuditEntry {
  id: string;
  fulfilmentOption: FulfilmentOption;
  previousFeeStatus: string;
  previousFeeMinor: number | null;
  newFeeStatus: 'UNCONFIGURED' | 'CONFIGURED';
  newFeeMinor: number | null;
  changedByAdminId: string;
  changedByEmail: string | null;
  changedByName: string | null;
  reason: string | null;
  changedAt: string;
}

export interface AdminBuyerUnpaidPolicy {
  buyerId: string;
  expiredUnpaidCount: number;
  lastExpiredAt: string | null;
  softRestricted: boolean;
  restrictionReason: string | null;
  softRestrictionEnabledByConfig: boolean;
  softRestrictionThreshold: number;
  updatedAt: string | null;
}

export interface AdminUnpaidExpiredResponse {
  awaitingPaymentOrders: AdminFulfilmentOrder[];
  expiredOrders: AdminFulfilmentOrder[];
  buyerPolicies: AdminBuyerUnpaidPolicy[];
  summary: {
    awaitingPaymentCount: number;
    expiredCount: number;
    lateCaptureCount: number;
    softRestrictedBuyersCount: number;
  };
}

function buildQs(params: Record<string, string | number | undefined | null>): string {
  const sp = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => {
    if (v !== undefined && v !== null && String(v) !== '') sp.set(k, String(v));
  });
  const out = sp.toString();
  return out ? `?${out}` : '';
}

export function fetchAdminFulfilmentQueue(params: {
  apiUrl?: string;
  token: string | null | undefined;
  section?: AdminFulfilmentSection;
  approvalStatus?: string;
  fulfilmentOption?: string;
  fulfilmentStage?: string;
  q?: string;
  limit?: number;
  offset?: number;
}): Promise<
  AdminApiResult<{
    orders: AdminFulfilmentOrder[];
    total: number;
    demoPaymentModeEnabled?: boolean;
    summary: AdminFulfilmentQueueSummary;
  }>
> {
  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/admin/fulfilment/queue${buildQs({
      section: params.section,
      approvalStatus: params.approvalStatus,
      fulfilmentOption: params.fulfilmentOption,
      fulfilmentStage: params.fulfilmentStage,
      q: params.q?.trim(),
      limit: params.limit,
      offset: params.offset
    })}`,
    method: 'GET'
  });
}

export function fetchAdminFulfilmentOrderDetail(params: {
  apiUrl?: string;
  token: string | null | undefined;
  orderId: string;
}): Promise<AdminApiResult<{ order: AdminFulfilmentOrderDetail; demoPaymentModeEnabled?: boolean }>> {
  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/admin/fulfilment/orders/${encodeURIComponent(params.orderId)}`,
    method: 'GET'
  });
}

export function approveAdminDemoOrderPayment(params: {
  apiUrl?: string;
  token: string | null | undefined;
  orderId: string;
  reason: string;
}): Promise<
  AdminApiResult<{
    order: AdminFulfilmentOrder;
    changed: boolean;
    isDemo: true;
    approvalMode: 'DEMO_MANUAL';
  }>
> {
  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/admin/fulfilment/orders/${encodeURIComponent(params.orderId)}/demo-payment-approve`,
    method: 'POST',
    body: { reason: params.reason }
  });
}

export function approveAdminOrderFulfilment(params: {
  apiUrl?: string;
  token: string | null | undefined;
  orderId: string;
  note?: string;
}): Promise<AdminApiResult<{ order: AdminFulfilmentOrder; changed: boolean }>> {
  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/admin/fulfilment/orders/${encodeURIComponent(params.orderId)}/approve`,
    method: 'POST',
    body: params.note ? { note: params.note } : {}
  });
}

export function rejectAdminOrderFulfilment(params: {
  apiUrl?: string;
  token: string | null | undefined;
  orderId: string;
  reason: string;
}): Promise<
  AdminApiResult<{
    order: AdminFulfilmentOrder;
    refundTriggered: boolean;
    refundId: string | null;
    refundStatus: string | null;
    changed: boolean;
  }>
> {
  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/admin/fulfilment/orders/${encodeURIComponent(params.orderId)}/reject`,
    method: 'POST',
    body: { reason: params.reason }
  });
}

export function fetchAdminDemoPricing(params: {
  apiUrl?: string;
  token: string | null | undefined;
}): Promise<AdminApiResult<{ options: AdminDemoPricingOption[]; audit: AdminDemoPricingAuditEntry[] }>> {
  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: '/api/v1/admin/fulfilment/delivery-pricing',
    method: 'GET'
  });
}

export function updateAdminDemoPricingOption(params: {
  apiUrl?: string;
  token: string | null | undefined;
  option: FulfilmentOption;
  feeStatus: 'UNCONFIGURED' | 'CONFIGURED';
  feeMinor: number | null;
  note?: string;
  reason?: string;
}): Promise<AdminApiResult<{ options: AdminDemoPricingOption[]; auditEntry: AdminDemoPricingAuditEntry }>> {
  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/admin/fulfilment/delivery-pricing/${encodeURIComponent(params.option)}`,
    method: 'PUT',
    body: {
      feeStatus: params.feeStatus,
      feeMinor: params.feeMinor,
      ...(params.note ? { note: params.note } : {}),
      ...(params.reason ? { reason: params.reason } : {})
    }
  });
}

export function fetchAdminUnpaidExpired(params: {
  apiUrl?: string;
  token: string | null | undefined;
  limit?: number;
  offset?: number;
}): Promise<AdminApiResult<AdminUnpaidExpiredResponse>> {
  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/admin/fulfilment/unpaid-expired${buildQs({
      limit: params.limit,
      offset: params.offset
    })}`,
    method: 'GET'
  });
}

export function updateAdminBuyerUnpaidPolicy(params: {
  apiUrl?: string;
  token: string | null | undefined;
  buyerId: string;
  softRestricted: boolean;
  reason?: string;
}): Promise<AdminApiResult<{ policy: AdminBuyerUnpaidPolicy }>> {
  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/admin/fulfilment/unpaid-policies/${encodeURIComponent(params.buyerId)}`,
    method: 'PUT',
    body: { softRestricted: params.softRestricted, ...(params.reason ? { reason: params.reason } : {}) }
  });
}
