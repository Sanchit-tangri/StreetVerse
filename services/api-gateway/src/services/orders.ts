import { StrictPgClient, StrictPgPool, withPgTransaction } from '../db/postgres';
import { UUID_REGEX } from './inventory';
import { minorToPrice, parseCartUuid, priceToMinor, resolveFirstImageUrl } from './cart';

// ===========================================================================
// Phase 2.3A: Order Domain Error
// ===========================================================================

export class OrderDomainError extends Error {
  public readonly status: 400 | 404 | 409 | 422;
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    status: 400 | 404 | 409 | 422,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'OrderDomainError';
    this.code = code;
    this.status = status;
    this.details = details;
    Object.setPrototypeOf(this, OrderDomainError.prototype);
  }
}

// ===========================================================================
// Types
// ===========================================================================

export const ORDER_STATUSES = ['PENDING', 'ACCEPTED', 'REJECTED', 'CANCELLED'] as const;
export const PAYMENT_METHODS = ['UPI', 'COD'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];
export type PaymentStatus = 'PENDING' | 'COMPLETED' | 'FAILED';

export interface OrderItem {
  id: string;
  lineNumber: number;
  listingId: string;
  title: string;
  variantName: string | null;
  imageUrl: string | null;
  quantity: number;
  unitPriceMinor: number;
  unitPrice: number;
  lineTotalMinor: number;
  snapshot: Record<string, unknown>;
}

export interface OrderReservationItemSummary {
  listingId: string;
  reservedQty: number;
  status: 'RESERVED' | 'RELEASED' | 'CONSUMED';
}

export interface OrderReservationSummary {
  status: 'RESERVED' | 'RELEASED' | 'CONSUMED' | 'MIXED' | 'NONE';
  totalUnits: number;
  heldUnits: number;
  releasedUnits: number;
  consumedUnits: number;
  items: OrderReservationItemSummary[];
}

export interface SellerOrderSummaryMetrics {
  totalOrders: number;
  pendingCount: number;
  acceptedCount: number;
  rejectedCount: number;
  cancelledCount: number;
  pendingSubtotalMinor: number;
}

export interface Order {
  id: string;
  buyerId: string;
  storeId: string;
  storeName: string;
  buyerSnapshot: Record<string, unknown>;
  addressSnapshot: Record<string, unknown>;
  paymentMethod: PaymentMethod;
  paymentStatus: PaymentStatus;
  status: OrderStatus;
  subtotalMinor: number;
  deliveryFeeStatus: 'UNCONFIGURED' | 'CONFIGURED';
  deliveryFeeMinor: number | null;
  totalMinor: number;
  rejectionReason: string | null;
  acceptedBySellerAccountId: string | null;
  acceptedAt: string | null;
  rejectedBySellerAccountId: string | null;
  rejectedAt: string | null;
  cancelledAt: string | null;
  items: OrderItem[];
  reservationSummary?: OrderReservationSummary;
  itemCount?: number;
  totalUnits?: number;
  placedAt: string;
  updatedAt: string;
}

export interface ParsedPlaceOrderInput {
  storeId: string | null;
  paymentMethod: PaymentMethod;
  addressSnapshot: Record<string, unknown>;
  buyerSnapshot: Record<string, unknown>;
  idempotencyKey: string | null;
  acceptPriceChanges: boolean;
  expectedTotalMinor: number | null;
}

export interface PlaceOrderDeps {
  /** Optional test seam injected inside transaction after reservation insert to prove rollback atomicity. */
  afterReservationHook?: (client: StrictPgClient) => Promise<void>;
}

// ===========================================================================
// Input Parsers & Validation
// ===========================================================================

export function resolveOrderIdempotencyKey(bodyValue: unknown, headerValue: unknown): string | null {
  const raw =
    bodyValue !== undefined && bodyValue !== null
      ? bodyValue
      : typeof headerValue === 'string'
        ? headerValue
        : Array.isArray(headerValue)
          ? headerValue[0]
          : null;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new OrderDomainError('INVALID_IDEMPOTENCY_KEY', 400, 'Idempotency key must be a string.');
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > 120) {
    throw new OrderDomainError('INVALID_IDEMPOTENCY_KEY', 400, 'Idempotency key must not exceed 120 characters.');
  }
  return trimmed;
}

export function validateAddressSnapshot(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new OrderDomainError(
      'INVALID_ADDRESS',
      400,
      'addressSnapshot must be a non-empty delivery address object.'
    );
  }
  const obj = raw as Record<string, unknown>;
  const addressText = [obj.line1, obj.addressLine, obj.address, obj.fullAddress]
    .find((v): v is string => typeof v === 'string' && v.trim().length >= 3);
  const isPickup = obj.fulfillmentType === 'PICKUP';

  if (!addressText && !isPickup) {
    throw new OrderDomainError(
      'INVALID_ADDRESS',
      400,
      'Delivery address requires at least one non-empty address field (line1, addressLine, address, or fullAddress).'
    );
  }
  if (obj.pincode !== undefined && obj.pincode !== null) {
    if (typeof obj.pincode !== 'string' || !/^[A-Za-z0-9\-\s]{4,12}$/.test(obj.pincode.trim())) {
      throw new OrderDomainError('INVALID_ADDRESS', 400, 'addressSnapshot.pincode format is invalid.');
    }
  }
  return obj;
}

export function parsePlaceOrderInput(params: {
  storeIdParam?: unknown;
  body: Record<string, unknown>;
  headerIdempotencyKey?: unknown;
  buyerAuth: { sub: string; email?: string; phone?: string; fullName?: string };
}): ParsedPlaceOrderInput {
  const b = params.body || {};

  let storeId: string | null = null;
  if (params.storeIdParam !== undefined && String(params.storeIdParam).trim() !== '') {
    const raw = String(params.storeIdParam).trim();
    if (!UUID_REGEX.test(raw)) {
      throw new OrderDomainError('INVALID_INPUT', 400, 'storeId must be a valid UUID.');
    }
    storeId = raw;
  } else if (b.storeId !== undefined && b.storeId !== null && String(b.storeId).trim() !== '') {
    const raw = String(b.storeId).trim();
    if (!UUID_REGEX.test(raw)) {
      throw new OrderDomainError('INVALID_INPUT', 400, 'storeId must be a valid UUID.');
    }
    storeId = raw;
  }

  const rawPayment = typeof b.paymentMethod === 'string' ? b.paymentMethod.trim().toUpperCase() : '';
  if (!PAYMENT_METHODS.includes(rawPayment as PaymentMethod)) {
    throw new OrderDomainError('INVALID_PAYMENT_METHOD', 400, 'paymentMethod must be UPI or COD.');
  }
  const paymentMethod = rawPayment as PaymentMethod;

  const addressSnapshot = validateAddressSnapshot(b.addressSnapshot);
  const idempotencyKey = resolveOrderIdempotencyKey(b.idempotencyKey, params.headerIdempotencyKey);

  let expectedTotalMinor: number | null = null;
  if (b.expectedTotalMinor !== undefined && b.expectedTotalMinor !== null) {
    const n = Number(b.expectedTotalMinor);
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new OrderDomainError('INVALID_INPUT', 400, 'expectedTotalMinor must be a non-negative integer.');
    }
    expectedTotalMinor = n;
  }

  const buyerSnapshot: Record<string, unknown> = {
    buyerId: params.buyerAuth.sub,
    ...(params.buyerAuth.fullName ? { fullName: params.buyerAuth.fullName } : {}),
    ...(params.buyerAuth.email ? { email: params.buyerAuth.email } : {}),
    ...(params.buyerAuth.phone ? { phone: params.buyerAuth.phone } : {}),
    snapshotAt: new Date().toISOString()
  };

  return {
    storeId,
    paymentMethod,
    addressSnapshot,
    buyerSnapshot,
    idempotencyKey,
    acceptPriceChanges: b.acceptPriceChanges === true,
    expectedTotalMinor
  };
}

export function parseRejectOrderReason(rawReason: unknown): string {
  if (typeof rawReason !== 'string' || rawReason.trim().length < 3 || rawReason.trim().length > 500) {
    throw new OrderDomainError(
      'REJECTION_REASON_REQUIRED',
      400,
      'A rejection reason (3–500 characters) is required when rejecting an order.'
    );
  }
  return rawReason.trim();
}

const ORDER_STATUS_ALIASES: Record<string, OrderStatus> = {
  PENDING: 'PENDING',
  ORDER_PLACED: 'PENDING',
  ACCEPTED: 'ACCEPTED',
  MERCHANT_ACCEPTED: 'ACCEPTED',
  REJECTED: 'REJECTED',
  MERCHANT_REJECTED: 'REJECTED',
  CANCELLED: 'CANCELLED',
  BUYER_CANCELLED: 'CANCELLED'
};

export function parseOrderListQuery(query: Record<string, unknown>): {
  status?: OrderStatus;
  q?: string;
  limit: number;
  offset: number;
} {
  let status: OrderStatus | undefined;
  if (query.status !== undefined && String(query.status).trim() !== '') {
    const raw = String(query.status).trim().toUpperCase();
    const mapped = ORDER_STATUS_ALIASES[raw];
    if (!mapped) {
      throw new OrderDomainError(
        'INVALID_FILTER',
        400,
        `Unsupported status filter. Allowed: ${ORDER_STATUSES.join(', ')}.`
      );
    }
    status = mapped;
  }

  let q: string | undefined;
  const rawSearch = query.q !== undefined ? query.q : query.search;
  if (rawSearch !== undefined && rawSearch !== null && String(rawSearch).trim() !== '') {
    if (typeof rawSearch !== 'string') {
      throw new OrderDomainError('INVALID_FILTER', 400, 'Search query must be a string.');
    }
    const trimmed = rawSearch.trim();
    if (trimmed.length > 80) {
      throw new OrderDomainError('INVALID_FILTER', 400, 'Search query must not exceed 80 characters.');
    }
    q = trimmed;
  }

  const limitRaw = query.limit !== undefined ? Number(query.limit) : 20;
  const offsetRaw = query.offset !== undefined ? Number(query.offset) : 0;
  if (!Number.isSafeInteger(limitRaw) || limitRaw < 1 || limitRaw > 100) {
    throw new OrderDomainError('INVALID_FILTER', 400, 'limit must be an integer between 1 and 100.');
  }
  if (!Number.isSafeInteger(offsetRaw) || offsetRaw < 0 || offsetRaw > 100_000) {
    throw new OrderDomainError('INVALID_FILTER', 400, 'offset must be an integer between 0 and 100000.');
  }

  return { status, q, limit: limitRaw, offset: offsetRaw };
}

// ===========================================================================
// Internal Helpers
// ===========================================================================

function toIsoNullable(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

function toIsoRequired(val: unknown): string {
  if (val instanceof Date) return val.toISOString();
  return String(val ?? new Date().toISOString());
}

function mapOrderRowWithoutItems(o: any): Omit<Order, 'items'> {
  return {
    id: String(o.id),
    buyerId: String(o.buyer_id),
    storeId: String(o.store_id),
    storeName: String(o.store_name || ''),
    buyerSnapshot: (o.buyer_snapshot && typeof o.buyer_snapshot === 'object' ? o.buyer_snapshot : {}) as Record<string, unknown>,
    addressSnapshot: (o.address_snapshot && typeof o.address_snapshot === 'object' ? o.address_snapshot : {}) as Record<string, unknown>,
    paymentMethod: o.payment_method,
    paymentStatus: o.payment_status,
    status: o.status,
    subtotalMinor: Number(o.subtotal_minor),
    deliveryFeeStatus: o.delivery_fee_status,
    deliveryFeeMinor: o.delivery_fee_minor === null || o.delivery_fee_minor === undefined ? null : Number(o.delivery_fee_minor),
    totalMinor: Number(o.total_minor),
    rejectionReason: o.rejection_reason ?? null,
    acceptedBySellerAccountId: o.accepted_by_seller_account_id ? String(o.accepted_by_seller_account_id) : null,
    acceptedAt: toIsoNullable(o.accepted_at),
    rejectedBySellerAccountId: o.rejected_by_seller_account_id ? String(o.rejected_by_seller_account_id) : null,
    rejectedAt: toIsoNullable(o.rejected_at),
    cancelledAt: toIsoNullable(o.cancelled_at),
    ...(o.item_count !== undefined ? { itemCount: Number(o.item_count) } : {}),
    ...(o.total_units !== undefined ? { totalUnits: Number(o.total_units) } : {}),
    placedAt: toIsoRequired(o.placed_at),
    updatedAt: toIsoRequired(o.updated_at)
  };
}

/**
 * Limits buyer snapshot fields exposed to Seller order views strictly to fulfilment-relevant
 * contact/name fields (never Buyer account email or redundant profile identifiers).
 */
function sanitizeBuyerSnapshotForSeller(raw: Record<string, unknown>): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  if (typeof raw.fullName === 'string' && raw.fullName.trim()) {
    safe.fullName = raw.fullName.trim();
  }
  if (typeof raw.phone === 'string' && raw.phone.trim()) {
    safe.phone = raw.phone.trim();
  }
  if (typeof raw.snapshotAt === 'string' && raw.snapshotAt.trim()) {
    safe.snapshotAt = raw.snapshotAt;
  }
  return safe;
}

function sanitizeOrderForSeller<T extends { buyerSnapshot: Record<string, unknown> }>(order: T): T {
  return {
    ...order,
    buyerSnapshot: sanitizeBuyerSnapshotForSeller(order.buyerSnapshot)
  };
}

async function fetchOrderReservationSummary(
  client: Pick<StrictPgClient, 'query'>,
  params: { orderId: string; storeId: string }
): Promise<OrderReservationSummary> {
  const res = await client.query(
    `SELECT listing_id, reserved_qty, status
     FROM order_reservations
     WHERE order_id = $1 AND merchant_id = $2
     ORDER BY listing_id ASC`,
    [params.orderId, params.storeId]
  );

  const items: OrderReservationItemSummary[] = res.rows.map((r: any) => ({
    listingId: String(r.listing_id),
    reservedQty: Number(r.reserved_qty),
    status: r.status
  }));

  let totalUnits = 0;
  let heldUnits = 0;
  let releasedUnits = 0;
  let consumedUnits = 0;

  for (const item of items) {
    totalUnits += item.reservedQty;
    if (item.status === 'RESERVED') heldUnits += item.reservedQty;
    else if (item.status === 'RELEASED') releasedUnits += item.reservedQty;
    else if (item.status === 'CONSUMED') consumedUnits += item.reservedQty;
  }

  let status: OrderReservationSummary['status'] = 'NONE';
  if (items.length > 0) {
    const distinct = new Set(items.map((i) => i.status));
    if (distinct.size === 1) {
      status = items[0].status;
    } else {
      status = 'MIXED';
    }
  }

  return { status, totalUnits, heldUnits, releasedUnits, consumedUnits, items };
}

function mapOrderItemRow(r: any): OrderItem {
  const snapshot = (r.snapshot && typeof r.snapshot === 'object' ? r.snapshot : {}) as Record<string, unknown>;
  const unitPriceMinor = Number(r.unit_price_minor);
  return {
    id: String(r.id),
    lineNumber: Number(r.line_number),
    listingId: String(r.listing_id),
    title: typeof snapshot.title === 'string' ? snapshot.title : '',
    variantName: typeof snapshot.variantName === 'string' && snapshot.variantName ? snapshot.variantName : null,
    imageUrl: typeof snapshot.imageUrl === 'string' && snapshot.imageUrl ? snapshot.imageUrl : null,
    quantity: Number(r.quantity),
    unitPriceMinor,
    unitPrice: minorToPrice(unitPriceMinor),
    lineTotalMinor: Number(r.line_total_minor),
    snapshot
  };
}

async function fetchOrderWithItems(
  client: Pick<StrictPgClient, 'query'>,
  orderId: string
): Promise<Order> {
  const orderRes = await client.query(
    `SELECT o.*, m.business_name AS store_name
     FROM buyer_orders o
     JOIN merchants m ON m.id = o.store_id
     WHERE o.id = $1`,
    [orderId]
  );
  if (orderRes.rows.length === 0) {
    throw new OrderDomainError('ORDER_NOT_FOUND', 404, 'Order not found.');
  }

  const itemsRes = await client.query(
    `SELECT id, line_number, listing_id, quantity, unit_price_minor, line_total_minor, snapshot
     FROM buyer_order_items
     WHERE order_id = $1
     ORDER BY line_number ASC`,
    [orderId]
  );

  return {
    ...mapOrderRowWithoutItems(orderRes.rows[0]),
    items: itemsRes.rows.map(mapOrderItemRow)
  };
}

async function findExistingIdempotentOrder(
  client: Pick<StrictPgClient, 'query'>,
  params: { buyerId: string; idempotencyKey: string; storeId: string | null; paymentMethod: PaymentMethod }
): Promise<Order | null> {
  const existing = await client.query(
    `SELECT id, store_id, payment_method
     FROM buyer_orders
     WHERE buyer_id = $1 AND idempotency_key = $2`,
    [params.buyerId, params.idempotencyKey]
  );
  if (existing.rows.length === 0) return null;

  const row = existing.rows[0] as { id: string; store_id: string; payment_method: string };
  if ((params.storeId && row.store_id !== params.storeId) || row.payment_method !== params.paymentMethod) {
    throw new OrderDomainError(
      'IDEMPOTENCY_KEY_CONFLICT',
      409,
      'Idempotency key was already used for a different store or payment method.'
    );
  }
  return fetchOrderWithItems(client, String(row.id));
}

async function queueOrderOwnerOutboxEvent(
  client: StrictPgClient,
  params: {
    merchantId: string;
    eventType: 'ORDER_PLACED' | 'ORDER_CANCELLED';
    payload: Record<string, unknown>;
  }
): Promise<void> {
  await client.query(
    `INSERT INTO owner_notification_events
       (merchant_id, event_type, payload, recipient_role, owner_seller_account_id)
     SELECT sm.merchant_id, $2, $3::jsonb, 'OWNER', sa.id
     FROM store_memberships sm
     JOIN seller_accounts sa ON sa.id = sm.seller_account_id AND sa.status = 'ACTIVE'
     WHERE sm.merchant_id = $1
       AND sm.role = 'OWNER'
       AND sm.status = 'ACTIVE'
     ORDER BY sm.created_at ASC
     LIMIT 1`,
    [params.merchantId, params.eventType, JSON.stringify(params.payload)]
  );
}

async function queueOrderBuyerOutboxEvent(
  client: StrictPgClient,
  params: {
    merchantId: string;
    eventType: 'ORDER_ACCEPTED' | 'ORDER_REJECTED';
    payload: Record<string, unknown>;
  }
): Promise<void> {
  await client.query(
    `INSERT INTO owner_notification_events
       (merchant_id, event_type, payload, recipient_role, owner_seller_account_id)
     VALUES ($1, $2, $3::jsonb, 'BUYER', NULL)`,
    [params.merchantId, params.eventType, JSON.stringify(params.payload)]
  );
}

async function releaseOrderReservations(
  client: StrictPgClient,
  params: { orderId: string; storeId: string; actorType: 'BUYER' | 'SELLER'; actorId: string; reason: string | null }
): Promise<void> {
  const rsvRes = await client.query(
    `SELECT r.id, r.listing_id, r.reserved_qty
     FROM order_reservations r
     WHERE r.order_id = $1 AND r.merchant_id = $2 AND r.status = 'RESERVED'
     ORDER BY r.listing_id ASC
     FOR UPDATE`,
    [params.orderId, params.storeId]
  );

  if (rsvRes.rows.length === 0) return;

  const listingIds = rsvRes.rows.map((r: { listing_id: string }) => r.listing_id);

  // Lock inventory balances in deterministic ascending listing UUID order
  await client.query(
    `SELECT listing_id
     FROM store_listing_inventory
     WHERE merchant_id = $1 AND listing_id = ANY($2::uuid[])
     ORDER BY listing_id ASC
     FOR UPDATE`,
    [params.storeId, listingIds]
  );

  for (const rsv of rsvRes.rows) {
    const qty = Number(rsv.reserved_qty);
    await client.query(
      `INSERT INTO reservation_events
         (reservation_id, order_id, merchant_id, listing_id, event_type, qty, actor_type, actor_id, reason)
       VALUES ($1, $2, $3, $4, 'ORDER_RELEASE', $5, $6, $7, $8)`,
      [rsv.id, params.orderId, params.storeId, rsv.listing_id, qty, params.actorType, params.actorId, params.reason]
    );

    await client.query(
      `UPDATE order_reservations
       SET status = 'RELEASED', updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [rsv.id]
    );

    await client.query(
      `UPDATE store_listing_inventory
       SET reserved_quantity = GREATEST(0, reserved_quantity - $1),
           stock_status = CASE
             WHEN (allocated_quantity - GREATEST(0, reserved_quantity - $1)) > 0 THEN 'IN_STOCK'
             WHEN (allocated_quantity - GREATEST(0, reserved_quantity - $1)) = 0
               AND GREATEST(0, reserved_quantity - $1) > 0 THEN 'RESERVED_ONLY'
             ELSE 'OUT_OF_STOCK'
           END,
           version = version + 1,
           updated_at = CURRENT_TIMESTAMP
       WHERE listing_id = $2 AND merchant_id = $3`,
      [qty, rsv.listing_id, params.storeId]
    );
  }
}

// ===========================================================================
// Place Order (single Merchant DB transaction, deterministic lock ordering)
// ===========================================================================

export async function placeOrder(
  pool: StrictPgPool,
  params: {
    buyerId: string;
    input: ParsedPlaceOrderInput;
  },
  deps: PlaceOrderDeps = {}
): Promise<{ order: Order; idempotentReplay: boolean }> {
  const buyerId = parseCartUuid(params.buyerId, 'buyerId');
  const { input } = params;

  if (input.idempotencyKey) {
    const fastExisting = await findExistingIdempotentOrder(pool, {
      buyerId,
      idempotencyKey: input.idempotencyKey,
      storeId: input.storeId,
      paymentMethod: input.paymentMethod
    });
    if (fastExisting) {
      return { order: fastExisting, idempotentReplay: true };
    }
  }

  return withPgTransaction(pool, async (client) => {
    // 1. Lock active cart for buyer
    const cartRes = await client.query(
      `SELECT c.id, c.store_id, m.business_name AS store_name,
              m.is_open AS store_is_open, sop.status AS onboarding_status
       FROM buyer_carts c
       JOIN merchants m ON m.id = c.store_id
       LEFT JOIN store_onboarding_profiles sop ON sop.merchant_id = m.id
       WHERE c.buyer_id = $1 AND c.status = 'ACTIVE'
       FOR UPDATE OF c`,
      [buyerId]
    );

    // Check idempotency inside TX right after waiting on cart lock (handles simultaneous retries)
    if (input.idempotencyKey) {
      const txExisting = await findExistingIdempotentOrder(client, {
        buyerId,
        idempotencyKey: input.idempotencyKey,
        storeId: input.storeId,
        paymentMethod: input.paymentMethod
      });
      if (txExisting) {
        return { order: txExisting, idempotentReplay: true };
      }
    }

    if (cartRes.rows.length === 0) {
      throw new OrderDomainError('CART_NOT_FOUND', 404, 'No active cart found.');
    }

    const cart = cartRes.rows[0] as {
      id: string;
      store_id: string;
      store_name: string;
      store_is_open: boolean;
      onboarding_status: string | null;
    };

    if (input.storeId && cart.store_id !== input.storeId) {
      throw new OrderDomainError(
        'CART_MERCHANT_MISMATCH',
        409,
        'Your active cart belongs to a different store.',
        { currentStoreId: cart.store_id, requestedStoreId: input.storeId }
      );
    }
    const storeId = String(cart.store_id);

    if (cart.onboarding_status !== 'APPROVED') {
      throw new OrderDomainError('STORE_NOT_APPROVED', 409, `Store "${cart.store_name}" is not approved for online orders.`);
    }
    if (!cart.store_is_open) {
      throw new OrderDomainError('STORE_CLOSED', 409, `Store "${cart.store_name}" is currently closed.`);
    }

    // 2. Load cart items in deterministic listing UUID order
    const itemsRes = await client.query(
      `SELECT ci.listing_id, ci.quantity AS cart_qty, ci.price_minor AS cart_price_minor
       FROM buyer_cart_items ci
       WHERE ci.cart_id = $1
       ORDER BY ci.listing_id ASC`,
      [cart.id]
    );
    if (itemsRes.rows.length === 0) {
      throw new OrderDomainError('CART_EMPTY', 400, 'Cart is empty.');
    }

    const listingIds: string[] = itemsRes.rows.map((r: { listing_id: string }) => String(r.listing_id));

    // 3. Lock store product listings in ascending UUID order
    const listingsRes = await client.query(
      `SELECT spl.id,
              spl.merchant_id,
              spl.title,
              spl.price,
              spl.status,
              spl.is_available,
              spl.images AS listing_images,
              COALESCE(ssp.images, '[]'::jsonb) AS product_images,
              spl.catalogue_product_id,
              spl.catalogue_variant_id,
              spl.store_specific_product_id,
              spl.store_specific_variant_id,
              COALESCE(p.name, ssp.name) AS product_name,
              COALESCE(p.category, ssp.category) AS product_category,
              COALESCE(cv.name, ssv.name) AS variant_name,
              (
                (spl.catalogue_product_id IS NOT NULL AND p.status = 'ACTIVE' AND (spl.catalogue_variant_id IS NULL OR cv.status = 'ACTIVE'))
                OR
                (spl.store_specific_product_id IS NOT NULL AND ssp.status = 'ACTIVE' AND (spl.store_specific_variant_id IS NULL OR ssv.status = 'ACTIVE'))
              ) AS parent_product_active
       FROM store_product_listings spl
       LEFT JOIN catalogue_products p ON p.id = spl.catalogue_product_id
       LEFT JOIN catalogue_product_variants cv ON cv.id = spl.catalogue_variant_id
       LEFT JOIN store_specific_products ssp ON ssp.id = spl.store_specific_product_id
       LEFT JOIN store_specific_product_variants ssv ON ssv.id = spl.store_specific_variant_id
       WHERE spl.id = ANY($1::uuid[]) AND spl.merchant_id = $2
       ORDER BY spl.id ASC
       FOR UPDATE OF spl`,
      [listingIds, storeId]
    );

    if (listingsRes.rows.length !== listingIds.length) {
      throw new OrderDomainError(
        'LISTING_CHANGED',
        409,
        'One or more products in your cart are no longer listed by this store.'
      );
    }

    const listingMap = new Map<string, any>(
      listingsRes.rows.map((r: any) => [String(r.id), r])
    );

    // 4. Lock authoritative online inventory rows in ascending UUID order
    const inventoryRes = await client.query(
      `SELECT sli.listing_id, sli.allocated_quantity, sli.reserved_quantity, sli.available_quantity
       FROM store_listing_inventory sli
       WHERE sli.listing_id = ANY($1::uuid[]) AND sli.merchant_id = $2
       ORDER BY sli.listing_id ASC
       FOR UPDATE`,
      [listingIds, storeId]
    );
    const inventoryMap = new Map<string, number>(
      inventoryRes.rows.map((r: any) => [String(r.listing_id), Number(r.available_quantity)])
    );

    // 5. Re-validate every line item atomically under locks
    const orderLines: Array<{
      lineNumber: number;
      listingId: string;
      qty: number;
      unitPriceMinor: number;
      lineTotalMinor: number;
      snapshot: Record<string, unknown>;
    }> = [];

    let subtotalMinor = 0;

    itemsRes.rows.forEach((cartRow: any, idx: number) => {
      const listingId = String(cartRow.listing_id);
      const listing = listingMap.get(listingId);
      const cartQty = Number(cartRow.cart_qty);
      const cartPriceMinor = Number(cartRow.cart_price_minor);

      if (!listing || listing.status !== 'ACTIVE' || !listing.is_available || !listing.parent_product_active) {
        throw new OrderDomainError(
          'LISTING_UNAVAILABLE',
          409,
          `Product "${listing?.title ?? listingId}" is no longer available.`
        );
      }

      const currentPriceMinor = priceToMinor(listing.price);
      if (currentPriceMinor !== cartPriceMinor && !input.acceptPriceChanges) {
        throw new OrderDomainError(
          'CHECKOUT_REVIEW_REQUIRED',
          409,
          `Price for "${listing.title}" changed since it was added to your cart. Please review checkout preview before placing order.`,
          {
            listingId,
            cartPriceMinor,
            currentPriceMinor
          }
        );
      }

      const availQty = inventoryMap.get(listingId) ?? 0;
      if (!inventoryMap.has(listingId) || availQty < cartQty) {
        throw new OrderDomainError(
          'INSUFFICIENT_STOCK',
          409,
          `Insufficient online stock for "${listing.title}" for requested quantity (${cartQty}).`,
          { listingId, requested: cartQty }
        );
      }

      const lineTotalMinor = currentPriceMinor * cartQty;
      subtotalMinor += lineTotalMinor;

      orderLines.push({
        lineNumber: idx + 1,
        listingId,
        qty: cartQty,
        unitPriceMinor: currentPriceMinor,
        lineTotalMinor,
        snapshot: {
          title: String(listing.title),
          unitPrice: minorToPrice(currentPriceMinor),
          unitPriceMinor: currentPriceMinor,
          imageUrl: resolveFirstImageUrl(listing.listing_images, listing.product_images),
          productName: listing.product_name ?? null,
          variantName: listing.variant_name ?? null,
          category: listing.product_category ?? null,
          catalogueProductId: listing.catalogue_product_id ?? null,
          catalogueVariantId: listing.catalogue_variant_id ?? null,
          storeSpecificProductId: listing.store_specific_product_id ?? null,
          storeSpecificVariantId: listing.store_specific_variant_id ?? null,
          snapshotAt: new Date().toISOString()
        }
      });
    });

    if (input.expectedTotalMinor !== null && input.expectedTotalMinor !== subtotalMinor) {
      throw new OrderDomainError(
        'CHECKOUT_REVIEW_REQUIRED',
        409,
        `Order total changed from ₹${minorToPrice(input.expectedTotalMinor).toFixed(2)} to ₹${minorToPrice(subtotalMinor).toFixed(2)}.`,
        { expectedTotalMinor: input.expectedTotalMinor, actualTotalMinor: subtotalMinor }
      );
    }

    // 6. Insert order header (DB check enforces delivery_fee_status='UNCONFIGURED' & delivery_fee_minor IS NULL)
    const orderRes = await client.query(
      `INSERT INTO buyer_orders
         (buyer_id, store_id, buyer_snapshot, address_snapshot, payment_method,
          payment_status, status, subtotal_minor, delivery_fee_status, delivery_fee_minor,
          total_minor, idempotency_key)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, 'PENDING', 'PENDING', $6, 'UNCONFIGURED', NULL, $6, $7)
       RETURNING id`,
      [
        buyerId,
        storeId,
        JSON.stringify(input.buyerSnapshot),
        JSON.stringify(input.addressSnapshot),
        input.paymentMethod,
        subtotalMinor,
        input.idempotencyKey
      ]
    );
    const orderId = String(orderRes.rows[0].id);

    // 7. Insert order items + reservations + reservation ledger + reserve inventory atomically
    for (const line of orderLines) {
      const itemRes = await client.query(
        `INSERT INTO buyer_order_items
           (order_id, line_number, listing_id, quantity, unit_price_minor, line_total_minor, snapshot)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
         RETURNING id`,
        [
          orderId,
          line.lineNumber,
          line.listingId,
          line.qty,
          line.unitPriceMinor,
          line.lineTotalMinor,
          JSON.stringify(line.snapshot)
        ]
      );
      const orderItemId = String(itemRes.rows[0].id);

      const rsvRes = await client.query(
        `INSERT INTO order_reservations
           (order_id, order_item_id, merchant_id, listing_id, reserved_qty, status)
         VALUES ($1, $2, $3, $4, $5, 'RESERVED')
         RETURNING id`,
        [orderId, orderItemId, storeId, line.listingId, line.qty]
      );
      const reservationId = String(rsvRes.rows[0].id);

      await client.query(
        `INSERT INTO reservation_events
           (reservation_id, order_id, merchant_id, listing_id, event_type, qty, actor_type, actor_id)
         VALUES ($1, $2, $3, $4, 'ORDER_RESERVATION', $5, 'BUYER', $6)`,
        [reservationId, orderId, storeId, line.listingId, line.qty, buyerId]
      );

      await client.query(
        `UPDATE store_listing_inventory
         SET reserved_quantity = reserved_quantity + $1,
             stock_status = CASE
               WHEN (allocated_quantity - (reserved_quantity + $1)) > 0 THEN 'IN_STOCK'
               WHEN (allocated_quantity - (reserved_quantity + $1)) = 0 AND (reserved_quantity + $1) > 0 THEN 'RESERVED_ONLY'
               ELSE 'OUT_OF_STOCK'
             END,
             version = version + 1,
             updated_at = CURRENT_TIMESTAMP
         WHERE listing_id = $2 AND merchant_id = $3`,
        [line.qty, line.listingId, storeId]
      );
    }

    // 8. Transition cart to CHECKED_OUT
    await client.query(
      `UPDATE buyer_carts
       SET status = 'CHECKED_OUT', updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [cart.id]
    );

    // 9. Queue transactional outbox event for Store Owner
    await queueOrderOwnerOutboxEvent(client, {
      merchantId: storeId,
      eventType: 'ORDER_PLACED',
      payload: {
        orderId,
        businessName: cart.store_name,
        paymentMethod: input.paymentMethod,
        itemCount: orderLines.length,
        totalMinor: subtotalMinor
      }
    });

    if (deps.afterReservationHook) {
      await deps.afterReservationHook(client);
    }

    const order = await fetchOrderWithItems(client, orderId);
    return { order, idempotentReplay: false };
  });
}

// ===========================================================================
// Buyer Queries & Cancel
// ===========================================================================

export async function getOrderDetail(
  pool: StrictPgPool,
  params: { buyerId: string; orderId: string }
): Promise<Order> {
  const buyerId = parseCartUuid(params.buyerId, 'buyerId');
  const orderId = parseCartUuid(params.orderId, 'orderId');

  const check = await pool.query(
    `SELECT id FROM buyer_orders WHERE id = $1 AND buyer_id = $2`,
    [orderId, buyerId]
  );
  if (check.rows.length === 0) {
    throw new OrderDomainError('ORDER_NOT_FOUND', 404, 'Order not found.');
  }
  return fetchOrderWithItems(pool, orderId);
}

export async function listBuyerOrders(
  pool: StrictPgPool,
  params: { buyerId: string; status?: OrderStatus; limit?: number; offset?: number }
): Promise<{ orders: Omit<Order, 'items'>[]; total: number }> {
  const buyerId = parseCartUuid(params.buyerId, 'buyerId');
  const { status, limit = 20, offset = 0 } = params;

  const conditions = ['o.buyer_id = $1'];
  const values: unknown[] = [buyerId];
  let idx = 2;

  if (status) {
    conditions.push(`o.status = $${idx++}`);
    values.push(status);
  }
  const where = conditions.join(' AND ');

  const countRes = await pool.query(
    `SELECT COUNT(*)::int AS total FROM buyer_orders o WHERE ${where}`,
    values
  );

  const ordersRes = await pool.query(
    `SELECT o.*, m.business_name AS store_name
     FROM buyer_orders o
     JOIN merchants m ON m.id = o.store_id
     WHERE ${where}
     ORDER BY o.placed_at DESC, o.id DESC
     LIMIT $${idx++} OFFSET $${idx}`,
    [...values, Math.min(limit, 100), Math.max(offset, 0)]
  );

  return {
    total: Number(countRes.rows[0]?.total ?? 0),
    orders: ordersRes.rows.map(mapOrderRowWithoutItems)
  };
}

export async function cancelBuyerOrder(
  pool: StrictPgPool,
  params: { buyerId: string; orderId: string; reason?: string },
  deps: PlaceOrderDeps = {}
): Promise<{ order: Order }> {
  const buyerId = parseCartUuid(params.buyerId, 'buyerId');
  const orderId = parseCartUuid(params.orderId, 'orderId');

  return withPgTransaction(pool, async (client) => {
    const orderRes = await client.query(
      `SELECT o.id, o.status, o.payment_status, o.store_id, m.business_name AS store_name
       FROM buyer_orders o
       JOIN merchants m ON m.id = o.store_id
       WHERE o.id = $1 AND o.buyer_id = $2
       FOR UPDATE OF o`,
      [orderId, buyerId]
    );
    if (orderRes.rows.length === 0) {
      throw new OrderDomainError('ORDER_NOT_FOUND', 404, 'Order not found.');
    }
    const orderRow = orderRes.rows[0];
    if (orderRow.status !== 'PENDING') {
      throw new OrderDomainError(
        'ORDER_NOT_CANCELLABLE',
        409,
        `Order cannot be cancelled in status ${orderRow.status}.`
      );
    }

    const reasonText = typeof params.reason === 'string' && params.reason.trim()
      ? params.reason.trim().slice(0, 300)
      : 'Cancelled by buyer before store acceptance';

    await releaseOrderReservations(client, {
      orderId,
      storeId: String(orderRow.store_id),
      actorType: 'BUYER',
      actorId: buyerId,
      reason: reasonText
    });

    await client.query(
      `UPDATE buyer_orders
       SET status = 'CANCELLED', cancelled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [orderId]
    );

    await queueOrderOwnerOutboxEvent(client, {
      merchantId: String(orderRow.store_id),
      eventType: 'ORDER_CANCELLED',
      payload: {
        orderId,
        businessName: orderRow.store_name,
        reason: reasonText
      }
    });

    if (deps.afterReservationHook) {
      await deps.afterReservationHook(client);
    }

    const order = await fetchOrderWithItems(client, orderId);
    return { order };
  });
}

// ===========================================================================
// Seller Store Order Operations
// ===========================================================================

export async function listSellerOrders(
  pool: StrictPgPool,
  params: { storeId: string; status?: OrderStatus; q?: string; limit?: number; offset?: number }
): Promise<{
  orders: Omit<Order, 'items'>[];
  total: number;
  summary: SellerOrderSummaryMetrics;
}> {
  const storeId = parseCartUuid(params.storeId, 'storeId');
  const { status, q, limit = 20, offset = 0 } = params;

  const conditions = ['o.store_id = $1'];
  const values: unknown[] = [storeId];
  let idx = 2;

  if (status) {
    conditions.push(`o.status = $${idx++}`);
    values.push(status);
  }
  if (q && q.trim()) {
    const escaped = q.trim().replace(/[\\%_]/g, '\\$&');
    const pattern = `%${escaped}%`;
    conditions.push(
      `(o.id::text ILIKE $${idx} ESCAPE '\\' OR COALESCE(o.address_snapshot->>'recipientName', o.buyer_snapshot->>'fullName', '') ILIKE $${idx} ESCAPE '\\')`
    );
    values.push(pattern);
    idx++;
  }
  const where = conditions.join(' AND ');

  const summaryRes = await pool.query(
    `SELECT
       COUNT(*)::int AS total_orders,
       COUNT(*) FILTER (WHERE status = 'PENDING')::int AS pending_count,
       COUNT(*) FILTER (WHERE status = 'ACCEPTED')::int AS accepted_count,
       COUNT(*) FILTER (WHERE status = 'REJECTED')::int AS rejected_count,
       COUNT(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled_count,
       COALESCE(SUM(total_minor) FILTER (WHERE status = 'PENDING'), 0)::bigint AS pending_subtotal_minor
     FROM buyer_orders
     WHERE store_id = $1`,
    [storeId]
  );

  const countRes = await pool.query(
    `SELECT COUNT(*)::int AS total FROM buyer_orders o WHERE ${where}`,
    values
  );

  const ordersRes = await pool.query(
    `SELECT o.*, m.business_name AS store_name,
            COALESCE((SELECT COUNT(*)::int FROM buyer_order_items i WHERE i.order_id = o.id), 0) AS item_count,
            COALESCE((SELECT SUM(i.quantity)::int FROM buyer_order_items i WHERE i.order_id = o.id), 0) AS total_units
     FROM buyer_orders o
     JOIN merchants m ON m.id = o.store_id
     WHERE ${where}
     ORDER BY o.placed_at DESC, o.id DESC
     LIMIT $${idx++} OFFSET $${idx}`,
    [...values, Math.min(limit, 100), Math.max(offset, 0)]
  );

  const sRow = summaryRes.rows[0] || {};
  return {
    total: Number(countRes.rows[0]?.total ?? 0),
    summary: {
      totalOrders: Number(sRow.total_orders ?? 0),
      pendingCount: Number(sRow.pending_count ?? 0),
      acceptedCount: Number(sRow.accepted_count ?? 0),
      rejectedCount: Number(sRow.rejected_count ?? 0),
      cancelledCount: Number(sRow.cancelled_count ?? 0),
      pendingSubtotalMinor: Number(sRow.pending_subtotal_minor ?? 0)
    },
    orders: ordersRes.rows.map((row) => sanitizeOrderForSeller(mapOrderRowWithoutItems(row)))
  };
}

export async function getSellerOrderDetail(
  pool: StrictPgPool,
  params: { storeId: string; orderId: string }
): Promise<Order> {
  const storeId = parseCartUuid(params.storeId, 'storeId');
  const orderId = parseCartUuid(params.orderId, 'orderId');

  const check = await pool.query(
    `SELECT id FROM buyer_orders WHERE id = $1 AND store_id = $2`,
    [orderId, storeId]
  );
  if (check.rows.length === 0) {
    throw new OrderDomainError('ORDER_NOT_FOUND', 404, 'Order not found.');
  }
  const [order, reservationSummary] = await Promise.all([
    fetchOrderWithItems(pool, orderId),
    fetchOrderReservationSummary(pool, { orderId, storeId })
  ]);
  return sanitizeOrderForSeller({ ...order, reservationSummary });
}

export async function acceptOrder(
  pool: StrictPgPool,
  params: { storeId: string; orderId: string; actorSellerAccountId: string },
  deps: PlaceOrderDeps = {}
): Promise<{ order: Order }> {
  const storeId = parseCartUuid(params.storeId, 'storeId');
  const orderId = parseCartUuid(params.orderId, 'orderId');
  const actorSellerAccountId = parseCartUuid(params.actorSellerAccountId, 'actorSellerAccountId');

  return withPgTransaction(pool, async (client) => {
    const orderRes = await client.query(
      `SELECT o.id, o.status, o.payment_method, o.payment_status, m.business_name AS store_name
       FROM buyer_orders o
       JOIN merchants m ON m.id = o.store_id
       WHERE o.id = $1 AND o.store_id = $2
       FOR UPDATE OF o`,
      [orderId, storeId]
    );
    if (orderRes.rows.length === 0) {
      throw new OrderDomainError('ORDER_NOT_FOUND', 404, 'Order not found.');
    }
    const o = orderRes.rows[0];
    if (o.status !== 'PENDING') {
      throw new OrderDomainError('ORDER_ALREADY_ACTIONED', 409, `Order is already in status ${o.status}.`);
    }

    // Merchant acceptance confirms order fulfillment only; payment collection (COD cash or UPI payment)
    // stays PENDING until actual payment collection occurs in fulfillment/payment workflows.
    await client.query(
      `UPDATE buyer_orders
       SET status = 'ACCEPTED',
           accepted_by_seller_account_id = $1,
           accepted_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [actorSellerAccountId, orderId]
    );

    await queueOrderBuyerOutboxEvent(client, {
      merchantId: storeId,
      eventType: 'ORDER_ACCEPTED',
      payload: {
        orderId,
        businessName: o.store_name,
        paymentMethod: o.payment_method,
        paymentStatus: o.payment_status
      }
    });

    if (deps.afterReservationHook) {
      await deps.afterReservationHook(client);
    }

    const order = await fetchOrderWithItems(client, orderId);
    const reservationSummary = await fetchOrderReservationSummary(client, { orderId, storeId });
    return { order: sanitizeOrderForSeller({ ...order, reservationSummary }) };
  });
}

export async function rejectOrder(
  pool: StrictPgPool,
  params: { storeId: string; orderId: string; actorSellerAccountId: string; reason: unknown },
  deps: PlaceOrderDeps = {}
): Promise<{ order: Order }> {
  const storeId = parseCartUuid(params.storeId, 'storeId');
  const orderId = parseCartUuid(params.orderId, 'orderId');
  const actorSellerAccountId = parseCartUuid(params.actorSellerAccountId, 'actorSellerAccountId');
  const reason = parseRejectOrderReason(params.reason);

  return withPgTransaction(pool, async (client) => {
    const orderRes = await client.query(
      `SELECT o.id, o.status, o.payment_method, o.payment_status, m.business_name AS store_name
       FROM buyer_orders o
       JOIN merchants m ON m.id = o.store_id
       WHERE o.id = $1 AND o.store_id = $2
       FOR UPDATE OF o`,
      [orderId, storeId]
    );
    if (orderRes.rows.length === 0) {
      throw new OrderDomainError('ORDER_NOT_FOUND', 404, 'Order not found.');
    }
    const o = orderRes.rows[0];
    if (o.status !== 'PENDING') {
      throw new OrderDomainError('ORDER_ALREADY_ACTIONED', 409, `Order is already in status ${o.status}.`);
    }

    await releaseOrderReservations(client, {
      orderId,
      storeId,
      actorType: 'SELLER',
      actorId: actorSellerAccountId,
      reason
    });

    await client.query(
      `UPDATE buyer_orders
       SET status = 'REJECTED',
           rejection_reason = $1,
           rejected_by_seller_account_id = $2,
           rejected_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $3`,
      [reason, actorSellerAccountId, orderId]
    );

    await queueOrderBuyerOutboxEvent(client, {
      merchantId: storeId,
      eventType: 'ORDER_REJECTED',
      payload: {
        orderId,
        businessName: o.store_name,
        paymentMethod: o.payment_method,
        paymentStatus: o.payment_status,
        reason
      }
    });

    if (deps.afterReservationHook) {
      await deps.afterReservationHook(client);
    }

    const order = await fetchOrderWithItems(client, orderId);
    const reservationSummary = await fetchOrderReservationSummary(client, { orderId, storeId });
    return { order: sanitizeOrderForSeller({ ...order, reservationSummary }) };
  });
}
