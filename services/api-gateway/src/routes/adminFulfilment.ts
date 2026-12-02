import { Response, Router } from 'express';
import { StrictPgPool } from '../db/postgres';
import { GatewayConfig } from '../config/env';
import { AuthenticatedRequest, requireAdminJwt } from '../middleware/authJwt';
import { resolveVerifiedAdminActor } from '../services/adminAuth';
import {
  approveDemoOrderPayment,
  approveOrderForFulfilment,
  FulfilmentDomainError,
  getAdminFulfilmentOrderDetail,
  getFulfilmentOptionsWithPricing,
  isDemoPaymentModeEnabled,
  listAdminDemoPricingAudit,
  listAdminFulfilmentQueue,
  listAdminUnpaidAndExpiredOrders,
  rejectOrderForFulfilment,
  updateAdminDemoPricing,
  updateBuyerUnpaidPolicy
} from '../services/fulfilment';
import { createRazorpayClient, RazorpayClient } from '../services/razorpayClient';
import { classifyHttpError } from '../utils/infraErrors';
import { DiscoveryEventPublisher, NOOP_DISCOVERY_PUBLISHER } from '../realtime/discoverySocket';

function handleAdminFulfilmentError(res: Response, err: unknown) {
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
      const result = await approveDemoOrderPayment(pool, config, {
        orderId: String(req.params.orderId || '').trim(),
        adminId: actor.actorId,
        reason: (req.body as { reason?: unknown })?.reason
      });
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
