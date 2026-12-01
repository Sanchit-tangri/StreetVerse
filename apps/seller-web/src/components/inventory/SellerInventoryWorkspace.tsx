import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AuthorizedSellerStore, hasSellerPermission } from '../../utils/sellerSession';
import { getGroceryCategoryLabel, GROCERY_CATEGORY_OPTIONS } from '../../utils/catalogueConstants';
import {
  fetchListingInventoryDetail,
  fetchStoreInventory,
  getInventoryErrorMessage,
  getInventoryStatusMeta,
  initializeListingInventoryApi,
  InventoryMovementType,
  InventoryStockStatus,
  StoreInventoryListingItem,
  StoreInventorySummaryStats
} from '../../utils/sellerInventory';
import { InventoryActionModal } from './InventoryActionModal';
import { StockMovementsPanel } from './StockMovementsPanel';
import { SupplierReceiptsPanel } from './SupplierReceiptsPanel';

export interface SellerInventoryWorkspaceProps {
  apiUrl: string;
  token: string;
  activeStore: AuthorizedSellerStore;
  onNavigateTab: (tab: 'ONBOARDING' | 'COMPLIANCE' | 'NOTIFICATIONS' | 'CATALOGUE' | 'INVENTORY' | 'ORDERS' | 'BILLING') => void;
  onAuthExpired: (message?: string) => void;
}

type InventorySubTab = 'BALANCES' | 'RECEIPTS' | 'MOVEMENTS';

interface ActionModalState {
  listing: StoreInventoryListingItem;
  mode: InventoryMovementType;
  preselectedReceiptItemId?: string | null;
}

const EMPTY_SUMMARY: StoreInventorySummaryStats = {
  total_listings: 0,
  initialized_listings: 0,
  in_stock_listings: 0,
  reserved_only_listings: 0,
  out_of_stock_listings: 0,
  total_allocated_units: 0,
  total_reserved_units: 0,
  total_available_units: 0
};

export const SellerInventoryWorkspace: React.FC<SellerInventoryWorkspaceProps> = ({
  apiUrl,
  token,
  activeStore,
  onNavigateTab,
  onAuthExpired
}) => {
  const canRead = hasSellerPermission(activeStore, 'INVENTORY_READ');
  const canWrite = hasSellerPermission(activeStore, 'INVENTORY_WRITE');

  const [subTab, setSubTab] = useState<InventorySubTab>('BALANCES');

  // Store-scoped inventory balances
  const [summary, setSummary] = useState<StoreInventorySummaryStats>(EMPTY_SUMMARY);
  const [items, setItems] = useState<StoreInventoryListingItem[]>([]);
  const [receiptPickerListings, setReceiptPickerListings] = useState<StoreInventoryListingItem[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [bannerSuccess, setBannerSuccess] = useState<string | null>(null);

  // Filters & pagination
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<'' | InventoryStockStatus>('');
  const [includeArchived, setIncludeArchived] = useState(false);
  const [page, setPage] = useState(0);
  const pageSize = 20;

  // Mutation / modal state
  const [initializingListingId, setInitializingListingId] = useState<string | null>(null);
  const [actionModal, setActionModal] = useState<ActionModalState | null>(null);
  const [movementListingFilter, setMovementListingFilter] = useState<{
    id: string;
    title: string;
  } | null>(null);
  const [refreshSignal, setRefreshSignal] = useState(0);

  const activeStoreIdRef = useRef(activeStore.id);
  activeStoreIdRef.current = activeStore.id;

  const loadStoreInventory = useCallback(
    async (signal?: AbortSignal) => {
      if (!canRead) return;
      const requestedStoreId = activeStore.id;
      setLoading(true);
      setError(null);

      const res = await fetchStoreInventory({
        apiUrl,
        token,
        activeStore,
        status: statusFilter,
        category: categoryFilter || undefined,
        q: appliedSearch || undefined,
        includeArchived,
        limit: pageSize,
        offset: page * pageSize,
        signal
      });

      if (res.aborted || activeStoreIdRef.current !== requestedStoreId) return;
      setLoading(false);

      if (res.authExpired) {
        onAuthExpired(res.error || undefined);
        return;
      }
      if (!res.ok || !res.data) {
        setError(res.error || 'Failed to load store inventory.');
        return;
      }

      setSummary(res.data.summary);
      setItems(res.data.items);
      setTotalCount(res.data.totalCount);
    },
    [
      canRead,
      apiUrl,
      token,
      activeStore,
      statusFilter,
      categoryFilter,
      appliedSearch,
      includeArchived,
      page,
      onAuthExpired
    ]
  );

  // Also keep active store listings available for the supplier receipt line-item dropdown
  const loadReceiptPickerListings = useCallback(
    async (signal?: AbortSignal) => {
      if (!canRead) return;
      const requestedStoreId = activeStore.id;
      const res = await fetchStoreInventory({
        apiUrl,
        token,
        activeStore,
        includeArchived: false,
        limit: 100,
        offset: 0,
        signal
      });
      if (res.aborted || activeStoreIdRef.current !== requestedStoreId) return;
      if (res.ok && res.data) {
        setReceiptPickerListings(res.data.items);
      }
    },
    [canRead, apiUrl, token, activeStore]
  );

  // Immediately wipe store-specific inventory & open modals on store switch
  useEffect(() => {
    setSubTab('BALANCES');
    setSummary(EMPTY_SUMMARY);
    setItems([]);
    setReceiptPickerListings([]);
    setTotalCount(0);
    setPage(0);
    setSearchInput('');
    setAppliedSearch('');
    setCategoryFilter('');
    setStatusFilter('');
    setIncludeArchived(false);
    setInitializingListingId(null);
    setActionModal(null);
    setMovementListingFilter(null);
    setBannerSuccess(null);
    setError(null);
  }, [activeStore.id]);

  useEffect(() => {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    void loadStoreInventory(controller?.signal);
    return () => {
      controller?.abort();
    };
  }, [loadStoreInventory, refreshSignal]);

  useEffect(() => {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    void loadReceiptPickerListings(controller?.signal);
    return () => {
      controller?.abort();
    };
  }, [loadReceiptPickerListings, refreshSignal]);

  const handleInitializeListing = async (item: StoreInventoryListingItem) => {
    if (!canWrite || initializingListingId || item.inventory_initialized || item.listing_status !== 'ACTIVE') {
      return;
    }
    const requestedStoreId = activeStore.id;
    setInitializingListingId(item.listing_id);
    setError(null);
    setBannerSuccess(null);

    const res = await initializeListingInventoryApi({
      apiUrl,
      token,
      activeStore,
      listingId: item.listing_id
    });

    if (activeStoreIdRef.current !== requestedStoreId) return;
    setInitializingListingId(null);

    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok || !res.data) {
      setError(getInventoryErrorMessage(res, 'Failed to initialize online inventory tracking.'));
      return;
    }

    setBannerSuccess(
      `Online stock tracking initialized at 0 allocated units for "${item.listing_title}". Use "+ Allocate" when ready to add online stock.`
    );
    setRefreshSignal((s) => s + 1);
  };

  const handleAllocateFromReceiptItem = async (params: {
    listingId: string;
    receiptItemId: string;
  }) => {
    if (!canWrite) return;
    const requestedStoreId = activeStore.id;
    setError(null);

    const existing = items.find((i) => i.listing_id === params.listingId);
    if (existing) {
      setActionModal({
        listing: existing,
        mode: 'ONLINE_ALLOCATION',
        preselectedReceiptItemId: params.receiptItemId
      });
      return;
    }

    // Fetch exact server listing inventory record if it is not on the current filtered page
    const detailRes = await fetchListingInventoryDetail({
      apiUrl,
      token,
      activeStore,
      listingId: params.listingId
    });
    if (activeStoreIdRef.current !== requestedStoreId) return;
    if (detailRes.authExpired) {
      onAuthExpired(detailRes.error || undefined);
      return;
    }
    if (!detailRes.ok || !detailRes.data) {
      setError(detailRes.error || 'Could not load listing inventory for receipt allocation.');
      return;
    }
    setActionModal({
      listing: detailRes.data.inventory,
      mode: 'ONLINE_ALLOCATION',
      preselectedReceiptItemId: params.receiptItemId
    });
  };

  if (!canRead) {
    return (
      <div className="bg-surface-container-lowest rounded-2xl border border-surface-container p-6 text-center">
        <span className="material-symbols-outlined text-3xl text-error mb-2">lock</span>
        <h2 className="font-headline-sm text-base font-bold text-on-surface">
          Inventory Access Not Permitted
        </h2>
        <p className="text-xs text-on-surface-variant mt-1">
          Your role ({activeStore.role}) on {activeStore.businessName} lacks `INVENTORY_READ` access.
        </p>
      </div>
    );
  }

  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));

  return (
    <section className="flex flex-col gap-5" aria-label="Store Inventory & Online Stock Allocation">
      {/* Scope & Domain Boundary Notice */}
      <div className="bg-surface-container-lowest rounded-2xl border border-surface-container p-5 shadow-xs flex flex-col gap-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="material-symbols-outlined text-primary">inventory</span>
              <h2 className="font-headline-sm text-lg font-bold text-on-surface">
                Update stock available for online orders — {activeStore.businessName}
              </h2>
            </div>
            <p className="text-xs text-on-surface-variant mt-1">
              <strong>Available online = Allocated online − Reserved online</strong> — StreetVerse tracks only the stock you set aside for online orders, never your total physical shop shelves.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => onNavigateTab('CATALOGUE')}
              className="px-3 py-1.5 rounded-xl bg-surface-container-low hover:bg-surface-container border border-surface-container text-xs font-bold text-on-surface flex items-center gap-1"
            >
              <span className="material-symbols-outlined text-sm">inventory_2</span>
              <span>Manage Catalogue Listings</span>
            </button>
            <button
              type="button"
              onClick={() => setRefreshSignal((s) => s + 1)}
              className="px-3 py-1.5 rounded-xl bg-primary/10 hover:bg-primary/20 text-xs font-bold text-primary flex items-center gap-1"
            >
              <span className="material-symbols-outlined text-sm">refresh</span>
              <span>Refresh</span>
            </button>
          </div>
        </div>

        {/* Truthful Server-Derived Inventory KPIs */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 tabular-nums">
          <div className="rounded-xl bg-surface-container-low border border-outline-variant p-3">
            <span className="text-xs font-medium text-on-surface-variant block">Tracked products</span>
            <p className="text-xl font-bold text-on-surface mt-0.5">
              {summary.initialized_listings}{' '}
              <span className="text-xs font-normal text-on-surface-variant">/ {summary.total_listings}</span>
            </p>
            <span className="text-xs text-on-surface-variant">Tracking enabled</span>
          </div>

          <div className="rounded-xl bg-surface-container-low border border-outline-variant p-3">
            <span className="text-xs font-medium text-on-surface-variant block">Allocated online</span>
            <p className="text-xl font-bold text-on-surface mt-0.5">{summary.total_allocated_units}</p>
            <span className="text-xs text-on-surface-variant">Set aside for orders</span>
          </div>

          <div className="rounded-xl bg-surface-container-low border border-outline-variant p-3">
            <span className="text-xs font-medium text-on-surface-variant block">Reserved for orders</span>
            <p className="text-xl font-bold text-tertiary mt-0.5">{summary.total_reserved_units}</p>
            <span className="text-xs text-on-surface-variant">Held for pending/accepted</span>
          </div>

          <div className="rounded-xl bg-secondary-container border border-secondary/30 p-3">
            <span className="text-xs font-semibold text-on-secondary-container block">Available to buy</span>
            <p className="text-xl font-bold text-on-secondary-container mt-0.5">{summary.total_available_units}</p>
            <span className="text-xs text-on-secondary-container/80">Ready for shoppers</span>
          </div>

          <div className="rounded-xl bg-error-container border border-error/25 p-3">
            <span className="text-xs font-semibold text-on-error-container block">Out of stock online</span>
            <p className="text-xl font-bold text-on-error-container mt-0.5">{summary.out_of_stock_listings}</p>
            <span className="text-xs text-on-error-container/80">
              Reserved-only: {summary.reserved_only_listings}
            </span>
          </div>

          <div className="rounded-xl bg-surface-container-low border border-outline-variant p-3">
            <span className="text-xs font-medium text-on-surface-variant block">Low-stock alerts</span>
            <p className="text-sm font-semibold text-on-surface mt-1">Not set up</p>
            <span className="text-xs text-on-surface-variant">
              Threshold alerts off
            </span>
          </div>
        </div>
      </div>

      {/* Subtabs */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1 bg-surface-container-low p-1 rounded-xl border border-outline-variant max-w-full">
          <button
            type="button"
            onClick={() => setSubTab('BALANCES')}
            className={`px-3.5 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 ${
              subTab === 'BALANCES'
                ? 'bg-surface-container-lowest text-primary shadow-xs'
                : 'text-on-surface-variant hover:text-on-surface'
            }`}
          >
            <span className="material-symbols-outlined text-sm">fact_check</span>
            <span>Product Stock ({summary.total_listings})</span>
          </button>

          <button
            type="button"
            onClick={() => setSubTab('RECEIPTS')}
            className={`px-3.5 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 ${
              subTab === 'RECEIPTS'
                ? 'bg-surface-container-lowest text-primary shadow-xs'
                : 'text-on-surface-variant hover:text-on-surface'
            }`}
          >
            <span className="material-symbols-outlined text-sm">receipt_long</span>
            <span>Record new stock received</span>
          </button>

          <button
            type="button"
            onClick={() => setSubTab('MOVEMENTS')}
            className={`px-3.5 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 ${
              subTab === 'MOVEMENTS'
                ? 'bg-surface-container-lowest text-primary shadow-xs'
                : 'text-on-surface-variant hover:text-on-surface'
            }`}
          >
            <span className="material-symbols-outlined text-sm">history</span>
            <span>Stock History</span>
          </button>
        </div>
      </div>

      {bannerSuccess && (
        <div className="rounded-xl bg-secondary/15 border border-secondary/30 px-4 py-3 text-xs font-semibold text-secondary flex items-center justify-between gap-2">
          <span>{bannerSuccess}</span>
          <button type="button" onClick={() => setBannerSuccess(null)} className="underline">
            Dismiss
          </button>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-xl bg-error/10 border border-error/30 px-4 py-3 text-xs font-semibold text-error flex items-center justify-between gap-2"
        >
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} className="underline">
            Dismiss
          </button>
        </div>
      )}

      {/* Subtab 1: Listing Inventory Management */}
      {subTab === 'BALANCES' && (
        <div className="bg-surface-container-lowest rounded-2xl border border-surface-container overflow-hidden flex flex-col">
          {/* Search & Filters */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setPage(0);
              setAppliedSearch(searchInput.trim());
            }}
            className="p-4 border-b border-surface-container bg-surface-container-low flex flex-wrap items-center gap-2.5"
          >
            <div className="flex-1 min-w-[200px] flex items-center gap-2">
              <input
                type="search"
                aria-label="Search store listings inventory"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search by listing title, product name, or variant..."
                className="w-full px-3 py-2 rounded-xl bg-surface-container-lowest border border-surface-container text-xs text-on-surface outline-none focus:ring-2 focus:ring-primary/40"
              />
              <button
                type="submit"
                className="px-3.5 py-2 rounded-xl bg-primary text-on-primary text-xs font-bold shrink-0"
              >
                Search
              </button>
            </div>

            <select
              aria-label="Filter inventory by category"
              value={categoryFilter}
              onChange={(e) => {
                setCategoryFilter(e.target.value);
                setPage(0);
              }}
              className="px-3 py-2 rounded-xl bg-surface-container-lowest border border-surface-container text-xs font-semibold text-on-surface"
            >
              <option value="">All Categories</option>
              {GROCERY_CATEGORY_OPTIONS.map((cat) => (
                <option key={cat.value} value={cat.value}>
                  {cat.label}
                </option>
              ))}
            </select>

            <select
              aria-label="Filter inventory by stock status"
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value as '' | InventoryStockStatus);
                setPage(0);
              }}
              className="px-3 py-2 rounded-xl bg-surface-container-lowest border border-surface-container text-xs font-semibold text-on-surface"
            >
              <option value="">All Stock Statuses</option>
              <option value="IN_STOCK">In Stock Online</option>
              <option value="RESERVED_ONLY">Reserved Only</option>
              <option value="OUT_OF_STOCK">Out of Stock Online</option>
            </select>

            <label className="flex items-center gap-1.5 text-xs font-semibold text-on-surface-variant cursor-pointer px-2">
              <input
                type="checkbox"
                checked={includeArchived}
                onChange={(e) => {
                  setIncludeArchived(e.target.checked);
                  setPage(0);
                }}
                className="rounded border-outline"
              />
              <span>Show Archived</span>
            </label>
          </form>

          {loading ? (
            <div className="p-8 text-center text-xs text-on-surface-variant">
              Loading online inventory for {activeStore.businessName}...
            </div>
          ) : items.length === 0 ? (
            <div className="p-8 text-center flex flex-col items-center gap-2">
              <span className="material-symbols-outlined text-3xl text-outline">inventory_2</span>
              <p className="text-sm font-bold text-on-surface">No Store Listings Match</p>
              <p className="text-xs text-on-surface-variant max-w-md">
                {appliedSearch || categoryFilter || statusFilter
                  ? 'Try clearing your search or status/category filters.'
                  : 'Create active catalogue listings for this store first, then explicitly initialize or allocate online stock here.'}
              </p>
              <button
                type="button"
                onClick={() => onNavigateTab('CATALOGUE')}
                className="mt-1 px-3.5 py-1.5 rounded-xl bg-primary text-on-primary text-xs font-bold"
              >
                Open Store Catalogue
              </button>
            </div>
          ) : (
            <div className="divide-y divide-surface-container">
              {items.map((item) => {
                const statusMeta = getInventoryStatusMeta(item.stock_status, item.inventory_initialized);
                const firstImage =
                  Array.isArray(item.images) && typeof item.images[0] === 'string'
                    ? item.images[0]
                    : null;
                const isArchived = item.listing_status !== 'ACTIVE';
                const isGlobal = Boolean(item.catalogue_product_id);

                return (
                  <div
                    key={item.listing_id}
                    className="p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4 hover:bg-surface-container-low/50"
                  >
                    {/* Product Identity */}
                    <div className="flex items-start gap-3 min-w-0 flex-1">
                      <div className="w-12 h-12 rounded-xl bg-surface-container border border-surface-container flex items-center justify-center overflow-hidden shrink-0">
                        {firstImage ? (
                          <img
                            src={firstImage}
                            alt={item.listing_title}
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <span className="material-symbols-outlined text-outline">shopping_bag</span>
                        )}
                      </div>

                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <h4 className="font-bold text-sm text-on-surface truncate">
                            {item.listing_title}
                          </h4>
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${statusMeta.toneClass}`}
                          >
                            {statusMeta.label}
                          </span>
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-surface-container text-on-surface-variant">
                            {isGlobal ? 'Global Catalogue' : 'Store-Specific'}
                          </span>
                          {isArchived && (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-error/15 text-error">
                              ARCHIVED
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-on-surface-variant mt-0.5">
                          {item.product_name || 'Product'}
                          {item.variant_name ? ` • Variant: ${item.variant_name}` : ' • Standard / No Variant'}
                          {item.category ? ` • ${getGroceryCategoryLabel(item.category)}` : ''}
                        </p>
                        <p className="text-[11px] text-outline mt-0.5">
                          Last movement:{' '}
                          {item.last_movement_at
                            ? new Date(item.last_movement_at).toLocaleString()
                            : 'No stock movements recorded yet'}
                        </p>
                      </div>
                    </div>

                    {/* Quantities */}
                    <div className="grid grid-cols-3 gap-4 sm:gap-6 shrink-0 bg-surface-container-low px-3.5 py-2 rounded-xl border border-surface-container text-center">
                      <div>
                        <span className="block text-[10px] font-semibold text-outline uppercase">
                          Allocated
                        </span>
                        <strong className="text-sm text-on-surface">{item.allocated_quantity}</strong>
                      </div>
                      <div>
                        <span className="block text-[10px] font-semibold text-outline uppercase">
                          Reserved
                        </span>
                        <strong className="text-sm text-amber-700">{item.reserved_quantity}</strong>
                      </div>
                      <div>
                        <span className="block text-[10px] font-semibold text-outline uppercase">
                          Available
                        </span>
                        <strong className="text-sm text-secondary">{item.available_quantity}</strong>
                      </div>
                    </div>

                    {/* Explicit Seller Actions */}
                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      {!item.inventory_initialized && canWrite && !isArchived && (
                        <button
                          type="button"
                          disabled={initializingListingId === item.listing_id}
                          onClick={() => void handleInitializeListing(item)}
                          className="px-2.5 py-1.5 rounded-lg bg-surface-container text-on-surface hover:bg-surface-container-high text-xs font-bold disabled:opacity-50"
                        >
                          {initializingListingId === item.listing_id
                            ? 'Initializing...'
                            : 'Initialize (0)'}
                        </button>
                      )}

                      {canWrite && !isArchived && (
                        <>
                          <button
                            type="button"
                            onClick={() =>
                              setActionModal({ listing: item, mode: 'ONLINE_ALLOCATION' })
                            }
                            className="px-2.5 py-1.5 rounded-lg bg-primary text-on-primary text-xs font-bold"
                          >
                            + Allocate
                          </button>

                          {item.inventory_initialized && (
                            <>
                              <button
                                type="button"
                                onClick={() =>
                                  setActionModal({ listing: item, mode: 'ALLOCATION_REDUCTION' })
                                }
                                className="px-2.5 py-1.5 rounded-lg bg-surface-container-low border border-surface-container text-xs font-bold text-on-surface hover:border-primary/50"
                              >
                                − Reduce
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  setActionModal({ listing: item, mode: 'WALK_IN_CONSUMPTION' })
                                }
                                className="px-2.5 py-1.5 rounded-lg bg-surface-container-low border border-surface-container text-xs font-bold text-on-surface hover:border-primary/50"
                              >
                                Walk-in
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  setActionModal({ listing: item, mode: 'DAMAGE_EXPIRY' })
                                }
                                className="px-2.5 py-1.5 rounded-lg bg-surface-container-low border border-surface-container text-xs font-bold text-error hover:border-error/40"
                              >
                                Damage/Expiry
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  setActionModal({ listing: item, mode: 'CORRECTION' })
                                }
                                className="px-2.5 py-1.5 rounded-lg bg-surface-container-low border border-surface-container text-xs font-bold text-on-surface hover:border-primary/50"
                              >
                                Correction
                              </button>
                            </>
                          )}
                        </>
                      )}

                      <button
                        type="button"
                        onClick={() => {
                          setMovementListingFilter({
                            id: item.listing_id,
                            title: item.listing_title
                          });
                          setSubTab('MOVEMENTS');
                        }}
                        className="px-2.5 py-1.5 rounded-lg bg-surface-container-low border border-surface-container text-xs font-bold text-primary hover:bg-primary/5"
                      >
                        History
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {totalPages > 1 && (
            <div className="px-4 py-3 border-t border-surface-container flex items-center justify-between text-xs bg-surface-container-low">
              <span>
                Showing {page * pageSize + 1}–{Math.min((page + 1) * pageSize, totalCount)} of{' '}
                {totalCount} listing(s)
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={page === 0}
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                  className="px-3 py-1 rounded-lg bg-surface-container disabled:opacity-40 font-semibold"
                >
                  Previous
                </button>
                <button
                  type="button"
                  disabled={page + 1 >= totalPages}
                  onClick={() => setPage((p) => p + 1)}
                  className="px-3 py-1 rounded-lg bg-surface-container disabled:opacity-40 font-semibold"
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Subtab 2: Supplier Receipts */}
      {subTab === 'RECEIPTS' && (
        <SupplierReceiptsPanel
          apiUrl={apiUrl}
          token={token}
          activeStore={activeStore}
          canWrite={canWrite}
          activeListings={receiptPickerListings}
          onAllocateFromReceiptItem={(p) => void handleAllocateFromReceiptItem(p)}
          onAuthExpired={onAuthExpired}
          refreshSignal={refreshSignal}
        />
      )}

      {/* Subtab 3: Immutable Stock Movement History */}
      {subTab === 'MOVEMENTS' && (
        <StockMovementsPanel
          apiUrl={apiUrl}
          token={token}
          activeStore={activeStore}
          filterListingId={movementListingFilter?.id || null}
          filterListingTitle={movementListingFilter?.title || null}
          onClearListingFilter={() => setMovementListingFilter(null)}
          onAuthExpired={onAuthExpired}
          refreshSignal={refreshSignal}
        />
      )}

      {/* Explicit Allocation & Adjustment Modal */}
      {actionModal && (
        <InventoryActionModal
          apiUrl={apiUrl}
          token={token}
          activeStore={activeStore}
          listing={actionModal.listing}
          initialMode={actionModal.mode}
          preselectedReceiptItemId={actionModal.preselectedReceiptItemId || null}
          onClose={() => setActionModal(null)}
          onSuccess={(message) => {
            setActionModal(null);
            setBannerSuccess(message);
            setRefreshSignal((s) => s + 1);
          }}
          onAuthExpired={onAuthExpired}
        />
      )}
    </section>
  );
};
