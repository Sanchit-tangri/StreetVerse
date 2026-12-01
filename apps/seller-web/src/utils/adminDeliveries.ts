import { AdminApiResult, requestAdminJson } from './adminSession';

export type AdminDeliveryStatus =
  | 'PARTNER_ASSIGNED'
  | 'PICKED_UP'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'DELIVERY_EXCEPTION'
  | 'CANCELLED';

export type AdminDeliveryEventStatus = 'READY_FOR_PICKUP' | AdminDeliveryStatus;

export interface AdminDeliveryEvent {
  id: string;
  previousStatus: AdminDeliveryEventStatus | null;
  newStatus: AdminDeliveryEventStatus;
  actorType: 'SYSTEM' | 'SELLER' | 'ADMIN';
  actorReference?: string | null;
  reason: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface AdminDelivery {
  id: string;
  orderId: string;
  storeId: string;
  partnerName: string;
  partnerReference: string;
  serviceType: string;
  assignmentType: 'SIMULATED';
  status: AdminDeliveryStatus;
  isSimulation: boolean;
  simulationLabel: string;
  exceptionCode: string | null;
  exceptionReason: string | null;
  exceptionPreviousStatus: AdminDeliveryStatus | null;
  orderStatus?: string;
  storeName?: string;
  buyerDisplayName?: string;
  orderTotalMinor?: number;
  orderPlacedAt?: string | null;
  orderAcceptedAt?: string | null;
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
  events?: AdminDeliveryEvent[];
}

export interface AdminDeliverySummary {
  totalDeliveries: number;
  awaitingPickup: number;
  pickedUp: number;
  outForDelivery: number;
  delivered: number;
  deliveryExceptions: number;
  cancelled: number;
}

export interface AdminDeliveryListResponse {
  deliveries: AdminDelivery[];
  total: number;
  limit: number;
  offset: number;
  simulationEnabled: boolean;
  summary: AdminDeliverySummary;
}

export interface AdminDeliveryDetailResponse {
  delivery: AdminDelivery;
  simulationEnabled: boolean;
}

export interface AdminDeliveryMutationResponse {
  delivery: AdminDelivery;
  changed: boolean;
  simulationEnabled: boolean;
}

export type AdminDeliveryAction =
  | 'pickup'
  | 'out-for-delivery'
  | 'deliver'
  | 'exception'
  | 'resolve'
  | 'cancel';

export const ADMIN_DELIVERY_STATUS_LABELS: Record<AdminDeliveryStatus, string> = {
  PARTNER_ASSIGNED: 'Awaiting Pickup',
  PICKED_UP: 'Picked Up',
  OUT_FOR_DELIVERY: 'Out for Delivery',
  DELIVERED: 'Delivered',
  DELIVERY_EXCEPTION: 'Delivery Exception',
  CANCELLED: 'Cancelled'
};

export function getAdminDeliveryStatusMeta(status: AdminDeliveryStatus): {
  label: string;
  badgeClass: string;
  dotClass: string;
} {
  switch (status) {
    case 'PARTNER_ASSIGNED':
      return {
        label: 'Awaiting Pickup',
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
        label: 'Cancelled',
        badgeClass: 'bg-surface-container-high text-on-surface-variant border border-surface-container',
        dotClass: 'bg-outline'
      };
  }
}

function qs(params: Record<string, string | number | undefined>): string {
  const sp = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== '') sp.set(key, String(value));
  });
  const out = sp.toString();
  return out ? `?${out}` : '';
}

export function fetchAdminDeliverySummary(params: {
  apiUrl?: string;
  token: string | null | undefined;
  fetchImpl?: typeof fetch;
}): Promise<AdminApiResult<{ summary: AdminDeliverySummary; simulationEnabled: boolean }>> {
  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: '/api/v1/admin/deliveries/summary',
    method: 'GET',
    fetchImpl: params.fetchImpl
  });
}

export function fetchAdminDeliveries(params: {
  apiUrl?: string;
  token: string | null | undefined;
  status?: AdminDeliveryStatus | '';
  q?: string;
  limit?: number;
  offset?: number;
  fetchImpl?: typeof fetch;
}): Promise<AdminApiResult<AdminDeliveryListResponse>> {
  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/admin/deliveries${qs({
      status: params.status || undefined,
      q: params.q?.trim() || undefined,
      limit: params.limit,
      offset: params.offset
    })}`,
    method: 'GET',
    fetchImpl: params.fetchImpl
  });
}

export function fetchAdminDeliveryDetail(params: {
  apiUrl?: string;
  token: string | null | undefined;
  deliveryId: string;
  fetchImpl?: typeof fetch;
}): Promise<AdminApiResult<AdminDeliveryDetailResponse>> {
  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/admin/deliveries/${encodeURIComponent(params.deliveryId)}`,
    method: 'GET',
    fetchImpl: params.fetchImpl
  });
}

export function applyAdminDeliveryAction(params: {
  apiUrl?: string;
  token: string | null | undefined;
  deliveryId: string;
  action: AdminDeliveryAction;
  body?: Record<string, unknown>;
  fetchImpl?: typeof fetch;
}): Promise<AdminApiResult<AdminDeliveryMutationResponse>> {
  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/admin/deliveries/${encodeURIComponent(params.deliveryId)}/${params.action}`,
    method: 'POST',
    body: params.body || {},
    fetchImpl: params.fetchImpl
  });
}
