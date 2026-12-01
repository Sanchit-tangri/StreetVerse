import {
  AuthorizedSellerStore,
  hasSellerPermission,
  isPlausibleJwtFormat,
  SellerPermission
} from './sellerSession';
import { requestSellerJson, SellerApiCallResult } from './sellerOnboarding';

/**
 * Seller Store Inventory & Online Stock Allocation API Client (`apps/seller-web`).
 *
 * All operations require an authenticated Seller JWT (`INVENTORY_READ` / `INVENTORY_WRITE`)
 * and scope strictly to `activeStore.id`.
 *
 * Inventory Domain Boundary:
 * StreetVerse tracks ONLY explicit online stock allocated by the Seller per listing
 * (`Available online = Allocated online - Reserved online`). Physical shop stock
 * stays under merchant control and is never automatically synced or mirrored.
 */

export type InventoryStockStatus = 'IN_STOCK' | 'RESERVED_ONLY' | 'OUT_OF_STOCK';

export type InventoryMovementType =
  | 'ONLINE_ALLOCATION'
  | 'ALLOCATION_REDUCTION'
  | 'WALK_IN_CONSUMPTION'
  | 'DAMAGE_EXPIRY'
  | 'CORRECTION';

export interface StoreInventorySummaryStats {
  total_listings: number;
  initialized_listings: number;
  in_stock_listings: number;
  reserved_only_listings: number;
  out_of_stock_listings: number;
  total_allocated_units: number;
  total_reserved_units: number;
  total_available_units: number;
}

export interface StoreInventoryListingItem {
  listing_id: string;
  merchant_id: string;
  listing_title: string;
  price: number;
  images?: string[];
  is_available: boolean;
  listing_status: 'ACTIVE' | 'ARCHIVED';
  catalogue_product_id: string | null;
  catalogue_variant_id: string | null;
  store_specific_product_id: string | null;
  store_specific_variant_id: string | null;
  product_name: string | null;
  category: string | null;
  variant_name: string | null;
  inventory_initialized: boolean;
  allocated_quantity: number;
  reserved_quantity: number;
  available_quantity: number;
  stock_status: InventoryStockStatus;
  version: number;
  last_movement_at: string | null;
  inventory_updated_at: string;
  listing_created_at?: string;
}

export interface InventoryBalanceRecord {
  listing_id: string;
  merchant_id: string;
  allocated_quantity: number;
  reserved_quantity: number;
  available_quantity: number;
  stock_status: InventoryStockStatus;
  version: number;
  last_movement_at: string | null;
  updated_at: string;
}

export interface InventoryMovementRecord {
  id: string;
  merchant_id: string;
  listing_id: string;
  listing_title?: string;
  movement_type: InventoryMovementType;
  quantity_delta: number;
  previous_allocated_quantity: number;
  resulting_allocated_quantity: number;
  reserved_quantity_snapshot: number;
  reason: string | null;
  notes: string | null;
  actor_seller_account_id: string;
  actor_email?: string | null;
  supplier_receipt_item_id: string | null;
  receipt_reference?: string | null;
  idempotency_key: string | null;
  created_at: string;
}

export interface SupplierReceiptItemRecord {
  id: string;
  receipt_id?: string;
  listing_id: string;
  listing_title?: string | null;
  received_quantity: number;
  allocated_online_quantity: number;
  remaining_unallocated_quantity: number;
  unit_cost_note: string | null;
  notes: string | null;
}

export interface SupplierReceiptRecord {
  id: string;
  merchant_id: string;
  supplier_name: string;
  supplier_contact: string | null;
  receipt_reference: string;
  receipt_date: string;
  notes: string | null;
  idempotency_key: string | null;
  recorded_by_seller_account_id: string;
  recorded_by_email?: string | null;
  created_at: string;
  items?: SupplierReceiptItemRecord[];
}

export interface StoreInventoryListResponse {
  success: true;
  summary: StoreInventorySummaryStats;
  totalCount: number;
  limit: number;
  offset: number;
  items: StoreInventoryListingItem[];
}

export interface ListingInventoryDetailResponse {
  success: true;
  inventory: StoreInventoryListingItem;
  recentMovements: InventoryMovementRecord[];
}

export interface InventoryMovementsResponse {
  success: true;
  totalCount: number;
  limit: number;
  offset: number;
  movements: InventoryMovementRecord[];
}

export interface SupplierReceiptsListResponse {
  success: true;
  totalCount: number;
  limit: number;
  offset: number;
  receipts: SupplierReceiptRecord[];
}

export interface SupplierReceiptDetailResponse {
  success: true;
  receipt: SupplierReceiptRecord;
  items: SupplierReceiptItemRecord[];
}

function guardInventoryPermission<T>(
  token: string | null | undefined,
  activeStore: AuthorizedSellerStore | null | undefined,
  permission: SellerPermission
): SellerApiCallResult<T> | null {
  if (!isPlausibleJwtFormat(token)) {
    return {
      ok: false,
      status: 401,
      data: null,
      error: 'Seller authentication is required. Please sign in again.',
      code: 'AUTH_REQUIRED',
      authExpired: true,
      forbidden: false
    };
  }
  if (!activeStore || !activeStore.id) {
    return {
      ok: false,
      status: 400,
      data: null,
      error: 'Please select an authorized store first.',
      code: 'STORE_REQUIRED',
      authExpired: false,
      forbidden: false
    };
  }
  if (!hasSellerPermission(activeStore, permission)) {
    return {
      ok: false,
      status: 403,
      data: null,
      error: `Store permission ${permission} is required for ${activeStore.businessName} (current role: ${activeStore.role}).`,
      code: 'INSUFFICIENT_STORE_PERMISSIONS',
      authExpired: false,
      forbidden: true
    };
  }
  return null;
}

export function createInventoryIdempotencyKey(prefix = 'inv'): string {
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'inv';
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${cleanPrefix}-${crypto.randomUUID()}`;
  }
  const rand = Math.random().toString(36).slice(2, 12);
  return `${cleanPrefix}-${Date.now().toString(36)}-${rand}`;
}

export function computeUnallocatedReceiptQty(item: {
  received_quantity: number;
  allocated_online_quantity: number;
}): number {
  return Math.max(0, Number(item.received_quantity || 0) - Number(item.allocated_online_quantity || 0));
}

export function getInventoryStatusMeta(
  status: InventoryStockStatus,
  initialized: boolean
): { label: string; toneClass: string; helper: string } {
  if (!initialized) {
    return {
      label: 'Not Initialized',
      toneClass: 'bg-surface-container-high text-on-surface-variant border border-surface-container',
      helper: 'Online stock tracking has not been initialized yet.'
    };
  }
  switch (status) {
    case 'IN_STOCK':
      return {
        label: 'In Stock Online',
        toneClass: 'bg-secondary/15 text-secondary border border-secondary/30',
        helper: 'Available online units are ready for orders.'
      };
    case 'RESERVED_ONLY':
      return {
        label: 'Reserved Only',
        toneClass: 'bg-amber-500/15 text-amber-800 dark:text-amber-200 border border-amber-500/30',
        helper: 'All allocated online stock is currently held by committed orders.'
      };
    default:
      return {
        label: 'Out of Stock Online',
        toneClass: 'bg-error/10 text-error border border-error/25',
        helper: '0 online units allocated or available.'
      };
  }
}

export function formatMovementTypeLabel(movementType: InventoryMovementType): {
  label: string;
  badgeClass: string;
} {
  switch (movementType) {
    case 'ONLINE_ALLOCATION':
      return { label: 'Online Allocation', badgeClass: 'bg-secondary/15 text-secondary' };
    case 'ALLOCATION_REDUCTION':
      return { label: 'Allocation Reduction', badgeClass: 'bg-amber-500/15 text-amber-800 dark:text-amber-200' };
    case 'WALK_IN_CONSUMPTION':
      return { label: 'Walk-in Consumption', badgeClass: 'bg-primary/15 text-primary' };
    case 'DAMAGE_EXPIRY':
      return { label: 'Damage / Expiry', badgeClass: 'bg-error/15 text-error' };
    case 'CORRECTION':
      return { label: 'Inventory Correction', badgeClass: 'bg-surface-container-high text-on-surface' };
  }
}

export function getInventoryErrorMessage(
  result: Pick<SellerApiCallResult<unknown>, 'error' | 'code' | 'details'>,
  fallback: string
): string {
  if (!result.code) return result.error || fallback;
  switch (result.code) {
    case 'EXCEEDS_RESERVED_STOCK': {
      const reserved = result.details?.currentReserved;
      return typeof reserved === 'number'
        ? `Cannot withdraw committed online stock: ${reserved} unit(s) are currently reserved for online orders. Maximum reduction must leave at least ${reserved} allocated unit(s).`
        : result.error || 'Committed online stock is reserved and cannot be withdrawn.';
    }
    case 'NEGATIVE_ALLOCATED_QUANTITY':
      return result.error || 'Allocated online stock cannot go below 0.';
    case 'EXCEEDS_RECEIPT_QUANTITY':
      return (
        result.error ||
        'Requested online allocation exceeds the remaining unallocated quantity on the selected supplier receipt item.'
      );
    case 'CORRECTION_REASON_REQUIRED':
      return 'A descriptive reason (at least 3 characters) is mandatory for inventory corrections.';
    case 'ARCHIVED_LISTING_NOT_MUTABLE':
      return 'Archived listings cannot be initialized or modified.';
    case 'DUPLICATE_SUPPLIER_RECEIPT':
      return 'A supplier receipt with this receipt/invoice reference already exists for this store.';
    case 'IDEMPOTENCY_KEY_CONFLICT':
      return 'This submission key was already used for a different inventory action. Reset or start a fresh action.';
    default:
      return result.error || fallback;
  }
}

export async function fetchStoreInventory(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  status?: InventoryStockStatus | '';
  category?: string;
  q?: string;
  includeArchived?: boolean;
  limit?: number;
  offset?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<StoreInventoryListResponse>> {
  const denied = guardInventoryPermission<StoreInventoryListResponse>(
    params.token,
    params.activeStore,
    'INVENTORY_READ'
  );
  if (denied) return denied;

  const qs = new URLSearchParams();
  if (params.status) qs.set('status', params.status);
  if (params.category) qs.set('category', params.category);
  if (params.q && params.q.trim()) qs.set('q', params.q.trim());
  if (params.includeArchived) qs.set('includeArchived', 'true');
  if (params.limit !== undefined) qs.set('limit', String(params.limit));
  if (params.offset !== undefined) qs.set('offset', String(params.offset));
  const query = qs.toString() ? `?${qs.toString()}` : '';

  return requestSellerJson({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/inventory${query}`,
    signal: params.signal,
    fetchImpl: params.fetchImpl
  });
}

export async function fetchListingInventoryDetail(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  listingId: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<ListingInventoryDetailResponse>> {
  const denied = guardInventoryPermission<ListingInventoryDetailResponse>(
    params.token,
    params.activeStore,
    'INVENTORY_READ'
  );
  if (denied) return denied;

  return requestSellerJson({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/inventory/listings/${encodeURIComponent(params.listingId)}`,
    signal: params.signal,
    fetchImpl: params.fetchImpl
  });
}

export async function fetchInventoryMovements(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  listingId?: string;
  movementType?: InventoryMovementType | '';
  limit?: number;
  offset?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<InventoryMovementsResponse>> {
  const denied = guardInventoryPermission<InventoryMovementsResponse>(
    params.token,
    params.activeStore,
    'INVENTORY_READ'
  );
  if (denied) return denied;

  const qs = new URLSearchParams();
  if (params.listingId && params.listingId.trim()) qs.set('listingId', params.listingId.trim());
  if (params.movementType) qs.set('movementType', params.movementType);
  if (params.limit !== undefined) qs.set('limit', String(params.limit));
  if (params.offset !== undefined) qs.set('offset', String(params.offset));
  const query = qs.toString() ? `?${qs.toString()}` : '';

  return requestSellerJson({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/inventory/movements${query}`,
    signal: params.signal,
    fetchImpl: params.fetchImpl
  });
}

export async function fetchSupplierReceipts(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  listingId?: string;
  limit?: number;
  offset?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<SupplierReceiptsListResponse>> {
  const denied = guardInventoryPermission<SupplierReceiptsListResponse>(
    params.token,
    params.activeStore,
    'INVENTORY_READ'
  );
  if (denied) return denied;

  const qs = new URLSearchParams();
  if (params.listingId && params.listingId.trim()) qs.set('listingId', params.listingId.trim());
  if (params.limit !== undefined) qs.set('limit', String(params.limit));
  if (params.offset !== undefined) qs.set('offset', String(params.offset));
  const query = qs.toString() ? `?${qs.toString()}` : '';

  return requestSellerJson({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/inventory/receipts${query}`,
    signal: params.signal,
    fetchImpl: params.fetchImpl
  });
}

export async function fetchSupplierReceiptDetail(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  receiptId: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<SupplierReceiptDetailResponse>> {
  const denied = guardInventoryPermission<SupplierReceiptDetailResponse>(
    params.token,
    params.activeStore,
    'INVENTORY_READ'
  );
  if (denied) return denied;

  return requestSellerJson({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/inventory/receipts/${encodeURIComponent(params.receiptId)}`,
    signal: params.signal,
    fetchImpl: params.fetchImpl
  });
}

export async function initializeListingInventoryApi(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  listingId: string;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<{ success: true; initialized: boolean; balance: InventoryBalanceRecord }>> {
  const denied = guardInventoryPermission<{
    success: true;
    initialized: boolean;
    balance: InventoryBalanceRecord;
  }>(params.token, params.activeStore, 'INVENTORY_WRITE');
  if (denied) return denied;

  return requestSellerJson({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    method: 'POST',
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/inventory/listings/${encodeURIComponent(params.listingId)}/initialize`,
    body: {},
    fetchImpl: params.fetchImpl
  });
}

export type InventoryMutationEndpointSuffix =
  | 'allocations'
  | 'allocations/reduce'
  | 'walk-in-consumption'
  | 'damage-expiry'
  | 'corrections';

export async function mutateListingInventoryApi(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  listingId: string;
  movementType: InventoryMovementType;
  quantity?: number;
  quantityDelta?: number;
  reason?: string;
  notes?: string;
  supplierReceiptItemId?: string;
  idempotencyKey?: string;
  fetchImpl?: typeof fetch;
}): Promise<
  SellerApiCallResult<{
    success: true;
    idempotentReplay: boolean;
    balance: InventoryBalanceRecord;
    movement: InventoryMovementRecord;
  }>
> {
  const denied = guardInventoryPermission<{
    success: true;
    idempotentReplay: boolean;
    balance: InventoryBalanceRecord;
    movement: InventoryMovementRecord;
  }>(params.token, params.activeStore, 'INVENTORY_WRITE');
  if (denied) return denied;

  const routeMap: Record<InventoryMovementType, InventoryMutationEndpointSuffix> = {
    ONLINE_ALLOCATION: 'allocations',
    ALLOCATION_REDUCTION: 'allocations/reduce',
    WALK_IN_CONSUMPTION: 'walk-in-consumption',
    DAMAGE_EXPIRY: 'damage-expiry',
    CORRECTION: 'corrections'
  };
  const suffix = routeMap[params.movementType];
  const idempotencyKey = params.idempotencyKey?.trim() || createInventoryIdempotencyKey('inv');

  const body: Record<string, unknown> = {
    idempotencyKey
  };
  if (params.movementType === 'CORRECTION') {
    body.quantityDelta = params.quantityDelta;
  } else {
    body.quantity = params.quantity;
  }
  if (params.reason && params.reason.trim()) {
    body.reason = params.reason.trim();
  }
  if (params.notes && params.notes.trim()) {
    body.notes = params.notes.trim();
  }
  if (params.supplierReceiptItemId && params.supplierReceiptItemId.trim()) {
    body.supplierReceiptItemId = params.supplierReceiptItemId.trim();
  }

  return requestSellerJson({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    method: 'POST',
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/inventory/listings/${encodeURIComponent(params.listingId)}/${suffix}`,
    headers: { 'Idempotency-Key': idempotencyKey },
    body,
    fetchImpl: params.fetchImpl
  });
}

export async function recordSupplierReceiptApi(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  supplierName: string;
  supplierContact?: string;
  receiptReference: string;
  receiptDate: string;
  notes?: string;
  idempotencyKey?: string;
  items: Array<{
    listingId: string;
    receivedQuantity: number;
    unitCostNote?: string;
    notes?: string;
  }>;
  fetchImpl?: typeof fetch;
}): Promise<
  SellerApiCallResult<{
    success: true;
    idempotentReplay: boolean;
    receipt: SupplierReceiptRecord;
    items: SupplierReceiptItemRecord[];
  }>
> {
  const denied = guardInventoryPermission<{
    success: true;
    idempotentReplay: boolean;
    receipt: SupplierReceiptRecord;
    items: SupplierReceiptItemRecord[];
  }>(params.token, params.activeStore, 'INVENTORY_WRITE');
  if (denied) return denied;

  const idempotencyKey = params.idempotencyKey?.trim() || createInventoryIdempotencyKey('rcpt');

  return requestSellerJson({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    method: 'POST',
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/inventory/receipts`,
    headers: { 'Idempotency-Key': idempotencyKey },
    body: {
      supplierName: params.supplierName.trim(),
      ...(params.supplierContact?.trim() ? { supplierContact: params.supplierContact.trim() } : {}),
      receiptReference: params.receiptReference.trim(),
      receiptDate: params.receiptDate.trim(),
      ...(params.notes?.trim() ? { notes: params.notes.trim() } : {}),
      idempotencyKey,
      items: params.items.map((item) => ({
        listingId: item.listingId,
        receivedQuantity: item.receivedQuantity,
        ...(item.unitCostNote?.trim() ? { unitCostNote: item.unitCostNote.trim() } : {}),
        ...(item.notes?.trim() ? { notes: item.notes.trim() } : {})
      }))
    },
    fetchImpl: params.fetchImpl
  });
}
