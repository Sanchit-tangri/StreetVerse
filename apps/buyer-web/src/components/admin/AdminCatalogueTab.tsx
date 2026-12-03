import React, { useCallback, useEffect, useState } from 'react';
import { AdminAccountPublic, hasAdminPermission } from '../../utils/adminSession';
import {
  AdminCatalogueOverviewCounts,
  AdminCatalogueProduct,
  createAdminCatalogueProduct,
  fetchAdminCatalogueOverviewCounts,
  fetchAdminCatalogueProducts,
  GlobalCatalogueProductStatus
} from '../../utils/adminCatalogue';
import {
  AttributeDraftState,
  buildAttributesPayloadFromDraft,
  createAttributeDraft,
  formatAttributesSummary,
  getCatalogueStatusMeta,
  getGroceryCategoryLabel,
  GROCERY_CATEGORY_OPTIONS,
  validateCatalogueImageUrlClient
} from '../../utils/catalogueConstants';
import { AdminCatalogueAttributesFields } from './AdminCatalogueAttributesFields';
import { AdminCatalogueProductDetailDrawer } from './AdminCatalogueProductDetailDrawer';
import { AdminCatalogueMergeModal } from './AdminCatalogueMergeModal';
import { ProductImageWithFallback } from '../grocery/ProductImageWithFallback';

export interface AdminCatalogueTabProps {
  apiUrl: string;
  token: string;
  admin: AdminAccountPublic;
  onAuthExpired: (message?: string) => void;
}

const STATUS_FILTERS: ReadonlyArray<{ value: GlobalCatalogueProductStatus | ''; label: string }> = [
  { value: '', label: 'All Statuses' },
  { value: 'ACTIVE', label: 'Active' },
  { value: 'ARCHIVED', label: 'Archived' },
  { value: 'MERGED', label: 'Merged' }
];

export const AdminCatalogueTab: React.FC<AdminCatalogueTabProps> = ({
  apiUrl,
  token,
  admin,
  onAuthExpired
}) => {
  const canRead = hasAdminPermission(admin, 'KYC_QUEUE_READ');
  const canCurate = hasAdminPermission(admin, 'KYC_REVIEW_DECIDE');

  const [counts, setCounts] = useState<AdminCatalogueOverviewCounts | null>(null);
  const [products, setProducts] = useState<AdminCatalogueProduct[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [statusFilter, setStatusFilter] = useState<GlobalCatalogueProductStatus | ''>('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [offset, setOffset] = useState(0);
  const limit = 20;

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [bannerSuccess, setBannerSuccess] = useState<string | null>(null);

  // Modals / Drawers
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [selectedProductId, setSelectedProductId] = useState<string | null>(null);
  const [mergeModalState, setMergeModalState] = useState<{ open: boolean; sourceId?: string }>({
    open: false
  });

  // Create Product Form State
  const [createName, setCreateName] = useState('');
  const [createBrand, setCreateBrand] = useState('');
  const [createDescription, setCreateDescription] = useState('');
  const [createCategory, setCreateCategory] = useState('GROCERY');
  const [createBarcode, setCreateBarcode] = useState('');
  const [createImageUrl, setCreateImageUrl] = useState('');
  const [createAttrDraft, setCreateAttrDraft] = useState<AttributeDraftState>(() =>
    createAttributeDraft('GROCERY')
  );
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const loadCatalogue = useCallback(async () => {
    if (!canRead) return;
    setLoading(true);
    setError(null);

    const [listRes, countsRes] = await Promise.all([
      fetchAdminCatalogueProducts({
        apiUrl,
        token,
        admin,
        status: statusFilter,
        category: categoryFilter || undefined,
        q: appliedSearch || undefined,
        limit,
        offset
      }),
      fetchAdminCatalogueOverviewCounts({ apiUrl, token, admin })
    ]);

    setLoading(false);

    if (listRes.authExpired || countsRes.authExpired) {
      onAuthExpired(listRes.error || countsRes.error || undefined);
      return;
    }

    if (countsRes.ok && countsRes.data) {
      setCounts(countsRes.data);
    }

    if (!listRes.ok || !listRes.data) {
      setError(listRes.error || 'Failed to load global catalogue products.');
      return;
    }

    setProducts(listRes.data.products);
    setTotalCount(listRes.data.totalCount);
  }, [canRead, apiUrl, token, admin, statusFilter, categoryFilter, appliedSearch, offset, onAuthExpired]);

  useEffect(() => {
    void loadCatalogue();
  }, [loadCatalogue]);

  const selectedProduct = products.find((p) => p.id === selectedProductId) || null;

  const handleOpenCreate = () => {
    setCreateName('');
    setCreateBrand('');
    setCreateDescription('');
    setCreateCategory('GROCERY');
    setCreateBarcode('');
    setCreateImageUrl('');
    setCreateAttrDraft(createAttributeDraft('GROCERY'));
    setCreateError(null);
    setShowCreateModal(true);
  };

  const handleCreateProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canCurate || creating) return;
    setCreateError(null);

    if (!createName.trim()) {
      setCreateError('Product name is required.');
      return;
    }

    const imgCheck = validateCatalogueImageUrlClient(createImageUrl);
    if (!imgCheck.ok) {
      setCreateError(imgCheck.error);
      return;
    }

    const built = buildAttributesPayloadFromDraft(createCategory, createAttrDraft);
    if (!built.ok) {
      setCreateError(built.error);
      return;
    }

    setCreating(true);
    const res = await createAdminCatalogueProduct({
      apiUrl,
      token,
      admin,
      name: createName.trim(),
      brand: createBrand,
      description: createDescription,
      category: createCategory,
      barcode: createBarcode,
      imageUrl: imgCheck.value,
      attributes: built.attributes
    });
    setCreating(false);

    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok) {
      setCreateError(`${res.error || 'Failed to create global product.'}${res.code ? ` (${res.code})` : ''}`);
      return;
    }

    setShowCreateModal(false);
    setBannerSuccess(`Created global product "${res.data?.product.name || createName.trim()}".`);
    await loadCatalogue();
  };

  if (!canRead) {
    return (
      <div role="alert" className="p-6 rounded-2xl bg-error/10 border border-error/30 text-error text-xs font-semibold">
        Your administrative account lacks KYC_QUEUE_READ permission required to view the global catalogue.
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-space-md">
      {/* KPI Overview Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {[
          { label: 'Total Products', value: counts?.total ?? '—', targetStatus: '' as const, tone: 'text-on-surface' },
          { label: 'Active Products', value: counts?.active ?? '—', targetStatus: 'ACTIVE' as const, tone: 'text-secondary' },
          { label: 'Archived Products', value: counts?.archived ?? '—', targetStatus: 'ARCHIVED' as const, tone: 'text-on-surface-variant' },
          { label: 'Merged Products', value: counts?.merged ?? '—', targetStatus: 'MERGED' as const, tone: 'text-amber-700 dark:text-amber-300' }
        ].map((card) => (
          <button
            key={card.label}
            type="button"
            onClick={() => {
              setStatusFilter(card.targetStatus);
              setOffset(0);
            }}
            className={`text-left p-4 rounded-2xl bg-surface-container-lowest border transition-colors ${
              statusFilter === card.targetStatus
                ? 'border-primary shadow-xs'
                : 'border-surface-container hover:border-primary/40'
            }`}
          >
            <div className="text-[11px] font-bold uppercase tracking-wider text-outline">{card.label}</div>
            <div className={`text-2xl font-extrabold mt-1 ${card.tone}`}>{card.value}</div>
          </button>
        ))}
      </div>

      {/* Main Catalogue Card */}
      <div className="bg-surface-container-lowest p-space-lg rounded-2xl border border-surface-container shadow-xs flex flex-col gap-space-md">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div>
            <h2 className="font-headline-sm text-lg font-bold text-on-surface">
              Global Grocery Catalogue Management
            </h2>
            <p className="text-xs text-on-surface-variant">
              Curate shared global products, manage variants, inspect archived or merged identities, and reconcile duplicates.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void loadCatalogue()}
              className="px-3 py-2 rounded-xl bg-surface-container hover:bg-surface-container-high text-xs font-bold flex items-center gap-1"
            >
              <span className="material-symbols-outlined text-sm">refresh</span>
              <span>Refresh</span>
            </button>
            {canCurate && (
              <>
                <button
                  type="button"
                  onClick={() => setMergeModalState({ open: true })}
                  className="px-3.5 py-2 rounded-xl bg-surface-container-low border border-surface-container hover:border-primary text-xs font-bold flex items-center gap-1"
                >
                  <span className="material-symbols-outlined text-sm">merge</span>
                  <span>Merge Products</span>
                </button>
                <button
                  type="button"
                  onClick={handleOpenCreate}
                  className="px-4 py-2 rounded-xl bg-primary text-on-primary text-xs font-bold flex items-center gap-1"
                >
                  <span className="material-symbols-outlined text-sm">add</span>
                  <span>New Global Product</span>
                </button>
              </>
            )}
          </div>
        </div>

        {/* Status Filter Pills */}
        <div className="flex flex-wrap gap-1.5">
          {STATUS_FILTERS.map((s) => (
            <button
              key={s.value || 'ALL'}
              type="button"
              onClick={() => {
                setStatusFilter(s.value);
                setOffset(0);
              }}
              className={`px-3 py-1.5 rounded-xl text-xs font-bold ${
                statusFilter === s.value
                  ? 'bg-primary text-on-primary'
                  : 'bg-surface-container text-on-surface-variant hover:text-on-surface'
              }`}
            >
              {s.label}
            </button>
          ))}
        </div>

        {/* Search & Category Filters */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setAppliedSearch(searchInput.trim());
            setOffset(0);
          }}
          className="grid grid-cols-1 md:grid-cols-4 gap-2"
        >
          <input
            type="text"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search by product name, brand, or barcode..."
            className="md:col-span-2 bg-surface-container-low border border-surface-container rounded-xl px-3 py-2 text-xs"
          />
          <select
            value={categoryFilter}
            onChange={(e) => {
              setCategoryFilter(e.target.value);
              setOffset(0);
            }}
            className="bg-surface-container-low border border-surface-container rounded-xl px-3 py-2 text-xs"
          >
            <option value="">All Grocery Categories</option>
            {GROCERY_CATEGORY_OPTIONS.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
          <div className="flex gap-2">
            <button
              type="submit"
              className="flex-1 px-3 py-2 rounded-xl bg-primary text-on-primary text-xs font-bold"
            >
              Search
            </button>
            {(appliedSearch || categoryFilter || statusFilter) && (
              <button
                type="button"
                onClick={() => {
                  setSearchInput('');
                  setAppliedSearch('');
                  setCategoryFilter('');
                  setStatusFilter('');
                  setOffset(0);
                }}
                className="px-3 py-2 rounded-xl bg-surface-container text-xs font-semibold"
              >
                Reset
              </button>
            )}
          </div>
        </form>

        {bannerSuccess && (
          <div className="p-3 rounded-xl bg-secondary-container text-on-secondary-container text-xs font-semibold flex items-center justify-between gap-2">
            <span>{bannerSuccess}</span>
            <button
              type="button"
              onClick={() => setBannerSuccess(null)}
              className="text-[11px] font-bold underline"
            >
              Dismiss
            </button>
          </div>
        )}

        {error && (
          <div role="alert" className="p-3 rounded-xl bg-error/10 border border-error/30 text-error text-xs font-semibold">
            {error}
          </div>
        )}

        {loading ? (
          <div className="p-8 text-center text-xs text-on-surface-variant">
            Loading global catalogue products...
          </div>
        ) : products.length === 0 ? (
          <div className="p-8 rounded-xl bg-surface-container-low border border-dashed border-surface-container text-center text-xs text-on-surface-variant">
            No global catalogue products match the selected filters.
          </div>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-surface-container">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-surface-container-low border-b border-surface-container text-[11px] uppercase tracking-wider text-outline">
                  <th className="py-2.5 px-3 font-bold">Product</th>
                  <th className="py-2.5 px-3 font-bold">Category</th>
                  <th className="py-2.5 px-3 font-bold">Attributes</th>
                  <th className="py-2.5 px-3 font-bold">Status</th>
                  <th className="py-2.5 px-3 font-bold">Variants</th>
                  <th className="py-2.5 px-3 font-bold text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-surface-container">
                {products.map((p) => {
                  const sMeta = getCatalogueStatusMeta(p.status);
                  return (
                    <tr key={p.id} className="hover:bg-surface-container-low/60">
                      <td className="py-3 px-3">
                        <div className="flex items-center gap-2.5">
                          <div className="w-10 h-10 rounded-lg bg-surface-container-low border border-surface-container flex items-center justify-center overflow-hidden shrink-0">
                            <ProductImageWithFallback
                              src={p.image_url}
                              alt={p.name}
                              fallbackIcon="shopping_basket"
                              iconClassName="text-base"
                            />
                          </div>
                          <div className="min-w-0">
                            <div className="font-bold text-on-surface">{p.name}</div>
                            <div className="text-[11px] text-on-surface-variant">
                              {p.brand ? `Brand: ${p.brand}` : 'No brand'}
                              {p.barcode ? ` • Barcode: ${p.barcode}` : ''}
                            </div>
                            <div className="text-[10px] font-mono text-outline">{p.id}</div>
                          </div>
                        </div>
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap">
                        <span className="px-2 py-0.5 rounded-full bg-surface-container text-[11px] font-semibold">
                          {getGroceryCategoryLabel(p.category)}
                        </span>
                      </td>
                      <td className="py-3 px-3 text-[11px] text-on-surface-variant">
                        {formatAttributesSummary(p.attributes)}
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap">
                        <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${sMeta.toneClass}`}>
                          {sMeta.label}
                        </span>
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap text-[11px]">
                        <span className="font-bold text-on-surface">{p.active_variant_count}</span> active /{' '}
                        <span className="text-outline">{p.variant_count} total</span>
                      </td>
                      <td className="py-3 px-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          {p.status === 'ACTIVE' && canCurate && (
                            <button
                              type="button"
                              onClick={() => setMergeModalState({ open: true, sourceId: p.id })}
                              className="px-2.5 py-1 rounded-lg bg-surface-container hover:bg-surface-container-high text-[11px] font-semibold"
                            >
                              Merge
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setSelectedProductId(p.id)}
                            className="px-3 py-1 rounded-lg bg-primary text-on-primary text-[11px] font-bold"
                          >
                            Inspect
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {totalCount > limit && (
          <div className="flex items-center justify-between pt-2 border-t border-surface-container text-xs">
            <span>
              Showing {offset + 1}–{Math.min(offset + products.length, totalCount)} of {totalCount}
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={offset === 0}
                onClick={() => setOffset(Math.max(0, offset - limit))}
                className="px-3 py-1 rounded-lg bg-surface-container disabled:opacity-40 font-semibold"
              >
                Previous
              </button>
              <button
                type="button"
                disabled={offset + limit >= totalCount}
                onClick={() => setOffset(offset + limit)}
                className="px-3 py-1 rounded-lg bg-surface-container disabled:opacity-40 font-semibold"
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Create Global Product Modal */}
      {showCreateModal && canCurate && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Create Global Catalogue Product"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 backdrop-blur-xs"
        >
          <div className="w-full max-w-xl bg-surface-container-lowest rounded-2xl border border-surface-container shadow-2xl p-6 flex flex-col gap-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-surface-container pb-3">
              <div>
                <h3 className="font-headline-sm text-lg font-bold text-on-surface">
                  Create Global Catalogue Product
                </h3>
                <p className="text-xs text-on-surface-variant">
                  Define a shared grocery product identity and category-validated attributes.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowCreateModal(false)}
                aria-label="Close create product dialog"
                className="p-1.5 rounded-lg bg-surface-container hover:bg-surface-container-high"
              >
                <span className="material-symbols-outlined text-lg">close</span>
              </button>
            </div>

            {createError && (
              <div role="alert" className="p-3 rounded-xl bg-error/10 border border-error/30 text-error text-xs font-semibold">
                {createError}
              </div>
            )}

            <form onSubmit={handleCreateProduct} className="flex flex-col gap-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="flex flex-col gap-1">
                  <label htmlFor="create-prod-name" className="text-[11px] font-bold">
                    Product Name <span className="text-error">*</span>
                  </label>
                  <input
                    id="create-prod-name"
                    type="text"
                    required
                    maxLength={200}
                    value={createName}
                    onChange={(e) => setCreateName(e.target.value)}
                    placeholder="e.g. Organic Toor Dal"
                    className="bg-surface-container-low border border-surface-container rounded-lg px-2.5 py-2 text-xs"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor="create-prod-brand" className="text-[11px] font-bold">
                    Brand
                  </label>
                  <input
                    id="create-prod-brand"
                    type="text"
                    maxLength={120}
                    value={createBrand}
                    onChange={(e) => setCreateBrand(e.target.value)}
                    placeholder="Optional brand name"
                    className="bg-surface-container-low border border-surface-container rounded-lg px-2.5 py-2 text-xs"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor="create-prod-category" className="text-[11px] font-bold">
                    Category <span className="text-error">*</span>
                  </label>
                  <select
                    id="create-prod-category"
                    value={createCategory}
                    onChange={(e) => {
                      const next = e.target.value;
                      setCreateCategory(next);
                      setCreateAttrDraft(createAttributeDraft(next));
                    }}
                    className="bg-surface-container-low border border-surface-container rounded-lg px-2.5 py-2 text-xs"
                  >
                    {GROCERY_CATEGORY_OPTIONS.map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor="create-prod-barcode" className="text-[11px] font-bold">
                    Barcode
                  </label>
                  <input
                    id="create-prod-barcode"
                    type="text"
                    maxLength={80}
                    value={createBarcode}
                    onChange={(e) => setCreateBarcode(e.target.value)}
                    placeholder="Optional EAN / UPC barcode"
                    className="bg-surface-container-low border border-surface-container rounded-lg px-2.5 py-2 text-xs font-mono"
                  />
                </div>
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor="create-prod-image-url" className="text-[11px] font-bold">
                  Product Image URL (HTTPS, optional)
                </label>
                <div className="flex items-center gap-3">
                  <div className="w-12 h-12 rounded-xl bg-surface-container-low border border-surface-container flex items-center justify-center overflow-hidden shrink-0">
                    <ProductImageWithFallback
                      src={createImageUrl.trim().startsWith('https://') ? createImageUrl.trim() : null}
                      alt={createName || 'Product preview'}
                      fallbackIcon="image"
                      iconClassName="text-lg"
                    />
                  </div>
                  <input
                    id="create-prod-image-url"
                    data-testid="create-prod-image-url"
                    type="url"
                    maxLength={1000}
                    value={createImageUrl}
                    onChange={(e) => setCreateImageUrl(e.target.value)}
                    placeholder="https://cdn.example.com/products/amul-milk.png"
                    className="flex-1 bg-surface-container-low border border-surface-container rounded-lg px-2.5 py-2 text-xs font-mono"
                  />
                </div>
                <span className="text-[10px] text-on-surface-variant">
                  Only secure <code className="font-mono">https://</code> URLs are accepted. Listings without merchant images use this image as fallback.
                </span>
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor="create-prod-desc" className="text-[11px] font-bold">
                  Description
                </label>
                <textarea
                  id="create-prod-desc"
                  rows={2}
                  maxLength={4000}
                  value={createDescription}
                  onChange={(e) => setCreateDescription(e.target.value)}
                  placeholder="Optional product summary"
                  className="bg-surface-container-low border border-surface-container rounded-lg px-2.5 py-2 text-xs"
                />
              </div>

              <AdminCatalogueAttributesFields
                category={createCategory}
                draft={createAttrDraft}
                onChange={setCreateAttrDraft}
                disabled={creating}
                idPrefix="create-prod"
              />

              <div className="flex justify-end gap-2 pt-2 border-t border-surface-container">
                <button
                  type="button"
                  disabled={creating}
                  onClick={() => setShowCreateModal(false)}
                  className="px-4 py-2 rounded-xl bg-surface-container text-xs font-bold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={creating}
                  className="px-4 py-2 rounded-xl bg-primary text-on-primary text-xs font-bold disabled:opacity-50"
                >
                  {creating ? 'Creating...' : 'Create Global Product'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Product Detail Drawer */}
      {selectedProduct && (
        <AdminCatalogueProductDetailDrawer
          apiUrl={apiUrl}
          token={token}
          admin={admin}
          product={selectedProduct}
          onClose={() => setSelectedProductId(null)}
          onMutated={async (msg) => {
            setBannerSuccess(msg);
            await loadCatalogue();
          }}
          onAuthExpired={onAuthExpired}
        />
      )}

      {/* Merge Modal */}
      {mergeModalState.open && canCurate && (
        <AdminCatalogueMergeModal
          apiUrl={apiUrl}
          token={token}
          admin={admin}
          initialSourceId={mergeModalState.sourceId}
          onClose={() => setMergeModalState({ open: false })}
          onMerged={async (msg) => {
            setMergeModalState({ open: false });
            setBannerSuccess(msg);
            await loadCatalogue();
          }}
          onAuthExpired={onAuthExpired}
        />
      )}
    </div>
  );
};
