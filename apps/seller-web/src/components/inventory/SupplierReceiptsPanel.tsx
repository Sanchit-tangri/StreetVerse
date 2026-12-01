import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AuthorizedSellerStore } from '../../utils/sellerSession';
import {
  computeUnallocatedReceiptQty,
  createInventoryIdempotencyKey,
  fetchSupplierReceiptDetail,
  fetchSupplierReceipts,
  getInventoryErrorMessage,
  recordSupplierReceiptApi,
  StoreInventoryListingItem,
  SupplierReceiptItemRecord,
  SupplierReceiptRecord
} from '../../utils/sellerInventory';

export interface SupplierReceiptsPanelProps {
  apiUrl: string;
  token: string;
  activeStore: AuthorizedSellerStore;
  canWrite: boolean;
  activeListings: StoreInventoryListingItem[];
  onAllocateFromReceiptItem: (params: {
    listingId: string;
    receiptItemId: string;
  }) => void;
  onAuthExpired: (message?: string) => void;
  refreshSignal: number;
}

interface DraftReceiptLine {
  key: string;
  listingId: string;
  receivedQuantity: string;
  unitCostNote: string;
  notes: string;
}

function getTodayIsoDate(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export const SupplierReceiptsPanel: React.FC<SupplierReceiptsPanelProps> = ({
  apiUrl,
  token,
  activeStore,
  canWrite,
  activeListings,
  onAllocateFromReceiptItem,
  onAuthExpired,
  refreshSignal
}) => {
  const [receipts, setReceipts] = useState<SupplierReceiptRecord[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [page, setPage] = useState(0);
  const pageSize = 15;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [bannerSuccess, setBannerSuccess] = useState<string | null>(null);

  // Selected receipt detail view
  const [selectedReceipt, setSelectedReceipt] = useState<{
    receipt: SupplierReceiptRecord;
    items: SupplierReceiptItemRecord[];
  } | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  // Create form drawer
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [supplierName, setSupplierName] = useState('');
  const [supplierContact, setSupplierContact] = useState('');
  const [receiptReference, setReceiptReference] = useState('');
  const [receiptDate, setReceiptDate] = useState<string>(getTodayIsoDate);
  const [receiptNotes, setReceiptNotes] = useState('');
  const [draftItems, setDraftItems] = useState<DraftReceiptLine[]>([
    { key: 'line-1', listingId: '', receivedQuantity: '10', unitCostNote: '', notes: '' }
  ]);
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() =>
    createInventoryIdempotencyKey('rcpt')
  );
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const activeStoreIdRef = useRef(activeStore.id);
  activeStoreIdRef.current = activeStore.id;

  const loadReceipts = useCallback(
    async (signal?: AbortSignal) => {
      const requestedStoreId = activeStore.id;
      setLoading(true);
      setError(null);

      const res = await fetchSupplierReceipts({
        apiUrl,
        token,
        activeStore,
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
        setError(res.error || 'Failed to load supplier receipts.');
        return;
      }

      setReceipts(res.data.receipts);
      setTotalCount(res.data.totalCount);
    },
    [apiUrl, token, activeStore, page, onAuthExpired]
  );

  // Clear stale state strictly on activeStore.id switch
  useEffect(() => {
    setReceipts([]);
    setTotalCount(0);
    setPage(0);
    setSelectedReceipt(null);
    setShowCreateForm(false);
    setBannerSuccess(null);
    setFormError(null);
    setError(null);
  }, [activeStore.id]);

  useEffect(() => {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    void loadReceipts(controller?.signal);
    return () => {
      controller?.abort();
    };
  }, [loadReceipts, refreshSignal]);

  const handleOpenReceiptDetail = async (receiptId: string) => {
    const requestedStoreId = activeStore.id;
    setLoadingDetail(true);
    setError(null);
    const res = await fetchSupplierReceiptDetail({
      apiUrl,
      token,
      activeStore,
      receiptId
    });
    if (activeStoreIdRef.current !== requestedStoreId) return;
    setLoadingDetail(false);

    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok || !res.data) {
      setError(res.error || 'Failed to load supplier receipt details.');
      return;
    }
    setSelectedReceipt({ receipt: res.data.receipt, items: res.data.items });
  };

  const resetForm = () => {
    setSupplierName('');
    setSupplierContact('');
    setReceiptReference('');
    setReceiptDate(getTodayIsoDate());
    setReceiptNotes('');
    setDraftItems([
      {
        key: `line-${Date.now()}`,
        listingId: activeListings[0]?.listing_id || '',
        receivedQuantity: '10',
        unitCostNote: '',
        notes: ''
      }
    ]);
    setIdempotencyKey(createInventoryIdempotencyKey('rcpt'));
    setFormError(null);
  };

  const handleAddLine = () => {
    setDraftItems((prev) => [
      ...prev,
      {
        key: `line-${Date.now()}-${prev.length}`,
        listingId: '',
        receivedQuantity: '1',
        unitCostNote: '',
        notes: ''
      }
    ]);
  };

  const handleUpdateLine = (key: string, patch: Partial<DraftReceiptLine>) => {
    setDraftItems((prev) => prev.map((line) => (line.key === key ? { ...line, ...patch } : line)));
    setIdempotencyKey(createInventoryIdempotencyKey('rcpt'));
  };

  const handleRemoveLine = (key: string) => {
    setDraftItems((prev) => (prev.length > 1 ? prev.filter((l) => l.key !== key) : prev));
  };

  const handleSubmitReceipt = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || !canWrite) return;
    setFormError(null);

    if (!supplierName.trim() || !receiptReference.trim()) {
      setFormError('Supplier name and invoice/receipt reference are required.');
      return;
    }

    const parsedItems: Array<{
      listingId: string;
      receivedQuantity: number;
      unitCostNote?: string;
      notes?: string;
    }> = [];
    const seen = new Set<string>();
    for (const line of draftItems) {
      if (!line.listingId) {
        setFormError('Select a store listing for every receipt line item.');
        return;
      }
      if (seen.has(line.listingId)) {
        setFormError('Each listing can appear only once per supplier receipt.');
        return;
      }
      seen.add(line.listingId);
      const qty = Number(line.receivedQuantity);
      if (!Number.isSafeInteger(qty) || qty <= 0) {
        setFormError('Received quantity must be a whole number of 1 or more.');
        return;
      }
      parsedItems.push({
        listingId: line.listingId,
        receivedQuantity: qty,
        unitCostNote: line.unitCostNote.trim() || undefined,
        notes: line.notes.trim() || undefined
      });
    }

    setSubmitting(true);
    const res = await recordSupplierReceiptApi({
      apiUrl,
      token,
      activeStore,
      supplierName,
      supplierContact,
      receiptReference,
      receiptDate,
      notes: receiptNotes,
      idempotencyKey,
      items: parsedItems
    });
    setSubmitting(false);

    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok || !res.data) {
      setFormError(getInventoryErrorMessage(res, 'Could not save supplier receipt.'));
      return;
    }

    setShowCreateForm(false);
    setSelectedReceipt({ receipt: res.data.receipt, items: res.data.items });
    setBannerSuccess(
      `Supplier receipt "${res.data.receipt.receipt_reference}" recorded (0 units auto-allocated online). Use "Allocate Online" on any item below to add StreetVerse capacity.`
    );
    await loadReceipts();
  };

  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));

  return (
    <div className="flex flex-col gap-4">
      {/* Important Domain Rule Banner */}
      <div className="rounded-2xl bg-primary/10 border border-primary/25 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-2.5 text-xs text-on-surface">
          <span className="material-symbols-outlined text-primary text-lg shrink-0">receipt_long</span>
          <div>
            <p className="font-bold text-primary">
              Supplier Receipts Are Delivery Audit Records Only (Zero Auto-Allocation)
            </p>
            <p className="text-on-surface-variant mt-0.5">
              Saving a supplier receipt records delivered quantities without increasing StreetVerse online
              stock or claiming to represent your full shop inventory. After saving, choose exactly how
              many received units to allocate online.
            </p>
          </div>
        </div>
        {canWrite && (
          <button
            type="button"
            onClick={() => {
              if (!showCreateForm) resetForm();
              setShowCreateForm((v) => !v);
            }}
            className="px-4 py-2 rounded-xl bg-primary text-on-primary text-xs font-bold shrink-0 flex items-center gap-1.5"
          >
              <span className="material-symbols-outlined text-base">
                {showCreateForm ? 'close' : 'add'}
              </span>
              <span>{showCreateForm ? 'Close form' : 'Record new stock received'}</span>
            </button>
        )}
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
        <div role="alert" className="rounded-xl bg-error/10 border border-error/30 px-4 py-3 text-xs font-semibold text-error">
          {error}
        </div>
      )}

      {/* Record Supplier Receipt Form */}
      {showCreateForm && canWrite && (
        <form
          onSubmit={handleSubmitReceipt}
          className="bg-surface-container-lowest rounded-2xl border border-surface-container p-5 shadow-xs flex flex-col gap-4"
        >
          <div className="flex items-center justify-between gap-2 border-b border-surface-container pb-3">
            <div>
              <h3 className="font-headline-sm text-base font-bold text-on-surface">
                New Supplier Receipt ({activeStore.businessName})
              </h3>
              <p className="text-xs text-on-surface-variant">
                Receipt items remain at 0 allocated online until you explicitly allocate them.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3">
            <div>
              <label htmlFor="rcpt-supplier-name" className="block text-xs font-bold text-on-surface mb-1">
                Supplier Name *
              </label>
              <input
                id="rcpt-supplier-name"
                type="text"
                required
                disabled={submitting}
                value={supplierName}
                onChange={(e) => setSupplierName(e.target.value)}
                placeholder="e.g. Metro Agro Distributors"
                className="w-full px-3 py-2 rounded-xl bg-surface-container-low border border-surface-container text-sm text-on-surface"
              />
            </div>

            <div>
              <label htmlFor="rcpt-reference" className="block text-xs font-bold text-on-surface mb-1">
                Invoice / Receipt Reference *
              </label>
              <input
                id="rcpt-reference"
                type="text"
                required
                disabled={submitting}
                value={receiptReference}
                onChange={(e) => setReceiptReference(e.target.value)}
                placeholder="e.g. INV-2026-0842"
                className="w-full px-3 py-2 rounded-xl bg-surface-container-low border border-surface-container text-sm text-on-surface"
              />
            </div>

            <div>
              <label htmlFor="rcpt-date" className="block text-xs font-bold text-on-surface mb-1">
                Receipt Date *
              </label>
              <input
                id="rcpt-date"
                type="date"
                required
                disabled={submitting}
                value={receiptDate}
                onChange={(e) => setReceiptDate(e.target.value)}
                className="w-full px-3 py-2 rounded-xl bg-surface-container-low border border-surface-container text-sm text-on-surface"
              />
            </div>

            <div>
              <label htmlFor="rcpt-contact" className="block text-xs font-bold text-on-surface mb-1">
                Supplier Contact (Optional)
              </label>
              <input
                id="rcpt-contact"
                type="text"
                disabled={submitting}
                value={supplierContact}
                onChange={(e) => setSupplierContact(e.target.value)}
                placeholder="Phone or rep name"
                className="w-full px-3 py-2 rounded-xl bg-surface-container-low border border-surface-container text-sm text-on-surface"
              />
            </div>
          </div>

          <div>
            <label htmlFor="rcpt-notes" className="block text-xs font-bold text-on-surface mb-1">
              Receipt Notes (Optional)
            </label>
            <input
              id="rcpt-notes"
              type="text"
              disabled={submitting}
              value={receiptNotes}
              onChange={(e) => setReceiptNotes(e.target.value)}
              placeholder="e.g. Morning wholesale delivery"
              className="w-full px-3 py-2 rounded-xl bg-surface-container-low border border-surface-container text-sm text-on-surface"
            />
          </div>

          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-on-surface uppercase tracking-wide">
                Received Listing Line Items
              </span>
              <button
                type="button"
                disabled={submitting}
                onClick={handleAddLine}
                className="px-2.5 py-1 rounded-lg bg-surface-container text-xs font-bold text-on-surface hover:bg-surface-container-high"
              >
                + Add Line Item
              </button>
            </div>

            {draftItems.map((line, idx) => (
              <div
                key={line.key}
                className="grid grid-cols-1 md:grid-cols-12 gap-2 items-end bg-surface-container-low p-3 rounded-xl border border-surface-container"
              >
                <div className="md:col-span-5">
                  <label className="block text-[11px] font-bold text-outline mb-1">
                    Listing #{idx + 1} *
                  </label>
                  <select
                    required
                    disabled={submitting}
                    value={line.listingId}
                    onChange={(e) => handleUpdateLine(line.key, { listingId: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg bg-surface-container-lowest border border-surface-container text-xs text-on-surface"
                  >
                    <option value="">Select active store listing...</option>
                    {activeListings
                      .filter((l) => l.listing_status === 'ACTIVE')
                      .map((l) => (
                        <option key={l.listing_id} value={l.listing_id}>
                          {l.listing_title}
                          {l.variant_name ? ` (${l.variant_name})` : ''}
                        </option>
                      ))}
                  </select>
                </div>

                <div className="md:col-span-2">
                  <label className="block text-[11px] font-bold text-outline mb-1">
                    Received Qty *
                  </label>
                  <input
                    type="number"
                    min={1}
                    step={1}
                    required
                    disabled={submitting}
                    value={line.receivedQuantity}
                    onChange={(e) => handleUpdateLine(line.key, { receivedQuantity: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg bg-surface-container-lowest border border-surface-container text-xs font-bold text-on-surface"
                  />
                </div>

                <div className="md:col-span-2">
                  <label className="block text-[11px] font-bold text-outline mb-1">
                    Cost Note
                  </label>
                  <input
                    type="text"
                    disabled={submitting}
                    value={line.unitCostNote}
                    onChange={(e) => handleUpdateLine(line.key, { unitCostNote: e.target.value })}
                    placeholder="Optional"
                    className="w-full px-3 py-2 rounded-lg bg-surface-container-lowest border border-surface-container text-xs text-on-surface"
                  />
                </div>

                <div className="md:col-span-2">
                  <label className="block text-[11px] font-bold text-outline mb-1">Line Notes</label>
                  <input
                    type="text"
                    disabled={submitting}
                    value={line.notes}
                    onChange={(e) => handleUpdateLine(line.key, { notes: e.target.value })}
                    placeholder="Batch/note"
                    className="w-full px-3 py-2 rounded-lg bg-surface-container-lowest border border-surface-container text-xs text-on-surface"
                  />
                </div>

                <div className="md:col-span-1 flex justify-end">
                  <button
                    type="button"
                    disabled={submitting || draftItems.length === 1}
                    onClick={() => handleRemoveLine(line.key)}
                    className="p-2 rounded-lg text-error hover:bg-error/10 disabled:opacity-30"
                    title="Remove line item"
                  >
                    <span className="material-symbols-outlined text-base">delete</span>
                  </button>
                </div>
              </div>
            ))}
          </div>

          {formError && (
            <div role="alert" className="rounded-xl bg-error/10 border border-error/30 px-3 py-2 text-xs font-semibold text-error">
              {formError}
            </div>
          )}

          <div className="flex justify-end gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={() => setShowCreateForm(false)}
              className="px-4 py-2 rounded-xl bg-surface-container text-xs font-bold text-on-surface"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-2 rounded-xl bg-primary text-on-primary text-xs font-bold disabled:opacity-60"
            >
              {submitting ? 'Saving Receipt...' : 'Save Supplier Receipt (0 Auto-Allocated)'}
            </button>
          </div>
        </form>
      )}

      {/* Split View: Receipt List + Detail Drawer */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className={`${selectedReceipt ? 'lg:col-span-7' : 'lg:col-span-12'} bg-surface-container-lowest rounded-2xl border border-surface-container overflow-hidden`}>
          <div className="px-4 py-3 border-b border-surface-container flex items-center justify-between bg-surface-container-low">
            <h3 className="font-headline-sm text-sm font-bold text-on-surface">
              Recorded Supplier Receipts ({totalCount})
            </h3>
            <span className="text-xs text-outline">Page {page + 1} of {totalPages}</span>
          </div>

          {loading ? (
            <div className="p-8 text-center text-xs text-on-surface-variant">
              Loading supplier receipts...
            </div>
          ) : receipts.length === 0 ? (
            <div className="p-8 text-center text-xs text-on-surface-variant">
              No supplier receipts recorded for {activeStore.businessName} yet.
            </div>
          ) : (
            <div className="divide-y divide-surface-container">
              {receipts.map((receipt) => {
                const items = receipt.items || [];
                const totalReceived = items.reduce((s, i) => s + Number(i.received_quantity || 0), 0);
                const totalAllocated = items.reduce(
                  (s, i) => s + Number(i.allocated_online_quantity || 0),
                  0
                );
                const totalRemaining = Math.max(0, totalReceived - totalAllocated);
                const isSelected = selectedReceipt?.receipt.id === receipt.id;

                return (
                  <div
                    key={receipt.id}
                    className={`p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                      isSelected ? 'bg-primary/5' : ''
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-bold text-sm text-on-surface">
                          {receipt.receipt_reference}
                        </span>
                        <span className="text-xs px-2 py-0.5 rounded-full bg-surface-container text-on-surface-variant font-semibold">
                          {String(receipt.receipt_date).slice(0, 10)}
                        </span>
                      </div>
                      <p className="text-xs text-on-surface-variant mt-0.5">
                        Supplier: <strong>{receipt.supplier_name}</strong>
                        {receipt.supplier_contact ? ` (${receipt.supplier_contact})` : ''} •{' '}
                        {items.length} item(s)
                      </p>
                      <p className="text-xs text-outline mt-1">
                        Received: <strong>{totalReceived}</strong> • Allocated Online:{' '}
                        <strong>{totalAllocated}</strong> • Remaining Available:{' '}
                        <strong className="text-secondary">{totalRemaining}</strong>
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleOpenReceiptDetail(receipt.id)}
                      className="px-3 py-1.5 rounded-xl bg-surface-container-low border border-surface-container hover:border-primary text-xs font-bold text-primary shrink-0"
                    >
                      {loadingDetail && isSelected ? 'Loading...' : 'View Items & Allocate'}
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {totalPages > 1 && (
            <div className="px-4 py-3 border-t border-surface-container flex items-center justify-between text-xs">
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
          )}
        </div>

        {/* Receipt Detail View */}
        {selectedReceipt && (
          <div className="lg:col-span-5 bg-surface-container-lowest rounded-2xl border border-surface-container p-4 flex flex-col gap-3">
            <div className="flex items-start justify-between gap-2 border-b border-surface-container pb-3">
              <div>
                <p className="text-[11px] font-bold uppercase text-primary">Receipt Breakdown</p>
                <h4 className="font-headline-sm text-base font-bold text-on-surface">
                  {selectedReceipt.receipt.receipt_reference}
                </h4>
                <p className="text-xs text-on-surface-variant">
                  {selectedReceipt.receipt.supplier_name} •{' '}
                  {String(selectedReceipt.receipt.receipt_date).slice(0, 10)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedReceipt(null)}
                className="p-1 rounded-lg hover:bg-surface-container text-on-surface-variant"
                aria-label="Close receipt detail"
              >
                <span className="material-symbols-outlined text-base">close</span>
              </button>
            </div>

            {selectedReceipt.receipt.notes && (
              <p className="text-xs text-on-surface-variant bg-surface-container-low rounded-xl p-2.5">
                Notes: {selectedReceipt.receipt.notes}
              </p>
            )}

            <div className="flex flex-col gap-2">
              {selectedReceipt.items.map((item) => {
                const remaining = computeUnallocatedReceiptQty(item);
                return (
                  <div
                    key={item.id}
                    className="rounded-xl border border-surface-container bg-surface-container-low p-3 flex flex-col gap-2"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-xs font-bold text-on-surface">
                        {item.listing_title || item.listing_id}
                      </span>
                      {canWrite && remaining > 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            onAllocateFromReceiptItem({
                              listingId: item.listing_id,
                              receiptItemId: item.id
                            })
                          }
                          className="px-2.5 py-1 rounded-lg bg-primary text-on-primary text-[11px] font-bold shrink-0"
                        >
                          Allocate Online
                        </button>
                      )}
                    </div>
                    <div className="grid grid-cols-3 gap-2 text-[11px]">
                      <div>
                        <span className="text-outline block">Received</span>
                        <strong className="text-on-surface">{item.received_quantity}</strong>
                      </div>
                      <div>
                        <span className="text-outline block">Allocated Online</span>
                        <strong className="text-on-surface">{item.allocated_online_quantity}</strong>
                      </div>
                      <div>
                        <span className="text-outline block">Remaining</span>
                        <strong className={remaining > 0 ? 'text-secondary' : 'text-outline'}>
                          {remaining}
                        </strong>
                      </div>
                    </div>
                    {(item.unit_cost_note || item.notes) && (
                      <p className="text-[11px] text-on-surface-variant">
                        {[item.unit_cost_note, item.notes].filter(Boolean).join(' • ')}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
