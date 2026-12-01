import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { BuyerMarketplaceShell } from '../components/grocery/BuyerMarketplaceShell';
import { ProductImageWithFallback } from '../components/grocery/ProductImageWithFallback';
import {
  BuyerCart,
  clearBuyerCart,
  emitBuyerRequireAuth,
  fetchActiveBuyerCart,
  formatCartAvailabilityMeta,
  formatMinorInr,
  removeBuyerCartItem,
  upsertBuyerCartItem
} from '../utils/buyerCartOrders';
import { readSelectedBuyerLocation } from '../utils/buyerLocation';
import { AuthenticatedBuyerUser } from '../utils/buyerSession';

export default function BuyerCartPage() {
  const router = useRouter();
  const [locationLabel, setLocationLabel] = useState<string>('All Covered Stores');
  const [buyerUser, setBuyerUser] = useState<AuthenticatedBuyerUser | null>(null);
  const [buyerToken, setBuyerToken] = useState<string | null>(null);
  const [sessionResolved, setSessionResolved] = useState<boolean>(false);

  const [cart, setCart] = useState<BuyerCart | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [busyListingId, setBusyListingId] = useState<string | null>(null);
  const [clearing, setClearing] = useState<boolean>(false);
  const [confirmClearOpen, setConfirmClearOpen] = useState<boolean>(false);

  useEffect(() => {
    const loc = readSelectedBuyerLocation(null);
    if (loc.source !== 'UNSET') {
      setLocationLabel(loc.label);
    }
  }, []);

  useEffect(() => {
    if (sessionResolved && (!buyerUser || !buyerToken)) {
      void router.replace('/login?workspace=buyer&returnTo=%2Fcart&reason=auth_required');
    }
  }, [sessionResolved, buyerUser, buyerToken, router]);

  const loadCart = useCallback(async (tok?: string | null) => {
    const activeTok = tok !== undefined ? tok : buyerToken;
    if (!activeTok) {
      setCart(null);
      setLoading(false);
      setError(null);
      return;
    }
    setLoading(true);
    setError(null);
    const res = await fetchActiveBuyerCart({ tokenOverride: activeTok });
    if (res.unauthorized) {
      setBuyerUser(null);
      setBuyerToken(null);
      setCart(null);
      setError(res.error || 'Your session expired. Sign in again to view your cart.');
    } else if (!res.ok || !res.data?.cart) {
      setError(res.error || 'Unable to load your cart right now.');
    } else {
      setCart(res.data.cart);
    }
    setLoading(false);
  }, [buyerToken]);

  const handleUserHydrated = useCallback(
    (user: AuthenticatedBuyerUser | null, token: string | null) => {
      setBuyerUser(user);
      setBuyerToken(token);
      setSessionResolved(true);
      void loadCart(token);
    },
    [loadCart]
  );

  const handleUpdateQty = async (listingId: string, nextQty: number) => {
    if (!cart?.storeId || !buyerToken || busyListingId || clearing) return;
    setBusyListingId(listingId);
    setError(null);

    if (nextQty <= 0) {
      const del = await removeBuyerCartItem({
        storeId: cart.storeId,
        listingId,
        tokenOverride: buyerToken
      });
      setBusyListingId(null);
      if (del.unauthorized) {
        emitBuyerRequireAuth(del.error);
        return;
      }
      if (!del.ok) {
        setError(del.error || 'Could not remove item.');
        return;
      }
      await loadCart(buyerToken);
      return;
    }

    const res = await upsertBuyerCartItem({
      storeId: cart.storeId,
      listingId,
      quantity: nextQty,
      tokenOverride: buyerToken
    });
    setBusyListingId(null);
    if (res.unauthorized) {
      emitBuyerRequireAuth(res.error);
      return;
    }
    if (!res.ok) {
      setError(res.error || 'Could not update item quantity.');
      return;
    }
    await loadCart(buyerToken);
  };

  const handleClearCart = async () => {
    if (!buyerToken || clearing || busyListingId) return;
    setClearing(true);
    setError(null);
    const res = await clearBuyerCart({
      storeId: cart?.storeId ?? undefined,
      tokenOverride: buyerToken
    });
    setClearing(false);
    setConfirmClearOpen(false);
    if (res.unauthorized) {
      emitBuyerRequireAuth(res.error);
      return;
    }
    if (!res.ok) {
      setError(res.error || 'Could not clear your cart.');
      return;
    }
    await loadCart(buyerToken);
  };

  return (
    <BuyerMarketplaceShell
      title="Shopping Cart — StreetVerse Grocery"
      locationLabel={locationLabel}
      onUserHydrated={handleUserHydrated}
    >
      <div className="w-full max-w-6xl mx-auto px-margin-mobile lg:px-margin py-space-lg flex flex-col gap-space-lg">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <Link
              href="/"
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-primary hover:underline"
            >
              <span className="material-symbols-outlined text-base">arrow_back</span>
              <span>Continue Browsing Stores</span>
            </Link>
            <h1 className="font-headline-lg text-headline-lg font-bold text-on-surface mt-1">
              Your Shopping Cart
            </h1>
          </div>
          {cart && cart.storeId && cart.items.length > 0 && (
            <Link
              href={`/stores/${encodeURIComponent(cart.storeId)}`}
              className="px-3.5 py-2 rounded-xl bg-surface-container-lowest border border-surface-container text-xs font-semibold text-on-surface hover:bg-surface-container"
            >
              Add More from {cart.storeName || 'Store'}
            </Link>
          )}
        </div>

        {!sessionResolved || loading ? (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-space-lg">
            <div className="lg:col-span-8 h-64 rounded-2xl bg-surface-container-lowest border border-surface-container animate-pulse" />
            <div className="lg:col-span-4 h-52 rounded-2xl bg-surface-container-lowest border border-surface-container animate-pulse" />
          </div>
        ) : !buyerUser || !buyerToken ? (
          <div className="rounded-2xl bg-surface-container-lowest border border-surface-container p-space-xl text-center flex flex-col items-center gap-3">
            <span className="material-symbols-outlined text-4xl text-primary">lock</span>
            <h2 className="font-headline-sm text-headline-sm font-bold text-on-surface">
              Sign In to Access Your Persistent Cart
            </h2>
            <p className="text-sm text-on-surface-variant max-w-md">
              Your cart is saved per Buyer account in StreetVerse so items stay preserved across refreshes without reserving stock until checkout.
            </p>
            <div className="flex flex-wrap gap-2 mt-1">
              <button
                type="button"
                onClick={() => emitBuyerRequireAuth('Sign in as a Buyer to view and edit your shopping cart.')}
                className="px-5 py-2.5 rounded-xl bg-primary text-on-primary text-xs font-bold hover:opacity-95"
              >
                Sign In as Buyer
              </button>
              <Link
                href="/"
                className="px-4 py-2.5 rounded-xl bg-surface-container text-on-surface text-xs font-semibold"
              >
                Browse Stores
              </Link>
            </div>
          </div>
        ) : error && !cart ? (
          <div
            role="alert"
            className="rounded-2xl bg-red-500/10 border border-red-500/30 p-space-lg flex items-center justify-between gap-4"
          >
            <div>
              <h2 className="font-headline-sm text-headline-sm font-bold text-on-surface">
                Unable to Load Cart
              </h2>
              <p className="text-sm text-on-surface-variant mt-0.5">{error}</p>
            </div>
            <button
              type="button"
              onClick={() => void loadCart(buyerToken)}
              className="px-4 py-2 rounded-xl bg-primary text-on-primary text-xs font-semibold"
            >
              Retry
            </button>
          </div>
        ) : !cart || cart.items.length === 0 ? (
          <div className="rounded-2xl bg-surface-container-lowest border border-surface-container p-space-xl text-center flex flex-col items-center gap-3">
            <span className="material-symbols-outlined text-5xl text-outline">shopping_cart</span>
            <h2 className="font-headline-sm text-headline-sm font-bold text-on-surface">
              Your Cart is Empty
            </h2>
            <p className="text-sm text-on-surface-variant max-w-md">
              Discover nearby open grocery stores and add items from a single store to start your checkout.
            </p>
            <Link
              href="/"
              className="mt-1 px-5 py-2.5 rounded-xl bg-primary text-on-primary text-xs font-bold hover:opacity-95"
            >
              Explore Nearby Stores
            </Link>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-space-lg items-start">
            <div className="lg:col-span-8 flex flex-col gap-space-md">
              {/* Merchant Banner */}
              <div className="rounded-2xl bg-surface-container-lowest border border-surface-container p-space-md flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-primary/15 text-primary flex items-center justify-center">
                    <span className="material-symbols-outlined text-xl">storefront</span>
                  </div>
                  <div>
                    <p className="text-[11px] font-bold uppercase tracking-wider text-outline">
                      Active Merchant Cart
                    </p>
                    <h2 className="font-headline-sm text-headline-sm font-bold text-on-surface">
                      {cart.storeName || 'Store'}
                    </h2>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {!confirmClearOpen ? (
                    <button
                      type="button"
                      onClick={() => setConfirmClearOpen(true)}
                      className="px-3 py-1.5 rounded-xl bg-surface-container-low hover:bg-red-500/10 hover:text-red-600 text-xs font-semibold text-on-surface-variant transition-colors"
                    >
                      Clear Cart
                    </button>
                  ) : (
                    <div className="flex items-center gap-1.5 bg-red-500/10 border border-red-500/30 rounded-xl px-2.5 py-1">
                      <span className="text-[11px] font-semibold text-red-700 dark:text-red-300">
                        Remove all items?
                      </span>
                      <button
                        type="button"
                        disabled={clearing}
                        onClick={() => void handleClearCart()}
                        className="px-2 py-0.5 rounded-lg bg-red-600 text-white text-[11px] font-bold disabled:opacity-50"
                      >
                        {clearing ? 'Clearing...' : 'Confirm'}
                      </button>
                      <button
                        type="button"
                        disabled={clearing}
                        onClick={() => setConfirmClearOpen(false)}
                        className="px-2 py-0.5 rounded-lg bg-surface-container text-on-surface text-[11px] font-semibold"
                      >
                        Keep
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {error && (
                <div
                  role="alert"
                  className="rounded-xl bg-red-500/10 border border-red-500/30 px-space-md py-space-xs text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-2"
                >
                  <span>{error}</span>
                  <button
                    type="button"
                    onClick={() => void loadCart(buyerToken)}
                    className="font-bold underline"
                  >
                    Refresh
                  </button>
                </div>
              )}

              {(cart.hasPriceChanges || cart.hasUnavailableItems) && (
                <div
                  role="status"
                  className="rounded-2xl bg-amber-500/10 border border-amber-500/30 p-space-md text-xs flex items-start gap-2.5"
                >
                  <span className="material-symbols-outlined text-amber-500 text-lg shrink-0">
                    warning
                  </span>
                  <div>
                    <p className="font-bold text-on-surface">
                      {cart.hasUnavailableItems
                        ? 'Action Needed Before Checkout'
                        : 'Item Prices Updated Since Added'}
                    </p>
                    <p className="text-on-surface-variant mt-0.5">
                      {cart.hasUnavailableItems
                        ? 'One or more items are unavailable or exceed current online stock. Adjust quantities or remove affected items to continue.'
                        : 'Current store prices are shown below and will require your explicit confirmation during checkout review.'}
                    </p>
                  </div>
                </div>
              )}

              {/* Cart Items List */}
              <div className="flex flex-col gap-space-sm">
                {cart.items.map((item) => {
                  const avail = formatCartAvailabilityMeta(item.availabilityStatus);
                  const busy = busyListingId === item.listingId;
                  return (
                    <article
                      key={item.id}
                      data-testid={`cart-item-${item.listingId}`}
                      className="rounded-2xl bg-surface-container-lowest border border-surface-container p-space-md flex flex-col sm:flex-row gap-space-md items-start sm:items-center justify-between"
                    >
                      <div className="flex items-start gap-space-md w-full min-w-0 sm:flex-1">
                        <div className="w-16 h-16 rounded-xl bg-surface-container-low border border-surface-container overflow-hidden flex items-center justify-center shrink-0">
                          <ProductImageWithFallback
                            src={item.imageUrl}
                            alt={item.title}
                            fallbackIcon="shopping_basket"
                            iconClassName="text-2xl"
                          />
                        </div>

                        <div className="min-w-0 flex-1 flex flex-col gap-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${avail.badgeClass}`}
                            >
                              {avail.label}
                            </span>
                            {item.priceChanged && (
                              <span className="px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[10px] font-bold">
                                Price Updated
                              </span>
                            )}
                          </div>

                          <Link
                            href={`/stores/${encodeURIComponent(cart.storeId || '')}/products/${encodeURIComponent(item.listingId)}`}
                            className="font-headline-sm text-headline-sm font-bold text-on-surface hover:text-primary break-words leading-snug"
                          >
                            {item.title}
                          </Link>

                          {item.variantName && (
                            <p className="text-xs text-on-surface-variant">
                              Variant: <span className="font-semibold text-on-surface">{item.variantName}</span>
                            </p>
                          )}

                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            <span className="font-semibold text-on-surface">
                              {formatMinorInr(item.currentPriceMinor)} / unit
                            </span>
                            {item.priceChanged && (
                              <span className="line-through text-outline">
                                {formatMinorInr(item.priceMinor)}
                              </span>
                            )}
                          </div>

                          {!avail.canCheckout && (
                            <p className="text-[11px] text-amber-700 dark:text-amber-300 font-medium">
                              {avail.helperText}
                            </p>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center justify-between sm:justify-end gap-4 w-full sm:w-auto pt-2 sm:pt-0 border-t sm:border-t-0 border-surface-container">
                        <div className="inline-flex items-center rounded-xl border border-surface-container bg-surface-container-low overflow-hidden">
                          <button
                            type="button"
                            disabled={busy}
                            aria-label={`Decrease quantity for ${item.title}`}
                            onClick={() => void handleUpdateQty(item.listingId, item.quantity - 1)}
                            className="px-2.5 py-1.5 text-xs font-bold text-on-surface hover:bg-surface-container disabled:opacity-50"
                          >
                            −
                          </button>
                          <span className="px-3 py-1.5 text-xs font-bold text-on-surface min-w-[2rem] text-center">
                            {busy ? '...' : item.quantity}
                          </span>
                          <button
                            type="button"
                            disabled={busy || item.quantity >= 100}
                            aria-label={`Increase quantity for ${item.title}`}
                            onClick={() => void handleUpdateQty(item.listingId, item.quantity + 1)}
                            className="px-2.5 py-1.5 text-xs font-bold text-on-surface hover:bg-surface-container disabled:opacity-50"
                          >
                            +
                          </button>
                        </div>

                        <div className="text-right min-w-[82px]">
                          <p className="text-sm font-bold text-on-surface">
                            {formatMinorInr(item.lineTotalMinor)}
                          </p>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleUpdateQty(item.listingId, 0)}
                            className="text-[11px] font-semibold text-error hover:underline disabled:opacity-50"
                          >
                            Remove
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            </div>

            {/* Cart Summary Card */}
            <aside className="lg:col-span-4 rounded-2xl bg-surface-container-lowest border border-surface-container p-space-lg flex flex-col gap-space-md sticky top-24">
              <h2 className="font-headline-sm text-headline-sm font-bold text-on-surface">
                Cart Summary
              </h2>

              <div className="flex flex-col gap-2 text-xs border-b border-surface-container pb-space-md">
                <div className="flex items-center justify-between">
                  <span className="text-on-surface-variant">Merchant</span>
                  <span className="font-semibold text-on-surface">{cart.storeName}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-on-surface-variant">Items</span>
                  <span className="font-semibold text-on-surface">{cart.itemCount}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-on-surface-variant">Items Subtotal (Current Prices)</span>
                  <span className="font-bold text-on-surface">
                    {formatMinorInr(cart.currentSubtotalMinor)}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-on-surface-variant">Delivery Fee</span>
                  <span className="px-2 py-0.5 rounded bg-surface-container text-[10px] font-bold text-on-surface-variant">
                    Not Configured
                  </span>
                </div>
              </div>

              <div className="rounded-xl bg-surface-container-low border border-surface-container p-space-sm text-[11px] text-on-surface-variant leading-relaxed">
                <p className="font-semibold text-on-surface">No Stock Reserved Yet</p>
                <p className="mt-0.5">
                  Adding or updating cart items does not lock inventory. Stock is reserved atomically only when you place your order. Delivery charges are currently unconfigured and excluded from totals.
                </p>
              </div>

              <div className="flex items-center justify-between">
                <span className="text-sm font-bold text-on-surface">Current Subtotal</span>
                <span className="font-headline-sm text-headline-sm font-bold text-on-surface">
                  {formatMinorInr(cart.currentSubtotalMinor)}
                </span>
              </div>

              {cart.canProceedToCheckout ? (
                <Link
                  href="/checkout"
                  className="w-full py-3 rounded-xl bg-primary text-on-primary text-xs font-bold text-center hover:opacity-95 transition-opacity"
                >
                  Proceed to Checkout
                </Link>
              ) : (
                <button
                  type="button"
                  disabled
                  className="w-full py-3 rounded-xl bg-surface-container text-outline text-xs font-bold cursor-not-allowed"
                >
                  Resolve Unavailable Items to Checkout
                </button>
              )}
            </aside>
          </div>
        )}
      </div>
    </BuyerMarketplaceShell>
  );
}
