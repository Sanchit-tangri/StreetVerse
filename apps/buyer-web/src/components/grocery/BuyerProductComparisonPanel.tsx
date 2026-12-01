import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import {
  CrossStorePriceOffer,
  fetchCrossStoreGlobalPriceComparison,
  formatInrPrice,
  resolveBuyerAvailabilityMeta
} from '../../utils/buyerCatalogue';

interface BuyerProductComparisonPanelProps {
  catalogueProductId: string;
  catalogueVariantId: string | null;
  productName: string;
  variantLabel?: string | null;
  currentStoreId?: string;
}

export const BuyerProductComparisonPanel: React.FC<BuyerProductComparisonPanelProps> = ({
  catalogueProductId,
  catalogueVariantId,
  productName,
  variantLabel,
  currentStoreId
}) => {
  const [offers, setOffers] = useState<CrossStorePriceOffer[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    fetchCrossStoreGlobalPriceComparison({
      catalogueProductId,
      catalogueVariantId
    }).then((res) => {
      if (cancelled) return;
      if (!res.ok || !res.data) {
        setOffers([]);
        setError(res.error || 'Unable to compare store prices right now.');
      } else {
        setOffers(res.data.offers);
      }
      setLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [catalogueProductId, catalogueVariantId, retryTick]);

  return (
    <section className="bg-surface-container-lowest border border-surface-container rounded-2xl p-space-lg flex flex-col gap-space-md shadow-xs">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div>
          <h2 className="font-headline-sm text-headline-sm font-bold text-on-surface">
            Compare Store Prices
          </h2>
          <p className="text-xs text-on-surface-variant mt-0.5">
            Exact match for <span className="font-semibold text-on-surface">{productName}</span>
            {variantLabel ? ` · ${variantLabel}` : ' · Standard option'} across open, Admin-approved stores.
          </p>
        </div>
        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-surface-container text-[11px] font-semibold text-on-surface-variant self-start">
          <span className="material-symbols-outlined text-xs text-primary">compare_arrows</span>
          Global Product Variant Match
        </span>
      </div>

      <div className="rounded-xl bg-surface-container-low border border-surface-container px-space-sm py-space-xs text-xs text-on-surface-variant flex items-start gap-2">
        <span className="material-symbols-outlined text-sm text-amber-500 shrink-0 mt-0.5">info</span>
        <span>
          Only listings linked to the identical global product and variant are compared. Store prices and
          availability snapshots are independent, availability is not reserved before checkout, and listing here
          does not confirm delivery eligibility to your selected address.
        </span>
      </div>

      {loading ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-space-sm">
          {[1, 2].map((idx) => (
            <div
              key={idx}
              className="h-20 rounded-xl bg-surface-container animate-pulse border border-surface-container-high"
            />
          ))}
        </div>
      ) : error ? (
        <div className="rounded-xl bg-red-500/10 border border-red-500/30 p-space-sm text-xs flex items-center justify-between gap-3">
          <span className="text-red-700 dark:text-red-300">{error}</span>
          <button
            type="button"
            onClick={() => setRetryTick((t) => t + 1)}
            className="px-3 py-1.5 rounded-lg bg-primary text-on-primary font-semibold shrink-0"
          >
            Retry
          </button>
        </div>
      ) : offers.length === 0 ? (
        <p className="text-sm text-on-surface-variant bg-surface-container-low rounded-xl p-space-md">
          No eligible stores currently have an available listing for this exact variant.
        </p>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-space-sm">
          {offers.map((offer) => {
            const isCurrentStore = Boolean(currentStoreId && offer.storeId === currentStoreId);
            const availMeta = resolveBuyerAvailabilityMeta({
              availabilityStatus: offer.availabilityStatus,
              isAvailable: offer.isAvailable
            });
            return (
              <div
                key={`${offer.storeId}-${offer.listingId}`}
                className={`rounded-xl p-space-md border flex items-center justify-between gap-space-sm ${
                  isCurrentStore
                    ? 'bg-primary/5 border-primary/40'
                    : 'bg-surface-container-low border-outline-variant'
                }`}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-semibold text-sm text-on-surface truncate">
                      {offer.storeName}
                    </span>
                    {isCurrentStore && (
                      <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-primary text-on-primary">
                        Current Store
                      </span>
                    )}
                    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold ${availMeta.badgeClass}`}>
                      <span className={`w-1.5 h-1.5 rounded-full ${availMeta.dotClass}`} />
                      <span>{availMeta.label}</span>
                    </span>
                  </div>
                  <p className="text-xs text-on-surface-variant truncate mt-0.5">
                    {offer.storeAddress}{offer.storePincode ? ` (${offer.storePincode})` : ''}
                  </p>
                  <p className="text-xs text-on-surface-variant truncate mt-0.5">{offer.title}</p>
                </div>
                <div className="text-right shrink-0 flex flex-col items-end gap-1">
                  <span className="font-headline-sm text-headline-sm font-bold text-on-surface">
                    {formatInrPrice(offer.price)}
                  </span>
                  {!isCurrentStore && (
                    <Link
                      href={`/stores/${encodeURIComponent(offer.storeId)}/products/${encodeURIComponent(offer.listingId)}`}
                      className="text-xs font-semibold text-primary hover:underline"
                    >
                      View at store
                    </Link>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};
