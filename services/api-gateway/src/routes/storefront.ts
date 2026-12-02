import { Response, Router } from 'express';
import { StrictPgPool } from '../db/postgres';
import { GatewayConfig } from '../config/env';
import { AuthenticatedRequest, requireSellerJwt, requireStoreMembership } from '../middleware/authJwt';
import { getStorefrontAvailability, updateStorefrontAvailability } from '../services/storefront';
import { DiscoveryEventPublisher, NOOP_DISCOVERY_PUBLISHER } from '../realtime/discoverySocket';

// =========================================================================
// Phase 2.12 Workstream B: Owner-Only Storefront Availability Routes
//
// Mounted at: /api/v1/seller/stores/:storeId/storefront
// =========================================================================

export function createStorefrontRouter(
  merchantPool: StrictPgPool,
  config: GatewayConfig,
  discoveryPublisher: DiscoveryEventPublisher = NOOP_DISCOVERY_PUBLISHER
): Router {
  const router = Router({ mergeParams: true });

  router.use(requireSellerJwt(config));
  router.use(
    requireStoreMembership(merchantPool, {
      allowedRoles: ['OWNER'],
      requiredPermission: 'STORE_SETTINGS_WRITE',
      getStoreId: (req) => req.params?.storeId
    })
  );

  // GET /api/v1/seller/stores/:storeId/storefront
  router.get('/', async (req: AuthenticatedRequest, res: Response) => {
    const storeId = req.storeAccess?.storeId;
    if (!storeId) {
      return res.status(401).json({ error: 'Store access context missing.', code: 'AUTH_REQUIRED' });
    }

    const result = await getStorefrontAvailability(merchantPool, config, { storeId });
    if (!result.ok) {
      return res.status(result.status).json({ error: result.error, code: result.code });
    }

    return res.status(200).json({
      success: true,
      storefront: result.data
    });
  });

  // PUT /api/v1/seller/stores/:storeId/storefront
  router.put('/', async (req: AuthenticatedRequest, res: Response) => {
    const storeId = req.storeAccess?.storeId;
    const sellerAccountId = req.auth?.sub;
    if (!storeId || !sellerAccountId) {
      return res.status(401).json({ error: 'Authentication required.', code: 'AUTH_REQUIRED' });
    }

    const result = await updateStorefrontAvailability(merchantPool, config, {
      storeId,
      actorSellerAccountId: sellerAccountId,
      body: req.body
    });
    if (!result.ok) {
      return res.status(result.status).json({ error: result.error, code: result.code });
    }

    if (result.data.changed) {
      discoveryPublisher.emitStorefrontAvailabilityChanged({
        storeId,
        isOpen: result.data.storefront.isOpen,
        reason: result.data.storefront.isOpen ? 'STOREFRONT_OPENED' : 'STOREFRONT_PAUSED'
      });
    }

    return res.status(200).json({
      success: true,
      changed: result.data.changed,
      storefront: result.data.storefront,
      message: result.data.storefront.isOpen
        ? 'Storefront is now OPEN to shoppers.'
        : 'Storefront is now PAUSED. Existing orders remain unaffected.'
    });
  });

  return router;
}
