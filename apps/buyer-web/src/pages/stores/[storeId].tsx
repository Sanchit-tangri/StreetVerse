import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { BuyerMarketplaceShell } from '../../components/grocery/BuyerMarketplaceShell';
import { BuyerStoreSwitchModal } from '../../components/grocery/BuyerStoreSwitchModal';
import { ProductImageWithFallback } from '../../components/grocery/ProductImageWithFallback';
import {
  BUYER_GROCERY_CATEGORIES,
  fetchPublicStoreListings,
  formatAttributeEntries,
  formatGroceryCategoryLabel,
  formatInrPrice,
  PublicStoreHeader,
  PublicStoreListing,
  resolveBuyerAvailabilityMeta,
  resolveListingSourceType
} from '../../utils/buyerCatalogue';
import {
  BuyerCart,
  emitBuyerRequireAuth,
  fetchActiveBuyerCart,
  removeBuyerCartItem,
  upsertBuyerCartItem
} from '../../utils/buyerCartOrders';
import { readSelectedBuyerLocation } from '../../utils/buyerLocation';
import { connectDiscoverySocket } from '../../utils/discoveryRealtime';
import { AuthenticatedBuyerUser } from '../../utils/buyerSession';

const STOREFRONT_PAGE_LIMIT = 12;

export default function BuyerStorefrontPage() {
  const router = useRouter();
  const storeId = typeof router.query.storeId === 'string' ? router.query.storeId : '';

  const [locationLabel, setLocationLabel] = useState<string>('All Covered Stores');
  const [selectedCategory, setSelectedCategory] = useState<string>('ALL');
  const [searchInput, setSearchInput] = useState<string>('');
  const [appliedSearch, setAppliedSearch] = useState<string>('');
  const [offset, setOffset] = useState<number>(0);

  const [storeHeader, setStoreHeader] = useState<PublicStoreHeader | null>(null);
  const [listings, setListings] = useState<PublicStoreListing[]>([]);
  const [totalCount, setTotalCount] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState<number>(0);

  const [buyerUser, setBuyerUser] = useState<AuthenticatedBuyerUser | null>(null);
  const [buyerToken, setBuyerToken] = useState<string | null>(null);
  const [activeCart, setActiveCart] = useState<BuyerCart | null>(null);
  const [mutatingListingId, setMutatingListingId] = useState<string | null>(null);
  const [cartFeedback, setCartFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [switchConflict, setSwitchConflict] = useState<{
    listingId: string;
    listingTitle: string;
    quantity: number;
    currentStoreName: string;
    currentItemCount: number;
  } | null>(null);
  const [replacingCart, setReplacingCart] = useState(false);

  const refreshActiveCart = useCallback(async (tok?: string | null) => {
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
      void refreshActiveCart(token);
    },
    [refreshActiveCart]
  );

  const handleCartQuantityChange = async (
    item: PublicStoreListing,
    nextQty: number,
    replaceCart = false
  ) => {
    if (!buyerUser || !buyerToken) {
      emitBuyerRequireAuth('Sign in as a Buyer to add grocery items to your cart.');
      return;
    }
    setCartFeedback(null);
    setMutatingListingId(item.id);
    if (nextQty <= 0) {
      const delRes = await removeBuyerCartItem({
        storeId,
        listingId: item.id,
        tokenOverride: buyerToken
      });
      setMutatingListingId(null);
      if (delRes.unauthorized) {
        emitBuyerRequireAuth(delRes.error);
        return;
      }
      if (!delRes.ok) {
        setCartFeedback({ type: 'error', message: delRes.error || 'Could not remove item from cart.' });
        return;
      }
      await refreshActiveCart(buyerToken);
      return;
    }

    const res = await upsertBuyerCartItem({
      storeId,
      listingId: item.id,
      quantity: nextQty,
      replaceCart,
      tokenOverride: buyerToken
    });
    setMutatingListingId(null);

    if (res.unauthorized) {
      emitBuyerRequireAuth(res.error);
      return;
    }
    if (!res.ok) {
      if (res.code === 'CART_MERCHANT_MISMATCH' && !replaceCart) {
        const details = res.details || {};
        setSwitchConflict({
          listingId: item.id,
          listingTitle: item.title,
          quantity: nextQty,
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
      setCartFeedback({ type: 'error', message: res.error || 'Could not update cart item.' });
      return;
    }

    setSwitchConflict(null);
    setCartFeedback({
      type: 'success',
      message: `${item.title} (${nextQty}) updated in cart.`
    });
    await refreshActiveCart(buyerToken);
  };

  useEffect(() => {
    const loc = readSelectedBuyerLocation(null);
    if (loc.source !== 'UNSET') {
      setLocationLabel(loc.label);
    }
  }, []);

  useEffect(() => {
    setSelectedCategory('ALL');
    setSearchInput('');
    setAppliedSearch('');
    setOffset(0);
    setCartFeedback(null);
    setSwitchConflict(null);
    setStoreHeader(null);
    setListings([]);
    setTotalCount(0);
  }, [storeId]);

  useEffect(() => {
    if (!router.isReady || !storeId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);

    fetchPublicStoreListings({
      storeId,
      category: selectedCategory,
      q: appliedSearch.trim() || undefined,
      limit: STOREFRONT_PAGE_LIMIT,
      offset
    }).then((res) => {
      if (cancelled) return;
      if (!res.ok || !res.data) {
        setStoreHeader(null);
        setListings([]);
        setTotalCount(0);
        setError(res.error || 'Unable to load storefront listings.');
      } else {
        setStoreHeader(res.data.store ?? null);
        const rows = res.data.listings || [];
        setListings(rows);
        setTotalCount(
          typeof res.data.totalCount === 'number' ? res.data.totalCount : rows.length
        );
      }
      setLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [router.isReady, storeId, selectedCategory, appliedSearch, offset, retryTick]);

  useEffect(() => {
    if (!router.isReady || !storeId) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const conn = connectDiscoverySocket({
      token: buyerToken,
      onConnectionStateChange: (_state, didReconnect) => {
        if (didReconnect) {
          setRetryTick((t) => t + 1);
        }
      },
      onMarketplaceUpdate: (event) => {
        if (event.storeId && event.storeId !== storeId) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          setRetryTick((t) => t + 1);
        }, 80);
      }
    });
    return () => {
      if (timer) clearTimeout(timer);
      conn.disconnect();
    };
  }, [router.isReady, storeId, buyerToken]);

  const currentPage = Math.floor(offset / STOREFRONT_PAGE_LIMIT) + 1;
  const totalPages = Math.max(1, Math.ceil(totalCount / STOREFRONT_PAGE_LIMIT));

  const renderUnavailableExplanation = () => {
    if (!storeHeader) {
      return {
        title: 'Storefront Not Found',
        detail: 'We could not find a matching store for this link.'
      };
    }
    if (storeHeader.unavailable_reason === 'STORE_CLOSED') {
      return {
        title: `${storeHeader.business_name} is Currently Closed`,
        detail:
          'Public grocery listings are hidden while a store is closed. Check back once the store reopens or browse other open stores.'
      };
    }
    if (storeHeader.unavailable_reason === 'NOT_APPROVED') {
      return {
        title: `${storeHeader.business_name} is Not Publicly Available`,
        detail:
          'This store does not currently meet public marketplace eligibility requirements.'
      };
    }
    return {
      title: 'No Matching Active Listings',
      detail: appliedSearch || selectedCategory !== 'ALL'
        ? 'Try clearing your category or search filters to view all active items from this store.'
        : 'This store is open and approved, but currently has no active available grocery listings.'
    };
  };

  return (
    <BuyerMarketplaceShell
      title={
        storeHeader
          ? `${storeHeader.business_name} — StreetVerse Storefront`
          : 'Storefront — StreetVerse Grocery'
      }
      locationLabel={locationLabel}
      onUserHydrated={handleUserHydrated}
      searchValue={searchInput}
      searchPlaceholder={`Search items inside ${storeHeader?.business_name || 'this store'}...`}
      onSearchChange={(val) => {
        setSearchInput(val);
        if (!val.trim()) {
          setAppliedSearch('');
          setOffset(0);
        }
      }}
      onSearchSubmit={(val) => {
        setSearchInput(val);
        setAppliedSearch(val);
        setOffset(0);
      }}
    >
      <div className="w-full max-w-7xl mx-auto px-margin-mobile lg:px-margin py-space-lg flex flex-col gap-space-lg">
        {/* Breadcrumb */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Link
            href="/"
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-primary hover:underline"
          >
            <span className="material-symbols-outlined text-base">arrow_back</span>
            <span>Back to Local Store Discovery</span>
          </Link>
          {activeCart && activeCart.storeId === storeId && activeCart.itemCount > 0 && (
            <Link
              href="/cart"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-primary text-on-primary text-xs font-semibold hover:opacity-95"
            >
              <span className="material-symbols-outlined text-base">shopping_cart</span>
              <span>View Store Cart ({activeCart.itemCount})</span>
            </Link>
          )}
        </div>

        {/* Different-Merchant Active Cart Banner */}
        {activeCart && activeCart.storeId && activeCart.storeId !== storeId && activeCart.itemCount > 0 && (
          <div
            role="status"
            className="rounded-2xl bg-amber-500/10 border border-amber-500/30 p-space-md flex flex-wrap items-center justify-between gap-3 text-xs"
          >
            <div className="flex items-start gap-2.5">
              <span className="material-symbols-outlined text-amber-500 text-lg shrink-0">
                shopping_bag
              </span>
              <div>
                <p className="font-bold text-on-surface">
                  You have {activeCart.itemCount} item{activeCart.itemCount === 1 ? '' : 's'} in your active cart at{' '}
                  {activeCart.storeName || 'another store'}
                </p>
                <p className="text-on-surface-variant mt-0.5">
                  StreetVerse keeps one store per cart. Adding an item here will ask for confirmation before replacing your existing cart.
                </p>
              </div>
            </div>
            <Link
              href="/cart"
              className="px-3 py-1.5 rounded-xl bg-surface-container-lowest border border-surface-container font-semibold text-on-surface hover:bg-surface-container"
            >
              Keep &amp; Open Cart
            </Link>
          </div>
        )}

        {cartFeedback && (
          <div
            role="status"
            className={`rounded-xl px-space-md py-space-xs text-xs flex items-center justify-between gap-2 ${
              cartFeedback.type === 'error'
                ? 'bg-red-500/10 border border-red-500/30 text-red-700 dark:text-red-300'
                : 'bg-emerald-500/10 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
            }`}
          >
            <span>{cartFeedback.message}</span>
            {cartFeedback.type === 'success' && (
              <Link href="/cart" className="font-bold underline shrink-0">
                Open Cart
              </Link>
            )}
          </div>
        )}

        {/* Store Header */}
        <section className="bg-surface-container-lowest border border-outline-variant rounded-2xl p-space-lg shadow-xs">
          {loading && !storeHeader ? (
            <div className="h-20 rounded-xl bg-surface-container animate-pulse" />
          ) : storeHeader ? (
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-space-md">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold ${
                      storeHeader.eligible
                        ? 'bg-secondary/15 text-secondary'
                        : 'bg-amber-500/15 text-amber-600 dark:text-amber-300'
                    }`}
                  >
                    {storeHeader.eligible
                      ? 'Open & Publicly Approved'
                      : storeHeader.unavailable_reason === 'STORE_CLOSED'
                        ? 'Store Currently Closed'
                        : 'Currently Unavailable'}
                  </span>
                  <span className="text-xs text-outline font-medium">{storeHeader.category}</span>
                </div>
                <h1 className="font-headline-lg text-headline-lg font-bold text-on-surface mt-1.5">
                  {storeHeader.business_name}
                </h1>
                <p className="text-sm text-on-surface-variant flex items-center gap-1.5 mt-1">
                  <span className="material-symbols-outlined text-base text-primary">location_on</span>
                  <span>
                    {storeHeader.address}
                    {storeHeader.pincode ? ` · ${storeHeader.pincode}` : ''}
                  </span>
                </p>
              </div>
              <div className="bg-surface-container-low rounded-xl px-space-md py-space-sm text-xs text-on-surface-variant max-w-sm">
                <p className="font-semibold text-on-surface">Availability Snapshot Notice</p>
                <p className="mt-0.5">
                  Status reflects a live storefront snapshot (not a reservation or guaranteed fulfilment).
                  Exact stock counts are never shown publicly.
                </p>
              </div>
            </div>
          ) : (
            <div className="text-sm text-on-surface-variant">
              Loading store details for storefront view.
            </div>
          )}
        </section>

        {/* Category Filters */}
        <section className="flex flex-col gap-space-sm">
          <div className="flex items-center gap-space-xs overflow-x-auto pb-1">
            {BUYER_GROCERY_CATEGORIES.map((cat) => {
              const active = selectedCategory === cat.value;
              return (
                <button
                  key={cat.value}
                  type="button"
                  onClick={() => {
                    setSelectedCategory(cat.value);
                    setOffset(0);
                  }}
                  className={`shrink-0 px-space-md py-space-xs rounded-full text-xs font-semibold border transition-colors ${
                    active
                      ? 'bg-primary text-on-primary border-primary'
                      : 'bg-surface-container-lowest text-on-surface-variant border-surface-container hover:bg-surface-container'
                  }`}
                >
                  {cat.label}
                </button>
              );
            })}
          </div>

          {totalPages > 1 && (
            <div className="flex items-center justify-end gap-2 text-xs">
              <button
                type="button"
                disabled={offset === 0 || loading}
                onClick={() => setOffset(Math.max(0, offset - STOREFRONT_PAGE_LIMIT))}
                className="px-3 py-1.5 rounded-lg bg-surface-container-lowest border border-surface-container font-semibold disabled:opacity-40"
              >
                Previous
              </button>
              <span className="text-on-surface-variant">
                Page {currentPage} of {totalPages}
              </span>
              <button
                type="button"
                disabled={offset + STOREFRONT_PAGE_LIMIT >= totalCount || loading}
                onClick={() => setOffset(offset + STOREFRONT_PAGE_LIMIT)}
                className="px-3 py-1.5 rounded-lg bg-surface-container-lowest border border-surface-container font-semibold disabled:opacity-40"
              >
                Next
              </button>
            </div>
          )}
        </section>

        {/* Listings Grid */}
        {loading ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-space-md">
            {[1, 2, 3, 4].map((idx) => (
              <div
                key={idx}
                className="h-72 rounded-2xl bg-surface-container-lowest border border-surface-container animate-pulse"
              />
            ))}
          </div>
        ) : error ? (
          <div
            role="alert"
            className="rounded-2xl bg-red-500/10 border border-red-500/30 p-space-lg flex items-center justify-between gap-4"
          >
            <div>
              <h2 className="font-headline-sm text-headline-sm font-bold text-on-surface">
                Unable to Load Storefront
              </h2>
              <p className="text-sm text-on-surface-variant mt-0.5">{error}</p>
            </div>
            <button
              type="button"
              onClick={() => setRetryTick((t) => t + 1)}
              className="px-4 py-2 rounded-xl bg-primary text-on-primary text-xs font-semibold"
            >
              Retry
            </button>
          </div>
        ) : listings.length === 0 ? (
          (() => {
            const msg = renderUnavailableExplanation();
            return (
              <div className="rounded-2xl bg-surface-container-lowest border border-surface-container p-space-xl text-center flex flex-col items-center gap-2">
                <span className="material-symbols-outlined text-4xl text-outline">inventory_2</span>
                <h2 className="font-headline-sm text-headline-sm font-bold text-on-surface">
                  {msg.title}
                </h2>
                <p className="text-sm text-on-surface-variant max-w-lg">{msg.detail}</p>
                <div className="flex flex-wrap gap-2 mt-2">
                  {(selectedCategory !== 'ALL' || appliedSearch) && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedCategory('ALL');
                        setSearchInput('');
                        setAppliedSearch('');
                        setOffset(0);
                      }}
                      className="px-4 py-2 rounded-xl bg-surface-container text-on-surface text-xs font-semibold"
                    >
                      Clear Store Filters
                    </button>
                  )}
                  <Link
                    href="/"
                    className="px-4 py-2 rounded-xl bg-primary text-on-primary text-xs font-semibold"
                  >
                    Explore Other Stores
                  </Link>
                </div>
              </div>
            );
          })()
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-space-md">
            {listings.map((item) => {
              const sourceType = resolveListingSourceType(item);
              const imageUrl =
                (Array.isArray(item.images) && item.images[0]) ||
                (Array.isArray(item.product_images) && item.product_images[0]) ||
                item.global_image_url ||
                null;
              const attrs = formatAttributeEntries(item.attributes).slice(0, 2);
              const availMeta = resolveBuyerAvailabilityMeta({
                availabilityStatus: item.availability_status,
                isAvailable: item.is_available,
                storeUnavailableReason: storeHeader?.unavailable_reason ?? null
              });

              return (
                <article
                  key={item.id}
                  className="bg-surface-container-lowest border border-surface-container rounded-2xl overflow-hidden shadow-xs hover:shadow-md transition-shadow flex flex-col justify-between"
                >
                  <div>
                    <div className="h-40 w-full bg-surface-container-low relative flex items-center justify-center overflow-hidden">
                      <ProductImageWithFallback
                        src={imageUrl}
                        alt={item.title}
                        fallbackIcon="shopping_basket"
                        fallbackLabel={formatGroceryCategoryLabel(item.category)}
                        iconClassName="text-4xl"
                      />
                      <span
                        className={`absolute top-2.5 left-2.5 px-2 py-0.5 rounded-full text-[10px] font-bold ${
                          sourceType === 'GLOBAL'
                            ? 'bg-primary text-on-primary'
                            : 'bg-secondary text-on-secondary'
                        }`}
                      >
                        {sourceType === 'GLOBAL' ? 'Global Standard' : 'Store-Specific'}
                      </span>
                    </div>

                    <div className="p-space-md flex flex-col gap-1.5">
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="text-outline font-medium">
                          {formatGroceryCategoryLabel(item.category)}
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full font-semibold ${availMeta.badgeClass}`}
                        >
                          <span className={`w-1.5 h-1.5 rounded-full ${availMeta.dotClass}`} />
                          <span>{availMeta.label}</span>
                        </span>
                      </div>

                      <h3 className="font-headline-sm text-headline-sm font-bold text-on-surface line-clamp-2">
                        {item.title}
                      </h3>

                      <p className="text-xs text-on-surface-variant truncate">
                        {item.brand ? `${item.brand} · ` : ''}
                        {item.product_name}
                      </p>

                      {item.variant_name && (
                        <span className="self-start px-2 py-0.5 rounded bg-surface-container text-[11px] font-semibold text-on-surface">
                          Variant: {item.variant_name}
                        </span>
                      )}

                      {attrs.length > 0 && (
                        <div className="flex flex-wrap gap-1 mt-0.5">
                          {attrs.map((a) => (
                            <span
                              key={a.key}
                              className="text-[10px] px-1.5 py-0.5 rounded bg-surface-container-low text-on-surface-variant"
                            >
                              {a.label}: {a.value}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="p-space-md pt-0 flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-headline-sm text-headline-sm font-bold text-on-surface">
                        {formatInrPrice(item.price)}
                      </span>
                      <Link
                        href={`/stores/${encodeURIComponent(storeId)}/products/${encodeURIComponent(item.id)}`}
                        className="px-3 py-1.5 rounded-xl bg-surface-container hover:bg-surface-container-high text-xs font-semibold text-on-surface transition-colors"
                      >
                        Details
                      </Link>
                    </div>
                    {(() => {
                      const canOrderItem = Boolean(
                        storeHeader?.eligible &&
                          item.is_available &&
                          item.availability_status === 'AVAILABLE'
                      );
                      const inCartItem =
                        activeCart?.storeId === storeId
                          ? activeCart.items.find((ci) => ci.listingId === item.id)
                          : undefined;
                      const busy = mutatingListingId === item.id;

                      if (!canOrderItem) {
                        return (
                          <button
                            type="button"
                            disabled
                            className="w-full py-2 rounded-xl bg-surface-container-low text-outline text-xs font-semibold cursor-not-allowed"
                          >
                            {availMeta.label}
                          </button>
                        );
                      }

                      if (inCartItem) {
                        return (
                          <div className="flex items-center justify-between rounded-xl bg-primary/10 border border-primary/30 px-2 py-1">
                            <button
                              type="button"
                              disabled={busy}
                              aria-label={`Decrease quantity of ${item.title}`}
                              onClick={() => void handleCartQuantityChange(item, inCartItem.quantity - 1)}
                              className="w-7 h-7 rounded-lg bg-surface-container-lowest text-on-surface font-bold text-sm hover:bg-surface-container disabled:opacity-50"
                            >
                              −
                            </button>
                            <span className="text-xs font-bold text-primary">
                              {busy ? '...' : `${inCartItem.quantity} in cart`}
                            </span>
                            <button
                              type="button"
                              disabled={busy}
                              aria-label={`Increase quantity of ${item.title}`}
                              onClick={() => void handleCartQuantityChange(item, inCartItem.quantity + 1)}
                              className="w-7 h-7 rounded-lg bg-primary text-on-primary font-bold text-sm hover:opacity-95 disabled:opacity-50"
                            >
                              +
                            </button>
                          </div>
                        );
                      }

                      return (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleCartQuantityChange(item, 1)}
                          className="w-full py-2 rounded-xl bg-primary text-on-primary text-xs font-semibold hover:opacity-95 transition-opacity disabled:opacity-50 inline-flex items-center justify-center gap-1.5"
                        >
                          <span className="material-symbols-outlined text-sm">add_shopping_cart</span>
                          <span>{busy ? 'Adding...' : 'Add to Cart'}</span>
                        </button>
                      );
                    })()}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>

      <BuyerStoreSwitchModal
        open={Boolean(switchConflict)}
        currentStoreName={switchConflict?.currentStoreName || 'Another Store'}
        currentItemCount={switchConflict?.currentItemCount || 0}
        targetStoreName={storeHeader?.business_name || 'This Store'}
        pendingItemTitle={switchConflict?.listingTitle || 'Item'}
        replacing={replacingCart}
        onKeepExisting={() => setSwitchConflict(null)}
        onConfirmReplace={async () => {
          if (!switchConflict) return;
          const targetItem = listings.find((l) => l.id === switchConflict.listingId);
          if (!targetItem) {
            setSwitchConflict(null);
            return;
          }
          setReplacingCart(true);
          await handleCartQuantityChange(targetItem, switchConflict.quantity, true);
          setReplacingCart(false);
        }}
      />
    </BuyerMarketplaceShell>
  );
}
