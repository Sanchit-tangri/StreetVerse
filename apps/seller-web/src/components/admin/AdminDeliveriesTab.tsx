import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AdminAccountPublic } from '../../utils/adminSession';
import {
  AdminDelivery,
  AdminDeliveryAction,
  AdminDeliveryStatus,
  AdminDeliverySummary,
  applyAdminDeliveryAction,
  fetchAdminDeliveries,
  fetchAdminDeliveryDetail,
  getAdminDeliveryStatusMeta
} from '../../utils/adminDeliveries';

export interface AdminDeliveriesTabProps {
  apiUrl: string;
  token: string;
  admin: AdminAccountPublic;
  onAuthExpired: (message?: string) => void;
  onOpenFulfilmentApproval?: () => void;
}

const EMPTY_SUMMARY: AdminDeliverySummary = {
  totalDeliveries: 0,
  awaitingPickup: 0,
  pickedUp: 0,
  outForDelivery: 0,
  delivered: 0,
  deliveryExceptions: 0,
  cancelled: 0
};

const STATUS_FILTERS: ReadonlyArray<{ value: '' | AdminDeliveryStatus; label: string }> = [
  { value: '', label: 'All Deliveries' },
  { value: 'PARTNER_ASSIGNED', label: 'Awaiting Pickup' },
  { value: 'PICKED_UP', label: 'Picked Up' },
  { value: 'OUT_FOR_DELIVERY', label: 'Out for Delivery' },
  { value: 'DELIVERED', label: 'Delivered' },
  { value: 'DELIVERY_EXCEPTION', label: 'Exceptions' },
  { value: 'CANCELLED', label: 'Cancelled' }
];

const PAGE_SIZE = 12;

function fmtDate(value: string | null | undefined): string {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
}

function fmtMinor(value: number | undefined): string {
  if (value === undefined || value === null) return '—';
  return `₹${(value / 100).toFixed(2)}`;
}

const ACTOR_LABELS: Record<string, string> = {
  SYSTEM: 'System',
  SELLER: 'Seller',
  ADMIN: 'Admin Operations'
};

const EVENT_LABELS: Record<string, string> = {
  READY_FOR_PICKUP: 'Ready for Pickup',
  PARTNER_ASSIGNED: 'Partner Assigned',
  PICKED_UP: 'Picked Up',
  OUT_FOR_DELIVERY: 'Out for Delivery',
  DELIVERED: 'Delivered',
  DELIVERY_EXCEPTION: 'Delivery Exception',
  CANCELLED: 'Cancelled'
};

export const AdminDeliveriesTab: React.FC<AdminDeliveriesTabProps> = ({
  apiUrl,
  token,
  admin,
  onAuthExpired,
  onOpenFulfilmentApproval
}) => {
  const [summary, setSummary] = useState<AdminDeliverySummary>(EMPTY_SUMMARY);
  const [deliveries, setDeliveries] = useState<AdminDelivery[]>([]);
  const [total, setTotal] = useState(0);
  const [simulationEnabled, setSimulationEnabled] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [statusFilter, setStatusFilter] = useState<'' | AdminDeliveryStatus>('');
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [page, setPage] = useState(0);
  const [refreshTick, setRefreshTick] = useState(0);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<AdminDelivery | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [pendingAction, setPendingAction] = useState<null | 'DELIVER' | 'EXCEPTION' | 'CANCEL' | 'RESOLVE'>(
    null
  );
  const [actionReason, setActionReason] = useState('');
  const [actionSubmitting, setActionSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const loadList = useCallback(
    async (opts: { silent?: boolean } = {}) => {
      if (!opts.silent) setLoading(true);
      setError(null);
      const res = await fetchAdminDeliveries({
        apiUrl,
        token,
        status: statusFilter,
        q: appliedSearch,
        limit: PAGE_SIZE,
        offset: page * PAGE_SIZE
      });
      if (!opts.silent) setLoading(false);

      if (res.authExpired) {
        onAuthExpired(res.error || undefined);
        return;
      }
      if (!res.ok || !res.data) {
        setError(res.error || 'Unable to load delivery simulations.');
        return;
      }
      setDeliveries(res.data.deliveries);
      setTotal(res.data.total);
      setSummary(res.data.summary);
      setSimulationEnabled(res.data.simulationEnabled);
    },
    [apiUrl, token, statusFilter, appliedSearch, page, onAuthExpired]
  );

  const loadDetail = useCallback(
    async (deliveryId: string) => {
      setDetailLoading(true);
      setDetailError(null);
      const res = await fetchAdminDeliveryDetail({ apiUrl, token, deliveryId });
      setDetailLoading(false);
      if (res.authExpired) {
        onAuthExpired(res.error || undefined);
        return;
      }
      if (!res.ok || !res.data) {
        setDetailError(res.error || 'Unable to load delivery details.');
        return;
      }
      setDetail(res.data.delivery);
      setSimulationEnabled(res.data.simulationEnabled);
    },
    [apiUrl, token, onAuthExpired]
  );

  useEffect(() => {
    void loadList();
  }, [loadList, refreshTick]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      setDetailError(null);
      setPendingAction(null);
      setActionReason('');
      setActionError(null);
      return;
    }
    void loadDetail(selectedId);
  }, [selectedId, loadDetail, refreshTick]);

  // Lightweight polling keeps the shared demo state fresh across Admin/Buyer/Seller,
  // stopping cleanly when delivery simulation is disabled.
  useEffect(() => {
    if (!simulationEnabled) return;
    const timer = setInterval(() => {
      void loadList({ silent: true });
      if (selectedId) void loadDetail(selectedId);
    }, 20000);
    return () => clearInterval(timer);
  }, [simulationEnabled, loadList, loadDetail, selectedId]);

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const activeStatusCounts = useMemo(() => summary, [summary]);

  const runAction = async (action: AdminDeliveryAction, body?: Record<string, unknown>) => {
    if (!detail || actionSubmitting) return;
    setActionSubmitting(true);
    setActionError(null);
    setNotice(null);

    const res = await applyAdminDeliveryAction({
      apiUrl,
      token,
      deliveryId: detail.id,
      action,
      body
    });
    setActionSubmitting(false);

    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok || !res.data) {
      if (res.code === 'DELIVERY_SIMULATION_DISABLED') setSimulationEnabled(false);
      setActionError(res.error || 'The delivery action could not be completed.');
      if (res.status === 409) {
        void loadDetail(detail.id);
        setRefreshTick((t) => t + 1);
      }
      return;
    }

    setDetail(res.data.delivery);
    setPendingAction(null);
    setActionReason('');
    setNotice(
      `${res.data.delivery.partnerReference} → ${getAdminDeliveryStatusMeta(res.data.delivery.status).label}${res.data.changed ? '' : ' (already in this state)'
      }.`
    );
    setRefreshTick((t) => t + 1);
  };

  const handleDirectAction = (action: 'pickup' | 'out-for-delivery') => {
    void runAction(action);
  };

  const canPickup = detail?.status === 'PARTNER_ASSIGNED';
  const canOutForDelivery = detail?.status === 'PICKED_UP';
  const canDeliver = detail?.status === 'OUT_FOR_DELIVERY';
  const canException =
    detail?.status === 'PARTNER_ASSIGNED' ||
    detail?.status === 'PICKED_UP' ||
    detail?.status === 'OUT_FOR_DELIVERY';
  const canResolve = detail?.status === 'DELIVERY_EXCEPTION';
  const canCancel =
    detail?.status === 'PARTNER_ASSIGNED' ||
    detail?.status === 'PICKED_UP' ||
    detail?.status === 'OUT_FOR_DELIVERY' ||
    detail?.status === 'DELIVERY_EXCEPTION';

  const requiresReason = pendingAction === 'EXCEPTION' || pendingAction === 'CANCEL';
  const reasonValid = requiresReason ? actionReason.trim().length >= 3 : true;

  return (
    <div className="flex flex-col gap-space-md">
      <div className="rounded-2xl bg-gradient-to-r from-primary/10 via-surface-container-lowest to-surface-container-lowest border border-primary/20 p-space-lg flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-headline-sm text-lg font-bold text-on-surface flex items-center gap-2">
              <span className="material-symbols-outlined text-primary">local_shipping</span>
              Delivery Operations
            </h2>
            <p className="text-xs text-on-surface-variant mt-1 max-w-2xl">
              Simulated third-party delivery control room. Advance demo deliveries, record exceptions and
              audit every transition. No external courier API, real rider, GPS or delivery charge is involved.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {onOpenFulfilmentApproval && (
              <button
                type="button"
                onClick={onOpenFulfilmentApproval}
                className="px-3 py-1.5 rounded-lg bg-primary text-on-primary text-xs font-bold"
              >
                Payment &amp; Fulfilment Approval →
              </button>
            )}
            <span className="px-2.5 py-1 rounded-full bg-red-500/10 border border-red-500/30 text-[10px] font-extrabold tracking-wide text-red-700 dark:text-red-300 uppercase">
              DEMO SIMULATION
            </span>
          </div>
        </div>
      </div>

      {!simulationEnabled && (
        <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 p-space-md text-xs text-amber-800 dark:text-amber-200">
          Delivery simulation is disabled on this server (<code className="font-mono">DELIVERY_SIMULATION_ENABLED</code>).
          Historical records are shown read-only.
        </div>
      )}

      {notice && (
        <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/30 px-space-md py-2 text-xs text-emerald-700 dark:text-emerald-300">
          {notice}
        </div>
      )}
      {error && (
        <div className="rounded-xl bg-error/10 border border-error/25 px-space-md py-2 text-xs text-error flex items-center justify-between gap-3">
          <span>{error}</span>
          <button
            type="button"
            onClick={() => setRefreshTick((t) => t + 1)}
            className="px-3 py-1.5 rounded-lg bg-surface-container text-on-surface font-semibold"
          >
            Retry
          </button>
        </div>
      )}

      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-2.5">
        {[
          { key: 'total', label: 'Total Deliveries', value: activeStatusCounts.totalDeliveries, icon: 'package_2' },
          { key: 'awaiting', label: 'Awaiting Pickup', value: activeStatusCounts.awaitingPickup, icon: 'hourglass_top' },
          { key: 'picked', label: 'Picked Up', value: activeStatusCounts.pickedUp, icon: 'inventory' },
          { key: 'out', label: 'Out for Delivery', value: activeStatusCounts.outForDelivery, icon: 'local_shipping' },
          { key: 'delivered', label: 'Delivered', value: activeStatusCounts.delivered, icon: 'task_alt' },
          { key: 'exceptions', label: 'Exceptions', value: activeStatusCounts.deliveryExceptions, icon: 'report' }
        ].map((card) => (
          <div
            key={card.key}
            data-testid={`delivery-summary-${card.key}`}
            className="rounded-xl bg-surface-container-lowest border border-surface-container p-space-sm sm:p-space-md flex flex-col gap-1"
          >
            <span className="material-symbols-outlined text-primary text-lg">{card.icon}</span>
            <span className="text-xl font-bold text-on-surface">{card.value}</span>
            <span className="text-[10px] uppercase tracking-wide font-bold text-outline">{card.label}</span>
          </div>
        ))}
      </div>

      <div className="rounded-2xl bg-surface-container-lowest border border-surface-container p-space-lg flex flex-col gap-space-md">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-headline-sm text-base font-bold text-on-surface">Simulated Deliveries</h3>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="search"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  setAppliedSearch(searchInput);
                  setPage(0);
                }
              }}
              placeholder="Search reference, order or store"
              className="px-3 py-1.5 rounded-xl bg-surface-container-low border border-outline-variant/40 text-xs text-on-surface outline-none w-full sm:w-56"
            />
            <button
              type="button"
              onClick={() => {
                setAppliedSearch(searchInput);
                setPage(0);
              }}
              className="px-3 py-1.5 rounded-xl bg-primary text-on-primary text-xs font-bold"
            >
              Search
            </button>
            <button
              type="button"
              onClick={() => setRefreshTick((t) => t + 1)}
              className="px-3 py-1.5 rounded-xl bg-surface-container text-xs font-semibold text-on-surface"
            >
              Refresh
            </button>
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {STATUS_FILTERS.map((f) => (
            <button
              key={f.value || 'ALL'}
              type="button"
              onClick={() => {
                setStatusFilter(f.value);
                setPage(0);
              }}
              className={`px-3 py-1.5 rounded-lg text-[11px] font-bold ${statusFilter === f.value
                  ? 'bg-primary text-on-primary'
                  : 'bg-surface-container text-on-surface-variant hover:text-on-surface'
                }`}
            >
              {f.label}
            </button>
          ))}
        </div>

        {loading ? (
          <div className="h-40 rounded-xl bg-surface-container animate-pulse" />
        ) : deliveries.length === 0 ? (
          <div className="rounded-xl bg-surface-container-low border border-surface-container p-space-lg text-center text-xs text-on-surface-variant">
            No simulated deliveries yet. A delivery record is created when a Seller marks an accepted order
            <strong> Ready for Pickup</strong>.
          </div>
        ) : (
          <>
            <div className="hidden lg:block overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-[10px] uppercase tracking-wide text-outline border-b border-surface-container">
                    <th className="py-2 pr-3">Reference</th>
                    <th className="py-2 pr-3">Order</th>
                    <th className="py-2 pr-3">Store</th>
                    <th className="py-2 pr-3">Buyer</th>
                    <th className="py-2 pr-3">Partner</th>
                    <th className="py-2 pr-3">Status</th>
                    <th className="py-2 pr-3">Created</th>
                    <th className="py-2 pr-3">Updated</th>
                    <th className="py-2 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-surface-container">
                  {deliveries.map((d) => {
                    const meta = getAdminDeliveryStatusMeta(d.status);
                    return (
                      <tr key={d.id} data-testid={`delivery-row-${d.partnerReference}`} className="align-top">
                        <td className="py-2.5 pr-3 font-mono font-semibold text-on-surface">{d.partnerReference}</td>
                        <td className="py-2.5 pr-3">
                          <p className="font-semibold text-on-surface">#{d.orderId.slice(0, 8)}</p>
                          <p className="text-[10px] font-semibold text-primary">
                            {d.serviceType === 'PRIORITY_DELIVERY'
                              ? 'Priority Delivery'
                              : d.serviceType === 'ECO_DELIVERY'
                                ? 'Eco Delivery'
                                : d.serviceType}
                          </p>
                          <p className="text-[10px] text-outline font-mono">{d.orderId}</p>
                        </td>
                        <td className="py-2.5 pr-3 text-on-surface">{d.storeName || '—'}</td>
                        <td className="py-2.5 pr-3 text-on-surface-variant">{d.buyerDisplayName || 'Buyer'}</td>
                        <td className="py-2.5 pr-3 text-on-surface-variant">{d.partnerName}</td>
                        <td className="py-2.5 pr-3">
                          <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] font-bold ${meta.badgeClass}`}>
                            <span className={`w-1.5 h-1.5 rounded-full ${meta.dotClass}`} />
                            {meta.label}
                          </span>
                        </td>
                        <td className="py-2.5 pr-3 text-outline">{fmtDate(d.createdAt)}</td>
                        <td className="py-2.5 pr-3 text-outline">{fmtDate(d.updatedAt)}</td>
                        <td className="py-2.5 text-right">
                          <div className="inline-flex gap-1.5">
                            {d.status === 'PARTNER_ASSIGNED' && simulationEnabled && (
                              <button
                                type="button"
                                data-testid={`delivery-quick-pickup-${d.partnerReference}`}
                                onClick={() => {
                                  setSelectedId(d.id);
                                  setPendingAction(null);
                                }}
                                className="px-2 py-1 rounded-md bg-primary/10 text-primary text-[10px] font-bold"
                              >
                                Pickup
                              </button>
                            )}
                            <button
                              type="button"
                              data-testid={`delivery-open-${d.partnerReference}`}
                              onClick={() => {
                                setSelectedId(d.id);
                                setPendingAction(null);
                                setActionError(null);
                                setNotice(null);
                              }}
                              className="px-2 py-1 rounded-md bg-surface-container text-on-surface text-[10px] font-bold"
                            >
                              Manage
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Mobile cards */}
            <div className="lg:hidden flex flex-col gap-2">
              {deliveries.map((d) => {
                const meta = getAdminDeliveryStatusMeta(d.status);
                return (
                  <button
                    key={d.id}
                    type="button"
                    data-testid={`delivery-card-${d.partnerReference}`}
                    onClick={() => {
                      setSelectedId(d.id);
                      setPendingAction(null);
                      setActionError(null);
                      setNotice(null);
                    }}
                    className="text-left rounded-xl bg-surface-container-low border border-surface-container p-space-md flex flex-col gap-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-xs font-bold text-on-surface">{d.partnerReference}</span>
                      <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] font-bold ${meta.badgeClass}`}>
                        <span className={`w-1.5 h-1.5 rounded-full ${meta.dotClass}`} />
                        {meta.label}
                      </span>
                    </div>
                    <p className="text-[11px] text-on-surface-variant">
                      Order #{d.orderId.slice(0, 8)} · {d.storeName || 'Store'}
                    </p>
                    <p className="text-[10px] text-outline">
                      {d.buyerDisplayName || 'Buyer'} · Updated {fmtDate(d.updatedAt)}
                    </p>
                  </button>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-on-surface-variant">
              <span>
                Page {page + 1} of {totalPages} · {total} record{total === 1 ? '' : 's'}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={page === 0}
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                  className="px-3 py-1.5 rounded-lg bg-surface-container font-semibold disabled:opacity-40"
                >
                  Previous
                </button>
                <button
                  type="button"
                  disabled={page + 1 >= totalPages}
                  onClick={() => setPage((p) => p + 1)}
                  className="px-3 py-1.5 rounded-lg bg-surface-container font-semibold disabled:opacity-40"
                >
                  Next
                </button>
              </div>
            </div>
          </>
        )}
      </div>

      {selectedId && (
        <div className="fixed inset-0 z-[60] bg-black/40 backdrop-blur-sm flex justify-end" role="dialog" aria-modal="true">
          <div
            data-testid="delivery-detail"
            className="w-full sm:max-w-xl h-full bg-surface overflow-y-auto border-l border-surface-container p-space-lg flex flex-col gap-space-md"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-[10px] uppercase tracking-wide font-bold text-outline">Demo delivery</p>
                <h3 className="font-headline-sm text-lg font-bold text-on-surface font-mono">
                  {detail?.partnerReference || 'Loading…'}
                </h3>
                <p className="text-[11px] text-on-surface-variant">
                  Signed in as {admin.fullName} · Admin Delivery Operations
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setSelectedId(null);
                  setPendingAction(null);
                }}
                className="px-3 py-1.5 rounded-xl bg-surface-container text-xs font-semibold text-on-surface"
              >
                Close
              </button>
            </div>

            {detailLoading && !detail ? (
              <div className="h-48 rounded-xl bg-surface-container animate-pulse" />
            ) : detailError ? (
              <div className="rounded-xl bg-error/10 border border-error/25 p-space-md text-xs text-error flex items-center justify-between gap-2">
                <span>{detailError}</span>
                <button
                  type="button"
                  onClick={() => void loadDetail(selectedId)}
                  className="px-3 py-1.5 rounded-lg bg-surface-container text-on-surface font-semibold"
                >
                  Retry
                </button>
              </div>
            ) : detail ? (
              <>
                <div className="rounded-xl bg-surface-container-low border border-surface-container p-space-md flex flex-col gap-1.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-on-surface">Order #{detail.orderId.slice(0, 8)}</span>
                    <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] font-bold ${getAdminDeliveryStatusMeta(detail.status).badgeClass}`}>
                      <span className={`w-1.5 h-1.5 rounded-full ${getAdminDeliveryStatusMeta(detail.status).dotClass}`} />
                      {getAdminDeliveryStatusMeta(detail.status).label}
                    </span>
                  </div>
                  <p className="text-on-surface-variant">
                    Store: <strong className="text-on-surface">{detail.storeName || '—'}</strong> · Buyer:{' '}
                    <strong className="text-on-surface">{detail.buyerDisplayName || 'Buyer'}</strong>
                  </p>
                  <p className="text-on-surface-variant">
                    Order status: <strong className="text-on-surface">{detail.orderStatus || '—'}</strong> · Order total:{' '}
                    <strong className="text-on-surface">{fmtMinor(detail.orderTotalMinor)}</strong>
                  </p>
                  <p className="text-outline font-mono text-[10px] break-all">Order ID: {detail.orderId}</p>
                </div>

                <div className="rounded-xl bg-surface-container-low border border-surface-container p-space-md text-xs flex flex-col gap-1">
                  <p className="text-[10px] uppercase tracking-wide font-bold text-outline">Simulated partner</p>
                  <p className="font-bold text-on-surface">{detail.partnerName}</p>
                  <p className="text-on-surface-variant">{detail.serviceType} · {detail.assignmentType}</p>
                  <p className="font-mono text-on-surface">{detail.partnerReference}</p>
                  <p className="text-[10px] text-red-700 dark:text-red-300 font-bold uppercase tracking-wide mt-1">
                    DEMO SIMULATION — no real courier
                  </p>
                </div>

                {detail.exceptionReason && (
                  <div className="rounded-xl bg-error/10 border border-error/25 p-space-md text-xs text-error">
                    <p className="font-bold">Exception recorded</p>
                    <p className="mt-1">{detail.exceptionReason}</p>
                    {detail.exceptionResolvedAt && (
                      <p className="mt-1 text-[10px] text-on-surface-variant">
                        Resolved: {fmtDate(detail.exceptionResolvedAt)}
                      </p>
                    )}
                  </div>
                )}

                <div className="rounded-xl bg-surface-container-low border border-surface-container p-space-md flex flex-col gap-2">
                  <p className="text-[10px] uppercase tracking-wide font-bold text-outline">Simulation controls</p>
                  {actionError && (
                    <div className="rounded-lg bg-error/10 border border-error/25 px-2.5 py-1.5 text-[11px] text-error">
                      {actionError}
                    </div>
                  )}
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      data-testid="delivery-action-pickup"
                      disabled={!canPickup || actionSubmitting || !simulationEnabled}
                      onClick={() => handleDirectAction('pickup')}
                      className="px-3 py-1.5 rounded-lg bg-primary text-on-primary text-[11px] font-bold disabled:opacity-40"
                    >
                      Simulate Pickup
                    </button>
                    <button
                      type="button"
                      data-testid="delivery-action-out"
                      disabled={!canOutForDelivery || actionSubmitting || !simulationEnabled}
                      onClick={() => handleDirectAction('out-for-delivery')}
                      className="px-3 py-1.5 rounded-lg bg-primary text-on-primary text-[11px] font-bold disabled:opacity-40"
                    >
                      Simulate Out for Delivery
                    </button>
                    <button
                      type="button"
                      data-testid="delivery-action-deliver"
                      disabled={!canDeliver || actionSubmitting || !simulationEnabled}
                      onClick={() => {
                        setPendingAction('DELIVER');
                        setActionError(null);
                      }}
                      className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-[11px] font-bold disabled:opacity-40"
                    >
                      Simulate Delivery Completion
                    </button>
                    <button
                      type="button"
                      data-testid="delivery-action-exception"
                      disabled={!canException || actionSubmitting || !simulationEnabled}
                      onClick={() => {
                        setPendingAction('EXCEPTION');
                        setActionReason('');
                        setActionError(null);
                      }}
                      className="px-3 py-1.5 rounded-lg bg-amber-600 text-white text-[11px] font-bold disabled:opacity-40"
                    >
                      Record Exception
                    </button>
                    <button
                      type="button"
                      data-testid="delivery-action-resolve"
                      disabled={!canResolve || actionSubmitting || !simulationEnabled}
                      onClick={() => {
                        setPendingAction('RESOLVE');
                        setActionReason('');
                        setActionError(null);
                      }}
                      className="px-3 py-1.5 rounded-lg bg-secondary text-on-secondary text-[11px] font-bold disabled:opacity-40"
                    >
                      Resolve Exception
                    </button>
                    <button
                      type="button"
                      data-testid="delivery-action-cancel"
                      disabled={!canCancel || actionSubmitting || !simulationEnabled}
                      onClick={() => {
                        setPendingAction('CANCEL');
                        setActionReason('');
                        setActionError(null);
                      }}
                      className="px-3 py-1.5 rounded-lg bg-error/10 border border-error/30 text-error text-[11px] font-bold disabled:opacity-40"
                    >
                      Cancel Delivery
                    </button>
                  </div>

                  {pendingAction && (
                    <form
                      className="rounded-lg bg-surface-container-lowest border border-surface-container p-2.5 flex flex-col gap-2"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (!reasonValid) return;
                        if (pendingAction === 'DELIVER') {
                          void runAction('deliver');
                        } else if (pendingAction === 'EXCEPTION') {
                          void runAction('exception', { reason: actionReason.trim() });
                        } else if (pendingAction === 'CANCEL') {
                          void runAction('cancel', { reason: actionReason.trim() });
                        } else if (pendingAction === 'RESOLVE') {
                          void runAction('resolve', { note: actionReason.trim() });
                        }
                      }}
                    >
                      <p className="text-[11px] font-bold text-on-surface">
                        {pendingAction === 'DELIVER'
                          ? 'Confirm simulated delivery completion? This marks the demo delivery DELIVERED.'
                          : pendingAction === 'EXCEPTION'
                            ? 'Describe the simulated delivery exception (required).'
                            : pendingAction === 'CANCEL'
                              ? 'Confirm cancelling this simulated delivery and provide a reason (required).'
                              : 'Optionally add a resolution note.'}
                      </p>
                      {requiresReason ? (
                        <textarea
                          data-testid="delivery-exception-reason"
                          value={actionReason}
                          onChange={(e) => setActionReason(e.target.value)}
                          rows={2}
                          placeholder="Reason (3-500 characters)"
                          className="px-2.5 py-1.5 rounded-lg bg-surface-container-lowest border border-outline-variant/40 text-xs text-on-surface outline-none"
                        />
                      ) : pendingAction === 'RESOLVE' ? (
                        <input
                          type="text"
                          value={actionReason}
                          onChange={(e) => setActionReason(e.target.value)}
                          placeholder="Optional resolution note"
                          className="px-2.5 py-1.5 rounded-lg bg-surface-container-lowest border border-outline-variant/40 text-xs text-on-surface outline-none"
                        />
                      ) : null}
                      <div className="flex items-center gap-2">
                        <button
                          type="submit"
                          data-testid="delivery-confirm-action"
                          disabled={actionSubmitting || !reasonValid}
                          className="px-3 py-1.5 rounded-lg bg-primary text-on-primary text-[11px] font-bold disabled:opacity-40"
                        >
                          {actionSubmitting ? 'Applying…' : 'Confirm'}
                        </button>
                        <button
                          type="button"
                          disabled={actionSubmitting}
                          onClick={() => {
                            setPendingAction(null);
                            setActionReason('');
                            setActionError(null);
                          }}
                          className="px-3 py-1.5 rounded-lg bg-surface-container text-on-surface text-[11px] font-semibold"
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  )}
                </div>

                <div className="rounded-xl bg-surface-container-low border border-surface-container p-space-md">
                  <p className="text-[10px] uppercase tracking-wide font-bold text-outline mb-2">
                    Audit history ({detail.events?.length ?? 0} events)
                  </p>
                  <ol className="flex flex-col gap-2.5">
                    {(detail.events || []).map((ev) => (
                      <li key={ev.id} data-testid={`delivery-event-${ev.newStatus}`} className="flex gap-2 text-[11px]">
                        <span className="mt-1 w-2 h-2 rounded-full bg-primary shrink-0" />
                        <div className="min-w-0">
                          <p className="font-semibold text-on-surface">
                            {ev.previousStatus ? `${EVENT_LABELS[ev.previousStatus] || ev.previousStatus} → ` : ''}
                            {EVENT_LABELS[ev.newStatus] || ev.newStatus}
                          </p>
                          <p className="text-on-surface-variant">
                            {ACTOR_LABELS[ev.actorType] || ev.actorType}
                            {ev.actorType !== 'SYSTEM' && ev.actorReference
                              ? ` (${ev.actorReference.slice(0, 8)})`
                              : ''}{' '}
                            · {fmtDate(ev.createdAt)}
                          </p>
                          {ev.reason && <p className="text-outline mt-0.5">Note: {ev.reason}</p>}
                        </div>
                      </li>
                    ))}
                    {(detail.events || []).length === 0 && (
                      <li className="text-[11px] text-outline">No audit events recorded yet.</li>
                    )}
                  </ol>
                </div>
              </>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
};
