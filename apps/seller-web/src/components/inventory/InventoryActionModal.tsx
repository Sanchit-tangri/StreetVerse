import React, { useEffect, useMemo, useState } from 'react';
import { AuthorizedSellerStore } from '../../utils/sellerSession';
import {
  computeUnallocatedReceiptQty,
  createInventoryIdempotencyKey,
  fetchSupplierReceipts,
  getInventoryErrorMessage,
  InventoryMovementType,
  mutateListingInventoryApi,
  StoreInventoryListingItem,
  SupplierReceiptItemRecord,
  SupplierReceiptRecord
} from '../../utils/sellerInventory';

export interface InventoryActionModalProps {
  apiUrl: string;
  token: string;
  activeStore: AuthorizedSellerStore;
  listing: StoreInventoryListingItem;
  initialMode: InventoryMovementType;
  preselectedReceiptItemId?: string | null;
  onClose: () => void;
  onSuccess: (message: string) => void;
  onAuthExpired: (message?: string) => void;
}

interface LinkableReceiptOption {
  receiptItemId: string;
  receiptId: string;
  receiptReference: string;
  receiptDate: string;
  supplierName: string;
  receivedQuantity: number;
  allocatedOnlineQuantity: number;
  remainingUnallocated: number;
}

const ACTION_TABS: ReadonlyArray<{
  type: InventoryMovementType;
  label: string;
  shortLabel: string;
  icon: string;
}> = [
  { type: 'ONLINE_ALLOCATION', label: 'Add online stock', shortLabel: '+ Add stock', icon: 'add_circle' },
  { type: 'ALLOCATION_REDUCTION', label: 'Reduce online stock', shortLabel: '− Reduce stock', icon: 'remove_circle' },
  { type: 'WALK_IN_CONSUMPTION', label: 'Record walk-in sale', shortLabel: 'Walk-in sale', icon: 'point_of_sale' },
  { type: 'DAMAGE_EXPIRY', label: 'Record damaged / expired stock', shortLabel: 'Damaged / Expired', icon: 'report_problem' },
  { type: 'CORRECTION', label: 'Correct stock with reason', shortLabel: 'Correction', icon: 'tune' }
];

const DAMAGE_REASONS = [
  'Expired shelf life',
  'Physical damage / torn packaging',
  'Spoilage / quality rejection',
  'Pest / moisture damage'
] as const;

export const InventoryActionModal: React.FC<InventoryActionModalProps> = ({
  apiUrl,
  token,
  activeStore,
  listing,
  initialMode,
  preselectedReceiptItemId = null,
  onClose,
  onSuccess,
  onAuthExpired
}) => {
  const [mode, setMode] = useState<InventoryMovementType>(initialMode);
  const [quantityText, setQuantityText] = useState('1');
  const [correctionDirection, setCorrectionDirection] = useState<'INCREASE' | 'DECREASE'>('INCREASE');
  const [reason, setReason] = useState<string>(initialMode === 'DAMAGE_EXPIRY' ? DAMAGE_REASONS[0] : '');
  const [notes, setNotes] = useState('');
  const [damageConfirmed, setDamageConfirmed] = useState(false);

  // Receipt item options for ONLINE_ALLOCATION
  const [selectedReceiptItemId, setSelectedReceiptItemId] = useState<string>(preselectedReceiptItemId || '');
  const [receiptOptions, setReceiptOptions] = useState<LinkableReceiptOption[]>([]);
  const [loadingReceipts, setLoadingReceipts] = useState(false);

  // Idempotency key stays pinned for retries of the same logical submission
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() =>
    createInventoryIdempotencyKey(initialMode.toLowerCase())
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Refresh key when logical operation inputs change (never while submitting)
  const resetIdempotencyKey = (nextMode: InventoryMovementType) => {
    setIdempotencyKey(createInventoryIdempotencyKey(nextMode.toLowerCase()));
  };

  useEffect(() => {
    if (mode !== 'ONLINE_ALLOCATION') return;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    setLoadingReceipts(true);

    void fetchSupplierReceipts({
      apiUrl,
      token,
      activeStore,
      listingId: listing.listing_id,
      limit: 50,
      signal: controller?.signal
    }).then((res) => {
      if (res.aborted) return;
      setLoadingReceipts(false);
      if (res.authExpired) {
        onAuthExpired(res.error || undefined);
        return;
      }
      if (!res.ok || !res.data) return;

      const options: LinkableReceiptOption[] = [];
      for (const receipt of res.data.receipts as SupplierReceiptRecord[]) {
        for (const item of (receipt.items || []) as SupplierReceiptItemRecord[]) {
          if (item.listing_id !== listing.listing_id) continue;
          const remaining = computeUnallocatedReceiptQty(item);
          if (remaining > 0 || item.id === preselectedReceiptItemId) {
            options.push({
              receiptItemId: item.id,
              receiptId: receipt.id,
              receiptReference: receipt.receipt_reference,
              receiptDate: String(receipt.receipt_date).slice(0, 10),
              supplierName: receipt.supplier_name,
              receivedQuantity: item.received_quantity,
              allocatedOnlineQuantity: item.allocated_online_quantity,
              remainingUnallocated: remaining
            });
          }
        }
      }
      setReceiptOptions(options);
    });

    return () => {
      controller?.abort();
    };
  }, [apiUrl, token, activeStore, listing.listing_id, mode, preselectedReceiptItemId, onAuthExpired]);

  const selectedReceiptOption = useMemo(
    () => receiptOptions.find((o) => o.receiptItemId === selectedReceiptItemId) || null,
    [receiptOptions, selectedReceiptItemId]
  );

  const maxReducible = Math.max(0, listing.allocated_quantity - listing.reserved_quantity);

  const handleModeSwitch = (nextMode: InventoryMovementType) => {
    if (submitting) return;
    setMode(nextMode);
    setError(null);
    setDamageConfirmed(false);
    setReason(nextMode === 'DAMAGE_EXPIRY' ? DAMAGE_REASONS[0] : '');
    if (nextMode !== 'ONLINE_ALLOCATION') {
      setSelectedReceiptItemId('');
    }
    resetIdempotencyKey(nextMode);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setError(null);

    const parsedQty = Number(quantityText.trim());
    if (!Number.isSafeInteger(parsedQty) || parsedQty <= 0) {
      setError('Enter a valid whole-number quantity of 1 or more.');
      return;
    }

    if (mode === 'DAMAGE_EXPIRY' && !damageConfirmed) {
      setError('Please confirm the damage/expiry adjustment checkbox before saving.');
      return;
    }

    if (mode === 'CORRECTION' && reason.trim().length < 3) {
      setError('A descriptive reason (at least 3 characters) is mandatory for inventory corrections.');
      return;
    }

    if (
      mode === 'ONLINE_ALLOCATION' &&
      selectedReceiptOption &&
      parsedQty > selectedReceiptOption.remainingUnallocated
    ) {
      setError(
        `Only ${selectedReceiptOption.remainingUnallocated} unallocated unit(s) remain on receipt ${selectedReceiptOption.receiptReference}.`
      );
      return;
    }

    setSubmitting(true);
    const res = await mutateListingInventoryApi({
      apiUrl,
      token,
      activeStore,
      listingId: listing.listing_id,
      movementType: mode,
      ...(mode === 'CORRECTION'
        ? { quantityDelta: correctionDirection === 'INCREASE' ? parsedQty : -parsedQty }
        : { quantity: parsedQty }),
      reason: reason.trim() || undefined,
      notes: notes.trim() || undefined,
      supplierReceiptItemId:
        mode === 'ONLINE_ALLOCATION' && selectedReceiptItemId ? selectedReceiptItemId : undefined,
      idempotencyKey
    });
    setSubmitting(false);

    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }

    if (!res.ok || !res.data) {
      setError(getInventoryErrorMessage(res, 'Could not complete inventory update.'));
      return;
    }

    const actionVerb =
      mode === 'ONLINE_ALLOCATION'
        ? `Allocated +${parsedQty}`
        : mode === 'ALLOCATION_REDUCTION'
          ? `Reduced −${parsedQty}`
          : mode === 'WALK_IN_CONSUMPTION'
            ? `Recorded walk-in consumption (−${parsedQty})`
            : mode === 'DAMAGE_EXPIRY'
              ? `Recorded damage/expiry (−${parsedQty})`
              : `Applied correction (${correctionDirection === 'INCREASE' ? '+' : '−'}${parsedQty})`;

    const replayNote = res.data.idempotentReplay ? ' (idempotent replay confirmed)' : '';
    onSuccess(
      `${actionVerb} for "${listing.listing_title}" — Online allocated: ${res.data.balance.allocated_quantity}, Available: ${res.data.balance.available_quantity}${replayNote}.`
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Inventory action for ${listing.listing_title}`}
    >
      <div className="bg-surface-container-lowest w-full max-w-2xl rounded-2xl border border-surface-container shadow-xl overflow-hidden flex flex-col max-h-[92vh]">
        {/* Header */}
        <div className="px-6 py-4 border-b border-surface-container flex items-start justify-between gap-3 bg-surface-container-low">
          <div className="min-w-0">
            <p className="font-label-sm text-xs font-bold uppercase tracking-wider text-primary">
              StreetVerse Online Allocation Action
            </p>
            <h3 className="font-headline-sm text-lg font-bold text-on-surface truncate">
              {listing.listing_title}
            </h3>
            <p className="font-body-sm text-xs text-on-surface-variant">
              {listing.product_name}
              {listing.variant_name ? ` • Variant: ${listing.variant_name}` : ''} • Store:{' '}
              <strong>{activeStore.businessName}</strong>
            </p>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-surface-container text-on-surface-variant disabled:opacity-50"
            aria-label="Close inventory action dialog"
          >
            <span className="material-symbols-outlined">close</span>
          </button>
        </div>

        <form onSubmit={handleSubmit} className="overflow-y-auto p-6 flex flex-col gap-5">
          {/* Current Server Snapshot */}
          <div className="grid grid-cols-3 gap-3 bg-surface-container-low p-3.5 rounded-xl border border-surface-container">
            <div>
              <span className="text-[11px] font-semibold text-outline uppercase">Allocated Online</span>
              <p className="text-lg font-bold text-on-surface">{listing.allocated_quantity}</p>
            </div>
            <div>
              <span className="text-[11px] font-semibold text-outline uppercase">Reserved Online</span>
              <p className="text-lg font-bold text-amber-700">{listing.reserved_quantity}</p>
            </div>
            <div>
              <span className="text-[11px] font-semibold text-outline uppercase">Available Online</span>
              <p className="text-lg font-bold text-secondary">{listing.available_quantity}</p>
            </div>
          </div>

          {/* Action Selector Tabs */}
          <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Adjustment Type">
            {ACTION_TABS.map((tab) => (
              <button
                key={tab.type}
                type="button"
                role="tab"
                aria-selected={mode === tab.type}
                disabled={submitting}
                onClick={() => handleModeSwitch(tab.type)}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1 border transition-colors ${
                  mode === tab.type
                    ? 'bg-primary text-on-primary border-primary shadow-xs'
                    : 'bg-surface-container-low text-on-surface-variant border-surface-container hover:border-primary/40'
                }`}
              >
                <span className="material-symbols-outlined text-sm">{tab.icon}</span>
                <span>{tab.shortLabel}</span>
              </button>
            ))}
          </div>

          {/* Mode-Specific Domain Guidance */}
          {mode === 'ONLINE_ALLOCATION' && (
            <div className="rounded-xl bg-secondary/10 border border-secondary/25 p-3.5 text-xs text-on-surface flex gap-2.5">
              <span className="material-symbols-outlined text-secondary text-base shrink-0">info</span>
              <div>
                <p className="font-bold text-secondary">Adding Online Selling Capacity</p>
                <p className="text-on-surface-variant mt-0.5">
                  Allocated units become part of StreetVerse online selling capacity (
                  <strong>Available online = Allocated online − Reserved online</strong>). Your full
                  physical shop stock remains under your separate control.
                </p>
              </div>
            </div>
          )}

          {mode === 'ALLOCATION_REDUCTION' && (
            <div className="rounded-xl bg-amber-500/10 border border-amber-500/25 p-3.5 text-xs text-on-surface flex gap-2.5">
              <span className="material-symbols-outlined text-amber-700 text-base shrink-0">shield</span>
              <div>
                <p className="font-bold text-amber-900">Protected Reserved Online Stock</p>
                <p className="text-on-surface-variant mt-0.5">
                  You can withdraw up to <strong>{maxReducible}</strong> unreserved unit(s).{' '}
                  {listing.reserved_quantity > 0
                    ? `${listing.reserved_quantity} unit(s) are committed to online orders and cannot be withdrawn.`
                    : 'No units are currently reserved.'}
                </p>
              </div>
            </div>
          )}

          {mode === 'WALK_IN_CONSUMPTION' && (
            <div className="rounded-xl bg-primary/10 border border-primary/25 p-3.5 text-xs text-on-surface flex gap-2.5">
              <span className="material-symbols-outlined text-primary text-base shrink-0">storefront</span>
              <div>
                <p className="font-bold text-primary">Walk-in Shop Sale Adjustment</p>
                <p className="text-on-surface-variant mt-0.5">
                  You are reducing your <strong>StreetVerse online allocation</strong> because items
                  allocated online were sold to walk-in shop customers — you are NOT reporting total
                  physical shop stock. Maximum deduction available: <strong>{maxReducible}</strong> unit(s).
                </p>
              </div>
            </div>
          )}

          {mode === 'DAMAGE_EXPIRY' && (
            <div className="rounded-xl bg-error/10 border border-error/25 p-3.5 text-xs text-on-surface flex gap-2.5">
              <span className="material-symbols-outlined text-error text-base shrink-0">warning</span>
              <div>
                <p className="font-bold text-error">Damage / Expiry Write-Down</p>
                <p className="text-on-surface-variant mt-0.5">
                  Removes damaged or expired units from your StreetVerse online allocation (max{' '}
                  <strong>{maxReducible}</strong> unreserved unit(s)). This entry is recorded permanently in
                  the stock movement ledger.
                </p>
              </div>
            </div>
          )}

          {mode === 'CORRECTION' && (
            <div className="rounded-xl bg-surface-container-low border border-surface-container p-3.5 text-xs text-on-surface flex gap-2.5">
              <span className="material-symbols-outlined text-primary text-base shrink-0">history_edu</span>
              <div>
                <p className="font-bold text-on-surface">Audited Delta Correction</p>
                <p className="text-on-surface-variant mt-0.5">
                  StreetVerse never overwrites balances directly. Every correction appends an immutable
                  positive or negative delta entry with a mandatory reason.
                </p>
              </div>
            </div>
          )}

          {/* Optional Supplier Receipt Item Link for ONLINE_ALLOCATION */}
          {mode === 'ONLINE_ALLOCATION' && (
            <div>
              <label
                htmlFor="inv-receipt-item-select"
                className="block text-xs font-bold text-on-surface mb-1.5"
              >
                Link to Supplier Receipt Item (Optional)
              </label>
              <select
                id="inv-receipt-item-select"
                value={selectedReceiptItemId}
                disabled={submitting || loadingReceipts}
                onChange={(e) => {
                  setSelectedReceiptItemId(e.target.value);
                  resetIdempotencyKey('ONLINE_ALLOCATION');
                }}
                className="w-full px-3 py-2 rounded-xl bg-surface-container-low border border-surface-container text-sm text-on-surface focus:ring-2 focus:ring-primary/40 outline-none"
              >
                <option value="">
                  {loadingReceipts
                    ? 'Loading supplier receipts for this listing...'
                    : 'Direct allocation (not linked to a specific supplier receipt)'}
                </option>
                {receiptOptions.map((opt) => (
                  <option key={opt.receiptItemId} value={opt.receiptItemId}>
                    {opt.receiptReference} ({opt.receiptDate} • {opt.supplierName}) — Remaining:{' '}
                    {opt.remainingUnallocated} / {opt.receivedQuantity} received
                  </option>
                ))}
              </select>
              {selectedReceiptOption && (
                <p className="text-xs text-on-surface-variant mt-1">
                  Receipt breakdown: <strong>{selectedReceiptOption.receivedQuantity}</strong> received •{' '}
                  <strong>{selectedReceiptOption.allocatedOnlineQuantity}</strong> already allocated online •{' '}
                  <strong className="text-secondary">
                    {selectedReceiptOption.remainingUnallocated} remaining
                  </strong>
                </p>
              )}
            </div>
          )}

          {/* Correction Direction */}
          {mode === 'CORRECTION' && (
            <div>
              <span className="block text-xs font-bold text-on-surface mb-1.5">Correction Direction</span>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => {
                    setCorrectionDirection('INCREASE');
                    resetIdempotencyKey('CORRECTION');
                  }}
                  className={`py-2 px-3 rounded-xl text-xs font-bold border ${
                    correctionDirection === 'INCREASE'
                      ? 'bg-secondary/15 text-secondary border-secondary'
                      : 'bg-surface-container-low text-on-surface-variant border-surface-container'
                  }`}
                >
                  + Increase Online Allocation
                </button>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => {
                    setCorrectionDirection('DECREASE');
                    resetIdempotencyKey('CORRECTION');
                  }}
                  className={`py-2 px-3 rounded-xl text-xs font-bold border ${
                    correctionDirection === 'DECREASE'
                      ? 'bg-error/15 text-error border-error'
                      : 'bg-surface-container-low text-on-surface-variant border-surface-container'
                  }`}
                >
                  − Decrease Online Allocation
                </button>
              </div>
            </div>
          )}

          {/* Quantity */}
          <div>
            <label htmlFor="inv-action-qty" className="block text-xs font-bold text-on-surface mb-1.5">
              {mode === 'ONLINE_ALLOCATION'
                ? 'Quantity to Allocate Online'
                : mode === 'CORRECTION'
                  ? 'Correction Units (Whole Integer >= 1)'
                  : 'Quantity to Deduct from Online Allocation'}
            </label>
            <input
              id="inv-action-qty"
              type="number"
              min={1}
              step={1}
              required
              disabled={submitting}
              value={quantityText}
              onChange={(e) => {
                setQuantityText(e.target.value);
                resetIdempotencyKey(mode);
              }}
              className="w-full px-3.5 py-2.5 rounded-xl bg-surface-container-low border border-surface-container text-sm font-bold text-on-surface focus:ring-2 focus:ring-primary/40 outline-none"
            />
          </div>

          {/* Damage / Expiry Reason Chips */}
          {mode === 'DAMAGE_EXPIRY' && (
            <div>
              <span className="block text-xs font-bold text-on-surface mb-1.5">
                Damage / Expiry Reason
              </span>
              <div className="flex flex-wrap gap-1.5 mb-2">
                {DAMAGE_REASONS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    disabled={submitting}
                    onClick={() => {
                      setReason(preset);
                      resetIdempotencyKey('DAMAGE_EXPIRY');
                    }}
                    className={`px-2.5 py-1 rounded-lg text-xs font-semibold border ${
                      reason === preset
                        ? 'bg-error/15 text-error border-error/40'
                        : 'bg-surface-container-low text-on-surface-variant border-surface-container'
                    }`}
                  >
                    {preset}
                  </button>
                ))}
              </div>
              <input
                type="text"
                disabled={submitting}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Damage or expiry reason"
                className="w-full px-3 py-2 rounded-xl bg-surface-container-low border border-surface-container text-sm text-on-surface"
              />
            </div>
          )}

          {/* Reason field for Correction or other movements */}
          {mode !== 'DAMAGE_EXPIRY' && (
            <div>
              <label htmlFor="inv-action-reason" className="block text-xs font-bold text-on-surface mb-1.5">
                {mode === 'CORRECTION'
                  ? 'Mandatory Correction Reason (min 3 characters) *'
                  : 'Reason (Optional)'}
              </label>
              <input
                id="inv-action-reason"
                type="text"
                required={mode === 'CORRECTION'}
                minLength={mode === 'CORRECTION' ? 3 : undefined}
                maxLength={200}
                disabled={submitting}
                value={reason}
                onChange={(e) => {
                  setReason(e.target.value);
                  resetIdempotencyKey(mode);
                }}
                placeholder={
                  mode === 'CORRECTION'
                    ? 'e.g. Physical online shelf recount variance resolved'
                    : 'Optional short reason'
                }
                className="w-full px-3 py-2 rounded-xl bg-surface-container-low border border-surface-container text-sm text-on-surface focus:ring-2 focus:ring-primary/40 outline-none"
              />
            </div>
          )}

          {/* Notes */}
          <div>
            <label htmlFor="inv-action-notes" className="block text-xs font-bold text-on-surface mb-1.5">
              Operational Notes (Optional)
            </label>
            <textarea
              id="inv-action-notes"
              rows={2}
              maxLength={1000}
              disabled={submitting}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Optional shelf batch, invoice note, or shift context"
              className="w-full px-3 py-2 rounded-xl bg-surface-container-low border border-surface-container text-sm text-on-surface focus:ring-2 focus:ring-primary/40 outline-none"
            />
          </div>

          {mode === 'DAMAGE_EXPIRY' && (
            <label className="flex items-start gap-2.5 text-xs text-on-surface cursor-pointer bg-surface-container-low p-3 rounded-xl border border-surface-container">
              <input
                type="checkbox"
                checked={damageConfirmed}
                disabled={submitting}
                onChange={(e) => setDamageConfirmed(e.target.checked)}
                className="mt-0.5 rounded border-outline text-error focus:ring-error"
              />
              <span>
                I confirm these damaged or expired units should be removed from StreetVerse online
                allocation and recorded in the immutable stock ledger.
              </span>
            </label>
          )}

          {error && (
            <div
              role="alert"
              className="rounded-xl bg-error/10 border border-error/30 px-4 py-3 text-xs font-semibold text-error flex items-start gap-2"
            >
              <span className="material-symbols-outlined text-base shrink-0">error</span>
              <span>{error}</span>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-surface-container">
            <span className="text-[11px] font-mono text-outline truncate max-w-xs" title={idempotencyKey}>
              Key: {idempotencyKey}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={submitting}
                onClick={onClose}
                className="px-4 py-2 rounded-xl bg-surface-container text-on-surface text-xs font-bold hover:bg-surface-container-high disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="px-4 py-2 rounded-xl bg-primary text-on-primary text-xs font-bold hover:opacity-95 disabled:opacity-60 flex items-center gap-1.5"
              >
                {submitting && (
                  <span className="material-symbols-outlined text-sm animate-spin">progress_activity</span>
                )}
                <span>
                  {submitting
                    ? 'Applying Update...'
                    : ACTION_TABS.find((t) => t.type === mode)?.label || 'Submit Update'}
                </span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
