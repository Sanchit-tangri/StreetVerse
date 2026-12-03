import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { BuyerMarketplaceShell } from '../../components/grocery/BuyerMarketplaceShell';
import { BuyerProductComparisonPanel } from '../../components/grocery/BuyerProductComparisonPanel';
import { ProductImageWithFallback } from '../../components/grocery/ProductImageWithFallback';
import {
  fetchPublicGlobalProductDetail,
  formatAttributeEntries,
  formatGroceryCategoryLabel,
  PublicGlobalProduct
} from '../../utils/buyerCatalogue';
import { readSelectedBuyerLocation } from '../../utils/buyerLocation';

export default function BuyerGlobalProductComparisonPage() {
  const router = useRouter();
  const productId = typeof router.query.productId === 'string' ? router.query.productId : '';

  const [locationLabel, setLocationLabel] = useState<string>('All Covered Stores');
  const [product, setProduct] = useState<PublicGlobalProduct | null>(null);
  const [selectedVariantId, setSelectedVariantId] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState<number>(0);

  useEffect(() => {
    const loc = readSelectedBuyerLocation(null);
    if (loc.source !== 'UNSET') {
      setLocationLabel(loc.label);
    }
  }, []);

  useEffect(() => {
    if (!router.isReady || !productId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);

    fetchPublicGlobalProductDetail({ productId }).then((res) => {
      if (cancelled) return;
      if (!res.ok || !res.data) {
        setProduct(null);
        setError(res.error || 'Global product not found.');
      } else {
        const prod = res.data.product;
        setProduct(prod);
        setSelectedVariantId(
          Array.isArray(prod.variants) && prod.variants.length > 0 ? prod.variants[0].id : null
        );
      }
      setLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [router.isReady, productId, retryTick]);

  const selectedVariant =
    product?.variants?.find((v) => v.id === selectedVariantId) || null;
  const attrs = formatAttributeEntries(
    selectedVariant?.attributes && Object.keys(selectedVariant.attributes).length > 0
      ? selectedVariant.attributes
      : product?.attributes
  );

  return (
    <BuyerMarketplaceShell
      title={
        product
          ? `${product.name} — Compare Eligible Stores`
          : 'Global Product Comparison — StreetVerse'
      }
      locationLabel={locationLabel}
    >
      <div className="w-full max-w-6xl mx-auto px-margin-mobile lg:px-margin py-space-lg flex flex-col gap-space-lg">
        <Link
          href="/"
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-primary hover:underline self-start"
        >
          <span className="material-symbols-outlined text-base">arrow_back</span>
          <span>Back to Store Discovery</span>
        </Link>

        {loading ? (
          <div className="h-64 rounded-2xl bg-surface-container-lowest border border-surface-container animate-pulse" />
        ) : error || !product ? (
          <div className="rounded-2xl bg-red-500/10 border border-red-500/30 p-space-lg flex items-center justify-between gap-4">
            <span className="text-sm text-red-700 dark:text-red-300">
              {error || 'Product not found.'}
            </span>
            <button
              type="button"
              onClick={() => setRetryTick((t) => t + 1)}
              className="px-4 py-2 rounded-xl bg-primary text-on-primary text-xs font-semibold"
            >
              Retry
            </button>
          </div>
        ) : (
          <>
            <section className="bg-surface-container-lowest border border-surface-container rounded-2xl p-space-lg flex flex-col gap-space-md shadow-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="px-2.5 py-0.5 rounded-full bg-primary text-on-primary text-[11px] font-bold">
                  Global Catalogue Product
                </span>
                <span className="px-2.5 py-0.5 rounded-full bg-surface-container text-[11px] font-semibold text-on-surface-variant">
                  {formatGroceryCategoryLabel(product.category)}
                </span>
              </div>

              <div className="flex items-start gap-4">
                <div className="w-20 h-20 rounded-2xl bg-surface-container-low border border-surface-container flex items-center justify-center overflow-hidden shrink-0">
                  <ProductImageWithFallback
                    src={product.image_url}
                    alt={product.name}
                    fallbackIcon="shopping_basket"
                    iconClassName="text-3xl text-primary"
                  />
                </div>
                <div className="min-w-0 flex-1">
                  {product.brand && (
                    <p className="text-xs font-bold uppercase tracking-wider text-secondary">
                      {product.brand}
                    </p>
                  )}
                  <h1 className="font-headline-lg text-headline-lg font-bold text-on-surface mt-0.5">
                    {product.name}
                  </h1>
                  {product.description && (
                    <p className="text-sm text-on-surface-variant mt-2 max-w-3xl">
                      {product.description}
                    </p>
                  )}
                </div>
              </div>

              {product.variants && product.variants.length > 0 && (
                <div className="flex flex-col gap-2">
                  <label className="text-xs font-bold uppercase tracking-wider text-outline">
                    Compare Prices for Variant
                  </label>
                  <div className="flex flex-wrap gap-2">
                    {product.variants.map((variant) => {
                      const active = selectedVariantId === variant.id;
                      return (
                        <button
                          key={variant.id}
                          type="button"
                          onClick={() => setSelectedVariantId(variant.id)}
                          className={`px-3 py-1.5 rounded-xl border text-xs font-semibold transition-colors ${
                            active
                              ? 'bg-primary text-on-primary border-primary'
                              : 'bg-surface-container-low text-on-surface border-surface-container hover:border-primary/40'
                          }`}
                        >
                          {variant.name}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {attrs.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {attrs.map((a) => (
                    <span
                      key={a.key}
                      className="px-2.5 py-1 rounded-lg bg-surface-container-low border border-surface-container text-xs text-on-surface-variant"
                    >
                      <strong className="text-on-surface">{a.label}:</strong> {a.value}
                    </span>
                  ))}
                </div>
              )}

              <p className="text-xs text-on-surface-variant bg-surface-container-low rounded-xl px-space-sm py-space-xs border border-surface-container">
                Global catalogue specifications do not hold stock levels. Check individual store offers
                below for store-specific prices and availability snapshots.
              </p>
            </section>

            <BuyerProductComparisonPanel
              catalogueProductId={product.id}
              catalogueVariantId={selectedVariantId}
              productName={product.name}
              variantLabel={selectedVariant?.name ?? null}
            />
          </>
        )}
      </div>
    </BuyerMarketplaceShell>
  );
}
