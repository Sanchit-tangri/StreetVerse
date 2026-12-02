import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { BuyerMarketplaceShell } from '../components/grocery/BuyerMarketplaceShell';
import { ProductImageWithFallback } from '../components/grocery/ProductImageWithFallback';
import {
  acknowledgeCartPriceChanges,
  buildAddressSnapshotPayload,
  BuyerAddressSnapshot,
  BuyerCheckoutPreview,
  BuyerUnpaidPolicySummary,
  clearCheckoutAttemptKey,
  emitBuyerRequireAuth,
  fetchBuyerOrders,
  fetchBuyerUnpaidPolicy,
  fetchCheckoutPreview,
  formatCartAvailabilityMeta,
  formatFulfilmentOptionLabel,
  formatMinorInr,
  FulfilmentOption,
  getOrCreateCheckoutAttemptKey,
  PaymentMethod,
  placeBuyerOrder,
  removeBuyerCartItem,
  rotateCheckoutAttemptKey,
  updateBuyerHomeAddress,
  upsertBuyerCartItem
} from '../utils/buyerCartOrders';
import {
  addSavedBuyerAddress,
  BuyerSavedAddress,
  BuyerSelectedLocation,
  createManualBuyerLocation,
  extractPincodeFromText,
  readSavedBuyerAddresses,
  readSelectedBuyerLocation,
  saveSelectedBuyerLocation
} from '../utils/buyerLocation';
import { AuthenticatedBuyerUser } from '../utils/buyerSession';

export default function BuyerCheckoutPage() {
  const router = useRouter();
  const [buyerUser, setBuyerUser] = useState<AuthenticatedBuyerUser | null>(null);
  const [buyerToken, setBuyerToken] = useState<string | null>(null);
  const [sessionResolved, setSessionResolved] = useState<boolean>(false);

  const [preview, setPreview] = useState<BuyerCheckoutPreview | null>(null);
  const [reviewRequired, setReviewRequired] = useState<boolean>(false);
  const [loadingPreview, setLoadingPreview] = useState<boolean>(true);
  const [previewError, setPreviewError] = useState<string | null>(null);

  // Delivery Address state
  const [savedAddresses, setSavedAddresses] = useState<BuyerSavedAddress[]>([]);
  const [selectedLoc, setSelectedLoc] = useState<BuyerSelectedLocation | null>(null);
  const [addressLine, setAddressLine] = useState<string>('');
  const [pincode, setPincode] = useState<string>('');
  const [showAddressEditor, setShowAddressEditor] = useState<boolean>(false);
  const [saveProfileAddress, setSaveProfileAddress] = useState<boolean>(false);
  const [savingAddress, setSavingAddress] = useState<boolean>(false);
  const [addressNotice, setAddressNotice] = useState<string | null>(null);

  // Fulfilment, Payment & Submission state
  const [fulfilmentOption, setFulfilmentOption] = useState<FulfilmentOption>('PRIORITY_DELIVERY');
  const [unpaidPolicy, setUnpaidPolicy] = useState<BuyerUnpaidPolicySummary | null>(null);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('UPI');
  const [attemptKey, setAttemptKey] = useState<string | null>(null);
  const [submittingOrder, setSubmittingOrder] = useState<boolean>(false);
  const [acknowledgingPrices, setAcknowledgingPrices] = useState<boolean>(false);
  const [mutatingListingId, setMutatingListingId] = useState<string | null>(null);
  const [orderError, setOrderError] = useState<string | null>(null);
  const [lostResponseDetected, setLostResponseDetected] = useState<boolean>(false);

  const syncAddressesFromUser = useCallback((user: AuthenticatedBuyerUser | null) => {
    const profileAddr = user?.address ?? null;
    const saved = readSavedBuyerAddresses(profileAddr);
    const activeLoc = readSelectedBuyerLocation(profileAddr);
    setSavedAddresses(saved);
    setSelectedLoc(activeLoc);

    if (activeLoc.source !== 'UNSET' && activeLoc.label) {
      setAddressLine(activeLoc.label);
      setPincode(activeLoc.pincode || extractPincodeFromText(activeLoc.label) || '');
    } else if (saved.length > 0) {
      setAddressLine(saved[0].label);
      setPincode(saved[0].pincode || extractPincodeFromText(saved[0].label) || '');
    }
  }, []);

  const loadPreview = useCallback(async (tok?: string | null, optionOverride?: FulfilmentOption) => {
    const activeTok = tok !== undefined ? tok : buyerToken;
    const activeOption = optionOverride ?? fulfilmentOption;
    if (!activeTok) {
      setPreview(null);
      setLoadingPreview(false);
      return;
    }
    setLoadingPreview(true);
    setPreviewError(null);
    const [res, polRes] = await Promise.all([
      fetchCheckoutPreview({ fulfilmentOption: activeOption, tokenOverride: activeTok }),
      fetchBuyerUnpaidPolicy({ tokenOverride: activeTok })
    ]);
    if (polRes.ok && polRes.data?.policy) {
      setUnpaidPolicy(polRes.data.policy);
    }
    if (res.unauthorized) {
      setBuyerUser(null);
      setBuyerToken(null);
      setPreview(null);
      setPreviewError(res.error || 'Your Buyer session expired. Sign in again to continue checkout.');
      setLoadingPreview(false);
      return;
    }

    if (res.reviewRequired && res.data?.preview) {
      const pv = res.data.preview;
      setPreview(pv);
      setReviewRequired(true);
      setAttemptKey(getOrCreateCheckoutAttemptKey(pv.cartId, pv.storeId));
      setLoadingPreview(false);
      return;
    }

    if (!res.ok || !res.data?.preview) {
      setPreview(null);
      setReviewRequired(false);
      setPreviewError(
        res.code === 'CART_EMPTY'
          ? 'Your shopping cart is empty. Add items before checking out.'
          : res.error || 'Unable to load checkout preview.'
      );
      setLoadingPreview(false);
      return;
    }

    const pv = res.data.preview;
    setPreview(pv);
    setReviewRequired(false);
    setAttemptKey(getOrCreateCheckoutAttemptKey(pv.cartId, pv.storeId));
    setLoadingPreview(false);
  }, [buyerToken, fulfilmentOption]);

  const handleUserHydrated = useCallback(
    (user: AuthenticatedBuyerUser | null, token: string | null) => {
      setBuyerUser(user);
      setBuyerToken(token);
      setSessionResolved(true);
      syncAddressesFromUser(user);
      void loadPreview(token);
    },
    [syncAddressesFromUser, loadPreview]
  );

  useEffect(() => {
    if (sessionResolved && (!buyerUser || !buyerToken)) {
      void router.replace('/login?workspace=buyer&returnTo=%2Fcheckout&reason=auth_required');
    }
  }, [sessionResolved, buyerUser, buyerToken, router]);

  const handleSaveNewOrEditedAddress = async (e: React.FormEvent) => {
    e.preventDefault();
    setAddressNotice(null);
    const validated = buildAddressSnapshotPayload({
      addressLine,
      pincode,
      latitude: selectedLoc?.latitude ?? null,
      longitude: selectedLoc?.longitude ?? null
    });
    if (!validated.ok) {
      setAddressNotice(validated.error);
      return;
    }

    const fullLabel =
      validated.value.pincode && !validated.value.line1.includes(validated.value.pincode)
        ? `${validated.value.line1}, ${validated.value.pincode}`
        : validated.value.line1;

    setSavingAddress(true);
    let updatedProfileAddress = buyerUser?.address ?? null;
    if (saveProfileAddress && buyerToken) {
      const profRes = await updateBuyerHomeAddress({
        address: fullLabel,
        tokenOverride: buyerToken
      });
      if (profRes.unauthorized) {
        setSavingAddress(false);
        emitBuyerRequireAuth(profRes.error);
        return;
      }
      if (!profRes.ok) {
        setSavingAddress(false);
        setAddressNotice(profRes.error || 'Could not update your account address.');
        return;
      }
      updatedProfileAddress = profRes.data?.user.address ?? fullLabel;
    }

    const nextLoc = createManualBuyerLocation(fullLabel, {
      latitude: selectedLoc?.latitude ?? null,
      longitude: selectedLoc?.longitude ?? null,
      source: 'MANUAL'
    });
    saveSelectedBuyerLocation(nextLoc);
    const nextSaved = addSavedBuyerAddress(fullLabel, updatedProfileAddress, undefined, {
      latitude: nextLoc.latitude,
      longitude: nextLoc.longitude
    });
    setSavedAddresses(nextSaved);
    setSelectedLoc(nextLoc);
    setAddressLine(validated.value.line1);
    if (validated.value.pincode) setPincode(validated.value.pincode);
    setSavingAddress(false);
    setShowAddressEditor(false);
    setAddressNotice('Delivery address selected.');
  };

  const handleAcknowledgePriceChanges = async () => {
    if (!buyerToken) return;
    setAcknowledgingPrices(true);
    setOrderError(null);
    const res = await acknowledgeCartPriceChanges({
      storeId: preview?.storeId,
      tokenOverride: buyerToken
    });
    setAcknowledgingPrices(false);
    if (res.unauthorized) {
      emitBuyerRequireAuth(res.error);
      return;
    }
    if (!res.ok) {
      setOrderError(res.error || 'Could not confirm updated prices.');
      return;
    }
    if (preview) {
      setAttemptKey(rotateCheckoutAttemptKey(preview.cartId, preview.storeId));
    }
    await loadPreview(buyerToken);
  };

  const handleAdjustLineQty = async (listingId: string, nextQty: number) => {
    if (!preview || !buyerToken) return;
    setMutatingListingId(listingId);
    setOrderError(null);

    const res =
      nextQty <= 0
        ? await removeBuyerCartItem({ storeId: preview.storeId, listingId, tokenOverride: buyerToken })
        : await upsertBuyerCartItem({
          storeId: preview.storeId,
          listingId,
          quantity: nextQty,
          tokenOverride: buyerToken
        });

    setMutatingListingId(null);
    if (res.unauthorized) {
      emitBuyerRequireAuth(res.error);
      return;
    }
    if (!res.ok) {
      setOrderError(res.error || 'Could not update cart line.');
      return;
    }
    setAttemptKey(rotateCheckoutAttemptKey(preview.cartId, preview.storeId));
    await loadPreview(buyerToken);
  };

  const validatedAddress = buildAddressSnapshotPayload({
    addressLine,
    pincode,
    label: selectedLoc?.label,
    latitude: selectedLoc?.latitude ?? null,
    longitude: selectedLoc?.longitude ?? null
  });

  const isStorePickup = fulfilmentOption === 'STORE_PICKUP';
  const addressReady = isStorePickup || validatedAddress.ok;

  const handleSelectFulfilment = (nextOpt: FulfilmentOption) => {
    if (nextOpt === fulfilmentOption) return;
    setFulfilmentOption(nextOpt);
    setOrderError(null);
    if (preview) {
      setAttemptKey(rotateCheckoutAttemptKey(preview.cartId, preview.storeId));
    }
    if (buyerToken) {
      void loadPreview(buyerToken, nextOpt);
    }
  };

  const handlePlaceOrder = async (mode: 'SUBMIT' | 'VERIFY_OR_RETRY' = 'SUBMIT') => {
    if (!buyerToken || !preview) return;
    setOrderError(null);

    if (unpaidPolicy?.softRestricted) {
      setOrderError(
        unpaidPolicy.restrictionReason ||
        'New checkout is temporarily restricted due to repeated expired unpaid orders.'
      );
      return;
    }

    let effectiveAddress: BuyerAddressSnapshot | { fulfillmentType: 'STORE_PICKUP'; line1: string };
    if (isStorePickup) {
      effectiveAddress = { fulfillmentType: 'STORE_PICKUP', line1: 'Store Counter Pickup' };
    } else {
      if (!validatedAddress.ok) {
        setOrderError(validatedAddress.error);
        return;
      }
      effectiveAddress = validatedAddress.value;
    }

    if (reviewRequired || preview.hasChanges) {
      setOrderError('Please review all price/availability changes and refresh preview before placing your order.');
      return;
    }

    const activeKey = attemptKey || getOrCreateCheckoutAttemptKey(preview.cartId, preview.storeId);
    setAttemptKey(activeKey);
    setSubmittingOrder(true);
    setLostResponseDetected(false);

    const res = await placeBuyerOrder({
      storeId: preview.storeId,
      paymentMethod,
      fulfilmentOption,
      addressSnapshot: effectiveAddress,
      idempotencyKey: activeKey,
      expectedTotalMinor: preview.totalMinor,
      tokenOverride: buyerToken
    });

    if (res.unauthorized) {
      setSubmittingOrder(false);
      emitBuyerRequireAuth(res.error);
      return;
    }

    if (res.networkError) {
      // Lost response or transient disconnect: keep SAME idempotency key and let user verify/retry safely!
      // Also inspect recent orders first in case the server committed before the connection dropped.
      if (mode === 'VERIFY_OR_RETRY') {
        const ordersRes = await fetchBuyerOrders({ limit: 5, offset: 0, tokenOverride: buyerToken });
        if (ordersRes.ok && ordersRes.data?.orders) {
          const possibleRecent = ordersRes.data.orders.find(
            (o) => o.storeId === preview.storeId && o.totalMinor === preview.totalMinor && o.status === 'PENDING'
          );
          if (possibleRecent) {
            setSubmittingOrder(false);
            clearCheckoutAttemptKey(preview.cartId, preview.storeId);
            await router.push(`/orders/${encodeURIComponent(possibleRecent.id)}?placed=1`);
            return;
          }
        }
      }
      setSubmittingOrder(false);
      setLostResponseDetected(true);
      setOrderError(
        'Connection lost while placing your order. Your idempotency key was preserved so retrying will not double-charge or reserve stock twice.'
      );
      return;
    }

    if (!res.ok || !res.data?.order) {
      setSubmittingOrder(false);
      if (
        res.code === 'CHECKOUT_REVIEW_REQUIRED' ||
        res.code === 'INSUFFICIENT_STOCK' ||
        res.code === 'LISTING_UNAVAILABLE' ||
        res.code === 'STORE_CLOSED'
      ) {
        // Definitive conflict before creation: refresh checkout preview and rotate attempt key for the revised attempt
        setAttemptKey(rotateCheckoutAttemptKey(preview.cartId, preview.storeId));
        setOrderError(res.error || 'Cart items changed during checkout. Review refreshed summary below.');
        await loadPreview(buyerToken);
        return;
      }
      if (res.code === 'IDEMPOTENCY_KEY_CONFLICT') {
        setAttemptKey(rotateCheckoutAttemptKey(preview.cartId, preview.storeId));
        setOrderError(
          'Previous checkout attempt key could not be reused after changing store or payment method. Ready for fresh submission.'
        );
        return;
      }
      setOrderError(res.error || 'Order placement failed.');
      return;
    }

    clearCheckoutAttemptKey(preview.cartId, preview.storeId);
    setSubmittingOrder(false);
    await router.push(`/orders/${encodeURIComponent(res.data.order.id)}?placed=1`);
  };

  return (
    <BuyerMarketplaceShell
      title="Checkout — StreetVerse Grocery"
      locationLabel={selectedLoc?.label || 'Select Delivery Address'}
      onUserHydrated={handleUserHydrated}
    >
      <div className="w-full max-w-6xl mx-auto px-margin-mobile lg:px-margin py-space-lg flex flex-col gap-space-lg">
        {/* Progress Steps */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Link
            href="/cart"
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-primary hover:underline"
          >
            <span className="material-symbols-outlined text-base">arrow_back</span>
            <span>Back to Cart</span>
          </Link>
          <ol className="flex flex-wrap items-center gap-2 text-xs font-semibold text-on-surface-variant">
            <li className="px-2.5 py-1 rounded-full bg-primary/15 text-primary">1. Fulfilment &amp; Address</li>
            <li aria-hidden="true" className="text-outline">/</li>
            <li className="px-2.5 py-1 rounded-full bg-primary/15 text-primary">2. Review Items</li>
            <li aria-hidden="true" className="text-outline">/</li>
            <li className="px-2.5 py-1 rounded-full bg-primary/15 text-primary">3. Payment Method</li>
            <li aria-hidden="true" className="text-outline">/</li>
            <li className="px-2.5 py-1 rounded-full bg-surface-container text-on-surface-variant">4. Confirmation</li>
          </ol>
        </div>

        <h1 className="font-headline-lg text-headline-lg font-bold text-on-surface">
          Structured Checkout
        </h1>

        {!sessionResolved || loadingPreview ? (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-space-lg">
            <div className="lg:col-span-8 h-80 rounded-2xl bg-surface-container-lowest border border-surface-container animate-pulse" />
            <div className="lg:col-span-4 h-64 rounded-2xl bg-surface-container-lowest border border-surface-container animate-pulse" />
          </div>
        ) : !buyerUser || !buyerToken ? (
          <div className="rounded-2xl bg-surface-container-lowest border border-surface-container p-space-xl text-center flex flex-col items-center gap-3">
            <span className="material-symbols-outlined text-4xl text-primary">lock</span>
            <h2 className="font-headline-sm text-headline-sm font-bold text-on-surface">
              Sign In to Complete Checkout
            </h2>
            <p className="text-sm text-on-surface-variant max-w-md">
              Authenticated Buyer identity is required to validate your cart and reserve stock atomically.
            </p>
            <button
              type="button"
              onClick={() => emitBuyerRequireAuth('Sign in as a Buyer to place your order.')}
              className="px-5 py-2.5 rounded-xl bg-primary text-on-primary text-xs font-bold"
            >
              Sign In as Buyer
            </button>
          </div>
        ) : previewError && !preview ? (
          <div className="rounded-2xl bg-surface-container-lowest border border-surface-container p-space-xl text-center flex flex-col items-center gap-3">
            <span className="material-symbols-outlined text-4xl text-outline">shopping_cart</span>
            <h2 className="font-headline-sm text-headline-sm font-bold text-on-surface">
              Checkout Unavailable
            </h2>
            <p className="text-sm text-on-surface-variant max-w-md">{previewError}</p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void loadPreview(buyerToken)}
                className="px-4 py-2 rounded-xl bg-surface-container text-on-surface text-xs font-semibold"
              >
                Retry Preview
              </button>
              <Link
                href="/"
                className="px-4 py-2 rounded-xl bg-primary text-on-primary text-xs font-bold"
              >
                Browse Stores
              </Link>
            </div>
          </div>
        ) : preview ? (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-space-lg items-start">
            <div className="lg:col-span-8 flex flex-col gap-space-md">
              {/* Step 1: Fulfilment Option & Address */}
              <section
                data-testid="checkout-fulfilment-section"
                className="rounded-2xl bg-surface-container-lowest border border-surface-container p-space-lg flex flex-col gap-space-md"
              >
                <div>
                  <p className="text-[11px] font-bold uppercase tracking-wider text-outline">
                    Step 1 · Select Fulfilment Mode
                  </p>
                  <h2 className="font-headline-sm text-headline-sm font-bold text-on-surface">
                    How would you like to receive your order from {preview.storeName}?
                  </h2>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  {(
                    preview.fulfilmentOptions ?? [
                      {
                        option: 'PRIORITY_DELIVERY' as FulfilmentOption,
                        label: 'Priority Delivery',
                        shortDescription: 'Simulated priority local dispatch via StreetVerse Demo Logistics after approval.',
                        deliveryTypeLabel: 'Simulated Priority Dispatch',
                        requiresDeliveryAddress: true,
                        supportsDeliverySimulation: true,
                        icon: 'bolt',
                        feeStatus: 'UNCONFIGURED' as const,
                        feeMinor: null,
                        note: null,
                        updatedAt: null
                      },
                      {
                        option: 'ECO_DELIVERY' as FulfilmentOption,
                        label: 'Eco Delivery',
                        shortDescription: 'Simulated consolidated local dispatch via StreetVerse Demo Logistics after approval.',
                        deliveryTypeLabel: 'Simulated Eco Dispatch',
                        requiresDeliveryAddress: true,
                        supportsDeliverySimulation: true,
                        icon: 'eco',
                        feeStatus: 'UNCONFIGURED' as const,
                        feeMinor: null,
                        note: null,
                        updatedAt: null
                      },
                      {
                        option: 'STORE_PICKUP' as FulfilmentOption,
                        label: 'Store Pickup',
                        shortDescription: 'Collect your packed order directly from the store counter (no courier dispatch).',
                        deliveryTypeLabel: 'Direct Counter Collection',
                        requiresDeliveryAddress: false,
                        supportsDeliverySimulation: false,
                        icon: 'storefront',
                        feeStatus: 'UNCONFIGURED' as const,
                        feeMinor: null,
                        note: null,
                        updatedAt: null
                      }
                    ]
                  ).map((opt) => {
                    const selected = fulfilmentOption === opt.option;
                    const feeDisplay =
                      opt.feeStatus === 'CONFIGURED' && opt.feeMinor !== null
                        ? opt.feeMinor === 0
                          ? 'Free (₹0.00)'
                          : formatMinorInr(opt.feeMinor)
                        : 'Fee Unconfigured';
                    return (
                      <button
                        key={opt.option}
                        type="button"
                        data-testid={`fulfilment-option-${opt.option}`}
                        onClick={() => handleSelectFulfilment(opt.option)}
                        aria-pressed={selected}
                        className={`p-3.5 rounded-2xl border text-left transition-all flex flex-col justify-between gap-2.5 min-w-0 ${selected
                          ? 'border-primary bg-primary/10 ring-2 ring-primary/20'
                          : 'border-surface-container bg-surface-container-low hover:border-primary/40'
                          }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <span className="w-8 h-8 rounded-xl bg-primary/15 text-primary flex items-center justify-center shrink-0">
                            <span className="material-symbols-outlined text-lg">{opt.icon}</span>
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10px] font-bold shrink-0 ${opt.feeStatus === 'CONFIGURED'
                              ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                              : 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                              }`}
                          >
                            {feeDisplay}
                          </span>
                        </div>
                        <div className="min-w-0">
                          <p className="text-xs sm:text-sm font-bold text-on-surface break-words">
                            {opt.label}
                          </p>
                          <p className="text-[11px] text-on-surface-variant mt-1 leading-relaxed break-words">
                            {opt.shortDescription}
                          </p>
                        </div>
                        <p className="text-[10px] font-semibold text-outline uppercase tracking-wide">
                          {opt.deliveryTypeLabel}
                        </p>
                      </button>
                    );
                  })}
                </div>

                {isStorePickup ? (
                  <div
                    data-testid="checkout-pickup-notice"
                    className="rounded-xl bg-surface-container-low border border-surface-container p-space-md flex items-start gap-3 text-xs"
                  >
                    <span className="material-symbols-outlined text-primary text-lg shrink-0">storefront</span>
                    <div>
                      <p className="font-bold text-on-surface">
                        Store Counter Pickup Selected — No Delivery Address Needed
                      </p>
                      <p className="text-on-surface-variant mt-1 leading-relaxed">
                        You will collect your packed order directly from <strong>{preview.storeName}</strong> after
                        payment capture and Admin approval. No courier partner or tracking simulation will be created.
                      </p>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-surface-container">
                      <p className="text-xs font-bold text-on-surface">
                        Delivery Address for {formatFulfilmentOptionLabel(fulfilmentOption)}
                      </p>
                      <button
                        type="button"
                        onClick={() => setShowAddressEditor((v) => !v)}
                        className="px-3 py-1.5 rounded-xl bg-surface-container hover:bg-surface-container-high text-xs font-semibold text-on-surface"
                      >
                        {showAddressEditor ? 'Close Editor' : 'Add / Edit Address'}
                      </button>
                    </div>

                    {savedAddresses.length > 0 && (
                      <div className="flex flex-col gap-2">
                        <p className="text-xs font-semibold text-on-surface-variant">Saved Addresses</p>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          {savedAddresses.map((addr) => {
                            const selected = addressLine.trim().toLowerCase() === addr.label.trim().toLowerCase();
                            return (
                              <button
                                key={addr.id}
                                type="button"
                                onClick={() => {
                                  setAddressLine(addr.label);
                                  setPincode(addr.pincode || extractPincodeFromText(addr.label) || '');
                                  const nextLoc = createManualBuyerLocation(addr.label, {
                                    latitude: addr.latitude,
                                    longitude: addr.longitude,
                                    source: addr.source
                                  });
                                  setSelectedLoc(nextLoc);
                                  saveSelectedBuyerLocation(nextLoc);
                                  setAddressNotice(null);
                                }}
                                className={`p-3 rounded-xl border text-left text-xs transition-all ${selected
                                  ? 'border-primary bg-primary/10'
                                  : 'border-surface-container bg-surface-container-low hover:border-primary/40'
                                  }`}
                              >
                                <p className="font-bold text-on-surface">
                                  {addr.source === 'PROFILE_ADDRESS' ? 'Account Profile Address' : 'Saved Address'}
                                </p>
                                <p className="text-on-surface-variant mt-0.5 line-clamp-2">{addr.label}</p>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {(!validatedAddress.ok || showAddressEditor) && (
                      <form
                        onSubmit={handleSaveNewOrEditedAddress}
                        className="rounded-xl bg-surface-container-low border border-surface-container p-space-md flex flex-col gap-3"
                      >
                        <div>
                          <label
                            htmlFor="checkout-address-line"
                            className="text-xs font-semibold text-on-surface block mb-1"
                          >
                            Street Address / Landmark / Area
                          </label>
                          <input
                            id="checkout-address-line"
                            type="text"
                            value={addressLine}
                            onChange={(e) => setAddressLine(e.target.value)}
                            placeholder="Flat 4B, 10 MG Road, Kothrud, Pune"
                            className="w-full px-3 py-2 rounded-xl bg-surface-container-lowest border border-outline-variant/40 text-sm text-on-surface outline-none focus:ring-2 focus:ring-primary/40"
                          />
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <div>
                            <label
                              htmlFor="checkout-address-pincode"
                              className="text-xs font-semibold text-on-surface block mb-1"
                            >
                              Pincode (Optional)
                            </label>
                            <input
                              id="checkout-address-pincode"
                              type="text"
                              value={pincode}
                              onChange={(e) => setPincode(e.target.value)}
                              placeholder="411038"
                              className="w-full px-3 py-2 rounded-xl bg-surface-container-lowest border border-outline-variant/40 text-sm text-on-surface outline-none focus:ring-2 focus:ring-primary/40"
                            />
                          </div>
                          <label className="flex items-center gap-2 text-xs text-on-surface-variant self-end pb-2 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={saveProfileAddress}
                              onChange={(e) => setSaveProfileAddress(e.target.checked)}
                              className="rounded border-outline-variant text-primary focus:ring-primary"
                            />
                            <span>Also save as account home address</span>
                          </label>
                        </div>
                        <div className="flex justify-end gap-2">
                          <button
                            type="submit"
                            disabled={savingAddress}
                            className="px-4 py-2 rounded-xl bg-primary text-on-primary text-xs font-bold disabled:opacity-50"
                          >
                            {savingAddress ? 'Saving...' : 'Use This Delivery Address'}
                          </button>
                        </div>
                      </form>
                    )}

                    {!isStorePickup && addressNotice && (
                      <p className="text-xs font-semibold text-primary">{addressNotice}</p>
                    )}

                    {!isStorePickup && (validatedAddress.ok ? (
                      <div className="rounded-xl bg-surface-container-low border border-surface-container px-space-sm py-space-xs text-xs flex items-center gap-2">
                        <span className="material-symbols-outlined text-base text-primary">location_on</span>
                        <span className="text-on-surface font-medium">
                          Deliver to: <strong>{validatedAddress.value.line1}</strong>
                          {validatedAddress.value.pincode ? ` (${validatedAddress.value.pincode})` : ''}
                        </span>
                      </div>
                    ) : (
                      <p className="text-xs text-amber-700 dark:text-amber-300 font-medium">
                        Enter or choose a delivery address above before placing your order.
                      </p>
                    ))}
                  </>
                )}
              </section>

              {/* Step 2: Review Items & Server-Validated Checkout Preview */}
              <section className="rounded-2xl bg-surface-container-lowest border border-surface-container p-space-lg flex flex-col gap-space-md">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-[11px] font-bold uppercase tracking-wider text-outline">
                      Step 2 · Store &amp; Line Review
                    </p>
                    <h2 className="font-headline-sm text-headline-sm font-bold text-on-surface">
                      {preview.storeName}
                    </h2>
                  </div>
                  <button
                    type="button"
                    onClick={() => void loadPreview(buyerToken)}
                    className="px-3 py-1.5 rounded-xl bg-surface-container hover:bg-surface-container-high text-xs font-semibold text-on-surface inline-flex items-center gap-1"
                  >
                    <span className="material-symbols-outlined text-sm">refresh</span>
                    <span>Refresh Preview</span>
                  </button>
                </div>

                {(reviewRequired || preview.hasChanges) && (
                  <div
                    role="alert"
                    data-testid="checkout-review-banner"
                    className="rounded-2xl bg-amber-500/10 border border-amber-500/40 p-space-md flex flex-col gap-2 text-xs"
                  >
                    <div className="flex items-start gap-2">
                      <span className="material-symbols-outlined text-amber-500 text-lg shrink-0">
                        price_change
                      </span>
                      <div>
                        <p className="font-bold text-on-surface">
                          Checkout Review Required (409)
                        </p>
                        <ul className="list-disc list-inside text-on-surface-variant mt-1 space-y-0.5">
                          {preview.changesSummary.map((msg, i) => (
                            <li key={i}>{msg}</li>
                          ))}
                        </ul>
                      </div>
                    </div>

                    {preview.lines.some((l) => l.priceChanged) && (
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <button
                          type="button"
                          disabled={acknowledgingPrices}
                          onClick={() => void handleAcknowledgePriceChanges()}
                          className="px-4 py-2 rounded-xl bg-primary text-on-primary text-xs font-bold hover:opacity-95 disabled:opacity-50"
                        >
                          {acknowledgingPrices
                            ? 'Updating Cart Prices...'
                            : 'Accept Updated Prices & Refresh Preview'}
                        </button>
                      </div>
                    )}
                  </div>
                )}

                <div className="divide-y divide-surface-container">
                  {preview.lines.map((line) => {
                    const avail = formatCartAvailabilityMeta(line.availabilityStatus);
                    const lineBusy = mutatingListingId === line.listingId;
                    return (
                      <div
                        key={line.listingId}
                        className="py-3 first:pt-0 last:pb-0 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                      >
                        <div className="flex items-start gap-3 w-full min-w-0 sm:flex-1">
                          <div className="w-12 h-12 rounded-xl bg-surface-container-low border border-surface-container overflow-hidden flex items-center justify-center shrink-0">
                            <ProductImageWithFallback
                              src={line.imageUrl}
                              alt={line.listingTitle}
                              fallbackIcon="grocery"
                              iconClassName="text-xl"
                            />
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="text-sm font-bold text-on-surface break-words">{line.listingTitle}</p>
                            {line.variantName && (
                              <p className="text-[11px] text-on-surface-variant">
                                Variant: {line.variantName}
                              </p>
                            )}
                            <div className="flex flex-wrap items-center gap-2 text-xs mt-0.5">
                              <span className="text-on-surface font-semibold">
                                {line.requestedQty} × {formatMinorInr(line.currentPriceMinor)}
                              </span>
                              {line.priceChanged && (
                                <span className="line-through text-outline">
                                  was {formatMinorInr(line.cartPriceMinor)}
                                </span>
                              )}
                              <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${avail.badgeClass}`}>
                                {avail.label}
                              </span>
                            </div>
                            {line.reason && (
                              <p className="text-[11px] text-amber-700 dark:text-amber-300 mt-0.5 font-medium">
                                {line.reason}
                              </p>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center justify-between sm:justify-end gap-3 shrink-0">
                          {line.availabilityChanged && (
                            <div className="flex items-center gap-1.5">
                              {line.availabilityStatus === 'INSUFFICIENT_STOCK' && line.requestedQty > 1 && (
                                <button
                                  type="button"
                                  disabled={lineBusy}
                                  onClick={() => void handleAdjustLineQty(line.listingId, line.requestedQty - 1)}
                                  className="px-2.5 py-1 rounded-lg bg-surface-container hover:bg-surface-container-high text-[11px] font-semibold"
                                >
                                  Reduce Qty ({line.requestedQty - 1})
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={lineBusy}
                                onClick={() => void handleAdjustLineQty(line.listingId, 0)}
                                className="px-2.5 py-1 rounded-lg bg-red-500/10 text-red-600 text-[11px] font-semibold"
                              >
                                Remove
                              </button>
                            </div>
                          )}
                          <span className="text-sm font-bold text-on-surface">
                            {formatMinorInr(line.currentPriceMinor * line.requestedQty)}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>

              {/* Step 3: Payment Method Selection */}
              <section className="rounded-2xl bg-surface-container-lowest border border-surface-container p-space-lg flex flex-col gap-space-sm">
                <div>
                  <p className="text-[11px] font-bold uppercase tracking-wider text-outline">
                    Step 3 · Payment Method
                  </p>
                  <h2 className="font-headline-sm text-headline-sm font-bold text-on-surface">
                    Select How You Will Pay
                  </h2>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label
                    className={`rounded-2xl border p-space-md cursor-pointer flex flex-col gap-1.5 transition-all ${paymentMethod === 'UPI'
                      ? 'border-primary bg-primary/10'
                      : 'border-surface-container bg-surface-container-low hover:border-primary/40'
                      }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-bold text-on-surface">UPI (Razorpay Checkout)</span>
                      <input
                        type="radio"
                        name="paymentMethod"
                        value="UPI"
                        checked={paymentMethod === 'UPI'}
                        onChange={() => setPaymentMethod('UPI')}
                      />
                    </div>
                    <p className="text-[11px] text-on-surface-variant leading-relaxed">
                      Recommended for full marketplace workflow: once the store accepts your order, complete Razorpay Test
                      Checkout within the payment window so Admin can verify payment and approve store packing.
                    </p>
                  </label>

                  <label
                    className={`rounded-2xl border p-space-md cursor-pointer flex flex-col gap-1.5 transition-all ${paymentMethod === 'COD'
                      ? 'border-primary bg-primary/10'
                      : 'border-surface-container bg-surface-container-low hover:border-primary/40'
                      }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-bold text-on-surface">Cash on Delivery (COD)</span>
                      <input
                        type="radio"
                        name="paymentMethod"
                        value="COD"
                        checked={paymentMethod === 'COD'}
                        onChange={() => setPaymentMethod('COD')}
                      />
                    </div>
                    <p className="text-[11px] text-on-surface-variant leading-relaxed">
                      Order acceptance keeps payment status{' '}
                      <strong className="text-on-surface">PENDING</strong>. Note: Online fulfilment dispatch strictly requires
                      verified payment &amp; Admin approval.
                    </p>
                  </label>
                </div>

                <div
                  data-testid="unpaid-policy-notice"
                  className={`rounded-xl border p-space-sm text-[11px] leading-relaxed ${unpaidPolicy?.softRestricted
                    ? 'bg-red-500/10 border-red-500/30 text-red-700 dark:text-red-300'
                    : 'bg-surface-container-low border-surface-container text-on-surface-variant'
                    }`}
                >
                  <p className="font-bold text-on-surface">
                    Unpaid Accepted Order Window &amp; Stock Release Policy
                  </p>
                  <p className="mt-0.5">
                    After store acceptance, UPI orders include a bounded payment window. Unpaid expired orders are
                    automatically cancelled with reserved stock returned online (no monetary fines).
                  </p>
                  {unpaidPolicy && unpaidPolicy.expiredUnpaidCount > 0 && (
                    <p className="mt-1 font-semibold">
                      Account notice: {unpaidPolicy.expiredUnpaidCount} previous unpaid order expiry recorded.
                      {unpaidPolicy.softRestricted ? ` ${unpaidPolicy.restrictionReason || 'Soft checkout restriction active.'}` : ''}
                    </p>
                  )}
                </div>
              </section>
            </div>

            {/* Order Summary & Idempotent Place Order */}
            <aside className="lg:col-span-4 rounded-2xl bg-surface-container-lowest border border-surface-container p-space-lg flex flex-col gap-space-md lg:sticky lg:top-24">
              <h2 className="font-headline-sm text-headline-sm font-bold text-on-surface">
                Order Summary
              </h2>

              <div className="flex flex-col gap-2 text-xs border-b border-surface-container pb-space-md">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-on-surface-variant">Store</span>
                  <span className="font-semibold text-on-surface text-right">{preview.storeName}</span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-on-surface-variant">Fulfilment Mode</span>
                  <span className="font-bold text-primary text-right">
                    {formatFulfilmentOptionLabel(fulfilmentOption)}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-on-surface-variant">Items Subtotal</span>
                  <span className="font-bold text-on-surface">
                    {formatMinorInr(preview.subtotalMinor)}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-on-surface-variant">Fulfilment / Delivery Fee</span>
                  <span className="font-bold text-on-surface">
                    {preview.deliveryFeeStatus === 'CONFIGURED' && preview.deliveryFeeMinor !== null
                      ? preview.deliveryFeeMinor === 0
                        ? '₹0.00 (Free)'
                        : formatMinorInr(preview.deliveryFeeMinor)
                      : 'UNCONFIGURED'}
                  </span>
                </div>
              </div>

              {preview.deliveryFeeStatus === 'UNCONFIGURED' ? (
                <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 p-space-sm text-[11px] text-on-surface-variant leading-relaxed">
                  <p className="font-bold text-on-surface">Demo Fee Not Configured Yet</p>
                  <p className="mt-0.5">
                    This option is currently <code>UNCONFIGURED</code> (<code>NULL</code>) in Admin Demo Pricing. Online
                    Razorpay payment stays blocked (<code>PAYMENT_TOTAL_UNFINALIZED</code>) until Admin configures it.
                  </p>
                </div>
              ) : (
                <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/30 p-space-sm text-[11px] text-on-surface-variant leading-relaxed">
                  <p className="font-bold text-on-surface">Admin-Configured Demo Fee Included</p>
                  <p className="mt-0.5">
                    Includes Admin-configured demo {formatFulfilmentOptionLabel(fulfilmentOption).toLowerCase()} fee (
                    {formatMinorInr(preview.deliveryFeeMinor)}). Total is finalized for Razorpay Test Checkout after store acceptance.
                  </p>
                </div>
              )}

              <div className="flex items-center justify-between">
                <span className="text-sm font-bold text-on-surface">Order Total</span>
                <span className="font-headline-md text-headline-md font-bold text-on-surface">
                  {formatMinorInr(preview.totalMinor)}
                </span>
              </div>

              {orderError && (
                <div
                  role="alert"
                  className="rounded-xl bg-red-500/10 border border-red-500/30 p-space-sm text-xs text-red-700 dark:text-red-300"
                >
                  {orderError}
                </div>
              )}

              {lostResponseDetected ? (
                <button
                  type="button"
                  disabled={submittingOrder}
                  onClick={() => void handlePlaceOrder('VERIFY_OR_RETRY')}
                  className="w-full py-3 rounded-xl bg-amber-600 text-white text-xs font-bold hover:opacity-95 disabled:opacity-50"
                >
                  {submittingOrder ? 'Verifying Order...' : 'Verify / Retry Order Placement'}
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="place-order-btn"
                  disabled={
                    submittingOrder ||
                    reviewRequired ||
                    preview.hasChanges ||
                    !addressReady ||
                    Boolean(unpaidPolicy?.softRestricted)
                  }
                  onClick={() => void handlePlaceOrder('SUBMIT')}
                  className="w-full py-3 rounded-xl bg-primary text-on-primary text-xs font-bold hover:opacity-95 transition-opacity disabled:opacity-40"
                >
                  {submittingOrder
                    ? 'Reserving Stock & Placing Order...'
                    : `Place ${paymentMethod} Order (${formatMinorInr(preview.totalMinor)})`}
                </button>
              )}

              <p className="text-[10px] text-outline leading-relaxed">
                Protected by single-attempt idempotency key. Clicking once atomically reserves online stock at {preview.storeName}; payment remains PENDING until actual collection.
              </p>
            </aside>
          </div>
        ) : null}
      </div>
    </BuyerMarketplaceShell>
  );
}
