import {
  AuthorizedSellerStore,
  hasSellerPermission,
  isPlausibleJwtFormat,
  SellerPermission
} from './sellerSession';
import { requestSellerJson, SellerApiCallResult } from './sellerOnboarding';

/**
 * Seller Store Order Management API Client (`apps/seller-web`).
 *
 * Security & Domain Invariants:
 * - Every call requires an authenticated Seller JWT with store-scoped `ORDER_MANAGE` permission
 *   for the currently selected `activeStore.id`.
 * - Never trusts client-supplied roles or store IDs; backend membership verification is authoritative.
 * - Preserves authoritative payment semantics: accepting a COD or UPI order keeps
 *   `paymentStatus === 'PENDING'` until actual payment collection occurs.
 * - Inventory reservation rules:
 *   - Order placement reserves online allocated stock (`RESERVED`).
 *   - Seller acceptance keeps reservations `RESERVED`.
 *   - Seller rejection (with mandatory reason) and eligible Buyer cancellation release reservations (`RELEASED`).
 */

export type SellerOrderStatus = 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'CANCELLED';
export type SellerPaymentMethod = 'UPI' | 'COD';
export type SellerPaymentStatus = 'PENDING' | 'COMPLETED' | 'FAILED';

export interface SellerOrderItem {
  id: string;
  lineNumber: number;
  listingId: string;
  title: string;
  variantName: string | null;
  imageUrl: string | null;
  quantity: number;
  unitPriceMinor: number;
  unitPrice: number;
  lineTotalMinor: number;
  snapshot: Record<string, unknown>;
}

export interface OrderReservationItemSummary {
  listingId: string;
  reservedQty: number;
  status: 'RESERVED' | 'RELEASED' | 'CONSUMED';
}

export interface OrderReservationSummary {
  status: 'RESERVED' | 'RELEASED' | 'CONSUMED' | 'MIXED' | 'NONE';
  totalUnits: number;
  heldUnits: number;
  releasedUnits: number;
  consumedUnits: number;
  items: OrderReservationItemSummary[];
}

export interface SellerOrderSummaryMetrics {
  totalOrders: number;
  pendingCount: number;
  acceptedCount: number;
  rejectedCount: number;
  cancelledCount: number;
  pendingSubtotalMinor: number;
}

export interface SellerOrderSummaryRecord {
  id: string;
  storeId: string;
  storeName: string;
  buyerSnapshot: Record<string, unknown>;
  addressSnapshot: Record<string, unknown>;
  paymentMethod: SellerPaymentMethod;
  paymentStatus: SellerPaymentStatus;
  status: SellerOrderStatus;
  subtotalMinor: number;
  deliveryFeeStatus: 'UNCONFIGURED' | 'CONFIGURED';
  deliveryFeeMinor: number | null;
  totalMinor: number;
  rejectionReason: string | null;
  acceptedBySellerAccountId: string | null;
  acceptedAt: string | null;
  rejectedBySellerAccountId: string | null;
  rejectedAt: string | null;
  cancelledAt: string | null;
  itemCount?: number;
  totalUnits?: number;
  placedAt: string;
  updatedAt: string;
}

export interface SellerOrderDetailRecord extends SellerOrderSummaryRecord {
  items: SellerOrderItem[];
  reservationSummary?: OrderReservationSummary;
}

export interface SellerOrderListResponse {
  success: true;
  total: number;
  summary?: SellerOrderSummaryMetrics;
  orders: SellerOrderSummaryRecord[];
}

export interface SellerOrderDetailResponse {
  success: true;
  order: SellerOrderDetailRecord;
}

export interface SellerOrderMutationResponse {
  success: true;
  order: SellerOrderDetailRecord;
}

function guardOrderPermission<T>(
  token: string | null | undefined,
  activeStore: AuthorizedSellerStore | null | undefined,
  permission: SellerPermission = 'ORDER_MANAGE'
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
  if (!hasSellerPermission(activeStore, permission)) {
    return {
      ok: false,
      status: 403,
      data: null,
      error: `Store permission ${permission} is required for ${activeStore.businessName} (current role: ${activeStore.role}).`,
      code: 'INSUFFICIENT_STORE_PERMISSIONS',
      authExpired: false,
      forbidden: true
    };
  }
  return null;
}

export function formatInrFromMinor(amountMinor: number | null | undefined): string {
  const safeMinor = typeof amountMinor === 'number' && Number.isFinite(amountMinor) ? amountMinor : 0;
  const rupees = safeMinor / 100;
  return `₹${rupees.toFixed(2)}`;
}

export function formatShortOrderId(orderId: string): string {
  const clean = String(orderId || '').trim();
  if (clean.length <= 12) return clean;
  return `${clean.slice(0, 8).toUpperCase()}…`;
}

export function getSellerOrderStatusMeta(status: SellerOrderStatus): {
  label: string;
  specCode: string;
  badgeClass: string;
  dotClass: string;
  description: string;
} {
  switch (status) {
    case 'PENDING':
      return {
        label: 'Order Placed',
        specCode: 'ORDER_PLACED',
        badgeClass: 'bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/30',
        dotClass: 'bg-amber-500',
        description: 'Awaiting store review. Online inventory is currently reserved.'
      };
    case 'ACCEPTED':
      return {
        label: 'Merchant Accepted',
        specCode: 'MERCHANT_ACCEPTED',
        badgeClass: 'bg-secondary/15 text-secondary border border-secondary/30',
        dotClass: 'bg-secondary',
        description: 'Accepted by store. Online inventory reservation remains held.'
      };
    case 'REJECTED':
      return {
        label: 'Merchant Rejected',
        specCode: 'MERCHANT_REJECTED',
        badgeClass: 'bg-error/10 text-error border border-error/25',
        dotClass: 'bg-error',
        description: 'Rejected by store. Reserved online stock has been released.'
      };
    case 'CANCELLED':
      return {
        label: 'Buyer Cancelled',
        specCode: 'BUYER_CANCELLED',
        badgeClass: 'bg-surface-container-high text-on-surface-variant border border-surface-container',
        dotClass: 'bg-outline',
        description: 'Cancelled by buyer before acceptance. Reserved online stock released.'
      };
  }
}

export function getSellerPaymentStatusMeta(
  paymentMethod: SellerPaymentMethod,
  paymentStatus: SellerPaymentStatus
): {
  methodLabel: string;
  statusLabel: string;
  toneClass: string;
  helper: string;
} {
  const methodLabel = paymentMethod === 'COD' ? 'Cash on Delivery (COD)' : 'UPI';
  if (paymentStatus === 'COMPLETED') {
    return {
      methodLabel,
      statusLabel: 'Paid',
      toneClass: 'bg-secondary/15 text-secondary border border-secondary/30',
      helper: 'Payment recorded as completed.'
    };
  }
  if (paymentStatus === 'FAILED') {
    return {
      methodLabel,
      statusLabel: 'Payment Failed',
      toneClass: 'bg-error/10 text-error border border-error/25',
      helper: 'Payment did not complete.'
    };
  }
  return {
    methodLabel,
    statusLabel: 'PENDING',
    toneClass: 'bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/30',
    helper:
      paymentMethod === 'COD'
        ? 'Cash collection remains PENDING until physical handover/settlement (acceptance does not mark paid).'
        : 'UPI payment remains PENDING; automated gateway collection is not enabled yet.'
  };
}

export function extractFulfilmentBuyerSummary(order: {
  buyerSnapshot?: Record<string, unknown>;
  addressSnapshot?: Record<string, unknown>;
}): {
  recipientName: string;
  contactPhone: string | null;
  addressLines: string[];
  pincode: string | null;
  landmark: string | null;
  deliveryNotes: string | null;
} {
  const b = order.buyerSnapshot || {};
  const a = order.addressSnapshot || {};

  const pickStr = (...vals: unknown[]): string | null => {
    for (const v of vals) {
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return null;
  };

  const recipientName = pickStr(a.recipientName, a.label, b.fullName) || 'Verified Customer';
  const contactPhone = pickStr(a.phone, b.phone);

  const primaryLine = pickStr(a.line1, a.addressLine, a.address, a.fullAddress);
  const secondaryParts = [pickStr(a.line2), pickStr(a.city), pickStr(a.state)].filter(
    (p): p is string => Boolean(p)
  );

  const addressLines: string[] = [];
  if (primaryLine) addressLines.push(primaryLine);
  if (secondaryParts.length > 0) addressLines.push(secondaryParts.join(', '));
  if (addressLines.length === 0 && a.fulfillmentType === 'PICKUP') {
    addressLines.push('Customer Store Pickup');
  }

  return {
    recipientName,
    contactPhone,
    addressLines,
    pincode: pickStr(a.pincode),
    landmark: pickStr(a.landmark),
    deliveryNotes: pickStr(a.notes, a.instructions)
  };
}

export function validateSellerRejectionReason(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length < 3) {
    return 'Please provide a rejection reason of at least 3 characters.';
  }
  if (trimmed.length > 500) {
    return 'Rejection reason cannot exceed 500 characters.';
  }
  return null;
}

export function getSellerOrderErrorMessage(
  result: Pick<SellerApiCallResult<unknown>, 'error' | 'code' | 'status'>,
  fallback: string
): string {
  switch (result.code) {
    case 'ORDER_ALREADY_ACTIONED':
      return (
        result.error ||
        'This order has already been updated (it may have been accepted, rejected, or cancelled by the buyer). Refreshing latest state.'
      );
    case 'REJECTION_REASON_REQUIRED':
      return 'A clear rejection reason (3–500 characters) is required to reject this order.';
    case 'ORDER_NOT_FOUND':
      return 'Order was not found in the currently selected store.';
    case 'INSUFFICIENT_STORE_PERMISSIONS':
      return result.error || 'ORDER_MANAGE permission is required for the active store.';
    default:
      return result.error || fallback;
  }
}

export async function fetchSellerOrders(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  status?: SellerOrderStatus | '';
  q?: string;
  limit?: number;
  offset?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<SellerOrderListResponse>> {
  const denied = guardOrderPermission<SellerOrderListResponse>(params.token, params.activeStore);
  if (denied) return denied;

  const sp = new URLSearchParams();
  if (params.status) sp.set('status', params.status);
  if (params.q && params.q.trim()) sp.set('q', params.q.trim());
  if (params.limit !== undefined) sp.set('limit', String(params.limit));
  if (params.offset !== undefined) sp.set('offset', String(params.offset));
  const qs = sp.toString();

  return requestSellerJson<SellerOrderListResponse>({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/orders${qs ? `?${qs}` : ''}`,
    signal: params.signal,
    fetchImpl: params.fetchImpl
  });
}

export async function fetchSellerOrderDetail(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  orderId: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<SellerOrderDetailResponse>> {
  const denied = guardOrderPermission<SellerOrderDetailResponse>(params.token, params.activeStore);
  if (denied) return denied;

  return requestSellerJson<SellerOrderDetailResponse>({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/orders/${encodeURIComponent(params.orderId)}`,
    signal: params.signal,
    fetchImpl: params.fetchImpl
  });
}

export async function acceptSellerOrder(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  orderId: string;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<SellerOrderMutationResponse>> {
  const denied = guardOrderPermission<SellerOrderMutationResponse>(params.token, params.activeStore);
  if (denied) return denied;

  return requestSellerJson<SellerOrderMutationResponse>({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/orders/${encodeURIComponent(params.orderId)}/accept`,
    method: 'POST',
    body: {},
    fetchImpl: params.fetchImpl
  });
}

export async function rejectSellerOrder(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  orderId: string;
  reason: string;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<SellerOrderMutationResponse>> {
  const denied = guardOrderPermission<SellerOrderMutationResponse>(params.token, params.activeStore);
  if (denied) return denied;

  const reasonErr = validateSellerRejectionReason(params.reason);
  if (reasonErr) {
    return {
      ok: false,
      status: 400,
      data: null,
      error: reasonErr,
      code: 'REJECTION_REASON_REQUIRED',
      authExpired: false,
      forbidden: false
    };
  }

  return requestSellerJson<SellerOrderMutationResponse>({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/orders/${encodeURIComponent(params.orderId)}/reject`,
    method: 'POST',
    body: { reason: params.reason.trim() },
    fetchImpl: params.fetchImpl
  });
}

// ===========================================================================
// Phase 2.4C: Simulated Third-Party Delivery (Seller fulfilment view)
// ===========================================================================

export type SellerDeliveryStatus =
  | 'PARTNER_ASSIGNED'
  | 'PICKED_UP'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'DELIVERY_EXCEPTION'
  | 'CANCELLED';

export type SellerDeliveryEventStatus = 'READY_FOR_PICKUP' | SellerDeliveryStatus;

export interface SellerDeliveryEvent {
  id: string;
  previousStatus: SellerDeliveryEventStatus | null;
  newStatus: SellerDeliveryEventStatus;
  actorType: 'SYSTEM' | 'SELLER' | 'ADMIN';
  reason: string | null;
  createdAt: string;
}

export interface SellerDelivery {
  id: string;
  orderId: string;
  storeId: string;
  partnerName: string;
  partnerReference: string;
  serviceType: string;
  assignmentType: 'SIMULATED';
  status: SellerDeliveryStatus;
  isSimulation: boolean;
  simulationLabel: string;
  exceptionCode: string | null;
  exceptionReason: string | null;
  exceptionPreviousStatus: SellerDeliveryStatus | null;
  readyForPickupAt: string;
  partnerAssignedAt: string;
  pickedUpAt: string | null;
  outForDeliveryAt: string | null;
  deliveredAt: string | null;
  exceptionAt: string | null;
  exceptionResolvedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
  updatedAt: string;
  events?: SellerDeliveryEvent[];
}

export interface SellerDeliveryResponse {
  delivery: SellerDelivery | null;
  simulationEnabled: boolean;
}

export interface SellerReadyForPickupResponse {
  delivery: SellerDelivery;
  created: boolean;
  simulationEnabled: boolean;
}

export function getSellerDeliveryStatusMeta(status: SellerDeliveryStatus): {
  label: string;
  badgeClass: string;
  dotClass: string;
} {
  switch (status) {
    case 'PARTNER_ASSIGNED':
      return {
        label: 'Partner Assigned',
        badgeClass: 'bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/30',
        dotClass: 'bg-amber-500'
      };
    case 'PICKED_UP':
      return {
        label: 'Picked Up',
        badgeClass: 'bg-blue-500/15 text-blue-800 dark:text-blue-300 border border-blue-500/30',
        dotClass: 'bg-blue-500'
      };
    case 'OUT_FOR_DELIVERY':
      return {
        label: 'Out for Delivery',
        badgeClass: 'bg-primary/15 text-primary border border-primary/30',
        dotClass: 'bg-primary'
      };
    case 'DELIVERED':
      return {
        label: 'Delivered',
        badgeClass: 'bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 border border-emerald-500/30',
        dotClass: 'bg-emerald-500'
      };
    case 'DELIVERY_EXCEPTION':
      return {
        label: 'Delivery Exception',
        badgeClass: 'bg-error/10 text-error border border-error/25',
        dotClass: 'bg-error'
      };
    case 'CANCELLED':
      return {
        label: 'Delivery Cancelled',
        badgeClass: 'bg-surface-container-high text-on-surface-variant border border-surface-container',
        dotClass: 'bg-outline'
      };
  }
}

export function buildSellerDeliveryTimeline(delivery: SellerDelivery | null): Array<{
  key: string;
  label: string;
  timestamp: string | null;
  state: 'complete' | 'current' | 'pending';
}> {
  const definitions: Array<{ key: string; label: string; timestamp: string | null }> = [
    { key: 'READY_FOR_PICKUP', label: 'Ready for Pickup', timestamp: delivery?.readyForPickupAt ?? null },
    { key: 'PARTNER_ASSIGNED', label: 'Partner Assigned', timestamp: delivery?.partnerAssignedAt ?? null },
    { key: 'PICKED_UP', label: 'Picked Up', timestamp: delivery?.pickedUpAt ?? null },
    { key: 'OUT_FOR_DELIVERY', label: 'Out for Delivery', timestamp: delivery?.outForDeliveryAt ?? null },
    { key: 'DELIVERED', label: 'Delivered', timestamp: delivery?.deliveredAt ?? null }
  ];
  const indexByStatus: Record<string, number> = {
    PARTNER_ASSIGNED: 1,
    PICKED_UP: 2,
    OUT_FOR_DELIVERY: 3,
    DELIVERED: 4
  };
  const currentIndex = delivery ? indexByStatus[delivery.status] ?? -1 : -1;
  const terminal = delivery?.status === 'DELIVERED';
  const exception = delivery?.status === 'DELIVERY_EXCEPTION';

  return definitions.map((def, index) => {
    let state: 'complete' | 'current' | 'pending' = 'pending';
    if (terminal) state = 'complete';
    else if (delivery && delivery.status === 'CANCELLED') state = def.timestamp ? 'complete' : 'pending';
    else if (exception) state = def.timestamp ? 'complete' : 'pending';
    else if (index === currentIndex) state = 'current';
    else if (currentIndex >= 0 && index < currentIndex) state = 'complete';
    return { ...def, state };
  });
}

export async function fetchSellerOrderDelivery(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  orderId: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<SellerDeliveryResponse>> {
  const denied = guardOrderPermission<SellerDeliveryResponse>(params.token, params.activeStore);
  if (denied) return denied;

  return requestSellerJson<SellerDeliveryResponse>({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/orders/${encodeURIComponent(params.orderId)}/delivery`,
    signal: params.signal,
    fetchImpl: params.fetchImpl
  });
}

export async function markSellerOrderReadyForPickup(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  orderId: string;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<SellerReadyForPickupResponse>> {
  const denied = guardOrderPermission<SellerReadyForPickupResponse>(params.token, params.activeStore);
  if (denied) return denied;

  return requestSellerJson<SellerReadyForPickupResponse>({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/orders/${encodeURIComponent(params.orderId)}/ready-for-pickup`,
    method: 'POST',
    body: {},
    fetchImpl: params.fetchImpl
  });
}