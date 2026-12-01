import React, { useCallback, useEffect, useState } from 'react';
import { AuthorizedSellerStore, hasSellerPermission } from '../../utils/sellerSession';
import {
  createSellerStoreProductVariant,
  fetchSellerStoreProductDetail,
  StoreSpecificProduct,
  StoreSpecificVariant,
  updateSellerStoreProduct,
  updateSellerStoreProductVariant
} from '../../utils/sellerCatalogue';
import {
  AttributeDraftState,
  buildAttributesPayloadFromDraft,
  createAttributeDraft,
  formatAttributesSummary,
  getCatalogueStatusMeta,
  getGroceryCategoryLabel,
  GROCERY_CATEGORY_OPTIONS
} from '../../utils/catalogueConstants';
import { AdminCatalogueAttributesFields } from '../admin/AdminCatalogueAttributesFields';

export interface SellerStoreProductDrawerProps {
  apiUrl: string;
  token: string;
  activeStore: AuthorizedSellerStore;
  productId: string;
  onClose: () => void;
  onMutated: (message: string) => Promise<void>;
  onRequestListProduct: (product: StoreSpecificProduct, variantId?: string) => void;
  onAuthExpired: (message?: string) => void;
}

export const SellerStoreProductDrawer: React.FC<SellerStoreProductDrawerProps> = ({
  apiUrl,
  token,
  activeStore,
  productId,
  onClose,
  onMutated,
  onRequestListProduct,
  onAuthExpired
}) => {
  const canWrite = hasSellerPermission(activeStore, 'INVENTORY_WRITE');

  const [product, setProduct] = useState<StoreSpecificProduct | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // Edit product form state
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState('GROCERY');
  const [barcode, setBarcode] = useState('');
  const [imagesText, setImagesText] = useState('');
  const [attrDraft, setAttrDraft] = useState<AttributeDraftState>(() => createAttributeDraft('GROCERY'));
  const [savingProduct, setSavingProduct] = useState(false);
  const [confirmArchiveProduct, setConfirmArchiveProduct] = useState(false);

  // Create variant state
  const [showNewVariant, setShowNewVariant] = useState(false);
  const [newVariantName, setNewVariantName] = useState('');
  const [newVariantBarcode, setNewVariantBarcode] = useState('');
  const [newVariantDraft, setNewVariantDraft] = useState<AttributeDraftState>(() =>
    createAttributeDraft('GROCERY')
  );
  const [creatingVariant, setCreatingVariant] = useState(false);

  // Edit / Archive variant state
  const [editingVariantId, setEditingVariantId] = useState<string | null>(null);
  const [editVariantName, setEditVariantName] = useState('');
  const [editVariantBarcode, setEditVariantBarcode] = useState('');
  const [editVariantDraft, setEditVariantDraft] = useState<AttributeDraftState>(() =>
    createAttributeDraft('GROCERY')
  );
  const [confirmArchiveVariantId, setConfirmArchiveVariantId] = useState<string | null>(null);
  const [savingVariantId, setSavingVariantId] = useState<string | null>(null);

  const loadDetail = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    const res = await fetchSellerStoreProductDetail({
      apiUrl,
      token,
      activeStore,
      productId
    });
    setLoading(false);

    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok || !res.data) {
      setErrorMsg(res.error || 'Failed to load store-specific product.');
      return;
    }

    const p = res.data.product;
    setProduct(p);
    setName(p.name);
    setDescription(p.description || '');
    setCategory(p.category);
    setBarcode(p.barcode || '');
    setImagesText((p.images || []).join('\n'));
    setAttrDraft(createAttributeDraft(p.category, p.attributes));
    setNewVariantDraft(createAttributeDraft(p.category, p.attributes));
    setConfirmArchiveProduct(false);
    setEditingVariantId(null);
    setConfirmArchiveVariantId(null);
  }, [apiUrl, token, activeStore, productId, onAuthExpired]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail]);

  const isProductActive = product?.status === 'ACTIVE';

  const handleSaveProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!product || !isProductActive || !canWrite || savingProduct) return;
    setErrorMsg(null);
    setSuccessMsg(null);

    const built = buildAttributesPayloadFromDraft(category, attrDraft);
    if (!built.ok) {
      setErrorMsg(built.error);
      return;
    }

    const parsedImages = imagesText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 6);

    setSavingProduct(true);
    const res = await updateSellerStoreProduct({
      apiUrl,
      token,
      activeStore,
      productId: product.id,
      name: name.trim(),
      description,
      category,
      barcode,
      attributes: built.attributes,
      images: parsedImages
    });
    setSavingProduct(false);

    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok) {
      setErrorMsg(`${res.error || 'Failed to update store product.'}${res.code ? ` (${res.code})` : ''}`);
      return;
    }

    setSuccessMsg('Store-specific product updated.');
    await loadDetail();
    await onMutated(`Updated store product "${name.trim()}".`);
  };

  const handleArchiveProduct = async () => {
    if (!product || !isProductActive || !canWrite || savingProduct) return;
    setErrorMsg(null);
    setSavingProduct(true);
    const res = await updateSellerStoreProduct({
      apiUrl,
      token,
      activeStore,
      productId: product.id,
      archive: true
    });
    setSavingProduct(false);
    setConfirmArchiveProduct(false);

    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok) {
      setErrorMsg(`${res.error || 'Failed to archive store product.'}${res.code ? ` (${res.code})` : ''}`);
      return;
    }

    await loadDetail();
    await onMutated(`Archived store-specific product "${product.name}".`);
  };

  const handleCreateVariant = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!product || !isProductActive || !canWrite || creatingVariant) return;
    setErrorMsg(null);
    setSuccessMsg(null);

    if (!newVariantName.trim()) {
      setErrorMsg('Variant name is required.');
      return;
    }

    const built = buildAttributesPayloadFromDraft(product.category, newVariantDraft);
    if (!built.ok) {
      setErrorMsg(built.error);
      return;
    }

    setCreatingVariant(true);
    const res = await createSellerStoreProductVariant({
      apiUrl,
      token,
      activeStore,
      productId: product.id,
      name: newVariantName.trim(),
      barcode: newVariantBarcode,
      attributes: built.attributes
    });
    setCreatingVariant(false);

    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok) {
      setErrorMsg(`${res.error || 'Failed to create store variant.'}${res.code ? ` (${res.code})` : ''}`);
      return;
    }

    setNewVariantName('');
    setNewVariantBarcode('');
    setShowNewVariant(false);
    setSuccessMsg('Store variant created.');
    await loadDetail();
    await onMutated(`Added variant "${newVariantName.trim()}" to "${product.name}".`);
  };

  const startEditVariant = (v: StoreSpecificVariant) => {
    if (!product) return;
    setEditingVariantId(v.id);
    setEditVariantName(v.name);
    setEditVariantBarcode(v.barcode || '');
    setEditVariantDraft(createAttributeDraft(product.category, v.attributes));
    setConfirmArchiveVariantId(null);
    setErrorMsg(null);
  };

  const handleSaveVariant = async (variantId: string) => {
    if (!product || !isProductActive || !canWrite || savingVariantId) return;
    setErrorMsg(null);
    setSuccessMsg(null);

    if (!editVariantName.trim()) {
      setErrorMsg('Variant name is required.');
      return;
    }
    const built = buildAttributesPayloadFromDraft(product.category, editVariantDraft);
    if (!built.ok) {
      setErrorMsg(built.error);
      return;
    }

    setSavingVariantId(variantId);
    const res = await updateSellerStoreProductVariant({
      apiUrl,
      token,
      activeStore,
      productId: product.id,
      variantId,
      name: editVariantName.trim(),
      barcode: editVariantBarcode,
      attributes: built.attributes
    });
    setSavingVariantId(null);

    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok) {
      setErrorMsg(`${res.error || 'Failed to update store variant.'}${res.code ? ` (${res.code})` : ''}`);
      return;
    }

    setEditingVariantId(null);
    setSuccessMsg('Store variant updated.');
    await loadDetail();
    await onMutated(`Updated store variant "${editVariantName.trim()}".`);
  };

  const handleArchiveVariant = async (v: StoreSpecificVariant) => {
    if (!product || !isProductActive || !canWrite || savingVariantId || v.status !== 'ACTIVE') return;
    setErrorMsg(null);
    setSavingVariantId(v.id);
    const res = await updateSellerStoreProductVariant({
      apiUrl,
      token,
      activeStore,
      productId: product.id,
      variantId: v.id,
      archive: true
    });
    setSavingVariantId(null);
    setConfirmArchiveVariantId(null);

    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok) {
      setErrorMsg(`${res.error || 'Failed to archive store variant.'}${res.code ? ` (${res.code})` : ''}`);
      return;
    }

    setSuccessMsg(`Store variant "${v.name}" soft-archived.`);
    await loadDetail();
    await onMutated(`Archived store variant "${v.name}".`);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Store-Specific Product Management"
      className="fixed inset-0 z-50 flex justify-end bg-black/40 backdrop-blur-xs"
    >
      <div className="w-full max-w-2xl bg-surface-container-lowest h-full overflow-y-auto border-l border-surface-container shadow-2xl p-6 flex flex-col gap-5">
        <div className="flex items-start justify-between gap-3 border-b border-surface-container pb-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="font-headline-sm text-lg font-bold text-on-surface truncate">
                {product ? product.name : 'Store Product Details'}
              </h3>
              {product && (
                <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${getCatalogueStatusMeta(product.status).toneClass}`}>
                  {product.status}
                </span>
              )}
              <span className="px-2 py-0.5 rounded-full bg-primary/10 text-primary text-[10px] font-bold">
                Store-Only Identity
              </span>
            </div>
            <p className="text-[11px] text-outline mt-1">
              Private to {activeStore.businessName} • ID: <span className="font-mono">{productId}</span>
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close store product drawer"
            className="p-1.5 rounded-lg bg-surface-container hover:bg-surface-container-high"
          >
            <span className="material-symbols-outlined text-lg">close</span>
          </button>
        </div>

        {loading ? (
          <div className="p-8 text-center text-xs text-on-surface-variant">Loading store-specific product details...</div>
        ) : !product ? (
          <div role="alert" className="p-4 rounded-xl bg-error/10 border border-error/30 text-error text-xs font-semibold">
            {errorMsg || 'Store-specific product could not be loaded.'}
          </div>
        ) : (
          <>
            {!isProductActive && (
              <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-900 dark:text-amber-200 text-xs">
                This store-specific product is <span className="font-bold">ARCHIVED</span>. Historical references stay preserved; edits, new variants, and new listings are disabled.
              </div>
            )}

            {errorMsg && (
              <div role="alert" className="p-3 rounded-xl bg-error/10 border border-error/30 text-error text-xs font-semibold">
                {errorMsg}
              </div>
            )}

            {successMsg && (
              <div className="p-3 rounded-xl bg-secondary-container text-on-secondary-container text-xs font-semibold">
                {successMsg}
              </div>
            )}

            {/* Quick action to create a store listing from this product */}
            {isProductActive && canWrite && (
              <div className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-xl bg-primary/5 border border-primary/20 text-xs">
                <span>Ready to offer &quot;{product.name}&quot; on your storefront?</span>
                <button
                  type="button"
                  onClick={() => onRequestListProduct(product)}
                  className="px-3.5 py-1.5 rounded-lg bg-primary text-on-primary font-bold"
                >
                  + Create Store Listing
                </button>
              </div>
            )}

            <form onSubmit={handleSaveProduct} className="flex flex-col gap-3 p-4 rounded-xl bg-surface-container-low border border-surface-container">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-bold uppercase tracking-wider text-on-surface-variant">
                  Edit Store Product Metadata
                </h4>
                <span className="text-[11px] text-outline">
                  Category: {getGroceryCategoryLabel(product.category)}
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="flex flex-col gap-1">
                  <label htmlFor="sp-edit-name" className="text-[11px] font-bold">
                    Product Name
                  </label>
                  <input
                    id="sp-edit-name"
                    type="text"
                    required
                    maxLength={200}
                    disabled={!isProductActive || !canWrite || savingProduct}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    className="bg-surface-container-lowest border border-surface-container rounded-lg px-2.5 py-2 text-xs disabled:opacity-60"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor="sp-edit-category" className="text-[11px] font-bold">
                    Grocery Category
                  </label>
                  <select
                    id="sp-edit-category"
                    disabled={!isProductActive || !canWrite || savingProduct}
                    value={category}
                    onChange={(e) => {
                      const next = e.target.value;
                      setCategory(next);
                      setAttrDraft(createAttributeDraft(next, null));
                    }}
                    className="bg-surface-container-lowest border border-surface-container rounded-lg px-2.5 py-2 text-xs disabled:opacity-60"
                  >
                    {GROCERY_CATEGORY_OPTIONS.map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex flex-col gap-1 sm:col-span-2">
                  <label htmlFor="sp-edit-barcode" className="text-[11px] font-bold">
                    Barcode <span className="text-outline font-normal">(Unique within this store)</span>
                  </label>
                  <input
                    id="sp-edit-barcode"
                    type="text"
                    maxLength={80}
                    disabled={!isProductActive || !canWrite || savingProduct}
                    value={barcode}
                    onChange={(e) => setBarcode(e.target.value)}
                    placeholder="Optional barcode"
                    className="bg-surface-container-lowest border border-surface-container rounded-lg px-2.5 py-2 text-xs font-mono disabled:opacity-60"
                  />
                </div>
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor="sp-edit-desc" className="text-[11px] font-bold">
                  Description
                </label>
                <textarea
                  id="sp-edit-desc"
                  rows={2}
                  maxLength={4000}
                  disabled={!isProductActive || !canWrite || savingProduct}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  className="bg-surface-container-lowest border border-surface-container rounded-lg px-2.5 py-2 text-xs disabled:opacity-60"
                />
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor="sp-edit-images" className="text-[11px] font-bold">
                  Product Image URLs <span className="text-outline font-normal">(Up to 6, one per line)</span>
                </label>
                <textarea
                  id="sp-edit-images"
                  rows={2}
                  disabled={!isProductActive || !canWrite || savingProduct}
                  value={imagesText}
                  onChange={(e) => setImagesText(e.target.value)}
                  className="bg-surface-container-lowest border border-surface-container rounded-lg px-2.5 py-2 text-xs font-mono disabled:opacity-60"
                />
              </div>

              <AdminCatalogueAttributesFields
                category={category}
                draft={attrDraft}
                onChange={setAttrDraft}
                disabled={!isProductActive || !canWrite || savingProduct}
                idPrefix="sp-edit"
              />

              {isProductActive && canWrite && (
                <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                  {!confirmArchiveProduct ? (
                    <button
                      type="button"
                      disabled={savingProduct}
                      onClick={() => setConfirmArchiveProduct(true)}
                      className="px-3 py-1.5 rounded-lg bg-error/10 hover:bg-error/20 text-error text-xs font-bold"
                    >
                      Archive Store Product
                    </button>
                  ) : (
                    <div className="flex items-center gap-2 bg-error/10 border border-error/30 px-3 py-1.5 rounded-lg text-xs">
                      <span className="font-semibold text-error">Soft-archive this store product?</span>
                      <button
                        type="button"
                        disabled={savingProduct}
                        onClick={() => void handleArchiveProduct()}
                        className="px-2.5 py-1 rounded bg-error text-on-error font-bold"
                      >
                        Confirm Archive
                      </button>
                      <button
                        type="button"
                        disabled={savingProduct}
                        onClick={() => setConfirmArchiveProduct(false)}
                        className="px-2 py-1 rounded bg-surface-container font-semibold"
                      >
                        Cancel
                      </button>
                    </div>
                  )}

                  <button
                    type="submit"
                    disabled={savingProduct}
                    className="px-4 py-2 rounded-xl bg-primary text-on-primary text-xs font-bold disabled:opacity-50"
                  >
                    {savingProduct ? 'Saving...' : 'Save Product'}
                  </button>
                </div>
              )}
            </form>

            {/* Variants Section */}
            <div className="flex flex-col gap-3 p-4 rounded-xl bg-surface-container-low border border-surface-container">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h4 className="text-xs font-bold uppercase tracking-wider text-on-surface-variant">
                    Store Product Variants ({(product.variants || []).length})
                  </h4>
                  <p className="text-[11px] text-outline">
                    Validated against persisted category {product.category}.
                  </p>
                </div>
                {isProductActive && canWrite && (
                  <button
                    type="button"
                    onClick={() => {
                      setNewVariantDraft(createAttributeDraft(product.category, product.attributes));
                      setShowNewVariant((v) => !v);
                    }}
                    className="px-3 py-1.5 rounded-xl bg-primary text-on-primary text-xs font-bold"
                  >
                    {showNewVariant ? 'Cancel' : '+ Add Variant'}
                  </button>
                )}
              </div>

              {showNewVariant && isProductActive && canWrite && (
                <form
                  onSubmit={handleCreateVariant}
                  className="p-3 rounded-xl bg-surface-container-lowest border border-primary/30 flex flex-col gap-3"
                >
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div className="flex flex-col gap-1">
                      <label htmlFor="sp-new-var-name" className="text-[11px] font-bold">
                        Variant Name <span className="text-error">*</span>
                      </label>
                      <input
                        id="sp-new-var-name"
                        type="text"
                        required
                        maxLength={160}
                        value={newVariantName}
                        onChange={(e) => setNewVariantName(e.target.value)}
                        placeholder="e.g. 250g Pouch"
                        className="bg-surface-container-low border border-surface-container rounded-lg px-2.5 py-2 text-xs"
                      />
                    </div>
                    <div className="flex flex-col gap-1">
                      <label htmlFor="sp-new-var-barcode" className="text-[11px] font-bold">
                        Barcode
                      </label>
                      <input
                        id="sp-new-var-barcode"
                        type="text"
                        maxLength={80}
                        value={newVariantBarcode}
                        onChange={(e) => setNewVariantBarcode(e.target.value)}
                        className="bg-surface-container-low border border-surface-container rounded-lg px-2.5 py-2 text-xs font-mono"
                      />
                    </div>
                  </div>
                  <AdminCatalogueAttributesFields
                    category={product.category}
                    draft={newVariantDraft}
                    onChange={setNewVariantDraft}
                    disabled={creatingVariant}
                    idPrefix="sp-new-var"
                  />
                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={creatingVariant}
                      className="px-3.5 py-1.5 rounded-lg bg-primary text-on-primary text-xs font-bold disabled:opacity-50"
                    >
                      {creatingVariant ? 'Creating...' : 'Create Variant'}
                    </button>
                  </div>
                </form>
              )}

              {(product.variants || []).length === 0 ? (
                <div className="p-4 rounded-xl bg-surface-container-lowest border border-dashed border-surface-container text-center text-xs text-on-surface-variant">
                  No variants added yet.
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {(product.variants || []).map((v) => {
                    const isVarActive = v.status === 'ACTIVE';
                    const isEditing = editingVariantId === v.id;
                    const isConfirmArchive = confirmArchiveVariantId === v.id;
                    const busy = savingVariantId === v.id;

                    return (
                      <div
                        key={v.id}
                        className="p-3 rounded-xl bg-surface-container-lowest border border-surface-container flex flex-col gap-2"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div>
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="font-bold text-xs">{v.name}</span>
                              <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${getCatalogueStatusMeta(v.status).toneClass}`}>
                                {v.status}
                              </span>
                              {v.barcode && (
                                <span className="text-[10px] font-mono text-outline">Barcode: {v.barcode}</span>
                              )}
                            </div>
                            <p className="text-[11px] text-on-surface-variant mt-0.5">
                              {formatAttributesSummary(v.attributes)}
                            </p>
                          </div>

                          {isProductActive && isVarActive && canWrite && !isEditing && (
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => onRequestListProduct(product, v.id)}
                                className="px-2.5 py-1 rounded-lg bg-primary/10 text-primary text-[11px] font-bold"
                              >
                                List Variant
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => startEditVariant(v)}
                                className="px-2.5 py-1 rounded-lg bg-surface-container text-[11px] font-bold"
                              >
                                Edit
                              </button>
                              {!isConfirmArchive && (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => setConfirmArchiveVariantId(v.id)}
                                  className="px-2.5 py-1 rounded-lg bg-error/10 text-error text-[11px] font-bold"
                                >
                                  Archive
                                </button>
                              )}
                            </div>
                          )}
                        </div>

                        {isConfirmArchive && isProductActive && isVarActive && (
                          <div className="flex items-center justify-between gap-2 p-2 rounded-lg bg-error/10 border border-error/30 text-xs">
                            <span className="text-error font-semibold">Soft-archive variant &quot;{v.name}&quot;?</span>
                            <div className="flex gap-1.5">
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void handleArchiveVariant(v)}
                                className="px-2.5 py-1 rounded bg-error text-on-error font-bold"
                              >
                                Confirm
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => setConfirmArchiveVariantId(null)}
                                className="px-2 py-1 rounded bg-surface-container font-semibold"
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        )}

                        {isEditing && isProductActive && isVarActive && (
                          <div className="p-2.5 rounded-lg bg-surface-container-low border border-primary/30 flex flex-col gap-2">
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                              <input
                                type="text"
                                maxLength={160}
                                value={editVariantName}
                                onChange={(e) => setEditVariantName(e.target.value)}
                                placeholder="Variant name"
                                className="bg-surface-container-lowest border border-surface-container rounded-lg px-2.5 py-1.5 text-xs"
                              />
                              <input
                                type="text"
                                maxLength={80}
                                value={editVariantBarcode}
                                onChange={(e) => setEditVariantBarcode(e.target.value)}
                                placeholder="Barcode"
                                className="bg-surface-container-lowest border border-surface-container rounded-lg px-2.5 py-1.5 text-xs font-mono"
                              />
                            </div>
                            <AdminCatalogueAttributesFields
                              category={product.category}
                              draft={editVariantDraft}
                              onChange={setEditVariantDraft}
                              disabled={busy}
                              idPrefix={`sp-edit-var-${v.id}`}
                            />
                            <div className="flex justify-end gap-2">
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => setEditingVariantId(null)}
                                className="px-3 py-1 rounded-lg bg-surface-container text-xs font-semibold"
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void handleSaveVariant(v.id)}
                                className="px-3 py-1 rounded-lg bg-primary text-on-primary text-xs font-bold"
                              >
                                {busy ? 'Saving...' : 'Save Variant'}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
};
