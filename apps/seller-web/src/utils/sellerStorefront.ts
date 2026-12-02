import {
  AuthorizedSellerStore,
  hasSellerPermission,
  isPlausibleJwtFormat
} from './sellerSession';
import { requestSellerJson, SellerApiCallResult } from './sellerOnboarding';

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

export const NO_ELIGIBLE_LISTINGS_WARNING =
  'Your storefront is open, but customers may not find it until you add eligible products and inventory.';

function guardStorefrontAccess<T>(
  token: string | null | undefined,
  activeStore: AuthorizedSellerStore | null | undefined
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
  if (!hasSellerPermission(activeStore, 'STORE_SETTINGS_WRITE')) {
    return {
      ok: false,
      status: 403,
      data: null,
      error: `Only Store Owners can change storefront availability for ${activeStore.businessName} (current role: ${activeStore.role}).`,
      code: 'INSUFFICIENT_STORE_PERMISSIONS',
      authExpired: false,
      forbidden: true
    };
  }
  return null;
}

export async function fetchSellerStorefrontStatus(params: {
  apiUrl?: string;
  token: string;
  activeStore: AuthorizedSellerStore | null | undefined;
  signal?: AbortSignal;
}): Promise<SellerApiCallResult<{ success: true; storefront: StorefrontAvailabilityView }>> {
  const blocked = guardStorefrontAccess<{ success: true; storefront: StorefrontAvailabilityView }>(
    params.token,
    params.activeStore
  );
  if (blocked) return blocked;

  return requestSellerJson<{ success: true; storefront: StorefrontAvailabilityView }>({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/storefront`,
    method: 'GET',
    signal: params.signal
  });
}

export async function updateSellerStorefrontStatus(params: {
  apiUrl?: string;
  token: string;
  activeStore: AuthorizedSellerStore | null | undefined;
  action: 'OPEN' | 'PAUSE';
  reason?: string;
}): Promise<
  SellerApiCallResult<{
    success: true;
    changed: boolean;
    message?: string;
    storefront: StorefrontAvailabilityView;
  }>
> {
  const blocked = guardStorefrontAccess<{
    success: true;
    changed: boolean;
    message?: string;
    storefront: StorefrontAvailabilityView;
  }>(params.token, params.activeStore);
  if (blocked) return blocked;

  return requestSellerJson<{
    success: true;
    changed: boolean;
    message?: string;
    storefront: StorefrontAvailabilityView;
  }>({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/seller/stores/${encodeURIComponent(params.activeStore!.id)}/storefront`,
    method: 'PUT',
    body: {
      action: params.action,
      ...(params.reason ? { reason: params.reason } : {})
    }
  });
}
