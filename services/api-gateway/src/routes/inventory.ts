import { Response, Router } from 'express';
import { StrictPgPool } from '../db/postgres';
import { GatewayConfig } from '../config/env';
import { AuthenticatedRequest, requireSellerJwt, requireStoreMembership } from '../middleware/authJwt';
import { classifyHttpError } from '../utils/infraErrors';
import { DiscoveryEventPublisher, NOOP_DISCOVERY_PUBLISHER } from '../realtime/discoverySocket';
import {
  applyListingInventoryMutation,
  getListingInventoryDetail,
  getStoreInventorySummary,
  getSupplierReceiptDetail,
  initializeListingInventory,
  InventoryDomainError,
  InventoryMovementType,
  listInventoryMovements,
  listSupplierReceipts,
  parseInventoryMutationInput,
  parseMovementsListQuery,
  parseReceiptsListQuery,
  parseStoreInventoryQuery,
  parseSupplierReceiptInput,
  recordSupplierReceipt
} from '../services/inventory';

function handleInventoryError(res: Response, err: unknown) {
  if (err instanceof InventoryDomainError) {
    return res.status(err.status).json({
      error: err.message,
      code: err.code,
      ...(err.details ? { details: err.details } : {})
    });
  }
  const pgErr = err as { code?: string; constraint?: string };
  if (pgErr?.code === '23505') {
    if (pgErr.constraint === 'uq_supplier_receipts_reference' || String(pgErr.constraint || '').includes('receipts_reference')) {
      return res.status(409).json({
        error: 'A supplier receipt with this receiptReference already exists for this store.',
        code: 'DUPLICATE_SUPPLIER_RECEIPT'
      });
    }
    return res.status(409).json({
      error: 'Idempotency key or unique inventory reference conflict.',
      code: 'IDEMPOTENCY_KEY_CONFLICT'
    });
  }
  const mapped = classifyHttpError(err, { treatInvalidInputAs400: true });
  return res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
}

export function createInventoryRouter(
  pool: StrictPgPool,
  config: GatewayConfig,
  discoveryPublisher: DiscoveryEventPublisher = NOOP_DISCOVERY_PUBLISHER
): Router {
  const router = Router({ mergeParams: true });

  router.use(requireSellerJwt(config));

  const requireRead = requireStoreMembership(pool, {
    requiredPermission: 'INVENTORY_READ',
    getStoreId: (req) => req.params.storeId
  });
  const requireWrite = requireStoreMembership(pool, {
    requiredPermission: 'INVENTORY_WRITE',
    getStoreId: (req) => req.params.storeId
  });

  // =========================================================================
  // Read Endpoints (`INVENTORY_READ`)
  // =========================================================================

  router.get('/', requireRead, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const filters = parseStoreInventoryQuery((req.query || {}) as Record<string, unknown>);
      const result = await getStoreInventorySummary(pool, {
        storeId: req.storeAccess!.storeId,
        ...filters
      });
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleInventoryError(res, err);
    }
  });

  router.get('/listings/:listingId', requireRead, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await getListingInventoryDetail(pool, {
        storeId: req.storeAccess!.storeId,
        listingId: String(req.params.listingId || '').trim()
      });
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleInventoryError(res, err);
    }
  });

  router.get('/movements', requireRead, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const filters = parseMovementsListQuery((req.query || {}) as Record<string, unknown>);
      const result = await listInventoryMovements(pool, {
        storeId: req.storeAccess!.storeId,
        ...filters
      });
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleInventoryError(res, err);
    }
  });

  router.get('/receipts', requireRead, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const filters = parseReceiptsListQuery((req.query || {}) as Record<string, unknown>);
      const result = await listSupplierReceipts(pool, {
        storeId: req.storeAccess!.storeId,
        ...filters
      });
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleInventoryError(res, err);
    }
  });

  router.get('/receipts/:receiptId', requireRead, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await getSupplierReceiptDetail(pool, {
        storeId: req.storeAccess!.storeId,
        receiptId: String(req.params.receiptId || '').trim()
      });
      return res.json({ success: true, ...result });
    } catch (err) {
      return handleInventoryError(res, err);
    }
  });

  // =========================================================================
  // Write Endpoints (`INVENTORY_WRITE`)
  // =========================================================================

  router.post(
    '/listings/:listingId/initialize',
    requireWrite,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const storeId = req.storeAccess!.storeId;
        const listingId = String(req.params.listingId || '').trim();
        const result = await initializeListingInventory(pool, {
          storeId,
          listingId
        });
        if (result.initialized) {
          discoveryPublisher.emitStorefrontInventoryChanged({
            storeId,
            listingId,
            availabilityStatus:
              result.balance?.stock_status === 'IN_STOCK' ? 'AVAILABLE' : 'OUT_OF_STOCK'
          });
        }
        return res.status(result.initialized ? 201 : 200).json({ success: true, ...result });
      } catch (err) {
        return handleInventoryError(res, err);
      }
    }
  );

  async function handleListingMutationRoute(
    req: AuthenticatedRequest,
    res: Response,
    forcedMovementType?: InventoryMovementType
  ) {
    try {
      const storeId = req.storeAccess!.storeId;
      const listingId = String(req.params.listingId || '').trim();
      const input = parseInventoryMutationInput({
        forcedMovementType,
        body: (req.body || {}) as Record<string, unknown>,
        headerIdempotencyKey: req.headers['idempotency-key']
      });
      const result = await applyListingInventoryMutation(pool, {
        storeId,
        listingId,
        actorSellerAccountId: req.auth!.sub,
        input
      });
      if (!result.idempotentReplay) {
        discoveryPublisher.emitStorefrontInventoryChanged({
          storeId,
          listingId,
          availabilityStatus:
            result.balance?.stock_status === 'IN_STOCK' ? 'AVAILABLE' : 'OUT_OF_STOCK'
        });
      }
      return res.status(result.idempotentReplay ? 200 : 201).json({ success: true, ...result });
    } catch (err) {
      return handleInventoryError(res, err);
    }
  }

  router.post('/listings/:listingId/allocations', requireWrite, (req: AuthenticatedRequest, res: Response) =>
    handleListingMutationRoute(req, res, 'ONLINE_ALLOCATION')
  );

  router.post('/listings/:listingId/adjustments', requireWrite, (req: AuthenticatedRequest, res: Response) =>
    handleListingMutationRoute(req, res)
  );

  router.post(
    '/listings/:listingId/allocations/reduce',
    requireWrite,
    (req: AuthenticatedRequest, res: Response) => handleListingMutationRoute(req, res, 'ALLOCATION_REDUCTION')
  );

  router.post(
    '/listings/:listingId/walk-in-consumption',
    requireWrite,
    (req: AuthenticatedRequest, res: Response) => handleListingMutationRoute(req, res, 'WALK_IN_CONSUMPTION')
  );

  router.post(
    '/listings/:listingId/damage-expiry',
    requireWrite,
    (req: AuthenticatedRequest, res: Response) => handleListingMutationRoute(req, res, 'DAMAGE_EXPIRY')
  );

  router.post(
    '/listings/:listingId/corrections',
    requireWrite,
    (req: AuthenticatedRequest, res: Response) => handleListingMutationRoute(req, res, 'CORRECTION')
  );

  router.post('/receipts', requireWrite, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const input = parseSupplierReceiptInput(
        (req.body || {}) as Record<string, unknown>,
        req.headers['idempotency-key']
      );
      const storeId = req.storeAccess!.storeId;
      const result = await recordSupplierReceipt(pool, {
        storeId,
        actorSellerAccountId: req.auth!.sub,
        input
      });
      if (!result.idempotentReplay) {
        discoveryPublisher.emitStorefrontInventoryChanged({
          storeId,
          availabilityStatus: 'UPDATED'
        });
      }
      return res.status(result.idempotentReplay ? 200 : 201).json({ success: true, ...result });
    } catch (err) {
      return handleInventoryError(res, err);
    }
  });

  return router;
}
