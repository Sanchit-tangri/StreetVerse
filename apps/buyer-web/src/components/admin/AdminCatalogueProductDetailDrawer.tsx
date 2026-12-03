import React, { useEffect, useState } from 'react';
import { AdminAccountPublic, hasAdminPermission } from '../../utils/adminSession';
import {
  AdminCatalogueProduct,
  AdminCatalogueVariant,
  createAdminCatalogueVariant,
  updateAdminCatalogueProduct,
  updateAdminCatalogueVariant
} from '../../utils/adminCatalogue';
import {
  AttributeDraftState,
  buildAttributesPayloadFromDraft,
  createAttributeDraft,
  formatAttributesSummary,
  getCatalogueStatusMeta,
  getGroceryCategoryLabel,
  GROCERY_CATEGORY_OPTIONS,
  validateCatalogueImageUrlClient
} from '../../utils/catalogueConstants';
import { AdminCatalogueAttributesFields } from './AdminCatalogueAttributesFields';
import { ProductImageWithFallback } from '../grocery/ProductImageWithFallback';

export interface AdminCatalogueProductDetailDrawerProps {
  apiUrl: string;
  token: string;
  admin: AdminAccountPublic;
  product: AdminCatalogueProduct;
  onClose: () => void;
  onMutated: (message: string) => Promise<void>;
  onAuthExpired: (message?: string) => void;
}

export const AdminCatalogueProductDetailDrawer: React.FC<AdminCatalogueProductDetailDrawerProps> = ({
  apiUrl,
  token,
  admin,
  product,
  onClose,
  onMutated,
  onAuthExpired
}) => {
  const canCurate = hasAdminPermission(admin, 'KYC_REVIEW_DECIDE');
  const isProductActive = product.status === 'ACTIVE';
  const statusMeta = getCatalogueStatusMeta(product.status);

  // Product edit form state
  const [name, setName] = useState(product.name);
  const [brand, setBrand] = useState(product.brand || '');
  const [description, setDescription] = useState(product.description || '');
  const [category, setCategory] = useState(product.category);
  const [barcode, setBarcode] = useState(product.barcode || '');
  const [imageUrl, setImageUrl] = useState(product.image_url || '');
  const [attrDraft, setAttrDraft] = useState<AttributeDraftState>(() =>
    createAttributeDraft(product.category, product.attributes)
  );
  const [savingProduct, setSavingProduct] = useState(false);
  const [confirmArchiveProduct, setConfirmArchiveProduct] = useState(false);

  // Variant creation state
  const [showNewVariant, setShowNewVariant] = useState(false);
  const [newVariantName, setNewVariantName] = useState('');
  const [newVariantBarcode, setNewVariantBarcode] = useState('');
  const [newVariantDraft, setNewVariantDraft] = useState<AttributeDraftState>(() =>
    createAttributeDraft(product.category, product.attributes)
  );
  const [creatingVariant, setCreatingVariant] = useState(false);

  // Variant edit / archive state
  const [editingVariantId, setEditingVariantId] = useState<string | null>(null);
  const [editVariantName, setEditVariantName] = useState('');
  const [editVariantBarcode, setEditVariantBarcode] = useState('');
  const [editVariantDraft, setEditVariantDraft] = useState<AttributeDraftState>(() =>
    createAttributeDraft(product.category)
  );
  const [confirmArchiveVariantId, setConfirmArchiveVariantId] = useState<string | null>(null);
  const [savingVariantId, setSavingVariantId] = useState<string | null>(null);

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  useEffect(() => {
    setName(product.name);
    setBrand(product.brand || '');
    setDescription(product.description || '');
    setCategory(product.category);
    setBarcode(product.barcode || '');
    setImageUrl(product.image_url || '');
    setAttrDraft(createAttributeDraft(product.category, product.attributes));
    setNewVariantDraft(createAttributeDraft(product.category, product.attributes));
    setConfirmArchiveProduct(false);
    setEditingVariantId(null);
    setConfirmArchiveVariantId(null);
  }, [product]);

  const handleCategoryChange = (nextCategory: string) => {
    setCategory(nextCategory);
    setAttrDraft(createAttributeDraft(nextCategory, null));
  };

  const handleSaveProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isProductActive || !canCurate || savingProduct) return;
    setErrorMsg(null);
    setSuccessMsg(null);

    const imgCheck = validateCatalogueImageUrlClient(imageUrl);
    if (!imgCheck.ok) {
      setErrorMsg(imgCheck.error);
      return;
    }

    const built = buildAttributesPayloadFromDraft(category, attrDraft);
    if (!built.ok) {
      setErrorMsg(built.error);
      return;
    }

    setSavingProduct(true);
    const res = await updateAdminCatalogueProduct({
      apiUrl,
      token,
      admin,
      productId: product.id,
      name: name.trim(),
      brand,
      description,
      category,
      barcode,
      imageUrl: imgCheck.value,
      attributes: built.attributes
    });
    setSavingProduct(false);

    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok) {
      setErrorMsg(`${res.error || 'Failed to update product.'}${res.code ? ` (${res.code})` : ''}`);
      return;
    }

    setSuccessMsg('Global product updated.');
    await onMutated(`Updated global product "${name.trim()}".`);
  };

  const handleArchiveProduct = async () => {
    if (!isProductActive || !canCurate || savingProduct) return;
    setErrorMsg(null);
    setSuccessMsg(null);
    setSavingProduct(true);
    const res = await updateAdminCatalogueProduct({
      apiUrl,
      token,
      admin,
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
      setErrorMsg(`${res.error || 'Failed to archive product.'}${res.code ? ` (${res.code})` : ''}`);
      return;
    }

    await onMutated(`Archived global product "${product.name}". Historical references remain intact.`);
  };

  const handleCreateVariant = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isProductActive || !canCurate || creatingVariant) return;
    setErrorMsg(null);
    setSuccessMsg(null);

    if (!newVariantName.trim()) {
      setErrorMsg('Variant name is required.');
      return;
    }
    // Variants always use the persisted parent product category
    const built = buildAttributesPayloadFromDraft(product.category, newVariantDraft);
    if (!built.ok) {
      setErrorMsg(built.error);
      return;
    }

    setCreatingVariant(true);
    const res = await createAdminCatalogueVariant({
      apiUrl,
      token,
      admin,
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
      setErrorMsg(`${res.error || 'Failed to create variant.'}${res.code ? ` (${res.code})` : ''}`);
      return;
    }

    setNewVariantName('');
    setNewVariantBarcode('');
    setShowNewVariant(false);
    setSuccessMsg('Variant created.');
    await onMutated(`Added variant "${newVariantName.trim()}" to "${product.name}".`);
  };

  const startEditVariant = (v: AdminCatalogueVariant) => {
    setEditingVariantId(v.id);
    setEditVariantName(v.name);
    setEditVariantBarcode(v.barcode || '');
    setEditVariantDraft(createAttributeDraft(product.category, v.attributes));
    setConfirmArchiveVariantId(null);
    setErrorMsg(null);
  };

  const handleSaveVariant = async (variantId: string) => {
    if (!isProductActive || !canCurate || savingVariantId) return;
    setErrorMsg(null);
    setSuccessMsg(null);

    if (!editVariantName.trim()) {
      setErrorMsg('Variant name cannot be empty.');
      return;
    }
    const built = buildAttributesPayloadFromDraft(product.category, editVariantDraft);
    if (!built.ok) {
      setErrorMsg(built.error);
      return;
    }

    setSavingVariantId(variantId);
    const res = await updateAdminCatalogueVariant({
      apiUrl,
      token,
      admin,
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
      setErrorMsg(`${res.error || 'Failed to update variant.'}${res.code ? ` (${res.code})` : ''}`);
      return;
    }

    setEditingVariantId(null);
    setSuccessMsg('Variant updated.');
    await onMutated(`Updated variant "${editVariantName.trim()}".`);
  };

  const handleArchiveVariant = async (v: AdminCatalogueVariant) => {
    if (!isProductActive || !canCurate || savingVariantId || v.status !== 'ACTIVE') return;
    setErrorMsg(null);
    setSuccessMsg(null);
    setSavingVariantId(v.id);
    const res = await updateAdminCatalogueVariant({
      apiUrl,
      token,
      admin,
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
      setErrorMsg(`${res.error || 'Failed to archive variant.'}${res.code ? ` (${res.code})` : ''}`);
      return;
    }

    setSuccessMsg(`Variant "${v.name}" soft-archived.`);
    await onMutated(`Archived variant "${v.name}".`);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Product details for ${product.name}`}
      className="fixed inset-0 z-50 flex justify-end bg-black/40 backdrop-blur-xs"
    >
      <div className="w-full max-w-2xl bg-surface-container-lowest h-full overflow-y-auto border-l border-surface-container shadow-2xl p-6 flex flex-col gap-5">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-surface-container pb-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="font-headline-sm text-lg font-bold text-on-surface truncate">
                {product.name}
              </h3>
              <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${statusMeta.toneClass}`}>
                {statusMeta.label}
              </span>
            </div>
            <p className="text-[11px] font-mono text-outline mt-1 break-all">ID: {product.id}</p>
            <p className="text-[11px] text-on-surface-variant mt-0.5">
              Created by: <span className="font-semibold">{product.created_by_type}</span> • Created:{' '}
              {new Date(product.created_at).toLocaleString()} • Updated:{' '}
              {new Date(product.updated_at).toLocaleString()}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close product detail drawer"
            className="p-1.5 rounded-lg bg-surface-container hover:bg-surface-container-high text-on-surface"
          >
            <span className="material-symbols-outlined text-lg">close</span>
          </button>
        </div>

        {!isProductActive && (
          <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-900 dark:text-amber-200 text-xs">
            This product is <span className="font-bold">{product.status}</span>. Historical records and variants remain preserved for audit integrity; edits, archival, and new variants are locked by backend lifecycle rules.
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

        {/* Product Details & Edit Form */}
        <form onSubmit={handleSaveProduct} className="flex flex-col gap-3 p-4 rounded-xl bg-surface-container-low border border-surface-container">
          <div className="flex items-center justify-between">
            <h4 className="text-xs font-bold uppercase tracking-wider text-on-surface-variant">
              Product Metadata &amp; Category Attributes
            </h4>
            <span className="text-[11px] text-outline">
              Persisted category: <span className="font-semibold">{getGroceryCategoryLabel(product.category)}</span>
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="flex flex-col gap-1">
              <label htmlFor="detail-prod-name" className="text-[11px] font-bold">
                Product Name
              </label>
              <input
                id="detail-prod-name"
                type="text"
                required
                maxLength={200}
                disabled={!isProductActive || !canCurate || savingProduct}
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="bg-surface-container-lowest border border-surface-container rounded-lg px-2.5 py-2 text-xs disabled:opacity-60"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="detail-prod-brand" className="text-[11px] font-bold">
                Brand
              </label>
              <input
                id="detail-prod-brand"
                type="text"
                maxLength={120}
                disabled={!isProductActive || !canCurate || savingProduct}
                value={brand}
                onChange={(e) => setBrand(e.target.value)}
                placeholder="Optional brand"
                className="bg-surface-container-lowest border border-surface-container rounded-lg px-2.5 py-2 text-xs disabled:opacity-60"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="detail-prod-category" className="text-[11px] font-bold">
                Grocery Category
              </label>
              <select
                id="detail-prod-category"
                disabled={!isProductActive || !canCurate || savingProduct}
                value={category}
                onChange={(e) => handleCategoryChange(e.target.value)}
                className="bg-surface-container-lowest border border-surface-container rounded-lg px-2.5 py-2 text-xs disabled:opacity-60"
              >
                {GROCERY_CATEGORY_OPTIONS.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="detail-prod-barcode" className="text-[11px] font-bold">
                Barcode
              </label>
              <input
                id="detail-prod-barcode"
                type="text"
                maxLength={80}
                disabled={!isProductActive || !canCurate || savingProduct}
                value={barcode}
                onChange={(e) => setBarcode(e.target.value)}
                placeholder="Optional unique barcode"
                className="bg-surface-container-lowest border border-surface-container rounded-lg px-2.5 py-2 text-xs font-mono disabled:opacity-60"
              />
            </div>
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor="detail-prod-image-url" className="text-[11px] font-bold">
              Product Image URL (HTTPS, optional)
            </label>
            <div className="flex items-center gap-3">
              <div className="w-12 h-12 rounded-xl bg-surface-container-lowest border border-surface-container flex items-center justify-center overflow-hidden shrink-0">
                <ProductImageWithFallback
                  src={imageUrl.trim().startsWith('https://') ? imageUrl.trim() : null}
                  alt={name || product.name}
                  fallbackIcon="image"
                  iconClassName="text-lg"
                />
              </div>
              <input
                id="detail-prod-image-url"
                data-testid="detail-prod-image-url"
                type="url"
                maxLength={1000}
                disabled={!isProductActive || !canCurate || savingProduct}
                value={imageUrl}
                onChange={(e) => setImageUrl(e.target.value)}
                placeholder="https://cdn.example.com/products/amul-milk.png"
                className="flex-1 bg-surface-container-lowest border border-surface-container rounded-lg px-2.5 py-2 text-xs font-mono disabled:opacity-60"
              />
            </div>
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor="detail-prod-desc" className="text-[11px] font-bold">
              Description
            </label>
            <textarea
              id="detail-prod-desc"
              rows={2}
              maxLength={4000}
              disabled={!isProductActive || !canCurate || savingProduct}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Optional description"
              className="bg-surface-container-lowest border border-surface-container rounded-lg px-2.5 py-2 text-xs disabled:opacity-60"
            />
          </div>

          <AdminCatalogueAttributesFields
            category={category}
            draft={attrDraft}
            onChange={setAttrDraft}
            disabled={!isProductActive || !canCurate || savingProduct}
            idPrefix="detail-prod"
          />

          {isProductActive && canCurate && (
            <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
              {!confirmArchiveProduct ? (
                <button
                  type="button"
                  disabled={savingProduct}
                  onClick={() => setConfirmArchiveProduct(true)}
                  className="px-3 py-1.5 rounded-lg bg-error/10 hover:bg-error/20 text-error text-xs font-bold"
                >
                  Archive Product
                </button>
              ) : (
                <div className="flex items-center gap-2 bg-error/10 border border-error/30 px-3 py-1.5 rounded-lg text-xs">
                  <span className="font-semibold text-error">Soft-archive this global product?</span>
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
                {savingProduct ? 'Saving Changes...' : 'Save Product Changes'}
              </button>
            </div>
          )}
        </form>

        {/* Variants Management */}
        <div className="flex flex-col gap-3 p-4 rounded-xl bg-surface-container-low border border-surface-container">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h4 className="text-xs font-bold uppercase tracking-wider text-on-surface-variant">
                Variants ({product.active_variant_count} active / {product.variant_count} total)
              </h4>
              <p className="text-[11px] text-outline">
                Variant attributes are validated against persisted parent category <span className="font-semibold">{product.category}</span>.
              </p>
            </div>
            {isProductActive && canCurate && (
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

          {showNewVariant && isProductActive && canCurate && (
            <form
              onSubmit={handleCreateVariant}
              className="p-3 rounded-xl bg-surface-container-lowest border border-primary/30 flex flex-col gap-3"
            >
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div className="flex flex-col gap-1">
                  <label htmlFor="new-var-name" className="text-[11px] font-bold">
                    Variant Name <span className="text-error">*</span>
                  </label>
                  <input
                    id="new-var-name"
                    type="text"
                    required
                    maxLength={160}
                    value={newVariantName}
                    onChange={(e) => setNewVariantName(e.target.value)}
                    placeholder="e.g. 500 ml Bottle, 1 kg Pack"
                    className="bg-surface-container-low border border-surface-container rounded-lg px-2.5 py-2 text-xs"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor="new-var-barcode" className="text-[11px] font-bold">
                    Variant Barcode
                  </label>
                  <input
                    id="new-var-barcode"
                    type="text"
                    maxLength={80}
                    value={newVariantBarcode}
                    onChange={(e) => setNewVariantBarcode(e.target.value)}
                    placeholder="Optional barcode"
                    className="bg-surface-container-low border border-surface-container rounded-lg px-2.5 py-2 text-xs font-mono"
                  />
                </div>
              </div>
              <AdminCatalogueAttributesFields
                category={product.category}
                draft={newVariantDraft}
                onChange={setNewVariantDraft}
                disabled={creatingVariant}
                idPrefix="new-var"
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

          {product.variants.length === 0 ? (
            <div className="p-4 rounded-xl bg-surface-container-lowest border border-dashed border-surface-container text-center text-xs text-on-surface-variant">
              No variants defined for this product.
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              {product.variants.map((v) => {
                const vMeta = getCatalogueStatusMeta(v.status);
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
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-bold text-xs text-on-surface">{v.name}</span>
                          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${vMeta.toneClass}`}>
                            {vMeta.label}
                          </span>
                          {v.barcode && (
                            <span className="text-[10px] font-mono text-outline">Barcode: {v.barcode}</span>
                          )}
                        </div>
                        <p className="text-[11px] text-on-surface-variant mt-0.5">
                          {formatAttributesSummary(v.attributes)}
                        </p>
                        <p className="text-[10px] font-mono text-outline">ID: {v.id}</p>
                      </div>

                      {isProductActive && isVarActive && canCurate && !isEditing && (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => startEditVariant(v)}
                            className="px-2.5 py-1 rounded-lg bg-surface-container hover:bg-surface-container-high text-[11px] font-bold"
                          >
                            Edit
                          </button>
                          {!isConfirmArchive && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => setConfirmArchiveVariantId(v.id)}
                              className="px-2.5 py-1 rounded-lg bg-error/10 hover:bg-error/20 text-error text-[11px] font-bold"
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
                      <div className="p-2.5 rounded-lg bg-surface-container-low border border-primary/30 flex flex-col gap-2.5">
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
                            placeholder="Optional barcode"
                            className="bg-surface-container-lowest border border-surface-container rounded-lg px-2.5 py-1.5 text-xs font-mono"
                          />
                        </div>
                        <AdminCatalogueAttributesFields
                          category={product.category}
                          draft={editVariantDraft}
                          onChange={setEditVariantDraft}
                          disabled={busy}
                          idPrefix={`edit-var-${v.id}`}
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
      </div>
    </div>
  );
};
