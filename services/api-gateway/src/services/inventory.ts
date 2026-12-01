import { StrictPgClient, StrictPgPool, withPgTransaction } from '../db/postgres';
import { escapeSqlLikePattern, GROCERY_CATEGORIES } from './catalogueValidation';

export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_YYYY_MM_DD_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const MAX_QUANTITY = 1_000_000;

export const INVENTORY_MOVEMENT_TYPES = [
  'ONLINE_ALLOCATION',
  'ALLOCATION_REDUCTION',
  'WALK_IN_CONSUMPTION',
  'DAMAGE_EXPIRY',
  'CORRECTION'
] as const;

export type InventoryMovementType = (typeof INVENTORY_MOVEMENT_TYPES)[number];
export type InventoryStockStatus = 'IN_STOCK' | 'RESERVED_ONLY' | 'OUT_OF_STOCK';

export class InventoryDomainError extends Error {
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
    this.name = 'InventoryDomainError';
    this.code = code;
    this.status = status;
    this.details = details;
    Object.setPrototypeOf(this, InventoryDomainError.prototype);
  }
}

export function deriveStockStatus(
  allocatedQuantity: number,
  reservedQuantity: number
): InventoryStockStatus {
  if (allocatedQuantity > reservedQuantity) return 'IN_STOCK';
  if (reservedQuantity > 0 && allocatedQuantity === reservedQuantity) return 'RESERVED_ONLY';
  return 'OUT_OF_STOCK';
}

export function computeInventoryTransition(params: {
  currentAllocated: number;
  currentReserved: number;
  movementType: InventoryMovementType;
  quantityDelta: number;
}): {
  resultingAllocated: number;
  resultingAvailable: number;
  resultingStatus: InventoryStockStatus;
} {
  const { currentAllocated, currentReserved, movementType, quantityDelta } = params;
  if (!Number.isSafeInteger(currentAllocated) || currentAllocated < 0) {
    throw new InventoryDomainError('INVALID_INVENTORY_STATE', 400, 'Current allocated quantity is invalid.');
  }
  if (!Number.isSafeInteger(currentReserved) || currentReserved < 0) {
    throw new InventoryDomainError('INVALID_INVENTORY_STATE', 400, 'Current reserved quantity is invalid.');
  }
  if (!Number.isSafeInteger(quantityDelta) || quantityDelta === 0) {
    throw new InventoryDomainError('INVALID_QUANTITY', 400, 'Quantity delta must be a non-zero integer.');
  }

  const resultingAllocated = currentAllocated + quantityDelta;
  if (resultingAllocated < 0) {
    throw new InventoryDomainError(
      'NEGATIVE_ALLOCATED_QUANTITY',
      409,
      `Adjustment of ${quantityDelta} would make allocated online quantity negative (${resultingAllocated} < 0; current allocated: ${currentAllocated}).`,
      { currentAllocated, currentReserved, requestedDelta: quantityDelta }
    );
  }

  if (resultingAllocated < currentReserved) {
    const actionLabel =
      movementType === 'WALK_IN_CONSUMPTION'
        ? 'walk-in consumption'
        : movementType === 'DAMAGE_EXPIRY'
          ? 'damage/expiry adjustment'
          : movementType === 'CORRECTION'
            ? 'inventory correction'
            : 'allocation reduction';

    throw new InventoryDomainError(
      'EXCEEDS_RESERVED_STOCK',
      409,
      `Cannot apply ${actionLabel}: ${currentReserved} unit(s) are currently reserved for committed online orders (resulting allocated ${resultingAllocated} < reserved ${currentReserved}).`,
      {
        currentAllocated,
        currentReserved,
        resultingAllocated,
        minimumAllowedAllocated: currentReserved
      }
    );
  }

  return {
    resultingAllocated,
    resultingAvailable: resultingAllocated - currentReserved,
    resultingStatus: deriveStockStatus(resultingAllocated, currentReserved)
  };
}

function normalizeOptionalText(raw: unknown, maxLen: number): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new InventoryDomainError('INVALID_INPUT', 400, 'Expected a string field.');
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLen) {
    throw new InventoryDomainError('INVALID_INPUT', 400, `Text field exceeds ${maxLen} characters.`);
  }
  return trimmed;
}

function parsePositiveInt(raw: unknown, fieldName: string): number {
  if (typeof raw === 'string' && !/^\d+$/.test(raw.trim())) {
    throw new InventoryDomainError('INVALID_QUANTITY', 400, `${fieldName} must be a positive integer.`);
  }
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : Number.NaN;
  if (!Number.isSafeInteger(num) || num <= 0 || num > MAX_QUANTITY) {
    throw new InventoryDomainError(
      'INVALID_QUANTITY',
      400,
      `${fieldName} must be an integer between 1 and ${MAX_QUANTITY}.`
    );
  }
  return num;
}

function parseSignedNonZeroInt(raw: unknown, fieldName: string): number {
  if (typeof raw === 'string' && !/^-?\d+$/.test(raw.trim())) {
    throw new InventoryDomainError('INVALID_QUANTITY', 400, `${fieldName} must be a non-zero integer.`);
  }
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : Number.NaN;
  if (!Number.isSafeInteger(num) || num === 0 || num < -MAX_QUANTITY || num > MAX_QUANTITY) {
    throw new InventoryDomainError(
      'INVALID_QUANTITY',
      400,
      `${fieldName} must be a non-zero integer between -${MAX_QUANTITY} and ${MAX_QUANTITY}.`
    );
  }
  return num;
}

function parseBoundedInt(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
  field: string
): number {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    return fallback;
  }
  const str = typeof raw === 'string' ? raw.trim() : typeof raw === 'number' ? String(raw) : '';
  if (!/^-?\d+$/.test(str)) {
    throw new InventoryDomainError('INVALID_FILTER', 400, `Invalid ${field} parameter.`);
  }
  const num = Number(str);
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    throw new InventoryDomainError('INVALID_FILTER', 400, `${field} must be an integer between ${min} and ${max}.`);
  }
  return num;
}

export function resolveIdempotencyKey(bodyValue: unknown, headerValue: unknown): string | null {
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
    throw new InventoryDomainError('INVALID_IDEMPOTENCY_KEY', 400, 'Idempotency key must be a string.');
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > 120) {
    throw new InventoryDomainError(
      'INVALID_IDEMPOTENCY_KEY',
      400,
      'Idempotency key must not exceed 120 characters.'
    );
  }
  return trimmed;
}

export interface ParsedInventoryMutationInput {
  movementType: InventoryMovementType;
  quantityDelta: number;
  reason: string | null;
  notes: string | null;
  supplierReceiptItemId: string | null;
  idempotencyKey: string | null;
}

export function parseInventoryMutationInput(params: {
  forcedMovementType?: InventoryMovementType;
  body: Record<string, unknown>;
  headerIdempotencyKey?: unknown;
}): ParsedInventoryMutationInput {
  const b = params.body || {};
  const rawType = params.forcedMovementType ?? (typeof b.movementType === 'string' ? b.movementType.trim().toUpperCase() : '');
  if (!INVENTORY_MOVEMENT_TYPES.includes(rawType as InventoryMovementType)) {
    throw new InventoryDomainError(
      'INVALID_MOVEMENT_TYPE',
      400,
      `Unsupported movementType. Allowed: ${INVENTORY_MOVEMENT_TYPES.join(', ')}.`
    );
  }
  const movementType = rawType as InventoryMovementType;

  let quantityDelta: number;
  if (movementType === 'ONLINE_ALLOCATION') {
    quantityDelta = parsePositiveInt(b.quantity, 'quantity');
  } else if (
    movementType === 'ALLOCATION_REDUCTION' ||
    movementType === 'WALK_IN_CONSUMPTION' ||
    movementType === 'DAMAGE_EXPIRY'
  ) {
    quantityDelta = -parsePositiveInt(b.quantity, 'quantity');
  } else {
    // CORRECTION supports signed non-zero delta (`quantityDelta`), or `quantity` when signed explicitly.
    const rawDelta = b.quantityDelta !== undefined ? b.quantityDelta : b.quantity;
    quantityDelta = parseSignedNonZeroInt(rawDelta, 'quantityDelta');
  }

  const reason = normalizeOptionalText(b.reason, 200);
  if (movementType === 'CORRECTION' && (!reason || reason.length < 3)) {
    throw new InventoryDomainError(
      'CORRECTION_REASON_REQUIRED',
      400,
      'A descriptive reason (at least 3 characters) is mandatory for inventory corrections.'
    );
  }

  const notes = normalizeOptionalText(b.notes, 1000);
  const supplierReceiptItemId = normalizeOptionalText(b.supplierReceiptItemId, 64);
  if (supplierReceiptItemId !== null) {
    if (!UUID_REGEX.test(supplierReceiptItemId)) {
      throw new InventoryDomainError('INVALID_RECEIPT_ITEM_ID', 400, 'Invalid supplierReceiptItemId UUID.');
    }
    if (movementType !== 'ONLINE_ALLOCATION') {
      throw new InventoryDomainError(
        'RECEIPT_LINK_NOT_ALLOWED',
        400,
        'supplierReceiptItemId may only be linked to ONLINE_ALLOCATION movements.'
      );
    }
  }

  const idempotencyKey = resolveIdempotencyKey(b.idempotencyKey, params.headerIdempotencyKey);
  return {
    movementType,
    quantityDelta,
    reason,
    notes,
    supplierReceiptItemId,
    idempotencyKey
  };
}

export interface ParsedSupplierReceiptItemInput {
  listingId: string;
  receivedQuantity: number;
  unitCostNote: string | null;
  notes: string | null;
}

export interface ParsedSupplierReceiptInput {
  supplierName: string;
  supplierContact: string | null;
  receiptReference: string;
  receiptDate: string;
  notes: string | null;
  idempotencyKey: string | null;
  items: ParsedSupplierReceiptItemInput[];
}

export function parseSupplierReceiptInput(
  rawBody: Record<string, unknown>,
  headerIdempotencyKey?: unknown
): ParsedSupplierReceiptInput {
  const b = rawBody || {};
  const supplierName = normalizeOptionalText(b.supplierName, 200);
  if (!supplierName) {
    throw new InventoryDomainError('INVALID_SUPPLIER_RECEIPT', 400, 'supplierName is required.');
  }

  const supplierContact = normalizeOptionalText(b.supplierContact, 160);
  const receiptReference = normalizeOptionalText(b.receiptReference, 120);
  if (!receiptReference) {
    throw new InventoryDomainError('INVALID_SUPPLIER_RECEIPT', 400, 'receiptReference is required.');
  }

  const rawDate = typeof b.receiptDate === 'string' ? b.receiptDate.trim() : '';
  if (!DATE_YYYY_MM_DD_REGEX.test(rawDate)) {
    throw new InventoryDomainError(
      'INVALID_SUPPLIER_RECEIPT',
      400,
      'receiptDate is required in YYYY-MM-DD format.'
    );
  }
  const [y, m, d] = rawDate.split('-').map(Number);
  const parsedDate = new Date(Date.UTC(y, m - 1, d));
  if (
    Number.isNaN(parsedDate.getTime()) ||
    parsedDate.getUTCFullYear() !== y ||
    parsedDate.getUTCMonth() + 1 !== m ||
    parsedDate.getUTCDate() !== d
  ) {
    throw new InventoryDomainError('INVALID_SUPPLIER_RECEIPT', 400, 'receiptDate is not a valid calendar date.');
  }

  if (!Array.isArray(b.items) || b.items.length === 0 || b.items.length > 100) {
    throw new InventoryDomainError(
      'INVALID_SUPPLIER_RECEIPT',
      400,
      'items must be a non-empty array with at most 100 listing line items.'
    );
  }

  const seenListings = new Set<string>();
  const items: ParsedSupplierReceiptItemInput[] = [];
  for (const rawItem of b.items) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      throw new InventoryDomainError('INVALID_SUPPLIER_RECEIPT', 400, 'Each receipt item must be an object.');
    }
    const item = rawItem as Record<string, unknown>;
    const listingId = normalizeOptionalText(item.listingId, 64);
    if (!listingId || !UUID_REGEX.test(listingId)) {
      throw new InventoryDomainError('INVALID_SUPPLIER_RECEIPT', 400, 'Each receipt item requires a valid listingId UUID.');
    }
    if (seenListings.has(listingId)) {
      throw new InventoryDomainError(
        'DUPLICATE_RECEIPT_LISTING',
        400,
        `Listing ${listingId} appears multiple times in the same supplier receipt.`
      );
    }
    seenListings.add(listingId);

    const receivedQuantity = parsePositiveInt(item.receivedQuantity, 'receivedQuantity');
    items.push({
      listingId,
      receivedQuantity,
      unitCostNote: normalizeOptionalText(item.unitCostNote, 120),
      notes: normalizeOptionalText(item.notes, 500)
    });
  }

  return {
    supplierName,
    supplierContact,
    receiptReference,
    receiptDate: rawDate,
    notes: normalizeOptionalText(b.notes, 1000),
    idempotencyKey: resolveIdempotencyKey(b.idempotencyKey, headerIdempotencyKey),
    items
  };
}

export function parseStoreInventoryQuery(query: Record<string, unknown>) {
  let stockStatus: InventoryStockStatus | null = null;
  if (query.status !== undefined && String(query.status).trim() !== '') {
    const raw = String(query.status).trim().toUpperCase();
    if (raw !== 'IN_STOCK' && raw !== 'RESERVED_ONLY' && raw !== 'OUT_OF_STOCK') {
      throw new InventoryDomainError(
        'INVALID_FILTER',
        400,
        'Unsupported status filter. Allowed: IN_STOCK, RESERVED_ONLY, OUT_OF_STOCK.'
      );
    }
    stockStatus = raw;
  }

  let category: string | null = null;
  if (query.category !== undefined && String(query.category).trim() !== '') {
    const rawCat = String(query.category).trim().toUpperCase();
    if (!GROCERY_CATEGORIES.has(rawCat)) {
      throw new InventoryDomainError('INVALID_FILTER', 400, 'Unsupported category filter.');
    }
    category = rawCat;
  }

  let q: string | null = null;
  if (query.q !== undefined || query.search !== undefined) {
    const rawQ = query.q !== undefined ? query.q : query.search;
    if (typeof rawQ !== 'string') {
      throw new InventoryDomainError('INVALID_FILTER', 400, 'Search query must be a string.');
    }
    const trimmed = rawQ.trim();
    if (trimmed.length > 120) {
      throw new InventoryDomainError('INVALID_FILTER', 400, 'Search query exceeds 120 characters.');
    }
    q = trimmed ? escapeSqlLikePattern(trimmed) : null;
  }

  const includeArchived =
    query.includeArchived === true ||
    query.includeArchived === 'true' ||
    query.includeArchived === '1';

  const limit = parseBoundedInt(query.limit, 25, 1, 100, 'limit');
  const offset = parseBoundedInt(query.offset, 0, 0, 100000, 'offset');

  return { stockStatus, category, q, includeArchived, limit, offset };
}

export function parseMovementsListQuery(query: Record<string, unknown>) {
  let listingId: string | null = null;
  if (query.listingId !== undefined && String(query.listingId).trim() !== '') {
    const raw = String(query.listingId).trim();
    if (!UUID_REGEX.test(raw)) {
      throw new InventoryDomainError('INVALID_FILTER', 400, 'Invalid listingId UUID filter.');
    }
    listingId = raw;
  }

  let movementType: InventoryMovementType | null = null;
  if (query.movementType !== undefined && String(query.movementType).trim() !== '') {
    const raw = String(query.movementType).trim().toUpperCase();
    if (!INVENTORY_MOVEMENT_TYPES.includes(raw as InventoryMovementType)) {
      throw new InventoryDomainError('INVALID_FILTER', 400, 'Unsupported movementType filter.');
    }
    movementType = raw as InventoryMovementType;
  }

  const limit = parseBoundedInt(query.limit, 25, 1, 100, 'limit');
  const offset = parseBoundedInt(query.offset, 0, 0, 100000, 'offset');
  return { listingId, movementType, limit, offset };
}

export function parseReceiptsListQuery(query: Record<string, unknown>) {
  let listingId: string | null = null;
  if (query.listingId !== undefined && String(query.listingId).trim() !== '') {
    const raw = String(query.listingId).trim();
    if (!UUID_REGEX.test(raw)) {
      throw new InventoryDomainError('INVALID_FILTER', 400, 'Invalid listingId UUID filter.');
    }
    listingId = raw;
  }
  const limit = parseBoundedInt(query.limit, 20, 1, 100, 'limit');
  const offset = parseBoundedInt(query.offset, 0, 0, 100000, 'offset');
  return { listingId, limit, offset };
}

async function lockActiveStoreListing(
  client: StrictPgClient,
  storeId: string,
  listingId: string
): Promise<{ id: string; merchant_id: string; status: string; title: string }> {
  const res = await client.query(
    `SELECT id, merchant_id, status, title
     FROM store_product_listings
     WHERE id = $1 AND merchant_id = $2
     FOR UPDATE`,
    [listingId, storeId]
  );
  if (res.rows.length === 0) {
    throw new InventoryDomainError(
      'LISTING_NOT_FOUND',
      404,
      'Store listing not found for the authorized store.'
    );
  }
  const row = res.rows[0];
  if (row.status !== 'ACTIVE') {
    throw new InventoryDomainError(
      'ARCHIVED_LISTING_NOT_MUTABLE',
      409,
      'Inventory cannot be initialized or modified for an archived listing.'
    );
  }
  return row;
}

async function ensureAndLockInventoryBalance(
  client: StrictPgClient,
  storeId: string,
  listingId: string
): Promise<{
  listing_id: string;
  merchant_id: string;
  allocated_quantity: number;
  reserved_quantity: number;
  available_quantity: number;
  stock_status: InventoryStockStatus;
  version: number;
  last_movement_at: string | null;
  updated_at: string;
  createdRow: boolean;
}> {
  const ins = await client.query(
    `INSERT INTO store_listing_inventory (listing_id, merchant_id)
     VALUES ($1, $2)
     ON CONFLICT (listing_id) DO NOTHING
     RETURNING listing_id`,
    [listingId, storeId]
  );

  const lockRes = await client.query(
    `SELECT listing_id, merchant_id, allocated_quantity, reserved_quantity, available_quantity,
            stock_status, version, last_movement_at, updated_at
     FROM store_listing_inventory
     WHERE listing_id = $1 AND merchant_id = $2
     FOR UPDATE`,
    [listingId, storeId]
  );

  if (lockRes.rows.length === 0) {
    throw new InventoryDomainError('LISTING_NOT_FOUND', 404, 'Inventory record not found for store listing.');
  }

  return {
    ...lockRes.rows[0],
    createdRow: ins.rows.length > 0
  };
}

export async function initializeListingInventory(
  pool: StrictPgPool,
  params: { storeId: string; listingId: string }
) {
  if (!UUID_REGEX.test(params.listingId)) {
    throw new InventoryDomainError('INVALID_LISTING_ID', 400, 'Invalid listingId UUID.');
  }
  return withPgTransaction(pool, async (client) => {
    await lockActiveStoreListing(client, params.storeId, params.listingId);
    const { createdRow, ...balance } = await ensureAndLockInventoryBalance(
      client,
      params.storeId,
      params.listingId
    );
    return { initialized: createdRow, balance };
  });
}

export interface InventoryMutationDeps {
  /** Optional test seam injected inside transaction after ledger insert to verify full rollback semantics. */
  afterLedgerInsertHook?: (client: StrictPgClient) => Promise<void>;
}

export async function applyListingInventoryMutation(
  pool: StrictPgPool,
  params: {
    storeId: string;
    listingId: string;
    actorSellerAccountId: string;
    input: ParsedInventoryMutationInput;
  },
  deps: InventoryMutationDeps = {}
) {
  const { storeId, listingId, actorSellerAccountId, input } = params;
  if (!UUID_REGEX.test(listingId)) {
    throw new InventoryDomainError('INVALID_LISTING_ID', 400, 'Invalid listingId UUID.');
  }

  return withPgTransaction(pool, async (client) => {
    // Canonical lock order:
    // 1) store_product_listings -> 2) store_listing_inventory -> 3) supplier_receipt_items (if linked)
    await lockActiveStoreListing(client, storeId, listingId);
    const current = await ensureAndLockInventoryBalance(client, storeId, listingId);

    if (input.idempotencyKey) {
      const existingMov = await client.query(
        `SELECT *
         FROM inventory_stock_movements
         WHERE merchant_id = $1 AND idempotency_key = $2`,
        [storeId, input.idempotencyKey]
      );
      if (existingMov.rows.length > 0) {
        const mov = existingMov.rows[0];
        if (
          mov.listing_id !== listingId ||
          mov.movement_type !== input.movementType ||
          Number(mov.quantity_delta) !== input.quantityDelta ||
          (mov.supplier_receipt_item_id ?? null) !== (input.supplierReceiptItemId ?? null)
        ) {
          throw new InventoryDomainError(
            'IDEMPOTENCY_KEY_CONFLICT',
            409,
            'Idempotency key was already used for a different inventory operation or listing.'
          );
        }
        return {
          idempotentReplay: true,
          balance: {
            listing_id: current.listing_id,
            merchant_id: current.merchant_id,
            allocated_quantity: current.allocated_quantity,
            reserved_quantity: current.reserved_quantity,
            available_quantity: current.available_quantity,
            stock_status: current.stock_status,
            version: current.version,
            last_movement_at: current.last_movement_at,
            updated_at: current.updated_at
          },
          movement: mov
        };
      }
    }

    let lockedReceiptItem: {
      id: string;
      receipt_id: string;
      listing_id: string;
      received_quantity: number;
      allocated_online_quantity: number;
    } | null = null;

    if (input.supplierReceiptItemId) {
      const recRes = await client.query(
        `SELECT id, receipt_id, listing_id, received_quantity, allocated_online_quantity
         FROM supplier_receipt_items
         WHERE id = $1 AND merchant_id = $2
         FOR UPDATE`,
        [input.supplierReceiptItemId, storeId]
      );
      if (recRes.rows.length === 0) {
        throw new InventoryDomainError(
          'RECEIPT_ITEM_NOT_FOUND',
          404,
          'Supplier receipt item not found for this store.'
        );
      }
      lockedReceiptItem = recRes.rows[0];
      if (lockedReceiptItem!.listing_id !== listingId) {
        throw new InventoryDomainError(
          'RECEIPT_ITEM_LISTING_MISMATCH',
          400,
          'Supplier receipt item belongs to a different listing.'
        );
      }
      const nextReceiptAllocated =
        Number(lockedReceiptItem!.allocated_online_quantity) + input.quantityDelta;
      if (nextReceiptAllocated > Number(lockedReceiptItem!.received_quantity)) {
        throw new InventoryDomainError(
          'EXCEEDS_RECEIPT_QUANTITY',
          409,
          `Cannot allocate ${input.quantityDelta} unit(s): only ${
            Number(lockedReceiptItem!.received_quantity) -
            Number(lockedReceiptItem!.allocated_online_quantity)
          } unallocated unit(s) remain on this supplier receipt item.`,
          {
            receivedQuantity: Number(lockedReceiptItem!.received_quantity),
            alreadyAllocatedOnlineQuantity: Number(lockedReceiptItem!.allocated_online_quantity)
          }
        );
      }
    }

    const transition = computeInventoryTransition({
      currentAllocated: Number(current.allocated_quantity),
      currentReserved: Number(current.reserved_quantity),
      movementType: input.movementType,
      quantityDelta: input.quantityDelta
    });

    const movRes = await client.query(
      `INSERT INTO inventory_stock_movements (
         merchant_id, listing_id, movement_type, quantity_delta,
         previous_allocated_quantity, resulting_allocated_quantity, reserved_quantity_snapshot,
         reason, notes, actor_seller_account_id, supplier_receipt_item_id, idempotency_key
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING *`,
      [
        storeId,
        listingId,
        input.movementType,
        input.quantityDelta,
        Number(current.allocated_quantity),
        transition.resultingAllocated,
        Number(current.reserved_quantity),
        input.reason,
        input.notes,
        actorSellerAccountId,
        input.supplierReceiptItemId,
        input.idempotencyKey
      ]
    );

    if (deps.afterLedgerInsertHook) {
      await deps.afterLedgerInsertHook(client);
    }

    const balRes = await client.query(
      `UPDATE store_listing_inventory
       SET allocated_quantity = $1,
           stock_status = $2,
           version = version + 1,
           last_movement_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE listing_id = $3 AND merchant_id = $4
       RETURNING listing_id, merchant_id, allocated_quantity, reserved_quantity, available_quantity,
                 stock_status, version, last_movement_at, updated_at`,
      [transition.resultingAllocated, transition.resultingStatus, listingId, storeId]
    );

    if (lockedReceiptItem) {
      await client.query(
        `UPDATE supplier_receipt_items
         SET allocated_online_quantity = allocated_online_quantity + $1,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $2 AND merchant_id = $3`,
        [input.quantityDelta, lockedReceiptItem.id, storeId]
      );
    }

    return {
      idempotentReplay: false,
      balance: balRes.rows[0],
      movement: movRes.rows[0]
    };
  });
}

export async function recordSupplierReceipt(
  pool: StrictPgPool,
  params: {
    storeId: string;
    actorSellerAccountId: string;
    input: ParsedSupplierReceiptInput;
  }
) {
  const { storeId, actorSellerAccountId, input } = params;

  return withPgTransaction(pool, async (client) => {
    if (input.idempotencyKey) {
      const existingRes = await client.query(
        `SELECT * FROM supplier_receipts WHERE merchant_id = $1 AND idempotency_key = $2`,
        [storeId, input.idempotencyKey]
      );
      if (existingRes.rows.length > 0) {
        const receipt = existingRes.rows[0];
        if (
          String(receipt.receipt_reference).trim().toLowerCase() !==
          input.receiptReference.trim().toLowerCase()
        ) {
          throw new InventoryDomainError(
            'IDEMPOTENCY_KEY_CONFLICT',
            409,
            'Idempotency key was already used for a different supplier receipt.'
          );
        }
        const itemsRes = await client.query(
          `SELECT * FROM supplier_receipt_items WHERE receipt_id = $1 AND merchant_id = $2 ORDER BY created_at ASC, id ASC`,
          [receipt.id, storeId]
        );
        return { idempotentReplay: true, receipt, items: itemsRes.rows };
      }
    }

    // Lock all referenced store listings in canonical sorted UUID order to avoid deadlocks.
    const sortedListingIds = [...input.items.map((i) => i.listingId)].sort();
    const listingsRes = await client.query(
      `SELECT id, status
       FROM store_product_listings
       WHERE merchant_id = $1 AND id = ANY($2::uuid[])
       ORDER BY id ASC
       FOR UPDATE`,
      [storeId, sortedListingIds]
    );

    const byId = new Map<string, string>();
    for (const row of listingsRes.rows) {
      byId.set(String(row.id), String(row.status));
    }

    for (const id of sortedListingIds) {
      const status = byId.get(id);
      if (!status) {
        throw new InventoryDomainError(
          'LISTING_NOT_FOUND',
          404,
          `Store listing ${id} not found for the authorized store.`
        );
      }
      if (status !== 'ACTIVE') {
        throw new InventoryDomainError(
          'ARCHIVED_LISTING_NOT_MUTABLE',
          409,
          `Cannot record supplier receipt for archived listing ${id}.`
        );
      }
    }

    const headerRes = await client.query(
      `INSERT INTO supplier_receipts (
         merchant_id, supplier_name, supplier_contact, receipt_reference,
         receipt_date, notes, idempotency_key, recorded_by_seller_account_id
       )
       VALUES ($1, $2, $3, $4, $5::date, $6, $7, $8)
       RETURNING *`,
      [
        storeId,
        input.supplierName,
        input.supplierContact,
        input.receiptReference,
        input.receiptDate,
        input.notes,
        input.idempotencyKey,
        actorSellerAccountId
      ]
    );
    const receipt = headerRes.rows[0];

    const insertedItems: any[] = [];
    for (const item of input.items) {
      const itemRes = await client.query(
        `INSERT INTO supplier_receipt_items (
           receipt_id, merchant_id, listing_id, received_quantity,
           allocated_online_quantity, unit_cost_note, notes
         )
         VALUES ($1, $2, $3, $4, 0, $5, $6)
         RETURNING *, (received_quantity - allocated_online_quantity)::int AS remaining_unallocated_quantity`,
        [
          receipt.id,
          storeId,
          item.listingId,
          item.receivedQuantity,
          item.unitCostNote,
          item.notes
        ]
      );
      insertedItems.push(itemRes.rows[0]);
    }

    return { idempotentReplay: false, receipt, items: insertedItems };
  });
}

export async function getStoreInventorySummary(
  pool: StrictPgPool,
  params: {
    storeId: string;
    stockStatus: InventoryStockStatus | null;
    category: string | null;
    q: string | null;
    includeArchived: boolean;
    limit: number;
    offset: number;
  }
) {
  const { storeId, stockStatus, category, q, includeArchived, limit, offset } = params;
  const [summaryRes, itemsRes] = await Promise.all([
    pool.query(
      `SELECT COUNT(*)::int AS total_listings,
              COUNT(*) FILTER (WHERE inv.listing_id IS NOT NULL)::int AS initialized_listings,
              COUNT(*) FILTER (WHERE COALESCE(inv.stock_status, 'OUT_OF_STOCK') = 'IN_STOCK')::int AS in_stock_listings,
              COUNT(*) FILTER (WHERE COALESCE(inv.stock_status, 'OUT_OF_STOCK') = 'RESERVED_ONLY')::int AS reserved_only_listings,
              COUNT(*) FILTER (WHERE COALESCE(inv.stock_status, 'OUT_OF_STOCK') = 'OUT_OF_STOCK')::int AS out_of_stock_listings,
              COALESCE(SUM(COALESCE(inv.allocated_quantity, 0)), 0)::int AS total_allocated_units,
              COALESCE(SUM(COALESCE(inv.reserved_quantity, 0)), 0)::int AS total_reserved_units,
              COALESCE(SUM(COALESCE(inv.available_quantity, 0)), 0)::int AS total_available_units
       FROM store_product_listings l
       LEFT JOIN store_listing_inventory inv ON inv.listing_id = l.id
       WHERE l.merchant_id = $1
         AND ($2::boolean OR l.status = 'ACTIVE')`,
      [storeId, includeArchived]
    ),
    pool.query(
      `WITH filtered AS (
         SELECT l.id AS listing_id,
                l.merchant_id,
                l.title AS listing_title,
                l.price::float AS price,
                CASE
                  WHEN jsonb_array_length(l.images) > 0 THEN l.images
                  WHEN ssp.id IS NOT NULL THEN ssp.images
                  ELSE '[]'::jsonb
                END AS images,
                l.is_available,
                l.status AS listing_status,
                l.catalogue_product_id,
                l.catalogue_variant_id,
                l.store_specific_product_id,
                l.store_specific_variant_id,
                COALESCE(p.name, ssp.name) AS product_name,
                COALESCE(p.category, ssp.category) AS category,
                COALESCE(cv.name, ssv.name) AS variant_name,
                (inv.listing_id IS NOT NULL) AS inventory_initialized,
                COALESCE(inv.allocated_quantity, 0)::int AS allocated_quantity,
                COALESCE(inv.reserved_quantity, 0)::int AS reserved_quantity,
                COALESCE(inv.available_quantity, 0)::int AS available_quantity,
                COALESCE(inv.stock_status, 'OUT_OF_STOCK') AS stock_status,
                COALESCE(inv.version, 0)::int AS version,
                inv.last_movement_at,
                COALESCE(inv.updated_at, l.updated_at) AS inventory_updated_at,
                l.created_at AS listing_created_at
         FROM store_product_listings l
         LEFT JOIN store_listing_inventory inv ON inv.listing_id = l.id
         LEFT JOIN catalogue_products p ON p.id = l.catalogue_product_id
         LEFT JOIN catalogue_product_variants cv ON cv.id = l.catalogue_variant_id
         LEFT JOIN store_specific_products ssp ON ssp.id = l.store_specific_product_id
         LEFT JOIN store_specific_product_variants ssv ON ssv.id = l.store_specific_variant_id
         WHERE l.merchant_id = $1
           AND ($2::boolean OR l.status = 'ACTIVE')
           AND ($3::text IS NULL OR COALESCE(inv.stock_status, 'OUT_OF_STOCK') = $3)
           AND ($4::text IS NULL OR COALESCE(p.category, ssp.category) = $4)
           AND (
             $5::text IS NULL
             OR l.title ILIKE ('%' || $5 || '%') ESCAPE '\\'
             OR COALESCE(p.name, ssp.name) ILIKE ('%' || $5 || '%') ESCAPE '\\'
             OR COALESCE(cv.name, ssv.name, '') ILIKE ('%' || $5 || '%') ESCAPE '\\'
           )
       ),
       counted AS (
         SELECT COUNT(*)::int AS total_count FROM filtered
       ),
       paged AS (
         SELECT * FROM filtered
         ORDER BY listing_created_at DESC, listing_id ASC
         LIMIT $6 OFFSET $7
       )
       SELECT c.total_count, p.*
       FROM counted c
       LEFT JOIN paged p ON true
       ORDER BY p.listing_created_at DESC NULLS LAST, p.listing_id ASC NULLS LAST`,
      [storeId, includeArchived, stockStatus, category, q, limit, offset]
    )
  ]);

  const totalCount = Number(itemsRes.rows[0]?.total_count ?? 0);
  const items = itemsRes.rows
    .filter((row) => row.listing_id !== null)
    .map(({ total_count: _tc, ...item }) => item);

  return {
    summary: summaryRes.rows[0],
    totalCount,
    limit,
    offset,
    items
  };
}

export async function getListingInventoryDetail(
  pool: StrictPgPool,
  params: { storeId: string; listingId: string }
) {
  if (!UUID_REGEX.test(params.listingId)) {
    throw new InventoryDomainError('INVALID_LISTING_ID', 400, 'Invalid listingId UUID.');
  }

  const res = await pool.query(
    `SELECT l.id AS listing_id,
            l.merchant_id,
            l.title AS listing_title,
            l.price::float AS price,
            CASE
              WHEN jsonb_array_length(l.images) > 0 THEN l.images
              WHEN ssp.id IS NOT NULL THEN ssp.images
              ELSE '[]'::jsonb
            END AS images,
            l.is_available,
            l.status AS listing_status,
            l.catalogue_product_id,
            l.catalogue_variant_id,
            l.store_specific_product_id,
            l.store_specific_variant_id,
            COALESCE(p.name, ssp.name) AS product_name,
            COALESCE(p.category, ssp.category) AS category,
            COALESCE(cv.name, ssv.name) AS variant_name,
            (inv.listing_id IS NOT NULL) AS inventory_initialized,
            COALESCE(inv.allocated_quantity, 0)::int AS allocated_quantity,
            COALESCE(inv.reserved_quantity, 0)::int AS reserved_quantity,
            COALESCE(inv.available_quantity, 0)::int AS available_quantity,
            COALESCE(inv.stock_status, 'OUT_OF_STOCK') AS stock_status,
            COALESCE(inv.version, 0)::int AS version,
            inv.last_movement_at,
            COALESCE(inv.updated_at, l.updated_at) AS inventory_updated_at
     FROM store_product_listings l
     LEFT JOIN store_listing_inventory inv ON inv.listing_id = l.id
     LEFT JOIN catalogue_products p ON p.id = l.catalogue_product_id
     LEFT JOIN catalogue_product_variants cv ON cv.id = l.catalogue_variant_id
     LEFT JOIN store_specific_products ssp ON ssp.id = l.store_specific_product_id
     LEFT JOIN store_specific_product_variants ssv ON ssv.id = l.store_specific_variant_id
     WHERE l.id = $1 AND l.merchant_id = $2`,
    [params.listingId, params.storeId]
  );

  if (res.rows.length === 0) {
    throw new InventoryDomainError('LISTING_NOT_FOUND', 404, 'Store listing not found for this store.');
  }

  const movRes = await pool.query(
    `SELECT m.*, sa.email AS actor_email
     FROM inventory_stock_movements m
     JOIN seller_accounts sa ON sa.id = m.actor_seller_account_id
     WHERE m.merchant_id = $1 AND m.listing_id = $2
     ORDER BY m.created_at DESC, m.id DESC
     LIMIT 20`,
    [params.storeId, params.listingId]
  );

  return {
    inventory: res.rows[0],
    recentMovements: movRes.rows
  };
}

export async function listInventoryMovements(
  pool: StrictPgPool,
  params: {
    storeId: string;
    listingId: string | null;
    movementType: InventoryMovementType | null;
    limit: number;
    offset: number;
  }
) {
  const res = await pool.query(
    `WITH filtered AS (
       SELECT m.id, m.merchant_id, m.listing_id, m.movement_type, m.quantity_delta,
              m.previous_allocated_quantity, m.resulting_allocated_quantity,
              m.reserved_quantity_snapshot, m.reason, m.notes,
              m.actor_seller_account_id, m.supplier_receipt_item_id,
              m.idempotency_key, m.created_at,
              l.title AS listing_title,
              sa.email AS actor_email,
              sr.receipt_reference
       FROM inventory_stock_movements m
       JOIN store_product_listings l ON l.id = m.listing_id AND l.merchant_id = m.merchant_id
       JOIN seller_accounts sa ON sa.id = m.actor_seller_account_id
       LEFT JOIN supplier_receipt_items sri ON sri.id = m.supplier_receipt_item_id
       LEFT JOIN supplier_receipts sr ON sr.id = sri.receipt_id
       WHERE m.merchant_id = $1
         AND ($2::uuid IS NULL OR m.listing_id = $2)
         AND ($3::text IS NULL OR m.movement_type = $3)
     ),
     counted AS (
       SELECT COUNT(*)::int AS total_count FROM filtered
     ),
     paged AS (
       SELECT * FROM filtered
       ORDER BY created_at DESC, id DESC
       LIMIT $4 OFFSET $5
     )
     SELECT c.total_count, p.*
     FROM counted c
     LEFT JOIN paged p ON true
     ORDER BY p.created_at DESC NULLS LAST, p.id DESC NULLS LAST`,
    [params.storeId, params.listingId, params.movementType, params.limit, params.offset]
  );

  const totalCount = Number(res.rows[0]?.total_count ?? 0);
  const movements = res.rows
    .filter((r) => r.id !== null)
    .map(({ total_count: _tc, ...mov }) => mov);

  return { totalCount, limit: params.limit, offset: params.offset, movements };
}

export async function listSupplierReceipts(
  pool: StrictPgPool,
  params: { storeId: string; listingId?: string | null; limit: number; offset: number }
) {
  const listingFilter = params.listingId ?? null;
  const res = await pool.query(
    `WITH counted AS (
       SELECT COUNT(*)::int AS total_count
       FROM supplier_receipts sr
       WHERE sr.merchant_id = $1
         AND ($2::uuid IS NULL OR EXISTS (
           SELECT 1 FROM supplier_receipt_items sri_f
           WHERE sri_f.receipt_id = sr.id AND sri_f.listing_id = $2
         ))
     ),
     paged AS (
       SELECT sr.*, sa.email AS recorded_by_email
       FROM supplier_receipts sr
       JOIN seller_accounts sa ON sa.id = sr.recorded_by_seller_account_id
       WHERE sr.merchant_id = $1
         AND ($2::uuid IS NULL OR EXISTS (
           SELECT 1 FROM supplier_receipt_items sri_f
           WHERE sri_f.receipt_id = sr.id AND sri_f.listing_id = $2
         ))
       ORDER BY sr.receipt_date DESC, sr.created_at DESC, sr.id DESC
       LIMIT $3 OFFSET $4
     )
     SELECT c.total_count,
            p.*,
            COALESCE(
              json_agg(
                json_build_object(
                  'id', sri.id,
                  'listing_id', sri.listing_id,
                  'listing_title', l.title,
                  'received_quantity', sri.received_quantity,
                  'allocated_online_quantity', sri.allocated_online_quantity,
                  'remaining_unallocated_quantity', (sri.received_quantity - sri.allocated_online_quantity),
                  'unit_cost_note', sri.unit_cost_note,
                  'notes', sri.notes
                )
                ORDER BY sri.created_at ASC, sri.id ASC
              ) FILTER (WHERE sri.id IS NOT NULL),
              '[]'::json
            ) AS items
     FROM counted c
     LEFT JOIN paged p ON true
     LEFT JOIN supplier_receipt_items sri ON sri.receipt_id = p.id
     LEFT JOIN store_product_listings l ON l.id = sri.listing_id
     GROUP BY c.total_count, p.id, p.merchant_id, p.supplier_name, p.supplier_contact,
              p.receipt_reference, p.receipt_date, p.notes, p.idempotency_key,
              p.recorded_by_seller_account_id, p.created_at, p.recorded_by_email
     ORDER BY p.receipt_date DESC NULLS LAST, p.created_at DESC NULLS LAST, p.id DESC NULLS LAST`,
    [params.storeId, listingFilter, params.limit, params.offset]
  );

  const totalCount = Number(res.rows[0]?.total_count ?? 0);
  const receipts = res.rows
    .filter((r) => r.id !== null)
    .map(({ total_count: _tc, ...receipt }) => receipt);

  return { totalCount, limit: params.limit, offset: params.offset, receipts };
}

export async function getSupplierReceiptDetail(
  pool: StrictPgPool,
  params: { storeId: string; receiptId: string }
) {
  if (!UUID_REGEX.test(params.receiptId)) {
    throw new InventoryDomainError('INVALID_RECEIPT_ID', 400, 'Invalid receiptId UUID.');
  }

  const headRes = await pool.query(
    `SELECT sr.*, sa.email AS recorded_by_email
     FROM supplier_receipts sr
     JOIN seller_accounts sa ON sa.id = sr.recorded_by_seller_account_id
     WHERE sr.id = $1 AND sr.merchant_id = $2`,
    [params.receiptId, params.storeId]
  );
  if (headRes.rows.length === 0) {
    throw new InventoryDomainError('RECEIPT_NOT_FOUND', 404, 'Supplier receipt not found.');
  }

  const itemsRes = await pool.query(
    `SELECT sri.*,
            l.title AS listing_title,
            (sri.received_quantity - sri.allocated_online_quantity)::int AS remaining_unallocated_quantity
     FROM supplier_receipt_items sri
     JOIN store_product_listings l ON l.id = sri.listing_id
     WHERE sri.receipt_id = $1 AND sri.merchant_id = $2
     ORDER BY sri.created_at ASC, sri.id ASC`,
    [params.receiptId, params.storeId]
  );

  return {
    receipt: headRes.rows[0],
    items: itemsRes.rows
  };
}
