import { Response, Router } from 'express';
import { StrictPgPool } from '../db/postgres';
import { GatewayConfig } from '../config/env';
import { AuthenticatedRequest, requireAdminJwt } from '../middleware/authJwt';
import { resolveVerifiedAdminActor } from '../services/adminAuth';
import {
  approveDemoOrderPayment,
  approveOrderForFulfilment,
  cancelAdminOrder,
  confirmAdminStorePickupCollection,
  FulfilmentDomainError,
  getAdminFulfilmentOrderDetail,
  getFulfilmentOptionsWithPricing,
  isDemoPaymentModeEnabled,
  listAdminDemoPricingAudit,
  listAdminFulfilmentQueue,
  listAdminUnpaidAndExpiredOrders,
  markAdminStorePickupReady,
  recordDemoOrderPayment,
  rejectDemoOrderPayment,
  rejectOrderForFulfilment,
  reverseDemoOrderPayment,
  updateAdminDemoPricing,
  updateBuyerUnpaidPolicy
} from '../services/fulfilment';
import { DeliveryDomainError, initiateAdminDemoDelivery } from '../services/deliveries';
import { createRazorpayClient, RazorpayClient } from '../services/razorpayClient';
import { classifyHttpError } from '../utils/infraErrors';
import { DiscoveryEventPublisher, NOOP_DISCOVERY_PUBLISHER } from '../realtime/discoverySocket';

function handleAdminFulfilmentError(res: Response, err: unknown) {
  if (err instanceof FulfilmentDomainError || err instanceof DeliveryDomainError) {
    return res.status(err.status).json({
      error: err.message,
      code: err.code,
      ...(err.details ? { details: err.details } : {})
    });
  }
  const pgErr = err as { code?: string };
  if (pgErr?.code === '23505') {
    return res.status(409).json({
      error: 'Concurrent fulfilment update conflict. Please refresh and retry.',
      code: 'FULFILMENT_CONFLICT'
    });
  }
  const mapped = classifyHttpError(err, { treatInvalidInputAs400: true });
  return res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
}

/**
 * Phase 2.11 Admin Fulfilment Approval, Demo Delivery Pricing & Unpaid/Expired Ops Router.
 * Mounted at `/api/v1/admin/fulfilment`.
 */
export function createAdminFulfilmentRouter(
  pool: StrictPgPool,
  config: GatewayConfig,
  razorpayClientArg?: RazorpayClient,
  discoveryPublisher: DiscoveryEventPublisher = NOOP_DISCOVERY_PUBLISHER
): Router {
  const router = Router();
  const razorpayClient = razorpayClientArg ?? createRazorpayClient(config);

  router.use(requireAdminJwt(pool, config));

  function requireFulfilmentAdmin(req: AuthenticatedRequest, res: Response) {
    const verified = resolveVerifiedAdminActor(req);
    if (!verified.ok) {
      res.status(verified.status).json({ error: verified.error, code: verified.code });
      return null;
    }
    if (!verified.actor.permissions.includes('DELIVERY_SIMULATION_MANAGE')) {
      res.status(403).json({
        error: 'Fulfilment & delivery operations permission is required.',
        code: 'ADMIN_PERMISSION_REQUIRED'
      });
      return null;
    }
    return verified.actor;
  }

  // GET /api/v1/admin/fulfilment/queue
  router.get('/queue', async (req: AuthenticatedRequest, res: Response) => {
    const actor = requireFulfilmentAdmin(req, res);
    if (!actor) return;
    try {
      const q = (req.query || {}) as Record<string, unknown>;
      const result = await listAdminFulfilmentQueue(pool, {
        section: typeof q.section === 'string' ? q.section : null,
        approvalStatus: typeof q.approvalStatus === 'string' ? q.approvalStatus : null,
        fulfilmentOption: typeof q.fulfilmentOption === 'string' ? q.fulfilmentOption : null,
        fulfilmentStage: typeof q.fulfilmentStage === 'string' ? q.fulfilmentStage : null,
        paymentMethod: typeof q.paymentMethod === 'string' ? q.paymentMethod : null,
        storeId: typeof q.storeId === 'string' ? q.storeId : null,
        dateFrom: typeof q.dateFrom === 'string' ? q.dateFrom : null,
        dateTo: typeof q.dateTo === 'string' ? q.dateTo : null,
        q: typeof q.q === 'string' ? q.q : null,
        limit: q.limit !== undefined ? Number(q.limit) : undefined,
        offset: q.offset !== undefined ? Number(q.offset) : undefined
      }, config);
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleAdminFulfilmentError(res, err);
    }
  });

  // GET /api/v1/admin/fulfilment/orders/:orderId
  router.get('/orders/:orderId', async (req: AuthenticatedRequest, res: Response) => {
    const actor = requireFulfilmentAdmin(req, res);
    if (!actor) return;
    try {
      const order = await getAdminFulfilmentOrderDetail(pool, {
        orderId: String(req.params.orderId || '').trim()
      }, config);
      return res.json({
        success: true,
        order,
        demoPaymentModeEnabled: isDemoPaymentModeEnabled(config)
      });
    } catch (err) {
      return handleAdminFulfilmentError(res, err);
    }
  });

  // POST /api/v1/admin/fulfilment/orders/:orderId/demo-payment-approve
  router.post('/orders/:orderId/demo-payment-approve', async (req: AuthenticatedRequest, res: Response) => {
    const actor = requireFulfilmentAdmin(req, res);
    if (!actor) return;
    try {
      const body = (req.body || {}) as { reason?: unknown; demoPaymentMethod?: unknown; amountMinor?: unknown };
      const result = await approveDemoOrderPayment(pool, config, {
        orderId: String(req.params.orderId || '').trim(),
        adminId: actor.actorId,
        reason: body.reason,
        demoPaymentMethod: body.demoPaymentMethod,
        amountMinor: body.amountMinor
      });
      if (result.changed && result.order) {
        discoveryPublisher.emitOrderUpdated(
          { buyerId: result.order.buyerId, storeId: result.order.storeId },
          {
            orderId: result.order.orderId,
            storeId: result.order.storeId,
            action: result.demoPaymentMethod === 'DEMO_CASH' ? 'DEMO_CASH_COLLECTED' : 'DEMO_UPI_CONFIRMED',
            orderStatus: result.order.orderStatus,
            fulfilmentStage: result.order.fulfilmentStage,
            demoPaymentStatus: result.order.effectiveDemoPaymentStatus
          }
        );
      }
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleAdminFulfilmentError(res, err);
    }
  });

  // POST /api/v1/admin/fulfilment/orders/:orderId/demo-payment-cash
  router.post('/orders/:orderId/demo-payment-cash', async (req: AuthenticatedRequest, res: Response) => {
    const actor = requireFulfilmentAdmin(req, res);
    if (!actor) return;
    try {
      const body = (req.body || {}) as { reason?: unknown; amountMinor?: unknown };
      const result = await recordDemoOrderPayment(pool, config, {
        orderId: String(req.params.orderId || '').trim(),
        adminId: actor.actorId,
        demoPaymentMethod: 'DEMO_CASH',
        amountMinor: body.amountMinor,
        reason: body.reason
      });
      if (result.changed && result.order) {
        discoveryPublisher.emitOrderUpdated(
          { buyerId: result.order.buyerId, storeId: result.order.storeId },
          {
            orderId: result.order.orderId,
            storeId: result.order.storeId,
            action: 'DEMO_CASH_COLLECTED',
            orderStatus: result.order.orderStatus,
            fulfilmentStage: result.order.fulfilmentStage,
            demoPaymentStatus: result.order.effectiveDemoPaymentStatus
          }
        );
      }
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleAdminFulfilmentError(res, err);
    }
  });

  // POST /api/v1/admin/fulfilment/orders/:orderId/demo-payment-upi
  router.post('/orders/:orderId/demo-payment-upi', async (req: AuthenticatedRequest, res: Response) => {
    const actor = requireFulfilmentAdmin(req, res);
    if (!actor) return;
    try {
      const body = (req.body || {}) as { reason?: unknown; amountMinor?: unknown };
      const result = await recordDemoOrderPayment(pool, config, {
        orderId: String(req.params.orderId || '').trim(),
        adminId: actor.actorId,
        demoPaymentMethod: 'DEMO_UPI',
        amountMinor: body.amountMinor,
        reason: body.reason
      });
      if (result.changed && result.order) {
        discoveryPublisher.emitOrderUpdated(
          { buyerId: result.order.buyerId, storeId: result.order.storeId },
          {
            orderId: result.order.orderId,
            storeId: result.order.storeId,
            action: 'DEMO_UPI_CONFIRMED',
            orderStatus: result.order.orderStatus,
            fulfilmentStage: result.order.fulfilmentStage,
            demoPaymentStatus: result.order.effectiveDemoPaymentStatus
          }
        );
      }
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleAdminFulfilmentError(res, err);
    }
  });

  // POST /api/v1/admin/fulfilment/orders/:orderId/demo-payment-reverse
  router.post('/orders/:orderId/demo-payment-reverse', async (req: AuthenticatedRequest, res: Response) => {
    const actor = requireFulfilmentAdmin(req, res);
    if (!actor) return;
    try {
      const body = (req.body || {}) as { reason?: unknown };
      const result = await reverseDemoOrderPayment(pool, config, {
        orderId: String(req.params.orderId || '').trim(),
        adminId: actor.actorId,
        reason: body.reason
      });
      if (result.changed && result.order) {
        discoveryPublisher.emitOrderUpdated(
          { buyerId: result.order.buyerId, storeId: result.order.storeId },
          {
            orderId: result.order.orderId,
            storeId: result.order.storeId,
            action: 'DEMO_PAYMENT_REVERSED',
            orderStatus: result.order.orderStatus,
            fulfilmentStage: result.order.fulfilmentStage,
            demoPaymentStatus: result.order.effectiveDemoPaymentStatus
          }
        );
      }
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleAdminFulfilmentError(res, err);
    }
  });

  // POST /api/v1/admin/fulfilment/orders/:orderId/demo-payment-reject
  router.post('/orders/:orderId/demo-payment-reject', async (req: AuthenticatedRequest, res: Response) => {
    const actor = requireFulfilmentAdmin(req, res);
    if (!actor) return;
    try {
      const body = (req.body || {}) as { reason?: unknown };
      const result = await rejectDemoOrderPayment(pool, config, {
        orderId: String(req.params.orderId || '').trim(),
        adminId: actor.actorId,
        reason: body.reason
      });
      if (result.changed && result.order) {
        discoveryPublisher.emitStorefrontInventoryChanged({
          storeId: result.order.storeId,
          availabilityStatus: 'UPDATED'
        });
        discoveryPublisher.emitOrderUpdated(
          { buyerId: result.order.buyerId, storeId: result.order.storeId },
          {
            orderId: result.order.orderId,
            storeId: result.order.storeId,
            action: 'DEMO_PAYMENT_REJECTED',
            orderStatus: result.order.orderStatus,
            fulfilmentStage: result.order.fulfilmentStage,
            demoPaymentStatus: result.order.effectiveDemoPaymentStatus
          }
        );
      }
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleAdminFulfilmentError(res, err);
    }
  });

  // POST /api/v1/admin/fulfilment/orders/:orderId/approve
  router.post('/orders/:orderId/approve', async (req: AuthenticatedRequest, res: Response) => {
    const actor = requireFulfilmentAdmin(req, res);
    if (!actor) return;
    try {
      const result = await approveOrderForFulfilment(pool, {
        orderId: String(req.params.orderId || '').trim(),
        adminId: actor.actorId,
        note: (req.body as { note?: unknown })?.note
      }, config);
      if (result.changed && result.order) {
        discoveryPublisher.emitOrderUpdated(
          { buyerId: result.order.buyerId, storeId: result.order.storeId },
          {
            orderId: result.order.orderId,
            storeId: result.order.storeId,
            action: 'ORDER_FULFILMENT_APPROVED',
            orderStatus: result.order.orderStatus,
            fulfilmentStage: result.order.fulfilmentStage
          }
        );
      }
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleAdminFulfilmentError(res, err);
    }
  });

  // POST /api/v1/admin/fulfilment/orders/:orderId/reject
  router.post('/orders/:orderId/reject', async (req: AuthenticatedRequest, res: Response) => {
    const actor = requireFulfilmentAdmin(req, res);
    if (!actor) return;
    try {
      const result = await rejectOrderForFulfilment(pool, config, razorpayClient, {
        orderId: String(req.params.orderId || '').trim(),
        adminId: actor.actorId,
        reason: (req.body as { reason?: unknown })?.reason
      });
      if (result.changed && result.order?.storeId) {
        discoveryPublisher.emitStorefrontInventoryChanged({
          storeId: result.order.storeId,
          availabilityStatus: 'UPDATED'
        });
        discoveryPublisher.emitOrderUpdated(
          { buyerId: result.order.buyerId, storeId: result.order.storeId },
          {
            orderId: result.order.orderId,
            storeId: result.order.storeId,
            action: 'ORDER_FULFILMENT_REJECTED',
            orderStatus: result.order.orderStatus,
            fulfilmentStage: result.order.fulfilmentStage
          }
        );
      }
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleAdminFulfilmentError(res, err);
    }
  });

  // POST /api/v1/admin/fulfilment/orders/:orderId/initiate-delivery
  router.post('/orders/:orderId/initiate-delivery', async (req: AuthenticatedRequest, res: Response) => {
    const actor = requireFulfilmentAdmin(req, res);
    if (!actor) return;
    try {
      const body = (req.body || {}) as { reason?: unknown; note?: unknown };
      const result = await initiateAdminDemoDelivery(pool, config, {
        orderId: String(req.params.orderId || '').trim(),
        actorAdminId: actor.actorId,
        reason: body.reason,
        note: body.note
      });
      if (result.created) {
        discoveryPublisher.emitOrderUpdated(
          { buyerId: result.buyerId, storeId: result.delivery.storeId },
          {
            orderId: result.delivery.orderId,
            storeId: result.delivery.storeId,
            action: 'ADMIN_DEMO_DELIVERY_INITIATED',
            fulfilmentStage: result.orderStage,
            deliveryStatus: result.delivery.status
          }
        );
      }
      return res.status(result.created ? 201 : 200).json({
        success: true,
        delivery: result.delivery,
        orderStage: result.orderStage,
        created: result.created,
        simulationEnabled: result.simulationEnabled
      });
    } catch (err) {
      return handleAdminFulfilmentError(res, err);
    }
  });

  // POST /api/v1/admin/fulfilment/orders/:orderId/pickup-ready
  router.post('/orders/:orderId/pickup-ready', async (req: AuthenticatedRequest, res: Response) => {
    const actor = requireFulfilmentAdmin(req, res);
    if (!actor) return;
    try {
      const result = await markAdminStorePickupReady(pool, {
        orderId: String(req.params.orderId || '').trim(),
        adminId: actor.actorId,
        note: (req.body as { note?: unknown })?.note
      }, config);
      if (result.changed && result.order) {
        discoveryPublisher.emitOrderUpdated(
          { buyerId: result.order.buyerId, storeId: result.order.storeId },
          {
            orderId: result.order.orderId,
            storeId: result.order.storeId,
            action: 'ADMIN_STORE_PICKUP_READY',
            fulfilmentStage: result.order.fulfilmentStage
          }
        );
      }
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleAdminFulfilmentError(res, err);
    }
  });

  // POST /api/v1/admin/fulfilment/orders/:orderId/confirm-collection
  router.post('/orders/:orderId/confirm-collection', async (req: AuthenticatedRequest, res: Response) => {
    const actor = requireFulfilmentAdmin(req, res);
    if (!actor) return;
    try {
      const result = await confirmAdminStorePickupCollection(pool, {
        orderId: String(req.params.orderId || '').trim(),
        adminId: actor.actorId,
        note: (req.body as { note?: unknown })?.note
      }, config);
      if (result.changed && result.order) {
        discoveryPublisher.emitStorefrontInventoryChanged({
          storeId: result.order.storeId,
          availabilityStatus: 'UPDATED'
        });
        discoveryPublisher.emitOrderUpdated(
          { buyerId: result.order.buyerId, storeId: result.order.storeId },
          {
            orderId: result.order.orderId,
            storeId: result.order.storeId,
            action: 'ADMIN_STORE_PICKUP_COLLECTED',
            fulfilmentStage: result.order.fulfilmentStage
          }
        );
      }
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleAdminFulfilmentError(res, err);
    }
  });

  // POST /api/v1/admin/fulfilment/orders/:orderId/cancel
  router.post('/orders/:orderId/cancel', async (req: AuthenticatedRequest, res: Response) => {
    const actor = requireFulfilmentAdmin(req, res);
    if (!actor) return;
    try {
      const result = await cancelAdminOrder(pool, {
        orderId: String(req.params.orderId || '').trim(),
        adminId: actor.actorId,
        reason: (req.body as { reason?: unknown })?.reason
      }, config);
      if (result.changed && result.order) {
        discoveryPublisher.emitStorefrontInventoryChanged({
          storeId: result.order.storeId,
          availabilityStatus: 'UPDATED'
        });
        discoveryPublisher.emitOrderUpdated(
          { buyerId: result.order.buyerId, storeId: result.order.storeId },
          {
            orderId: result.order.orderId,
            storeId: result.order.storeId,
            action: 'ADMIN_DEMO_ORDER_CANCELLED',
            orderStatus: result.order.orderStatus,
            fulfilmentStage: result.order.fulfilmentStage,
            deliveryStatus: result.order.deliveryStatus
          }
        );
      }
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleAdminFulfilmentError(res, err);
    }
  });

  // GET /api/v1/admin/fulfilment/delivery-pricing
  router.get('/delivery-pricing', async (req: AuthenticatedRequest, res: Response) => {
    const actor = requireFulfilmentAdmin(req, res);
    if (!actor) return;
    try {
      const [options, audit] = await Promise.all([
        getFulfilmentOptionsWithPricing(pool),
        listAdminDemoPricingAudit(pool, 30)
      ]);
      return res.json({ success: true, options, audit });
    } catch (err) {
      return handleAdminFulfilmentError(res, err);
    }
  });

  // PUT /api/v1/admin/fulfilment/delivery-pricing/:option
  router.put('/delivery-pricing/:option', async (req: AuthenticatedRequest, res: Response) => {
    const actor = requireFulfilmentAdmin(req, res);
    if (!actor) return;
    try {
      const body = (req.body || {}) as {
        feeStatus?: unknown;
        feeMinor?: unknown;
        note?: unknown;
        reason?: unknown;
      };
      const result = await updateAdminDemoPricing(pool, {
        adminId: actor.actorId,
        option: String(req.params.option || '').trim(),
        feeStatus: body.feeStatus,
        feeMinor: body.feeMinor,
        note: body.note,
        reason: body.reason
      });
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleAdminFulfilmentError(res, err);
    }
  });

  // GET /api/v1/admin/fulfilment/unpaid-expired
  router.get('/unpaid-expired', async (req: AuthenticatedRequest, res: Response) => {
    const actor = requireFulfilmentAdmin(req, res);
    if (!actor) return;
    try {
      const q = (req.query || {}) as Record<string, unknown>;
      const result = await listAdminUnpaidAndExpiredOrders(pool, config, {
        limit: q.limit !== undefined ? Number(q.limit) : undefined,
        offset: q.offset !== undefined ? Number(q.offset) : undefined
      });
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleAdminFulfilmentError(res, err);
    }
  });

  // PUT /api/v1/admin/fulfilment/unpaid-policies/:buyerId
  router.put('/unpaid-policies/:buyerId', async (req: AuthenticatedRequest, res: Response) => {
    const actor = requireFulfilmentAdmin(req, res);
    if (!actor) return;
    try {
      const body = (req.body || {}) as { softRestricted?: unknown; reason?: unknown };
      const policy = await updateBuyerUnpaidPolicy(pool, {
        adminId: actor.actorId,
        buyerId: String(req.params.buyerId || '').trim(),
        softRestricted: body.softRestricted,
        reason: body.reason
      });
      return res.json({ success: true, policy });
    } catch (err) {
      return handleAdminFulfilmentError(res, err);
    }
  });

  return router;
}
