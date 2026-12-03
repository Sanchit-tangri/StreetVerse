import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AuthorizedSellerStore, hasSellerPermission } from '../../utils/sellerSession';
import {
  computeStoreCatalogueOverview,
  createSellerStoreProduct,
  fetchGlobalCatalogueProductDetail,
  fetchSellerStoreListings,
  fetchSellerStoreProducts,
  GlobalCatalogueProductPublic,
  resolveStoreCatalogueEligibilityBanner,
  searchGlobalCatalogueProducts,
  StoreProductListing,
  StoreSpecificProduct,
  updateSellerStoreListing
} from '../../utils/sellerCatalogue';
import {
  AttributeDraftState,
  buildAttributesPayloadFromDraft,
  createAttributeDraft,
  formatAttributesSummary,
  getCatalogueStatusMeta,
  getGroceryCategoryLabel,
  GROCERY_CATEGORY_OPTIONS
} from '../../utils/catalogueConstants';
import { AdminCatalogueAttributesFields } from '../admin/AdminCatalogueAttributesFields';
import { ListingModalTarget, SellerListingModal } from './SellerListingModal';
import { SellerStoreProductDrawer } from './SellerStoreProductDrawer';
import { ProductImageWithFallback } from '../common/ProductImageWithFallback';

export interface SellerCatalogueWorkspaceProps {
  apiUrl: string;
  token: string;
  activeStore: AuthorizedSellerStore;
  onboardingStatus: string | null;
  onNavigateTab: (
    tab: 'ONBOARDING' | 'COMPLIANCE' | 'NOTIFICATIONS' | 'CATALOGUE' | 'INVENTORY' | 'ORDERS' | 'BILLING'
  ) => void;
  onAuthExpired: (message?: string) => void;
}

type CatalogueSubTab = 'LISTINGS' | 'MERCHANT_PRODUCTS' | 'GLOBAL_PICKER';

export const SellerCatalogueWorkspace: React.FC<SellerCatalogueWorkspaceProps> = ({
  apiUrl,
  token,
  activeStore,
  onboardingStatus,
  onNavigateTab,
  onAuthExpired
}) => {
  const canRead = hasSellerPermission(activeStore, 'INVENTORY_READ');
  const canWrite = hasSellerPermission(activeStore, 'INVENTORY_WRITE');

  const [subTab, setSubTab] = useState<CatalogueSubTab>('LISTINGS');

  // Store-scoped datasets
  const [listings, setListings] = useState<StoreProductListing[]>([]);
  const [storeProducts, setStoreProducts] = useState<StoreSpecificProduct[]>([]);
  const [loadingStoreData, setLoadingStoreData] = useState(true);
  const [storeError, setStoreError] = useState<string | null>(null);
  const [bannerSuccess, setBannerSuccess] = useState<string | null>(null);

  // Store Listings filter & pagination
  const [listingSearch, setListingSearch] = useState('');
  const [listingCategory, setListingCategory] = useState('');
  const [listingFilterStatus, setListingFilterStatus] = useState<'ALL' | 'ACTIVE' | 'UNAVAILABLE' | 'ARCHIVED'>('ALL');
  const [listingPage, setListingPage] = useState(0);
  const pageSize = 12;
  const [togglingListingId, setTogglingListingId] = useState<string | null>(null);
  const [confirmArchiveListingId, setConfirmArchiveListingId] = useState<string | null>(null);

  // Store-Specific Products filters & create modal
  const [spSearch, setSpSearch] = useState('');
  const [spCategory, setSpCategory] = useState('');
  const [showCreateSpModal, setShowCreateSpModal] = useState(false);
  const [spName, setSpName] = useState('');
  const [spCategoryInput, setSpCategoryInput] = useState('GROCERY');
  const [spDescription, setSpDescription] = useState('');
  const [spBarcode, setSpBarcode] = useState('');
  const [spImagesText, setSpImagesText] = useState('');
  const [spAttrDraft, setSpAttrDraft] = useState<AttributeDraftState>(() => createAttributeDraft('GROCERY'));
  const [creatingSp, setCreatingSp] = useState(false);
  const [createSpError, setCreateSpError] = useState<string | null>(null);
  const [drawerProductId, setDrawerProductId] = useState<string | null>(null);

  // Global Catalogue Picker state
  const [globalQuery, setGlobalQuery] = useState('');
  const [appliedGlobalQuery, setAppliedGlobalQuery] = useState('');
  const [globalCategory, setGlobalCategory] = useState('');
  const [globalProducts, setGlobalProducts] = useState<GlobalCatalogueProductPublic[]>([]);
  const [loadingGlobal, setLoadingGlobal] = useState(false);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [previewGlobalProduct, setPreviewGlobalProduct] = useState<GlobalCatalogueProductPublic | null>(null);
  const [loadingGlobalDetail, setLoadingGlobalDetail] = useState(false);

  // Listing create / edit modal target
  const [listingModalTarget, setListingModalTarget] = useState<ListingModalTarget | null>(null);

  const activeStoreIdRef = useRef(activeStore.id);
  activeStoreIdRef.current = activeStore.id;

  const loadStoreCatalogue = useCallback(
    async (signal?: AbortSignal) => {
      if (!canRead) {
        setLoadingStoreData(false);
        return;
      }
      const requestedStoreId = activeStore.id;
      setLoadingStoreData(true);
      setStoreError(null);

      const [lRes, spRes] = await Promise.all([
        fetchSellerStoreListings({ apiUrl, token, activeStore, signal }),
        fetchSellerStoreProducts({ apiUrl, token, activeStore, signal })
      ]);

      if (lRes.aborted || spRes.aborted || requestedStoreId !== activeStoreIdRef.current) return;
      setLoadingStoreData(false);

      if (lRes.authExpired || spRes.authExpired) {
        onAuthExpired(lRes.error || spRes.error || undefined);
        return;
      }

      if (!lRes.ok || !lRes.data) {
        setStoreError(lRes.error || 'Failed to load store catalogue listings.');
        return;
      }
      if (!spRes.ok || !spRes.data) {
        setStoreError(spRes.error || 'Failed to load store-specific products.');
        return;
      }

      setListings(lRes.data.listings);
      setStoreProducts(spRes.data.products);
    },
    [canRead, apiUrl, token, activeStore, onAuthExpired]
  );

  // Clear store-specific data & open modals and abort in-flight fetches whenever activeStore changes
  useEffect(() => {
    setSubTab('LISTINGS');
    setListings([]);
    setStoreProducts([]);
    setListingSearch('');
    setListingCategory('');
    setListingFilterStatus('ALL');
    setListingPage(0);
    setSpSearch('');
    setSpCategory('');
    setCreateSpError(null);
    setPreviewGlobalProduct(null);
    setTogglingListingId(null);
    setConfirmArchiveListingId(null);
    setDrawerProductId(null);
    setListingModalTarget(null);
    setShowCreateSpModal(false);
    setBannerSuccess(null);
    setStoreError(null);

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    void loadStoreCatalogue(controller?.signal);
    return () => {
      controller?.abort();
    };
  }, [activeStore.id, loadStoreCatalogue]);

  const loadGlobalPicker = useCallback(async () => {
    setLoadingGlobal(true);
    setGlobalError(null);
    const res = await searchGlobalCatalogueProducts({
      apiUrl,
      q: appliedGlobalQuery || undefined,
      category: globalCategory || undefined
    });
    setLoadingGlobal(false);
    if (!res.ok || !res.data) {
      setGlobalError(res.error || 'Failed to search global catalogue.');
      return;
    }
    setGlobalProducts(res.data.products);
  }, [apiUrl, appliedGlobalQuery, globalCategory]);

  useEffect(() => {
    if (subTab === 'GLOBAL_PICKER') {
      void loadGlobalPicker();
    }
  }, [subTab, loadGlobalPicker]);

  const handlePreviewGlobalProduct = async (productId: string) => {
    setLoadingGlobalDetail(true);
    setGlobalError(null);
    const res = await fetchGlobalCatalogueProductDetail({ apiUrl, productId });
    setLoadingGlobalDetail(false);
    if (!res.ok || !res.data) {
      setGlobalError(res.error || 'Failed to load global product details.');
      return;
    }
    setPreviewGlobalProduct(res.data.product);
  };

  const handleToggleListingAvailability = async (listing: StoreProductListing) => {
    if (!canWrite || togglingListingId || listing.status !== 'ACTIVE') return;
    setTogglingListingId(listing.id);
    setStoreError(null);
    setBannerSuccess(null);

    const res = await updateSellerStoreListing({
      apiUrl,
      token,
      activeStore,
      listingId: listing.id,
      isAvailable: !listing.is_available
    });
    setTogglingListingId(null);

    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok) {
      setStoreError(res.error || 'Failed to update listing visibility.');
      return;
    }

    setBannerSuccess(
      `Listing "${listing.title}" marked ${!listing.is_available ? 'available' : 'unavailable'}.`
    );
    await loadStoreCatalogue();
  };

  const handleArchiveListing = async (listing: StoreProductListing) => {
    if (!canWrite || togglingListingId || listing.status !== 'ACTIVE') return;
    setTogglingListingId(listing.id);
    setStoreError(null);
    setBannerSuccess(null);

    const res = await updateSellerStoreListing({
      apiUrl,
      token,
      activeStore,
      listingId: listing.id,
      archive: true
    });
    setTogglingListingId(null);
    setConfirmArchiveListingId(null);

    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok) {
      setStoreError(res.error || 'Failed to archive listing.');
      return;
    }

    setBannerSuccess(`Soft-archived listing "${listing.title}".`);
    await loadStoreCatalogue();
  };

  const handleCreateStoreProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWrite || creatingSp) return;
    setCreateSpError(null);

    if (!spName.trim()) {
      setCreateSpError('Product name is required.');
      return;
    }

    const built = buildAttributesPayloadFromDraft(spCategoryInput, spAttrDraft);
    if (!built.ok) {
      setCreateSpError(built.error);
      return;
    }

    const images = spImagesText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 6);

    setCreatingSp(true);
    const res = await createSellerStoreProduct({
      apiUrl,
      token,
      activeStore,
      name: spName.trim(),
      category: spCategoryInput,
      description: spDescription,
      barcode: spBarcode,
      attributes: built.attributes,
      images
    });
    setCreatingSp(false);

    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok) {
      setCreateSpError(`${res.error || 'Failed to create store product.'}${res.code ? ` (${res.code})` : ''}`);
      return;
    }

    setShowCreateSpModal(false);
    setBannerSuccess(`Created store-specific product "${res.data?.product.name || spName.trim()}".`);
    await loadStoreCatalogue();
  };

  const overview = useMemo(
    () => computeStoreCatalogueOverview(listings, storeProducts),
    [listings, storeProducts]
  );

  const eligibility = useMemo(
    () => resolveStoreCatalogueEligibilityBanner({ activeStore, onboardingStatus }),
    [activeStore, onboardingStatus]
  );

  const storeProductBarcodeById = useMemo(() => {
    const map = new Map<string, string>();
    for (const sp of storeProducts) {
      if (sp.barcode) map.set(sp.id, sp.barcode);
    }
    return map;
  }, [storeProducts]);

  const filteredListings = useMemo(() => {
    const q = listingSearch.trim().toLowerCase();
    return listings.filter((l) => {
      if (listingCategory && (l.category || '').toUpperCase() !== listingCategory) return false;
      if (listingFilterStatus === 'ACTIVE' && !(l.status === 'ACTIVE' && l.is_available)) return false;
      if (listingFilterStatus === 'UNAVAILABLE' && !(l.status === 'ACTIVE' && !l.is_available)) return false;
      if (listingFilterStatus === 'ARCHIVED' && l.status !== 'ARCHIVED') return false;
      if (q) {
        const spBarcode = l.store_specific_product_id
          ? storeProductBarcodeById.get(l.store_specific_product_id) || ''
          : '';
        const haystack = `${l.title} ${l.product_name || ''} ${l.variant_name || ''} ${spBarcode}`.toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [listings, listingCategory, listingFilterStatus, listingSearch, storeProductBarcodeById]);

  const pagedListings = filteredListings.slice(listingPage * pageSize, (listingPage + 1) * pageSize);

  const filteredStoreProducts = useMemo(() => {
    const q = spSearch.trim().toLowerCase();
    return storeProducts.filter((sp) => {
      if (spCategory && sp.category.toUpperCase() !== spCategory) return false;
      if (q) {
        const haystack = `${sp.name} ${sp.barcode || ''} ${sp.description || ''}`.toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [storeProducts, spCategory, spSearch]);

  if (!canRead) {
    return (
      <div role="alert" className="p-6 rounded-2xl bg-error/10 border border-error/30 text-error text-xs font-semibold">
        Your membership for {activeStore.businessName} lacks INVENTORY_READ permission required to view the store catalogue.
      </div>
    );
  }

  const bannerToneClass =
    eligibility.tone === 'success'
      ? 'bg-secondary-container/40 border-secondary/30 text-on-surface'
      : eligibility.tone === 'error'
        ? 'bg-error/10 border-error/30 text-error'
        : eligibility.tone === 'warning'
          ? 'bg-amber-500/10 border-amber-500/30 text-amber-900 dark:text-amber-200'
          : 'bg-surface-container-low border-surface-container text-on-surface';

  return (
    <div className="flex flex-col gap-space-md">
      {/* Store Eligibility Banner */}
      <div className={`p-4 rounded-2xl border flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${bannerToneClass}`}>
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2 font-bold text-xs">
            <span className="material-symbols-outlined text-base">
              {eligibility.isPubliclyEligible ? 'verified' : 'info'}
            </span>
            <span>{eligibility.title}</span>
          </div>
          <p className="text-xs opacity-90">{eligibility.detail}</p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {onboardingStatus === 'SUSPENDED' && (
            <button
              type="button"
              onClick={() => onNavigateTab('COMPLIANCE')}
              className="px-3 py-1.5 rounded-xl bg-error text-on-error text-xs font-bold"
            >
              View Compliance
            </button>
          )}
          {onboardingStatus && onboardingStatus !== 'APPROVED' && onboardingStatus !== 'SUSPENDED' && (
            <button
              type="button"
              onClick={() => onNavigateTab('ONBOARDING')}
              className="px-3 py-1.5 rounded-xl bg-primary text-on-primary text-xs font-bold"
            >
              Complete Onboarding
            </button>
          )}
        </div>
      </div>

      {/* Store Catalogue Overview KPIs (zero inventory/stock figures) */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        {[
          { label: 'Total Listings', value: overview.totalListings },
          { label: 'Active & Available', value: overview.activeAvailableListings },
          { label: 'Hidden / Archived', value: overview.unavailableOrArchivedListings },
          { label: 'Global-Linked Listings', value: overview.globalLinkedListingsCount },
          { label: 'Merchant Products', value: overview.storeSpecificProductsCount }
        ].map((kpi) => (
          <div
            key={kpi.label}
            className="p-3.5 rounded-2xl bg-surface-container-lowest border border-surface-container shadow-xs"
          >
            <div className="text-[11px] font-bold uppercase tracking-wider text-outline">{kpi.label}</div>
            <div className="text-xl font-extrabold text-on-surface mt-1">{kpi.value}</div>
          </div>
        ))}
      </div>

      {/* Sub-navigation & Main Container */}
      <div className="bg-surface-container-lowest p-space-lg rounded-2xl border border-surface-container shadow-xs flex flex-col gap-space-md">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5 bg-surface-container-low p-1 rounded-xl border border-surface-container">
            <button
              type="button"
              onClick={() => setSubTab('LISTINGS')}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-bold ${
                subTab === 'LISTINGS' ? 'bg-surface-container-lowest text-primary shadow-xs' : 'text-on-surface-variant'
              }`}
            >
              Store Listings ({listings.length})
            </button>
            <button
              type="button"
              onClick={() => setSubTab('MERCHANT_PRODUCTS')}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-bold ${
                subTab === 'MERCHANT_PRODUCTS' ? 'bg-surface-container-lowest text-primary shadow-xs' : 'text-on-surface-variant'
              }`}
            >
              Merchant-Created Products ({storeProducts.length})
            </button>
            <button
              type="button"
              onClick={() => setSubTab('GLOBAL_PICKER')}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-bold ${
                subTab === 'GLOBAL_PICKER' ? 'bg-surface-container-lowest text-primary shadow-xs' : 'text-on-surface-variant'
              }`}
            >
              Global Catalogue Picker
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void loadStoreCatalogue()}
              className="px-3 py-1.5 rounded-xl bg-surface-container hover:bg-surface-container-high text-xs font-bold flex items-center gap-1"
            >
              <span className="material-symbols-outlined text-sm">refresh</span>
              <span>Refresh</span>
            </button>
            {canWrite && (
              <button
                type="button"
                onClick={() => {
                  setSpName('');
                  setSpCategoryInput('GROCERY');
                  setSpDescription('');
                  setSpBarcode('');
                  setSpImagesText('');
                  setSpAttrDraft(createAttributeDraft('GROCERY'));
                  setCreateSpError(null);
                  setShowCreateSpModal(true);
                }}
                className="px-3.5 py-1.5 rounded-xl bg-primary text-on-primary text-xs font-bold"
              >
                + New Store Product
              </button>
            )}
          </div>
        </div>

        {bannerSuccess && (
          <div className="p-3 rounded-xl bg-secondary-container text-on-secondary-container text-xs font-semibold flex items-center justify-between gap-2">
            <span>{bannerSuccess}</span>
            <button type="button" onClick={() => setBannerSuccess(null)} className="underline text-[11px] font-bold">
              Dismiss
            </button>
          </div>
        )}

        {storeError && (
          <div role="alert" className="p-3 rounded-xl bg-error/10 border border-error/30 text-error text-xs font-semibold">
            {storeError}
          </div>
        )}

        {/* SUB-TAB 1: STORE LISTINGS */}
        {subTab === 'LISTINGS' && (
          <div className="flex flex-col gap-4">
            <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
              <input
                type="text"
                value={listingSearch}
                onChange={(e) => {
                  setListingSearch(e.target.value);
                  setListingPage(0);
                }}
                placeholder="Search listing title, product, variant, or barcode..."
                className="md:col-span-2 bg-surface-container-low border border-surface-container rounded-xl px-3 py-2 text-xs"
              />
              <select
                value={listingCategory}
                onChange={(e) => {
                  setListingCategory(e.target.value);
                  setListingPage(0);
                }}
                className="bg-surface-container-low border border-surface-container rounded-xl px-3 py-2 text-xs"
              >
                <option value="">All Categories</option>
                {GROCERY_CATEGORY_OPTIONS.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
              <select
                value={listingFilterStatus}
                onChange={(e) => {
                  setListingFilterStatus(e.target.value as 'ALL' | 'ACTIVE' | 'UNAVAILABLE' | 'ARCHIVED');
                  setListingPage(0);
                }}
                className="bg-surface-container-low border border-surface-container rounded-xl px-3 py-2 text-xs"
              >
                <option value="ALL">All Listing States</option>
                <option value="ACTIVE">Active &amp; Available</option>
                <option value="UNAVAILABLE">Active (Hidden / Unavailable)</option>
                <option value="ARCHIVED">Archived</option>
              </select>
            </div>

            {loadingStoreData ? (
              <div className="p-8 text-center text-xs text-on-surface-variant">
                Loading listings for {activeStore.businessName}...
              </div>
            ) : filteredListings.length === 0 ? (
              <div className="p-8 rounded-xl bg-surface-container-low border border-dashed border-surface-container text-center flex flex-col items-center gap-3">
                <p className="text-xs text-on-surface-variant">
                  {listings.length === 0
                    ? `No catalogue listings yet for ${activeStore.businessName}. Pick an item from the Global Catalogue or create a store-specific product.`
                    : 'No store listings match your current filters.'}
                </p>
                {canWrite && (
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => setSubTab('GLOBAL_PICKER')}
                      className="px-3.5 py-2 rounded-xl bg-primary text-on-primary text-xs font-bold"
                    >
                      Browse Global Catalogue
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowCreateSpModal(true)}
                      className="px-3.5 py-2 rounded-xl bg-surface-container text-xs font-bold"
                    >
                      Create Store Product
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <div className="overflow-x-auto rounded-xl border border-surface-container">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-surface-container-low border-b border-surface-container text-[11px] uppercase tracking-wider text-outline">
                      <th className="py-2.5 px-3 font-bold">Listing &amp; Identity</th>
                      <th className="py-2.5 px-3 font-bold">Source</th>
                      <th className="py-2.5 px-3 font-bold">Price</th>
                      <th className="py-2.5 px-3 font-bold">Visibility</th>
                      <th className="py-2.5 px-3 font-bold">Updated</th>
                      <th className="py-2.5 px-3 font-bold text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-surface-container">
                    {pagedListings.map((l) => {
                      const isActive = l.status === 'ACTIVE';
                      const busy = togglingListingId === l.id;
                      const isConfirmArch = confirmArchiveListingId === l.id;
                      const firstImg =
                        (Array.isArray(l.images) && l.images.length > 0 && l.images[0]) ||
                        (Array.isArray(l.product_images) && l.product_images.length > 0 && l.product_images[0]) ||
                        l.global_image_url ||
                        null;

                      return (
                        <tr key={l.id} className="hover:bg-surface-container-low/50">
                          <td className="py-3 px-3">
                            <div className="flex items-center gap-2.5">
                              <div className="w-9 h-9 rounded-lg bg-surface-container flex items-center justify-center overflow-hidden border border-surface-container shrink-0">
                                <ProductImageWithFallback
                                  src={firstImg}
                                  alt={l.title}
                                  fallbackIcon="local_mall"
                                  iconClassName="text-base"
                                />
                              </div>
                              <div>
                                <div className="font-bold text-on-surface">{l.title}</div>
                                <div className="text-[11px] text-on-surface-variant">
                                  {l.product_name || 'Product'}
                                  {l.variant_name ? ` • Variant: ${l.variant_name}` : ''}
                                  {l.category ? ` • ${getGroceryCategoryLabel(l.category)}` : ''}
                                </div>
                              </div>
                            </div>
                          </td>
                          <td className="py-3 px-3 whitespace-nowrap">
                            <span
                              className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                                l.catalogue_product_id
                                  ? 'bg-primary/10 text-primary'
                                  : 'bg-secondary-container text-on-secondary-container'
                              }`}
                            >
                              {l.catalogue_product_id ? 'Global Catalogue' : 'Store-Specific'}
                            </span>
                          </td>
                          <td className="py-3 px-3 whitespace-nowrap font-bold text-on-surface">
                            ₹{Number(l.price).toFixed(2)}
                          </td>
                          <td className="py-3 px-3 whitespace-nowrap">
                            {!isActive ? (
                              <span className="px-2 py-0.5 rounded-full bg-surface-container-high text-on-surface-variant text-[10px] font-bold">
                                ARCHIVED
                              </span>
                            ) : (
                              <button
                                type="button"
                                disabled={!canWrite || busy}
                                onClick={() => void handleToggleListingAvailability(l)}
                                className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold ${
                                  l.is_available
                                    ? 'bg-secondary-container text-on-secondary-container'
                                    : 'bg-amber-500/15 text-amber-800 dark:text-amber-200'
                                }`}
                              >
                                {l.is_available ? 'Available' : 'Unavailable'}
                              </button>
                            )}
                          </td>
                          <td className="py-3 px-3 text-[11px] text-outline whitespace-nowrap">
                            {new Date(l.updated_at || l.created_at).toLocaleDateString()}
                          </td>
                          <td className="py-3 px-3 text-right whitespace-nowrap">
                            {isActive && canWrite && (
                              isConfirmArch ? (
                                <div className="inline-flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void handleArchiveListing(l)}
                                    className="px-2.5 py-1 rounded-lg bg-error text-on-error text-[11px] font-bold"
                                  >
                                    Confirm
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => setConfirmArchiveListingId(null)}
                                    className="px-2 py-1 rounded-lg bg-surface-container text-[11px] font-semibold"
                                  >
                                    Cancel
                                  </button>
                                </div>
                              ) : (
                                <div className="inline-flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => setListingModalTarget({ mode: 'edit', listing: l })}
                                    className="px-2.5 py-1 rounded-lg bg-surface-container hover:bg-surface-container-high text-[11px] font-bold"
                                  >
                                    Edit
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => setConfirmArchiveListingId(l.id)}
                                    className="px-2.5 py-1 rounded-lg bg-error/10 text-error text-[11px] font-bold"
                                  >
                                    Archive
                                  </button>
                                </div>
                              )
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {filteredListings.length > pageSize && (
              <div className="flex items-center justify-between pt-2 border-t border-surface-container text-xs">
                <span>
                  Showing {listingPage * pageSize + 1}–{Math.min((listingPage + 1) * pageSize, filteredListings.length)} of{' '}
                  {filteredListings.length}
                </span>
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={listingPage === 0}
                    onClick={() => setListingPage((p) => Math.max(0, p - 1))}
                    className="px-3 py-1 rounded-lg bg-surface-container disabled:opacity-40 font-semibold"
                  >
                    Previous
                  </button>
                  <button
                    type="button"
                    disabled={(listingPage + 1) * pageSize >= filteredListings.length}
                    onClick={() => setListingPage((p) => p + 1)}
                    className="px-3 py-1 rounded-lg bg-surface-container disabled:opacity-40 font-semibold"
                  >
                    Next
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* SUB-TAB 2: MERCHANT-CREATED PRODUCTS */}
        {subTab === 'MERCHANT_PRODUCTS' && (
          <div className="flex flex-col gap-4">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
              <input
                type="text"
                value={spSearch}
                onChange={(e) => setSpSearch(e.target.value)}
                placeholder="Search merchant product name or barcode..."
                className="md:col-span-2 bg-surface-container-low border border-surface-container rounded-xl px-3 py-2 text-xs"
              />
              <select
                value={spCategory}
                onChange={(e) => setSpCategory(e.target.value)}
                className="bg-surface-container-low border border-surface-container rounded-xl px-3 py-2 text-xs"
              >
                <option value="">All Categories</option>
                {GROCERY_CATEGORY_OPTIONS.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>

            {loadingStoreData ? (
              <div className="p-8 text-center text-xs text-on-surface-variant">Loading store-specific products...</div>
            ) : filteredStoreProducts.length === 0 ? (
              <div className="p-8 rounded-xl bg-surface-container-low border border-dashed border-surface-container text-center text-xs text-on-surface-variant">
                No store-specific products found for {activeStore.businessName}.
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {filteredStoreProducts.map((sp) => (
                  <div
                    key={sp.id}
                    className="p-4 rounded-xl bg-surface-container-low border border-surface-container flex flex-col justify-between gap-3"
                  >
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-sm text-on-surface">{sp.name}</span>
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${getCatalogueStatusMeta(sp.status).toneClass}`}>
                          {sp.status}
                        </span>
                      </div>
                      <p className="text-[11px] text-on-surface-variant mt-1">
                        {getGroceryCategoryLabel(sp.category)} • {formatAttributesSummary(sp.attributes)}
                      </p>
                      {sp.barcode && (
                        <p className="text-[10px] font-mono text-outline mt-0.5">Barcode: {sp.barcode}</p>
                      )}
                    </div>
                    <div className="flex items-center justify-between gap-2 pt-2 border-t border-surface-container">
                      <button
                        type="button"
                        onClick={() => setDrawerProductId(sp.id)}
                        className="px-3 py-1.5 rounded-lg bg-surface-container-lowest border border-surface-container hover:border-primary text-xs font-bold"
                      >
                        Manage Product &amp; Variants
                      </button>
                      {sp.status === 'ACTIVE' && canWrite && (
                        <button
                          type="button"
                          onClick={() => setListingModalTarget({ mode: 'create-store-product', product: sp })}
                          className="px-3 py-1.5 rounded-lg bg-primary text-on-primary text-xs font-bold"
                        >
                          + List in Store
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* SUB-TAB 3: GLOBAL CATALOGUE PICKER */}
        {subTab === 'GLOBAL_PICKER' && (
          <div className="flex flex-col gap-4">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setAppliedGlobalQuery(globalQuery.trim());
              }}
              className="grid grid-cols-1 md:grid-cols-4 gap-2"
            >
              <input
                type="text"
                value={globalQuery}
                onChange={(e) => setGlobalQuery(e.target.value)}
                placeholder="Search global catalogue products or brands..."
                className="md:col-span-2 bg-surface-container-low border border-surface-container rounded-xl px-3 py-2 text-xs"
              />
              <select
                value={globalCategory}
                onChange={(e) => setGlobalCategory(e.target.value)}
                className="bg-surface-container-low border border-surface-container rounded-xl px-3 py-2 text-xs"
              >
                <option value="">All Categories</option>
                {GROCERY_CATEGORY_OPTIONS.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
              <button
                type="submit"
                className="px-3 py-2 rounded-xl bg-primary text-on-primary text-xs font-bold"
              >
                Search Catalogue
              </button>
            </form>

            {globalError && (
              <div role="alert" className="p-3 rounded-xl bg-error/10 border border-error/30 text-error text-xs font-semibold">
                {globalError}
              </div>
            )}

            {loadingGlobal ? (
              <div className="p-8 text-center text-xs text-on-surface-variant">Searching global catalogue...</div>
            ) : globalProducts.length === 0 ? (
              <div className="p-8 rounded-xl bg-surface-container-low border border-dashed border-surface-container text-center text-xs text-on-surface-variant">
                No global products matched your query. You can create a store-specific product for {activeStore.businessName} instead.
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {globalProducts.map((gp) => (
                  <div
                    key={gp.id}
                    className="p-4 rounded-xl bg-surface-container-low border border-surface-container flex flex-col justify-between gap-3"
                  >
                    <div className="flex items-start gap-3">
                      <div className="w-12 h-12 rounded-xl bg-surface-container border border-surface-container flex items-center justify-center overflow-hidden shrink-0">
                        <ProductImageWithFallback
                          src={gp.image_url}
                          alt={gp.name}
                          fallbackIcon="shopping_basket"
                          iconClassName="text-xl"
                        />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-start justify-between gap-2">
                          <span className="font-bold text-sm text-on-surface">{gp.name}</span>
                          <span className="px-2 py-0.5 rounded-full bg-surface-container text-[10px] font-bold shrink-0">
                            {getGroceryCategoryLabel(gp.category)}
                          </span>
                        </div>
                        <p className="text-[11px] text-on-surface-variant mt-1">
                          {gp.brand ? `Brand: ${gp.brand} • ` : ''}
                          {formatAttributesSummary(gp.attributes)}
                        </p>
                        {gp.barcode && (
                          <p className="text-[10px] font-mono text-outline mt-0.5">Barcode: {gp.barcode}</p>
                        )}
                        {gp.variants.length > 0 && (
                          <p className="text-[11px] text-primary font-semibold mt-1">
                            {gp.variants.length} variant(s): {gp.variants.map((v) => v.name).join(', ')}
                          </p>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center justify-between gap-2 pt-2 border-t border-surface-container">
                      <button
                        type="button"
                        onClick={() => void handlePreviewGlobalProduct(gp.id)}
                        className="px-3 py-1.5 rounded-lg bg-surface-container-lowest border border-surface-container text-xs font-semibold"
                      >
                        Preview Details
                      </button>
                      {canWrite && (
                        <button
                          type="button"
                          onClick={() => setListingModalTarget({ mode: 'create-global', product: gp })}
                          className="px-3 py-1.5 rounded-lg bg-primary text-on-primary text-xs font-bold"
                        >
                          + Add to Store
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* Global Product Read-Only Preview Modal */}
            {(loadingGlobalDetail || previewGlobalProduct) && (
              <div
                role="dialog"
                aria-modal="true"
                aria-label="Global Product Preview"
                className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 backdrop-blur-xs"
              >
                <div className="w-full max-w-lg bg-surface-container-lowest rounded-2xl border border-surface-container shadow-2xl p-6 flex flex-col gap-3">
                  {loadingGlobalDetail ? (
                    <div className="p-6 text-center text-xs">Loading global product details...</div>
                  ) : previewGlobalProduct ? (
                    <>
                      <div className="flex items-start justify-between gap-2 border-b border-surface-container pb-3">
                        <div className="flex items-center gap-3 min-w-0">
                          <div className="w-12 h-12 rounded-xl bg-surface-container-low border border-surface-container flex items-center justify-center overflow-hidden shrink-0">
                            <ProductImageWithFallback
                              src={previewGlobalProduct.image_url}
                              alt={previewGlobalProduct.name}
                              fallbackIcon="shopping_basket"
                              iconClassName="text-xl"
                            />
                          </div>
                          <div className="min-w-0">
                            <h3 className="font-headline-sm text-lg font-bold truncate">{previewGlobalProduct.name}</h3>
                            <p className="text-xs text-on-surface-variant">
                              {previewGlobalProduct.brand || 'Unbranded'} • {getGroceryCategoryLabel(previewGlobalProduct.category)}
                            </p>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => setPreviewGlobalProduct(null)}
                          className="p-1.5 rounded-lg bg-surface-container"
                        >
                          <span className="material-symbols-outlined text-lg">close</span>
                        </button>
                      </div>
                      {previewGlobalProduct.description && (
                        <p className="text-xs text-on-surface">{previewGlobalProduct.description}</p>
                      )}
                      <div className="text-xs text-on-surface-variant">
                        Attributes: {formatAttributesSummary(previewGlobalProduct.attributes)}
                      </div>
                      {previewGlobalProduct.barcode && (
                        <div className="text-[11px] font-mono text-outline">Barcode: {previewGlobalProduct.barcode}</div>
                      )}
                      <div className="flex flex-col gap-1.5">
                        <span className="text-xs font-bold">Available Global Variants</span>
                        {previewGlobalProduct.variants.length === 0 ? (
                          <span className="text-xs text-outline">No variants; list base product directly.</span>
                        ) : (
                          previewGlobalProduct.variants.map((v) => (
                            <div
                              key={v.id}
                              className="p-2.5 rounded-lg bg-surface-container-low border border-surface-container flex items-center justify-between gap-2 text-xs"
                            >
                              <div>
                                <div className="font-bold">{v.name}</div>
                                <div className="text-[11px] text-outline">
                                  {formatAttributesSummary(v.attributes)} {v.barcode ? `• ${v.barcode}` : ''}
                                </div>
                              </div>
                              {canWrite && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    const p = previewGlobalProduct;
                                    setPreviewGlobalProduct(null);
                                    setListingModalTarget({
                                      mode: 'create-global',
                                      product: p,
                                      preselectedVariantId: v.id
                                    });
                                  }}
                                  className="px-2.5 py-1 rounded-lg bg-primary text-on-primary text-[11px] font-bold"
                                >
                                  Select &amp; List
                                </button>
                              )}
                            </div>
                          ))
                        )}
                      </div>
                    </>
                  ) : null}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Create Store-Specific Product Modal */}
      {showCreateSpModal && canWrite && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Create Store-Specific Product"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 backdrop-blur-xs"
        >
          <div className="w-full max-w-xl bg-surface-container-lowest rounded-2xl border border-surface-container shadow-2xl p-6 flex flex-col gap-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-start justify-between gap-2 border-b border-surface-container pb-3">
              <div>
                <h3 className="font-headline-sm text-lg font-bold">Create Store-Specific Product</h3>
                <p className="text-xs text-on-surface-variant">
                  Private to {activeStore.businessName}; never creates or modifies global catalogue items.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowCreateSpModal(false)}
                className="p-1.5 rounded-lg bg-surface-container"
              >
                <span className="material-symbols-outlined text-lg">close</span>
              </button>
            </div>

            {createSpError && (
              <div role="alert" className="p-3 rounded-xl bg-error/10 border border-error/30 text-error text-xs font-semibold">
                {createSpError}
              </div>
            )}

            <form onSubmit={handleCreateStoreProduct} className="flex flex-col gap-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="flex flex-col gap-1">
                  <label htmlFor="sp-create-name" className="text-[11px] font-bold">
                    Product Name <span className="text-error">*</span>
                  </label>
                  <input
                    id="sp-create-name"
                    type="text"
                    required
                    maxLength={200}
                    value={spName}
                    onChange={(e) => setSpName(e.target.value)}
                    placeholder="e.g. Homemade Besan Ladoo"
                    className="bg-surface-container-low border border-surface-container rounded-lg px-2.5 py-2 text-xs"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor="sp-create-category" className="text-[11px] font-bold">
                    Category <span className="text-error">*</span>
                  </label>
                  <select
                    id="sp-create-category"
                    value={spCategoryInput}
                    onChange={(e) => {
                      const next = e.target.value;
                      setSpCategoryInput(next);
                      setSpAttrDraft(createAttributeDraft(next));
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
                <div className="flex flex-col gap-1 sm:col-span-2">
                  <label htmlFor="sp-create-barcode" className="text-[11px] font-bold">
                    Barcode <span className="text-outline font-normal">(Optional)</span>
                  </label>
                  <input
                    id="sp-create-barcode"
                    type="text"
                    maxLength={80}
                    value={spBarcode}
                    onChange={(e) => setSpBarcode(e.target.value)}
                    className="bg-surface-container-low border border-surface-container rounded-lg px-2.5 py-2 text-xs font-mono"
                  />
                </div>
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor="sp-create-desc" className="text-[11px] font-bold">
                  Description
                </label>
                <textarea
                  id="sp-create-desc"
                  rows={2}
                  maxLength={4000}
                  value={spDescription}
                  onChange={(e) => setSpDescription(e.target.value)}
                  className="bg-surface-container-low border border-surface-container rounded-lg px-2.5 py-2 text-xs"
                />
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor="sp-create-images" className="text-[11px] font-bold">
                  Image URLs <span className="text-outline font-normal">(Up to 6, one per line)</span>
                </label>
                <textarea
                  id="sp-create-images"
                  rows={2}
                  value={spImagesText}
                  onChange={(e) => setSpImagesText(e.target.value)}
                  className="bg-surface-container-low border border-surface-container rounded-lg px-2.5 py-2 text-xs font-mono"
                />
              </div>

              <AdminCatalogueAttributesFields
                category={spCategoryInput}
                draft={spAttrDraft}
                onChange={setSpAttrDraft}
                disabled={creatingSp}
                idPrefix="sp-create"
              />

              <div className="flex justify-end gap-2 pt-2 border-t border-surface-container">
                <button
                  type="button"
                  disabled={creatingSp}
                  onClick={() => setShowCreateSpModal(false)}
                  className="px-4 py-2 rounded-xl bg-surface-container text-xs font-bold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={creatingSp}
                  className="px-4 py-2 rounded-xl bg-primary text-on-primary text-xs font-bold disabled:opacity-50"
                >
                  {creatingSp ? 'Creating...' : 'Create Store Product'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Store-Specific Product Drawer */}
      {drawerProductId && (
        <SellerStoreProductDrawer
          apiUrl={apiUrl}
          token={token}
          activeStore={activeStore}
          productId={drawerProductId}
          onClose={() => setDrawerProductId(null)}
          onMutated={async (msg) => {
            setBannerSuccess(msg);
            await loadStoreCatalogue();
          }}
          onRequestListProduct={(product, variantId) => {
            setDrawerProductId(null);
            setListingModalTarget({
              mode: 'create-store-product',
              product,
              preselectedVariantId: variantId
            });
          }}
          onAuthExpired={onAuthExpired}
        />
      )}

      {/* Create / Edit Store Listing Modal */}
      {listingModalTarget && canWrite && (
        <SellerListingModal
          apiUrl={apiUrl}
          token={token}
          activeStore={activeStore}
          target={listingModalTarget}
          onClose={() => setListingModalTarget(null)}
          onSaved={async (msg) => {
            setListingModalTarget(null);
            setBannerSuccess(msg);
            await loadStoreCatalogue();
            setSubTab('LISTINGS');
          }}
          onAuthExpired={onAuthExpired}
        />
      )}
    </div>
  );
};
