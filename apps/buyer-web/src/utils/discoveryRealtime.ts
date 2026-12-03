import { io, Socket } from 'socket.io-client';
import { resolveBuyerApiUrl } from './buyerSession';

export interface MarketplaceRealtimeEvent {
  type:
    | 'storefront.availability.changed'
    | 'storefront.inventory.changed'
    | 'storefront.location.changed'
    | 'marketplace.discovery.invalidated';
  storeId?: string;
  listingId?: string;
  productId?: string;
  isOpen?: boolean;
  availabilityStatus?: string;
  reason?: string;
  emittedAt?: string;
}

export interface BuyerAddressRealtimeEvent {
  addressId: string;
  isDefault: boolean;
  hasCoordinates: boolean;
  action: 'CREATED' | 'UPDATED' | 'SELECTED' | 'DELETED';
  emittedAt?: string;
}

export interface OrderUpdatedRealtimeEvent {
  orderId: string;
  storeId?: string;
  action: string;
  orderStatus?: string;
  fulfilmentStage?: string;
  deliveryStatus?: string;
  demoPaymentStatus?: string;
  reason?: string;
  emittedAt?: string;
}

export type DiscoverySocketState = 'connected' | 'reconnecting' | 'disconnected';

export interface ConnectDiscoverySocketParams {
  apiUrl?: string;
  token?: string | null;
  onMarketplaceUpdate?: (event: MarketplaceRealtimeEvent) => void;
  onBuyerAddressUpdate?: (event: BuyerAddressRealtimeEvent) => void;
  onOrderUpdate?: (event: OrderUpdatedRealtimeEvent) => void;
  onConnectionStateChange?: (state: DiscoverySocketState, didReconnect: boolean) => void;
}

export function connectDiscoverySocket(params: ConnectDiscoverySocketParams): {
  disconnect: () => void;
} {
  if (typeof window === 'undefined') {
    return { disconnect: () => {} };
  }

  const baseUrl = resolveBuyerApiUrl(params.apiUrl).replace(/\/+$/, '');
  let hasConnectedOnce = false;
  let disconnected = false;

  const socket: Socket = io(`${baseUrl}/discovery`, {
    auth: params.token ? { token: params.token } : undefined,
    extraHeaders: {
      'ngrok-skip-browser-warning': 'true'
    },
    transports: ['websocket', 'polling'],
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 800,
    reconnectionDelayMax: 5000
  });

  socket.on('connect', () => {
    if (disconnected) return;
    const isReconnect = hasConnectedOnce;
    hasConnectedOnce = true;
    params.onConnectionStateChange?.('connected', isReconnect);
  });

  socket.on('disconnect', () => {
    if (disconnected) return;
    params.onConnectionStateChange?.('disconnected', false);
  });

  socket.io.on('reconnect_attempt', () => {
    if (disconnected) return;
    params.onConnectionStateChange?.('reconnecting', false);
  });

  socket.on('storefront.availability.changed', (payload: Record<string, unknown>) => {
    if (disconnected) return;
    params.onMarketplaceUpdate?.({
      type: 'storefront.availability.changed',
      storeId: typeof payload?.storeId === 'string' ? payload.storeId : undefined,
      isOpen: typeof payload?.isOpen === 'boolean' ? payload.isOpen : undefined,
      reason: typeof payload?.reason === 'string' ? payload.reason : undefined,
      emittedAt: typeof payload?.emittedAt === 'string' ? payload.emittedAt : undefined
    });
  });

  socket.on('storefront.inventory.changed', (payload: Record<string, unknown>) => {
    if (disconnected) return;
    params.onMarketplaceUpdate?.({
      type: 'storefront.inventory.changed',
      storeId: typeof payload?.storeId === 'string' ? payload.storeId : undefined,
      listingId: typeof payload?.listingId === 'string' ? payload.listingId : undefined,
      availabilityStatus:
        typeof payload?.availabilityStatus === 'string' ? payload.availabilityStatus : undefined,
      emittedAt: typeof payload?.emittedAt === 'string' ? payload.emittedAt : undefined
    });
  });

  socket.on('storefront.location.changed', (payload: Record<string, unknown>) => {
    if (disconnected) return;
    params.onMarketplaceUpdate?.({
      type: 'storefront.location.changed',
      storeId: typeof payload?.storeId === 'string' ? payload.storeId : undefined,
      reason: typeof payload?.reason === 'string' ? payload.reason : undefined,
      emittedAt: typeof payload?.emittedAt === 'string' ? payload.emittedAt : undefined
    });
  });

  socket.on('marketplace.discovery.invalidated', (payload: Record<string, unknown>) => {
    if (disconnected) return;
    params.onMarketplaceUpdate?.({
      type: 'marketplace.discovery.invalidated',
      storeId: typeof payload?.storeId === 'string' ? payload.storeId : undefined,
      productId: typeof payload?.productId === 'string' ? payload.productId : undefined,
      reason: typeof payload?.reason === 'string' ? payload.reason : undefined,
      emittedAt: typeof payload?.emittedAt === 'string' ? payload.emittedAt : undefined
    });
  });

  socket.on('buyer.address.changed', (payload: Record<string, unknown>) => {
    if (disconnected || !payload || typeof payload !== 'object') return;
    params.onBuyerAddressUpdate?.({
      addressId: typeof payload.addressId === 'string' ? payload.addressId : '',
      isDefault: Boolean(payload.isDefault),
      hasCoordinates: Boolean(payload.hasCoordinates),
      action:
        payload.action === 'CREATED' ||
        payload.action === 'UPDATED' ||
        payload.action === 'SELECTED' ||
        payload.action === 'DELETED'
          ? payload.action
          : 'UPDATED',
      emittedAt: typeof payload.emittedAt === 'string' ? payload.emittedAt : undefined
    });
  });

  socket.on('order.updated', (payload: Record<string, unknown>) => {
    if (disconnected || !payload || typeof payload !== 'object') return;
    const orderId = typeof payload.orderId === 'string' ? payload.orderId : '';
    if (!orderId) return;
    params.onOrderUpdate?.({
      orderId,
      storeId: typeof payload.storeId === 'string' ? payload.storeId : undefined,
      action: typeof payload.action === 'string' ? payload.action : 'UPDATED',
      orderStatus: typeof payload.orderStatus === 'string' ? payload.orderStatus : undefined,
      fulfilmentStage: typeof payload.fulfilmentStage === 'string' ? payload.fulfilmentStage : undefined,
      deliveryStatus: typeof payload.deliveryStatus === 'string' ? payload.deliveryStatus : undefined,
      demoPaymentStatus: typeof payload.demoPaymentStatus === 'string' ? payload.demoPaymentStatus : undefined,
      reason: typeof payload.reason === 'string' ? payload.reason : undefined,
      emittedAt: typeof payload.emittedAt === 'string' ? payload.emittedAt : undefined
    });
  });

  return {
    disconnect: () => {
      disconnected = true;
      socket.removeAllListeners();
      socket.io.removeAllListeners();
      socket.disconnect();
    }
  };
}
