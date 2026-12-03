import {
  AdminAccountPublic,
  AdminApiResult,
  AdminPermission,
  hasAdminPermission,
  requestAdminJson
} from './adminSession';

/**
 * Admin Global Catalogue API Client (`apps/seller-web`).
 *
 * Strictly reuses `requestAdminJson` from `adminSession.ts` (`streetverse_admin_token`),
 * preserving complete session isolation and backend authorization authority.
 */

export type GlobalCatalogueProductStatus = 'ACTIVE' | 'ARCHIVED' | 'MERGED';
export type GlobalCatalogueVariantStatus = 'ACTIVE' | 'ARCHIVED';

export interface AdminCatalogueVariant {
  id: string;
  product_id?: string;
  name: string;
  normalized_name?: string;
  barcode: string | null;
  attributes: Record<string, unknown>;
  status: GlobalCatalogueVariantStatus;
  created_at: string;
}

export interface AdminCatalogueProduct {
  id: string;
  name: string;
  normalized_name: string;
  brand: string | null;
  category: string;
  description: string | null;
  barcode: string | null;
  image_url?: string | null;
  attributes: Record<string, unknown>;
  status: GlobalCatalogueProductStatus;
  created_by_type: 'ADMIN' | 'SELLER' | string;
  created_at: string;
  updated_at: string;
  variant_count: number;
  active_variant_count: number;
  variants: AdminCatalogueVariant[];
}

export interface AdminCatalogueListResponse {
  success: true;
  totalCount: number;
  limit: number;
  offset: number;
  products: AdminCatalogueProduct[];
}

export interface AdminCatalogueOverviewCounts {
  total: number;
  active: number;
  archived: number;
  merged: number;
}

function checkPermission<T>(
  admin: AdminAccountPublic | null | undefined,
  permission: AdminPermission
): AdminApiResult<T> | null {
  if (admin === undefined) return null;
  if (!hasAdminPermission(admin, permission)) {
    return {
      ok: false,
      status: 403,
      data: null,
      error: `Administrative permission ${permission} is required.`,
      code: 'ADMIN_PERMISSION_REQUIRED',
      authExpired: false,
      forbidden: true
    };
  }
  return null;
}

export async function fetchAdminCatalogueProducts(params: {
  apiUrl?: string;
  token: string;
  admin?: AdminAccountPublic | null;
  status?: GlobalCatalogueProductStatus | '';
  category?: string;
  q?: string;
  limit?: number;
  offset?: number;
  fetchImpl?: typeof fetch;
}): Promise<AdminApiResult<AdminCatalogueListResponse>> {
  const blocked = checkPermission<AdminCatalogueListResponse>(params.admin, 'KYC_QUEUE_READ');
  if (blocked) return blocked;

  const qs = new URLSearchParams();
  if (params.status) qs.set('status', params.status);
  if (params.category) qs.set('category', params.category);
  if (params.q && params.q.trim()) qs.set('q', params.q.trim());
  if (params.limit !== undefined) qs.set('limit', String(params.limit));
  if (params.offset !== undefined) qs.set('offset', String(params.offset));
  const query = qs.toString() ? `?${qs.toString()}` : '';

  return requestAdminJson<AdminCatalogueListResponse>({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/admin/catalogue/products${query}`,
    fetchImpl: params.fetchImpl
  });
}

export async function fetchAdminCatalogueOverviewCounts(params: {
  apiUrl?: string;
  token: string;
  admin?: AdminAccountPublic | null;
  fetchImpl?: typeof fetch;
}): Promise<AdminApiResult<AdminCatalogueOverviewCounts>> {
  const blocked = checkPermission<AdminCatalogueOverviewCounts>(params.admin, 'KYC_QUEUE_READ');
  if (blocked) return blocked;

  const [allRes, activeRes, archivedRes, mergedRes] = await Promise.all([
    fetchAdminCatalogueProducts({ ...params, status: '', limit: 1, offset: 0 }),
    fetchAdminCatalogueProducts({ ...params, status: 'ACTIVE', limit: 1, offset: 0 }),
    fetchAdminCatalogueProducts({ ...params, status: 'ARCHIVED', limit: 1, offset: 0 }),
    fetchAdminCatalogueProducts({ ...params, status: 'MERGED', limit: 1, offset: 0 })
  ]);

  const authFailure = [allRes, activeRes, archivedRes, mergedRes].find((r) => r.authExpired || r.forbidden);
  if (authFailure) {
    return {
      ok: false,
      status: authFailure.status,
      data: null,
      error: authFailure.error,
      code: authFailure.code,
      authExpired: authFailure.authExpired,
      forbidden: authFailure.forbidden
    };
  }

  const anyErr = [allRes, activeRes, archivedRes, mergedRes].find((r) => !r.ok || !r.data);
  if (anyErr) {
    return {
      ok: false,
      status: anyErr.status,
      data: null,
      error: anyErr.error || 'Failed to load catalogue summary counts.',
      code: anyErr.code,
      authExpired: false,
      forbidden: false
    };
  }

  return {
    ok: true,
    status: 200,
    data: {
      total: allRes.data!.totalCount,
      active: activeRes.data!.totalCount,
      archived: archivedRes.data!.totalCount,
      merged: mergedRes.data!.totalCount
    },
    error: null,
    code: null,
    authExpired: false,
    forbidden: false
  };
}

export async function createAdminCatalogueProduct(params: {
  apiUrl?: string;
  token: string;
  admin?: AdminAccountPublic | null;
  name: string;
  brand?: string | null;
  description?: string | null;
  category: string;
  barcode?: string | null;
  imageUrl?: string | null;
  attributes: Record<string, unknown>;
  fetchImpl?: typeof fetch;
}): Promise<AdminApiResult<{ success: true; product: AdminCatalogueProduct }>> {
  const blocked = checkPermission<{ success: true; product: AdminCatalogueProduct }>(
    params.admin,
    'KYC_REVIEW_DECIDE'
  );
  if (blocked) return blocked;

  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: '/api/v1/admin/catalogue/products',
    method: 'POST',
    body: {
      name: params.name,
      ...(params.brand?.trim() ? { brand: params.brand.trim() } : {}),
      ...(params.description?.trim() ? { description: params.description.trim() } : {}),
      category: params.category,
      ...(params.barcode?.trim() ? { barcode: params.barcode.trim() } : {}),
      ...(params.imageUrl !== undefined ? { imageUrl: params.imageUrl?.trim() || null } : {}),
      attributes: params.attributes
    },
    fetchImpl: params.fetchImpl
  });
}

export async function updateAdminCatalogueProduct(params: {
  apiUrl?: string;
  token: string;
  admin?: AdminAccountPublic | null;
  productId: string;
  name?: string;
  brand?: string | null;
  description?: string | null;
  category?: string;
  barcode?: string | null;
  imageUrl?: string | null;
  attributes?: Record<string, unknown>;
  archive?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<AdminApiResult<{ success: true; product: AdminCatalogueProduct }>> {
  const blocked = checkPermission<{ success: true; product: AdminCatalogueProduct }>(
    params.admin,
    'KYC_REVIEW_DECIDE'
  );
  if (blocked) return blocked;

  const body: Record<string, unknown> = {};
  if (params.name !== undefined) body.name = params.name;
  if (params.brand !== undefined && params.brand !== null && params.brand.trim()) body.brand = params.brand.trim();
  if (params.description !== undefined && params.description !== null && params.description.trim()) {
    body.description = params.description.trim();
  }
  if (params.category !== undefined) body.category = params.category;
  if (params.barcode !== undefined && params.barcode !== null && params.barcode.trim()) {
    body.barcode = params.barcode.trim();
  }
  if (params.imageUrl !== undefined) {
    body.imageUrl = params.imageUrl?.trim() || null;
  }
  if (params.attributes !== undefined) body.attributes = params.attributes;
  if (params.archive === true) body.archive = true;

  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/admin/catalogue/products/${encodeURIComponent(params.productId)}`,
    method: 'PATCH',
    body,
    fetchImpl: params.fetchImpl
  });
}

export async function createAdminCatalogueVariant(params: {
  apiUrl?: string;
  token: string;
  admin?: AdminAccountPublic | null;
  productId: string;
  name: string;
  barcode?: string | null;
  attributes: Record<string, unknown>;
  fetchImpl?: typeof fetch;
}): Promise<AdminApiResult<{ success: true; variant: AdminCatalogueVariant }>> {
  const blocked = checkPermission<{ success: true; variant: AdminCatalogueVariant }>(
    params.admin,
    'KYC_REVIEW_DECIDE'
  );
  if (blocked) return blocked;

  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/admin/catalogue/products/${encodeURIComponent(params.productId)}/variants`,
    method: 'POST',
    body: {
      name: params.name,
      ...(params.barcode?.trim() ? { barcode: params.barcode.trim() } : {}),
      attributes: params.attributes
    },
    fetchImpl: params.fetchImpl
  });
}

export async function updateAdminCatalogueVariant(params: {
  apiUrl?: string;
  token: string;
  admin?: AdminAccountPublic | null;
  productId: string;
  variantId: string;
  name?: string;
  barcode?: string | null;
  attributes?: Record<string, unknown>;
  archive?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<AdminApiResult<{ success: true; variant: AdminCatalogueVariant }>> {
  const blocked = checkPermission<{ success: true; variant: AdminCatalogueVariant }>(
    params.admin,
    'KYC_REVIEW_DECIDE'
  );
  if (blocked) return blocked;

  const body: Record<string, unknown> = {};
  if (params.name !== undefined) body.name = params.name;
  if (params.barcode !== undefined && params.barcode !== null && params.barcode.trim()) {
    body.barcode = params.barcode.trim();
  }
  if (params.attributes !== undefined) body.attributes = params.attributes;
  if (params.archive === true) body.archive = true;

  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/admin/catalogue/products/${encodeURIComponent(params.productId)}/variants/${encodeURIComponent(
      params.variantId
    )}`,
    method: 'PATCH',
    body,
    fetchImpl: params.fetchImpl
  });
}

export async function mergeAdminCatalogueProducts(params: {
  apiUrl?: string;
  token: string;
  admin?: AdminAccountPublic | null;
  sourceId: string;
  targetId: string;
  fetchImpl?: typeof fetch;
}): Promise<AdminApiResult<{ success: true }>> {
  const blocked = checkPermission<{ success: true }>(params.admin, 'KYC_REVIEW_DECIDE');
  if (blocked) return blocked;

  return requestAdminJson({
    apiUrl: params.apiUrl,
    token: params.token,
    path: `/api/v1/admin/catalogue/products/${encodeURIComponent(params.sourceId)}/merge/${encodeURIComponent(
      params.targetId
    )}`,
    method: 'POST',
    body: {},
    fetchImpl: params.fetchImpl
  });
}
