import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AuthorizedSellerStore } from '../../utils/sellerSession';
import {
  fetchSellerStorefrontStatus,
  NO_ELIGIBLE_LISTINGS_WARNING,
  StorefrontAvailabilityView,
  updateSellerStorefrontStatus
} from '../../utils/sellerStorefront';

export interface SellerStorefrontControlCardProps {
  apiUrl?: string;
  token: string;
  activeStore: AuthorizedSellerStore;
  kycStatus?: string | null;
  onStorefrontUpdated?: (storefront: StorefrontAvailabilityView) => void;
  onAuthExpired: (reason?: string) => void;
}

export const SellerStorefrontControlCard: React.FC<SellerStorefrontControlCardProps> = ({
  apiUrl,
  token,
  activeStore,
  kycStatus,
  onStorefrontUpdated,
  onAuthExpired
}) => {
  const [storefront, setStorefront] = useState<StorefrontAvailabilityView | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [confirmAction, setConfirmAction] = useState<'OPEN' | 'PAUSE' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const activeStoreIdRef = useRef(activeStore.id);
  activeStoreIdRef.current = activeStore.id;

  const hydrate = useCallback(
    async (signal?: AbortSignal) => {
      const targetStoreId = activeStore.id;
      setLoading(true);
      setError(null);
      const res = await fetchSellerStorefrontStatus({
        apiUrl,
        token,
        activeStore,
        signal
      });
      if (signal?.aborted || activeStoreIdRef.current !== targetStoreId) return;
      setLoading(false);

      if (res.authExpired) {
        onAuthExpired(res.error || undefined);
        return;
      }
      if (!res.ok || !res.data) {
        setError(res.error || 'Unable to inspect storefront availability.');
        return;
      }
      setStorefront(res.data.storefront);
    },
    [apiUrl, token, activeStore, onAuthExpired]
  );

  useEffect(() => {
    setStorefront(null);
    setConfirmAction(null);
    setError(null);
    setNotice(null);
    const controller = new AbortController();
    void hydrate(controller.signal);
    return () => controller.abort();
  }, [hydrate, kycStatus]);

  const handleConfirmTransition = async () => {
    if (!confirmAction || submitting) return;
    const actionToExecute = confirmAction;
    const targetStoreId = activeStore.id;
    setSubmitting(true);
    setError(null);
    setNotice(null);

    const res = await updateSellerStorefrontStatus({
      apiUrl,
      token,
      activeStore,
      action: actionToExecute
    });

    if (activeStoreIdRef.current !== targetStoreId) return;
    setSubmitting(false);

    if (res.authExpired) {
      setConfirmAction(null);
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok || !res.data) {
      setConfirmAction(null);
      setError(res.error || 'Failed to update storefront availability.');
      return;
    }

    setConfirmAction(null);
    setStorefront(res.data.storefront);
    setNotice(
      res.data.storefront.isOpen
        ? 'Storefront is now OPEN to customers.'
        : 'Storefront is now paused. Existing orders remain unaffected.'
    );
    onStorefrontUpdated?.(res.data.storefront);
  };

  const resolvedIsOpen = storefront ? storefront.isOpen : activeStore.isOpen;
  const resolvedKycStatus = (storefront?.kycStatus || kycStatus || 'PENDING_SUBMISSION').toUpperCase();
  const isSuspended = storefront ? storefront.isSuspended : resolvedKycStatus === 'SUSPENDED';
  const isKycApproved = resolvedKycStatus === 'APPROVED' && (storefront ? storefront.isVerified : true);

  return (
    <section
      data-testid="seller-storefront-availability-card"
      className="bg-surface-container-lowest p-space-lg rounded-2xl border border-surface-container shadow-xs flex flex-col gap-space-sm"
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="font-headline-sm text-base font-bold text-on-surface">
              Storefront Availability
            </h4>
            {isSuspended ? (
              <span
                data-testid="storefront-status-badge"
                className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-error/15 text-error border border-error/30"
              >
                Suspended
              </span>
            ) : !isKycApproved ? (
              <span
                data-testid="storefront-status-badge"
                className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/30"
              >
                Pending KYC Approval
              </span>
            ) : resolvedIsOpen ? (
              <span
                data-testid="storefront-status-badge"
                className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30"
              >
                Storefront Active
              </span>
            ) : (
              <span
                data-testid="storefront-status-badge"
                className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-amber-500/15 text-amber-800 dark:text-amber-200 border border-amber-500/30"
              >
                Storefront Not Active
              </span>
            )}
          </div>

          <p className="text-xs text-on-surface-variant mt-1 leading-relaxed">
            {isSuspended ? (
              'Suspended stores cannot open their storefront until Admin reviews your corrective response and reactivates the store.'
            ) : !isKycApproved ? (
              'Your storefront can only be opened after Admin KYC verification is approved.'
            ) : resolvedIsOpen ? (
              'Your storefront is live and visible to customers when you have eligible products and inventory.'
            ) : (
              'Your KYC verification is approved, but your storefront is still closed to customers. Open your storefront when you are ready to appear in customer search and receive orders.'
            )}
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {resolvedIsOpen ? (
            <button
              type="button"
              data-testid="seller-pause-storefront-btn"
              onClick={() => setConfirmAction('PAUSE')}
              disabled={loading || submitting}
              className="px-4 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold disabled:opacity-50"
            >
              Pause Storefront
            </button>
          ) : (
            <button
              type="button"
              data-testid="seller-open-storefront-btn"
              onClick={() => setConfirmAction('OPEN')}
              disabled={loading || submitting || !isKycApproved || isSuspended}
              className="px-4 py-2 rounded-xl bg-secondary hover:bg-secondary/90 text-on-secondary text-xs font-bold disabled:opacity-50 disabled:cursor-not-allowed"
            >
              Open Storefront
            </button>
          )}
        </div>
      </div>

      {storefront && (
        <div className="flex flex-wrap items-center gap-3 text-[11px] text-on-surface-variant">
          <span>
            Active catalogue listings: <strong className="text-on-surface">{storefront.activeListingsCount}</strong>
          </span>
          <span>
            In-stock online items:{' '}
            <strong className="text-on-surface">{storefront.eligibleDiscoverableListingsCount}</strong>
          </span>
          <span>
            Buyer discovery status:{' '}
            <strong className="text-on-surface">
              {storefront.discoverableInBuyerCatalogue ? 'Discoverable' : 'Hidden'}
            </strong>
          </span>
        </div>
      )}

      {resolvedIsOpen &&
        isKycApproved &&
        !isSuspended &&
        storefront &&
        (storefront.noListingsWarning || storefront.eligibleDiscoverableListingsCount === 0) && (
          <div
            role="status"
            data-testid="seller-storefront-empty-listings-warning"
            className="p-3 rounded-xl bg-amber-500/15 border border-amber-500/40 text-amber-900 dark:text-amber-200 text-xs font-semibold flex items-start gap-2"
          >
            <span className="material-symbols-outlined text-base shrink-0">inventory</span>
            <span>{storefront.noListingsWarning || NO_ELIGIBLE_LISTINGS_WARNING}</span>
          </div>
        )}

      {error && (
        <div
          role="alert"
          className="p-3 rounded-xl bg-error/10 border border-error/30 text-error text-xs font-semibold"
        >
          {error}
        </div>
      )}

      {notice && (
        <div
          role="status"
          className="p-3 rounded-xl bg-secondary/10 border border-secondary/30 text-secondary text-xs font-semibold"
        >
          {notice}
        </div>
      )}

      {confirmAction && (
        <div
          data-testid="seller-storefront-confirm-modal"
          className="p-3.5 rounded-xl bg-surface-container-low border border-primary/40 flex flex-col gap-2.5"
        >
          <p className="text-xs font-bold text-on-surface">
            {confirmAction === 'OPEN'
              ? 'Confirm opening storefront to shoppers?'
              : 'Confirm pausing storefront for new customer discovery?'}
          </p>
          <p className="text-[11px] text-on-surface-variant leading-relaxed">
            {confirmAction === 'OPEN'
              ? 'Your approved storefront will become active. Customers will discover your store as soon as eligible products and online inventory are available.'
              : 'Your storefront will be hidden from new customer browsing and search, while all existing accepted and in-progress orders remain preserved so you can complete fulfilment.'}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="seller-storefront-confirm-submit"
              onClick={() => void handleConfirmTransition()}
              disabled={submitting}
              className="px-4 py-1.5 rounded-xl bg-primary text-on-primary text-xs font-bold disabled:opacity-50"
            >
              {submitting
                ? 'Updating…'
                : confirmAction === 'OPEN'
                  ? 'Confirm Open Storefront'
                  : 'Confirm Pause Storefront'}
            </button>
            <button
              type="button"
              onClick={() => setConfirmAction(null)}
              disabled={submitting}
              className="px-3 py-1.5 rounded-xl bg-surface-container text-xs font-semibold text-on-surface"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </section>
  );
};
