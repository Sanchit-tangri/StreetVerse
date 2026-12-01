import React, { useEffect, useState } from 'react';
import { AuthorizedSellerStore } from '../../utils/sellerSession';
import {
  createSellerStoreListing,
  GlobalCatalogueProductPublic,
  StoreProductListing,
  StoreSpecificProduct,
  updateSellerStoreListing
} from '../../utils/sellerCatalogue';
import { getGroceryCategoryLabel } from '../../utils/catalogueConstants';

export type ListingModalTarget =
  | {
      mode: 'create-global';
      product: GlobalCatalogueProductPublic;
      preselectedVariantId?: string;
    }
  | {
      mode: 'create-store-product';
      product: StoreSpecificProduct;
      preselectedVariantId?: string;
    }
  | {
      mode: 'edit';
      listing: StoreProductListing;
    };

export interface SellerListingModalProps {
  apiUrl: string;
  token: string;
  activeStore: AuthorizedSellerStore;
  target: ListingModalTarget;
  onClose: () => void;
  onSaved: (message: string) => Promise<void>;
  onAuthExpired: (message?: string) => void;
}

export const SellerListingModal: React.FC<SellerListingModalProps> = ({
  apiUrl,
  token,
  activeStore,
  target,
  onClose,
  onSaved,
  onAuthExpired
}) => {
  const initialTitle = (() => {
    if (target.mode === 'edit') return target.listing.title;
    if (target.mode === 'create-global') {
      const v = target.product.variants.find((item) => item.id === target.preselectedVariantId);
      return v ? `${target.product.name} (${v.name})` : target.product.name;
    }
    const v = (target.product.variants || []).find((item) => item.id === target.preselectedVariantId);
    return v ? `${target.product.name} (${v.name})` : target.product.name;
  })();

  const [selectedVariantId, setSelectedVariantId] = useState<string>(() => {
    if (target.mode === 'edit') return '';
    return target.preselectedVariantId || '';
  });
  const [title, setTitle] = useState(initialTitle);
  const [priceInput, setPriceInput] = useState(() =>
    target.mode === 'edit' ? String(target.listing.price) : ''
  );
  const [descriptionOverride, setDescriptionOverride] = useState(() =>
    target.mode === 'edit' ? target.listing.description_override || '' : ''
  );
  const [imagesText, setImagesText] = useState(() => {
    if (target.mode === 'edit') return (target.listing.images || []).join('\n');
    if (target.mode === 'create-store-product') return (target.product.images || []).join('\n');
    return '';
  });
  const [isAvailable, setIsAvailable] = useState(() =>
    target.mode === 'edit' ? Boolean(target.listing.is_available) : true
  );
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);

  useEffect(() => {
    setErrorMsg(null);
    setErrorCode(null);
  }, [target]);

  const handleVariantChange = (nextVariantId: string) => {
    setSelectedVariantId(nextVariantId);
    if (target.mode === 'create-global') {
      const v = target.product.variants.find((item) => item.id === nextVariantId);
      setTitle(v ? `${target.product.name} (${v.name})` : target.product.name);
    } else if (target.mode === 'create-store-product') {
      const v = (target.product.variants || []).find((item) => item.id === nextVariantId);
      setTitle(v ? `${target.product.name} (${v.name})` : target.product.name);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setErrorMsg(null);
    setErrorCode(null);

    const parsedPrice = Number(priceInput);
    if (!title.trim()) {
      setErrorMsg('Listing title is required.');
      return;
    }
    if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
      setErrorMsg('Price must be a valid non-negative amount.');
      return;
    }

    const parsedImages = imagesText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 6);

    setSubmitting(true);
    const res =
      target.mode === 'edit'
        ? await updateSellerStoreListing({
            apiUrl,
            token,
            activeStore,
            listingId: target.listing.id,
            title: title.trim(),
            price: parsedPrice,
            descriptionOverride,
            images: parsedImages,
            isAvailable
          })
        : target.mode === 'create-global'
          ? await createSellerStoreListing({
              apiUrl,
              token,
              activeStore,
              title: title.trim(),
              price: parsedPrice,
              category: target.product.category,
              catalogueProductId: target.product.id,
              catalogueVariantId: selectedVariantId || null,
              descriptionOverride,
              images: parsedImages,
              isAvailable
            })
          : await createSellerStoreListing({
              apiUrl,
              token,
              activeStore,
              title: title.trim(),
              price: parsedPrice,
              category: target.product.category,
              storeSpecificProductId: target.product.id,
              storeSpecificVariantId: selectedVariantId || null,
              descriptionOverride,
              images: parsedImages,
              isAvailable
            });

    setSubmitting(false);

    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok) {
      setErrorMsg(res.error || 'Failed to save store listing.');
      setErrorCode(res.code);
      return;
    }

    await onSaved(
      target.mode === 'edit'
        ? `Updated listing "${title.trim()}".`
        : `Listed "${title.trim()}" on ${activeStore.businessName}.`
    );
  };

  const variantChoices =
    target.mode === 'create-global'
      ? target.product.variants
      : target.mode === 'create-store-product'
        ? (target.product.variants || []).filter((v) => v.status === 'ACTIVE')
        : [];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={target.mode === 'edit' ? 'Edit Store Listing' : 'Add Product Listing to Store'}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 backdrop-blur-xs"
    >
      <div className="w-full max-w-xl bg-surface-container-lowest rounded-2xl border border-surface-container shadow-2xl p-6 flex flex-col gap-4 max-h-[90vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-3 border-b border-surface-container pb-3">
          <div>
            <h3 className="font-headline-sm text-lg font-bold text-on-surface">
              {target.mode === 'edit'
                ? 'Edit Store Listing'
                : target.mode === 'create-global'
                  ? 'List Global Catalogue Product'
                  : 'List Store-Specific Product'}
            </h3>
            <p className="text-xs text-on-surface-variant mt-0.5">
              Store: <span className="font-bold">{activeStore.businessName}</span> • Set your store price, display overrides, and storefront listing visibility.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close listing modal"
            className="p-1.5 rounded-lg bg-surface-container hover:bg-surface-container-high"
          >
            <span className="material-symbols-outlined text-lg">close</span>
          </button>
        </div>

        {/* Source summary */}
        <div className="p-3 rounded-xl bg-surface-container-low border border-surface-container text-xs flex flex-col gap-1">
          {target.mode === 'edit' ? (
            <>
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-bold text-on-surface">
                  {target.listing.product_name || target.listing.title}
                </span>
                <span className="px-2 py-0.5 rounded-full bg-surface-container text-[10px] font-bold">
                  {target.listing.catalogue_product_id ? 'Global Catalogue Link' : 'Store-Specific Product'}
                </span>
                {target.listing.variant_name && (
                  <span className="px-2 py-0.5 rounded-full bg-primary/10 text-primary text-[10px] font-bold">
                    Variant: {target.listing.variant_name}
                  </span>
                )}
              </div>
              <span className="text-[11px] text-outline">
                Category: {getGroceryCategoryLabel(target.listing.category)} • Listing ID: {target.listing.id}
              </span>
            </>
          ) : (
            <>
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-bold text-on-surface">{target.product.name}</span>
                <span className="px-2 py-0.5 rounded-full bg-surface-container text-[10px] font-bold">
                  {target.mode === 'create-global' ? 'Global Identity (Read-Only)' : 'Merchant Product'}
                </span>
                <span className="px-2 py-0.5 rounded-full bg-secondary-container text-on-secondary-container text-[10px] font-bold">
                  {getGroceryCategoryLabel(target.product.category)}
                </span>
              </div>
              {target.product.barcode && (
                <span className="text-[11px] font-mono text-outline">Barcode: {target.product.barcode}</span>
              )}
            </>
          )}
        </div>

        {errorMsg && (
          <div role="alert" className="p-3 rounded-xl bg-error/10 border border-error/30 text-error text-xs font-semibold">
            {errorMsg} {errorCode ? `(${errorCode})` : ''}
            {errorCode === 'DUPLICATE_STORE_LISTING' && (
              <p className="font-normal mt-1">
                An active listing already exists in {activeStore.businessName} for this product and variant. Edit or archive the existing listing instead.
              </p>
            )}
          </div>
        )}

        <form onSubmit={handleSubmit} className="flex flex-col gap-3">
          {target.mode !== 'edit' && variantChoices.length > 0 && (
            <div className="flex flex-col gap-1">
              <label htmlFor="listing-variant-select" className="text-[11px] font-bold">
                Variant Selection <span className="text-outline font-normal">(Optional)</span>
              </label>
              <select
                id="listing-variant-select"
                value={selectedVariantId}
                onChange={(e) => handleVariantChange(e.target.value)}
                className="bg-surface-container-low border border-surface-container rounded-lg px-2.5 py-2 text-xs"
              >
                <option value="">Base product (no variant)</option>
                {variantChoices.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name} {v.barcode ? `(${v.barcode})` : ''}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="flex flex-col gap-1">
              <label htmlFor="listing-title-input" className="text-[11px] font-bold">
                Store Listing Title <span className="text-error">*</span>
              </label>
              <input
                id="listing-title-input"
                type="text"
                required
                maxLength={200}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                className="bg-surface-container-low border border-surface-container rounded-lg px-2.5 py-2 text-xs"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="listing-price-input" className="text-[11px] font-bold">
                Store Price (INR) <span className="text-error">*</span>
              </label>
              <input
                id="listing-price-input"
                type="number"
                required
                min="0"
                step="0.01"
                value={priceInput}
                onChange={(e) => setPriceInput(e.target.value)}
                placeholder="e.g. 65.00"
                className="bg-surface-container-low border border-surface-container rounded-lg px-2.5 py-2 text-xs"
              />
            </div>
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor="listing-desc-input" className="text-[11px] font-bold">
              Description Override <span className="text-outline font-normal">(Optional)</span>
            </label>
            <textarea
              id="listing-desc-input"
              rows={2}
              maxLength={2000}
              value={descriptionOverride}
              onChange={(e) => setDescriptionOverride(e.target.value)}
              placeholder="Store-specific pack notes or local freshness details..."
              className="bg-surface-container-low border border-surface-container rounded-lg px-2.5 py-2 text-xs"
            />
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor="listing-images-input" className="text-[11px] font-bold">
              Listing Image URLs <span className="text-outline font-normal">(Up to 6, one per line)</span>
            </label>
            <textarea
              id="listing-images-input"
              rows={2}
              value={imagesText}
              onChange={(e) => setImagesText(e.target.value)}
              placeholder="https://example.com/product-image.jpg"
              className="bg-surface-container-low border border-surface-container rounded-lg px-2.5 py-2 text-xs font-mono"
            />
          </div>

          <label className="flex items-center gap-2 text-xs font-semibold cursor-pointer p-2.5 rounded-xl bg-surface-container-low border border-surface-container">
            <input
              type="checkbox"
              checked={isAvailable}
              onChange={(e) => setIsAvailable(e.target.checked)}
            />
            <span>
              Listing visible &amp; available on storefront (controls listing visibility, not physical stock counts)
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
              disabled={submitting}
              className="px-4 py-2 rounded-xl bg-primary text-on-primary text-xs font-bold disabled:opacity-50"
            >
              {submitting ? 'Saving...' : target.mode === 'edit' ? 'Save Listing' : 'Publish Listing'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
