import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { BuyerMarketplaceShell } from '../../components/grocery/BuyerMarketplaceShell';
import {
  BuyerOrder,
  emitBuyerRequireAuth,
  fetchBuyerOrders,
  formatBuyerFulfilmentStageMeta,
  formatFulfilmentOptionLabel,
  formatMinorInr,
  formatOrderDateTime,
  formatOrderStatusMeta,
  formatPaymentStatusMeta,
  OrderStatus
} from '../../utils/buyerCartOrders';
import { readSelectedBuyerLocation } from '../../utils/buyerLocation';
import { AuthenticatedBuyerUser } from '../../utils/buyerSession';
import { connectDiscoverySocket } from '../../utils/discoveryRealtime';

const ORDERS_PAGE_LIMIT = 10;

const ORDER_FILTER_TABS: ReadonlyArray<{ value: OrderStatus | 'ALL'; label: string }> = [
  { value: 'ALL', label: 'All Orders' },
  { value: 'PENDING', label: 'Pending Confirmation' },
  { value: 'ACCEPTED', label: 'Accepted' },
  { value: 'REJECTED', label: 'Rejected' },
  { value: 'CANCELLED', label: 'Cancelled' },
  { value: 'EXPIRED', label: 'Expired' }
];

export default function BuyerOrdersPage() {
  const router = useRouter();
  const [locationLabel, setLocationLabel] = useState<string>('All Covered Stores');
  const [buyerUser, setBuyerUser] = useState<AuthenticatedBuyerUser | null>(null);
  const [buyerToken, setBuyerToken] = useState<string | null>(null);
  const [sessionResolved, setSessionResolved] = useState<boolean>(false);

  const [statusFilter, setStatusFilter] = useState<OrderStatus | 'ALL'>('ALL');
  const [offset, setOffset] = useState<number>(0);
  const [orders, setOrders] = useState<BuyerOrder[]>([]);
  const [total, setTotal] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const loc = readSelectedBuyerLocation(null);
    if (loc.source !== 'UNSET') {
      setLocationLabel(loc.label);
    }
  }, []);

  const loadOrders = useCallback(
    async (tok?: string | null) => {
      const activeTok = tok !== undefined ? tok : buyerToken;
      if (!activeTok) {
        setOrders([]);
        setTotal(0);
        setLoading(false);
        return;
      }
      setLoading(true);
      setError(null);
      const res = await fetchBuyerOrders({
        status: statusFilter,
        limit: ORDERS_PAGE_LIMIT,
        offset,
        tokenOverride: activeTok
      });
      if (res.unauthorized) {
        setBuyerUser(null);
        setBuyerToken(null);
        setError(res.error || 'Your Buyer session expired. Sign in again to view orders.');
      } else if (!res.ok || !res.data) {
        setError(res.error || 'Unable to load your orders.');
      } else {
        setOrders(res.data.orders || []);
        setTotal(Number(res.data.total ?? 0));
      }
      setLoading(false);
    },
    [buyerToken, statusFilter, offset]
  );

  useEffect(() => {
    if (sessionResolved && buyerToken) {
      void loadOrders(buyerToken);
    } else if (sessionResolved && (!buyerUser || !buyerToken)) {
      void router.replace('/login?workspace=buyer&returnTo=%2Forders&reason=auth_required');
    }
  }, [sessionResolved, buyerUser, buyerToken, statusFilter, offset, loadOrders, router]);

  useEffect(() => {
    if (!buyerToken) return;
    const handle = connectDiscoverySocket({
      token: buyerToken,
      onOrderUpdate: () => {
        void loadOrders(buyerToken);
      }
    });
    return () => handle.disconnect();
  }, [buyerToken, loadOrders]);

  const handleUserHydrated = useCallback(
    (user: AuthenticatedBuyerUser | null, token: string | null) => {
      setBuyerUser(user);
      setBuyerToken(token);
      setSessionResolved(true);
      if (!token) {
        setOrders([]);
        setLoading(false);
      }
    },
    []
  );

  const totalPages = Math.max(1, Math.ceil(total / ORDERS_PAGE_LIMIT));
  const currentPage = Math.floor(offset / ORDERS_PAGE_LIMIT) + 1;

  return (
    <BuyerMarketplaceShell
      title="My Orders — StreetVerse Grocery"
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
              <span>Back to Store Discovery</span>
            </Link>
            <h1 className="font-headline-lg text-headline-lg font-bold text-on-surface mt-1">
              Your Orders
            </h1>
          </div>
          <Link
            href="/cart"
            className="px-3.5 py-2 rounded-xl bg-surface-container-lowest border border-surface-container text-xs font-semibold text-on-surface hover:bg-surface-container"
          >
            Open Cart
          </Link>
        </div>

        {/* Status Filter Tabs */}
        <div className="flex items-center gap-2 overflow-x-auto pb-1">
          {ORDER_FILTER_TABS.map((tab) => {
            const active = statusFilter === tab.value;
            return (
              <button
                key={tab.value}
                type="button"
                onClick={() => {
                  setStatusFilter(tab.value);
                  setOffset(0);
                }}
                className={`shrink-0 px-3.5 py-1.5 rounded-full text-xs font-semibold border transition-colors ${
                  active
                    ? 'bg-primary text-on-primary border-primary'
                    : 'bg-surface-container-lowest text-on-surface-variant border-surface-container hover:bg-surface-container'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {!sessionResolved || loading ? (
          <div className="flex flex-col gap-space-sm">
            {[1, 2, 3].map((i) => (
              <div
                key={i}
                className="h-28 rounded-2xl bg-surface-container-lowest border border-surface-container animate-pulse"
              />
            ))}
          </div>
        ) : !buyerUser || !buyerToken ? (
          <div className="rounded-2xl bg-surface-container-lowest border border-surface-container p-space-xl text-center flex flex-col items-center gap-3">
            <span className="material-symbols-outlined text-4xl text-primary">receipt_long</span>
            <h2 className="font-headline-sm text-headline-sm font-bold text-on-surface">
              Sign In to View Your Order History
            </h2>
            <p className="text-sm text-on-surface-variant max-w-md">
              View order confirmation status, store updates, payment state, and cancel pending orders when eligible.
            </p>
            <button
              type="button"
              onClick={() => emitBuyerRequireAuth('Sign in as a Buyer to view your orders.')}
              className="px-5 py-2.5 rounded-xl bg-primary text-on-primary text-xs font-bold"
            >
              Sign In as Buyer
            </button>
          </div>
        ) : error ? (
          <div
            role="alert"
            className="rounded-2xl bg-red-500/10 border border-red-500/30 p-space-lg flex items-center justify-between gap-4"
          >
            <span className="text-sm text-red-700 dark:text-red-300">{error}</span>
            <button
              type="button"
              onClick={() => void loadOrders(buyerToken)}
              className="px-4 py-2 rounded-xl bg-primary text-on-primary text-xs font-semibold"
            >
              Retry
            </button>
          </div>
        ) : orders.length === 0 ? (
          <div className="rounded-2xl bg-surface-container-lowest border border-surface-container p-space-xl text-center flex flex-col items-center gap-2">
            <span className="material-symbols-outlined text-4xl text-outline">receipt_long</span>
            <h2 className="font-headline-sm text-headline-sm font-bold text-on-surface">
              {statusFilter === 'ALL' ? 'No Orders Placed Yet' : `No ${statusFilter} Orders`}
            </h2>
            <p className="text-sm text-on-surface-variant">
              When you checkout from a local grocery store, your order history appears here.
            </p>
            <Link
              href="/"
              className="mt-2 px-4 py-2 rounded-xl bg-primary text-on-primary text-xs font-semibold"
            >
              Browse Grocery Stores
            </Link>
          </div>
        ) : (
          <div className="flex flex-col gap-space-md">
            {orders.map((ord) => {
              const stageMeta = formatBuyerFulfilmentStageMeta(ord);
              const paymentMeta = formatPaymentStatusMeta(
                ord.paymentStatus,
                ord.paymentMethod,
                ord.isDemoPaymentApproved,
                ord.effectiveDemoPaymentMethod
              );
              const fulfilmentLabel = formatFulfilmentOptionLabel(ord.fulfilmentOption);
              return (
                <article
                  key={ord.id}
                  className="rounded-2xl bg-surface-container-lowest border border-surface-container p-space-md flex flex-col sm:flex-row sm:items-center justify-between gap-space-md"
                >
                  <div className="flex flex-col gap-1.5 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold ${stageMeta.badgeClass}`}>
                        {stageMeta.label}
                      </span>
                      <span className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold ${paymentMeta.badgeClass}`}>
                        {paymentMeta.label}
                      </span>
                      <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-primary/10 text-primary">
                        {fulfilmentLabel}
                      </span>
                    </div>
                    <h2 className="font-headline-sm text-headline-sm font-bold text-on-surface truncate">
                      {ord.storeName}
                    </h2>
                    <p className="text-xs text-outline">
                      Order ID: <span className="font-mono text-on-surface">{ord.id}</span> · Placed{' '}
                      {formatOrderDateTime(ord.placedAt)}
                    </p>
                    {ord.rejectionReason && (
                      <p className="text-xs text-red-700 dark:text-red-300 font-medium">
                        Merchant note: {ord.rejectionReason}
                      </p>
                    )}
                  </div>

                  <div className="flex items-center justify-between sm:flex-col sm:items-end gap-2 shrink-0">
                    <div className="text-left sm:text-right">
                      <p className="font-headline-sm text-headline-sm font-bold text-on-surface">
                        {formatMinorInr(ord.totalMinor)}
                      </p>
                      <p className="text-[10px] text-outline">
                        {ord.paymentMethod} ·{' '}
                        {ord.deliveryFeeStatus === 'CONFIGURED' && ord.deliveryFeeMinor !== null
                          ? `Fee ${formatMinorInr(ord.deliveryFeeMinor)}`
                          : 'Delivery fee unconfigured'}
                      </p>
                    </div>
                    <Link
                      href={`/orders/${encodeURIComponent(ord.id)}`}
                      className="px-4 py-2 rounded-xl bg-surface-container hover:bg-primary hover:text-on-primary text-xs font-semibold text-on-surface transition-colors"
                    >
                      View Order Detail
                    </Link>
                  </div>
                </article>
              );
            })}

            {totalPages > 1 && (
              <div className="flex items-center justify-end gap-2 text-xs">
                <button
                  type="button"
                  disabled={offset === 0}
                  onClick={() => setOffset(Math.max(0, offset - ORDERS_PAGE_LIMIT))}
                  className="px-3 py-1.5 rounded-lg bg-surface-container-lowest border border-surface-container font-semibold disabled:opacity-40"
                >
                  Previous
                </button>
                <span className="text-on-surface-variant">
                  Page {currentPage} of {totalPages}
                </span>
                <button
                  type="button"
                  disabled={offset + ORDERS_PAGE_LIMIT >= total}
                  onClick={() => setOffset(offset + ORDERS_PAGE_LIMIT)}
                  className="px-3 py-1.5 rounded-lg bg-surface-container-lowest border border-surface-container font-semibold disabled:opacity-40"
                >
                  Next
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </BuyerMarketplaceShell>
  );
}
