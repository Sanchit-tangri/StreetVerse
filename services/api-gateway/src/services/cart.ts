import { StrictPgClient, StrictPgPool, withPgTransaction } from '../db/postgres';
import { UUID_REGEX } from './inventory';
import {
  DemoFulfilmentPricingOption,
  FulfilmentOption,
  getFulfilmentOptionsWithPricing,
  parseFulfilmentOption,
  resolveFulfilmentFeeForOrder
} from './fulfilment';

// ===========================================================================
// Phase 2.3A/B: Cart Domain Error
// ===========================================================================

export class CartDomainError extends Error {
  public readonly status: 400 | 404 | 409;
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    status: 400 | 404 | 409,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'CartDomainError';
    this.code = code;
    this.status = status;
    this.details = details;
    Object.setPrototypeOf(this, CartDomainError.prototype);
  }
}

// ===========================================================================
// Types & Money Helpers
// ===========================================================================

export type CartItemAvailabilityStatus =
  | 'AVAILABLE'
  | 'INSUFFICIENT_STOCK'
  | 'OUT_OF_STOCK'
  | 'NOT_TRACKED'
  | 'LISTING_UNAVAILABLE'
  | 'STORE_UNAVAILABLE';

export function priceToMinor(price: number | string): number {
  const num = typeof price === 'number' ? price : Number(String(price).trim());
  if (!Number.isFinite(num) || num < 0) {
    throw new CartDomainError('INVALID_PRICE', 400, 'Listing price must be a non-negative number.');
  }
  return Math.round(num * 100);
}

export function minorToPrice(minor: number): number {
  return Number((minor / 100).toFixed(2));
}

export function resolveFirstImageUrl(listingImages: unknown, productImages: unknown): string | null {
  for (const list of [listingImages, productImages]) {
    if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item === 'string' && item.trim()) {
          return item.trim();
        }
      }
    }
  }
  return null;
}

export interface CartItem {
  id: string;
  listingId: string;
  title: string;
  variantName: string | null;
  imageUrl: string | null;
  quantity: number;
  priceMinor: number;
  price: number;
  currentPriceMinor: number;
  currentPrice: number;
  priceChanged: boolean;
  lineTotalMinor: number;
  availabilityStatus: CartItemAvailabilityStatus;
  hasSufficientStock: boolean;
  snapshot: Record<string, unknown>;
  addedAt: string;
  updatedAt: string;
}

export interface Cart {
  id: string | null;
  buyerId: string;
  storeId: string | null;
  storeName: string | null;
  status: 'ACTIVE' | 'CHECKED_OUT' | 'ABANDONED';
  items: CartItem[];
  itemCount: number;
  subtotalMinor: number;
  currentSubtotalMinor: number;
  hasPriceChanges: boolean;
  hasUnavailableItems: boolean;
  canProceedToCheckout: boolean;
  activeOtherStoreId?: string | null;
  activeOtherStoreName?: string | null;
  deliveryFeeStatus: 'UNCONFIGURED';
  deliveryFeeMinor: null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface CheckoutLineItem {
  listingId: string;
  listingTitle: string;
  variantName: string | null;
  imageUrl: string | null;
  requestedQty: number;
  hasSufficientStock: boolean;
  availabilityStatus: CartItemAvailabilityStatus;
  currentPriceMinor: number;
  cartPriceMinor: number;
  priceChanged: boolean;
  availabilityChanged: boolean;
  listingStatus: string;
  reason: string | null;
}

export interface CheckoutPreviewResult {
  cartId: string;
  storeId: string;
  storeName: string;
  lines: CheckoutLineItem[];
  subtotalMinor: number;
  selectedFulfilmentOption: FulfilmentOption;
  fulfilmentOptions: DemoFulfilmentPricingOption[];
  deliveryFeeStatus: 'UNCONFIGURED' | 'CONFIGURED';
  deliveryFeeMinor: number | null;
  totalMinor: number;
  hasChanges: boolean;
  changesSummary: string[];
}

// ===========================================================================
// Input Parsers
// ===========================================================================

export function parseCartUuid(value: unknown, fieldName: string): string {
  const str = typeof value === 'string' ? value.trim() : '';
  if (!UUID_REGEX.test(str)) {
    throw new CartDomainError('INVALID_INPUT', 400, `${fieldName} must be a valid UUID.`);
  }
  return str;
}

export function parseCartQuantity(value: unknown, fieldName = 'quantity', max = 100): number {
  if (typeof value === 'string' && !/^\d+$/.test(value.trim())) {
    throw new CartDomainError('INVALID_QUANTITY', 400, `${fieldName} must be an integer between 1 and ${max}.`);
  }
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value.trim()) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 1 || n > max) {
    throw new CartDomainError('INVALID_QUANTITY', 400, `${fieldName} must be an integer between 1 and ${max}.`);
  }
  return n;
}

// ===========================================================================
// Internal Helpers
// ===========================================================================

interface ListingWithStoreRow {
  id: string;
  merchant_id: string;
  title: string;
  price: string | number;
  status: string;
  is_available: boolean;
  listing_images: unknown;
  product_images: unknown;
  catalogue_product_id: string | null;
  catalogue_variant_id: string | null;
  store_specific_product_id: string | null;
  store_specific_variant_id: string | null;
  store_name: string;
  store_is_open: boolean;
  onboarding_status: string | null;
  product_name: string | null;
  product_category: string | null;
  variant_name: string | null;
  parent_product_active: boolean;
}

function deriveCartAvailabilityStatus(params: {
  storeApproved: boolean;
  storeOpen: boolean;
  listingStatus: string;
  isAvailable: boolean;
  parentActive: boolean;
  inventoryTracked: boolean;
  availableQty: number;
  requestedQty: number;
}): { status: CartItemAvailabilityStatus; hasSufficientStock: boolean } {
  if (!params.storeApproved || !params.storeOpen) {
    return { status: 'STORE_UNAVAILABLE', hasSufficientStock: false };
  }
  if (params.listingStatus !== 'ACTIVE' || !params.isAvailable || !params.parentActive) {
    return { status: 'LISTING_UNAVAILABLE', hasSufficientStock: false };
  }
  if (!params.inventoryTracked) {
    return { status: 'NOT_TRACKED', hasSufficientStock: false };
  }
  if (params.availableQty <= 0) {
    return { status: 'OUT_OF_STOCK', hasSufficientStock: false };
  }
  if (params.availableQty < params.requestedQty) {
    return { status: 'INSUFFICIENT_STOCK', hasSufficientStock: false };
  }
  return { status: 'AVAILABLE', hasSufficientStock: true };
}

async function lockListingAndStoreForCart(
  client: StrictPgClient,
  listingId: string
): Promise<ListingWithStoreRow> {
  const res = await client.query(
    `SELECT spl.id,
            spl.merchant_id,
            spl.title,
            spl.price,
            spl.status,
            spl.is_available,
            spl.images AS listing_images,
            COALESCE(
              NULLIF(ssp.images, '[]'::jsonb),
              CASE
                WHEN p.image_url IS NOT NULL AND btrim(p.image_url) <> ''
                  THEN jsonb_build_array(p.image_url)
                ELSE '[]'::jsonb
              END
            ) AS product_images,
            spl.catalogue_product_id,
            spl.catalogue_variant_id,
            spl.store_specific_product_id,
            spl.store_specific_variant_id,
            m.business_name AS store_name,
            m.is_open AS store_is_open,
            sop.status AS onboarding_status,
            COALESCE(p.name, ssp.name) AS product_name,
            COALESCE(p.category, ssp.category) AS product_category,
            COALESCE(cv.name, ssv.name) AS variant_name,
            (
              (spl.catalogue_product_id IS NOT NULL AND p.status = 'ACTIVE' AND (spl.catalogue_variant_id IS NULL OR cv.status = 'ACTIVE'))
              OR
              (spl.store_specific_product_id IS NOT NULL AND ssp.status = 'ACTIVE' AND (spl.store_specific_variant_id IS NULL OR ssv.status = 'ACTIVE'))
            ) AS parent_product_active
     FROM store_product_listings spl
     JOIN merchants m ON m.id = spl.merchant_id
     LEFT JOIN store_onboarding_profiles sop ON sop.merchant_id = m.id
     LEFT JOIN catalogue_products p ON p.id = spl.catalogue_product_id
     LEFT JOIN catalogue_product_variants cv ON cv.id = spl.catalogue_variant_id
     LEFT JOIN store_specific_products ssp ON ssp.id = spl.store_specific_product_id
     LEFT JOIN store_specific_product_variants ssv ON ssv.id = spl.store_specific_variant_id
     WHERE spl.id = $1
     FOR UPDATE OF spl`,
    [listingId]
  );

  if (res.rows.length === 0) {
    throw new CartDomainError('LISTING_NOT_FOUND', 404, 'Product listing not found.');
  }
  return res.rows[0] as ListingWithStoreRow;
}

async function ensureSingleMerchantCartInTx(
  client: StrictPgClient,
  params: { buyerId: string; storeId: string; replaceCart?: boolean }
): Promise<{ cartId: string; created: boolean }> {
  const { buyerId, storeId, replaceCart = false } = params;

  const existingRes = await client.query(
    `SELECT c.id, c.store_id, m.business_name AS store_name
     FROM buyer_carts c
     JOIN merchants m ON m.id = c.store_id
     WHERE c.buyer_id = $1 AND c.status = 'ACTIVE'
     FOR UPDATE OF c`,
    [buyerId]
  );

  if (existingRes.rows.length === 0) {
    const ins = await client.query(
      `INSERT INTO buyer_carts (buyer_id, store_id, status)
       VALUES ($1, $2, 'ACTIVE')
       RETURNING id`,
      [buyerId, storeId]
    );
    return { cartId: String(ins.rows[0].id), created: true };
  }

  const existing = existingRes.rows[0] as { id: string; store_id: string; store_name: string };
  if (existing.store_id === storeId) {
    return { cartId: String(existing.id), created: false };
  }

  const countRes = await client.query(
    `SELECT COUNT(*)::int AS cnt FROM buyer_cart_items WHERE cart_id = $1`,
    [existing.id]
  );
  const existingItemCount = Number(countRes.rows[0]?.cnt ?? 0);

  if (existingItemCount > 0 && !replaceCart) {
    throw new CartDomainError(
      'CART_MERCHANT_MISMATCH',
      409,
      `Your active cart contains items from ${existing.store_name}. Confirm replacing your existing cart before adding items from a different store.`,
      {
        currentStoreId: existing.store_id,
        currentStoreName: existing.store_name,
        requestedStoreId: storeId,
        currentItemCount: existingItemCount
      }
    );
  }

  if (existingItemCount > 0 && replaceCart) {
    await client.query(`DELETE FROM buyer_cart_items WHERE cart_id = $1`, [existing.id]);
  }

  await client.query(
    `UPDATE buyer_carts
     SET store_id = $1, updated_at = CURRENT_TIMESTAMP
     WHERE id = $2`,
    [storeId, existing.id]
  );

  return { cartId: String(existing.id), created: false };
}

function emptyCart(
  buyerId: string,
  storeId: string | null,
  otherStore?: { id: string; name: string } | null
): Cart {
  return {
    id: null,
    buyerId,
    storeId,
    storeName: null,
    status: 'ACTIVE',
    items: [],
    itemCount: 0,
    subtotalMinor: 0,
    currentSubtotalMinor: 0,
    hasPriceChanges: false,
    hasUnavailableItems: false,
    canProceedToCheckout: false,
    ...(otherStore ? { activeOtherStoreId: otherStore.id, activeOtherStoreName: otherStore.name } : {}),
    deliveryFeeStatus: 'UNCONFIGURED',
    deliveryFeeMinor: null,
    createdAt: null,
    updatedAt: null
  };
}

// ===========================================================================
// Public Cart Operations
// ===========================================================================

export async function getCartWithItems(
  pool: StrictPgPool,
  params: { buyerId: string; storeId?: string }
): Promise<Cart> {
  const buyerId = parseCartUuid(params.buyerId, 'buyerId');
  const requestedStoreId = params.storeId !== undefined ? parseCartUuid(params.storeId, 'storeId') : null;

  const cartRes = await pool.query(
    `SELECT c.id, c.buyer_id, c.store_id, m.business_name AS store_name,
            m.is_open AS store_is_open, sop.status AS onboarding_status,
            c.status, c.created_at, c.updated_at
     FROM buyer_carts c
     JOIN merchants m ON m.id = c.store_id
     LEFT JOIN store_onboarding_profiles sop ON sop.merchant_id = m.id
     WHERE c.buyer_id = $1 AND c.status = 'ACTIVE'
     LIMIT 1`,
    [buyerId]
  );

  if (cartRes.rows.length === 0) {
    return emptyCart(buyerId, requestedStoreId);
  }

  const cartRow = cartRes.rows[0];
  if (requestedStoreId && cartRow.store_id !== requestedStoreId) {
    const cntRes = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM buyer_cart_items WHERE cart_id = $1`,
      [cartRow.id]
    );
    const hasItems = Number(cntRes.rows[0]?.cnt ?? 0) > 0;
    return emptyCart(
      buyerId,
      requestedStoreId,
      hasItems ? { id: String(cartRow.store_id), name: String(cartRow.store_name || '') } : null
    );
  }

  const itemsRes = await pool.query(
    `SELECT ci.id, ci.listing_id, ci.quantity, ci.price_minor, ci.snapshot,
            ci.added_at, ci.updated_at,
            spl.title AS current_title,
            spl.price AS current_price,
            spl.status AS listing_status,
            spl.is_available,
            spl.images AS listing_images,
            COALESCE(
              NULLIF(ssp.images, '[]'::jsonb),
              CASE
                WHEN p.image_url IS NOT NULL AND btrim(p.image_url) <> ''
                  THEN jsonb_build_array(p.image_url)
                ELSE '[]'::jsonb
              END
            ) AS product_images,
            COALESCE(cv.name, ssv.name) AS variant_name,
            (
              (spl.catalogue_product_id IS NOT NULL AND p.status = 'ACTIVE' AND (spl.catalogue_variant_id IS NULL OR cv.status = 'ACTIVE'))
              OR
              (spl.store_specific_product_id IS NOT NULL AND ssp.status = 'ACTIVE' AND (spl.store_specific_variant_id IS NULL OR ssv.status = 'ACTIVE'))
            ) AS parent_product_active,
            sli.listing_id IS NOT NULL AS inventory_tracked,
            COALESCE(sli.available_quantity, 0) AS available_qty
     FROM buyer_cart_items ci
     JOIN store_product_listings spl ON spl.id = ci.listing_id
     LEFT JOIN store_listing_inventory sli
            ON sli.listing_id = spl.id AND sli.merchant_id = spl.merchant_id
     LEFT JOIN catalogue_products p ON p.id = spl.catalogue_product_id
     LEFT JOIN catalogue_product_variants cv ON cv.id = spl.catalogue_variant_id
     LEFT JOIN store_specific_products ssp ON ssp.id = spl.store_specific_product_id
     LEFT JOIN store_specific_product_variants ssv ON ssv.id = spl.store_specific_variant_id
     WHERE ci.cart_id = $1
     ORDER BY ci.added_at ASC, ci.id ASC`,
    [cartRow.id]
  );

  const storeApproved = cartRow.onboarding_status === 'APPROVED';
  const storeOpen = Boolean(cartRow.store_is_open);

  const items: CartItem[] = itemsRes.rows.map((r) => {
    const snapshot = (r.snapshot && typeof r.snapshot === 'object' ? r.snapshot : {}) as Record<string, unknown>;
    const priceMinor = Number(r.price_minor);
    const currentPriceMinor = priceToMinor(r.current_price);
    const quantity = Number(r.quantity);
    const title = String(r.current_title || (typeof snapshot.title === 'string' ? snapshot.title : '') || '');
    const variantName =
      (typeof r.variant_name === 'string' && r.variant_name ? r.variant_name : null) ??
      (typeof snapshot.variantName === 'string' && snapshot.variantName ? snapshot.variantName : null);
    const imageUrl =
      resolveFirstImageUrl(r.listing_images, r.product_images) ??
      (typeof snapshot.imageUrl === 'string' && snapshot.imageUrl ? snapshot.imageUrl : null);

    const avail = deriveCartAvailabilityStatus({
      storeApproved,
      storeOpen,
      listingStatus: String(r.listing_status),
      isAvailable: Boolean(r.is_available),
      parentActive: Boolean(r.parent_product_active),
      inventoryTracked: Boolean(r.inventory_tracked),
      availableQty: Number(r.available_qty ?? 0),
      requestedQty: quantity
    });

    return {
      id: String(r.id),
      listingId: String(r.listing_id),
      title,
      variantName,
      imageUrl,
      quantity,
      priceMinor,
      price: minorToPrice(priceMinor),
      currentPriceMinor,
      currentPrice: minorToPrice(currentPriceMinor),
      priceChanged: currentPriceMinor !== priceMinor,
      lineTotalMinor: currentPriceMinor * quantity,
      availabilityStatus: avail.status,
      hasSufficientStock: avail.hasSufficientStock,
      snapshot,
      addedAt: r.added_at instanceof Date ? r.added_at.toISOString() : String(r.added_at),
      updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at)
    };
  });

  const subtotalMinor = items.reduce((sum, item) => sum + item.priceMinor * item.quantity, 0);
  const currentSubtotalMinor = items.reduce((sum, item) => sum + item.currentPriceMinor * item.quantity, 0);
  const itemCount = items.reduce((sum, item) => sum + item.quantity, 0);
  const hasPriceChanges = items.some((i) => i.priceChanged);
  const hasUnavailableItems = items.some((i) => !i.hasSufficientStock);

  return {
    id: String(cartRow.id),
    buyerId: String(cartRow.buyer_id),
    storeId: String(cartRow.store_id),
    storeName: String(cartRow.store_name || ''),
    status: cartRow.status,
    items,
    itemCount,
    subtotalMinor,
    currentSubtotalMinor,
    hasPriceChanges,
    hasUnavailableItems,
    canProceedToCheckout: items.length > 0 && !hasUnavailableItems,
    deliveryFeeStatus: 'UNCONFIGURED',
    deliveryFeeMinor: null,
    createdAt: cartRow.created_at instanceof Date ? cartRow.created_at.toISOString() : String(cartRow.created_at),
    updatedAt: cartRow.updated_at instanceof Date ? cartRow.updated_at.toISOString() : String(cartRow.updated_at)
  };
}

export async function upsertCartItem(
  pool: StrictPgPool,
  params: {
    buyerId: string;
    storeId?: string;
    listingId: string;
    quantity: unknown;
    replaceCart?: boolean;
  }
): Promise<{
  cartId: string;
  storeId: string;
  itemId: string;
  listingId: string;
  quantity: number;
  priceMinor: number;
  price: number;
}> {
  const buyerId = parseCartUuid(params.buyerId, 'buyerId');
  const expectedStoreId = params.storeId !== undefined ? parseCartUuid(params.storeId, 'storeId') : null;
  const listingId = parseCartUuid(params.listingId, 'listingId');
  const quantity = parseCartQuantity(params.quantity, 'quantity', 100);

  return withPgTransaction(pool, async (client) => {
    const listing = await lockListingAndStoreForCart(client, listingId);

    if (expectedStoreId && listing.merchant_id !== expectedStoreId) {
      throw new CartDomainError(
        'CART_MERCHANT_MISMATCH',
        409,
        'This product belongs to a different store. A cart can only contain items from one store.',
        { expectedStoreId, actualStoreId: listing.merchant_id, currentStoreId: expectedStoreId, requestedStoreId: listing.merchant_id }
      );
    }

    if (listing.onboarding_status !== 'APPROVED') {
      throw new CartDomainError('STORE_NOT_APPROVED', 409, 'This store is not approved for online ordering.');
    }

    if (!listing.store_is_open) {
      throw new CartDomainError('STORE_CLOSED', 409, 'This store is currently closed.');
    }

    if (listing.status !== 'ACTIVE' || !listing.is_available || !listing.parent_product_active) {
      throw new CartDomainError('LISTING_UNAVAILABLE', 409, 'This product listing is currently unavailable.');
    }

    const { cartId } = await ensureSingleMerchantCartInTx(client, {
      buyerId,
      storeId: listing.merchant_id,
      replaceCart: Boolean(params.replaceCart)
    });

    const priceMinor = priceToMinor(listing.price);
    const imageUrl = resolveFirstImageUrl(listing.listing_images, listing.product_images);
    const snapshot = {
      title: listing.title,
      price: minorToPrice(priceMinor),
      priceMinor,
      imageUrl,
      productName: listing.product_name,
      variantName: listing.variant_name,
      category: listing.product_category,
      catalogueProductId: listing.catalogue_product_id,
      catalogueVariantId: listing.catalogue_variant_id,
      storeSpecificProductId: listing.store_specific_product_id,
      storeSpecificVariantId: listing.store_specific_variant_id,
      snapshotAt: new Date().toISOString()
    };

    const itemRes = await client.query(
      `INSERT INTO buyer_cart_items (cart_id, listing_id, quantity, price_minor, snapshot)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (cart_id, listing_id)
       DO UPDATE SET quantity = EXCLUDED.quantity,
                     price_minor = EXCLUDED.price_minor,
                     snapshot = EXCLUDED.snapshot,
                     updated_at = CURRENT_TIMESTAMP
       RETURNING id, quantity, price_minor`,
      [cartId, listingId, quantity, priceMinor, JSON.stringify(snapshot)]
    );

    await client.query(
      `UPDATE buyer_carts SET updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [cartId]
    );

    const row = itemRes.rows[0];
    return {
      cartId,
      storeId: listing.merchant_id,
      itemId: String(row.id),
      listingId,
      quantity: Number(row.quantity),
      priceMinor: Number(row.price_minor),
      price: minorToPrice(Number(row.price_minor))
    };
  });
}

export async function acknowledgeCartPriceChanges(
  pool: StrictPgPool,
  params: { buyerId: string; storeId?: string }
): Promise<{ updatedCount: number }> {
  const buyerId = parseCartUuid(params.buyerId, 'buyerId');
  const requestedStoreId = params.storeId !== undefined ? parseCartUuid(params.storeId, 'storeId') : null;

  return withPgTransaction(pool, async (client) => {
    const cartRes = await client.query(
      `SELECT id, store_id FROM buyer_carts WHERE buyer_id = $1 AND status = 'ACTIVE' FOR UPDATE`,
      [buyerId]
    );
    if (cartRes.rows.length === 0) {
      throw new CartDomainError('CART_EMPTY', 404, 'No active cart found.');
    }
    const cart = cartRes.rows[0];
    if (requestedStoreId && cart.store_id !== requestedStoreId) {
      throw new CartDomainError('CART_MERCHANT_MISMATCH', 409, 'Your active cart belongs to a different store.');
    }

    const updRes = await client.query(
      `UPDATE buyer_cart_items ci
       SET price_minor = ROUND(spl.price * 100)::int,
           snapshot = jsonb_set(
             jsonb_set(
               COALESCE(ci.snapshot, '{}'::jsonb),
               '{priceMinor}',
               to_jsonb(ROUND(spl.price * 100)::int)
             ),
             '{price}',
             to_jsonb(spl.price::float)
           ),
           updated_at = CURRENT_TIMESTAMP
       FROM store_product_listings spl
       WHERE ci.cart_id = $1
         AND spl.id = ci.listing_id
         AND ci.price_minor <> ROUND(spl.price * 100)::int`,
      [cart.id]
    );

    if ((updRes.rowCount ?? 0) > 0) {
      await client.query(`UPDATE buyer_carts SET updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [cart.id]);
    }

    return { updatedCount: updRes.rowCount ?? 0 };
  });
}

export async function removeCartItem(
  pool: StrictPgPool,
  params: { buyerId: string; storeId?: string; listingId: string }
): Promise<{ removed: boolean }> {
  const buyerId = parseCartUuid(params.buyerId, 'buyerId');
  const storeId = params.storeId !== undefined ? parseCartUuid(params.storeId, 'storeId') : null;
  const listingId = parseCartUuid(params.listingId, 'listingId');

  return withPgTransaction(pool, async (client) => {
    const cartRes = await client.query(
      `SELECT id, store_id
       FROM buyer_carts
       WHERE buyer_id = $1 AND status = 'ACTIVE'
       FOR UPDATE`,
      [buyerId]
    );
    if (cartRes.rows.length === 0) return { removed: false };
    const cart = cartRes.rows[0];
    if (storeId && cart.store_id !== storeId) return { removed: false };

    const del = await client.query(
      `DELETE FROM buyer_cart_items WHERE cart_id = $1 AND listing_id = $2`,
      [cart.id, listingId]
    );
    if ((del.rowCount ?? 0) > 0) {
      await client.query(`UPDATE buyer_carts SET updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [cart.id]);
    }
    return { removed: (del.rowCount ?? 0) > 0 };
  });
}

export async function clearCart(
  pool: StrictPgPool,
  params: { buyerId: string; storeId?: string }
): Promise<{ cleared: boolean }> {
  const buyerId = parseCartUuid(params.buyerId, 'buyerId');
  const storeId = params.storeId !== undefined ? parseCartUuid(params.storeId, 'storeId') : null;

  return withPgTransaction(pool, async (client) => {
    const cartRes = await client.query(
      `SELECT id, store_id
       FROM buyer_carts
       WHERE buyer_id = $1 AND status = 'ACTIVE'
       FOR UPDATE`,
      [buyerId]
    );
    if (cartRes.rows.length === 0) return { cleared: false };
    const cart = cartRes.rows[0];
    if (storeId && cart.store_id !== storeId) return { cleared: false };

    await client.query(`DELETE FROM buyer_cart_items WHERE cart_id = $1`, [cart.id]);
    await client.query(`UPDATE buyer_carts SET updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [cart.id]);
    return { cleared: true };
  });
}

// ===========================================================================
// Checkout Preview (never reserves stock, never leaks exact stock counts)
// ===========================================================================

export async function checkoutPreview(
  pool: StrictPgPool,
  params: { buyerId: string; storeId?: string; fulfilmentOption?: unknown }
): Promise<CheckoutPreviewResult> {
  const buyerId = parseCartUuid(params.buyerId, 'buyerId');
  const requestedStoreId = params.storeId !== undefined ? parseCartUuid(params.storeId, 'storeId') : null;
  const selectedFulfilmentOption = parseFulfilmentOption(params.fulfilmentOption, {
    allowUndefined: true,
    defaultOption: 'PRIORITY_DELIVERY'
  });

  const cartRes = await pool.query(
    `SELECT c.id, c.store_id, m.business_name AS store_name, m.is_open AS store_is_open,
            sop.status AS onboarding_status
     FROM buyer_carts c
     JOIN merchants m ON m.id = c.store_id
     LEFT JOIN store_onboarding_profiles sop ON sop.merchant_id = m.id
     WHERE c.buyer_id = $1 AND c.status = 'ACTIVE'
     LIMIT 1`,
    [buyerId]
  );

  if (cartRes.rows.length === 0) {
    throw new CartDomainError('CART_EMPTY', 404, 'No active cart found.');
  }

  const cart = cartRes.rows[0] as {
    id: string;
    store_id: string;
    store_name: string;
    store_is_open: boolean;
    onboarding_status: string | null;
  };

  if (requestedStoreId && cart.store_id !== requestedStoreId) {
    throw new CartDomainError(
      'CART_MERCHANT_MISMATCH',
      409,
      'Your active cart belongs to a different store.',
      { currentStoreId: cart.store_id, requestedStoreId }
    );
  }

  const itemsRes = await pool.query(
    `SELECT ci.listing_id,
            ci.quantity AS cart_qty,
            ci.price_minor AS cart_price_minor,
            spl.title AS listing_title,
            spl.price AS current_price,
            spl.status AS listing_status,
            spl.is_available,
            spl.images AS listing_images,
            COALESCE(
              NULLIF(ssp.images, '[]'::jsonb),
              CASE
                WHEN p.image_url IS NOT NULL AND btrim(p.image_url) <> ''
                  THEN jsonb_build_array(p.image_url)
                ELSE '[]'::jsonb
              END
            ) AS product_images,
            COALESCE(cv.name, ssv.name) AS variant_name,
            (
              (spl.catalogue_product_id IS NOT NULL AND p.status = 'ACTIVE' AND (spl.catalogue_variant_id IS NULL OR cv.status = 'ACTIVE'))
              OR
              (spl.store_specific_product_id IS NOT NULL AND ssp.status = 'ACTIVE' AND (spl.store_specific_variant_id IS NULL OR ssv.status = 'ACTIVE'))
            ) AS parent_product_active,
            sli.listing_id IS NOT NULL AS inventory_tracked,
            COALESCE(sli.available_quantity, 0) AS available_qty
     FROM buyer_cart_items ci
     JOIN store_product_listings spl ON spl.id = ci.listing_id
     LEFT JOIN store_listing_inventory sli
            ON sli.listing_id = spl.id AND sli.merchant_id = spl.merchant_id
     LEFT JOIN catalogue_products p ON p.id = spl.catalogue_product_id
     LEFT JOIN catalogue_product_variants cv ON cv.id = spl.catalogue_variant_id
     LEFT JOIN store_specific_products ssp ON ssp.id = spl.store_specific_product_id
     LEFT JOIN store_specific_product_variants ssv ON ssv.id = spl.store_specific_variant_id
     WHERE ci.cart_id = $1
     ORDER BY ci.added_at ASC, ci.id ASC`,
    [cart.id]
  );

  if (itemsRes.rows.length === 0) {
    throw new CartDomainError('CART_EMPTY', 404, 'Cart has no items.');
  }

  const storeOpen = Boolean(cart.store_is_open);
  const storeApproved = cart.onboarding_status === 'APPROVED';

  const lines: CheckoutLineItem[] = [];
  const changesSummary: string[] = [];

  if (!storeApproved) {
    changesSummary.push(`Store "${cart.store_name}" is currently unavailable for online orders.`);
  } else if (!storeOpen) {
    changesSummary.push(`Store "${cart.store_name}" is currently closed.`);
  }

  for (const r of itemsRes.rows) {
    const cartPriceMinor = Number(r.cart_price_minor);
    const currentPriceMinor = priceToMinor(r.current_price);
    const requestedQty = Number(r.cart_qty);
    const availableQty = Number(r.available_qty ?? 0);
    const priceChanged = currentPriceMinor !== cartPriceMinor;

    const avail = deriveCartAvailabilityStatus({
      storeApproved,
      storeOpen,
      listingStatus: String(r.listing_status),
      isAvailable: Boolean(r.is_available),
      parentActive: Boolean(r.parent_product_active),
      inventoryTracked: Boolean(r.inventory_tracked),
      availableQty,
      requestedQty
    });

    const availabilityChanged = !avail.hasSufficientStock;

    let reason: string | null = null;
    if (priceChanged) {
      changesSummary.push(
        `Price for "${r.listing_title}" changed from ₹${minorToPrice(cartPriceMinor).toFixed(2)} to ₹${minorToPrice(currentPriceMinor).toFixed(2)}.`
      );
    }
    if (avail.status === 'STORE_UNAVAILABLE') {
      reason = !storeApproved ? 'Store not approved' : 'Store closed';
      changesSummary.push(`"${r.listing_title}" is unavailable (${reason.toLowerCase()}).`);
    } else if (avail.status === 'LISTING_UNAVAILABLE') {
      reason = 'Listing unavailable';
      changesSummary.push(`"${r.listing_title}" is no longer listed as available.`);
    } else if (avail.status === 'NOT_TRACKED') {
      reason = 'Online stock not allocated yet';
      changesSummary.push(`"${r.listing_title}" has no online stock allocated yet.`);
    } else if (avail.status === 'OUT_OF_STOCK') {
      reason = 'Out of online stock';
      changesSummary.push(`"${r.listing_title}" is currently out of online stock.`);
    } else if (avail.status === 'INSUFFICIENT_STOCK') {
      reason = `Insufficient stock for requested quantity (${requestedQty})`;
      changesSummary.push(
        `Insufficient online stock for "${r.listing_title}" (you requested ${requestedQty}). Reduce quantity or remove item.`
      );
    }

    lines.push({
      listingId: String(r.listing_id),
      listingTitle: String(r.listing_title),
      variantName: r.variant_name ? String(r.variant_name) : null,
      imageUrl: resolveFirstImageUrl(r.listing_images, r.product_images),
      requestedQty,
      hasSufficientStock: avail.hasSufficientStock,
      availabilityStatus: avail.status,
      currentPriceMinor,
      cartPriceMinor,
      priceChanged,
      availabilityChanged,
      listingStatus: String(r.listing_status),
      reason
    });
  }

  const subtotalMinor = lines.reduce((sum, l) => sum + l.currentPriceMinor * l.requestedQty, 0);
  const [fulfilmentOptions, selectedFee] = await Promise.all([
    getFulfilmentOptionsWithPricing(pool),
    resolveFulfilmentFeeForOrder(pool, selectedFulfilmentOption)
  ]);
  const totalMinor =
    selectedFee.feeStatus === 'CONFIGURED' && selectedFee.feeMinor !== null
      ? subtotalMinor + selectedFee.feeMinor
      : subtotalMinor;

  return {
    cartId: String(cart.id),
    storeId: String(cart.store_id),
    storeName: String(cart.store_name),
    lines,
    subtotalMinor,
    selectedFulfilmentOption,
    fulfilmentOptions,
    deliveryFeeStatus: selectedFee.feeStatus,
    deliveryFeeMinor: selectedFee.feeMinor,
    totalMinor,
    hasChanges: changesSummary.length > 0,
    changesSummary
  };
}
