import { Response, Router } from 'express';
import { StrictPgPool } from '../db/postgres';
import { GatewayConfig } from '../config/env';
import { AuthenticatedRequest, requireAdminJwt } from '../middleware/authJwt';
import { resolveVerifiedAdminActor } from '../services/adminAuth';
import {
  advanceDeliverySimulation,
  DeliveryAdminAction,
  DeliveryDomainError,
  getAdminDeliveryDetail,
  getAdminDeliverySummary,
  listAdminDeliveries
} from '../services/deliveries';
import { classifyHttpError } from '../utils/infraErrors';
import { DiscoveryEventPublisher, NOOP_DISCOVERY_PUBLISHER } from '../realtime/discoverySocket';

function handleDeliveryError(res: Response, err: unknown) {
  if (err instanceof DeliveryDomainError) {
    return res.status(err.status).json({
      error: err.message,
      code: err.code,
      ...(err.details ? { details: err.details } : {})
    });
  }
  const pgErr = err as { code?: string };
  if (pgErr?.code === '23505') {
    return res.status(409).json({
      error: 'Concurrent delivery update conflict. Please refresh and retry.',
      code: 'DELIVERY_CONFLICT'
    });
  }
  const mapped = classifyHttpError(err, { treatInvalidInputAs400: true });
  return res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
}

/**
 * Phase 2.4C Admin Delivery Operations.
 *
 * Everything here is an INTERNAL DEMONSTRATION. No external courier provider is contacted,
 * no rider is assigned, and no real delivery is booked. All actions require a live Admin
 * account with DELIVERY_SIMULATION_MANAGE and are audited in delivery_simulation_events.
 */
export function createAdminDeliveryRouter(
  pool: StrictPgPool,
  config: GatewayConfig,
  discoveryPublisher: DiscoveryEventPublisher = NOOP_DISCOVERY_PUBLISHER
): Router {
  const router = Router();

  router.use(requireAdminJwt(pool, config));

  function requireDeliveryPermission(req: AuthenticatedRequest, res: Response): boolean {
    const verified = resolveVerifiedAdminActor(req);
    if (!verified.ok) {
      res.status(verified.status).json({ error: verified.error, code: verified.code });
      return false;
    }
    if (!verified.actor.permissions.includes('DELIVERY_SIMULATION_MANAGE')) {
      res.status(403).json({
        error: 'Delivery simulation permission is required for this operation.',
        code: 'ADMIN_PERMISSION_REQUIRED'
      });
      return false;
    }
    return true;
  }

  // GET /api/v1/admin/deliveries/summary
  router.get('/summary', async (req: AuthenticatedRequest, res: Response) => {
    if (!requireDeliveryPermission(req, res)) return;
    try {
      const result = await getAdminDeliverySummary(pool, config);
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleDeliveryError(res, err);
    }
  });

  // GET /api/v1/admin/deliveries?status=&query=&limit=&offset=
  router.get('/', async (req: AuthenticatedRequest, res: Response) => {
    if (!requireDeliveryPermission(req, res)) return;
    try {
      const query = (req.query || {}) as Record<string, unknown>;
      const limitRaw = Number(query.limit ?? 20);
      const offsetRaw = Number(query.offset ?? 0);
      const result = await listAdminDeliveries(pool, config, {
        status: typeof query.status === 'string' ? query.status : null,
        query: typeof query.q === 'string' ? query.q : typeof query.query === 'string' ? query.query : null,
        limit: Number.isFinite(limitRaw) ? limitRaw : 20,
        offset: Number.isFinite(offsetRaw) ? offsetRaw : 0
      });
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleDeliveryError(res, err);
    }
  });

  // GET /api/v1/admin/deliveries/:deliveryId
  router.get('/:deliveryId', async (req: AuthenticatedRequest, res: Response) => {
    if (!requireDeliveryPermission(req, res)) return;
    try {
      const result = await getAdminDeliveryDetail(pool, config, {
        deliveryId: String(req.params.deliveryId || '').trim()
      });
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleDeliveryError(res, err);
    }
  });

  async function handleTransition(
    req: AuthenticatedRequest,
    res: Response,
    action: DeliveryAdminAction
  ): Promise<Response> {
    if (!requireDeliveryPermission(req, res)) return res;
    const verified = resolveVerifiedAdminActor(req);
    if (!verified.ok) {
      return res.status(verified.status).json({ error: verified.error, code: verified.code });
    }
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const result = await advanceDeliverySimulation(pool, config, {
        deliveryId: String(req.params.deliveryId || '').trim(),
        action,
        actorAdminId: verified.actor.actorId,
        reason: body.reason,
        note: body.note
      });
      if (result.changed && result.delivery) {
        discoveryPublisher.emitOrderUpdated(
          { buyerId: result.buyerId, storeId: result.delivery.storeId },
          {
            orderId: result.delivery.orderId,
            storeId: result.delivery.storeId,
            action: `DELIVERY_${result.delivery.status}`,
            deliveryStatus: result.delivery.status
          }
        );
      }
      return res.json({
        success: true,
        delivery: result.delivery,
        changed: result.changed,
        simulationEnabled: result.simulationEnabled
      });
    } catch (err) {
      return handleDeliveryError(res, err);
    }
  }

  router.post('/:deliveryId/pickup', (req: AuthenticatedRequest, res: Response) =>
    handleTransition(req, res, 'PICKUP')
  );
  router.post('/:deliveryId/out-for-delivery', (req: AuthenticatedRequest, res: Response) =>
    handleTransition(req, res, 'OUT_FOR_DELIVERY')
  );
  router.post('/:deliveryId/deliver', (req: AuthenticatedRequest, res: Response) =>
    handleTransition(req, res, 'DELIVER')
  );
  router.post('/:deliveryId/exception', (req: AuthenticatedRequest, res: Response) =>
    handleTransition(req, res, 'EXCEPTION')
  );
  router.post('/:deliveryId/resolve', (req: AuthenticatedRequest, res: Response) =>
    handleTransition(req, res, 'RESOLVE')
  );
  router.post('/:deliveryId/cancel', (req: AuthenticatedRequest, res: Response) =>
    handleTransition(req, res, 'CANCEL')
  );

  return router;
}
