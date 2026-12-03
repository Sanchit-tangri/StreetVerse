import React, { useCallback, useEffect, useRef, useState } from 'react';
import { io, Socket } from 'socket.io-client';
import { AuthorizedSellerStore, hasSellerPermission } from '../../utils/sellerSession';
import {
  acceptSellerOrder,
  confirmSellerPickupCollection,
  extractFulfilmentBuyerSummary,
  fetchSellerOrderDelivery,
  fetchSellerOrderDetail,
  fetchSellerOrders,
  formatInrFromMinor,
  formatSellerFulfilmentOptionLabel,
  formatShortOrderId,
  getSellerFulfilmentStageMeta,
  getSellerOrderErrorMessage,
  getSellerOrderStatusMeta,
  getSellerPaymentStatusMeta,
  markSellerOrderReadyForPickup,
  rejectSellerOrder,
  SellerDelivery,
  SellerOrderDetailRecord,
  SellerOrderStatus,
  SellerOrderSummaryMetrics,
  SellerOrderSummaryRecord,
  startSellerOrderPacking
} from '../../utils/sellerOrders';
import { SellerOrderActionModal } from './SellerOrderActionModal';
import { SellerOrderDetailPanel } from './SellerOrderDetailPanel';

export interface SellerOrdersWorkspaceProps {
  apiUrl: string;
  token: string;
  activeStore: AuthorizedSellerStore;
  onAuthExpired: (message?: string) => void;
  onOrderActionSuccess?: () => void;
}

const EMPTY_SUMMARY: SellerOrderSummaryMetrics = {
  totalOrders: 0,
  pendingCount: 0,
  acceptedCount: 0,
  rejectedCount: 0,
  cancelledCount: 0,
  pendingSubtotalMinor: 0
};

const STATUS_FILTER_TABS: ReadonlyArray<{
  value: '' | SellerOrderStatus;
  label: string;
}> = [
  { value: '', label: 'All Orders' },
  { value: 'PENDING', label: 'New Orders' },
  { value: 'ACCEPTED', label: 'Accepted' },
  { value: 'REJECTED', label: 'Rejected' },
  { value: 'CANCELLED', label: 'Buyer Cancelled' },
  { value: 'EXPIRED', label: 'Payment Expired' }
];

export const SellerOrdersWorkspace: React.FC<SellerOrdersWorkspaceProps> = ({
  apiUrl,
  token,
  activeStore,
  onAuthExpired,
  onOrderActionSuccess
}) => {
  const canManageOrders = hasSellerPermission(activeStore, 'ORDER_MANAGE');

  const [orders, setOrders] = useState<SellerOrderSummaryRecord[]>([]);
  const [summary, setSummary] = useState<SellerOrderSummaryMetrics>(EMPTY_SUMMARY);
  const [totalCount, setTotalCount] = useState(0);
  const [statusFilter, setStatusFilter] = useState<'' | SellerOrderStatus>('');
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [page, setPage] = useState(0);
  const pageSize = 15;

  const [loadingList, setLoadingList] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<SellerOrderDetailRecord | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [delivery, setDelivery] = useState<SellerDelivery | null>(null);
  const [deliveryLoading, setDeliveryLoading] = useState(false);
  const [deliveryError, setDeliveryError] = useState<string | null>(null);
  const [deliverySimulationEnabled, setDeliverySimulationEnabled] = useState(true);
  const [packingSubmitting, setPackingSubmitting] = useState(false);
  const [readySubmitting, setReadySubmitting] = useState(false);
  const [collectionSubmitting, setCollectionSubmitting] = useState(false);

  const [actionModal, setActionModal] = useState<{
    mode: 'ACCEPT' | 'REJECT';
    order: SellerOrderSummaryRecord;
  } | null>(null);
  const [actionSubmitting, setActionSubmitting] = useState(false);
  const [actionModalError, setActionModalError] = useState<string | null>(null);
  const [bannerSuccess, setBannerSuccess] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const activeStoreIdRef = useRef(activeStore.id);
  activeStoreIdRef.current = activeStore.id;

  const selectedOrderIdRef = useRef(selectedOrderId);
  selectedOrderIdRef.current = selectedOrderId;

  // Strictly wipe all previous store order state & open dialogs on store switch
  useEffect(() => {
    setOrders([]);
    setSummary(EMPTY_SUMMARY);
    setTotalCount(0);
    setStatusFilter('');
    setSearchInput('');
    setAppliedSearch('');
    setPage(0);
    setListError(null);
    setSelectedOrderId(null);
    setSelectedDetail(null);
    setLoadingDetail(false);
    setDetailError(null);
    setDelivery(null);
    setDeliveryLoading(false);
    setDeliveryError(null);
    setDeliverySimulationEnabled(true);
    setReadySubmitting(false);
    setActionModal(null);
    setActionSubmitting(false);
    setActionModalError(null);
    setBannerSuccess(null);
    setBannerError(null);
  }, [activeStore.id]);

  const loadOrders = useCallback(
    async (signal?: AbortSignal) => {
      if (!canManageOrders) {
        setLoadingList(false);
        return;
      }
      const requestedStoreId = activeStore.id;
      setLoadingList(true);
      setListError(null);

      const res = await fetchSellerOrders({
        apiUrl,
        token,
        activeStore,
        status: statusFilter,
        q: appliedSearch || undefined,
        limit: pageSize,
        offset: page * pageSize,
        signal
      });

      if (res.aborted || activeStoreIdRef.current !== requestedStoreId) return;
      setLoadingList(false);

      if (res.authExpired) {
        onAuthExpired(res.error || undefined);
        return;
      }
      if (!res.ok || !res.data) {
        setListError(getSellerOrderErrorMessage(res, 'Failed to load store orders.'));
        return;
      }

      setOrders(res.data.orders);
      setTotalCount(res.data.total);
      if (res.data.summary) {
        setSummary(res.data.summary);
      }
    },
    [canManageOrders, apiUrl, token, activeStore, statusFilter, appliedSearch, page, onAuthExpired]
  );

  const loadOrderDetail = useCallback(
    async (orderId: string, signal?: AbortSignal) => {
      if (!canManageOrders || !orderId) return;
      const requestedStoreId = activeStore.id;
      setLoadingDetail(true);
      setDetailError(null);

      const res = await fetchSellerOrderDetail({
        apiUrl,
        token,
        activeStore,
        orderId,
        signal
      });

      if (res.aborted || activeStoreIdRef.current !== requestedStoreId) return;
      if (selectedOrderIdRef.current !== orderId) return;
      setLoadingDetail(false);

      if (res.authExpired) {
        onAuthExpired(res.error || undefined);
        return;
      }
      if (!res.ok || !res.data) {
        setDetailError(getSellerOrderErrorMessage(res, 'Unable to load order details.'));
        return;
      }

      setSelectedDetail(res.data.order);
    },
    [canManageOrders, apiUrl, token, activeStore, onAuthExpired]
  );

  const loadDelivery = useCallback(
    async (orderId: string, signal?: AbortSignal) => {
      if (!canManageOrders || !orderId) return;
      const requestedStoreId = activeStore.id;
      setDeliveryLoading(true);
      setDeliveryError(null);

      const res = await fetchSellerOrderDelivery({
        apiUrl,
        token,
        activeStore,
        orderId,
        signal
      });

      if (res.aborted || activeStoreIdRef.current !== requestedStoreId) return;
      if (selectedOrderIdRef.current !== orderId) return;
      setDeliveryLoading(false);

      if (res.authExpired) {
        onAuthExpired(res.error || undefined);
        return;
      }
      if (!res.ok || !res.data) {
        setDeliveryError(getSellerOrderErrorMessage(res, 'Unable to load delivery information.'));
        return;
      }
      setDelivery(res.data.delivery);
      setDeliverySimulationEnabled(res.data.simulationEnabled);
    },
    [canManageOrders, apiUrl, token, activeStore, onAuthExpired]
  );

  const handleMarkReadyForPickup = async () => {
    if (!selectedDetail || readySubmitting) return;
    const requestedStoreId = activeStore.id;
    const orderId = selectedDetail.id;

    setReadySubmitting(true);
    setBannerError(null);
    setBannerSuccess(null);

    const res = await markSellerOrderReadyForPickup({
      apiUrl,
      token,
      activeStore,
      orderId
    });

    if (activeStoreIdRef.current !== requestedStoreId) return;
    setReadySubmitting(false);

    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }

    if (!res.ok || !res.data) {
      const msg = getSellerOrderErrorMessage(res, 'Failed to mark order ready for pickup.');
      setBannerError(msg);
      if (
        res.code === 'ORDER_NOT_ACCEPTED' ||
        res.code === 'DELIVERY_CANCELLED' ||
        res.code === 'INVALID_DELIVERY_TRANSITION'
      ) {
        setRefreshTick((t) => t + 1);
      }
      return;
    }

    setDelivery(res.data.delivery);
    setDeliverySimulationEnabled(res.data.simulationEnabled);
    if (res.data.delivery) {
      setBannerSuccess(
        `Order #${formatShortOrderId(orderId)} marked ready for pickup. DEMO delivery ${res.data.delivery.partnerReference} assigned to ${res.data.delivery.partnerName} (SIMULATED — no real courier).`
      );
    } else {
      setBannerSuccess(
        `Order #${formatShortOrderId(orderId)} marked Ready for Customer Collection at store counter.`
      );
    }
    setRefreshTick((t) => t + 1);
    onOrderActionSuccess?.();
  };

  const handleStartPacking = async () => {
    if (!selectedDetail || packingSubmitting) return;
    const requestedStoreId = activeStore.id;
    const orderId = selectedDetail.id;

    setPackingSubmitting(true);
    setBannerError(null);
    setBannerSuccess(null);

    const res = await startSellerOrderPacking({
      apiUrl,
      token,
      activeStore,
      orderId
    });
    if (activeStoreIdRef.current !== requestedStoreId) return;
    setPackingSubmitting(false);

    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok || !res.data) {
      setBannerError(getSellerOrderErrorMessage(res, 'Could not start packing for this order.'));
      if (res.status === 409) setRefreshTick((t) => t + 1);
      return;
    }
    setBannerSuccess(`Packing started for order #${formatShortOrderId(orderId)}.`);
    setRefreshTick((t) => t + 1);
    onOrderActionSuccess?.();
  };

  const handleConfirmCollection = async () => {
    if (!selectedDetail || collectionSubmitting) return;
    const requestedStoreId = activeStore.id;
    const orderId = selectedDetail.id;

    setCollectionSubmitting(true);
    setBannerError(null);
    setBannerSuccess(null);

    const res = await confirmSellerPickupCollection({
      apiUrl,
      token,
      activeStore,
      orderId
    });
    if (activeStoreIdRef.current !== requestedStoreId) return;
    setCollectionSubmitting(false);

    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok || !res.data) {
      setBannerError(getSellerOrderErrorMessage(res, 'Could not confirm customer pickup collection.'));
      if (res.status === 409) setRefreshTick((t) => t + 1);
      return;
    }
    setBannerSuccess(`Store pickup collection confirmed for order #${formatShortOrderId(orderId)}.`);
    setRefreshTick((t) => t + 1);
    onOrderActionSuccess?.();
  };

  useEffect(() => {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    void loadOrders(controller?.signal);
    return () => {
      controller?.abort();
    };
  }, [loadOrders, refreshTick]);

  useEffect(() => {
    if (!selectedOrderId || !canManageOrders) {
      setSelectedDetail(null);
      setDetailError(null);
      setLoadingDetail(false);
      setDelivery(null);
      setDeliveryError(null);
      return;
    }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    void loadOrderDetail(selectedOrderId, controller?.signal);
    void loadDelivery(selectedOrderId, controller?.signal);
    return () => {
      controller?.abort();
    };
  }, [selectedOrderId, canManageOrders, loadOrderDetail, loadDelivery, refreshTick]);

  // Poll persisted delivery state while the order is in fulfilment and not terminal.
  useEffect(() => {
    if (!selectedOrderId || !canManageOrders || !deliverySimulationEnabled) return;
    if (selectedDetail?.status !== 'ACCEPTED') return;
    if (delivery && (delivery.status === 'DELIVERED' || delivery.status === 'CANCELLED')) return;
    const timer = setInterval(() => {
      void loadDelivery(selectedOrderId);
    }, 10000);
    return () => clearInterval(timer);
  }, [
    selectedOrderId,
    canManageOrders,
    deliverySimulationEnabled,
    selectedDetail?.status,
    delivery?.status,
    delivery?.id,
    loadDelivery
  ]);

  // Subscribe to Socket.IO /discovery for real-time order.updated events for this store.
  useEffect(() => {
    if (typeof window === 'undefined' || !token || !activeStore?.id || !canManageOrders) return;
    const baseUrl = apiUrl.replace(/\/+$/, '');
    const socket: Socket = io(`${baseUrl}/discovery`, {
      auth: { token },
      extraHeaders: { 'ngrok-skip-browser-warning': 'true' },
      transports: ['websocket', 'polling'],
      reconnection: true
    });
    socket.on('order.updated', (payload: Record<string, unknown>) => {
      if (!payload || typeof payload !== 'object') return;
      const storeId = typeof payload.storeId === 'string' ? payload.storeId : undefined;
      if (!storeId || storeId === activeStore.id) {
        setRefreshTick((t) => t + 1);
      }
    });
    return () => {
      socket.removeAllListeners();
      socket.disconnect();
    };
  }, [apiUrl, token, activeStore?.id, canManageOrders]);

  const handleConfirmAccept = async () => {
    if (!actionModal || actionSubmitting) return;
    const requestedStoreId = activeStore.id;
    const targetOrderId = actionModal.order.id;

    setActionSubmitting(true);
    setActionModalError(null);
    setBannerError(null);
    setBannerSuccess(null);

    const res = await acceptSellerOrder({
      apiUrl,
      token,
      activeStore,
      orderId: targetOrderId
    });

    if (activeStoreIdRef.current !== requestedStoreId) return;
    setActionSubmitting(false);

    if (res.authExpired) {
      setActionModal(null);
      onAuthExpired(res.error || undefined);
      return;
    }

    if (!res.ok || !res.data) {
      const msg = getSellerOrderErrorMessage(res, 'Failed to accept order.');
      if (res.code === 'ORDER_ALREADY_ACTIONED') {
        setActionModal(null);
        setBannerError(msg);
        setRefreshTick((t) => t + 1);
      } else {
        setActionModalError(msg);
      }
      return;
    }

    setActionModal(null);
    setSelectedDetail(res.data.order);
    setBannerSuccess(
      `Order #${formatShortOrderId(res.data.order.id)} accepted (${res.data.order.status}). Reservation remains HELD and ${res.data.order.paymentMethod} payment stays ${res.data.order.paymentStatus}. Buyer notified.`
    );
    setRefreshTick((t) => t + 1);
    onOrderActionSuccess?.();
  };

  const handleConfirmReject = async (reason: string) => {
    if (!actionModal || actionSubmitting) return;
    const requestedStoreId = activeStore.id;
    const targetOrderId = actionModal.order.id;

    setActionSubmitting(true);
    setActionModalError(null);
    setBannerError(null);
    setBannerSuccess(null);

    const res = await rejectSellerOrder({
      apiUrl,
      token,
      activeStore,
      orderId: targetOrderId,
      reason
    });

    if (activeStoreIdRef.current !== requestedStoreId) return;
    setActionSubmitting(false);

    if (res.authExpired) {
      setActionModal(null);
      onAuthExpired(res.error || undefined);
      return;
    }

    if (!res.ok || !res.data) {
      const msg = getSellerOrderErrorMessage(res, 'Failed to reject order.');
      if (res.code === 'ORDER_ALREADY_ACTIONED') {
        setActionModal(null);
        setBannerError(msg);
        setRefreshTick((t) => t + 1);
      } else {
        setActionModalError(msg);
      }
      return;
    }

    setActionModal(null);
    setSelectedDetail(res.data.order);
    setBannerSuccess(
      `Order #${formatShortOrderId(res.data.order.id)} rejected. Reserved online stock has been released back to inventory and Buyer notified.`
    );
    setRefreshTick((t) => t + 1);
    onOrderActionSuccess?.();
  };

  if (!canManageOrders) {
    return (
      <div className="bg-surface-container-lowest border border-surface-container rounded-2xl p-space-lg shadow-xs">
        <div className="flex items-start gap-3">
          <span className="material-symbols-outlined text-2xl text-amber-600 w-6 overflow-hidden text-center shrink-0">
            lock
          </span>
          <div>
            <h2 className="font-headline-sm text-headline-sm font-bold text-on-surface">
              Order Management Access Restricted
            </h2>
            <p className="text-xs text-on-surface-variant mt-1">
              Your account role (<strong>{activeStore.role}</strong>) at{' '}
              <strong>{activeStore.businessName}</strong> does not include{' '}
              <code className="font-mono">ORDER_MANAGE</code> permission. Ask the Store Owner to grant
              order management permissions.
            </p>
          </div>
        </div>
      </div>
    );
  }

  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));

  return (
    <div className="flex flex-col gap-space-md min-w-0">
      {/* Header & Refresh */}
      <div className="bg-surface-container-lowest border border-surface-container rounded-2xl p-space-md sm:p-space-lg shadow-xs flex flex-col gap-space-md min-w-0">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="font-headline-sm text-headline-sm font-bold text-on-surface">
              Store Order Management
            </h2>
            <p className="text-xs text-on-surface-variant mt-0.5">
              Review incoming orders for <strong>{activeStore.businessName}</strong>, accept eligible{' '}
              <code className="font-mono">ORDER_PLACED</code> orders, or reject with a mandatory reason to
              release reserved online stock.
            </p>
          </div>

          <button
            type="button"
            onClick={() => setRefreshTick((t) => t + 1)}
            disabled={loadingList}
            className="self-start sm:self-auto px-3.5 py-2 rounded-xl bg-surface-container-low hover:bg-surface-container border border-surface-container text-xs font-bold text-on-surface inline-flex items-center gap-1.5 disabled:opacity-40 shrink-0"
          >
            <span className="material-symbols-outlined text-base text-primary w-4 overflow-hidden text-center shrink-0">
              refresh
            </span>
            <span>Refresh Orders</span>
          </button>
        </div>

        {/* Store Summary Metrics */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-space-sm">
          <div className="min-w-0 rounded-xl bg-surface-container-low border border-surface-container p-space-sm">
            <p className="text-[11px] font-semibold text-outline">Total Store Orders</p>
            <p className="font-headline-sm text-lg font-bold text-on-surface mt-0.5">
              {summary.totalOrders}
            </p>
          </div>
          <div className="min-w-0 rounded-xl bg-amber-500/10 border border-amber-500/25 p-space-sm">
            <p className="text-[11px] font-semibold text-amber-800 dark:text-amber-300">
              New Orders Awaiting Decision
            </p>
            <p className="font-headline-sm text-lg font-bold text-on-surface mt-0.5">
              {summary.pendingCount}
            </p>
            <p className="text-[11px] text-outline mt-0.5 truncate">
              Value: {formatInrFromMinor(summary.pendingSubtotalMinor)}
            </p>
          </div>
          <div className="min-w-0 rounded-xl bg-secondary/10 border border-secondary/25 p-space-sm">
            <p className="text-[11px] font-semibold text-secondary">Accepted Orders</p>
            <p className="font-headline-sm text-lg font-bold text-on-surface mt-0.5">
              {summary.acceptedCount}
            </p>
          </div>
          <div className="min-w-0 rounded-xl bg-surface-container-low border border-surface-container p-space-sm">
            <p className="text-[11px] font-semibold text-outline">Rejected / Buyer Cancelled</p>
            <p className="font-headline-sm text-lg font-bold text-on-surface mt-0.5">
              {summary.rejectedCount} / {summary.cancelledCount}
            </p>
          </div>
        </div>

        {/* Status Filter Chips & Order ID Search */}
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 pt-2 border-t border-surface-container">
          <div className="flex items-center gap-1.5 flex-wrap">
            {STATUS_FILTER_TABS.map((tab) => {
              const active = statusFilter === tab.value;
              return (
                <button
                  key={tab.value || 'ALL'}
                  type="button"
                  onClick={() => {
                    setStatusFilter(tab.value);
                    setPage(0);
                  }}
                  className={`px-3 py-1.5 rounded-full text-[11px] font-bold border transition-colors ${
                    active
                      ? 'bg-primary text-on-primary border-primary'
                      : 'bg-surface-container-low text-on-surface-variant border-surface-container hover:bg-surface-container'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              setAppliedSearch(searchInput.trim());
              setPage(0);
            }}
            className="flex items-center gap-2 w-full lg:w-auto"
          >
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search by Order ID or buyer..."
              aria-label="Search orders by order ID or buyer name"
              className="flex-1 lg:w-64 min-w-0 rounded-xl border border-surface-container bg-surface-container-lowest px-3 py-1.5 text-xs text-on-surface outline-none focus:ring-2 focus:ring-primary/40"
            />
            <button
              type="submit"
              className="px-3 py-1.5 rounded-xl bg-primary text-on-primary text-xs font-bold shrink-0"
            >
              Search
            </button>
            {(appliedSearch || searchInput) && (
              <button
                type="button"
                onClick={() => {
                  setSearchInput('');
                  setAppliedSearch('');
                  setPage(0);
                }}
                className="px-2.5 py-1.5 rounded-xl bg-surface-container text-xs font-semibold text-on-surface shrink-0"
              >
                Clear
              </button>
            )}
          </form>
        </div>
      </div>

      {/* Feedback Banners */}
      {bannerSuccess && (
        <div
          role="status"
          className="rounded-xl bg-secondary/10 border border-secondary/30 px-space-md py-space-sm text-xs font-semibold text-secondary flex items-center justify-between gap-2"
        >
          <span>{bannerSuccess}</span>
          <button
            type="button"
            onClick={() => setBannerSuccess(null)}
            className="text-on-surface underline text-[11px] shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {bannerError && (
        <div
          role="alert"
          className="rounded-xl bg-error/10 border border-error/30 px-space-md py-space-sm text-xs font-semibold text-error flex items-center justify-between gap-2"
        >
          <span>{bannerError}</span>
          <button
            type="button"
            onClick={() => setBannerError(null)}
            className="underline text-[11px] shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {listError && (
        <div
          role="alert"
          className="rounded-2xl bg-error/10 border border-error/30 p-space-md text-xs text-error flex items-center justify-between gap-3"
        >
          <span className="font-semibold">{listError}</span>
          <button
            type="button"
            onClick={() => setRefreshTick((t) => t + 1)}
            className="px-3 py-1.5 rounded-lg bg-error text-on-error font-bold shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {/* Master-Detail Split Layout */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-space-md items-start">
        {/* Left List */}
        <section
          className={`xl:col-span-5 flex flex-col gap-space-sm min-w-0 ${
            selectedOrderId ? 'hidden xl:flex' : 'flex'
          }`}
        >
          {loadingList ? (
            <div className="rounded-2xl bg-surface-container-lowest border border-surface-container p-space-lg text-center text-xs text-on-surface-variant flex items-center justify-center gap-2">
              <span className="material-symbols-outlined text-primary animate-spin w-5 overflow-hidden text-center">
                progress_activity
              </span>
              <span>Loading store orders...</span>
            </div>
          ) : orders.length === 0 ? (
            <div className="rounded-2xl bg-surface-container-lowest border border-dashed border-surface-container p-space-xl text-center flex flex-col items-center gap-2">
              <span className="material-symbols-outlined text-3xl text-outline w-8 overflow-hidden text-center">
                receipt_long
              </span>
              <h3 className="text-sm font-bold text-on-surface">
                {appliedSearch || statusFilter ? 'No Matching Orders Found' : 'No Orders Received Yet'}
              </h3>
              <p className="text-xs text-on-surface-variant max-w-sm">
                {appliedSearch || statusFilter
                  ? 'No orders match the current filter or search query in this store.'
                  : `New buyer orders placed against ${activeStore.businessName} will appear here.`}
              </p>
            </div>
          ) : (
            orders.map((ord) => {
              const stageMeta = getSellerFulfilmentStageMeta(ord);
              const payMeta = getSellerPaymentStatusMeta(
                ord.paymentMethod,
                ord.paymentStatus,
                ord.isDemoPaymentApproved,
                ord.effectiveDemoPaymentMethod
              );
              const buyerSummary = extractFulfilmentBuyerSummary(ord);
              const isSelected = selectedOrderId === ord.id;
              const fulfilmentLabel = formatSellerFulfilmentOptionLabel(ord.fulfilmentOption);
              return (
                <div
                  key={ord.id}
                  data-testid={`seller-order-card-${ord.id}`}
                  className={`rounded-2xl border p-space-md transition-all flex flex-col gap-2.5 min-w-0 ${
                    isSelected
                      ? 'bg-primary/5 border-primary shadow-sm'
                      : 'bg-surface-container-lowest border-surface-container hover:border-primary/40'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2 min-w-0">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold ${stageMeta.badgeClass}`}
                        >
                          <span className={`w-1.5 h-1.5 rounded-full ${stageMeta.dotClass}`} />
                          <span>{stageMeta.label}</span>
                        </span>
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-primary/10 text-primary">
                          {fulfilmentLabel}
                        </span>
                        <span className="text-[11px] font-mono text-outline">
                          #{formatShortOrderId(ord.id)}
                        </span>
                      </div>
                      <p className="text-sm font-bold text-on-surface mt-1 truncate">
                        {buyerSummary.recipientName}
                      </p>
                      <p className="text-[11px] text-outline mt-0.5">
                        {new Date(ord.placedAt).toLocaleString()}
                      </p>
                    </div>

                    <div className="text-right shrink-0">
                      <p className="font-headline-sm text-base font-bold text-on-surface">
                        {formatInrFromMinor(ord.totalMinor)}
                      </p>
                      <p className="text-[11px] text-on-surface-variant">
                        {ord.itemCount ?? '—'} line{(ord.itemCount ?? 1) === 1 ? '' : 's'}
                        {ord.totalUnits !== undefined ? ` · ${ord.totalUnits} units` : ''}
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-surface-container text-[11px]">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="font-semibold text-on-surface">{ord.paymentMethod}</span>
                      <span className={`px-2 py-0.5 rounded-full font-bold ${payMeta.toneClass}`}>
                        {payMeta.statusLabel}
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5 flex-wrap">
                      {ord.status === 'PENDING' && (
                        <>
                          <button
                            type="button"
                            disabled={actionSubmitting}
                            onClick={() => {
                              setActionModalError(null);
                              setActionModal({ mode: 'ACCEPT', order: ord });
                            }}
                            className="px-2.5 py-1 rounded-lg bg-secondary text-on-secondary font-bold disabled:opacity-40"
                          >
                            Accept
                          </button>
                          <button
                            type="button"
                            disabled={actionSubmitting}
                            onClick={() => {
                              setActionModalError(null);
                              setActionModal({ mode: 'REJECT', order: ord });
                            }}
                            className="px-2.5 py-1 rounded-lg bg-error/15 text-error font-bold disabled:opacity-40"
                          >
                            Reject
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        onClick={() => setSelectedOrderId(ord.id)}
                        className="px-2.5 py-1 rounded-lg bg-primary/10 text-primary font-bold hover:bg-primary/20"
                      >
                        {isSelected ? 'Viewing' : 'Inspect Details'}
                      </button>
                    </div>
                  </div>
                </div>
              );
            })
          )}

          {/* Pagination */}
          {totalCount > pageSize && (
            <div className="rounded-xl bg-surface-container-lowest border border-surface-container px-space-md py-space-sm flex items-center justify-between gap-2 text-xs text-on-surface-variant">
              <span>
                Page {page + 1} of {totalPages} ({totalCount} total)
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={page === 0 || loadingList}
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                  className="px-3 py-1 rounded-lg bg-surface-container font-semibold disabled:opacity-40"
                >
                  Previous
                </button>
                <button
                  type="button"
                  disabled={(page + 1) * pageSize >= totalCount || loadingList}
                  onClick={() => setPage((p) => p + 1)}
                  className="px-3 py-1 rounded-lg bg-surface-container font-semibold disabled:opacity-40"
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </section>

        {/* Right Detail Panel */}
        <section
          className={`xl:col-span-7 min-w-0 ${
            selectedOrderId ? 'block' : 'hidden xl:block'
          }`}
        >
          {!selectedOrderId ? (
            <div className="rounded-2xl bg-surface-container-lowest border border-dashed border-surface-container p-space-xl text-center flex flex-col items-center gap-2">
              <span className="material-symbols-outlined text-4xl text-outline w-10 overflow-hidden text-center">
                fact_check
              </span>
              <h3 className="text-sm font-bold text-on-surface">Select an Order to Inspect</h3>
              <p className="text-xs text-on-surface-variant max-w-md">
                Choose an order from the list to inspect immutable line-item snapshots, buyer delivery
                details, payment status, online stock reservation status, and accept or reject actions.
              </p>
            </div>
          ) : loadingDetail && !selectedDetail ? (
            <div className="rounded-2xl bg-surface-container-lowest border border-surface-container p-space-xl text-center text-xs text-on-surface-variant flex items-center justify-center gap-2">
              <span className="material-symbols-outlined text-primary animate-spin w-5 overflow-hidden text-center">
                progress_activity
              </span>
              <span>Loading order details...</span>
            </div>
          ) : detailError && !selectedDetail ? (
            <div
              role="alert"
              className="rounded-2xl bg-error/10 border border-error/30 p-space-lg text-xs text-error flex flex-col gap-3"
            >
              <p className="font-semibold">{detailError}</p>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => void loadOrderDetail(selectedOrderId)}
                  className="px-3 py-1.5 rounded-lg bg-error text-on-error font-bold"
                >
                  Retry
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedOrderId(null)}
                  className="px-3 py-1.5 rounded-lg bg-surface-container text-on-surface font-semibold"
                >
                  Close
                </button>
              </div>
            </div>
          ) : selectedDetail ? (
            <SellerOrderDetailPanel
              order={selectedDetail}
              canManageOrders={canManageOrders}
              actionSubmitting={actionSubmitting}
              onAcceptClick={() => {
                setActionModalError(null);
                setActionModal({ mode: 'ACCEPT', order: selectedDetail });
              }}
              onRejectClick={() => {
                setActionModalError(null);
                setActionModal({ mode: 'REJECT', order: selectedDetail });
              }}
              onRefreshDetail={() => void loadOrderDetail(selectedDetail.id)}
              onBackMobile={() => {
                setSelectedOrderId(null);
                setSelectedDetail(null);
              }}
              delivery={delivery}
              deliveryLoading={deliveryLoading}
              deliveryError={deliveryError}
              deliverySimulationEnabled={deliverySimulationEnabled}
              packingSubmitting={packingSubmitting}
              readySubmitting={readySubmitting}
              collectionSubmitting={collectionSubmitting}
              onStartPacking={() => void handleStartPacking()}
              onMarkReadyForPickup={() => void handleMarkReadyForPickup()}
              onConfirmCollection={() => void handleConfirmCollection()}
              onRefreshDelivery={() => void loadDelivery(selectedDetail.id)}
            />
          ) : null}
        </section>
      </div>

      {actionModal && (
        <SellerOrderActionModal
          mode={actionModal.mode}
          order={actionModal.order}
          storeBusinessName={activeStore.businessName}
          submitting={actionSubmitting}
          errorMessage={actionModalError}
          onClose={() => {
            if (!actionSubmitting) {
              setActionModal(null);
              setActionModalError(null);
            }
          }}
          onConfirmAccept={() => void handleConfirmAccept()}
          onConfirmReject={(reason) => void handleConfirmReject(reason)}
        />
      )}
    </div>
  );
};
