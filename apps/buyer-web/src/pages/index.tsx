import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { MapPin, RefreshCw, Store } from 'lucide-react';
import { BuyerLocationBar } from '../components/grocery/BuyerLocationBar';
import { BuyerMarketplaceShell } from '../components/grocery/BuyerMarketplaceShell';
import { ProductImageWithFallback } from '../components/grocery/ProductImageWithFallback';
import {
  BUYER_GROCERY_CATEGORIES,
  fetchPublicEligibleStores,
  fetchPublicGlobalProducts,
  formatGroceryCategoryLabel,
  formatInrPrice,
  formatStraightLineDistance,
  PublicGlobalProduct,
  PublicStoreDiscoveryMetadata,
  PublicStoreSummary,
  resolveBuyerAvailabilityMeta
} from '../utils/buyerCatalogue';
import {
  buildStoreCoverageNotice,
  BuyerSavedAddress,
  BuyerSelectedLocation,
  createUnsetLocation,
  isValidCoordinatePair,
  readSavedBuyerAddresses,
  readSelectedBuyerLocation,
  saveSelectedBuyerLocation
} from '../utils/buyerLocation';
import {
  AuthenticatedBuyerUser,
  buildBuyerAuthHeaders,
  hydrateBuyerSession,
  resolveBuyerApiUrl
} from '../utils/buyerSession';

const STORES_PAGE_LIMIT = 9;
const PRODUCTS_PAGE_LIMIT = 8;

export default function BuyerGroceryHomePage() {
  const router = useRouter();
  const [hydratedUser, setHydratedUser] = useState<AuthenticatedBuyerUser | null>(null);
  const [hydratedToken, setHydratedToken] = useState<string | null>(null);

  const [selectedLocation, setSelectedLocation] = useState<BuyerSelectedLocation>(() =>
    createUnsetLocation(null)
  );
  const [savedAddresses, setSavedAddresses] = useState<BuyerSavedAddress[]>([]);
  const [filterByLocationText, setFilterByLocationText] = useState<boolean>(false);
  const [selectedRadiusKm, setSelectedRadiusKm] = useState<number | null>(null);
  const [openLocationModalTick, setOpenLocationModalTick] = useState<boolean>(false);

  const [selectedCategory, setSelectedCategory] = useState<string>('ALL');
  const [searchInput, setSearchInput] = useState<string>('');
  const [appliedSearch, setAppliedSearch] = useState<string>('');
  const [selectedProductFilter, setSelectedProductFilter] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [storesOffset, setStoresOffset] = useState<number>(0);
  const [productsOffset, setProductsOffset] = useState<number>(0);

  const [stores, setStores] = useState<PublicStoreSummary[]>([]);
  const [totalStores, setTotalStores] = useState<number>(0);
  const [discoveryMeta, setDiscoveryMeta] = useState<PublicStoreDiscoveryMetadata | null>(null);
  const [storesLoading, setStoresLoading] = useState<boolean>(true);
  const [storesError, setStoresError] = useState<string | null>(null);

  const [globalProducts, setGlobalProducts] = useState<PublicGlobalProduct[]>([]);
  const [totalProducts, setTotalProducts] = useState<number>(0);
  const [productsLoading, setProductsLoading] = useState<boolean>(false);
  const [productsError, setProductsError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState<number>(0);

  useEffect(() => {
    const initialLoc = readSelectedBuyerLocation(hydratedUser?.address ?? null);
    setSelectedLocation(initialLoc);
    setSelectedRadiusKm(initialLoc.preferredRadiusKm ?? null);
    setSavedAddresses(readSavedBuyerAddresses(hydratedUser?.address ?? null));
  }, [hydratedUser]);

  useEffect(() => {
    if (!router.isReady) return;
    const rawQ = typeof router.query.q === 'string' ? router.query.q : '';
    const rawCat =
      typeof router.query.category === 'string' ? router.query.category.toUpperCase() : '';
    if (rawQ) {
      setSearchInput(rawQ);
      setAppliedSearch(rawQ);
    }
    if (rawCat && BUYER_GROCERY_CATEGORIES.some((c) => c.value === rawCat)) {
      setSelectedCategory(rawCat);
    }
  }, [router.isReady, router.query.q, router.query.category]);

  const handleUserHydrated = useCallback(
    (user: AuthenticatedBuyerUser | null, token: string | null) => {
      setHydratedUser(user);
      setHydratedToken(token);
      setSavedAddresses(readSavedBuyerAddresses(user?.address ?? null));
      setSelectedLocation((prev) =>
        prev.source === 'UNSET' && user?.address ? createUnsetLocation(user.address) : prev
      );
    },
    []
  );

  const verifyBuyerProfileSession = useCallback(async () => {
    const apiUrl = resolveBuyerApiUrl();
    if (!hydratedToken) {
      return hydrateBuyerSession({ apiUrl });
    }
    await fetch(`${apiUrl}/api/v1/auth/me`, {
      method: 'GET',
      headers: buildBuyerAuthHeaders(hydratedToken)
    }).catch(() => null);
    return hydrateBuyerSession({ apiUrl });
  }, [hydratedToken]);

  const hasSpatialCoords = isValidCoordinatePair(
    selectedLocation.latitude,
    selectedLocation.longitude
  );

  const effectiveStoreQuery = (() => {
    const explicit = appliedSearch.trim();
    if (explicit) return explicit;
    if (!hasSpatialCoords && filterByLocationText && selectedLocation.searchToken) {
      return selectedLocation.searchToken;
    }
    return undefined;
  })();

  useEffect(() => {
    let cancelled = false;
    setStoresLoading(true);
    setStoresError(null);

    fetchPublicEligibleStores({
      category: selectedCategory,
      productId: selectedProductFilter?.id,
      q: effectiveStoreQuery,
      lat: hasSpatialCoords ? selectedLocation.latitude : null,
      lng: hasSpatialCoords ? selectedLocation.longitude : null,
      radiusKm: hasSpatialCoords ? selectedRadiusKm : null,
      limit: STORES_PAGE_LIMIT,
      offset: storesOffset
    }).then((res) => {
      if (cancelled) return;
      if (!res.ok || !res.data) {
        setStores([]);
        setTotalStores(0);
        setDiscoveryMeta(null);
        setStoresError(res.error || 'Unable to load neighborhood stores right now.');
      } else {
        setStores(res.data.stores || []);
        setTotalStores(Number(res.data.totalCount ?? 0));
        setDiscoveryMeta(res.data.discovery ?? null);
      }
      setStoresLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [
    selectedCategory,
    selectedProductFilter,
    effectiveStoreQuery,
    hasSpatialCoords,
    selectedLocation.id,
    selectedLocation.latitude,
    selectedLocation.longitude,
    selectedRadiusKm,
    storesOffset,
    retryTick
  ]);

  useEffect(() => {
    let cancelled = false;
    setProductsLoading(true);
    setProductsError(null);

    fetchPublicGlobalProducts({
      category: selectedCategory,
      q: appliedSearch.trim() || undefined,
      limit: PRODUCTS_PAGE_LIMIT,
      offset: productsOffset
    }).then((res) => {
      if (cancelled) return;
      if (!res.ok || !res.data) {
        setGlobalProducts([]);
        setTotalProducts(0);
        setProductsError(res.error || 'Unable to load catalogue items right now.');
      } else {
        const list = res.data.products || [];
        setGlobalProducts(list);
        setTotalProducts(
          typeof res.data.totalCount === 'number' ? res.data.totalCount : list.length
        );
      }
      setProductsLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [selectedCategory, appliedSearch, productsOffset, retryTick]);

  const handleSelectLocation = (
    next: BuyerSelectedLocation,
    nextSaved?: BuyerSavedAddress[]
  ) => {
    setSelectedLocation(next);
    saveSelectedBuyerLocation(next);
    if (nextSaved) {
      setSavedAddresses(nextSaved);
    }
    if (!next.searchToken) {
      setFilterByLocationText(false);
    }
    setStoresOffset(0);
  };

  const handleSelectCategory = (categoryValue: string) => {
    setSelectedCategory(categoryValue);
    setStoresOffset(0);
    setProductsOffset(0);
  };

  const handleApplySearch = (nextSearch: string) => {
    setSearchInput(nextSearch);
    setAppliedSearch(nextSearch);
    setStoresOffset(0);
    setProductsOffset(0);
  };

  const coverageNotice = buildStoreCoverageNotice({
    selectedLocation,
    filterByLocationText,
    totalStores,
    discovery: discoveryMeta
  });

  const storeCurrentPage = Math.floor(storesOffset / STORES_PAGE_LIMIT) + 1;
  const storeTotalPages = Math.max(1, Math.ceil(totalStores / STORES_PAGE_LIMIT));

  const productCurrentPage = Math.floor(productsOffset / PRODUCTS_PAGE_LIMIT) + 1;
  const productTotalPages = Math.max(1, Math.ceil(totalProducts / PRODUCTS_PAGE_LIMIT));

  return (
    <BuyerMarketplaceShell
      locationLabel={
        selectedLocation.source === 'UNSET' ? 'All neighborhoods' : selectedLocation.label
      }
      onOpenLocationPicker={() => setOpenLocationModalTick(true)}
      searchValue={searchInput}
      onSearchChange={(val) => {
        setSearchInput(val);
        if (!val.trim()) {
          setAppliedSearch('');
          setStoresOffset(0);
          setProductsOffset(0);
        }
      }}
      onSearchSubmit={(val) => handleApplySearch(val)}
      onUserHydrated={handleUserHydrated}
    >
      <div className="w-full max-w-7xl mx-auto px-4 sm:px-6 py-6 sm:py-8 flex flex-col gap-7">
        {/* Welcoming Storefront Heading */}
        <section className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
          <div className="max-w-2xl">
            <h1 className="font-display text-2xl sm:text-3xl font-bold text-on-surface tracking-tight">
              {hydratedUser
                ? `Fresh groceries for ${hydratedUser.fullName.split(' ')[0] || 'you'}`
                : 'Fresh groceries from stores near you'}
            </h1>
            <p className="text-sm sm:text-base text-on-surface-variant mt-1.5">
              Compare prices from open neighborhood kirana shops, pick pack sizes, and order cleanly.
            </p>
          </div>
          {hydratedUser && (
            <button
              type="button"
              onClick={() => void verifyBuyerProfileSession()}
              className="self-start sm:self-auto min-h-[38px] px-3 py-1.5 rounded-lg bg-surface-container-low hover:bg-surface-container border border-outline-variant text-xs font-medium text-on-surface-variant inline-flex items-center gap-1.5"
            >
              <RefreshCw className="w-3.5 h-3.5 text-primary" aria-hidden="true" />
              <span>Signed in as {hydratedUser.fullName.split(' ')[0] || 'Buyer'}</span>
            </button>
          )}
        </section>

        {/* Compact Location Selector Strip + Modal */}
        <BuyerLocationBar
          selectedLocation={selectedLocation}
          savedAddresses={savedAddresses}
          profileAddress={hydratedUser?.address ?? null}
          filterByLocationText={filterByLocationText}
          selectedRadiusKm={selectedRadiusKm}
          coverageNotice={coverageNotice}
          externalOpen={openLocationModalTick}
          onExternalOpenHandled={() => setOpenLocationModalTick(false)}
          onSelectLocation={handleSelectLocation}
          onToggleFilterByLocation={(enabled) => {
            setFilterByLocationText(enabled);
            setStoresOffset(0);
          }}
          onSelectRadiusKm={(radius) => {
            setSelectedRadiusKm(radius);
            const nextLoc = { ...selectedLocation, preferredRadiusKm: radius };
            setSelectedLocation(nextLoc);
            if (nextLoc.source !== 'UNSET') {
              saveSelectedBuyerLocation(nextLoc);
            }
            setStoresOffset(0);
          }}
        />

        {/* Category Filter Strip */}
        <section aria-label="Grocery categories" className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-display text-base font-bold text-on-surface">
              Shop by category
            </h2>
            {selectedProductFilter && (
              <div className="inline-flex items-center gap-2 px-3 py-1 rounded-lg bg-primary/10 border border-primary/30 text-xs font-semibold text-primary">
                <span>Filtered by: {selectedProductFilter.name}</span>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedProductFilter(null);
                    setStoresOffset(0);
                  }}
                  aria-label="Clear product filter"
                  className="hover:opacity-75 font-bold"
                >
                  ×
                </button>
              </div>
            )}
          </div>

          <div className="flex items-center gap-2 overflow-x-auto pb-1 lg:flex-wrap lg:overflow-visible scrollbar-none">
            {BUYER_GROCERY_CATEGORIES.map((cat) => {
              const active = selectedCategory === cat.value;
              return (
                <button
                  key={cat.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => handleSelectCategory(cat.value)}
                  className={`shrink-0 min-h-[40px] px-4 py-2 rounded-lg text-sm font-medium transition-colors border ${active
                    ? 'bg-primary text-on-primary border-primary font-semibold'
                    : 'bg-surface-container-lowest text-on-surface-variant border-outline-variant hover:bg-surface-container-low hover:text-on-surface'
                    }`}
                >
                  {cat.label}
                </button>
              );
            })}
          </div>
        </section>

        {/* Nearby Open Stores */}
        <section className="flex flex-col gap-4">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h2 className="font-display text-xl font-bold text-on-surface">
                Neighborhood stores
              </h2>
              <p className="text-sm text-on-surface-variant mt-0.5">
                {storesLoading
                  ? 'Finding open stores...'
                  : `${totalStores} ${totalStores === 1 ? 'store' : 'stores'} open now`}
                {discoveryMeta?.mode === 'SPATIAL' && discoveryMeta.appliedRadiusKm
                  ? ` within ${discoveryMeta.appliedRadiusKm} km`
                  : ''}
                {effectiveStoreQuery ? ` matching "${effectiveStoreQuery}"` : ''}
              </p>
            </div>

            {storeTotalPages > 1 && (
              <div className="flex items-center gap-2 text-sm">
                <button
                  type="button"
                  disabled={storesOffset === 0 || storesLoading}
                  onClick={() => setStoresOffset(Math.max(0, storesOffset - STORES_PAGE_LIMIT))}
                  className="min-h-[38px] px-3 py-1.5 rounded-lg bg-surface-container-lowest border border-outline-variant text-on-surface font-medium disabled:opacity-40"
                >
                  Previous
                </button>
                <span className="text-on-surface-variant tabular-nums">
                  {storeCurrentPage} / {storeTotalPages}
                </span>
                <button
                  type="button"
                  disabled={storesOffset + STORES_PAGE_LIMIT >= totalStores || storesLoading}
                  onClick={() => setStoresOffset(storesOffset + STORES_PAGE_LIMIT)}
                  className="min-h-[38px] px-3 py-1.5 rounded-lg bg-surface-container-lowest border border-outline-variant text-on-surface font-medium disabled:opacity-40"
                >
                  Next
                </button>
              </div>
            )}
          </div>

          {storesLoading ? (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
              {[1, 2, 3].map((n) => (
                <div
                  key={n}
                  className="h-64 rounded-xl bg-surface-container-lowest border border-outline-variant animate-pulse"
                />
              ))}
            </div>
          ) : storesError ? (
            <div
              role="alert"
              className="rounded-xl bg-error-container border border-error/30 p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
            >
              <div>
                <h3 className="font-display text-base font-bold text-on-error-container">
                  Could not load neighborhood stores
                </h3>
                <p className="text-sm text-on-error-container/90 mt-1">{storesError}</p>
              </div>
              <button
                type="button"
                onClick={() => setRetryTick((t) => t + 1)}
                className="min-h-[42px] px-4 py-2 rounded-lg bg-primary text-on-primary text-sm font-semibold shrink-0"
              >
                Retry
              </button>
            </div>
          ) : stores.length === 0 ? (
            <div className="rounded-xl bg-surface-container-lowest border border-outline-variant p-8 text-center flex flex-col items-center gap-3">
              <Store className="w-9 h-9 text-outline" aria-hidden="true" />
              <h3 className="font-display text-lg font-bold text-on-surface">
                No matching stores nearby
              </h3>
              <p className="text-sm text-on-surface-variant max-w-md">
                {discoveryMeta?.mode === 'SPATIAL'
                  ? `No open stores found within ${discoveryMeta.appliedRadiusKm} km of this location.`
                  : 'No open stores matched your selected category or search.'}
              </p>
              <div className="flex flex-wrap justify-center gap-2 mt-1">
                {discoveryMeta?.mode === 'SPATIAL' &&
                  discoveryMeta.appliedRadiusKm !== null &&
                  discoveryMeta.appliedRadiusKm < 5 && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedRadiusKm(5);
                        setStoresOffset(0);
                      }}
                      className="min-h-[40px] px-4 py-2 rounded-lg bg-primary text-on-primary text-sm font-semibold"
                    >
                      Expand to 5 km
                    </button>
                  )}
                {(hasSpatialCoords || filterByLocationText) && (
                  <button
                    type="button"
                    onClick={() => {
                      setFilterByLocationText(false);
                      setSelectedRadiusKm(null);
                      handleSelectLocation(createUnsetLocation(null));
                    }}
                    className="min-h-[40px] px-4 py-2 rounded-lg border border-outline-variant bg-surface-container-low text-sm font-medium text-on-surface"
                  >
                    Show all areas
                  </button>
                )}
                {(selectedCategory !== 'ALL' || appliedSearch || selectedProductFilter) && (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedCategory('ALL');
                      setSearchInput('');
                      setAppliedSearch('');
                      setSelectedProductFilter(null);
                      setStoresOffset(0);
                      setProductsOffset(0);
                    }}
                    className="min-h-[40px] px-4 py-2 rounded-lg border border-outline-variant bg-surface-container-low text-sm font-medium text-on-surface"
                  >
                    Clear filters
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
              {stores.map((store) => {
                const distanceLabel = formatStraightLineDistance(store.distance_meters);
                return (
                  <article
                    key={store.id}
                    className="bg-surface-container-lowest border border-outline-variant rounded-xl p-5 flex flex-col justify-between gap-4 hover:border-primary/50 transition-colors"
                  >
                    <div className="flex flex-col gap-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <h3 className="font-display text-lg font-bold text-on-surface truncate">
                            {store.business_name}
                          </h3>
                          <p className="text-sm text-on-surface-variant mt-0.5">
                            {store.category}
                            {distanceLabel ? ` — ${distanceLabel}` : ''}
                          </p>
                        </div>
                        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-secondary shrink-0 pt-1">
                          <span className="w-2 h-2 rounded-full bg-secondary" aria-hidden="true" />
                          Open
                        </span>
                      </div>

                      <div className="flex items-start gap-2 text-sm text-on-surface-variant">
                        <MapPin className="w-4 h-4 text-outline shrink-0 mt-0.5" aria-hidden="true" />
                        <span className="line-clamp-2">
                          {store.address}
                          {store.pincode ? `, ${store.pincode}` : ''}
                        </span>
                      </div>

                      {Array.isArray(store.sample_listings) && store.sample_listings.length > 0 && (
                        <div className="pt-3 border-t border-outline-variant/60 flex flex-col gap-2">
                          {store.sample_listings.slice(0, 3).map((item) => {
                            const avail = resolveBuyerAvailabilityMeta({
                              availabilityStatus: item.availability_status,
                              isAvailable: item.is_available
                            });
                            return (
                              <Link
                                key={item.id}
                                href={`/stores/${encodeURIComponent(store.id)}/products/${encodeURIComponent(item.id)}`}
                                className="flex items-center justify-between gap-3 text-sm hover:text-primary transition-colors"
                              >
                                <span className="truncate text-on-surface">
                                  {item.title}
                                  {item.variant_name ? ` (${item.variant_name})` : ''}
                                </span>
                                <span className="flex items-center gap-2 shrink-0 tabular-nums">
                                  <span className={`text-xs font-medium ${avail.textClass}`}>
                                    {avail.label === 'Available online' ? 'In stock' : avail.label}
                                  </span>
                                  <span className="font-semibold text-on-surface">
                                    {formatInrPrice(item.price)}
                                  </span>
                                </span>
                              </Link>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    <Link
                      href={`/stores/${encodeURIComponent(store.id)}`}
                      className="w-full min-h-[44px] px-4 py-2.5 rounded-xl bg-primary text-on-primary text-sm font-semibold text-center hover:opacity-95 transition-opacity inline-flex items-center justify-center"
                    >
                      Browse Store
                    </Link>
                  </article>
                );
              })}
            </div>
          )}
        </section>

        {/* Popular Products / Standardized Grocery Catalogue */}
        <section className="flex flex-col gap-4 pt-6 border-t border-outline-variant">
          <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
            <div>
              <h2 className="font-display text-xl font-bold text-on-surface">
                Compare prices across stores
              </h2>
              <p className="text-sm text-on-surface-variant mt-0.5">
                {productsLoading
                  ? 'Loading grocery catalogue...'
                  : `${totalProducts} ${totalProducts === 1 ? 'product' : 'products'} available for store price comparison`}
              </p>
            </div>

            {productTotalPages > 1 && (
              <div className="flex items-center gap-2 text-sm">
                <button
                  type="button"
                  disabled={productsOffset === 0 || productsLoading}
                  onClick={() =>
                    setProductsOffset(Math.max(0, productsOffset - PRODUCTS_PAGE_LIMIT))
                  }
                  className="min-h-[38px] px-3 py-1.5 rounded-lg bg-surface-container-lowest border border-outline-variant text-on-surface font-medium disabled:opacity-40"
                >
                  Previous
                </button>
                <span className="text-on-surface-variant tabular-nums">
                  {productCurrentPage} / {productTotalPages}
                </span>
                <button
                  type="button"
                  disabled={productsOffset + PRODUCTS_PAGE_LIMIT >= totalProducts || productsLoading}
                  onClick={() => setProductsOffset(productsOffset + PRODUCTS_PAGE_LIMIT)}
                  className="min-h-[38px] px-3 py-1.5 rounded-lg bg-surface-container-lowest border border-outline-variant text-on-surface font-medium disabled:opacity-40"
                >
                  Next
                </button>
              </div>
            )}
          </div>

          {productsLoading ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              {[1, 2, 3, 4].map((idx) => (
                <div
                  key={idx}
                  className="h-56 rounded-xl bg-surface-container-lowest border border-outline-variant animate-pulse"
                />
              ))}
            </div>
          ) : productsError ? (
            <p className="text-sm text-error">{productsError}</p>
          ) : globalProducts.length === 0 ? (
            <p className="text-sm text-on-surface-variant bg-surface-container-lowest border border-outline-variant rounded-xl p-5">
              No grocery products matched your active search or category filter.
            </p>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              {globalProducts.map((product) => {
                const variantCount = Array.isArray(product.variants) ? product.variants.length : 0;
                const firstVariantLabel =
                  variantCount > 0 ? product.variants[0]?.name : null;
                const matchedSampleImg = stores
                  .flatMap((s) => s.sample_listings || [])
                  .find((l) => l.catalogue_product_id === product.id && l.images?.[0])?.images?.[0] ?? null;
                return (
                  <article
                    key={product.id}
                    className="bg-surface-container-lowest border border-outline-variant rounded-xl p-4 flex flex-col justify-between gap-4 hover:border-primary/50 transition-colors"
                  >
                    <div className="flex flex-col gap-3">
                      <div className="flex items-start gap-3">
                        <div className="w-12 h-12 rounded-lg bg-surface-container-low border border-outline-variant/60 flex items-center justify-center overflow-hidden shrink-0">
                          <ProductImageWithFallback
                            src={matchedSampleImg}
                            alt={product.name}
                            fallbackIcon="shopping_basket"
                            iconClassName="text-xl text-primary"
                            className="w-full h-full object-cover"
                          />
                        </div>
                        <div className="min-w-0 flex-1">
                          <span className="text-xs font-medium text-on-surface-variant block">
                            {formatGroceryCategoryLabel(product.category)}
                          </span>
                          <h3 className="font-display text-base font-bold text-on-surface line-clamp-2 leading-snug mt-0.5">
                            {product.name}
                          </h3>
                        </div>
                      </div>
                      <p className="text-sm text-on-surface-variant">
                        {product.brand ? `${product.brand} — ` : ''}
                        {variantCount > 1
                          ? `${variantCount} pack sizes`
                          : firstVariantLabel || 'Standard pack'}
                      </p>
                    </div>

                    <div className="flex items-center gap-2 pt-2 border-t border-outline-variant/60">
                      <Link
                        href={`/products/${encodeURIComponent(product.id)}`}
                        className="flex-1 min-h-[40px] px-3 py-2 rounded-lg bg-primary text-on-primary text-sm font-semibold text-center hover:opacity-95 inline-flex items-center justify-center"
                      >
                        View prices
                      </Link>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedProductFilter({ id: product.id, name: product.name });
                          setStoresOffset(0);
                        }}
                        className="min-h-[40px] px-3 py-2 rounded-lg border border-outline-variant bg-surface-container-low hover:bg-surface-container text-sm font-medium text-on-surface"
                      >
                        Stores
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </BuyerMarketplaceShell>
  );
}
