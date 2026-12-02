import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  cancelStoreSubscriptionApi,
  createStoreSubscriptionApi,
  fetchStoreSubscriptionOverview,
  formatBillingPeriodLabel,
  formatInrFromMinor,
  formatLocalSubscriptionStatus,
  getSellerBillingErrorMessage,
  isTerminalSubscriptionStatus,
  LocalSubscriptionStatus,
  SellerBillingPlan,
  SellerStoreSubscription,
  SellerSubscriptionInvoice,
  StoreSubscriptionOverviewResponse,
  verifyStoreSubscriptionCheckoutApi
} from '../../utils/sellerBilling';
import {
  loadRazorpaySubscriptionScript,
  openRazorpaySubscriptionCheckout
} from '../../utils/razorpaySubscriptionCheckout';
import { AuthorizedSellerStore } from '../../utils/sellerSession';
import { SellerPayoutsPanel } from './SellerPayoutsPanel';

interface SellerBillingWorkspaceProps {
  apiUrl?: string;
  token: string | null;
  activeStore: AuthorizedSellerStore | null;
  onAuthExpired?: () => void;
}

type BillingView = 'overview' | 'choose_plan' | 'confirm_cancel';
type BillingSection = 'SUBSCRIPTION' | 'PAYOUTS';

function StatusBadge({ status }: { status: LocalSubscriptionStatus | string }) {
  const colorMap: Record<string, string> = {
    ACTIVE: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30',
    AWAITING_AUTHORISATION: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30',
    AUTHORISED_PENDING_ACTIVATION: 'bg-blue-500/15 text-blue-700 dark:text-blue-300 border border-blue-500/30',
    PAYMENT_ATTENTION_REQUIRED: 'bg-orange-500/15 text-orange-700 dark:text-orange-300 border border-orange-500/30',
    HALTED: 'bg-red-500/15 text-red-700 dark:text-red-300 border border-red-500/30',
    CANCELLED: 'bg-surface-container text-on-surface-variant border border-outline-variant',
    COMPLETED: 'bg-surface-container text-on-surface-variant border border-outline-variant',
    EXPIRED: 'bg-surface-container text-on-surface-variant border border-outline-variant',
    CREATION_FAILED: 'bg-red-500/15 text-red-700 dark:text-red-300 border border-red-500/30'
  };
  const cls = colorMap[status] || 'bg-surface-container text-on-surface-variant border border-outline-variant';
  return (
    <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${cls}`}>
      {formatLocalSubscriptionStatus(status as LocalSubscriptionStatus)}
    </span>
  );
}

function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
  } catch {
    return iso;
  }
}

function SubscriptionCard({
  sub,
  isCurrentActive,
  canLaunchCheckout,
  checkoutBusy,
  onLaunchCheckout,
  onCancel
}: {
  sub: SellerStoreSubscription;
  isCurrentActive: boolean;
  canLaunchCheckout?: boolean;
  checkoutBusy?: 'opening' | 'verifying' | null;
  onLaunchCheckout?: (sub: SellerStoreSubscription) => void;
  onCancel?: (sub: SellerStoreSubscription) => void;
}) {
  const canCancel =
    isCurrentActive &&
    !isTerminalSubscriptionStatus(sub.localStatus) &&
    sub.localStatus !== 'CREATION_FAILED';

  const needsCheckoutAction =
    sub.localStatus === 'AWAITING_AUTHORISATION' || sub.localStatus === 'PAYMENT_ATTENTION_REQUIRED';

  return (
    <div
      data-testid={isCurrentActive ? 'seller-current-subscription-card' : undefined}
      className={`rounded-xl border p-5 ${isCurrentActive ? 'border-primary bg-primary/5' : 'border-surface-container bg-surface-container-low'}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3 mb-3">
        <div>
          <p className="font-title-sm text-on-surface font-semibold">{sub.planNameSnapshot}</p>
          <p className="font-body-sm text-on-surface-variant mt-0.5">
            {formatInrFromMinor(sub.priceMinorSnapshot)} /{' '}
            {formatBillingPeriodLabel(sub.billingPeriodSnapshot, sub.intervalCountSnapshot)}
          </p>
        </div>
        <StatusBadge status={sub.localStatus} />
      </div>

      {needsCheckoutAction && (
        <div className="mt-3 p-3 bg-amber-500/10 border border-amber-500/30 rounded-lg space-y-2">
          <p className="font-body-sm text-amber-800 dark:text-amber-200 font-medium">
            {sub.localStatus === 'PAYMENT_ATTENTION_REQUIRED'
              ? 'Payment requires attention. Retry authorisation via Razorpay Checkout.'
              : 'Action Required: Authorise your subscription payment to verify activation.'}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            {isCurrentActive && canLaunchCheckout && onLaunchCheckout && sub.razorpaySubscriptionId && (
              <button
                type="button"
                data-testid="seller-open-sub-checkout"
                disabled={Boolean(checkoutBusy)}
                onClick={() => onLaunchCheckout(sub)}
                className="px-4 py-2 rounded-lg bg-primary text-on-primary text-xs font-semibold hover:bg-primary/90 disabled:opacity-60 transition-colors"
              >
                {checkoutBusy === 'verifying'
                  ? 'Verifying Payment…'
                  : checkoutBusy === 'opening'
                    ? 'Opening Razorpay…'
                    : 'Pay & Authorise with Razorpay'}
              </button>
            )}
            {sub.shortUrl && (
              <a
                href={sub.shortUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-900 dark:text-amber-100 underline"
              >
                Open Razorpay Hosted Page ↗
              </a>
            )}
          </div>
        </div>
      )}

      {sub.localStatus === 'HALTED' && sub.providerErrorSummary && (
        <div className="mt-3 p-3 bg-red-500/10 border border-red-500/30 rounded-lg">
          <p className="font-body-sm text-red-700 dark:text-red-300">{sub.providerErrorSummary}</p>
        </div>
      )}

      <div className="mt-4 grid grid-cols-2 gap-x-6 gap-y-2 font-body-sm text-on-surface-variant">
        {sub.activatedAt && (
          <>
            <span>Activated</span>
            <span className="text-on-surface">{formatDate(sub.activatedAt)}</span>
          </>
        )}
        {sub.currentStart && sub.currentEnd && (
          <>
            <span>Current Period</span>
            <span className="text-on-surface">
              {formatDate(sub.currentStart)} – {formatDate(sub.currentEnd)}
            </span>
          </>
        )}
        {sub.nextChargeAt && (
          <>
            <span>Next Charge</span>
            <span className="text-on-surface">{formatDate(sub.nextChargeAt)}</span>
          </>
        )}
        {sub.cancelAtCycleEnd && (
          <>
            <span>Cancellation</span>
            <span className="text-orange-700 dark:text-orange-300">At end of current cycle</span>
          </>
        )}
        {sub.cancelledAt && (
          <>
            <span>Cancelled</span>
            <span className="text-on-surface">{formatDate(sub.cancelledAt)}</span>
          </>
        )}
        <span>Provider</span>
        <span className="text-on-surface font-mono text-xs">{sub.razorpaySubscriptionId || '—'}</span>
        <span>Charges paid</span>
        <span className="text-on-surface">
          {sub.paidCount} / {sub.totalCount}
        </span>
      </div>

      {canCancel && onCancel && (
        <div className="mt-4 pt-4 border-t border-surface-container">
          <button
            onClick={() => onCancel(sub)}
            className="font-label-sm text-sm text-error hover:underline"
          >
            Cancel subscription…
          </button>
        </div>
      )}
    </div>
  );
}

function PlanCard({
  plan,
  selected,
  onSelect
}: {
  plan: SellerBillingPlan;
  selected: boolean;
  onSelect: (plan: SellerBillingPlan) => void;
}) {
  return (
    <button
      onClick={() => onSelect(plan)}
      className={`w-full text-left rounded-xl border p-5 transition-all ${
        selected
          ? 'border-primary ring-2 ring-primary/20 bg-primary/5'
          : 'border-surface-container hover:border-primary/40 bg-surface-container-low'
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="font-title-sm text-on-surface font-semibold">{plan.displayName}</p>
          {plan.description && (
            <p className="font-body-sm text-on-surface-variant mt-1">{plan.description}</p>
          )}
        </div>
        <div className="text-right flex-shrink-0">
          <p className="font-title-md text-on-surface font-bold">{formatInrFromMinor(plan.priceMinor)}</p>
          <p className="font-body-sm text-on-surface-variant">
            /{formatBillingPeriodLabel(plan.billingPeriod, plan.intervalCount)}
          </p>
        </div>
      </div>
      {selected && (
        <div className="mt-3 flex items-center gap-1.5 text-primary font-label-sm">
          <span>✓</span>
          <span>Selected</span>
        </div>
      )}
    </button>
  );
}

function InvoicesTable({ invoices }: { invoices: SellerSubscriptionInvoice[] }) {
  if (invoices.length === 0) {
    return <p className="font-body-sm text-on-surface-variant italic">No invoices recorded yet.</p>;
  }
  return (
    <div className="overflow-x-auto">
      <table className="min-w-full text-sm">
        <thead>
          <tr className="text-left border-b border-surface-container">
            <th className="pb-2 font-label-sm text-on-surface-variant font-medium pr-4">Date</th>
            <th className="pb-2 font-label-sm text-on-surface-variant font-medium pr-4">Amount</th>
            <th className="pb-2 font-label-sm text-on-surface-variant font-medium pr-4">Period</th>
            <th className="pb-2 font-label-sm text-on-surface-variant font-medium">Status</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-surface-container">
          {invoices.map((inv) => (
            <tr key={inv.id}>
              <td className="py-2 pr-4 text-on-surface-variant">{formatDate(inv.createdAt)}</td>
              <td className="py-2 pr-4 text-on-surface font-medium">{formatInrFromMinor(inv.amountMinor)}</td>
              <td className="py-2 pr-4 text-on-surface-variant">
                {inv.billingStart && inv.billingEnd
                  ? `${formatDate(inv.billingStart)} – ${formatDate(inv.billingEnd)}`
                  : '—'}
              </td>
              <td className="py-2">
                <span
                  className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${
                    inv.status === 'PAID' || inv.status === 'CHARGED'
                      ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                      : inv.status === 'FAILED'
                      ? 'bg-red-500/15 text-red-700 dark:text-red-300'
                      : 'bg-surface-container text-on-surface-variant'
                  }`}
                >
                  {inv.status}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function SellerBillingWorkspace({
  apiUrl,
  token,
  activeStore,
  onAuthExpired
}: SellerBillingWorkspaceProps) {
  const [section, setSection] = useState<BillingSection>('SUBSCRIPTION');
  const [view, setView] = useState<BillingView>('overview');
  const [overview, setOverview] = useState<StoreSubscriptionOverviewResponse | null>(null);
  const [loadingOverview, setLoadingOverview] = useState(false);
  const [overviewError, setOverviewError] = useState<string | null>(null);

  const [selectedPlan, setSelectedPlan] = useState<SellerBillingPlan | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [checkoutBusy, setCheckoutBusy] = useState<'opening' | 'verifying' | null>(null);
  const [paymentResult, setPaymentResult] = useState<{
    type: 'success' | 'info' | 'error';
    title: string;
    detail: string;
    paymentId?: string;
  } | null>(null);

  const [cancelTarget, setCancelTarget] = useState<SellerStoreSubscription | null>(null);
  const [cancelAtCycleEnd, setCancelAtCycleEnd] = useState(true);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  const loadOverview = useCallback(async () => {
    if (!activeStore || !token) return;
    // Abort any in-flight request for a previous store
    if (abortRef.current) abortRef.current.abort();
    const ac = new AbortController();
    abortRef.current = ac;

    setLoadingOverview(true);
    setOverviewError(null);

    const result = await fetchStoreSubscriptionOverview({
      apiUrl,
      token,
      activeStore,
      signal: ac.signal
    });

    if (ac.signal.aborted || result.aborted) return;

    setLoadingOverview(false);
    if (result.ok && result.data) {
      setOverview(result.data);
      if (!result.data.razorpayRouteEnabled) {
        setSection('SUBSCRIPTION');
      }
    } else if (result.authExpired) {
      onAuthExpired?.();
    } else {
      setOverviewError(result.error || 'Failed to load billing information.');
    }
  }, [apiUrl, token, activeStore, onAuthExpired]);

  // Re-fetch when activeStore changes
  useEffect(() => {
    setView('overview');
    setSelectedPlan(null);
    setCreateError(null);
    setCheckoutBusy(null);
    setPaymentResult(null);
    setCancelTarget(null);
    setCancelError(null);
    void loadOverview();
    return () => {
      abortRef.current?.abort();
    };
  }, [loadOverview]);

  const launchSubscriptionCheckout = useCallback(
    async (sub: SellerStoreSubscription, keyIdOverride?: string | null) => {
      if (!activeStore || !token) return;
      const publicKey = keyIdOverride ?? overview?.razorpayKeyId ?? null;
      if (!publicKey || !sub.razorpaySubscriptionId) {
        setPaymentResult({
          type: 'info',
          title: 'Razorpay Checkout Unavailable',
          detail:
            sub.shortUrl
              ? 'Public Razorpay key is unavailable for modal Checkout. Use the Razorpay Hosted Page link below to authorise.'
              : 'Razorpay Subscription ID or Test Mode public key is not available yet.'
        });
        return;
      }

      setCheckoutBusy('opening');
      setPaymentResult({
        type: 'info',
        title: 'Opening Razorpay Subscription Checkout',
        detail: `Preparing ${sub.planNameSnapshot} (${formatInrFromMinor(sub.priceMinorSnapshot)} / ${formatBillingPeriodLabel(
          sub.billingPeriodSnapshot,
          sub.intervalCountSnapshot
        )})…`
      });

      const loaded = await loadRazorpaySubscriptionScript();
      if (!loaded) {
        setCheckoutBusy(null);
        setPaymentResult({
          type: 'error',
          title: 'Checkout Script Unavailable',
          detail: 'Could not load Razorpay Checkout in your browser. Check your network or use the hosted page link.'
        });
        return;
      }

      const billingSummary = `${formatInrFromMinor(sub.priceMinorSnapshot)} / ${formatBillingPeriodLabel(
        sub.billingPeriodSnapshot,
        sub.intervalCountSnapshot
      )}`;

      const handle = openRazorpaySubscriptionCheckout({
        keyId: publicKey,
        razorpaySubscriptionId: sub.razorpaySubscriptionId,
        planName: sub.planNameSnapshot,
        billingSummary,
        storeId: activeStore.id,
        storeName: activeStore.businessName,
        onSuccess: (resp) => {
          void (async () => {
            setCheckoutBusy('verifying');
            setPaymentResult({
              type: 'info',
              title: 'Processing — Verifying Subscription Payment',
              detail: 'Confirming cryptographic signature and live Razorpay subscription status…',
              paymentId: resp.razorpay_payment_id
            });

            const verifyRes = await verifyStoreSubscriptionCheckoutApi({
              apiUrl,
              token,
              activeStore,
              subscriptionId: sub.id,
              razorpaySubscriptionId: resp.razorpay_subscription_id,
              razorpayPaymentId: resp.razorpay_payment_id,
              razorpaySignature: resp.razorpay_signature
            });

            setCheckoutBusy(null);
            if (verifyRes.authExpired) {
              onAuthExpired?.();
              return;
            }
            if (!verifyRes.ok || !verifyRes.data) {
              setPaymentResult({
                type: 'error',
                title: 'Verification Pending / Failed',
                detail: getSellerBillingErrorMessage(
                  verifyRes,
                  'Could not verify subscription payment with Razorpay yet.'
                )
              });
              await loadOverview();
              return;
            }

            const verifiedSub = verifyRes.data.subscription;
            await loadOverview();

            if (verifiedSub.localStatus === 'ACTIVE') {
              setPaymentResult({
                type: 'success',
                title: 'Subscription Active',
                detail: `${verifiedSub.planNameSnapshot} (${formatInrFromMinor(
                  verifiedSub.priceMinorSnapshot
                )}) is verified active by Razorpay.`,
                paymentId: resp.razorpay_payment_id
              });
            } else {
              setPaymentResult({
                type: 'info',
                title: `Status: ${formatLocalSubscriptionStatus(verifiedSub.localStatus)}`,
                detail:
                  'Payment signature verified. Final ACTIVE activation will update automatically once Razorpay activates the mandate or delivers the subscription.activated webhook.',
                paymentId: resp.razorpay_payment_id
              });
            }
          })();
        },
        onDismiss: () => {
          setCheckoutBusy(null);
          setPaymentResult({
            type: 'info',
            title: 'Checkout Cancelled',
            detail: 'Razorpay Subscription Checkout was closed before completion. Subscription was not activated.'
          });
          void loadOverview();
        },
        onFailure: (message) => {
          setCheckoutBusy(null);
          setPaymentResult({
            type: 'error',
            title: 'Subscription Payment Failed',
            detail: message
          });
          void loadOverview();
        }
      });

      if (!handle) {
        setCheckoutBusy(null);
      }
    },
    [activeStore, token, overview?.razorpayKeyId, apiUrl, onAuthExpired, loadOverview]
  );

  async function handleCreateSubscription(planOverride?: SellerBillingPlan) {
    const planToUse = planOverride ?? selectedPlan;
    if (!planToUse || !activeStore || !token) return;
    setCreating(true);
    setCreateError(null);
    setPaymentResult(null);

    const result = await createStoreSubscriptionApi({
      apiUrl,
      token,
      activeStore,
      planId: planToUse.id
    });

    setCreating(false);
    if (result.ok && result.data?.subscription) {
      const createdSub = result.data.subscription;
      setView('overview');
      setSelectedPlan(null);
      await loadOverview();
      if (createdSub.localStatus === 'AWAITING_AUTHORISATION' && createdSub.razorpaySubscriptionId) {
        await launchSubscriptionCheckout(createdSub, overview?.razorpayKeyId ?? null);
      }
    } else if (result.authExpired) {
      onAuthExpired?.();
    } else {
      setCreateError(getSellerBillingErrorMessage(result, 'Failed to create subscription.'));
    }
  }

  async function handleCancelSubscription() {
    if (!cancelTarget || !activeStore || !token) return;
    setCancelling(true);
    setCancelError(null);

    const result = await cancelStoreSubscriptionApi({
      apiUrl,
      token,
      activeStore,
      subscriptionId: cancelTarget.id,
      cancelAtCycleEnd
    });

    setCancelling(false);
    if (result.ok) {
      setView('overview');
      setCancelTarget(null);
      await loadOverview();
    } else if (result.authExpired) {
      onAuthExpired?.();
    } else {
      setCancelError(getSellerBillingErrorMessage(result, 'Failed to cancel subscription.'));
    }
  }

  // ── Staff guard ──────────────────────────────────────────────────────────
  if (activeStore && activeStore.role !== 'OWNER') {
    return (
      <div className="max-w-2xl mx-auto py-12 px-4 text-center">
        <div className="text-4xl mb-4">🔒</div>
        <h2 className="font-headline-sm text-on-surface font-semibold mb-2">Owner Access Only</h2>
        <p className="font-body-md text-on-surface-variant">
          Subscription billing can only be managed by the store Owner. Your current role for{' '}
          <strong>{activeStore.businessName}</strong> is <strong>{activeStore.role}</strong>.
        </p>
      </div>
    );
  }

  if (!activeStore) {
    return (
      <div className="max-w-2xl mx-auto py-12 px-4 text-center">
        <p className="font-body-md text-on-surface-variant">Please select a store to manage billing.</p>
      </div>
    );
  }

  // ── Loading ──────────────────────────────────────────────────────────────
  if (loadingOverview) {
    return (
      <div className="flex items-center justify-center py-20">
        <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-primary" />
      </div>
    );
  }

  if (overviewError) {
    return (
      <div className="max-w-2xl mx-auto py-12 px-4">
        <div className="rounded-xl border border-error/20 bg-error/5 p-6 text-center">
          <p className="font-body-md text-error mb-4">{overviewError}</p>
          <button
            onClick={() => void loadOverview()}
            className="px-4 py-2 rounded-lg bg-primary text-on-primary font-label-md hover:bg-primary/90 transition-colors"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  if (!overview) return null;

  // ── Provider not configured ──────────────────────────────────────────────
  if (!overview.providerConfigured) {
    return (
      <div className="max-w-2xl mx-auto py-12 px-4 text-center">
        <div className="text-4xl mb-4">⚙️</div>
        <h2 className="font-headline-sm text-on-surface font-semibold mb-2">Billing Not Yet Available</h2>
        <p className="font-body-md text-on-surface-variant">
          The StreetVerse platform has not yet configured subscription billing. Please contact support.
        </p>
      </div>
    );
  }

  // ── Choose Plan view ─────────────────────────────────────────────────────
  if (view === 'choose_plan') {
    const plans = overview.availablePlans.filter((p) => p.status === 'ACTIVE');
    return (
      <div className="max-w-2xl mx-auto py-8 px-4">
        <div className="mb-6 flex items-center gap-3">
          <button
            onClick={() => { setView('overview'); setSelectedPlan(null); setCreateError(null); }}
            className="font-label-md text-primary hover:underline flex items-center gap-1"
          >
            ← Back
          </button>
          <h2 className="font-headline-sm text-on-surface font-semibold">Choose a Subscription Plan</h2>
        </div>

        {plans.length === 0 ? (
          <div className="rounded-xl border border-surface-container bg-surface-container-low p-8 text-center">
            <p className="font-body-md text-on-surface-variant">
              No subscription plans are currently available. Please contact support.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {plans.map((plan) => (
              <PlanCard
                key={plan.id}
                plan={plan}
                selected={selectedPlan?.id === plan.id}
                onSelect={setSelectedPlan}
              />
            ))}
          </div>
        )}

        {createError && (
          <div className="mt-4 p-4 rounded-lg bg-error/10 border border-error/20">
            <p className="font-body-sm text-error">{createError}</p>
          </div>
        )}

        {selectedPlan && (
          <div className="mt-6 p-4 rounded-xl bg-surface-container-low border border-surface-container">
            <p className="font-body-sm text-on-surface-variant mb-3">
              You are about to subscribe to <strong>{selectedPlan.displayName}</strong> at{' '}
              <strong>{formatInrFromMinor(selectedPlan.priceMinor)}</strong> /{' '}
              {formatBillingPeriodLabel(selectedPlan.billingPeriod, selectedPlan.intervalCount)}.
            </p>
            <p className="font-body-sm text-on-surface-variant mb-4">
              After confirming, Razorpay Test Mode Subscription Checkout will open so you can authorise the plan
              using supported test payment methods.
            </p>
            <button
              type="button"
              onClick={() => void handleCreateSubscription()}
              disabled={creating}
              className="w-full py-3 rounded-xl bg-primary text-on-primary font-label-lg font-semibold hover:bg-primary/90 disabled:opacity-60 transition-colors"
            >
              {creating ? 'Starting subscription…' : 'Subscribe & Launch Razorpay Checkout'}
            </button>
          </div>
        )}
      </div>
    );
  }

  // ── Cancel Confirm view ──────────────────────────────────────────────────
  if (view === 'confirm_cancel' && cancelTarget) {
    return (
      <div className="max-w-lg mx-auto py-8 px-4">
        <div className="mb-6 flex items-center gap-3">
          <button
            onClick={() => { setView('overview'); setCancelTarget(null); setCancelError(null); }}
            className="font-label-md text-primary hover:underline flex items-center gap-1"
          >
            ← Back
          </button>
          <h2 className="font-headline-sm text-on-surface font-semibold">Cancel Subscription</h2>
        </div>

        <div className="rounded-xl border border-surface-container bg-surface-container-low p-5 mb-6">
          <p className="font-body-md text-on-surface mb-1 font-medium">{cancelTarget.planNameSnapshot}</p>
          <p className="font-body-sm text-on-surface-variant">
            {formatInrFromMinor(cancelTarget.priceMinorSnapshot)} /{' '}
            {formatBillingPeriodLabel(cancelTarget.billingPeriodSnapshot, cancelTarget.intervalCountSnapshot)}
          </p>
        </div>

        <fieldset className="mb-6 space-y-3">
          <legend className="font-label-md text-on-surface font-medium mb-2">When to cancel?</legend>
          <label className="flex items-start gap-3 cursor-pointer">
            <input
              type="radio"
              name="cancelTiming"
              checked={cancelAtCycleEnd}
              onChange={() => setCancelAtCycleEnd(true)}
              className="mt-1"
            />
            <div>
              <span className="font-body-md text-on-surface font-medium">At end of current billing cycle</span>
              <p className="font-body-sm text-on-surface-variant">
                You retain access until {formatDate(cancelTarget.currentEnd)}. No further charges after that.
              </p>
            </div>
          </label>
          <label className="flex items-start gap-3 cursor-pointer">
            <input
              type="radio"
              name="cancelTiming"
              checked={!cancelAtCycleEnd}
              onChange={() => setCancelAtCycleEnd(false)}
              className="mt-1"
            />
            <div>
              <span className="font-body-md text-on-surface font-medium">Immediately</span>
              <p className="font-body-sm text-on-surface-variant">
                Access ends right away. No refund for unused portion.
              </p>
            </div>
          </label>
        </fieldset>

        {cancelError && (
          <div className="mb-4 p-4 rounded-lg bg-error/10 border border-error/20">
            <p className="font-body-sm text-error">{cancelError}</p>
          </div>
        )}

        <div className="flex gap-3">
          <button
            onClick={() => { setView('overview'); setCancelTarget(null); }}
            className="flex-1 py-3 rounded-xl border border-surface-container text-on-surface font-label-lg hover:bg-surface-container/50 transition-colors"
          >
            Keep subscription
          </button>
          <button
            onClick={() => void handleCancelSubscription()}
            disabled={cancelling}
            className="flex-1 py-3 rounded-xl bg-error text-on-error font-label-lg font-semibold hover:bg-error/90 disabled:opacity-60 transition-colors"
          >
            {cancelling ? 'Cancelling…' : 'Confirm Cancel'}
          </button>
        </div>
      </div>
    );
  }

  // ── Overview ─────────────────────────────────────────────────────────────
  const { currentSubscription, history, invoices, hasActiveEntitlement, availablePlans } = overview;
  const routeEnabled = Boolean(overview.razorpayRouteEnabled);
  const activePlans = availablePlans.filter((p) => p.status === 'ACTIVE');
  const hasNonTerminal =
    currentSubscription !== null &&
    !isTerminalSubscriptionStatus(currentSubscription.localStatus);
  const canStartNew = !hasNonTerminal && activePlans.length > 0;

  return (
    <div className="max-w-3xl mx-auto py-8 px-4 space-y-8">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="font-headline-sm text-on-surface font-bold">
            {routeEnabled ? 'Billing & Payouts' : 'Subscription Billing'}
          </h1>
          <p className="font-body-sm text-on-surface-variant mt-1">
            {activeStore.businessName} &mdash;{' '}
            {routeEnabled
              ? 'Manage store subscriptions, invoices, and Razorpay Route settlements'
              : 'Choose a StreetVerse subscription plan and authorise via Razorpay Test Mode'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {routeEnabled && (
            <div className="inline-flex rounded-xl border border-outline-variant bg-surface-container-low p-1">
              <button
                type="button"
                onClick={() => setSection('SUBSCRIPTION')}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                  section === 'SUBSCRIPTION'
                    ? 'bg-primary text-on-primary'
                    : 'text-on-surface-variant hover:text-on-surface'
                }`}
              >
                Subscription &amp; Invoices
              </button>
              <button
                type="button"
                onClick={() => setSection('PAYOUTS')}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                  section === 'PAYOUTS'
                    ? 'bg-primary text-on-primary'
                    : 'text-on-surface-variant hover:text-on-surface'
                }`}
              >
                Payouts &amp; Settlements
              </button>
            </div>
          )}
          {hasActiveEntitlement && (
            <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300 font-label-sm font-medium">
              <span className="w-2 h-2 rounded-full bg-emerald-500 inline-block" />
              Subscription Active
            </span>
          )}
          <button
            onClick={() => void loadOverview()}
            className="p-2 rounded-lg border border-surface-container hover:bg-surface-container/50 text-on-surface-variant"
            title="Refresh"
          >
            ↻
          </button>
        </div>
      </div>

      {routeEnabled && section === 'PAYOUTS' && token && (
        <SellerPayoutsPanel
          apiUrl={apiUrl}
          token={token}
          activeStore={activeStore}
          onAuthExpired={onAuthExpired}
        />
      )}

      {(!routeEnabled || section === 'SUBSCRIPTION') && (
        <>
          {!overview.subscriptionEnforcementEnabled && !hasActiveEntitlement && (
            <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4 text-xs text-emerald-800 dark:text-emerald-200">
              <strong>Free Default Store Access Active:</strong> Your store continues operating without mandatory subscription fees while paid plan enforcement is disabled.
            </div>
          )}

          {paymentResult && (
            <div
              data-testid="seller-subscription-result-banner"
              role={paymentResult.type === 'error' ? 'alert' : 'status'}
              className={`rounded-xl border p-4 text-xs ${
                paymentResult.type === 'error'
                  ? 'border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300'
                  : paymentResult.type === 'success'
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200'
                    : 'border-blue-500/30 bg-blue-500/10 text-blue-800 dark:text-blue-200'
              }`}
            >
              <p className="font-semibold text-sm">{paymentResult.title}</p>
              <p className="mt-1">{paymentResult.detail}</p>
              {paymentResult.paymentId && (
                <p className="mt-1 font-mono text-[11px]">Payment ID: {paymentResult.paymentId}</p>
              )}
            </div>
          )}

          {createError && (
            <div className="rounded-xl border border-error/20 bg-error/10 p-4 text-xs text-error">
              {createError}
            </div>
          )}

      {/* Current subscription */}
      {currentSubscription ? (
        <section>
          <h2 className="font-title-md text-on-surface font-semibold mb-3">Current Subscription</h2>
          <SubscriptionCard
            sub={currentSubscription}
            isCurrentActive={true}
            canLaunchCheckout={Boolean(overview.razorpayKeyId)}
            checkoutBusy={checkoutBusy}
            onLaunchCheckout={(sub) => void launchSubscriptionCheckout(sub)}
            onCancel={(sub) => {
              setCancelTarget(sub);
              setCancelError(null);
              setView('confirm_cancel');
            }}
          />
        </section>
      ) : (
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-title-md text-on-surface font-semibold">Available StreetVerse Plans</h2>
            {canStartNew && (
              <button
                type="button"
                onClick={() => { setView('choose_plan'); setCreateError(null); }}
                className="text-xs font-semibold text-primary hover:underline"
              >
                Compare &amp; Select Plan →
              </button>
            )}
          </div>

          {activePlans.length === 0 ? (
            <div className="rounded-xl border border-dashed border-outline/40 p-8 text-center">
              <p className="font-body-md text-on-surface-variant">
                No subscription plans are currently available. Ask an administrator to verify and activate a
                Razorpay Test Mode plan in Admin → Subscription Plans.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {activePlans.map((plan) => (
                <div
                  key={plan.id}
                  data-testid={`seller-plan-card-${plan.planCode}`}
                  className="rounded-xl border border-surface-container bg-surface-container-low p-5 flex flex-col justify-between gap-4"
                >
                  <div>
                    <div className="flex items-start justify-between gap-3">
                      <p className="font-title-sm text-on-surface font-semibold">{plan.displayName}</p>
                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-primary/10 text-primary">
                        {formatBillingPeriodLabel(plan.billingPeriod, plan.intervalCount)}
                      </span>
                    </div>
                    <p className="font-title-lg text-on-surface font-bold mt-2">
                      {formatInrFromMinor(plan.priceMinor)}{' '}
                      <span className="font-body-sm font-normal text-on-surface-variant">
                        / {formatBillingPeriodLabel(plan.billingPeriod, plan.intervalCount).toLowerCase()}
                      </span>
                    </p>
                    {plan.description && (
                      <p className="font-body-sm text-on-surface-variant mt-2">{plan.description}</p>
                    )}
                  </div>

                  <button
                    type="button"
                    data-testid={`seller-subscribe-${plan.planCode}`}
                    disabled={creating || Boolean(checkoutBusy)}
                    onClick={() => void handleCreateSubscription(plan)}
                    className="w-full py-2.5 px-4 rounded-xl bg-primary text-on-primary text-xs font-semibold hover:bg-primary/90 disabled:opacity-60 transition-colors"
                  >
                    {creating ? 'Preparing Checkout…' : 'Subscribe'}
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Start new subscription (if current is terminal) */}
      {canStartNew && currentSubscription !== null && (
        <div className="text-center">
          <button
            onClick={() => { setView('choose_plan'); setCreateError(null); }}
            className="px-6 py-3 rounded-xl bg-primary text-on-primary font-label-lg font-semibold hover:bg-primary/90 transition-colors"
          >
            Start a New Subscription
          </button>
        </div>
      )}

      {/* Invoice history */}
      {invoices.length > 0 && (
        <section>
          <h2 className="font-title-md text-on-surface font-semibold mb-3">Payment History</h2>
          <div className="rounded-xl border border-surface-container bg-surface-container-low p-5">
            <InvoicesTable invoices={invoices} />
          </div>
        </section>
      )}

      {/* Past subscriptions */}
      {history.length > 0 && (
        <section>
          <h2 className="font-title-md text-on-surface font-semibold mb-3">Subscription History</h2>
          <div className="space-y-3">
            {history.map((sub) => (
              <SubscriptionCard key={sub.id} sub={sub} isCurrentActive={false} />
            ))}
          </div>
        </section>
      )}

      {/* Provider env note */}
      {overview.providerEnv === 'test' && (
        <div className="rounded-xl border border-blue-500/30 bg-blue-500/10 p-4">
          <p className="font-body-sm text-blue-700 dark:text-blue-300">
            <strong>Test Mode:</strong> This store is operating under Razorpay test credentials. No real charges will occur.
          </p>
        </div>
      )}
        </>
      )}
    </div>
  );
}
