import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { BuyerMarketplaceShell } from '../../components/grocery/BuyerMarketplaceShell';
import {
  BuyerOrder,
  BuyerOrderPaymentStatus,
  cancelBuyerOrder,
  clearOrderPaymentKey,
  createBuyerOrderPayment,
  emitBuyerRequireAuth,
  fetchBuyerOrderDetail,
  fetchBuyerOrderPaymentStatus,
  formatMinorInr,
  formatOrderDateTime,
  formatOrderStatusMeta,
  formatPaymentAttemptStatusLabel,
  formatPaymentStatusMeta,
  getOrCreateOrderPaymentKey,
  verifyBuyerOrderPayment
} from '../../utils/buyerCartOrders';
import {
  loadRazorpayCheckoutScript,
  openRazorpayCheckout,
  RazorpayCheckoutSuccessResponse
} from '../../utils/razorpayCheckout';
import { readSelectedBuyerLocation } from '../../utils/buyerLocation';
import { AuthenticatedBuyerUser } from '../../utils/buyerSession';
import BuyerDeliveryCard from '../../components/grocery/BuyerDeliveryCard';
import { ProductImageWithFallback } from '../../components/grocery/ProductImageWithFallback';
import { BuyerDelivery, fetchBuyerOrderDelivery } from '../../utils/buyerDelivery';

export default function BuyerOrderDetailPage() {
  const router = useRouter();
  const orderId = typeof router.query.orderId === 'string' ? router.query.orderId : '';
  const justPlaced = router.query.placed === '1';

  const [locationLabel, setLocationLabel] = useState<string>('All Covered Stores');
  const [buyerUser, setBuyerUser] = useState<AuthenticatedBuyerUser | null>(null);
  const [buyerToken, setBuyerToken] = useState<string | null>(null);
  const [sessionResolved, setSessionResolved] = useState<boolean>(false);

  const [order, setOrder] = useState<BuyerOrder | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const [cancelOpen, setCancelOpen] = useState<boolean>(false);
  const [cancelReason, setCancelReason] = useState<string>('');
  const [cancelling, setCancelling] = useState<boolean>(false);
  const [actionNotice, setActionNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const [delivery, setDelivery] = useState<BuyerDelivery | null>(null);
  const [deliverySimulationEnabled, setDeliverySimulationEnabled] = useState<boolean>(true);
  const [deliveryLoading, setDeliveryLoading] = useState<boolean>(false);
  const [deliveryError, setDeliveryError] = useState<string | null>(null);

  const [paymentInfo, setPaymentInfo] = useState<BuyerOrderPaymentStatus | null>(null);
  const [paymentLoading, setPaymentLoading] = useState<boolean>(false);
  const [paying, setPaying] = useState<boolean>(false);
  const [verifying, setVerifying] = useState<boolean>(false);
  const [paymentNotice, setPaymentNotice] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(
    null
  );

  useEffect(() => {
    const loc = readSelectedBuyerLocation(null);
    if (loc.source !== 'UNSET') {
      setLocationLabel(loc.label);
    }
  }, []);

  // Never carry delivery state across different order deep links.
  useEffect(() => {
    setDelivery(null);
    setDeliverySimulationEnabled(true);
    setDeliveryError(null);
  }, [orderId]);

  const loadOrder = useCallback(
    async (tok?: string | null) => {
      if (!router.isReady || !orderId) return;
      const activeTok = tok !== undefined ? tok : buyerToken;
      if (!activeTok) {
        setOrder(null);
        setLoading(false);
        return;
      }
      setLoading(true);
      setError(null);
      const res = await fetchBuyerOrderDetail({ orderId, tokenOverride: activeTok });
      if (res.unauthorized) {
        setBuyerUser(null);
        setBuyerToken(null);
        setError(res.error || 'Your Buyer session expired. Sign in again to view this order.');
      } else if (!res.ok || !res.data?.order) {
        setOrder(null);
        setError(res.error || 'Unable to load order details.');
      } else {
        setOrder(res.data.order);
      }
      setLoading(false);
    },
    [router.isReady, orderId, buyerToken]
  );

  useEffect(() => {
    if (sessionResolved && buyerToken && router.isReady && orderId) {
      void loadOrder(buyerToken);
    } else if (sessionResolved && (!buyerUser || !buyerToken) && router.isReady) {
      const target = router.asPath && router.asPath !== '/login' ? router.asPath : '/orders';
      void router.replace(
        `/login?workspace=buyer&returnTo=${encodeURIComponent(target)}&reason=auth_required`
      );
    }
  }, [sessionResolved, buyerUser, buyerToken, router.isReady, orderId, loadOrder, router]);

  const loadDelivery = useCallback(
    async (tok?: string | null) => {
      const activeTok = tok !== undefined ? tok : buyerToken;
      if (!activeTok || !orderId) return;
      setDeliveryLoading(true);
      const res = await fetchBuyerOrderDelivery({ orderId, tokenOverride: activeTok });
      setDeliveryLoading(false);
      if (res.unauthorized) {
        emitBuyerRequireAuth(res.error);
        return;
      }
      if (!res.ok) {
        setDeliveryError(res.error || 'Unable to load delivery information.');
        return;
      }
      setDeliveryError(null);
      setDelivery(res.data?.delivery ?? null);
      if (typeof res.data?.simulationEnabled === 'boolean') {
        setDeliverySimulationEnabled(res.data.simulationEnabled);
      }
    },
    [buyerToken, orderId]
  );

  // Load the persisted delivery simulation for accepted orders (refresh/deep-link safe).
  useEffect(() => {
    if (!buyerToken || !orderId || !order) return;
    if (order.status !== 'ACCEPTED' && !delivery) return;
    void loadDelivery(buyerToken);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buyerToken, orderId, order?.status, delivery?.id]);

  // Poll authoritative delivery state until it reaches a terminal status.
  // This keeps Buyer/Seller/Admin views consistent without fabricating live tracking.
  useEffect(() => {
    if (!buyerToken || !orderId || !deliverySimulationEnabled) return;
    if (order?.status !== 'ACCEPTED' && !delivery) return;
    if (delivery && (delivery.status === 'DELIVERED' || delivery.status === 'CANCELLED')) return;

    const timer = setInterval(() => {
      void loadDelivery(buyerToken);
    }, 10000);
    return () => clearInterval(timer);
  }, [buyerToken, orderId, deliverySimulationEnabled, order?.status, delivery?.status, delivery?.id, loadDelivery]);

  const loadPaymentInfo = useCallback(
    async (tok?: string | null) => {
      const activeTok = tok !== undefined ? tok : buyerToken;
      if (!activeTok || !orderId) return;
      setPaymentLoading(true);
      const res = await fetchBuyerOrderPaymentStatus({ orderId, tokenOverride: activeTok });
      setPaymentLoading(false);
      if (res.unauthorized) {
        emitBuyerRequireAuth(res.error);
        return;
      }
      if (res.ok && res.data?.payment) {
        setPaymentInfo(res.data.payment);
        if (res.data.payment.paymentStatus === 'COMPLETED' && order?.paymentStatus !== 'COMPLETED') {
          void loadOrder(activeTok);
        }
      } else if (!res.ok) {
        setPaymentNotice({ type: 'error', text: res.error || 'Unable to load payment status.' });
      }
    },
    [buyerToken, orderId, order?.paymentStatus, loadOrder]
  );

  // Load payment status whenever an accepted UPI order is shown (covers refresh & deep links).
  useEffect(() => {
    if (
      order &&
      order.status === 'ACCEPTED' &&
      order.paymentMethod === 'UPI' &&
      order.paymentStatus !== 'COMPLETED' &&
      buyerToken
    ) {
      void loadPaymentInfo(buyerToken);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order?.id, order?.status, order?.paymentMethod, order?.paymentStatus, buyerToken]);

  // Poll the authoritative backend payment status while a provider attempt is in flight
  // (checkout completed, webhook capture pending, or authorized awaiting capture).
  useEffect(() => {
    if (!buyerToken || !orderId) return;
    if (order?.status !== 'ACCEPTED' || order?.paymentMethod !== 'UPI') return;
    if (order?.paymentStatus === 'COMPLETED') return;
    const latestStatus = paymentInfo?.latestAttempt?.status;
    const inFlight =
      latestStatus === 'PENDING' ||
      latestStatus === 'AUTHORIZED' ||
      latestStatus === 'RECONCILIATION_REQUIRED';
    if (!inFlight) return;

    const timer = setInterval(() => {
      void loadPaymentInfo(buyerToken);
    }, 8000);
    return () => clearInterval(timer);
  }, [
    buyerToken,
    orderId,
    order?.status,
    order?.paymentMethod,
    order?.paymentStatus,
    paymentInfo?.latestAttempt?.status,
    loadPaymentInfo
  ]);

  const handleUserHydrated = useCallback(
    (user: AuthenticatedBuyerUser | null, token: string | null) => {
      setBuyerUser(user);
      setBuyerToken(token);
      setSessionResolved(true);
      if (!token) {
        setOrder(null);
        setDelivery(null);
    setDeliverySimulationEnabled(true);
        setDeliveryError(null);
        setLoading(false);
      }
    },
    []
  );

  const handleCancelOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!buyerToken || !order) return;
    setCancelling(true);
    setActionNotice(null);
    const res = await cancelBuyerOrder({
      orderId: order.id,
      reason: cancelReason.trim() || undefined,
      tokenOverride: buyerToken
    });
    setCancelling(false);

    if (res.unauthorized) {
      emitBuyerRequireAuth(res.error);
      return;
    }

    if (!res.ok || !res.data?.order) {
      setActionNotice({
        type: 'error',
        text: res.error || 'Could not cancel this order.'
      });
      if (res.status === 409) {
        // Refresh order state so UI reflects merchant decision immediately
        await loadOrder(buyerToken);
      }
      setCancelOpen(false);
      return;
    }

    setOrder(res.data.order);
    setCancelOpen(false);
    setCancelReason('');
    setActionNotice({
      type: 'success',
      text: 'Order cancelled and reserved online inventory was released.'
    });
  };

  const handlePaymentSuccess = useCallback(
    async (response: RazorpayCheckoutSuccessResponse) => {
      if (!buyerToken || !order) return;
      setPaying(false);
      setVerifying(true);
      setPaymentNotice({
        type: 'info',
        text: 'Verifying your payment with the provider. Please wait — do not close this page.'
      });

      const res = await verifyBuyerOrderPayment({
        orderId: order.id,
        razorpayOrderId: response.razorpay_order_id,
        razorpayPaymentId: response.razorpay_payment_id,
        razorpaySignature: response.razorpay_signature,
        tokenOverride: buyerToken
      });
      setVerifying(false);

      if (res.unauthorized) {
        emitBuyerRequireAuth(res.error);
        return;
      }

      if (res.ok && res.data) {
        setOrder(res.data.order);
        clearOrderPaymentKey(order.id);
        setPaymentNotice({
          type: 'success',
          text: res.data.alreadyCompleted
            ? 'Payment already confirmed for this order.'
            : 'Payment captured successfully. The store will prepare your order.'
        });
        void loadPaymentInfo(buyerToken);
        return;
      }

      // Provider captured/authorized but not yet finalized, or a transient error: refresh status.
      setPaymentNotice({
        type: 'error',
        text:
          res.code === 'PAYMENT_NOT_CAPTURED'
            ? 'Payment is authorized and awaiting capture confirmation. Refresh shortly to see the final status.'
            : res.error || 'We could not confirm your payment yet. Refresh to check the latest status.'
      });
      void loadPaymentInfo(buyerToken);
      void loadOrder(buyerToken);
    },
    [buyerToken, order, loadPaymentInfo, loadOrder]
  );

  const handlePayNow = async (resumeOrderId?: string | null) => {
    if (!buyerToken || !order) return;
    if (paying || verifying) return;
    setPaymentNotice(null);
    setPaying(true);

    try {
      let checkout = paymentInfo?.resumeCheckout ?? null;
      let razorpayOrderId = resumeOrderId || checkout?.razorpayOrderId || null;

      if (!razorpayOrderId) {
        const idempotencyKey = getOrCreateOrderPaymentKey(order.id);
        const createRes = await createBuyerOrderPayment({
          orderId: order.id,
          idempotencyKey,
          tokenOverride: buyerToken
        });

        if (createRes.unauthorized) {
          emitBuyerRequireAuth(createRes.error);
          setPaying(false);
          return;
        }

        if (!createRes.ok || !createRes.data?.checkout) {
          setPaying(false);
          setPaymentNotice({
            type: 'error',
            text: createRes.error || 'Could not start the payment. Please try again.'
          });
          void loadPaymentInfo(buyerToken);
          return;
        }

        checkout = createRes.data.checkout;
        razorpayOrderId = checkout.razorpayOrderId;
      }

      if (!checkout) {
        setPaying(false);
        setPaymentNotice({
          type: 'error',
          text: 'Could not prepare the payment window. Please retry.'
        });
        return;
      }

      const loaded = await loadRazorpayCheckoutScript();
      if (!loaded) {
        setPaying(false);
        setPaymentNotice({
          type: 'error',
          text: 'The payment window could not be loaded. Check your connection and retry.'
        });
        return;
      }

      const handle = openRazorpayCheckout({
        keyId: checkout.keyId,
        razorpayOrderId: checkout.razorpayOrderId,
        amountMinor: checkout.amountMinor,
        currency: checkout.currency,
        name: checkout.name,
        description: checkout.description,
        orderId: order.id,
        storeName: checkout.storeName,
        prefill: {
          name: buyerUser?.fullName || undefined,
          email: buyerUser?.email || undefined,
          contact: buyerUser?.phone || undefined
        },
        onSuccess: (response) => {
          void handlePaymentSuccess(response);
        },
        onDismiss: () => {
          setPaying(false);
          setPaymentNotice({
            type: 'info',
            text: 'Payment window closed before completion. You can retry payment any time.'
          });
          void loadPaymentInfo(buyerToken);
        },
        onFailure: (message) => {
          setPaying(false);
          setPaymentNotice({ type: 'error', text: message });
          void loadPaymentInfo(buyerToken);
        }
      });

      if (!handle) {
        setPaying(false);
        return;
      }
    } catch {
      setPaying(false);
      setPaymentNotice({
        type: 'error',
        text: 'Something went wrong while starting the payment. Please retry.'
      });
    }
  };

  return (
    <BuyerMarketplaceShell
      title={order ? `Order · ${order.storeName} — StreetVerse` : 'Order Details — StreetVerse'}
      locationLabel={locationLabel}
      onUserHydrated={handleUserHydrated}
    >
      <div className="w-full max-w-5xl mx-auto px-margin-mobile lg:px-margin py-space-lg flex flex-col gap-space-lg">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Link
            href="/orders"
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-primary hover:underline"
          >
            <span className="material-symbols-outlined text-base">arrow_back</span>
            <span>All My Orders</span>
          </Link>
          <Link href="/" className="text-xs font-semibold text-on-surface-variant hover:text-on-surface">
            Browse Grocery Stores
          </Link>
        </div>

        {justPlaced && order && (
          <div
            role="status"
            data-testid="order-placed-banner"
            className="rounded-2xl bg-emerald-500/10 border border-emerald-500/30 p-space-lg flex items-start gap-3"
          >
            <span className="material-symbols-outlined text-emerald-500 text-2xl shrink-0">
              check_circle
            </span>
            <div>
              <h2 className="font-headline-sm text-headline-sm font-bold text-on-surface">
                Order Placed — Awaiting Merchant Confirmation
              </h2>
              <p className="text-xs text-on-surface-variant mt-1 leading-relaxed">
                Your order <span className="font-mono font-semibold text-on-surface">{order.id}</span> has been recorded at{' '}
                <strong>{order.storeName}</strong> and online stock has been reserved. Payment status remains{' '}
                <strong>{order.paymentStatus}</strong> ({order.paymentMethod}).
              </p>
            </div>
          </div>
        )}

        {!sessionResolved || loading ? (
          <div className="h-72 rounded-2xl bg-surface-container-lowest border border-surface-container animate-pulse" />
        ) : !buyerUser || !buyerToken ? (
          <div className="rounded-2xl bg-surface-container-lowest border border-surface-container p-space-xl text-center flex flex-col items-center gap-3">
            <span className="material-symbols-outlined text-4xl text-primary">lock</span>
            <h1 className="font-headline-sm text-headline-sm font-bold text-on-surface">
              Sign In to View Order Details
            </h1>
            <button
              type="button"
              onClick={() => emitBuyerRequireAuth('Sign in as a Buyer to inspect this order.')}
              className="px-5 py-2.5 rounded-xl bg-primary text-on-primary text-xs font-bold"
            >
              Sign In as Buyer
            </button>
          </div>
        ) : error || !order ? (
          <div
            role="alert"
            className="rounded-2xl bg-red-500/10 border border-red-500/30 p-space-lg flex items-center justify-between gap-4"
          >
            <span className="text-sm text-red-700 dark:text-red-300">{error || 'Order not found.'}</span>
            <button
              type="button"
              onClick={() => void loadOrder(buyerToken)}
              className="px-4 py-2 rounded-xl bg-primary text-on-primary text-xs font-semibold"
            >
              Retry
            </button>
          </div>
        ) : (
          (() => {
            const orderMeta = formatOrderStatusMeta(order.status);
            const paymentMeta = formatPaymentStatusMeta(order.paymentStatus, order.paymentMethod);
            const addrLine =
              (typeof order.addressSnapshot.line1 === 'string' && order.addressSnapshot.line1) ||
              (typeof order.addressSnapshot.address === 'string' && order.addressSnapshot.address) ||
              (typeof order.addressSnapshot.fullAddress === 'string' && order.addressSnapshot.fullAddress) ||
              'Saved Address';
            const addrPin =
              typeof order.addressSnapshot.pincode === 'string' ? order.addressSnapshot.pincode : null;

            return (
              <div className="flex flex-col gap-space-md">
                {actionNotice && (
                  <div
                    role={actionNotice.type === 'error' ? 'alert' : 'status'}
                    className={`rounded-xl px-space-md py-space-sm text-xs ${
                      actionNotice.type === 'error'
                        ? 'bg-red-500/10 border border-red-500/30 text-red-700 dark:text-red-300'
                        : 'bg-emerald-500/10 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                    }`}
                  >
                    {actionNotice.text}
                  </div>
                )}

                {/* Order Header */}
                <section className="rounded-2xl bg-surface-container-lowest border border-surface-container p-space-lg flex flex-col gap-space-md">
                  <div className="flex flex-wrap items-start justify-between gap-4">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className={`px-2.5 py-0.5 rounded-full text-xs font-bold ${orderMeta.badgeClass}`}>
                          {orderMeta.label}
                        </span>
                        <span className={`px-2.5 py-0.5 rounded-full text-xs font-bold ${paymentMeta.badgeClass}`}>
                          {paymentMeta.label}
                        </span>
                      </div>
                      <h1 className="font-headline-lg text-headline-lg font-bold text-on-surface mt-2">
                        {order.storeName}
                      </h1>
                      <p className="text-xs text-outline mt-1">
                        Order ID: <span className="font-mono text-on-surface">{order.id}</span> · Placed{' '}
                        {formatOrderDateTime(order.placedAt)}
                      </p>
                    </div>

                    <div className="flex flex-wrap gap-2">
                      <Link
                        href={`/stores/${encodeURIComponent(order.storeId)}`}
                        className="px-3.5 py-2 rounded-xl bg-surface-container text-xs font-semibold text-on-surface hover:bg-surface-container-high"
                      >
                        Visit Storefront
                      </Link>
                      {order.status === 'PENDING' && (
                        <button
                          type="button"
                          onClick={() => setCancelOpen((v) => !v)}
                          className="px-3.5 py-2 rounded-xl bg-red-500/10 border border-red-500/30 text-xs font-semibold text-red-700 dark:text-red-300 hover:bg-red-500/20"
                        >
                          Cancel Order
                        </button>
                      )}
                    </div>
                  </div>

                  {cancelOpen && order.status === 'PENDING' && (
                    <form
                      onSubmit={handleCancelOrder}
                      className="rounded-xl bg-red-500/5 border border-red-500/30 p-space-md flex flex-col gap-3"
                    >
                      <p className="text-xs font-bold text-on-surface">
                        Confirm cancelling this pending order? Reserved stock will be released back to the store.
                      </p>
                      <input
                        type="text"
                        value={cancelReason}
                        onChange={(e) => setCancelReason(e.target.value)}
                        placeholder="Optional cancellation reason"
                        className="px-3 py-2 rounded-xl bg-surface-container-lowest border border-outline-variant/40 text-xs text-on-surface outline-none"
                      />
                      <div className="flex items-center gap-2">
                        <button
                          type="submit"
                          disabled={cancelling}
                          className="px-4 py-2 rounded-xl bg-red-600 text-white text-xs font-bold disabled:opacity-50"
                        >
                          {cancelling ? 'Cancelling...' : 'Confirm Cancel Order'}
                        </button>
                        <button
                          type="button"
                          disabled={cancelling}
                          onClick={() => setCancelOpen(false)}
                          className="px-3 py-2 rounded-xl bg-surface-container text-xs font-semibold text-on-surface"
                        >
                          Keep Order
                        </button>
                      </div>
                    </form>
                  )}

                  {/* Order Timeline + Rejection Reason */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                    <div className="rounded-xl bg-surface-container-low border border-surface-container p-space-sm">
                      <p className="font-bold text-on-surface">Order Status Timeline</p>
                      <ul className="mt-1.5 space-y-1 text-on-surface-variant">
                        <li>Placed: {formatOrderDateTime(order.placedAt)}</li>
                        {order.acceptedAt && <li>Accepted by store: {formatOrderDateTime(order.acceptedAt)}</li>}
                        {order.rejectedAt && <li>Rejected by store: {formatOrderDateTime(order.rejectedAt)}</li>}
                        {order.cancelledAt && <li>Cancelled by buyer: {formatOrderDateTime(order.cancelledAt)}</li>}
                      </ul>
                      <p className="mt-1.5 text-[11px]">{orderMeta.description}</p>
                      {order.rejectionReason && (
                        <p className="mt-1 text-red-700 dark:text-red-300 font-semibold">
                          Rejection reason: {order.rejectionReason}
                        </p>
                      )}
                    </div>

                    <div className="rounded-xl bg-surface-container-low border border-surface-container p-space-sm flex flex-col gap-1.5">
                      <p className="font-bold text-on-surface">Payment &amp; Delivery Address</p>
                      <p className="text-on-surface-variant">
                        Method: <strong className="text-on-surface">{order.paymentMethod}</strong> · Status:{' '}
                        <strong className="text-on-surface">{order.paymentStatus}</strong>
                      </p>
                      <p className="text-[11px] text-on-surface-variant leading-relaxed">
                        {paymentMeta.honestNotice}
                      </p>
                      <p className="text-on-surface-variant pt-1 border-t border-surface-container">
                        Deliver to: <strong className="text-on-surface">{addrLine}</strong>
                        {addrPin ? ` (${addrPin})` : ''}
                      </p>
                    </div>
                  </div>
                </section>

                {/* Phase 2.4C: Simulated Third-party Delivery */}
                {(order.status === 'ACCEPTED' || delivery) && (
                  <BuyerDeliveryCard
                    orderStatus={order.status}
                    orderAcceptedAt={order.acceptedAt ?? null}
                    delivery={delivery}
                    simulationEnabled={deliverySimulationEnabled}
                    loading={deliveryLoading}
                    error={deliveryError}
                    onRefresh={() => void loadDelivery(buyerToken)}
                  />
                )}

                {/* Phase 2.4B: UPI Payment Collection */}
                {order.paymentMethod === 'UPI' && order.paymentStatus !== 'COMPLETED' && (
                  <section
                    data-testid="order-payment-section"
                    className="rounded-2xl bg-surface-container-lowest border border-surface-container p-space-lg flex flex-col gap-space-md"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h2 className="font-headline-sm text-headline-sm font-bold text-on-surface">
                        Pay with UPI
                      </h2>
                      {paymentInfo?.latestAttempt && (
                        <span className="text-xs font-semibold text-on-surface-variant">
                          {formatPaymentAttemptStatusLabel(paymentInfo.latestAttempt.status)}
                        </span>
                      )}
                    </div>

                    {paymentNotice && (
                      <div
                        role={paymentNotice.type === 'error' ? 'alert' : 'status'}
                        className={`rounded-xl px-space-md py-space-sm text-xs ${
                          paymentNotice.type === 'error'
                            ? 'bg-red-500/10 border border-red-500/30 text-red-700 dark:text-red-300'
                            : paymentNotice.type === 'success'
                              ? 'bg-emerald-500/10 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                              : 'bg-blue-500/10 border border-blue-500/30 text-blue-700 dark:text-blue-300'
                        }`}
                      >
                        {paymentNotice.text}
                      </div>
                    )}

                    {paymentLoading && !paymentInfo ? (
                      <div className="h-16 rounded-xl bg-surface-container animate-pulse" />
                    ) : order.status !== 'ACCEPTED' ? (
                      <p className="text-xs text-on-surface-variant leading-relaxed">
                        Online payment becomes available after the store accepts your order. Your payment
                        status stays <strong>PENDING</strong> until then.
                      </p>
                    ) : paymentInfo && !paymentInfo.canPay ? (
                      <div className="flex flex-col gap-2">
                        <p className="text-xs text-on-surface-variant leading-relaxed">
                          {paymentInfo.blockedMessage ||
                            'Online payment is not available for this order right now.'}
                        </p>
                        {paymentInfo.blockedCode === 'PAYMENT_TOTAL_UNFINALIZED' && (
                          <p className="text-[11px] text-outline leading-relaxed">
                            Your payable total is not finalized yet because the delivery fee has not been
                            configured for this order. Payment is intentionally disabled until the total is
                            finalized — we never charge an estimated amount.
                          </p>
                        )}
                        {paymentInfo.blockedCode === 'PAYMENT_METHOD_UNSUPPORTED' && (
                          <p className="text-[11px] text-outline leading-relaxed">
                            This is a Cash on Delivery order. Cash is collected at delivery; no online
                            payment is required.
                          </p>
                        )}
                        <button
                          type="button"
                          onClick={() => void loadPaymentInfo(buyerToken)}
                          className="self-start px-3 py-1.5 rounded-xl bg-surface-container text-xs font-semibold text-on-surface hover:bg-surface-container-high"
                        >
                          Refresh Payment Status
                        </button>
                      </div>
                    ) : (
                      <div className="flex flex-col gap-3">
                        <div className="flex items-center justify-between rounded-xl bg-surface-container-low border border-surface-container px-space-md py-space-sm">
                          <span className="text-xs text-on-surface-variant">Amount payable</span>
                          <span className="text-lg font-bold text-on-surface">
                            {formatMinorInr(paymentInfo?.payableAmountMinor ?? order.totalMinor)}
                          </span>
                        </div>
                        <p className="text-[11px] text-outline leading-relaxed">
                          You will be redirected to Razorpay&apos;s secure UPI checkout. Your UPI PIN and VPA
                          are entered only inside Razorpay and are never stored by StreetVerse.
                        </p>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            data-testid="order-pay-now"
                            onClick={() => void handlePayNow()}
                            disabled={paying || verifying || paymentLoading}
                            className="px-5 py-2.5 rounded-xl bg-primary text-on-primary text-xs font-bold disabled:opacity-50 inline-flex items-center gap-1.5"
                          >
                            <span className="material-symbols-outlined text-base">payments</span>
                            {verifying
                              ? 'Verifying payment...'
                              : paying
                                ? 'Opening checkout...'
                                : paymentInfo?.latestAttempt?.status === 'AUTHORIZED'
                                  ? 'Complete Payment'
                                  : 'Pay Now'}
                          </button>
                          <button
                            type="button"
                            onClick={() => void loadPaymentInfo(buyerToken)}
                            disabled={paying || verifying}
                            className="px-3 py-2 rounded-xl bg-surface-container text-xs font-semibold text-on-surface disabled:opacity-50"
                          >
                            Refresh Status
                          </button>
                        </div>
                      </div>
                    )}
                  </section>
                )}

                {/* Immutable Price Snapshot Line Items */}
                <section className="rounded-2xl bg-surface-container-lowest border border-surface-container p-space-lg flex flex-col gap-space-md">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="font-headline-sm text-headline-sm font-bold text-on-surface">
                      Order Items (Immutable Price Snapshot)
                    </h2>
                    <span className="text-xs text-outline">{order.items.length} line(s)</span>
                  </div>

                  <div className="divide-y divide-surface-container">
                    {order.items.map((item) => (
                      <div
                        key={item.id}
                        className="py-3 first:pt-0 last:pb-0 flex items-center justify-between gap-3"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <div className="w-12 h-12 rounded-xl bg-surface-container-low border border-surface-container overflow-hidden flex items-center justify-center shrink-0">
                            <ProductImageWithFallback
                              src={item.imageUrl}
                              alt={item.title}
                              fallbackIcon="shopping_basket"
                              iconClassName="text-xl"
                            />
                          </div>
                          <div className="min-w-0">
                            <p className="text-sm font-bold text-on-surface truncate">{item.title}</p>
                            {item.variantName && (
                              <p className="text-[11px] text-on-surface-variant">
                                Variant: {item.variantName}
                              </p>
                            )}
                            <p className="text-xs text-on-surface-variant">
                              {item.quantity} × {formatMinorInr(item.unitPriceMinor)}
                            </p>
                          </div>
                        </div>
                        <span className="text-sm font-bold text-on-surface shrink-0">
                          {formatMinorInr(item.lineTotalMinor)}
                        </span>
                      </div>
                    ))}
                  </div>

                  <div className="border-t border-surface-container pt-space-md flex flex-col gap-1.5 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="text-on-surface-variant">Items Subtotal</span>
                      <span className="font-semibold text-on-surface">
                        {formatMinorInr(order.subtotalMinor)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-on-surface-variant">Delivery Fee</span>
                      <span className="text-on-surface-variant font-medium">
                        {order.deliveryFeeStatus === 'CONFIGURED' && order.deliveryFeeMinor !== null
                          ? formatMinorInr(order.deliveryFeeMinor)
                          : 'Unconfigured (not added)'}
                      </span>
                    </div>
                    <div className="flex items-center justify-between pt-1 text-sm font-bold text-on-surface">
                      <span>Order Total</span>
                      <span>{formatMinorInr(order.totalMinor)}</span>
                    </div>
                  </div>
                </section>
              </div>
            );
          })()
        )}
      </div>
    </BuyerMarketplaceShell>
  );
}
