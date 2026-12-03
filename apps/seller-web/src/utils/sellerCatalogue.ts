import {
  AuthorizedSellerStore,
  hasSellerPermission,
  isPlausibleJwtFormat,
  resolveSellerApiUrl,
  SellerPermission
} from './sellerSession';
import { requestSellerJson, SellerApiCallResult } from './sellerOnboarding';

/**
 * Seller Store Catalogue API Client (`apps/seller-web`).
 *
 * All store-scoped endpoints strictly require an authenticated Seller JWT and
 * an authorized `activeStore` derived from `GET /api/v1/seller/stores`.
 * Frontend permission checks (`INVENTORY_READ` / `INVENTORY_WRITE`) never
 * replace backend store membership & RBAC enforcement.
 */

export interface GlobalCatalogueVariantPublic {
  id: string;
  name: string;
  barcode: string | null;
  attributes: Record<string, unknown>;
}

export interface GlobalCatalogueProductPublic {
  id: string;
  name: string;
  brand: string | null;
  category: string;
  description: string | null;
  barcode: string | null;
  image_url?: string | null;
  attributes: Record<string, unknown>;
  created_at: string;
  variants: GlobalCatalogueVariantPublic[];
}

export interface StoreSpecificVariant {
  id: string;
  store_product_id: string;
  name: string;
  normalized_name?: string;
  barcode: string | null;
  attributes: Record<string, unknown>;
  status: 'ACTIVE' | 'ARCHIVED';
  created_at: string;
}

export interface StoreSpecificProduct {
  id: string;
  merchant_id?: string;
  name: string;
  normalized_name?: string;
  description: string | null;
  category: string;
  barcode: string | null;
  attributes: Record<string, unknown>;
  images: string[];
  status: 'ACTIVE' | 'ARCHIVED';
  created_at: string;
  updated_at?: string;
  variants?: StoreSpecificVariant[];
}

export interface StoreProductListing {
  id: string;
  merchant_id: string;
  catalogue_product_id: string | null;
  catalogue_variant_id: string | null;
  store_specific_product_id: string | null;
  store_specific_variant_id: string | null;
  title: string;
  description_override: string | null;
  price: number;
  images: string[];
  product_images?: string[];
  global_image_url?: string | null;
  is_available: boolean;
  status: 'ACTIVE' | 'ARCHIVED';
  created_at: string;
  updated_at?: string;
  product_name?: string | null;
  category?: string | null;
  variant_name?: string | null;
}

export interface StoreCatalogueOverviewStats {
  totalListings: number;
  activeAvailableListings: number;
  unavailableOrArchivedListings: number;
  storeSpecificProductsCount: number;
  globalLinkedListingsCount: number;
}

export interface StoreEligibilityBannerInfo {
  tone: 'success' | 'warning' | 'error' | 'info';
  title: string;
  detail: string;
  isPubliclyEligible: boolean;
}

function guardStorePermission<T>(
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

export function computeStoreCatalogueOverview(
  listings: StoreProductListing[],
  storeProducts: StoreSpecificProduct[]
): StoreCatalogueOverviewStats {
  let activeAvailableListings = 0;
  let unavailableOrArchivedListings = 0;
  let globalLinkedListingsCount = 0;

  for (const l of listings) {
    if (l.catalogue_product_id) {
      globalLinkedListingsCount += 1;
    }
    if (l.status === 'ACTIVE' && l.is_available) {
      activeAvailableListings += 1;
    } else {
      unavailableOrArchivedListings += 1;
    }
  }

  return {
    totalListings: listings.length,
    activeAvailableListings,
    unavailableOrArchivedListings,
    storeSpecificProductsCount: storeProducts.length,
    globalLinkedListingsCount
  };
}

export function resolveStoreCatalogueEligibilityBanner(params: {
  activeStore: AuthorizedSellerStore;
  onboardingStatus: string | null;
}): StoreEligibilityBannerInfo {
  const { activeStore, onboardingStatus } = params;
  const isOpen = Boolean(activeStore.isOpen);

  if (!onboardingStatus) {
    return {
      tone: 'info',
      title: isOpen
        ? 'Storefront Is Open (Verification Managed by Store Owner)'
        : 'Storefront Is Currently Closed',
      detail:
        'You can prepare listings and store-specific products now. Public buyer discovery always requires Admin KYC approval and an open store.',
      isPubliclyEligible: false
    };
  }

  switch (onboardingStatus) {
    case 'APPROVED':
      return isOpen
        ? {
            tone: 'success',
            title: 'Store Approved & Open — Eligible Listings Are Publicly Discoverable',
            detail:
              'Active, available listings whose referenced product and variant are ACTIVE appear to buyers in public catalogue browsing.',
            isPubliclyEligible: true
          }
        : {
            tone: 'warning',
            title: 'Store Approved, Currently Closed',
            detail:
              'Onboarding verification is approved, but storefront is currently closed. Prepare catalogue listings now; public discovery requires the store to be open.',
            isPubliclyEligible: false
          };
    case 'SUSPENDED':
      return {
        tone: 'error',
        title: 'Store Suspended — Hidden From Public Catalogue Discovery',
        detail:
          'This store is suspended due to compliance enforcement. Listings remain saved privately, but buyers cannot discover this store until Admin reactivates it.',
        isPubliclyEligible: false
      };
    case 'REVERIFICATION_REQUIRED':
      return {
        tone: 'warning',
        title: 'Location Re-verification Required — Hidden From Public Discovery',
        detail:
          'Store details changed after approval and require fresh verification before reopening for buyers. Listings can still be prepared privately.',
        isPubliclyEligible: false
      };
    default:
      return {
        tone: 'info',
        title: `Store Verification Status: ${onboardingStatus.replace(/_/g, ' ')}`,
        detail:
          'You can prepare store products and listings now, but public catalogue discovery requires an Admin-approved onboarding profile and an open store.',
        isPubliclyEligible: false
      };
  }
}

// =========================================================================
// Public Global Catalogue Discovery (Read-Only for Seller Picker)
// =========================================================================

export async function searchGlobalCatalogueProducts(params: {
  apiUrl?: string;
  q?: string;
  category?: string;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<{ success: true; products: GlobalCatalogueProductPublic[] }>> {
  const fetchImpl = params.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
  if (!fetchImpl) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: 'Network client is unavailable.',
      code: 'FETCH_UNAVAILABLE',
      authExpired: false,
      forbidden: false
    };
  }

  const baseUrl = resolveSellerApiUrl(params.apiUrl);
  const qs = new URLSearchParams();
  if (params.q && params.q.trim()) qs.set('q', params.q.trim());
  if (params.category) qs.set('category', params.category);
  const query = qs.toString() ? `?${qs.toString()}` : '';

  try {
    const res = await fetchImpl(`${baseUrl}/api/v1/catalogue/products${query}`, {
      method: 'GET',
      headers: { 'ngrok-skip-browser-warning': 'true' }
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        data: null,
        error: typeof data?.error === 'string' ? data.error : `Request failed with status ${res.status}.`,
        code: typeof data?.code === 'string' ? data.code : 'REQUEST_FAILED',
        authExpired: false,
        forbidden: false
      };
    }
    return {
      ok: true,
      status: res.status,
      data,
      error: null,
      code: null,
      authExpired: false,
      forbidden: false
    };
  } catch {
    return {
      ok: false,
      status: 0,
      data: null,
      error: 'Unable to reach StreetVerse global catalogue.',
      code: 'NETWORK_ERROR',
      authExpired: false,
      forbidden: false
    };
  }
}

export async function fetchGlobalCatalogueProductDetail(params: {
  apiUrl?: string;
  productId: string;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<{ success: true; product: GlobalCatalogueProductPublic }>> {
  const fetchImpl = params.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
  if (!fetchImpl) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: 'Network client is unavailable.',
      code: 'FETCH_UNAVAILABLE',
      authExpired: false,
      forbidden: false
    };
  }
  const baseUrl = resolveSellerApiUrl(params.apiUrl);
  try {
    const res = await fetchImpl(
      `${baseUrl}/api/v1/catalogue/products/${encodeURIComponent(params.productId)}`,
      { method: 'GET', headers: { 'ngrok-skip-browser-warning': 'true' } }
    );
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        data: null,
        error: typeof data?.error === 'string' ? data.error : `Request failed with status ${res.status}.`,
        code: typeof data?.code === 'string' ? data.code : 'REQUEST_FAILED',
        authExpired: false,
        forbidden: false
      };
    }
    return {
      ok: true,
      status: res.status,
      data,
      error: null,
      code: null,
      authExpired: false,
      forbidden: false
    };
  } catch {
    return {
      ok: false,
      status: 0,
      data: null,
      error: 'Unable to load global product details.',
      code: 'NETWORK_ERROR',
      authExpired: false,
      forbidden: false
    };
  }
}

// =========================================================================
// Seller Store-Scoped Catalogue Endpoints
// =========================================================================

export async function fetchSellerStoreListings(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<{ success: true; listings: StoreProductListing[] }>> {
  const denied = guardStorePermission<{ success: true; listings: StoreProductListing[] }>(
    params.token,
    params.activeStore,
    'INVENTORY_READ'
  );
  if (denied) return denied;

  return requestSellerJson({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/catalogue/listings`,
    signal: params.signal,
    fetchImpl: params.fetchImpl
  });
}

export async function createSellerStoreListing(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  title: string;
  price: number;
  category?: string;
  catalogueProductId?: string | null;
  catalogueVariantId?: string | null;
  storeSpecificProductId?: string | null;
  storeSpecificVariantId?: string | null;
  descriptionOverride?: string | null;
  images?: string[];
  isAvailable?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<{ success: true; listing: StoreProductListing }>> {
  const denied = guardStorePermission<{ success: true; listing: StoreProductListing }>(
    params.token,
    params.activeStore,
    'INVENTORY_WRITE'
  );
  if (denied) return denied;

  return requestSellerJson({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/catalogue/listings`,
    method: 'POST',
    body: {
      title: params.title,
      price: params.price,
      ...(params.category ? { category: params.category } : {}),
      ...(params.catalogueProductId ? { catalogueProductId: params.catalogueProductId } : {}),
      ...(params.catalogueVariantId ? { catalogueVariantId: params.catalogueVariantId } : {}),
      ...(params.storeSpecificProductId ? { storeSpecificProductId: params.storeSpecificProductId } : {}),
      ...(params.storeSpecificVariantId ? { storeSpecificVariantId: params.storeSpecificVariantId } : {}),
      ...(params.descriptionOverride?.trim() ? { descriptionOverride: params.descriptionOverride.trim() } : {}),
      ...(params.images ? { images: params.images.slice(0, 6) } : {}),
      isAvailable: params.isAvailable !== false
    },
    fetchImpl: params.fetchImpl
  });
}

export async function updateSellerStoreListing(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  listingId: string;
  title?: string;
  price?: number;
  isAvailable?: boolean;
  descriptionOverride?: string | null;
  images?: string[];
  archive?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<{ success: true; listing: StoreProductListing }>> {
  const denied = guardStorePermission<{ success: true; listing: StoreProductListing }>(
    params.token,
    params.activeStore,
    'INVENTORY_WRITE'
  );
  if (denied) return denied;

  const body: Record<string, unknown> = {};
  if (params.title !== undefined) body.title = params.title;
  if (params.price !== undefined) body.price = params.price;
  if (params.isAvailable !== undefined) body.isAvailable = params.isAvailable;
  if (params.descriptionOverride !== undefined && params.descriptionOverride !== null && params.descriptionOverride.trim()) {
    body.descriptionOverride = params.descriptionOverride.trim();
  }
  if (params.images !== undefined) body.images = params.images.slice(0, 6);
  if (params.archive === true) body.archive = true;

  return requestSellerJson({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(
      params.activeStore!.id
    )}/catalogue/listings/${encodeURIComponent(params.listingId)}`,
    method: 'PATCH',
    body,
    fetchImpl: params.fetchImpl
  });
}

export async function fetchSellerStoreProducts(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<{ success: true; products: StoreSpecificProduct[] }>> {
  const denied = guardStorePermission<{ success: true; products: StoreSpecificProduct[] }>(
    params.token,
    params.activeStore,
    'INVENTORY_READ'
  );
  if (denied) return denied;

  return requestSellerJson({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/catalogue/products`,
    signal: params.signal,
    fetchImpl: params.fetchImpl
  });
}

export async function fetchSellerStoreProductDetail(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  productId: string;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<{ success: true; product: StoreSpecificProduct }>> {
  const denied = guardStorePermission<{ success: true; product: StoreSpecificProduct }>(
    params.token,
    params.activeStore,
    'INVENTORY_READ'
  );
  if (denied) return denied;

  return requestSellerJson({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(
      params.activeStore!.id
    )}/catalogue/products/${encodeURIComponent(params.productId)}`,
    fetchImpl: params.fetchImpl
  });
}

export async function createSellerStoreProduct(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  name: string;
  category: string;
  description?: string | null;
  barcode?: string | null;
  attributes: Record<string, unknown>;
  images?: string[];
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<{ success: true; product: StoreSpecificProduct }>> {
  const denied = guardStorePermission<{ success: true; product: StoreSpecificProduct }>(
    params.token,
    params.activeStore,
    'INVENTORY_WRITE'
  );
  if (denied) return denied;

  return requestSellerJson({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/catalogue/products`,
    method: 'POST',
    body: {
      name: params.name,
      category: params.category,
      ...(params.description?.trim() ? { description: params.description.trim() } : {}),
      ...(params.barcode?.trim() ? { barcode: params.barcode.trim() } : {}),
      attributes: params.attributes,
      images: (params.images || []).slice(0, 6)
    },
    fetchImpl: params.fetchImpl
  });
}

export async function updateSellerStoreProduct(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  productId: string;
  name?: string;
  category?: string;
  description?: string | null;
  barcode?: string | null;
  attributes?: Record<string, unknown>;
  images?: string[];
  archive?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<{ success: true; product: StoreSpecificProduct }>> {
  const denied = guardStorePermission<{ success: true; product: StoreSpecificProduct }>(
    params.token,
    params.activeStore,
    'INVENTORY_WRITE'
  );
  if (denied) return denied;

  const body: Record<string, unknown> = {};
  if (params.name !== undefined) body.name = params.name;
  if (params.category !== undefined) body.category = params.category;
  if (params.description !== undefined && params.description !== null && params.description.trim()) {
    body.description = params.description.trim();
  }
  if (params.barcode !== undefined && params.barcode !== null && params.barcode.trim()) {
    body.barcode = params.barcode.trim();
  }
  if (params.attributes !== undefined) body.attributes = params.attributes;
  if (params.images !== undefined) body.images = params.images.slice(0, 6);
  if (params.archive === true) body.archive = true;

  return requestSellerJson({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(
      params.activeStore!.id
    )}/catalogue/products/${encodeURIComponent(params.productId)}`,
    method: 'PATCH',
    body,
    fetchImpl: params.fetchImpl
  });
}

export async function fetchSellerStoreProductVariants(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  productId: string;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<{ success: true; variants: StoreSpecificVariant[] }>> {
  const denied = guardStorePermission<{ success: true; variants: StoreSpecificVariant[] }>(
    params.token,
    params.activeStore,
    'INVENTORY_READ'
  );
  if (denied) return denied;

  return requestSellerJson({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(
      params.activeStore!.id
    )}/catalogue/products/${encodeURIComponent(params.productId)}/variants`,
    fetchImpl: params.fetchImpl
  });
}

export async function createSellerStoreProductVariant(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  productId: string;
  name: string;
  barcode?: string | null;
  attributes: Record<string, unknown>;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<{ success: true; variant: StoreSpecificVariant }>> {
  const denied = guardStorePermission<{ success: true; variant: StoreSpecificVariant }>(
    params.token,
    params.activeStore,
    'INVENTORY_WRITE'
  );
  if (denied) return denied;

  return requestSellerJson({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(
      params.activeStore!.id
    )}/catalogue/products/${encodeURIComponent(params.productId)}/variants`,
    method: 'POST',
    body: {
      name: params.name,
      ...(params.barcode?.trim() ? { barcode: params.barcode.trim() } : {}),
      attributes: params.attributes
    },
    fetchImpl: params.fetchImpl
  });
}

export async function updateSellerStoreProductVariant(params: {
  apiUrl?: string;
  token: string | null | undefined;
  activeStore: AuthorizedSellerStore | null | undefined;
  productId: string;
  variantId: string;
  name?: string;
  barcode?: string | null;
  attributes?: Record<string, unknown>;
  archive?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<SellerApiCallResult<{ success: true; variant: StoreSpecificVariant }>> {
  const denied = guardStorePermission<{ success: true; variant: StoreSpecificVariant }>(
    params.token,
    params.activeStore,
    'INVENTORY_WRITE'
  );
  if (denied) return denied;

  const body: Record<string, unknown> = {};
  if (params.name !== undefined) body.name = params.name;
  if (params.barcode !== undefined && params.barcode !== null && params.barcode.trim()) {
    body.barcode = params.barcode.trim();
  }
  if (params.attributes !== undefined) body.attributes = params.attributes;
  if (params.archive === true) body.archive = true;

  return requestSellerJson({
    apiUrl: params.apiUrl,
    token: params.token!.trim(),
    path: `/api/v1/seller/stores/${encodeURIComponent(
      params.activeStore!.id
    )}/catalogue/products/${encodeURIComponent(params.productId)}/variants/${encodeURIComponent(
      params.variantId
    )}`,
    method: 'PATCH',
    body,
    fetchImpl: params.fetchImpl
  });
}
