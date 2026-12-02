import { Server as SocketIOServer, Socket } from 'socket.io';
import { GatewayConfig } from '../config/env';
import { StrictPgPool } from '../db/postgres';
import { verifyAccessToken } from '../middleware/authJwt';
import { sanitizeErrorForLog } from '../utils/infraErrors';

export const MARKETPLACE_DISCOVERY_ROOM = 'discovery:marketplace';

export function getBuyerDiscoveryRoom(buyerUserId: string): string {
  return `discovery:buyer:${buyerUserId}`;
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

export interface DiscoveryEventPublisher {
  emitStorefrontAvailabilityChanged: (payload: Omit<StorefrontAvailabilityChangedEvent, 'emittedAt'>) => void;
  emitStorefrontInventoryChanged: (payload: Omit<StorefrontInventoryChangedEvent, 'emittedAt'>) => void;
  emitStorefrontLocationChanged: (payload: Omit<StorefrontLocationChangedEvent, 'emittedAt'>) => void;
  emitMarketplaceDiscoveryInvalidated: (payload: Omit<MarketplaceDiscoveryInvalidatedEvent, 'emittedAt'>) => void;
  emitBuyerAddressChanged: (
    buyerUserId: string,
    payload: Omit<BuyerAddressChangedEvent, 'emittedAt'>
  ) => void;
}

export const NOOP_DISCOVERY_PUBLISHER: DiscoveryEventPublisher = {
  emitStorefrontAvailabilityChanged: () => {},
  emitStorefrontInventoryChanged: () => {},
  emitStorefrontLocationChanged: () => {},
  emitMarketplaceDiscoveryInvalidated: () => {},
  emitBuyerAddressChanged: () => {}
};

export interface DiscoverySocketHubDeps {
  io: SocketIOServer;
  config: GatewayConfig;
  customerPool: Pick<StrictPgPool, 'query'>;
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
  const { io, config, customerPool, isFanoutReady, enableRedisAdapter } = deps;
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

    socket.on('discovery:ping', (ack?: (res: Record<string, unknown>) => void) => {
      if (typeof ack === 'function') {
        ack({
          ok: true,
          authenticatedBuyer: Boolean(buyerUserId),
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
    }
  };

  return { publisher };
}
