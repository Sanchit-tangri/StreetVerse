import { Response, Router } from 'express';
import { StrictPgPool } from '../db/postgres';
import { GatewayConfig } from '../config/env';
import { AuthenticatedRequest, requireSellerJwt, requireStoreMembership } from '../middleware/authJwt';
import { classifyHttpError } from '../utils/infraErrors';
import {
  acceptOrder,
  getSellerOrderDetail,
  listSellerOrders,
  OrderDomainError,
  parseOrderListQuery,
  rejectOrder
} from '../services/orders';
import {
  DeliveryDomainError,
  getSellerOrderDelivery,
  markOrderReadyForPickup
} from '../services/deliveries';
import {
  confirmStorePickupCollection,
  FulfilmentDomainError,
  startOrderPacking
} from '../services/fulfilment';
import { DiscoveryEventPublisher, NOOP_DISCOVERY_PUBLISHER } from '../realtime/discoverySocket';

function handleSellerOrderError(res: Response, err: unknown) {
  if (err instanceof OrderDomainError) {
    return res.status(err.status).json({
      error: err.message,
      code: err.code,
      ...(err.details ? { details: err.details } : {})
    });
  }
  if (err instanceof DeliveryDomainError) {
    return res.status(err.status).json({
      error: err.message,
      code: err.code,
      ...(err.details ? { details: err.details } : {})
    });
  }
  if (err instanceof FulfilmentDomainError) {
    return res.status(err.status).json({
      error: err.message,
      code: err.code,
      ...(err.details ? { details: err.details } : {})
    });
  }
  const pgErr = err as { code?: string };
  if (pgErr?.code === '23505') {
    return res.status(409).json({
      error: 'A delivery simulation already exists for this order.',
      code: 'DELIVERY_CONFLICT'
    });
  }
  const mapped = classifyHttpError(err, { treatInvalidInputAs400: true });
  return res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
}

export function createSellerOrderRouter(
  pool: StrictPgPool,
  config: GatewayConfig,
  discoveryPublisher: DiscoveryEventPublisher = NOOP_DISCOVERY_PUBLISHER
): Router {
  const router = Router({ mergeParams: true });

  router.use(requireSellerJwt(config));

  const requireOrderManage = requireStoreMembership(pool, {
    requiredPermission: 'ORDER_MANAGE',
    getStoreId: (req) => req.params.storeId
  });

  // GET /api/v1/seller/stores/:storeId/orders
  router.get('/', requireOrderManage, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const filters = parseOrderListQuery((req.query || {}) as Record<string, unknown>);
      const result = await listSellerOrders(pool, {
        storeId: req.storeAccess!.storeId,
        ...filters
      });
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleSellerOrderError(res, err);
    }
  });

  // GET /api/v1/seller/stores/:storeId/orders/:orderId
  router.get('/:orderId', requireOrderManage, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const order = await getSellerOrderDetail(pool, {
        storeId: req.storeAccess!.storeId,
        orderId: String(req.params.orderId || '').trim()
      });
      return res.json({ success: true, order });
    } catch (err) {
      return handleSellerOrderError(res, err);
    }
  });

  // Phase 2.4C: simulated delivery state for a store order.
  router.get('/:orderId/delivery', requireOrderManage, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await getSellerOrderDelivery(pool, config, {
        storeId: req.storeAccess!.storeId,
        orderId: String(req.params.orderId || '').trim()
      });
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleSellerOrderError(res, err);
    }
  });

  // POST /api/v1/seller/stores/:storeId/orders/:orderId/ready-for-pickup
  // Creates the DEMO delivery simulation and assigns a simulated partner reference.
  router.post(
    '/:orderId/ready-for-pickup',
    requireOrderManage,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const result = await markOrderReadyForPickup(pool, config, {
          storeId: req.storeAccess!.storeId,
          orderId: String(req.params.orderId || '').trim(),
          actorSellerAccountId: req.auth!.sub
        });
        discoveryPublisher.emitOrderUpdated(
          { storeId: req.storeAccess!.storeId },
          {
            orderId: String(req.params.orderId || '').trim(),
            storeId: req.storeAccess!.storeId,
            action: 'SELLER_READY_FOR_PICKUP',
            fulfilmentStage: result.orderStage,
            deliveryStatus: result.delivery?.status ?? null
          }
        );
        return res.status(result.created ? 201 : 200).json({ success: true, ...result });
      } catch (err) {
        return handleSellerOrderError(res, err);
      }
    }
  );

  // POST /api/v1/seller/stores/:storeId/orders/:orderId/start-packing
  router.post(
    '/:orderId/start-packing',
    requireOrderManage,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const result = await startOrderPacking(pool, {
          storeId: req.storeAccess!.storeId,
          orderId: String(req.params.orderId || '').trim(),
          actorSellerAccountId: req.auth!.sub
        }, config);
        if (result.changed) {
          discoveryPublisher.emitOrderUpdated(
            { storeId: req.storeAccess!.storeId },
            {
              orderId: result.orderId,
              storeId: req.storeAccess!.storeId,
              action: 'SELLER_PACKING_STARTED',
              fulfilmentStage: result.fulfilmentStage
            }
          );
        }
        return res.json({ success: true, ...result });
      } catch (err) {
        return handleSellerOrderError(res, err);
      }
    }
  );

  // POST /api/v1/seller/stores/:storeId/orders/:orderId/confirm-collection
  router.post(
    '/:orderId/confirm-collection',
    requireOrderManage,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const result = await confirmStorePickupCollection(pool, {
          storeId: req.storeAccess!.storeId,
          orderId: String(req.params.orderId || '').trim(),
          actorSellerAccountId: req.auth!.sub,
          note: (req.body as { note?: unknown })?.note
        }, config);
        if (result.changed) {
          discoveryPublisher.emitOrderUpdated(
            { storeId: req.storeAccess!.storeId },
            {
              orderId: result.orderId,
              storeId: req.storeAccess!.storeId,
              action: 'STORE_PICKUP_COLLECTED',
              fulfilmentStage: result.fulfilmentStage
            }
          );
        }
        return res.json({ success: true, ...result });
      } catch (err) {
        return handleSellerOrderError(res, err);
      }
    }
  );

  // POST /api/v1/seller/stores/:storeId/orders/:orderId/accept
  router.post('/:orderId/accept', requireOrderManage, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await acceptOrder(pool, {
        storeId: req.storeAccess!.storeId,
        orderId: String(req.params.orderId || '').trim(),
        actorSellerAccountId: req.auth!.sub,
        paymentExpiryMinutes: config.orderPaymentExpiryMinutes
      });
      discoveryPublisher.emitOrderUpdated(
        { buyerId: result.order.buyerId, storeId: req.storeAccess!.storeId },
        {
          orderId: result.order.id,
          storeId: req.storeAccess!.storeId,
          action: 'SELLER_ORDER_ACCEPTED',
          orderStatus: result.order.status,
          fulfilmentStage: result.order.fulfilmentStage
        }
      );
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleSellerOrderError(res, err);
    }
  });

  // POST /api/v1/seller/stores/:storeId/orders/:orderId/reject
  router.post('/:orderId/reject', requireOrderManage, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const storeId = req.storeAccess!.storeId;
      const result = await rejectOrder(pool, {
        storeId,
        orderId: String(req.params.orderId || '').trim(),
        actorSellerAccountId: req.auth!.sub,
        reason: (req.body as { reason?: unknown })?.reason
      });
      discoveryPublisher.emitStorefrontInventoryChanged({
        storeId,
        availabilityStatus: 'UPDATED'
      });
      discoveryPublisher.emitOrderUpdated(
        { buyerId: result.order.buyerId, storeId },
        {
          orderId: result.order.id,
          storeId,
          action: 'SELLER_ORDER_REJECTED',
          orderStatus: result.order.status,
          fulfilmentStage: result.order.fulfilmentStage
        }
      );
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleSellerOrderError(res, err);
    }
  });

  return router;
}
