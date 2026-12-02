import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  Boxes,
  ClipboardList,
  PackagePlus,
  ShoppingBag,
  ShieldCheck
} from 'lucide-react';
import { AuthorizedSellerStore, canManageStoreKyc, hasSellerPermission } from '../../utils/sellerSession';
import { fetchSellerOrders, formatInrFromMinor, SellerOrderSummaryMetrics } from '../../utils/sellerOrders';
import { fetchStoreInventory, StoreInventorySummaryStats } from '../../utils/sellerInventory';

export type SellerTabTarget =
  | 'HOME'
  | 'ONBOARDING'
  | 'COMPLIANCE'
  | 'NOTIFICATIONS'
  | 'CATALOGUE'
  | 'INVENTORY'
  | 'ORDERS'
  | 'BILLING';

export interface SellerHomeWorkspaceProps {
  apiUrl: string;
  token: string;
  activeStore: AuthorizedSellerStore;
  onboardingStatus: string | null;
  unreadAlertsCount: number;
  onNavigateTab: (tab: SellerTabTarget) => void;
  onAuthExpired: (message?: string) => void;
}

export const SellerHomeWorkspace: React.FC<SellerHomeWorkspaceProps> = ({
  apiUrl,
  token,
  activeStore,
  onboardingStatus,
  unreadAlertsCount,
  onNavigateTab,
  onAuthExpired
}) => {
  const canManageOrders = hasSellerPermission(activeStore, 'ORDER_MANAGE');
  const canReadInventory = hasSellerPermission(activeStore, 'INVENTORY_READ');
  const canWriteCatalogue = hasSellerPermission(activeStore, 'INVENTORY_WRITE');
  const isOwner = canManageStoreKyc(activeStore);

  const [loading, setLoading] = useState(true);
  const [orderSummary, setOrderSummary] = useState<SellerOrderSummaryMetrics | null>(null);
  const [inventorySummary, setInventorySummary] = useState<StoreInventorySummaryStats | null>(null);
  const [error, setError] = useState<string | null>(null);

  const activeStoreIdRef = useRef(activeStore.id);
  activeStoreIdRef.current = activeStore.id;

  const loadOverview = useCallback(
    async (signal?: AbortSignal) => {
      const requestedStoreId = activeStore.id;
      setLoading(true);
      setError(null);

      const [ordersRes, invRes] = await Promise.all([
        canManageOrders
          ? fetchSellerOrders({ apiUrl, token, activeStore, limit: 1, offset: 0, signal })
          : Promise.resolve(null),
        canReadInventory
          ? fetchStoreInventory({ apiUrl, token, activeStore, limit: 1, offset: 0, signal })
          : Promise.resolve(null)
      ]);

      if (requestedStoreId !== activeStoreIdRef.current) return;
      if ((ordersRes && ordersRes.aborted) || (invRes && invRes.aborted)) return;

      if ((ordersRes && ordersRes.authExpired) || (invRes && invRes.authExpired)) {
        onAuthExpired(ordersRes?.error || invRes?.error || 'Your session expired.');
        return;
      }

      if (ordersRes && ordersRes.ok && ordersRes.data) {
        setOrderSummary(ordersRes.data.summary ?? null);
      } else {
        setOrderSummary(null);
      }

      if (invRes && invRes.ok && invRes.data) {
        setInventorySummary(invRes.data.summary);
      } else {
        setInventorySummary(null);
      }

      if ((ordersRes && !ordersRes.ok && ordersRes.error) || (invRes && !invRes.ok && invRes.error)) {
        setError(ordersRes?.error || invRes?.error || 'Could not load all store figures.');
      }

      setLoading(false);
    },
    [apiUrl, token, activeStore, canManageOrders, canReadInventory, onAuthExpired]
  );

  useEffect(() => {
    setOrderSummary(null);
    setInventorySummary(null);
    setError(null);
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    void loadOverview(controller?.signal);
    return () => controller?.abort();
  }, [activeStore.id, loadOverview]);

  const pendingOrdersCount = orderSummary?.pendingCount ?? 0;
  const acceptedOrdersCount = orderSummary?.acceptedCount ?? 0;
  const outOfStockCount = inventorySummary?.out_of_stock_listings ?? 0;

  return (
    <div className="flex flex-col gap-6">
      {/* Greeting & Store Readiness Strip */}
      <section className="rounded-2xl bg-surface-container-lowest border border-outline-variant p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="font-display text-xl sm:text-2xl font-bold text-on-surface">
            Today at {activeStore.businessName}
          </h2>
          <p className="text-sm text-on-surface-variant mt-1">
            {isOwner
              ? 'Keep track of new customer orders, update online shelf stock, and manage store products.'
              : 'Staff view: Review incoming orders, prepare items, and keep online shelf stock updated.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          {canWriteCatalogue && (
            <button
              type="button"
              onClick={() => onNavigateTab('CATALOGUE')}
              className="min-h-[42px] px-4 py-2 rounded-xl bg-primary text-on-primary text-sm font-semibold hover:opacity-95 inline-flex items-center gap-2"
            >
              <PackagePlus className="w-4 h-4" aria-hidden="true" />
              <span>Add Product</span>
            </button>
          )}
          {canReadInventory && (
            <button
              type="button"
              onClick={() => onNavigateTab('INVENTORY')}
              className="min-h-[42px] px-4 py-2 rounded-xl border border-outline-variant bg-surface-container-low hover:bg-surface-container text-sm font-semibold text-on-surface inline-flex items-center gap-2"
            >
              <Boxes className="w-4 h-4 text-primary" aria-hidden="true" />
              <span>Update Stock</span>
            </button>
          )}
          {canManageOrders && (
            <button
              type="button"
              onClick={() => onNavigateTab('ORDERS')}
              className="min-h-[42px] px-4 py-2 rounded-xl border border-outline-variant bg-surface-container-low hover:bg-surface-container text-sm font-semibold text-on-surface inline-flex items-center gap-2"
            >
              <ShoppingBag className="w-4 h-4 text-primary" aria-hidden="true" />
              <span>View Orders</span>
            </button>
          )}
        </div>
      </section>

      {error && (
        <div
          role="alert"
          className="rounded-xl bg-error-container border border-error/30 px-4 py-3 text-sm text-on-error-container"
        >
          {error}
        </div>
      )}

      {/* Actionable Daily Figures (Live DB values only) */}
      <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <button
          type="button"
          onClick={() => onNavigateTab('ORDERS')}
          className="text-left rounded-xl bg-surface-container-lowest border border-outline-variant p-5 hover:border-primary transition-colors flex flex-col justify-between gap-3"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-on-surface-variant">New orders to review</span>
            <ClipboardList className="w-5 h-5 text-tertiary" aria-hidden="true" />
          </div>
          <div>
            <p className="font-display text-3xl font-bold text-on-surface tabular-nums">
              {loading ? '—' : pendingOrdersCount}
            </p>
            <p className="text-xs text-on-surface-variant mt-1">
              {orderSummary && pendingOrdersCount > 0
                ? `${formatInrFromMinor(orderSummary.pendingSubtotalMinor)} waiting confirmation`
                : 'No new orders waiting right now'}
            </p>
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigateTab('ORDERS')}
          className="text-left rounded-xl bg-surface-container-lowest border border-outline-variant p-5 hover:border-primary transition-colors flex flex-col justify-between gap-3"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-on-surface-variant">Orders being prepared</span>
            <ShoppingBag className="w-5 h-5 text-primary" aria-hidden="true" />
          </div>
          <div>
            <p className="font-display text-3xl font-bold text-on-surface tabular-nums">
              {loading ? '—' : acceptedOrdersCount}
            </p>
            <p className="text-xs text-on-surface-variant mt-1">
              Accepted orders ready to pack or mark ready
            </p>
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigateTab('INVENTORY')}
          className="text-left rounded-xl bg-surface-container-lowest border border-outline-variant p-5 hover:border-primary transition-colors flex flex-col justify-between gap-3"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-on-surface-variant">Out of online stock</span>
            <AlertTriangle className="w-5 h-5 text-error" aria-hidden="true" />
          </div>
          <div>
            <p className="font-display text-3xl font-bold text-on-surface tabular-nums">
              {loading ? '—' : outOfStockCount}
            </p>
            <p className="text-xs text-on-surface-variant mt-1">
              {inventorySummary
                ? `${inventorySummary.in_stock_listings} items currently in stock online`
                : 'Check online availability counts'}
            </p>
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigateTab('NOTIFICATIONS')}
          className="text-left rounded-xl bg-surface-container-lowest border border-outline-variant p-5 hover:border-primary transition-colors flex flex-col justify-between gap-3"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-on-surface-variant">Unread notifications</span>
            <Bell className="w-5 h-5 text-primary" aria-hidden="true" />
          </div>
          <div>
            <p className="font-display text-3xl font-bold text-on-surface tabular-nums">
              {unreadAlertsCount}
            </p>
            <p className="text-xs text-on-surface-variant mt-1">
              Order updates, compliance notices, and KYC alerts
            </p>
          </div>
        </button>
      </section>

      {/* Store Verification & Attention Card */}
      {isOwner && onboardingStatus && onboardingStatus !== 'APPROVED' && (
        <section className="rounded-xl bg-tertiary-container border border-tertiary/30 p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <ShieldCheck className="w-5 h-5 text-on-tertiary-container shrink-0 mt-0.5" aria-hidden="true" />
            <div>
              <h3 className="font-display text-base font-bold text-on-tertiary-container">
                Store verification needs attention ({onboardingStatus.replace(/_/g, ' ').toLowerCase()})
              </h3>
              <p className="text-sm text-on-tertiary-container/90 mt-0.5">
                Complete your store address and required shop documents so shoppers can discover your store.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onNavigateTab('ONBOARDING')}
            className="min-h-[42px] px-4 py-2 rounded-xl bg-primary text-on-primary text-sm font-semibold shrink-0"
          >
            Open Store Profile
          </button>
        </section>
      )}

      {isOwner && onboardingStatus === 'APPROVED' && !activeStore.isOpen && (
        <section
          data-testid="seller-home-open-storefront-cta"
          className="rounded-xl bg-amber-500/10 border border-amber-500/30 p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
        >
          <div className="flex items-start gap-3">
            <ShieldCheck className="w-5 h-5 text-amber-700 dark:text-amber-300 shrink-0 mt-0.5" aria-hidden="true" />
            <div>
              <h3 className="font-display text-base font-bold text-on-surface">
                Storefront is KYC-approved, not yet active
              </h3>
              <p className="text-sm text-on-surface-variant mt-0.5">
                Open your storefront in Store Profile when you are ready for shoppers to discover your store and place orders.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onNavigateTab('ONBOARDING')}
            className="min-h-[42px] px-4 py-2 rounded-xl bg-secondary text-on-secondary text-sm font-semibold shrink-0"
          >
            Manage Storefront Availability
          </button>
        </section>
      )}
    </div>
  );
};
