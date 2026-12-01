import React, { useEffect, useState } from 'react';
import { AdminAccountPublic, AdminMergeConflictDetails } from '../../utils/adminSession';
import {
  AdminCatalogueProduct,
  fetchAdminCatalogueProducts,
  mergeAdminCatalogueProducts
} from '../../utils/adminCatalogue';
import { getGroceryCategoryLabel } from '../../utils/catalogueConstants';

export interface AdminCatalogueMergeModalProps {
  apiUrl: string;
  token: string;
  admin: AdminAccountPublic;
  initialSourceId?: string;
  onClose: () => void;
  onMerged: (message: string) => Promise<void>;
  onAuthExpired: (message?: string) => void;
}

export const AdminCatalogueMergeModal: React.FC<AdminCatalogueMergeModalProps> = ({
  apiUrl,
  token,
  admin,
  initialSourceId,
  onClose,
  onMerged,
  onAuthExpired
}) => {
  const [activeProducts, setActiveProducts] = useState<AdminCatalogueProduct[]>([]);
  const [loadingOptions, setLoadingOptions] = useState(true);
  const [sourceId, setSourceId] = useState(initialSourceId || '');
  const [targetId, setTargetId] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [conflict, setConflict] = useState<AdminMergeConflictDetails | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function loadActive() {
      setLoadingOptions(true);
      const res = await fetchAdminCatalogueProducts({
        apiUrl,
        token,
        admin,
        status: 'ACTIVE',
        limit: 100,
        offset: 0
      });
      if (cancelled) return;
      setLoadingOptions(false);
      if (res.authExpired) {
        onAuthExpired(res.error || undefined);
        return;
      }
      if (!res.ok || !res.data) {
        setErrorMsg(res.error || 'Failed to load active catalogue products.');
        return;
      }
      setActiveProducts(res.data.products);
    }
    void loadActive();
    return () => {
      cancelled = true;
    };
  }, [apiUrl, token, admin, onAuthExpired]);

  const sourceProduct = activeProducts.find((p) => p.id === sourceId) || null;
  const targetProduct = activeProducts.find((p) => p.id === targetId) || null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sourceId || !targetId || sourceId === targetId || !confirmed || submitting) return;

    setSubmitting(true);
    setErrorMsg(null);
    setErrorCode(null);
    setConflict(null);

    const res = await mergeAdminCatalogueProducts({
      apiUrl,
      token,
      admin,
      sourceId,
      targetId
    });
    setSubmitting(false);

    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }

    if (!res.ok) {
      setErrorMsg(res.error || 'Catalogue merge failed.');
      setErrorCode(res.code);
      setConflict(res.conflict || null);
      return;
    }

    await onMerged(
      `Merged "${sourceProduct?.name || sourceId}" into "${targetProduct?.name || targetId}".`
    );
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Merge Global Catalogue Products"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 backdrop-blur-xs"
    >
      <div className="w-full max-w-2xl bg-surface-container-lowest rounded-2xl border border-surface-container shadow-2xl p-6 flex flex-col gap-4 max-h-[90vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-3 border-b border-surface-container pb-3">
          <div>
            <h3 className="font-headline-sm text-lg font-bold text-on-surface">
              Merge Duplicate Global Catalogue Products
            </h3>
            <p className="text-xs text-on-surface-variant mt-0.5">
              Consolidate a duplicate active global product into a canonical target identity while preserving merchant pricing, titles, and audit logs.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close merge dialog"
            className="p-1.5 rounded-lg bg-surface-container hover:bg-surface-container-high"
          >
            <span className="material-symbols-outlined text-lg">close</span>
          </button>
        </div>

        {loadingOptions ? (
          <div className="p-6 text-center text-xs text-on-surface-variant">
            Loading active global products...
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="flex flex-col gap-1">
                <label htmlFor="merge-source-select" className="text-xs font-bold">
                  Source Product (will become MERGED)
                </label>
                <select
                  id="merge-source-select"
                  required
                  value={sourceId}
                  onChange={(e) => {
                    setSourceId(e.target.value);
                    setConfirmed(false);
                    setErrorMsg(null);
                    setConflict(null);
                  }}
                  className="bg-surface-container-low border border-surface-container rounded-xl px-3 py-2 text-xs"
                >
                  <option value="">Select source product...</option>
                  {activeProducts.map((p) => (
                    <option key={p.id} value={p.id} disabled={p.id === targetId}>
                      {p.name} {p.brand ? `(${p.brand})` : ''} — {p.category}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor="merge-target-select" className="text-xs font-bold">
                  Target Product (stays ACTIVE)
                </label>
                <select
                  id="merge-target-select"
                  required
                  value={targetId}
                  onChange={(e) => {
                    setTargetId(e.target.value);
                    setConfirmed(false);
                    setErrorMsg(null);
                    setConflict(null);
                  }}
                  className="bg-surface-container-low border border-surface-container rounded-xl px-3 py-2 text-xs"
                >
                  <option value="">Select canonical target...</option>
                  {activeProducts.map((p) => (
                    <option key={p.id} value={p.id} disabled={p.id === sourceId}>
                      {p.name} {p.brand ? `(${p.brand})` : ''} — {p.category}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {sourceProduct && targetProduct && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs flex flex-col gap-1">
                  <span className="text-[10px] font-bold uppercase text-amber-900 dark:text-amber-200">
                    Source (Retiring to MERGED)
                  </span>
                  <span className="font-bold text-on-surface">{sourceProduct.name}</span>
                  <span className="text-on-surface-variant">
                    {sourceProduct.brand || 'No brand'} • {getGroceryCategoryLabel(sourceProduct.category)}
                  </span>
                  <span className="text-[11px] text-outline">
                    Variants: {sourceProduct.active_variant_count} active / {sourceProduct.variant_count} total
                  </span>
                  <span className="text-[10px] font-mono text-outline break-all">{sourceProduct.id}</span>
                </div>

                <div className="p-3 rounded-xl bg-secondary-container/40 border border-secondary/30 text-xs flex flex-col gap-1">
                  <span className="text-[10px] font-bold uppercase text-on-secondary-container">
                    Target (Canonical ACTIVE Identity)
                  </span>
                  <span className="font-bold text-on-surface">{targetProduct.name}</span>
                  <span className="text-on-surface-variant">
                    {targetProduct.brand || 'No brand'} • {getGroceryCategoryLabel(targetProduct.category)}
                  </span>
                  <span className="text-[11px] text-outline">
                    Variants: {targetProduct.active_variant_count} active / {targetProduct.variant_count} total
                  </span>
                  <span className="text-[10px] font-mono text-outline break-all">{targetProduct.id}</span>
                </div>
              </div>
            )}

            <div className="p-3 rounded-xl bg-surface-container-low border border-surface-container text-xs text-on-surface-variant">
              Merging marks the source product as <span className="font-bold">MERGED</span> and reassigns eligible store listings to the target product identity without modifying merchant prices, titles, descriptions, or images. If any store already has conflicting listings, the backend aborts and rolls back atomically.
            </div>

            {errorMsg && (
              <div role="alert" className="p-3.5 rounded-xl bg-error/10 border border-error/30 text-error text-xs flex flex-col gap-1.5">
                <div className="font-bold">
                  {errorMsg} {errorCode ? `(${errorCode})` : ''}
                </div>
                {conflict && (
                  <div className="p-2.5 rounded-lg bg-surface-container-lowest border border-error/20 text-on-surface font-mono text-[11px] flex flex-col gap-1">
                    <div>
                      <span className="font-bold">Merchant ID:</span> {conflict.merchant_id || '—'}
                    </div>
                    <div>
                      <span className="font-bold">Source Listing ID:</span> {conflict.source_listing_id || '—'}
                    </div>
                    <div>
                      <span className="font-bold">Target Listing ID:</span> {conflict.target_listing_id || '—'}
                    </div>
                    {conflict.catalogue_variant_id && (
                      <div>
                        <span className="font-bold">Catalogue Variant ID:</span> {conflict.catalogue_variant_id}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            <label className="flex items-start gap-2 text-xs cursor-pointer">
              <input
                type="checkbox"
                checked={confirmed}
                disabled={!sourceProduct || !targetProduct || sourceId === targetId || submitting}
                onChange={(e) => setConfirmed(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                I confirm that the source identity should be permanently marked <span className="font-bold">MERGED</span> into the target identity.
              </span>
            </label>

            <div className="flex justify-end gap-2 pt-2 border-t border-surface-container">
              <button
                type="button"
                disabled={submitting}
                onClick={onClose}
                className="px-4 py-2 rounded-xl bg-surface-container text-xs font-bold"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={!sourceProduct || !targetProduct || sourceId === targetId || !confirmed || submitting}
                className="px-4 py-2 rounded-xl bg-primary text-on-primary text-xs font-bold disabled:opacity-40"
              >
                {submitting ? 'Merging...' : 'Confirm Merge'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
