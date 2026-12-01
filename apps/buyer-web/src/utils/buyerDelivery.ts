import { buyerApiFetch, BuyerApiResult, formatOrderDateTime } from './buyerCartOrders';

export const DELIVERY_STATUSES = [
  'PARTNER_ASSIGNED',
  'PICKED_UP',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'DELIVERY_EXCEPTION',
  'CANCELLED'
] as const;

export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

export type DeliveryEventStatus = 'READY_FOR_PICKUP' | DeliveryStatus;

export interface BuyerDeliveryEvent {
  id: string;
  previousStatus: DeliveryEventStatus | null;
  newStatus: DeliveryEventStatus;
  actorType: 'SYSTEM' | 'SELLER' | 'ADMIN';
  reason: string | null;
  createdAt: string;
}

export interface BuyerDelivery {
  id: string;
  orderId: string;
  storeId: string;
  partnerName: string;
  partnerReference: string;
  serviceType: string;
  assignmentType: 'SIMULATED';
  status: DeliveryStatus;
  isSimulation: boolean;
  simulationLabel: string;
  exceptionCode: string | null;
  exceptionReason: string | null;
  exceptionPreviousStatus: DeliveryStatus | null;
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
  events?: BuyerDeliveryEvent[];
}

export type DeliveryTimelineState = 'complete' | 'current' | 'pending' | 'exception';

export interface DeliveryTimelineStep {
  key: string;
  label: string;
  description: string;
  state: DeliveryTimelineState;
  timestamp: string | null;
}

export function fetchBuyerOrderDelivery(params: {
  orderId: string;
  tokenOverride?: string | null;
  apiUrlOverride?: string;
  fetchImpl?: typeof fetch;
}): Promise<BuyerApiResult<{ delivery: BuyerDelivery | null; simulationEnabled: boolean }>> {
  return buyerApiFetch<{ delivery: BuyerDelivery | null; simulationEnabled: boolean }>({
    path: `/api/v1/buyer/orders/${encodeURIComponent(params.orderId)}/delivery`,
    method: 'GET',
    tokenOverride: params.tokenOverride,
    apiUrlOverride: params.apiUrlOverride,
    fetchImpl: params.fetchImpl
  });
}

export function getDeliveryStatusMeta(status: DeliveryStatus): {
  label: string;
  badgeClass: string;
  dotClass: string;
  description: string;
} {
  switch (status) {
    case 'PARTNER_ASSIGNED':
      return {
        label: 'Delivery Partner Assigned',
        badgeClass: 'bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/30',
        dotClass: 'bg-amber-500',
        description:
          'A simulated delivery partner has been assigned and will collect the order from the store.'
      };
    case 'PICKED_UP':
      return {
        label: 'Picked Up',
        badgeClass: 'bg-blue-500/15 text-blue-800 dark:text-blue-300 border border-blue-500/30',
        dotClass: 'bg-blue-500',
        description: 'The simulated partner has collected your order from the store.'
      };
    case 'OUT_FOR_DELIVERY':
      return {
        label: 'Out for Delivery',
        badgeClass: 'bg-primary/15 text-primary border border-primary/30',
        dotClass: 'bg-primary',
        description: 'Your order is on the way in this simulated delivery experience.'
      };
    case 'DELIVERED':
      return {
        label: 'Delivered',
        badgeClass: 'bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 border border-emerald-500/30',
        dotClass: 'bg-emerald-500',
        description:
          'The delivery simulation has been marked delivered. This does not represent a real courier handover.'
      };
    case 'DELIVERY_EXCEPTION':
      return {
        label: 'Delivery Exception',
        badgeClass: 'bg-red-500/15 text-red-800 dark:text-red-300 border border-red-500/30',
        dotClass: 'bg-red-500',
        description: 'Delivery operations recorded an exception for this simulated delivery.'
      };
    case 'CANCELLED':
      return {
        label: 'Delivery Cancelled',
        badgeClass: 'bg-surface-container-high text-on-surface-variant border border-surface-container',
        dotClass: 'bg-outline',
        description: 'This simulated delivery was cancelled by operations.'
      };
  }
}

const TIMELINE_DEFINITIONS: ReadonlyArray<{
  key: string;
  label: string;
  description: string;
  status?: DeliveryStatus;
  timestampKey?: keyof BuyerDelivery;
}> = [
  {
    key: 'ORDER_ACCEPTED',
    label: 'Order Accepted',
    description: 'The store accepted your order and reserved your items.'
  },
  {
    key: 'READY_FOR_PICKUP',
    label: 'Ready for Pickup',
    description: 'The store packed the order and marked it ready.',
    timestampKey: 'readyForPickupAt'
  },
  {
    key: 'PARTNER_ASSIGNED',
    label: 'Delivery Partner Assigned',
    description: 'A simulated delivery partner was assigned.',
    status: 'PARTNER_ASSIGNED',
    timestampKey: 'partnerAssignedAt'
  },
  {
    key: 'PICKED_UP',
    label: 'Picked Up',
    description: 'The order was collected from the store.',
    status: 'PICKED_UP',
    timestampKey: 'pickedUpAt'
  },
  {
    key: 'OUT_FOR_DELIVERY',
    label: 'Out for Delivery',
    description: 'The order is on its way to your delivery address.',
    status: 'OUT_FOR_DELIVERY',
    timestampKey: 'outForDeliveryAt'
  },
  {
    key: 'DELIVERED',
    label: 'Delivered',
    description: 'The simulated delivery is complete.',
    status: 'DELIVERED',
    timestampKey: 'deliveredAt'
  }
];

export function buildDeliveryTimeline(params: {
  delivery: BuyerDelivery | null;
  orderAcceptedAt: string | null;
  orderAccepted: boolean;
}): DeliveryTimelineStep[] {
  const { delivery, orderAcceptedAt, orderAccepted } = params;
  const terminal = delivery?.status === 'DELIVERED';
  const exception = delivery?.status === 'DELIVERY_EXCEPTION';
  const cancelled = delivery?.status === 'CANCELLED';

  const statusIndex: Record<string, number> = {
    PARTNER_ASSIGNED: 2,
    PICKED_UP: 3,
    OUT_FOR_DELIVERY: 4,
    DELIVERED: 5
  };
  const currentIndex = delivery ? statusIndex[delivery.status] ?? -1 : -1;

  return TIMELINE_DEFINITIONS.map((def, index) => {
    let timestamp: string | null = null;
    if (def.key === 'ORDER_ACCEPTED') {
      timestamp = orderAccepted ? orderAcceptedAt : null;
    } else if (delivery && def.timestampKey) {
      const raw = delivery[def.timestampKey];
      timestamp = typeof raw === 'string' ? raw : null;
    }

    let state: DeliveryTimelineState = 'pending';
    if (index === 0) {
      state = orderAccepted ? 'complete' : 'current';
    } else if (!delivery) {
      state = orderAccepted && index === 1 ? 'current' : 'pending';
    } else if (terminal) {
      state = 'complete';
    } else if (exception) {
      const exceptionIndex = statusIndex[delivery.exceptionPreviousStatus || 'PARTNER_ASSIGNED'] ?? 2;
      if (index < exceptionIndex) state = 'complete';
      else if (index === exceptionIndex) state = 'exception';
      else state = 'pending';
    } else if (cancelled) {
      state = timestamp ? 'complete' : 'pending';
    } else if (index === currentIndex) {
      state = 'current';
    } else if (currentIndex >= 0 && index < currentIndex) {
      state = 'complete';
    }

    return {
      key: def.key,
      label: def.label,
      description: def.description,
      state,
      timestamp
    };
  });
}

export function formatDeliveryTimestamp(value: string | null): string {
  if (!value) return '';
  return formatOrderDateTime(value);
}
