import { StrictPgClient, StrictPgPool, withPgTransaction } from '../db/postgres';
import { GatewayConfig } from '../config/env';
import { STORE_UUID_REGEX } from './sellerRbac';
import { classifyHttpError, sanitizeErrorForLog } from '../utils/infraErrors';

// =========================================================================
// Phase 2.12 Workstream B: Storefront Availability & Activation Service
//
// Business & Security Invariants:
//   - Merchants remain `is_open = false` upon KYC approval until explicitly
//     opened by an authenticated store OWNER.
//   - Only approved, non-suspended stores may open (`merchants.is_open = true`).
//   - Opening or pausing updates only storefront availability; existing orders
//     are never cancelled or mutated when a storefront is paused.
//   - Every transition writes an append-only audit event to
//     `store_onboarding_audit_events`.
//   - Subscription enforcement checks remain disabled when
//     `SUBSCRIPTION_ENFORCEMENT_ENABLED=false`.
// =========================================================================

export type StorefrontAvailabilityState =
  | 'OPEN'
  | 'CLOSED_ELIGIBLE'
  | 'SUSPENDED'
  | 'KYC_NOT_APPROVED';

export interface StorefrontAvailabilityView {
  storeId: string;
  businessName: string;
  category: string;
  isOpen: boolean;
  isVerified: boolean;
  kycStatus: string;
  isSuspended: boolean;
  suspensionReason: string | null;
  storefrontStatus: StorefrontAvailabilityState;
  canOpen: boolean;
  canPause: boolean;
  openBlockedCode: string | null;
  openBlockedReason: string | null;
  activeListingsCount: number;
  inStockListingsCount: number;
  eligibleDiscoverableListingsCount: number;
  hasActiveListings: boolean;
  hasEligibleDiscoverableListings: boolean;
  discoverableInBuyerCatalogue: boolean;
  noListingsWarning: string | null;
  subscriptionEnforcementEnabled: boolean;
}

export type StorefrontServiceResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: 400 | 403 | 404 | 409 | 503; code: string; error: string };

export const NO_ELIGIBLE_LISTINGS_WARNING =
  'Your storefront is open, but customers may not find it until you add eligible products and inventory.';

export function evaluateStorefrontActivationEligibility(input: {
  kycStatus: string;
  isVerified: boolean;
  subscriptionEnforcementEnabled?: boolean;
}): {
  canOpen: boolean;
  isSuspended: boolean;
  code: string | null;
  reason: string | null;
} {
  const kycStatus = String(input.kycStatus || 'PENDING_SUBMISSION').toUpperCase();
  if (kycStatus === 'SUSPENDED') {
    return {
      canOpen: false,
      isSuspended: true,
      code: 'STORE_SUSPENDED',
      reason:
        'Suspended stores cannot open their storefront until Admin explicitly reviews your corrective response and reactivates the store.'
    };
  }
  if (kycStatus !== 'APPROVED' || !input.isVerified) {
    return {
      canOpen: false,
      isSuspended: false,
      code: 'STORE_KYC_APPROVAL_REQUIRED',
      reason: 'Your storefront can only be opened after Admin KYC verification is APPROVED.'
    };
  }
  return {
    canOpen: true,
    isSuspended: false,
    code: null,
    reason: null
  };
}

export function parseStorefrontAvailabilityInput(body: unknown):
  | { ok: true; targetOpen: boolean; reason: string | null }
  | { ok: false; error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Request body must specify action ("OPEN" or "PAUSE") or isOpen (boolean).' };
  }
  const b = body as Record<string, unknown>;
  let actionTarget: boolean | null = null;
  if (b.action !== undefined) {
    if (typeof b.action !== 'string') {
      return { ok: false, error: 'action must be "OPEN" or "PAUSE".' };
    }
    const norm = b.action.trim().toUpperCase();
    if (norm === 'OPEN') actionTarget = true;
    else if (norm === 'PAUSE' || norm === 'CLOSE') actionTarget = false;
    else return { ok: false, error: 'action must be "OPEN" or "PAUSE".' };
  }

  let boolTarget: boolean | null = null;
  if (b.isOpen !== undefined) {
    if (typeof b.isOpen !== 'boolean') {
      return { ok: false, error: 'isOpen must be a boolean.' };
    }
    boolTarget = b.isOpen;
  }

  if (actionTarget !== null && boolTarget !== null && actionTarget !== boolTarget) {
    return { ok: false, error: 'Conflicting action and isOpen values supplied.' };
  }

  const resolved = actionTarget ?? boolTarget;
  if (resolved === null) {
    return { ok: false, error: 'Either action ("OPEN" | "PAUSE") or isOpen (boolean) is required.' };
  }

  let reason: string | null = null;
  if (b.reason !== undefined && b.reason !== null) {
    if (typeof b.reason !== 'string') {
      return { ok: false, error: 'reason must be a string when provided.' };
    }
    const trimmed = b.reason.trim();
    if (trimmed.length > 300) {
      return { ok: false, error: 'reason must not exceed 300 characters.' };
    }
    reason = trimmed || null;
  }

  return { ok: true, targetOpen: resolved, reason };
}

async function computeStorefrontView(
  client: Pick<StrictPgClient, 'query'>,
  config: Pick<GatewayConfig, 'subscriptionEnforcementEnabled'>,
  merchantId: string,
  lockedMerchantRow?: any
): Promise<StorefrontServiceResult<StorefrontAvailabilityView>> {
  let mRow = lockedMerchantRow;
  if (!mRow) {
    const mRes = await client.query(
      `SELECT id, business_name, category, is_open, is_verified
       FROM merchants
       WHERE id = $1
       LIMIT 1`,
      [merchantId]
    );
    if (mRes.rows.length === 0) {
      return { ok: false, status: 404, code: 'STORE_NOT_FOUND', error: 'Merchant store not found.' };
    }
    mRow = mRes.rows[0];
  }

  const profRes = await client.query(
    `SELECT status, suspension_reason
     FROM store_onboarding_profiles
     WHERE merchant_id = $1
     LIMIT 1`,
    [merchantId]
  );
  const countsRes = await client.query(
    `SELECT
       COUNT(*)::int AS active_listings_count,
       COUNT(*) FILTER (WHERE inv.listing_id IS NULL OR inv.available_quantity > 0)::int AS in_stock_listings_count
     FROM store_product_listings l
     LEFT JOIN catalogue_products p ON p.id = l.catalogue_product_id
     LEFT JOIN catalogue_product_variants cv ON cv.id = l.catalogue_variant_id
     LEFT JOIN store_specific_products ssp ON ssp.id = l.store_specific_product_id
     LEFT JOIN store_specific_product_variants ssv ON ssv.id = l.store_specific_variant_id
     LEFT JOIN store_listing_inventory inv ON inv.listing_id = l.id AND inv.merchant_id = l.merchant_id
     WHERE l.merchant_id = $1
       AND l.status = 'ACTIVE'
       AND l.is_available = true
       AND (
         (l.catalogue_product_id IS NOT NULL AND p.status = 'ACTIVE' AND (l.catalogue_variant_id IS NULL OR cv.status = 'ACTIVE'))
         OR
         (l.store_specific_product_id IS NOT NULL AND ssp.status = 'ACTIVE' AND (l.store_specific_variant_id IS NULL OR ssv.status = 'ACTIVE'))
       )`,
    [merchantId]
  );

  const prof = profRes.rows[0] ?? null;
  const kycStatus = prof ? String(prof.status) : 'PENDING_SUBMISSION';
  const suspensionReason = prof?.suspension_reason ? String(prof.suspension_reason) : null;
  const isOpen = Boolean(mRow.is_open);
  const isVerified = Boolean(mRow.is_verified);

  const elig = evaluateStorefrontActivationEligibility({
    kycStatus,
    isVerified,
    subscriptionEnforcementEnabled: config.subscriptionEnforcementEnabled
  });

  const cRow = countsRes.rows[0] ?? {};
  const activeListingsCount = Number(cRow.active_listings_count ?? 0);
  const inStockListingsCount = Number(cRow.in_stock_listings_count ?? 0);
  const eligibleDiscoverableListingsCount = inStockListingsCount;

  const storefrontStatus: StorefrontAvailabilityState = elig.isSuspended
    ? 'SUSPENDED'
    : !elig.canOpen
      ? 'KYC_NOT_APPROVED'
      : isOpen
        ? 'OPEN'
        : 'CLOSED_ELIGIBLE';

  const discoverableInBuyerCatalogue =
    isOpen && kycStatus === 'APPROVED' && isVerified && eligibleDiscoverableListingsCount > 0;
  const noListingsWarning =
    isOpen && elig.canOpen && eligibleDiscoverableListingsCount === 0
      ? NO_ELIGIBLE_LISTINGS_WARNING
      : null;

  return {
    ok: true,
    data: {
      storeId: String(mRow.id),
      businessName: String(mRow.business_name || ''),
      category: String(mRow.category || '').toUpperCase(),
      isOpen,
      isVerified,
      kycStatus,
      isSuspended: elig.isSuspended,
      suspensionReason,
      storefrontStatus,
      canOpen: elig.canOpen && !isOpen,
      canPause: isOpen,
      openBlockedCode: elig.canOpen ? null : elig.code,
      openBlockedReason: elig.canOpen ? null : elig.reason,
      activeListingsCount,
      inStockListingsCount,
      eligibleDiscoverableListingsCount,
      hasActiveListings: activeListingsCount > 0,
      hasEligibleDiscoverableListings: eligibleDiscoverableListingsCount > 0,
      discoverableInBuyerCatalogue,
      noListingsWarning,
      subscriptionEnforcementEnabled: Boolean(config.subscriptionEnforcementEnabled)
    }
  };
}

export async function getStorefrontAvailability(
  merchantPool: StrictPgPool,
  config: Pick<GatewayConfig, 'subscriptionEnforcementEnabled'>,
  params: { storeId: string }
): Promise<StorefrontServiceResult<StorefrontAvailabilityView>> {
  const storeId = typeof params.storeId === 'string' ? params.storeId.trim() : '';
  if (!STORE_UUID_REGEX.test(storeId)) {
    return { ok: false, status: 400, code: 'INVALID_STORE_ID', error: 'Valid store UUID is required.' };
  }
  try {
    return await computeStorefrontView(merchantPool, config, storeId);
  } catch (err) {
    const mapped = classifyHttpError(err, { treatInvalidInputAs400: true });
    if (mapped.status === 503 || mapped.status === 400) {
      return { ok: false, status: mapped.status as 400 | 503, code: mapped.code, error: mapped.message };
    }
    console.error(`[Storefront:get] Unexpected error: ${sanitizeErrorForLog(err)}`);
    return { ok: false, status: 503, code: 'INTERNAL_ERROR', error: 'Unable to fetch storefront status.' };
  }
}

export async function updateStorefrontAvailability(
  merchantPool: StrictPgPool,
  config: Pick<GatewayConfig, 'subscriptionEnforcementEnabled'>,
  params: {
    storeId: string;
    actorSellerAccountId: string;
    body: unknown;
  }
): Promise<StorefrontServiceResult<{ storefront: StorefrontAvailabilityView; changed: boolean }>> {
  const storeId = typeof params.storeId === 'string' ? params.storeId.trim() : '';
  if (!STORE_UUID_REGEX.test(storeId)) {
    return { ok: false, status: 400, code: 'INVALID_STORE_ID', error: 'Valid store UUID is required.' };
  }
  const sellerAccountId =
    typeof params.actorSellerAccountId === 'string' ? params.actorSellerAccountId.trim() : '';
  if (!STORE_UUID_REGEX.test(sellerAccountId)) {
    return { ok: false, status: 403, code: 'SELLER_AUTH_REQUIRED', error: 'Authenticated Seller ID missing.' };
  }

  const parsed = parseStorefrontAvailabilityInput(params.body);
  if (!parsed.ok) {
    return { ok: false, status: 400, code: 'INVALID_STOREFRONT_ACTION', error: parsed.error };
  }
  const { targetOpen, reason } = parsed;

  try {
    return await withPgTransaction(merchantPool, async (client) => {
      const mRes = await client.query(
        `SELECT id, business_name, category, is_open, is_verified
         FROM merchants
         WHERE id = $1
         FOR UPDATE`,
        [storeId]
      );
      if (mRes.rows.length === 0) {
        return { ok: false, status: 404, code: 'STORE_NOT_FOUND', error: 'Merchant store not found.' };
      }
      const merchant = mRes.rows[0];
      const previousIsOpen = Boolean(merchant.is_open);

      const profRes = await client.query(
        `SELECT status
         FROM store_onboarding_profiles
         WHERE merchant_id = $1
         LIMIT 1`,
        [storeId]
      );
      const kycStatus = profRes.rows[0] ? String(profRes.rows[0].status) : 'PENDING_SUBMISSION';

      if (targetOpen) {
        const elig = evaluateStorefrontActivationEligibility({
          kycStatus,
          isVerified: Boolean(merchant.is_verified),
          subscriptionEnforcementEnabled: config.subscriptionEnforcementEnabled
        });
        if (!elig.canOpen) {
          return {
            ok: false,
            status: 409,
            code: elig.code || 'STOREFRONT_ACTIVATION_BLOCKED',
            error: elig.reason || 'Storefront cannot be opened in its current compliance or KYC state.'
          };
        }
      }

      let changed = false;
      if (previousIsOpen !== targetOpen) {
        await client.query(
          `UPDATE merchants
           SET is_open = $2
           WHERE id = $1`,
          [storeId, targetOpen]
        );
        merchant.is_open = targetOpen;
        changed = true;

        await client.query(
          `INSERT INTO store_onboarding_audit_events
             (merchant_id, actor_type, actor_id, event_type, event_metadata)
           VALUES ($1, 'SELLER', $2, $3, $4::jsonb)`,
          [
            storeId,
            sellerAccountId,
            targetOpen ? 'STOREFRONT_OPENED' : 'STOREFRONT_PAUSED',
            JSON.stringify({
              previousIsOpen,
              newIsOpen: targetOpen,
              kycStatus,
              reason
            })
          ]
        );
      }

      const viewRes = await computeStorefrontView(client, config, storeId, merchant);
      if (!viewRes.ok) {
        return viewRes;
      }

      return {
        ok: true,
        data: {
          storefront: viewRes.data,
          changed
        }
      };
    });
  } catch (err) {
    const pgErr = err as { code?: string; message?: string };
    if (pgErr?.code === '23514' && typeof pgErr.message === 'string' && pgErr.message.includes('Suspended store')) {
      return {
        ok: false,
        status: 409,
        code: 'STORE_SUSPENDED',
        error:
          'Suspended stores cannot open their storefront until Admin explicitly reviews your corrective response and reactivates the store.'
      };
    }
    const mapped = classifyHttpError(err, { treatInvalidInputAs400: true });
    if (mapped.status === 503 || mapped.status === 400 || mapped.status === 409) {
      return { ok: false, status: mapped.status as 400 | 409 | 503, code: mapped.code, error: mapped.message };
    }
    console.error(`[Storefront:update] Unexpected error: ${sanitizeErrorForLog(err)}`);
    return { ok: false, status: 503, code: 'INTERNAL_ERROR', error: 'Unable to update storefront availability.' };
  }
}
