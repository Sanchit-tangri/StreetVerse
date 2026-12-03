import { Server as SocketIOServer, Socket } from 'socket.io';
import { GatewayConfig } from '../config/env';
import { StrictPgPool } from '../db/postgres';
import { verifyAccessToken } from '../middleware/authJwt';
import { sanitizeErrorForLog } from '../utils/infraErrors';

export const MARKETPLACE_DISCOVERY_ROOM = 'discovery:marketplace';

export function getBuyerDiscoveryRoom(buyerUserId: string): string {
  return `discovery:buyer:${buyerUserId}`;
}

export function getStoreDiscoveryRoom(storeId: string): string {
  return `discovery:store:${storeId}`;
}

export interface StorefrontAvailabilityChangedEvent {
  storeId: string;
  isOpen: boolean;
  reason: string;
  emittedAt: string;
}

export interface StorefrontInventoryChangedEvent {
  storeId: string;
  listingId?: string;
  availabilityStatus: 'AVAILABLE' | 'OUT_OF_STOCK' | 'NOT_TRACKED' | 'LISTING_UNAVAILABLE' | 'UPDATED';
  emittedAt: string;
}

export interface StorefrontLocationChangedEvent {
  storeId: string;
  reason: string;
  emittedAt: string;
}

export interface MarketplaceDiscoveryInvalidatedEvent {
  storeId?: string;
  productId?: string;
  reason: string;
  emittedAt: string;
}

export interface BuyerAddressChangedEvent {
  addressId: string;
  isDefault: boolean;
  hasCoordinates: boolean;
  action: 'CREATED' | 'UPDATED' | 'SELECTED' | 'DELETED';
  emittedAt: string;
}

export interface OrderUpdatedEvent {
  orderId: string;
  storeId: string;
  action: string;
  orderStatus?: string;
  fulfilmentStage?: string;
  deliveryStatus?: string | null;
  demoPaymentStatus?: string | null;
  reason?: string | null;
  emittedAt: string;
}

export interface DiscoveryEventPublisher {
  emitStorefrontAvailabilityChanged: (payload: Omit<StorefrontAvailabilityChangedEvent, 'emittedAt'>) => void;
  emitStorefrontInventoryChanged: (payload: Omit<StorefrontInventoryChangedEvent, 'emittedAt'>) => void;
  emitStorefrontLocationChanged: (payload: Omit<StorefrontLocationChangedEvent, 'emittedAt'>) => void;
  emitMarketplaceDiscoveryInvalidated: (payload: Omit<MarketplaceDiscoveryInvalidatedEvent, 'emittedAt'>) => void;
  emitBuyerAddressChanged: (
    buyerUserId: string,
    payload: Omit<BuyerAddressChangedEvent, 'emittedAt'>
  ) => void;
  emitOrderUpdated: (
    targets: { buyerId?: string | null; storeId?: string | null },
    payload: Omit<OrderUpdatedEvent, 'emittedAt'>
  ) => void;
}

export const NOOP_DISCOVERY_PUBLISHER: DiscoveryEventPublisher = {
  emitStorefrontAvailabilityChanged: () => {},
  emitStorefrontInventoryChanged: () => {},
  emitStorefrontLocationChanged: () => {},
  emitMarketplaceDiscoveryInvalidated: () => {},
  emitBuyerAddressChanged: () => {},
  emitOrderUpdated: () => {}
};

export interface DiscoverySocketHubDeps {
  io: SocketIOServer;
  config: GatewayConfig;
  customerPool: Pick<StrictPgPool, 'query'>;
  merchantPool?: Pick<StrictPgPool, 'query'>;
  isFanoutReady: () => boolean;
  enableRedisAdapter: boolean;
}

/**
 * Attaches the `/discovery` Socket.IO namespace alongside the existing chat hub.
 *
 * Security & privacy contract:
 *  - Public `discovery:marketplace` receives only non-PII store/catalogue/availability signals
 *    (no buyer IDs, no buyer addresses, no coordinates, and no numeric stock quantities).
 *  - Authenticated buyers (`handshake.auth.token` verified via Buyer JWT & DB `users` check)
 *    join `discovery:buyer:<userId>` to receive private `buyer.address.changed` sync events.
 *  - Shares `@socket.io/redis-adapter` on `io` for multi-instance fanout.
 */
export function attachDiscoverySocketHandlers(deps: DiscoverySocketHubDeps): {
  publisher: DiscoveryEventPublisher;
} {
  const { io, config, customerPool, merchantPool, isFanoutReady, enableRedisAdapter } = deps;
  const nsp = io.of('/discovery');

  nsp.use(async (socket: Socket, next) => {
    try {
      const queryPayload = socket.handshake.query as { token?: unknown } | undefined;
      if (queryPayload?.token !== undefined) {
        return next(new Error('UNAUTHORIZED: Authentication tokens must not be sent in query parameters.'));
      }

      const authPayload = socket.handshake.auth as { token?: unknown } | undefined;
      const rawToken = typeof authPayload?.token === 'string' ? authPayload.token.trim() : '';

      if (rawToken) {
        const verification = verifyAccessToken(rawToken, config);
        if (verification.ok && verification.principal.role === 'BUYER') {
          try {
            const userRes = await customerPool.query(
              `SELECT id FROM users WHERE id = $1 LIMIT 1`,
              [verification.principal.sub]
            );
            if (userRes.rows.length > 0) {
              socket.data.buyerUserId = String(userRes.rows[0].id);
            }
          } catch (err) {
            console.warn(`[SocketIO:Discovery] Buyer lookup degraded: ${sanitizeErrorForLog(err)}`);
          }
        } else if (verification.ok && verification.principal.role === 'SELLER' && merchantPool) {
          try {
            const membershipRes = await merchantPool.query(
              `SELECT sm.merchant_id
               FROM store_memberships sm
               JOIN seller_accounts sa ON sa.id = sm.seller_account_id
               WHERE sm.seller_account_id = $1
                 AND sm.status = 'ACTIVE'
                 AND sa.status = 'ACTIVE'`,
              [verification.principal.sub]
            );
            if (membershipRes.rows.length > 0) {
              socket.data.sellerStoreIds = membershipRes.rows.map((r: any) => String(r.merchant_id));
            }
          } catch (err) {
            console.warn(`[SocketIO:Discovery] Seller lookup degraded: ${sanitizeErrorForLog(err)}`);
          }
        }
      }

      return next();
    } catch (err) {
      return next(new Error(`UNAUTHORIZED: ${sanitizeErrorForLog(err)}`));
    }
  });

  nsp.on('connection', (socket: Socket) => {
    void socket.join(MARKETPLACE_DISCOVERY_ROOM);
    const buyerUserId = typeof socket.data.buyerUserId === 'string' ? socket.data.buyerUserId : null;
    if (buyerUserId) {
      void socket.join(getBuyerDiscoveryRoom(buyerUserId));
    }
    const sellerStoreIds = Array.isArray(socket.data.sellerStoreIds)
      ? (socket.data.sellerStoreIds as string[])
      : [];
    for (const storeId of sellerStoreIds) {
      if (storeId) {
        void socket.join(getStoreDiscoveryRoom(storeId));
      }
    }

    socket.on('discovery:ping', (ack?: (res: Record<string, unknown>) => void) => {
      if (typeof ack === 'function') {
        ack({
          ok: true,
          authenticatedBuyer: Boolean(buyerUserId),
          authenticatedSeller: sellerStoreIds.length > 0,
          fanoutReady: !enableRedisAdapter || isFanoutReady()
        });
      }
    });
  });

  const safeEmit = (room: string, event: string, payload: unknown) => {
    if (!enableRedisAdapter || isFanoutReady()) {
      nsp.to(room).emit(event, payload);
      return;
    }
    nsp.to(room).local.emit(event, payload);
  };

  const publisher: DiscoveryEventPublisher = {
    emitStorefrontAvailabilityChanged(payload) {
      safeEmit(MARKETPLACE_DISCOVERY_ROOM, 'storefront.availability.changed', {
        ...payload,
        emittedAt: new Date().toISOString()
      });
    },
    emitStorefrontInventoryChanged(payload) {
      safeEmit(MARKETPLACE_DISCOVERY_ROOM, 'storefront.inventory.changed', {
        ...payload,
        emittedAt: new Date().toISOString()
      });
    },
    emitStorefrontLocationChanged(payload) {
      safeEmit(MARKETPLACE_DISCOVERY_ROOM, 'storefront.location.changed', {
        ...payload,
        emittedAt: new Date().toISOString()
      });
    },
    emitMarketplaceDiscoveryInvalidated(payload) {
      safeEmit(MARKETPLACE_DISCOVERY_ROOM, 'marketplace.discovery.invalidated', {
        ...payload,
        emittedAt: new Date().toISOString()
      });
    },
    emitBuyerAddressChanged(buyerUserId, payload) {
      if (!buyerUserId) return;
      safeEmit(getBuyerDiscoveryRoom(buyerUserId), 'buyer.address.changed', {
        ...payload,
        emittedAt: new Date().toISOString()
      });
    },
    emitOrderUpdated(targets, payload) {
      const envelope = {
        ...payload,
        emittedAt: new Date().toISOString()
      };
      if (targets.buyerId) {
        safeEmit(getBuyerDiscoveryRoom(targets.buyerId), 'order.updated', envelope);
      }
      if (targets.storeId) {
        safeEmit(getStoreDiscoveryRoom(targets.storeId), 'order.updated', envelope);
      }
    }
  };

  return { publisher };
}
