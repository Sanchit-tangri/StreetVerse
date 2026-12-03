import {
  buildBuyerAuthHeaders,
  clearBuyerSession,
  readBuyerAccessToken,
  resolveBuyerApiUrl,
  SessionStorageLike
} from './buyerSession';

export type CartItemAvailabilityStatus =
  | 'AVAILABLE'
  | 'INSUFFICIENT_STOCK'
  | 'OUT_OF_STOCK'
  | 'NOT_TRACKED'
  | 'LISTING_UNAVAILABLE'
  | 'STORE_UNAVAILABLE';

export type OrderStatus = 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'CANCELLED' | 'EXPIRED';
export type PaymentMethod = 'UPI' | 'COD';
export type PaymentStatus = 'PENDING' | 'COMPLETED' | 'FAILED';
export type FulfilmentOption = 'PRIORITY_DELIVERY' | 'ECO_DELIVERY' | 'STORE_PICKUP';
export type FulfilmentApprovalStatus = 'NOT_APPLICABLE' | 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED';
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

export interface DemoFulfilmentOptionPricing {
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

export interface BuyerUnpaidPolicySummary {
  buyerId: string;
  expiredUnpaidCount: number;
  lastExpiredAt: string | null;
  softRestricted: boolean;
  restrictionReason: string | null;
  softRestrictionEnabledByConfig: boolean;
  softRestrictionThreshold: number;
  updatedAt: string | null;
}

export interface BuyerCartItem {
  id: string;
  listingId: string;
  title: string;
  variantName: string | null;
  imageUrl: string | null;
  quantity: number;
  priceMinor: number;
  price: number;
  currentPriceMinor: number;
  currentPrice: number;
  priceChanged: boolean;
  lineTotalMinor: number;
  availabilityStatus: CartItemAvailabilityStatus;
  hasSufficientStock: boolean;
  snapshot: Record<string, unknown>;
  addedAt: string;
  updatedAt: string;
}

export interface BuyerCart {
  id: string | null;
  buyerId: string;
  storeId: string | null;
  storeName: string | null;
  status: 'ACTIVE' | 'CHECKED_OUT' | 'ABANDONED';
  items: BuyerCartItem[];
  itemCount: number;
  subtotalMinor: number;
  currentSubtotalMinor: number;
  hasPriceChanges: boolean;
  hasUnavailableItems: boolean;
  canProceedToCheckout: boolean;
  activeOtherStoreId?: string | null;
  activeOtherStoreName?: string | null;
  deliveryFeeStatus: 'UNCONFIGURED';
  deliveryFeeMinor: null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface BuyerCheckoutLineItem {
  listingId: string;
  listingTitle: string;
  variantName: string | null;
  imageUrl: string | null;
  requestedQty: number;
  hasSufficientStock: boolean;
  availabilityStatus: CartItemAvailabilityStatus;
  currentPriceMinor: number;
  cartPriceMinor: number;
  priceChanged: boolean;
  availabilityChanged: boolean;
  listingStatus: string;
  reason: string | null;
}

export interface BuyerCheckoutPreview {
  cartId: string;
  storeId: string;
  storeName: string;
  lines: BuyerCheckoutLineItem[];
  subtotalMinor: number;
  selectedFulfilmentOption?: FulfilmentOption;
  fulfilmentOptions?: DemoFulfilmentOptionPricing[];
  deliveryFeeStatus: 'UNCONFIGURED' | 'CONFIGURED';
  deliveryFeeMinor: number | null;
  totalMinor: number;
  hasChanges: boolean;
  changesSummary: string[];
}

export interface BuyerOrderItem {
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

export interface BuyerOrder {
  id: string;
  buyerId: string;
  storeId: string;
  storeName: string;
  storeAddress?: string | null;
  storePincode?: string | null;
  buyerSnapshot: Record<string, unknown>;
  addressSnapshot: Record<string, unknown>;
  paymentMethod: PaymentMethod;
  paymentStatus: PaymentStatus;
  status: OrderStatus;
  fulfilmentOption?: FulfilmentOption;
  fulfilmentApprovalStatus?: FulfilmentApprovalStatus;
  fulfilmentStage?: FulfilmentStage;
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
  paymentDueAt?: string | null;
  paymentReminderSentAt?: string | null;
  paymentExpiredAt?: string | null;
  packingStartedAt?: string | null;
  readyForCollectionAt?: string | null;
  collectedAt?: string | null;
  fulfilmentApprovedAt?: string | null;
  fulfilmentRejectedAt?: string | null;
  fulfilmentRejectionReason?: string | null;
  lateCaptureReconciliationRequired?: boolean;
  isDemoPaymentApproved?: boolean;
  effectiveDemoPaymentStatus?: string;
  effectiveDemoPaymentMethod?: 'DEMO_CASH' | 'DEMO_UPI' | null;
  demoPaymentApproval?: {
    approvalMode: 'DEMO_MANUAL';
    demoPaymentMethod?: 'DEMO_CASH' | 'DEMO_UPI';
    isDemo: true;
    status: 'APPROVED';
    reason: string;
    approvedAt: string;
  } | null;
  items: BuyerOrderItem[];
  placedAt: string;
  updatedAt: string;
}

export type OrderPaymentAttemptStatus =
  | 'CREATED'
  | 'PENDING'
  | 'AUTHORIZED'
  | 'CAPTURED'
  | 'FAILED'
  | 'CANCELLED'
  | 'EXPIRED'
  | 'RECONCILIATION_REQUIRED';

export interface BuyerOrderPaymentAttempt {
  id: string;
  orderId: string;
  status: OrderPaymentAttemptStatus;
  amountMinor: number;
  currency: 'INR';
  providerEnv: 'test' | 'live';
  attemptNumber: number;
  razorpayOrderId: string | null;
  razorpayPaymentId: string | null;
  providerStatus: string | null;
  failureCode: string | null;
  failureDescription: string | null;
  authorizedAt: string | null;
  capturedAt: string | null;
  failedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BuyerOrderPaymentCheckout {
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

export interface BuyerOrderRefundSummaryItem {
  id: string;
  razorpayRefundId: string | null;
  amountMinor: number;
  currency: 'INR';
  reason: string;
  refundStatus: string;
  reversalStatus: string;
  processedAt: string | null;
  createdAt: string;
}

export interface BuyerOrderPaymentStatus {
  orderId: string;
  storeId: string;
  storeName: string;
  orderStatus: OrderStatus;
  fulfilmentOption?: FulfilmentOption;
  fulfilmentApprovalStatus?: FulfilmentApprovalStatus;
  fulfilmentStage?: FulfilmentStage;
  paymentMethod: PaymentMethod;
  paymentStatus: PaymentStatus;
  paymentDueAt?: string | null;
  paymentExpiredAt?: string | null;
  lateCaptureReconciliationRequired?: boolean;
  subtotalMinor: number;
  deliveryFeeStatus: 'UNCONFIGURED' | 'CONFIGURED';
  deliveryFeeMinor: number | null;
  totalMinor: number;
  payableAmountMinor: number | null;
  canPay: boolean;
  blockedCode: string | null;
  blockedMessage: string | null;
  providerConfigured: boolean;
  razorpayKeyId: string | null;
  currency: 'INR';
  latestAttempt: BuyerOrderPaymentAttempt | null;
  resumeCheckout: BuyerOrderPaymentCheckout | null;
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
    refunds: BuyerOrderRefundSummaryItem[];
  };
}

export interface BuyerOrderPaymentCreateResult {
  replay: boolean;
  resumed: boolean;
  reconciled: boolean;
  checkout: BuyerOrderPaymentCheckout;
  attempt: BuyerOrderPaymentAttempt;
}

export interface BuyerNotificationRecord {
  id: string;
  outboxEventId: string;
  storeId: string;
  storeBusinessName: string;
  orderId: string | null;
  eventType: string;
  title: string;
  message: string;
  metadata: Record<string, unknown>;
  isRead: boolean;
  readAt: string | null;
  createdAt: string;
}

export interface BuyerApiResult<T> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
  code?: string;
  details?: Record<string, unknown>;
  unauthorized?: boolean;
  networkError?: boolean;
}

export interface BuyerAddressSnapshot {
  line1: string;
  pincode?: string;
  label?: string;
  latitude?: number | null;
  longitude?: number | null;
}

// ===========================================================================
// Formatting & Pure Helpers
// ===========================================================================

const INR_CURRENCY_FORMATTER = new Intl.NumberFormat('en-IN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
});

export function formatMinorInr(minor: number | null | undefined): string {
  if (minor === null || minor === undefined || !Number.isFinite(minor)) return '₹0.00';
  return `₹${INR_CURRENCY_FORMATTER.format(minor / 100)}`;
}

export function formatOrderDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short'
  });
}

export function formatCartAvailabilityMeta(status: CartItemAvailabilityStatus): {
  label: string;
  helperText: string;
  badgeClass: string;
  canCheckout: boolean;
} {
  switch (status) {
    case 'AVAILABLE':
      return {
        label: 'In Stock',
        helperText: 'Stock is validated at checkout.',
        badgeClass: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
        canCheckout: true
      };
    case 'INSUFFICIENT_STOCK':
      return {
        label: 'Insufficient Stock',
        helperText: 'Requested quantity exceeds current online stock. Reduce quantity or remove item.',
        badgeClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
        canCheckout: false
      };
    case 'OUT_OF_STOCK':
      return {
        label: 'Out of Stock',
        helperText: 'Currently out of online stock. Remove item to proceed.',
        badgeClass: 'bg-red-500/15 text-red-700 dark:text-red-300',
        canCheckout: false
      };
    case 'NOT_TRACKED':
      return {
        label: 'Not Stocked Online',
        helperText: 'Merchant has not allocated online stock yet.',
        badgeClass: 'bg-surface-container text-on-surface-variant',
        canCheckout: false
      };
    case 'STORE_UNAVAILABLE':
      return {
        label: 'Store Unavailable',
        helperText: 'This store is currently closed or unavailable for online orders.',
        badgeClass: 'bg-red-500/15 text-red-700 dark:text-red-300',
        canCheckout: false
      };
    case 'LISTING_UNAVAILABLE':
    default:
      return {
        label: 'Unavailable',
        helperText: 'This listing is no longer active or available.',
        badgeClass: 'bg-red-500/15 text-red-700 dark:text-red-300',
        canCheckout: false
      };
  }
}

export function formatOrderStatusMeta(status: OrderStatus): {
  label: string;
  description: string;
  badgeClass: string;
} {
  switch (status) {
    case 'PENDING':
      return {
        label: 'Pending Store Confirmation',
        description: 'Waiting for the merchant to review and accept or reject this order.',
        badgeClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30'
      };
    case 'ACCEPTED':
      return {
        label: 'Accepted',
        description: 'Merchant confirmed your order and reserved online stock.',
        badgeClass: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30'
      };
    case 'REJECTED':
      return {
        label: 'Rejected',
        description: 'Order could not be fulfilled. Any reserved online stock was released.',
        badgeClass: 'bg-red-500/15 text-red-700 dark:text-red-300 border border-red-500/30'
      };
    case 'EXPIRED':
      return {
        label: 'Payment Expired',
        description: 'Order expired because payment was not completed within the payment window. Reserved stock was released.',
        badgeClass: 'bg-red-500/15 text-red-700 dark:text-red-300 border border-red-500/30'
      };
    case 'CANCELLED':
    default:
      return {
        label: 'Cancelled',
        description: 'Order cancelled and reserved online stock released.',
        badgeClass: 'bg-surface-container text-on-surface-variant border border-outline-variant/40'
      };
  }
}

export function formatFulfilmentOptionLabel(option?: string | null): string {
  switch (option) {
    case 'PRIORITY_DELIVERY':
      return 'Priority Delivery';
    case 'ECO_DELIVERY':
      return 'Eco Delivery';
    case 'STORE_PICKUP':
      return 'Store Pickup';
    default:
      return 'Priority Delivery';
  }
}

export function formatBuyerFulfilmentStageMeta(order: {
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  fulfilmentStage?: FulfilmentStage;
  fulfilmentApprovalStatus?: FulfilmentApprovalStatus;
  isDemoPaymentApproved?: boolean;
}): { label: string; badgeClass: string; description: string } {
  if (order.status === 'EXPIRED' || order.fulfilmentStage === 'EXPIRED') {
    return {
      label: 'Expired — Stock Released',
      badgeClass: 'bg-red-500/15 text-red-700 dark:text-red-300 border border-red-500/30',
      description: 'Online payment window expired before payment capture.'
    };
  }
  if (order.status === 'REJECTED' || order.fulfilmentApprovalStatus === 'REJECTED') {
    return {
      label: 'Fulfilment Rejected',
      badgeClass: 'bg-red-500/15 text-red-700 dark:text-red-300 border border-red-500/30',
      description: 'Order was rejected before dispatch.'
    };
  }
  if (order.status === 'CANCELLED') {
    return {
      label: 'Cancelled',
      badgeClass: 'bg-surface-container text-on-surface-variant border border-outline-variant/40',
      description: 'Order cancelled.'
    };
  }
  switch (order.fulfilmentStage) {
    case 'COLLECTED':
      return {
        label: 'Collected at Store',
        badgeClass: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30',
        description: 'You have collected your store pickup order.'
      };
    case 'READY_FOR_COLLECTION':
      return {
        label: 'Ready for Store Pickup',
        badgeClass: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30',
        description: 'Packed and ready for customer counter collection.'
      };
    case 'DELIVERED':
      return {
        label: 'Delivered (Demo)',
        badgeClass: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30',
        description: 'Simulated delivery completed.'
      };
    case 'OUT_FOR_DELIVERY':
      return {
        label: 'Out for Delivery (Demo)',
        badgeClass: 'bg-primary/15 text-primary border border-primary/30',
        description: 'Simulated courier is on the way.'
      };
    case 'READY_FOR_PICKUP':
      return {
        label: 'Ready for Courier Pickup',
        badgeClass: 'bg-blue-500/15 text-blue-700 dark:text-blue-300 border border-blue-500/30',
        description: 'Store packed your order and assigned StreetVerse Demo Logistics.'
      };
    case 'PACKING':
      return {
        label: 'Your order is being packed.',
        badgeClass: 'bg-primary/15 text-primary border border-primary/30',
        description: 'Your order is being packed.'
      };
    case 'APPROVED_FOR_PACKING':
      return {
        label: 'Your order has been approved for preparation.',
        badgeClass: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30',
        description: 'Your order has been approved for preparation.'
      };
    case 'DEMO_PAID_AWAITING_APPROVAL':
      return {
        label: 'DEMO PAYMENT APPROVED — Awaiting Admin Fulfilment Approval',
        badgeClass: 'bg-indigo-500/15 text-indigo-800 dark:text-indigo-200 border border-indigo-500/30',
        description:
          'Demo payment was approved by Admin (no real money charged). Waiting for Admin fulfilment approval before packing.'
      };
    case 'PAID_AWAITING_APPROVAL':
      return {
        label: 'Payment Successful — Awaiting Admin Approval',
        badgeClass: 'bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/30',
        description: 'Payment Successful — Awaiting Admin Approval'
      };
    case 'AWAITING_PAYMENT':
      return {
        label: 'Accepted — Awaiting Payment',
        badgeClass: 'bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/30',
        description: 'Merchant accepted your order. Complete online payment before deadline.'
      };
    case 'PLACED':
    default:
      return {
        label: 'Awaiting Store Confirmation',
        badgeClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30',
        description: 'Order placed and stock reserved while waiting for merchant acceptance.'
      };
  }
}

export function formatPaymentStatusMeta(
  paymentStatus: PaymentStatus,
  paymentMethod: PaymentMethod,
  isDemoPaymentApproved?: boolean,
  effectiveDemoPaymentMethod?: 'DEMO_CASH' | 'DEMO_UPI' | null
): {
  label: string;
  honestNotice: string;
  badgeClass: string;
} {
  if (paymentStatus === 'COMPLETED') {
    return {
      label: 'Payment Completed',
      honestNotice: 'Payment has been recorded as completed.',
      badgeClass: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
    };
  }
  if (isDemoPaymentApproved) {
    const modePrefix =
      effectiveDemoPaymentMethod === 'DEMO_CASH'
        ? 'Demo Cash Collected · '
        : effectiveDemoPaymentMethod === 'DEMO_UPI'
          ? 'Demo UPI Confirmed · '
          : '';
    return {
      label: `${modePrefix}DEMO PAYMENT APPROVED — NO REAL TRANSACTION`,
      honestNotice:
        'Demo Payment Approval was recorded by Admin for demonstration. Actual Payment Status remains PENDING and no real money has been collected or transferred.',
      badgeClass: 'bg-indigo-500/15 text-indigo-800 dark:text-indigo-200 border border-indigo-500/30'
    };
  }
  if (paymentStatus === 'FAILED') {
    return {
      label: 'Payment Failed',
      honestNotice: 'Payment attempt failed.',
      badgeClass: 'bg-red-500/15 text-red-700 dark:text-red-300'
    };
  }
  if (paymentMethod === 'COD') {
    return {
      label: 'Payment Pending (COD)',
      honestNotice:
        'Order acceptance does NOT mean cash has been collected. Payment stays PENDING until cash collection in delivery fulfilment.',
      badgeClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
    };
  }
  return {
    label: 'Payment Pending (UPI)',
    honestNotice:
      'Pay with UPI after the store accepts your order. Payment stays PENDING until the payment provider confirms a captured payment.',
    badgeClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
  };
}

export function formatPaymentAttemptStatusLabel(status: OrderPaymentAttemptStatus): string {
  switch (status) {
    case 'CREATED':
    case 'PENDING':
      return 'Awaiting payment';
    case 'AUTHORIZED':
      return 'Authorized — confirming capture';
    case 'CAPTURED':
      return 'Payment captured';
    case 'FAILED':
      return 'Payment failed';
    case 'CANCELLED':
      return 'Payment cancelled';
    case 'EXPIRED':
      return 'Payment expired';
    case 'RECONCILIATION_REQUIRED':
      return 'Payment being verified';
    default:
      return 'Payment status unknown';
  }
}

export function buildAddressSnapshotPayload(params: {
  addressLine: string;
  pincode?: string | null;
  label?: string | null;
  latitude?: number | null;
  longitude?: number | null;
}): { ok: true; value: BuyerAddressSnapshot } | { ok: false; error: string } {
  const cleanLine = typeof params.addressLine === 'string' ? params.addressLine.trim() : '';
  if (cleanLine.length < 3 || cleanLine.length > 500) {
    return {
      ok: false,
      error: 'Please enter a valid delivery address (at least 3 characters).'
    };
  }

  let cleanPincode: string | undefined;
  const rawPin = typeof params.pincode === 'string' ? params.pincode.trim() : '';
  if (rawPin) {
    if (!/^[A-Za-z0-9\-\s]{4,12}$/.test(rawPin)) {
      return { ok: false, error: 'Delivery pincode format is invalid (expected 4–12 characters).' };
    }
    cleanPincode = rawPin;
  }

  return {
    ok: true,
    value: {
      line1: cleanLine,
      ...(cleanPincode ? { pincode: cleanPincode } : {}),
      ...(params.label && params.label.trim() ? { label: params.label.trim().slice(0, 120) } : {}),
      ...(typeof params.latitude === 'number' && Number.isFinite(params.latitude)
        ? { latitude: params.latitude }
        : {}),
      ...(typeof params.longitude === 'number' && Number.isFinite(params.longitude)
        ? { longitude: params.longitude }
        : {})
    }
  };
}

// ===========================================================================
// Checkout Idempotency Key Management (reused across retries & lost responses)
// ===========================================================================

const CHECKOUT_IDEMPOTENCY_PREFIX = 'streetverse_checkout_attempt_key:';

function getSessionStorageSafe(override?: SessionStorageLike | null): SessionStorageLike | null {
  if (override !== undefined) return override;
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function generateIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `ord-${crypto.randomUUID()}`;
  }
  return `ord-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

export function getOrCreateCheckoutAttemptKey(
  cartId: string,
  storeId: string,
  storageOverride?: SessionStorageLike | null
): string {
  const storageKey = `${CHECKOUT_IDEMPOTENCY_PREFIX}${cartId}:${storeId}`;
  const storage = getSessionStorageSafe(storageOverride);
  if (storage) {
    const existing = storage.getItem(storageKey);
    if (existing && existing.trim().length > 0 && existing.length <= 120) {
      return existing.trim();
    }
  }
  const fresh = generateIdempotencyKey();
  if (storage) {
    try {
      storage.setItem(storageKey, fresh);
    } catch {
      // ignore storage errors
    }
  }
  return fresh;
}

export function rotateCheckoutAttemptKey(
  cartId: string,
  storeId: string,
  storageOverride?: SessionStorageLike | null
): string {
  const storageKey = `${CHECKOUT_IDEMPOTENCY_PREFIX}${cartId}:${storeId}`;
  const fresh = generateIdempotencyKey();
  const storage = getSessionStorageSafe(storageOverride);
  if (storage) {
    try {
      storage.setItem(storageKey, fresh);
    } catch {
      // ignore storage errors
    }
  }
  return fresh;
}

export function clearCheckoutAttemptKey(
  cartId: string,
  storeId: string,
  storageOverride?: SessionStorageLike | null
): void {
  const storageKey = `${CHECKOUT_IDEMPOTENCY_PREFIX}${cartId}:${storeId}`;
  const storage = getSessionStorageSafe(storageOverride);
  if (storage) {
    try {
      storage.removeItem(storageKey);
    } catch {
      // ignore storage errors
    }
  }
}

// ===========================================================================
// Global Browser Events for Reactive Shell Header Sync
// ===========================================================================

export const BUYER_CART_UPDATED_EVENT = 'streetverse:buyer-cart-updated';
export const BUYER_REQUIRE_AUTH_EVENT = 'streetverse:buyer-require-auth';
export const BUYER_NOTIF_UPDATED_EVENT = 'streetverse:buyer-notif-updated';

export function emitBuyerCartUpdated(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(BUYER_CART_UPDATED_EVENT));
  }
}

export function emitBuyerNotifUpdated(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(BUYER_NOTIF_UPDATED_EVENT));
  }
}

export function emitBuyerRequireAuth(notice?: string): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(BUYER_REQUIRE_AUTH_EVENT, { detail: { notice } }));
  }
}

// ===========================================================================
// Authenticated Fetch Helper
// ===========================================================================

export async function buyerApiFetch<T>(params: {
  path: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  headers?: Record<string, string>;
  tokenOverride?: string | null;
  apiUrlOverride?: string;
  fetchImpl?: typeof fetch;
}): Promise<BuyerApiResult<T>> {
  const token = params.tokenOverride !== undefined ? params.tokenOverride : readBuyerAccessToken();
  if (!token) {
    return {
      ok: false,
      status: 401,
      unauthorized: true,
      code: 'BUYER_AUTH_REQUIRED',
      error: 'Please sign in as a Buyer to continue.'
    };
  }

  const fetchFn = params.fetchImpl ?? fetch;
  const baseUrl = resolveBuyerApiUrl(params.apiUrlOverride);

  try {
    const res = await fetchFn(`${baseUrl}${params.path}`, {
      method: params.method || 'GET',
      headers: buildBuyerAuthHeaders(token, {
        ...(params.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(params.headers || {})
      }),
      ...(params.body !== undefined ? { body: JSON.stringify(params.body) } : {})
    });

    const data = await res.json().catch(() => null);

    if (res.status === 401 || res.status === 403) {
      clearBuyerSession();
      return {
        ok: false,
        status: res.status,
        unauthorized: true,
        code: data?.code || 'BUYER_SESSION_EXPIRED',
        error: data?.error || 'Your Buyer session has expired. Please sign in again.'
      };
    }

    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        data: data as T,
        code: data?.code,
        details: data?.details,
        error: data?.error || `Request failed with status ${res.status}.`
      };
    }

    return {
      ok: true,
      status: res.status,
      data: data as T
    };
  } catch {
    return {
      ok: false,
      status: 0,
      networkError: true,
      code: 'NETWORK_ERROR',
      error: 'Unable to reach StreetVerse API. Check your connection and retry.'
    };
  }
}

// ===========================================================================
// Cart, Checkout, Orders, Notifications & Address API Functions
// ===========================================================================

export async function fetchActiveBuyerCart(
  options: { storeId?: string; tokenOverride?: string | null; apiUrlOverride?: string; fetchImpl?: typeof fetch } = {}
): Promise<BuyerApiResult<{ cart: BuyerCart }>> {
  const path = options.storeId
    ? `/api/v1/buyer/stores/${encodeURIComponent(options.storeId)}/cart`
    : '/api/v1/buyer/cart';
  return buyerApiFetch<{ cart: BuyerCart }>({
    path,
    method: 'GET',
    tokenOverride: options.tokenOverride,
    apiUrlOverride: options.apiUrlOverride,
    fetchImpl: options.fetchImpl
  });
}

export async function upsertBuyerCartItem(params: {
  storeId?: string;
  listingId: string;
  quantity: number;
  replaceCart?: boolean;
  tokenOverride?: string | null;
  apiUrlOverride?: string;
  fetchImpl?: typeof fetch;
}): Promise<
  BuyerApiResult<{
    cartId: string;
    storeId: string;
    itemId: string;
    listingId: string;
    quantity: number;
    priceMinor: number;
    price: number;
  }>
> {
  const path = params.storeId
    ? `/api/v1/buyer/stores/${encodeURIComponent(params.storeId)}/cart/items/${encodeURIComponent(params.listingId)}`
    : `/api/v1/buyer/cart/items/${encodeURIComponent(params.listingId)}`;
  const res = await buyerApiFetch<any>({
    path,
    method: 'PUT',
    body: {
      quantity: params.quantity,
      ...(params.replaceCart ? { replaceCart: true } : {})
    },
    tokenOverride: params.tokenOverride,
    apiUrlOverride: params.apiUrlOverride,
    fetchImpl: params.fetchImpl
  });
  if (res.ok) emitBuyerCartUpdated();
  return res;
}

export async function removeBuyerCartItem(params: {
  storeId?: string;
  listingId: string;
  tokenOverride?: string | null;
  apiUrlOverride?: string;
  fetchImpl?: typeof fetch;
}): Promise<BuyerApiResult<{ removed: boolean }>> {
  const path = params.storeId
    ? `/api/v1/buyer/stores/${encodeURIComponent(params.storeId)}/cart/items/${encodeURIComponent(params.listingId)}`
    : `/api/v1/buyer/cart/items/${encodeURIComponent(params.listingId)}`;
  const res = await buyerApiFetch<{ removed: boolean }>({
    path,
    method: 'DELETE',
    tokenOverride: params.tokenOverride,
    apiUrlOverride: params.apiUrlOverride,
    fetchImpl: params.fetchImpl
  });
  if (res.ok) emitBuyerCartUpdated();
  return res;
}

export async function clearBuyerCart(
  options: { storeId?: string; tokenOverride?: string | null; apiUrlOverride?: string; fetchImpl?: typeof fetch } = {}
): Promise<BuyerApiResult<{ cleared: boolean }>> {
  const path = options.storeId
    ? `/api/v1/buyer/stores/${encodeURIComponent(options.storeId)}/cart`
    : '/api/v1/buyer/cart';
  const res = await buyerApiFetch<{ cleared: boolean }>({
    path,
    method: 'DELETE',
    tokenOverride: options.tokenOverride,
    apiUrlOverride: options.apiUrlOverride,
    fetchImpl: options.fetchImpl
  });
  if (res.ok) emitBuyerCartUpdated();
  return res;
}

export async function acknowledgeCartPriceChanges(
  options: { storeId?: string; tokenOverride?: string | null; apiUrlOverride?: string; fetchImpl?: typeof fetch } = {}
): Promise<BuyerApiResult<{ updatedCount: number }>> {
  const path = options.storeId
    ? `/api/v1/buyer/stores/${encodeURIComponent(options.storeId)}/cart/acknowledge-price-changes`
    : '/api/v1/buyer/cart/acknowledge-price-changes';
  const res = await buyerApiFetch<{ updatedCount: number }>({
    path,
    method: 'POST',
    tokenOverride: options.tokenOverride,
    apiUrlOverride: options.apiUrlOverride,
    fetchImpl: options.fetchImpl
  });
  if (res.ok) emitBuyerCartUpdated();
  return res;
}

export async function fetchCheckoutPreview(
  options: {
    storeId?: string;
    fulfilmentOption?: FulfilmentOption;
    tokenOverride?: string | null;
    apiUrlOverride?: string;
    fetchImpl?: typeof fetch;
  } = {}
): Promise<BuyerApiResult<{ preview: BuyerCheckoutPreview }> & { reviewRequired?: boolean }> {
  const qs = options.fulfilmentOption
    ? `?fulfilmentOption=${encodeURIComponent(options.fulfilmentOption)}`
    : '';
  const path = options.storeId
    ? `/api/v1/buyer/stores/${encodeURIComponent(options.storeId)}/cart/checkout-preview${qs}`
    : `/api/v1/buyer/cart/checkout-preview${qs}`;
  const res = await buyerApiFetch<{ preview: BuyerCheckoutPreview }>({
    path,
    method: 'GET',
    tokenOverride: options.tokenOverride,
    apiUrlOverride: options.apiUrlOverride,
    fetchImpl: options.fetchImpl
  });
  if (!res.ok && res.status === 409 && res.code === 'CHECKOUT_REVIEW_REQUIRED') {
    return { ...res, reviewRequired: true };
  }
  return res;
}

export async function fetchBuyerUnpaidPolicy(
  options: { tokenOverride?: string | null; apiUrlOverride?: string; fetchImpl?: typeof fetch } = {}
): Promise<BuyerApiResult<{ policy: BuyerUnpaidPolicySummary }>> {
  return buyerApiFetch<{ policy: BuyerUnpaidPolicySummary }>({
    path: '/api/v1/buyer/unpaid-policy',
    method: 'GET',
    tokenOverride: options.tokenOverride,
    apiUrlOverride: options.apiUrlOverride,
    fetchImpl: options.fetchImpl
  });
}

export async function placeBuyerOrder(params: {
  storeId?: string;
  paymentMethod: PaymentMethod;
  fulfilmentOption?: FulfilmentOption;
  addressSnapshot: BuyerAddressSnapshot | { fulfillmentType: 'STORE_PICKUP'; line1: string };
  idempotencyKey: string;
  expectedTotalMinor?: number;
  tokenOverride?: string | null;
  apiUrlOverride?: string;
  fetchImpl?: typeof fetch;
}): Promise<BuyerApiResult<{ order: BuyerOrder; idempotentReplay: boolean }>> {
  const path = params.storeId
    ? `/api/v1/buyer/stores/${encodeURIComponent(params.storeId)}/orders`
    : '/api/v1/buyer/checkout/orders';
  const res = await buyerApiFetch<{ order: BuyerOrder; idempotentReplay: boolean }>({
    path,
    method: 'POST',
    headers: {
      'Idempotency-Key': params.idempotencyKey
    },
    body: {
      paymentMethod: params.paymentMethod,
      ...(params.fulfilmentOption ? { fulfilmentOption: params.fulfilmentOption } : {}),
      addressSnapshot: params.addressSnapshot,
      ...(params.expectedTotalMinor !== undefined ? { expectedTotalMinor: params.expectedTotalMinor } : {})
    },
    tokenOverride: params.tokenOverride,
    apiUrlOverride: params.apiUrlOverride,
    fetchImpl: params.fetchImpl
  });
  if (res.ok) {
    emitBuyerCartUpdated();
    emitBuyerNotifUpdated();
  }
  return res;
}

export async function fetchBuyerOrders(
  options: {
    status?: OrderStatus | 'ALL';
    limit?: number;
    offset?: number;
    tokenOverride?: string | null;
    apiUrlOverride?: string;
    fetchImpl?: typeof fetch;
  } = {}
): Promise<BuyerApiResult<{ orders: BuyerOrder[]; total: number }>> {
  const qs = new URLSearchParams();
  if (options.status && options.status !== 'ALL') qs.set('status', options.status);
  if (options.limit !== undefined) qs.set('limit', String(options.limit));
  if (options.offset !== undefined) qs.set('offset', String(options.offset));
  const queryStr = qs.toString();
  return buyerApiFetch<{ orders: BuyerOrder[]; total: number }>({
    path: `/api/v1/buyer/orders${queryStr ? `?${queryStr}` : ''}`,
    method: 'GET',
    tokenOverride: options.tokenOverride,
    apiUrlOverride: options.apiUrlOverride,
    fetchImpl: options.fetchImpl
  });
}

export async function fetchBuyerOrderDetail(params: {
  orderId: string;
  tokenOverride?: string | null;
  apiUrlOverride?: string;
  fetchImpl?: typeof fetch;
}): Promise<BuyerApiResult<{ order: BuyerOrder }>> {
  return buyerApiFetch<{ order: BuyerOrder }>({
    path: `/api/v1/buyer/orders/${encodeURIComponent(params.orderId)}`,
    method: 'GET',
    tokenOverride: params.tokenOverride,
    apiUrlOverride: params.apiUrlOverride,
    fetchImpl: params.fetchImpl
  });
}

export async function cancelBuyerOrder(params: {
  orderId: string;
  reason?: string;
  tokenOverride?: string | null;
  apiUrlOverride?: string;
  fetchImpl?: typeof fetch;
}): Promise<BuyerApiResult<{ order: BuyerOrder }>> {
  const res = await buyerApiFetch<{ order: BuyerOrder }>({
    path: `/api/v1/buyer/orders/${encodeURIComponent(params.orderId)}/cancel`,
    method: 'POST',
    body: params.reason ? { reason: params.reason } : {},
    tokenOverride: params.tokenOverride,
    apiUrlOverride: params.apiUrlOverride,
    fetchImpl: params.fetchImpl
  });
  if (res.ok) emitBuyerNotifUpdated();
  return res;
}

// ===========================================================================
// Phase 2.4B: Buyer UPI Order Payments (Razorpay Standard Checkout)
// ===========================================================================

const PAYMENT_IDEMPOTENCY_PREFIX = 'streetverse_order_payment_key:';

export function getOrCreateOrderPaymentKey(
  orderId: string,
  storageOverride?: SessionStorageLike | null
): string {
  const storage = getSessionStorageSafe(storageOverride);
  const storageKey = `${PAYMENT_IDEMPOTENCY_PREFIX}${orderId}`;
  if (storage) {
    try {
      const existing = storage.getItem(storageKey);
      if (existing && existing.trim()) return existing;
      const fresh = generateIdempotencyKey();
      storage.setItem(storageKey, fresh);
      return fresh;
    } catch {
      // fall through to ephemeral key
    }
  }
  return generateIdempotencyKey();
}

export function clearOrderPaymentKey(
  orderId: string,
  storageOverride?: SessionStorageLike | null
): void {
  const storage = getSessionStorageSafe(storageOverride);
  if (!storage) return;
  try {
    storage.removeItem(`${PAYMENT_IDEMPOTENCY_PREFIX}${orderId}`);
  } catch {
    // ignore
  }
}

export async function fetchBuyerOrderPaymentStatus(params: {
  orderId: string;
  tokenOverride?: string | null;
  apiUrlOverride?: string;
  fetchImpl?: typeof fetch;
}): Promise<BuyerApiResult<{ payment: BuyerOrderPaymentStatus }>> {
  return buyerApiFetch<{ payment: BuyerOrderPaymentStatus }>({
    path: `/api/v1/buyer/orders/${encodeURIComponent(params.orderId)}/payment`,
    method: 'GET',
    tokenOverride: params.tokenOverride,
    apiUrlOverride: params.apiUrlOverride,
    fetchImpl: params.fetchImpl
  });
}

export async function createBuyerOrderPayment(params: {
  orderId: string;
  idempotencyKey?: string | null;
  tokenOverride?: string | null;
  apiUrlOverride?: string;
  fetchImpl?: typeof fetch;
}): Promise<BuyerApiResult<BuyerOrderPaymentCreateResult>> {
  return buyerApiFetch<BuyerOrderPaymentCreateResult>({
    path: `/api/v1/buyer/orders/${encodeURIComponent(params.orderId)}/payment`,
    method: 'POST',
    body: params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {},
    tokenOverride: params.tokenOverride,
    apiUrlOverride: params.apiUrlOverride,
    fetchImpl: params.fetchImpl
  });
}

export async function verifyBuyerOrderPayment(params: {
  orderId: string;
  razorpayOrderId: string;
  razorpayPaymentId: string;
  razorpaySignature: string;
  tokenOverride?: string | null;
  apiUrlOverride?: string;
  fetchImpl?: typeof fetch;
}): Promise<
  BuyerApiResult<{
    order: BuyerOrder;
    payment: BuyerOrderPaymentAttempt;
    alreadyCompleted: boolean;
  }>
> {
  const res = await buyerApiFetch<{
    order: BuyerOrder;
    payment: BuyerOrderPaymentAttempt;
    alreadyCompleted: boolean;
  }>({
    path: `/api/v1/buyer/orders/${encodeURIComponent(params.orderId)}/payment/verify`,
    method: 'POST',
    body: {
      razorpayOrderId: params.razorpayOrderId,
      razorpayPaymentId: params.razorpayPaymentId,
      razorpaySignature: params.razorpaySignature
    },
    tokenOverride: params.tokenOverride,
    apiUrlOverride: params.apiUrlOverride,
    fetchImpl: params.fetchImpl
  });
  if (res.ok) emitBuyerNotifUpdated();
  return res;
}

export async function fetchBuyerNotifications(
  options: { limit?: number; offset?: number; tokenOverride?: string | null; apiUrlOverride?: string; fetchImpl?: typeof fetch } = {}
): Promise<BuyerApiResult<{ totalCount: number; unreadCount: number; notifications: BuyerNotificationRecord[] }>> {
  const qs = new URLSearchParams();
  if (options.limit !== undefined) qs.set('limit', String(options.limit));
  if (options.offset !== undefined) qs.set('offset', String(options.offset));
  const queryStr = qs.toString();
  return buyerApiFetch<{ totalCount: number; unreadCount: number; notifications: BuyerNotificationRecord[] }>({
    path: `/api/v1/buyer/notifications${queryStr ? `?${queryStr}` : ''}`,
    method: 'GET',
    tokenOverride: options.tokenOverride,
    apiUrlOverride: options.apiUrlOverride,
    fetchImpl: options.fetchImpl
  });
}

export async function markBuyerNotificationRead(params: {
  notificationId: string;
  tokenOverride?: string | null;
  apiUrlOverride?: string;
  fetchImpl?: typeof fetch;
}): Promise<BuyerApiResult<{ found: boolean; notificationId: string }>> {
  const res = await buyerApiFetch<{ found: boolean; notificationId: string }>({
    path: `/api/v1/buyer/notifications/${encodeURIComponent(params.notificationId)}/read`,
    method: 'POST',
    tokenOverride: params.tokenOverride,
    apiUrlOverride: params.apiUrlOverride,
    fetchImpl: params.fetchImpl
  });
  if (res.ok) emitBuyerNotifUpdated();
  return res;
}

export async function markAllBuyerNotificationsRead(
  options: { tokenOverride?: string | null; apiUrlOverride?: string; fetchImpl?: typeof fetch } = {}
): Promise<BuyerApiResult<{ markedReadCount: number }>> {
  const res = await buyerApiFetch<{ markedReadCount: number }>({
    path: `/api/v1/buyer/notifications/read-all`,
    method: 'POST',
    tokenOverride: options.tokenOverride,
    apiUrlOverride: options.apiUrlOverride,
    fetchImpl: options.fetchImpl
  });
  if (res.ok) emitBuyerNotifUpdated();
  return res;
}

export async function updateBuyerHomeAddress(params: {
  address: string;
  tokenOverride?: string | null;
  apiUrlOverride?: string;
  fetchImpl?: typeof fetch;
}): Promise<BuyerApiResult<{ user: { id: string; fullName: string; email: string; phone: string; address: string | null } }>> {
  return buyerApiFetch({
    path: '/api/user/address',
    method: 'PATCH',
    body: { address: params.address },
    tokenOverride: params.tokenOverride,
    apiUrlOverride: params.apiUrlOverride,
    fetchImpl: params.fetchImpl
  });
}
