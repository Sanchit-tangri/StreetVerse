import { resolveBuyerApiUrl } from './buyerSession';
import { isValidCoordinatePair } from './buyerLocation';

export interface GroceryCategoryNavItem {
  value: string;
  label: string;
  shortLabel: string;
}

export const BUYER_GROCERY_CATEGORIES: ReadonlyArray<GroceryCategoryNavItem> = [
  { value: 'ALL', label: 'All Groceries', shortLabel: 'All' },
  { value: 'GROCERY', label: 'Grocery & Staples', shortLabel: 'Staples' },
  { value: 'FRESH_PRODUCE', label: 'Fresh Produce', shortLabel: 'Produce' },
  { value: 'DAIRY', label: 'Dairy & Refrigerated', shortLabel: 'Dairy' },
  { value: 'BEVERAGES', label: 'Beverages', shortLabel: 'Beverages' },
  { value: 'SNACKS', label: 'Snacks & Bakery', shortLabel: 'Snacks' },
  { value: 'PANTRY', label: 'Pantry & Cooking', shortLabel: 'Pantry' },
  { value: 'HOUSEHOLD', label: 'Household Care', shortLabel: 'Household' },
  { value: 'PERSONAL_CARE', label: 'Personal Care', shortLabel: 'Personal Care' }
];

export type BuyerAvailabilityStatus =
  | 'AVAILABLE'
  | 'OUT_OF_STOCK'
  | 'NOT_TRACKED'
  | 'LISTING_UNAVAILABLE';

export interface PublicStoreSampleListing {
  id: string;
  title: string;
  price: number;
  images?: string[] | null;
  is_available: boolean;
  availability_status?: BuyerAvailabilityStatus;
  category: string;
  catalogue_product_id: string | null;
  catalogue_variant_id?: string | null;
  store_specific_product_id: string | null;
  store_specific_variant_id?: string | null;
  variant_name?: string | null;
}

export interface PublicStoreEligibilityInfo {
  withinDiscoveryRadius: boolean | null;
  discoveryRadiusKm: number | null;
  merchantDeliveryEligible: boolean | null;
  platformCoverageEligible: boolean | null;
  deliveryEligibilityStatus: 'UNVERIFIED';
}

export interface PublicStoreDiscoveryMetadata {
  mode: 'SPATIAL' | 'UNSCOPED';
  latitude: number | null;
  longitude: number | null;
  requestedRadiusKm: number | null;
  initialRadiusKm: number;
  expandedRadiusKm: number;
  maxRadiusKm: number;
  appliedRadiusKm: number | null;
  expanded: boolean;
  distanceMetric: 'STRAIGHT_LINE_EARTH_DISTANCE' | null;
  eligibility: {
    merchantDeliveryRadiusSupported: boolean;
    platformDeliveryCoverageSupported: boolean;
    deliveryEligibilityStatus: 'UNVERIFIED';
    note: string;
  };
}

export interface PublicStoreSummary {
  id: string;
  business_name: string;
  category: string;
  address: string;
  pincode: string;
  latitude: number | null;
  longitude: number | null;
  is_open: boolean;
  rating: number | null;
  distance_meters?: number | null;
  within_initial_radius?: boolean | null;
  discovery_band?: 'WITHIN_2_KM' | 'EXPANDED_2_TO_5_KM' | null;
  active_listing_count: number;
  available_listing_count?: number;
  min_price: number | null;
  max_price: number | null;
  matched_categories: string[];
  sample_listings: PublicStoreSampleListing[];
  eligibility?: PublicStoreEligibilityInfo;
}

export interface PublicStoreHeader {
  id: string;
  business_name: string;
  category: string;
  address: string;
  pincode: string;
  is_open: boolean;
  eligible: boolean;
  unavailable_reason: 'STORE_CLOSED' | 'NOT_APPROVED' | null;
}

export interface PublicStoreListing {
  id: string;
  title: string;
  description_override: string | null;
  price: number;
  images: string[];
  is_available: boolean;
  availability_status?: BuyerAvailabilityStatus;
  created_at: string;
  catalogue_product_id: string | null;
  catalogue_variant_id: string | null;
  store_specific_product_id: string | null;
  store_specific_variant_id: string | null;
  product_name: string;
  global_name: string | null;
  store_product_name: string | null;
  brand: string | null;
  category: string;
  variant_name: string | null;
  product_description?: string | null;
  attributes?: Record<string, unknown> | null;
  product_images?: string[];
}

export interface PublicGlobalVariant {
  id: string;
  name: string;
  barcode: string | null;
  attributes: Record<string, unknown>;
}

export interface PublicGlobalProduct {
  id: string;
  name: string;
  brand: string | null;
  category: string;
  description: string | null;
  barcode: string | null;
  attributes: Record<string, unknown>;
  created_at: string;
  variants: PublicGlobalVariant[];
}

export interface CrossStorePriceOffer {
  storeId: string;
  storeName: string;
  storeAddress: string;
  storePincode: string;
  listingId: string;
  title: string;
  price: number;
  isAvailable: boolean;
  availabilityStatus: BuyerAvailabilityStatus;
  catalogueProductId: string;
  catalogueVariantId: string | null;
  variantName: string | null;
  distanceMeters: number | null;
  /** Public catalogue APIs do not verify per-address delivery eligibility yet. */
  deliveryEligibilityVerified: false;
}

export interface CatalogueApiResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  error: string | null;
  code: string | null;
}

export function formatGroceryCategoryLabel(category: string | null | undefined): string {
  if (!category) return 'Grocery';
  const match = BUYER_GROCERY_CATEGORIES.find((c) => c.value === category);
  if (match) return match.label;
  return category
    .toLowerCase()
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export function formatInrPrice(amount: number | null | undefined): string {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '—';
  const hasDecimals = Math.round(amount * 100) % 100 !== 0;
  return `₹${amount.toLocaleString('en-IN', {
    minimumFractionDigits: hasDecimals ? 2 : 0,
    maximumFractionDigits: 2
  })}`;
}

export function formatStraightLineDistance(distanceMeters: number | null | undefined): string | null {
  if (typeof distanceMeters !== 'number' || !Number.isFinite(distanceMeters) || distanceMeters < 0) {
    return null;
  }
  if (distanceMeters < 1000) {
    return `${Math.round(distanceMeters)} m (straight-line)`;
  }
  return `${(distanceMeters / 1000).toFixed(1)} km (straight-line)`;
}

export function resolveListingSourceType(
  listing: Pick<PublicStoreListing, 'catalogue_product_id' | 'store_specific_product_id'>
): 'GLOBAL' | 'STORE_SPECIFIC' {
  return listing.catalogue_product_id ? 'GLOBAL' : 'STORE_SPECIFIC';
}

export interface BuyerAvailabilityBadgeMeta {
  code: BuyerAvailabilityStatus | 'STORE_CLOSED' | 'NOT_LISTED';
  label: string;
  badgeClass: string;
  textClass: string;
  dotClass: string;
  helperText: string;
}

/**
 * Translates authoritative listing & online inventory status into buyer-safe labels.
 * Never infers positive online stock from listing `is_available` alone and never
 * displays exact allocated/reserved/available quantities.
 */
export function resolveBuyerAvailabilityMeta(params: {
  availabilityStatus?: BuyerAvailabilityStatus | string | null;
  isAvailable?: boolean | null;
  storeUnavailableReason?: 'STORE_CLOSED' | 'NOT_APPROVED' | null;
  notListed?: boolean;
}): BuyerAvailabilityBadgeMeta {
  if (params.storeUnavailableReason === 'STORE_CLOSED') {
    return {
      code: 'STORE_CLOSED',
      label: 'Store currently closed',
      badgeClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30',
      textClass: 'text-amber-700 dark:text-amber-300',
      dotClass: 'bg-amber-500',
      helperText: 'This store is currently closed. Live listings reopen when the merchant opens.'
    };
  }

  if (params.notListed) {
    return {
      code: 'NOT_LISTED',
      label: 'Variant not offered by this store',
      badgeClass: 'bg-surface-container text-on-surface-variant border border-surface-container-high',
      textClass: 'text-outline',
      dotClass: 'bg-outline',
      helperText: 'Select another listed variant or check comparison stores below.'
    };
  }

  const raw = params.availabilityStatus;
  let resolved: BuyerAvailabilityStatus;
  if (params.isAvailable === false || raw === 'LISTING_UNAVAILABLE') {
    resolved = 'LISTING_UNAVAILABLE';
  } else if (raw === 'AVAILABLE' || raw === 'OUT_OF_STOCK' || raw === 'NOT_TRACKED') {
    resolved = raw;
  } else {
    resolved = 'NOT_TRACKED';
  }

  switch (resolved) {
    case 'AVAILABLE':
      return {
        code: 'AVAILABLE',
        label: 'Available online',
        badgeClass: 'bg-secondary/15 text-secondary border border-secondary/30',
        textClass: 'text-secondary',
        dotClass: 'bg-secondary',
        helperText:
          'Informational snapshot from online store allocation (availability is not reserved until checkout).'
      };
    case 'OUT_OF_STOCK':
      return {
        code: 'OUT_OF_STOCK',
        label: 'Out of stock',
        badgeClass: 'bg-error/10 text-error border border-error/25',
        textClass: 'text-error',
        dotClass: 'bg-error',
        helperText: 'Currently out of allocated online stock at this store.'
      };
    case 'LISTING_UNAVAILABLE':
      return {
        code: 'LISTING_UNAVAILABLE',
        label: 'Listing unavailable',
        badgeClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30',
        textClass: 'text-amber-700 dark:text-amber-300',
        dotClass: 'bg-amber-500',
        helperText: 'This store listing is temporarily paused.'
      };
    case 'NOT_TRACKED':
    default:
      return {
        code: 'NOT_TRACKED',
        label: 'Availability not confirmed',
        badgeClass: 'bg-surface-container text-on-surface-variant border border-surface-container-high',
        textClass: 'text-on-surface-variant',
        dotClass: 'bg-outline',
        helperText:
          'Online stock allocation is not yet tracked for this listing. Live fulfilment is not guaranteed.'
      };
  }
}

export function formatAttributeEntries(
  attributes: Record<string, unknown> | null | undefined
): Array<{ key: string; label: string; value: string }> {
  if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) {
    return [];
  }
  const labels: Record<string, string> = {
    unit: 'Unit',
    quantity: 'Quantity',
    itemsPerBox: 'Items per Box',
    vegetarian: 'Vegetarian',
    organic: 'Organic',
    flavour: 'Flavour',
    packSize: 'Pack Size',
    skinType: 'Skin Type'
  };

  const unit = typeof attributes.unit === 'string' ? attributes.unit.toUpperCase() : '';
  const qty =
    typeof attributes.quantity === 'number' && Number.isFinite(attributes.quantity)
      ? attributes.quantity
      : null;
  const itemsPerBox =
    unit === 'BOX' && typeof attributes.itemsPerBox === 'number' && Number.isFinite(attributes.itemsPerBox)
      ? attributes.itemsPerBox
      : null;

  const entries: Array<{ key: string; label: string; value: string }> = [];
  if (qty !== null && unit) {
    entries.push({
      key: 'quantity',
      label: 'Quantity',
      value: itemsPerBox !== null ? `${qty} ${unit} (${itemsPerBox} per box)` : `${qty} ${unit}`
    });
  } else if (unit) {
    entries.push({
      key: 'unit',
      label: 'Unit',
      value: itemsPerBox !== null ? `${unit} (${itemsPerBox} per box)` : unit
    });
  }

  for (const [key, val] of Object.entries(attributes)) {
    if (key === 'unit' || key === 'quantity' || key === 'itemsPerBox') continue;
    if (val === undefined || val === null || val === '') continue;
    entries.push({
      key,
      label: labels[key] || key,
      value: typeof val === 'boolean' ? (val ? 'Yes' : 'No') : String(val)
    });
  }
  return entries;
}

/**
 * Ensures rendered listings belong strictly to the inspected storefront's product/variant domain
 * and groups sibling variants of the same store-specific merchant product cleanly.
 */
export function groupStoreSpecificProductListings(
  storeListings: PublicStoreListing[],
  targetListing: PublicStoreListing
): PublicStoreListing[] {
  if (!targetListing.store_specific_product_id) {
    return [];
  }
  return storeListings.filter(
    (item) =>
      item.store_specific_product_id !== null &&
      item.store_specific_product_id === targetListing.store_specific_product_id
  );
}

async function fetchPublicJson<T>(params: {
  url: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  networkErrorMessage: string;
}): Promise<CatalogueApiResult<T>> {
  const fetchImpl = params.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
  if (!fetchImpl) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: 'Network client is unavailable.',
      code: 'FETCH_UNAVAILABLE'
    };
  }

  try {
    const res = await fetchImpl(params.url, {
      method: 'GET',
      signal: params.signal,
      headers: {
        'ngrok-skip-browser-warning': 'true'
      }
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        data: null,
        error: typeof data?.error === 'string' ? data.error : `Request failed (${res.status}).`,
        code: typeof data?.code === 'string' ? data.code : 'REQUEST_FAILED'
      };
    }
    return {
      ok: true,
      status: res.status,
      data,
      error: null,
      code: null
    };
  } catch (err) {
    if ((err as { name?: string })?.name === 'AbortError') {
      return {
        ok: false,
        status: 0,
        data: null,
        error: 'Request cancelled.',
        code: 'ABORTED'
      };
    }
    return {
      ok: false,
      status: 0,
      data: null,
      error: params.networkErrorMessage,
      code: 'NETWORK_ERROR'
    };
  }
}

export async function fetchPublicEligibleStores(params: {
  apiUrl?: string;
  category?: string;
  productId?: string;
  q?: string;
  lat?: number | null;
  lng?: number | null;
  radiusKm?: number | null;
  limit?: number;
  offset?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<
  CatalogueApiResult<{
    success: true;
    totalCount: number;
    limit: number;
    offset: number;
    discovery?: PublicStoreDiscoveryMetadata;
    stores: PublicStoreSummary[];
  }>
> {
  const baseUrl = resolveBuyerApiUrl(params.apiUrl);
  const qs = new URLSearchParams();
  if (params.category && params.category !== 'ALL') qs.set('category', params.category);
  if (params.productId && params.productId.trim()) qs.set('productId', params.productId.trim());
  if (params.q && params.q.trim()) qs.set('q', params.q.trim());
  if (isValidCoordinatePair(params.lat, params.lng)) {
    qs.set('lat', String(params.lat));
    qs.set('lng', String(params.lng));
    // Strictly permit only 2 km (default) or 5 km (expanded); reject/clamp any invalid value safely.
    const effectiveRadius = params.radiusKm === 5 ? 5 : 2;
    qs.set('radiusKm', String(effectiveRadius));
  }
  if (typeof params.limit === 'number') qs.set('limit', String(params.limit));
  if (typeof params.offset === 'number') qs.set('offset', String(params.offset));
  const query = qs.toString() ? `?${qs.toString()}` : '';

  return fetchPublicJson({
    url: `${baseUrl}/api/v1/catalogue/stores${query}`,
    fetchImpl: params.fetchImpl,
    signal: params.signal,
    networkErrorMessage: 'Unable to load StreetVerse grocery stores right now. Please retry.'
  });
}

export async function fetchPublicGlobalProducts(params: {
  apiUrl?: string;
  q?: string;
  category?: string;
  limit?: number;
  offset?: number;
  fetchImpl?: typeof fetch;
}): Promise<
  CatalogueApiResult<{
    success: true;
    totalCount?: number;
    limit?: number;
    offset?: number;
    products: PublicGlobalProduct[];
  }>
> {
  const baseUrl = resolveBuyerApiUrl(params.apiUrl);
  const qs = new URLSearchParams();
  if (params.q && params.q.trim()) qs.set('q', params.q.trim());
  if (params.category && params.category !== 'ALL') qs.set('category', params.category);
  if (typeof params.limit === 'number') qs.set('limit', String(params.limit));
  if (typeof params.offset === 'number') qs.set('offset', String(params.offset));
  const query = qs.toString() ? `?${qs.toString()}` : '';

  return fetchPublicJson({
    url: `${baseUrl}/api/v1/catalogue/products${query}`,
    fetchImpl: params.fetchImpl,
    networkErrorMessage: 'Unable to reach the StreetVerse global grocery catalogue.'
  });
}

export async function fetchPublicGlobalProductDetail(params: {
  apiUrl?: string;
  productId: string;
  fetchImpl?: typeof fetch;
}): Promise<CatalogueApiResult<{ success: true; product: PublicGlobalProduct }>> {
  const baseUrl = resolveBuyerApiUrl(params.apiUrl);
  return fetchPublicJson({
    url: `${baseUrl}/api/v1/catalogue/products/${encodeURIComponent(params.productId)}`,
    fetchImpl: params.fetchImpl,
    networkErrorMessage: 'Unable to load product specifications right now.'
  });
}

export async function fetchPublicStoreListings(params: {
  apiUrl?: string;
  storeId: string;
  category?: string;
  q?: string;
  limit?: number;
  offset?: number;
  fetchImpl?: typeof fetch;
}): Promise<
  CatalogueApiResult<{
    success: true;
    store?: PublicStoreHeader | null;
    totalCount?: number;
    limit?: number;
    offset?: number;
    listings: PublicStoreListing[];
  }>
> {
  const baseUrl = resolveBuyerApiUrl(params.apiUrl);
  const qs = new URLSearchParams();
  if (params.category && params.category !== 'ALL') qs.set('category', params.category);
  if (params.q && params.q.trim()) qs.set('q', params.q.trim());
  if (typeof params.limit === 'number') qs.set('limit', String(params.limit));
  if (typeof params.offset === 'number') qs.set('offset', String(params.offset));
  const query = qs.toString() ? `?${qs.toString()}` : '';

  return fetchPublicJson({
    url: `${baseUrl}/api/v1/catalogue/stores/${encodeURIComponent(params.storeId)}/listings${query}`,
    fetchImpl: params.fetchImpl,
    networkErrorMessage: 'Unable to load storefront listings right now. Please retry.'
  });
}

/**
 * Compares prices across eligible stores STRICTLY for the exact same global
 * `catalogueProductId` and corresponding `catalogueVariantId` (never comparing
 * store-specific merchant products or implying delivery eligibility).
 */
export async function fetchCrossStoreGlobalPriceComparison(params: {
  apiUrl?: string;
  catalogueProductId: string;
  catalogueVariantId: string | null;
  lat?: number | null;
  lng?: number | null;
  fetchImpl?: typeof fetch;
}): Promise<CatalogueApiResult<{ offers: CrossStorePriceOffer[] }>> {
  if (!params.catalogueProductId) {
    return {
      ok: true,
      status: 200,
      data: { offers: [] },
      error: null,
      code: null
    };
  }

  const storesRes = await fetchPublicEligibleStores({
    apiUrl: params.apiUrl,
    productId: params.catalogueProductId,
    lat: params.lat,
    lng: params.lng,
    limit: 24,
    offset: 0,
    fetchImpl: params.fetchImpl
  });

  if (!storesRes.ok || !storesRes.data) {
    return {
      ok: false,
      status: storesRes.status,
      data: null,
      error: storesRes.error || 'Unable to compare prices across stores.',
      code: storesRes.code
    };
  }

  const targetVariant = params.catalogueVariantId ?? null;
  const stores = storesRes.data.stores || [];
  if (stores.length === 0) {
    return { ok: true, status: 200, data: { offers: [] }, error: null, code: null };
  }

  const perStoreResults = await Promise.all(
    stores.map(async (store) => {
      const listingsRes = await fetchPublicStoreListings({
        apiUrl: params.apiUrl,
        storeId: store.id,
        limit: 100,
        offset: 0,
        fetchImpl: params.fetchImpl
      });
      if (!listingsRes.ok || !listingsRes.data) {
        return [] as CrossStorePriceOffer[];
      }
      const matched = (listingsRes.data.listings || []).filter(
        (item) =>
          item.catalogue_product_id === params.catalogueProductId &&
          (item.catalogue_variant_id ?? null) === targetVariant
      );
      return matched.map((item) => {
        const availabilityMeta = resolveBuyerAvailabilityMeta({
          availabilityStatus: item.availability_status,
          isAvailable: item.is_available
        });
        const normalizedStatus: BuyerAvailabilityStatus =
          availabilityMeta.code === 'AVAILABLE' ||
          availabilityMeta.code === 'OUT_OF_STOCK' ||
          availabilityMeta.code === 'LISTING_UNAVAILABLE'
            ? availabilityMeta.code
            : 'NOT_TRACKED';
        return {
          storeId: store.id,
          storeName: store.business_name,
          storeAddress: store.address,
          storePincode: store.pincode,
          listingId: item.id,
          title: item.title,
          price: item.price,
          isAvailable: item.is_available,
          availabilityStatus: normalizedStatus,
          catalogueProductId: params.catalogueProductId,
          catalogueVariantId: item.catalogue_variant_id ?? null,
          variantName: item.variant_name ?? null,
          distanceMeters: typeof store.distance_meters === 'number' ? store.distance_meters : null,
          deliveryEligibilityVerified: false as const
        };
      });
    })
  );

  const offers = perStoreResults
    .flat()
    .sort((a, b) => a.price - b.price || a.storeName.localeCompare(b.storeName));

  return {
    ok: true,
    status: 200,
    data: { offers },
    error: null,
    code: null
  };
}
