import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { BuyerMarketplaceShell } from '../../../../components/grocery/BuyerMarketplaceShell';
import { BuyerProductComparisonPanel } from '../../../../components/grocery/BuyerProductComparisonPanel';
import { BuyerStoreSwitchModal } from '../../../../components/grocery/BuyerStoreSwitchModal';
import { ProductImageWithFallback } from '../../../../components/grocery/ProductImageWithFallback';
import {
  fetchPublicGlobalProductDetail,
  fetchPublicStoreListings,
  formatAttributeEntries,
  formatGroceryCategoryLabel,
  formatInrPrice,
  groupStoreSpecificProductListings,
  PublicGlobalProduct,
  PublicStoreHeader,
  PublicStoreListing,
  resolveBuyerAvailabilityMeta,
  resolveListingSourceType
} from '../../../../utils/buyerCatalogue';
import {
  BuyerCart,
  emitBuyerRequireAuth,
  fetchActiveBuyerCart,
  upsertBuyerCartItem
} from '../../../../utils/buyerCartOrders';
import { readSelectedBuyerLocation } from '../../../../utils/buyerLocation';
import { AuthenticatedBuyerUser } from '../../../../utils/buyerSession';

export default function BuyerStoreProductDetailPage() {
  const router = useRouter();
  const storeId = typeof router.query.storeId === 'string' ? router.query.storeId : '';
  const listingId = typeof router.query.listingId === 'string' ? router.query.listingId : '';

  const [locationLabel, setLocationLabel] = useState<string>('All Covered Stores');
  const [storeHeader, setStoreHeader] = useState<PublicStoreHeader | null>(null);
  const [storeListings, setStoreListings] = useState<PublicStoreListing[]>([]);
  const [globalProduct, setGlobalProduct] = useState<PublicGlobalProduct | null>(null);
  const [selectedGlobalVariantId, setSelectedGlobalVariantId] = useState<string | null>(null);
  const [selectedStoreListingId, setSelectedStoreListingId] = useState<string>(listingId);

  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState<number>(0);

  const [buyerUser, setBuyerUser] = useState<AuthenticatedBuyerUser | null>(null);
  const [buyerToken, setBuyerToken] = useState<string | null>(null);
  const [activeCart, setActiveCart] = useState<BuyerCart | null>(null);
  const [selectedQty, setSelectedQty] = useState<number>(1);
  const [cartSubmitting, setCartSubmitting] = useState<boolean>(false);
  const [cartMessage, setCartMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [switchConflict, setSwitchConflict] = useState<{
    currentStoreName: string;
    currentItemCount: number;
  } | null>(null);

  const refreshCart = useCallback(async (tok?: string | null) => {
    const activeTok = tok !== undefined ? tok : buyerToken;
    if (!activeTok) {
      setActiveCart(null);
      return;
    }
    const res = await fetchActiveBuyerCart({ tokenOverride: activeTok });
    if (res.ok && res.data?.cart) {
      setActiveCart(res.data.cart);
    } else if (res.unauthorized) {
      setActiveCart(null);
    }
  }, [buyerToken]);

  const handleUserHydrated = useCallback(
    (user: AuthenticatedBuyerUser | null, token: string | null) => {
      setBuyerUser(user);
      setBuyerToken(token);
      void refreshCart(token);
    },
    [refreshCart]
  );

  useEffect(() => {
    const loc = readSelectedBuyerLocation(null);
    if (loc.source !== 'UNSET') {
      setLocationLabel(loc.label);
    }
  }, []);

  useEffect(() => {
    if (!router.isReady || !storeId || !listingId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setGlobalProduct(null);
    setSelectedGlobalVariantId(null);
    setSelectedStoreListingId(listingId);
    setSelectedQty(1);
    setCartMessage(null);
    setSwitchConflict(null);

    fetchPublicStoreListings({ storeId, limit: 100, offset: 0 }).then(async (res) => {
      if (cancelled) return;
      if (!res.ok || !res.data) {
        setStoreHeader(null);
        setStoreListings([]);
        setError(res.error || 'Unable to load product details.');
        setLoading(false);
        return;
      }

      const listings = res.data.listings || [];
      setStoreHeader(res.data.store ?? null);
      setStoreListings(listings);

      const initialListing = listings.find((l) => l.id === listingId) || null;
      if (initialListing?.catalogue_product_id) {
        setSelectedGlobalVariantId(initialListing.catalogue_variant_id ?? null);
        const globalRes = await fetchPublicGlobalProductDetail({
          productId: initialListing.catalogue_product_id
        });
        if (!cancelled && globalRes.ok && globalRes.data) {
          setGlobalProduct(globalRes.data.product);
        }
      }

      if (!cancelled) {
        setLoading(false);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [router.isReady, storeId, listingId, retryTick]);

  const initialListing = useMemo(
    () => storeListings.find((l) => l.id === listingId) || null,
    [storeListings, listingId]
  );

  const sourceType = initialListing ? resolveListingSourceType(initialListing) : null;

  // Store-specific variants in this same store only
  const storeSpecificVariantListings = useMemo(() => {
    if (!initialListing || sourceType !== 'STORE_SPECIFIC') return [];
    return groupStoreSpecificProductListings(storeListings, initialListing);
  }, [storeListings, initialListing, sourceType]);

  // Active displayed listing for selected variant within THIS store
  const activeStoreListing: PublicStoreListing | null = useMemo(() => {
    if (!initialListing) return null;
    if (sourceType === 'GLOBAL') {
      return (
        storeListings.find(
          (l) =>
            l.catalogue_product_id === initialListing.catalogue_product_id &&
            (l.catalogue_variant_id ?? null) === (selectedGlobalVariantId ?? null)
        ) || null
      );
    }
    return (
      storeSpecificVariantListings.find((l) => l.id === selectedStoreListingId) ||
      initialListing
    );
  }, [
    initialListing,
    sourceType,
    storeListings,
    selectedGlobalVariantId,
    storeSpecificVariantListings,
    selectedStoreListingId
  ]);

  const selectedGlobalVariant = useMemo(() => {
    if (!globalProduct || !selectedGlobalVariantId) return null;
    return globalProduct.variants.find((v) => v.id === selectedGlobalVariantId) || null;
  }, [globalProduct, selectedGlobalVariantId]);

  const displayImages = useMemo(() => {
    const imgs = [
      ...(activeStoreListing?.images || []),
      ...(activeStoreListing?.product_images || []),
      ...(activeStoreListing?.global_image_url ? [activeStoreListing.global_image_url] : []),
      ...(globalProduct?.image_url ? [globalProduct.image_url] : [])
    ].filter((u, idx, arr) => typeof u === 'string' && u.trim() && arr.indexOf(u) === idx);
    return imgs;
  }, [activeStoreListing, globalProduct?.image_url]);

  const displayAttributes = useMemo(() => {
    const raw =
      (selectedGlobalVariant?.attributes &&
        Object.keys(selectedGlobalVariant.attributes).length > 0
        ? selectedGlobalVariant.attributes
        : null) ||
      activeStoreListing?.attributes ||
      globalProduct?.attributes ||
      {};
    return formatAttributeEntries(raw);
  }, [selectedGlobalVariant, activeStoreListing, globalProduct]);

  const activeAvailabilityMeta = useMemo(
    () =>
      resolveBuyerAvailabilityMeta({
        availabilityStatus: activeStoreListing?.availability_status ?? null,
        isAvailable: activeStoreListing?.is_available ?? null,
        storeUnavailableReason: storeHeader?.unavailable_reason ?? null,
        notListed: !activeStoreListing
      }),
    [activeStoreListing, storeHeader?.unavailable_reason]
  );

  return (
    <BuyerMarketplaceShell
      title={
        activeStoreListing
          ? `${activeStoreListing.title} · ${storeHeader?.business_name || 'StreetVerse Store'}`
          : 'Product Details — StreetVerse Grocery'
      }
      locationLabel={locationLabel}
      onUserHydrated={handleUserHydrated}
    >
      <div className="w-full max-w-6xl mx-auto px-margin-mobile lg:px-margin py-space-lg flex flex-col gap-space-lg">
        {/* Back Navigation */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-semibold">
          <Link
            href={`/stores/${encodeURIComponent(storeId)}`}
            className="inline-flex items-center gap-1.5 text-primary hover:underline"
          >
            <span className="material-symbols-outlined text-base">arrow_back</span>
            <span>Back to {storeHeader?.business_name || 'Storefront'}</span>
          </Link>
          <Link href="/" className="text-on-surface-variant hover:text-on-surface">
            All Grocery Stores
          </Link>
        </div>

        {loading ? (
          <div className="h-96 rounded-2xl bg-surface-container-lowest border border-surface-container animate-pulse" />
        ) : error ? (
          <div
            role="alert"
            className="rounded-2xl bg-red-500/10 border border-red-500/30 p-space-lg flex items-center justify-between gap-4"
          >
            <span className="text-sm text-red-700 dark:text-red-300">{error}</span>
            <button
              type="button"
              onClick={() => setRetryTick((t) => t + 1)}
              className="px-4 py-2 rounded-xl bg-primary text-on-primary text-xs font-semibold"
            >
              Retry
            </button>
          </div>
        ) : !initialListing ? (
          <div className="rounded-2xl bg-surface-container-lowest border border-surface-container p-space-xl text-center flex flex-col items-center gap-3">
            <span className="material-symbols-outlined text-4xl text-outline">search_off</span>
            <h1 className="font-headline-sm text-headline-sm font-bold text-on-surface">
              Listing Not Available at This Store
            </h1>
            <p className="text-sm text-on-surface-variant max-w-md">
              {storeHeader?.unavailable_reason === 'STORE_CLOSED'
                ? `${storeHeader.business_name} is currently closed, so its product listings are hidden.`
                : 'This grocery listing is no longer active or available in this storefront.'}
            </p>
            <Link
              href={`/stores/${encodeURIComponent(storeId)}`}
              className="px-4 py-2 rounded-xl bg-primary text-on-primary text-xs font-semibold"
            >
              Return to Storefront
            </Link>
          </div>
        ) : (
          <>
            <section className="bg-surface-container-lowest border border-surface-container rounded-2xl p-space-md sm:p-space-lg grid grid-cols-1 lg:grid-cols-12 gap-space-lg shadow-xs">
              {/* Images */}
              <div className="lg:col-span-5 min-w-0 flex flex-col gap-space-sm">
                <div className="aspect-square rounded-2xl bg-surface-container-low border border-surface-container overflow-hidden flex items-center justify-center">
                  <ProductImageWithFallback
                    src={displayImages[0]}
                    alt={activeStoreListing?.title || initialListing.title}
                    fallbackIcon="grocery"
                    fallbackLabel={formatGroceryCategoryLabel(initialListing.category)}
                    iconClassName="text-6xl"
                  />
                </div>
                {displayImages.length > 1 && (
                  <div className="grid grid-cols-4 gap-2">
                    {displayImages.slice(0, 4).map((url, idx) => (
                      <div
                        key={url + idx}
                        className="aspect-square rounded-xl overflow-hidden border border-surface-container bg-surface-container-low flex items-center justify-center"
                      >
                        <ProductImageWithFallback
                          src={url}
                          alt={`${initialListing.title} view ${idx + 1}`}
                          fallbackIcon="grocery"
                          iconClassName="text-xl"
                        />
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Specifications, Variant Selector & Store-Specific Price */}
              <div className="lg:col-span-7 min-w-0 flex flex-col gap-space-md">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold ${sourceType === 'GLOBAL'
                      ? 'bg-primary text-on-primary'
                      : 'bg-secondary text-on-secondary'
                      }`}
                  >
                    {sourceType === 'GLOBAL' ? 'Standardized Global Product' : 'Store-Specific Product'}
                  </span>
                  <span className="px-2.5 py-0.5 rounded-full bg-surface-container text-[11px] font-semibold text-on-surface-variant">
                    {formatGroceryCategoryLabel(
                      globalProduct?.category || initialListing.category
                    )}
                  </span>
                </div>

                <div>
                  {(globalProduct?.brand || initialListing.brand) && (
                    <p className="text-xs font-semibold text-secondary">
                      {globalProduct?.brand || initialListing.brand}
                    </p>
                  )}
                  <h1 className="font-headline-lg text-headline-lg font-bold text-on-surface mt-0.5">
                    {activeStoreListing?.title || initialListing.title}
                  </h1>
                  <p className="text-xs text-on-surface-variant mt-1">
                    Catalogue Product: {globalProduct?.name || initialListing.product_name}
                  </p>
                </div>

                {/* Store Context Price Box (Strictly Scoped to This Store & Selected Variant) */}
                <div className="rounded-2xl bg-surface-container-low border border-surface-container p-space-md flex flex-col sm:flex-row sm:items-center justify-between gap-space-sm">
                  <div>
                    <p className="text-xs text-outline font-medium">
                      Store Price at{' '}
                      <span className="font-semibold text-on-surface">
                        {storeHeader?.business_name || 'Selected Store'}
                      </span>
                    </p>
                    <div className="flex flex-wrap items-center gap-2 mt-1">
                      <span className="font-headline-lg text-headline-lg font-bold text-on-surface">
                        {activeStoreListing
                          ? formatInrPrice(activeStoreListing.price)
                          : 'Not Listed'}
                      </span>
                      <span
                        className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-bold ${activeAvailabilityMeta.badgeClass}`}
                      >
                        <span className={`w-1.5 h-1.5 rounded-full ${activeAvailabilityMeta.dotClass}`} />
                        <span>{activeAvailabilityMeta.label}</span>
                      </span>
                    </div>
                    <p className="text-[11px] text-on-surface-variant mt-1">
                      {activeAvailabilityMeta.helperText}
                    </p>
                  </div>
                  <div className="text-xs text-on-surface-variant sm:text-right max-w-xs">
                    <p className="font-semibold text-on-surface">Informational Snapshot Only</p>
                    <p>Stock is not reserved before checkout and availability may change.</p>
                  </div>
                </div>

                {/* Add to Cart / Quantity Controls */}
                {(() => {
                  const canAdd = Boolean(
                    activeStoreListing &&
                    storeHeader?.eligible &&
                    activeStoreListing.is_available &&
                    activeStoreListing.availability_status === 'AVAILABLE'
                  );
                  const existingInCart =
                    activeStoreListing && activeCart?.storeId === storeId
                      ? activeCart.items.find((ci) => ci.listingId === activeStoreListing.id)
                      : undefined;

                  const submitAddToCart = async (replaceCart = false) => {
                    if (!activeStoreListing) return;
                    if (!buyerUser || !buyerToken) {
                      emitBuyerRequireAuth('Sign in as a Buyer to add items to your cart and place orders.');
                      return;
                    }
                    setCartMessage(null);
                    setCartSubmitting(true);
                    const res = await upsertBuyerCartItem({
                      storeId,
                      listingId: activeStoreListing.id,
                      quantity: selectedQty,
                      replaceCart,
                      tokenOverride: buyerToken
                    });
                    setCartSubmitting(false);

                    if (res.unauthorized) {
                      emitBuyerRequireAuth(res.error);
                      return;
                    }
                    if (!res.ok) {
                      if (res.code === 'CART_MERCHANT_MISMATCH' && !replaceCart) {
                        const details = res.details || {};
                        setSwitchConflict({
                          currentStoreName:
                            typeof details.currentStoreName === 'string' && details.currentStoreName
                              ? details.currentStoreName
                              : activeCart?.storeName || 'another store',
                          currentItemCount:
                            typeof details.currentItemCount === 'number'
                              ? details.currentItemCount
                              : activeCart?.itemCount || 1
                        });
                        return;
                      }
                      setCartMessage({
                        type: 'error',
                        text: res.error || 'Could not add item to cart.'
                      });
                      return;
                    }
                    setSwitchConflict(null);
                    setCartMessage({
                      type: 'success',
                      text: `Saved ${selectedQty} × ${activeStoreListing.title} to your cart.`
                    });
                    await refreshCart(buyerToken);
                  };

                  return (
                    <div className="rounded-2xl bg-surface-container-low border border-surface-container p-space-md flex flex-col gap-3">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-semibold text-on-surface-variant">
                            Quantity
                          </span>
                          <div className="inline-flex items-center rounded-xl border border-surface-container bg-surface-container-lowest overflow-hidden">
                            <button
                              type="button"
                              disabled={cartSubmitting || selectedQty <= 1}
                              aria-label="Decrease quantity"
                              onClick={() => setSelectedQty((q) => Math.max(1, q - 1))}
                              className="px-3 py-1.5 text-sm font-bold text-on-surface hover:bg-surface-container disabled:opacity-40"
                            >
                              −
                            </button>
                            <span
                              data-testid="product-detail-qty"
                              className="px-3 py-1.5 text-sm font-bold text-on-surface min-w-[2.5rem] text-center"
                            >
                              {selectedQty}
                            </span>
                            <button
                              type="button"
                              disabled={cartSubmitting || selectedQty >= 100}
                              aria-label="Increase quantity"
                              onClick={() => setSelectedQty((q) => Math.min(100, q + 1))}
                              className="px-3 py-1.5 text-sm font-bold text-on-surface hover:bg-surface-container disabled:opacity-40"
                            >
                              +
                            </button>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            disabled={!canAdd || cartSubmitting}
                            onClick={() => void submitAddToCart(false)}
                            className="px-4 sm:px-5 py-2.5 rounded-xl bg-primary text-on-primary text-xs font-bold hover:opacity-95 transition-opacity disabled:opacity-40 inline-flex items-center gap-2 max-w-full"
                          >
                            <span className="material-symbols-outlined text-base w-4 overflow-hidden text-center shrink-0">add_shopping_cart</span>
                            <span>
                              {cartSubmitting
                                ? 'Updating Cart...'
                                : !canAdd
                                  ? activeAvailabilityMeta.label
                                  : existingInCart
                                    ? `Update Cart (${existingInCart.quantity} currently)`
                                    : 'Add to Cart'}
                            </span>
                          </button>

                          {existingInCart && (
                            <Link
                              href="/cart"
                              className="px-4 py-2.5 rounded-xl bg-surface-container-lowest border border-outline-variant text-xs font-semibold text-on-surface hover:bg-surface-container"
                            >
                              View Cart
                            </Link>
                          )}
                        </div>
                      </div>

                      {cartMessage && (
                        <div
                          role={cartMessage.type === 'error' ? 'alert' : 'status'}
                          className={`rounded-xl px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2 ${cartMessage.type === 'error'
                            ? 'bg-red-500/10 border border-red-500/30 text-red-700 dark:text-red-300'
                            : 'bg-emerald-500/10 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                            }`}
                        >
                          <span>{cartMessage.text}</span>
                          {cartMessage.type === 'success' && (
                            <Link href="/cart" className="font-bold underline">
                              Go to Cart &amp; Checkout
                            </Link>
                          )}
                        </div>
                      )}

                      <BuyerStoreSwitchModal
                        open={Boolean(switchConflict)}
                        currentStoreName={switchConflict?.currentStoreName || 'Another Store'}
                        currentItemCount={switchConflict?.currentItemCount || 0}
                        targetStoreName={storeHeader?.business_name || 'This Store'}
                        pendingItemTitle={activeStoreListing?.title || initialListing.title}
                        replacing={cartSubmitting}
                        onKeepExisting={() => setSwitchConflict(null)}
                        onConfirmReplace={() => void submitAddToCart(true)}
                      />
                    </div>
                  );
                })()}

                {/* Variant Selector */}
                {sourceType === 'GLOBAL' && globalProduct && globalProduct.variants.length > 0 && (
                  <div className="flex flex-col gap-2">
                    <label className="text-xs font-semibold text-on-surface-variant">
                      Select Pack Size / Variant
                    </label>
                    <div className="flex flex-wrap gap-2">
                      {globalProduct.variants.map((variant) => {
                        const selected = selectedGlobalVariantId === variant.id;
                        const listedHere = storeListings.find(
                          (l) =>
                            l.catalogue_product_id === globalProduct.id &&
                            l.catalogue_variant_id === variant.id
                        );
                        return (
                          <button
                            key={variant.id}
                            type="button"
                            onClick={() => setSelectedGlobalVariantId(variant.id)}
                            className={`px-3 py-2 rounded-xl border text-xs font-semibold text-left transition-all ${selected
                              ? 'bg-primary text-on-primary border-primary shadow-xs'
                              : 'bg-surface-container-low text-on-surface border-outline-variant hover:border-primary/40'
                              }`}
                          >
                            <div>{variant.name}</div>
                            <div
                              className={`text-xs mt-0.5 ${selected ? 'text-on-primary/90' : 'text-on-surface-variant'
                                }`}
                            >
                              {listedHere
                                ? `${formatInrPrice(listedHere.price)} · ${resolveBuyerAvailabilityMeta({
                                  availabilityStatus: listedHere.availability_status,
                                  isAvailable: listedHere.is_available
                                }).label
                                }`
                                : 'Not listed at this store'}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {sourceType === 'STORE_SPECIFIC' && storeSpecificVariantListings.length > 1 && (
                  <div className="flex flex-col gap-2">
                    <label className="text-xs font-semibold text-on-surface-variant">
                      Select Store Option
                    </label>
                    <div className="flex flex-wrap gap-2">
                      {storeSpecificVariantListings.map((variantListing) => {
                        const selected =
                          (activeStoreListing?.id || initialListing.id) === variantListing.id;
                        return (
                          <button
                            key={variantListing.id}
                            type="button"
                            onClick={() => setSelectedStoreListingId(variantListing.id)}
                            className={`px-3 py-2 rounded-xl border text-xs font-semibold text-left transition-all ${selected
                              ? 'bg-secondary text-on-secondary border-secondary shadow-xs'
                              : 'bg-surface-container-low text-on-surface border-outline-variant hover:border-secondary/40'
                              }`}
                          >
                            <div>{variantListing.variant_name || variantListing.title}</div>
                            <div
                              className={`text-xs mt-0.5 ${selected ? 'text-on-secondary/90' : 'text-on-surface-variant'
                                }`}
                            >
                              {`${formatInrPrice(variantListing.price)} · ${resolveBuyerAvailabilityMeta({
                                availabilityStatus: variantListing.availability_status,
                                isAvailable: variantListing.is_available
                              }).label
                                }`}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Description */}
                {(activeStoreListing?.description_override ||
                  globalProduct?.description ||
                  initialListing.product_description) && (
                    <div className="flex flex-col gap-1">
                      <h2 className="text-xs font-semibold text-on-surface-variant">
                        Product Description
                      </h2>
                      {activeStoreListing?.description_override && (
                        <p className="text-sm text-on-surface leading-relaxed">
                          {activeStoreListing.description_override}
                        </p>
                      )}
                      {(globalProduct?.description || initialListing.product_description) && (
                        <p className="text-xs text-on-surface-variant leading-relaxed">
                          {globalProduct?.description || initialListing.product_description}
                        </p>
                      )}
                    </div>
                  )}

                {/* Category Attributes */}
                {displayAttributes.length > 0 && (
                  <div className="flex flex-col gap-2">
                    <h2 className="text-xs font-semibold text-on-surface-variant">
                      Specifications
                    </h2>
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                      {displayAttributes.map((attr) => (
                        <div
                          key={attr.key}
                          className="rounded-xl bg-surface-container-low px-space-sm py-space-xs border border-outline-variant"
                        >
                          <p className="text-xs text-on-surface-variant">
                            {attr.label}
                          </p>
                          <p className="text-xs font-bold text-on-surface mt-0.5">{attr.value}</p>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {sourceType === 'STORE_SPECIFIC' && (
                  <div className="rounded-xl bg-surface-container-low border border-surface-container px-space-sm py-space-xs text-xs text-on-surface-variant">
                    This is a merchant-created product offered exclusively under{' '}
                    <span className="font-semibold text-on-surface">
                      {storeHeader?.business_name || 'this store'}
                    </span>
                    . Cross-store price comparison applies only to standardized global products.
                  </div>
                )}
              </div>
            </section>

            {/* Cross-Store Price Comparison ONLY for Global Products */}
            {sourceType === 'GLOBAL' && initialListing.catalogue_product_id && (
              <BuyerProductComparisonPanel
                catalogueProductId={initialListing.catalogue_product_id}
                catalogueVariantId={selectedGlobalVariantId}
                productName={globalProduct?.name || initialListing.product_name}
                variantLabel={
                  selectedGlobalVariant?.name ||
                  (selectedGlobalVariantId === initialListing.catalogue_variant_id
                    ? initialListing.variant_name
                    : null)
                }
                currentStoreId={storeId}
              />
            )}
          </>
        )}
      </div>
    </BuyerMarketplaceShell>
  );
}
