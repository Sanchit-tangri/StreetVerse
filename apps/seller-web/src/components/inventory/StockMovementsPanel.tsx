import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AuthorizedSellerStore } from '../../utils/sellerSession';
import {
  fetchInventoryMovements,
  formatMovementTypeLabel,
  InventoryMovementRecord,
  InventoryMovementType
} from '../../utils/sellerInventory';

export interface StockMovementsPanelProps {
  apiUrl: string;
  token: string;
  activeStore: AuthorizedSellerStore;
  filterListingId?: string | null;
  filterListingTitle?: string | null;
  onClearListingFilter?: () => void;
  onAuthExpired: (message?: string) => void;
  refreshSignal: number;
}

const MOVEMENT_TYPE_FILTERS: ReadonlyArray<{ value: '' | InventoryMovementType; label: string }> = [
  { value: '', label: 'All Movement Types' },
  { value: 'ONLINE_ALLOCATION', label: 'Online Allocation (+)' },
  { value: 'ALLOCATION_REDUCTION', label: 'Allocation Reduction (−)' },
  { value: 'WALK_IN_CONSUMPTION', label: 'Walk-in Consumption (−)' },
  { value: 'DAMAGE_EXPIRY', label: 'Damage / Expiry (−)' },
  { value: 'CORRECTION', label: 'Inventory Correction (+/−)' }
];

export const StockMovementsPanel: React.FC<StockMovementsPanelProps> = ({
  apiUrl,
  token,
  activeStore,
  filterListingId = null,
  filterListingTitle = null,
  onClearListingFilter,
  onAuthExpired,
  refreshSignal
}) => {
  const [movements, setMovements] = useState<InventoryMovementRecord[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [movementTypeFilter, setMovementTypeFilter] = useState<'' | InventoryMovementType>('');
  const [page, setPage] = useState(0);
  const pageSize = 25;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const activeStoreIdRef = useRef(activeStore.id);
  activeStoreIdRef.current = activeStore.id;

  const loadMovements = useCallback(
    async (signal?: AbortSignal) => {
      const requestedStoreId = activeStore.id;
      setLoading(true);
      setError(null);

      const res = await fetchInventoryMovements({
        apiUrl,
        token,
        activeStore,
        listingId: filterListingId || undefined,
        movementType: movementTypeFilter,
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
        setError(res.error || 'Failed to load stock movement history.');
        return;
      }

      setMovements(res.data.movements);
      setTotalCount(res.data.totalCount);
    },
    [apiUrl, token, activeStore, filterListingId, movementTypeFilter, page, onAuthExpired]
  );

  // Clear store data strictly on store switch
  useEffect(() => {
    setMovements([]);
    setTotalCount(0);
    setPage(0);
    setMovementTypeFilter('');
    setError(null);
  }, [activeStore.id]);

  useEffect(() => {
    setPage(0);
  }, [filterListingId, movementTypeFilter]);

  useEffect(() => {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    void loadMovements(controller?.signal);
    return () => {
      controller?.abort();
    };
  }, [loadMovements, refreshSignal]);

  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));

  return (
    <div className="bg-surface-container-lowest rounded-2xl border border-surface-container overflow-hidden flex flex-col">
      <div className="p-4 border-b border-surface-container bg-surface-container-low flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <h3 className="font-headline-sm text-base font-bold text-on-surface">
              Immutable Stock Movement Ledger ({totalCount})
            </h3>
            <span className="px-2 py-0.5 rounded-full bg-surface-container text-[11px] font-bold text-outline">
              Append-Only • Read-Only Audit Trail
            </span>
          </div>
          <p className="text-xs text-on-surface-variant mt-0.5">
            Historical movements cannot be edited or deleted. Every balance change is tracked with actor,
            delta, and before/after snapshots.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {filterListingId && onClearListingFilter && (
            <button
              type="button"
              onClick={onClearListingFilter}
              className="px-3 py-1.5 rounded-xl bg-primary/10 text-primary text-xs font-bold flex items-center gap-1"
            >
              <span>Listing: {filterListingTitle || filterListingId.slice(0, 8)}</span>
              <span className="material-symbols-outlined text-sm">close</span>
            </button>
          )}
          <select
            aria-label="Filter movement history by movement type"
            value={movementTypeFilter}
            onChange={(e) => setMovementTypeFilter(e.target.value as '' | InventoryMovementType)}
            className="px-3 py-1.5 rounded-xl bg-surface-container-lowest border border-surface-container text-xs font-semibold text-on-surface"
          >
            {MOVEMENT_TYPE_FILTERS.map((opt) => (
              <option key={opt.value || 'ALL'} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {error && (
        <div role="alert" className="m-4 rounded-xl bg-error/10 border border-error/30 px-4 py-3 text-xs font-semibold text-error">
          {error}
        </div>
      )}

      {loading ? (
        <div className="p-8 text-center text-xs text-on-surface-variant">
          Loading immutable movement ledger...
        </div>
      ) : movements.length === 0 ? (
        <div className="p-8 text-center text-xs text-on-surface-variant">
          No stock movements match the current filter for {activeStore.businessName}.
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-surface-container bg-surface-container-low text-outline uppercase text-[11px]">
                <th className="py-3 px-4 font-bold">Timestamp</th>
                <th className="py-3 px-4 font-bold">Listing</th>
                <th className="py-3 px-4 font-bold">Movement</th>
                <th className="py-3 px-4 font-bold text-right">Delta</th>
                <th className="py-3 px-4 font-bold">Allocated (Before → After)</th>
                <th className="py-3 px-4 font-bold text-right">Reserved Snapshot</th>
                <th className="py-3 px-4 font-bold">Reason & Notes</th>
                <th className="py-3 px-4 font-bold">Receipt & Actor</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-surface-container">
              {movements.map((mov) => {
                const meta = formatMovementTypeLabel(mov.movement_type);
                const deltaSign = mov.quantity_delta > 0 ? `+${mov.quantity_delta}` : `${mov.quantity_delta}`;
                return (
                  <tr key={mov.id} className="hover:bg-surface-container-low/60">
                    <td className="py-3 px-4 whitespace-nowrap text-on-surface-variant">
                      {new Date(mov.created_at).toLocaleString()}
                    </td>
                    <td className="py-3 px-4 font-semibold text-on-surface max-w-[200px]">
                      {mov.listing_title || mov.listing_id}
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap">
                      <span className={`px-2 py-0.5 rounded-full font-bold text-[11px] ${meta.badgeClass}`}>
                        {meta.label}
                      </span>
                    </td>
                    <td
                      className={`py-3 px-4 whitespace-nowrap text-right font-bold ${
                        mov.quantity_delta > 0 ? 'text-secondary' : 'text-error'
                      }`}
                    >
                      {deltaSign}
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap text-on-surface">
                      {mov.previous_allocated_quantity} →{' '}
                      <strong>{mov.resulting_allocated_quantity}</strong>
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap text-right text-amber-800 font-semibold">
                      {mov.reserved_quantity_snapshot}
                    </td>
                    <td className="py-3 px-4 max-w-[240px]">
                      {mov.reason && <p className="font-semibold text-on-surface">{mov.reason}</p>}
                      {mov.notes && <p className="text-on-surface-variant">{mov.notes}</p>}
                      {!mov.reason && !mov.notes && <span className="text-outline">—</span>}
                    </td>
                    <td className="py-3 px-4 text-on-surface-variant">
                      <p className="font-semibold text-on-surface">{mov.actor_email || mov.actor_seller_account_id}</p>
                      {mov.receipt_reference && (
                        <p className="text-[11px] text-primary font-semibold">
                          Receipt: {mov.receipt_reference}
                        </p>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {totalPages > 1 && (
        <div className="px-4 py-3 border-t border-surface-container flex items-center justify-between text-xs bg-surface-container-low">
          <span>
            Page {page + 1} of {totalPages}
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
  );
};
