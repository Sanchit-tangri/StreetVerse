import React from 'react';
import {
  BuyerOrder,
  BuyerOrderPaymentStatus,
  formatMinorInr,
  formatOrderDateTime,
  formatPaymentAttemptStatusLabel
} from '../../utils/buyerCartOrders';

interface BuyerPaymentShowcaseProps {
  order: BuyerOrder;
  paymentInfo: BuyerOrderPaymentStatus | null;
  paymentLoading: boolean;
  paying: boolean;
  verifying: boolean;
  checkoutDismissed: boolean;
  paymentNotice: { type: 'success' | 'error' | 'info'; text: string } | null;
  onPayNow: () => void;
  onRefreshStatus: () => void;
}

const DEMONSTRATED_METHODS: ReadonlyArray<{
  id: string;
  label: string;
  badge: string;
  icon: string;
}> = [
  { id: 'upi', label: 'UPI', badge: 'Razorpay Checkout', icon: 'account_balance_wallet' },
  { id: 'qr', label: 'QR Preview', badge: 'DEMO ONLY', icon: 'qr_code_2' },
  { id: 'netbanking', label: 'Netbanking', badge: 'Razorpay Checkout', icon: 'account_balance' },
  { id: 'debit', label: 'Debit Cards', badge: 'Razorpay Checkout', icon: 'credit_card' },
  { id: 'credit', label: 'Credit Cards', badge: 'Razorpay Checkout', icon: 'payment' },
  { id: 'wallets', label: 'Wallets', badge: 'When Supported', icon: 'wallet' }
];

/**
 * Deterministic decorative matrix strictly for non-payable capstone QR demonstration.
 * Never encodes a upi:// link, merchant VPA, or scannable payment payload.
 */
const DEMO_MATRIX_ROWS = [
  '1111111010101111111',
  '1000001011001000001',
  '1011101001101011101',
  '1011101010101011101',
  '1011101001001011101',
  '1000001010101000001',
  '1111111010101111111',
  '0000000011010000000',
  '1011011101011010110',
  '0100100110100101001',
  '1101010001101110100',
  '0000000010110001011',
  '1111111001001010110',
  '1000001010110100001',
  '1011101011001110101',
  '1011101000110011010',
  '1011101010101001100',
  '1000001001010110011',
  '1111111011001010101'
];

function DemoQrVisualPlaceholder() {
  return (
    <div
      data-testid="buyer-demo-qr-card"
      className="rounded-xl border border-dashed border-amber-500/40 bg-surface-container-low p-3.5 flex flex-col sm:flex-row items-center gap-4"
    >
      <div
        aria-label="Non-payable demonstration QR graphic"
        className="w-28 h-28 shrink-0 rounded-xl bg-white p-2 border border-outline-variant/40 flex items-center justify-center relative"
      >
        <svg viewBox="0 0 19 19" className="w-full h-full text-slate-900" role="img" aria-hidden="true">
          {DEMO_MATRIX_ROWS.map((row, y) =>
            row.split('').map((cell, x) =>
              cell === '1' ? (
                <rect key={`${x}-${y}`} x={x} y={y} width={1} height={1} fill="currentColor" />
              ) : null
            )
          )}
        </svg>
        <span className="absolute -bottom-2 px-1.5 py-0.5 rounded bg-amber-500 text-slate-950 text-[9px] font-extrabold tracking-wide uppercase">
          Demo Only
        </span>
      </div>

      <div className="min-w-0 flex-1 text-center sm:text-left">
        <p className="text-xs font-bold text-amber-800 dark:text-amber-300">
          DEMO ONLY — QR is not scannable and no payment will be processed.
        </p>
        <p className="mt-1 text-[11px] text-on-surface-variant leading-relaxed">
          Standard Razorpay Test Mode simulates UPI ID, Cards, Netbanking, and supported Wallets inside Checkout.
          Scannable merchant UPI QR / Intent collection requires Live Mode approval and is omitted here.
        </p>
      </div>
    </div>
  );
}

export function BuyerPaymentShowcase({
  order,
  paymentInfo,
  paymentLoading,
  paying,
  verifying,
  checkoutDismissed,
  paymentNotice,
  onPayNow,
  onRefreshStatus
}: BuyerPaymentShowcaseProps) {
  const isCompleted = order.paymentStatus === 'COMPLETED';
  const isDemoApproved = Boolean(order.isDemoPaymentApproved || paymentInfo?.isDemoPaymentApproved);
  const demoApproval = order.demoPaymentApproval ?? paymentInfo?.demoPaymentApproval ?? null;
  const attemptStatus = paymentInfo?.latestAttempt?.status ?? null;
  const isProcessing = paying || verifying || attemptStatus === 'PENDING' || attemptStatus === 'AUTHORIZED';
  const isNotConfigured = Boolean(paymentInfo && !paymentInfo.providerConfigured);
  const isCancelled = order.status === 'CANCELLED' || checkoutDismissed;
  const isFailed = attemptStatus === 'FAILED' || (!isCompleted && !isDemoApproved && paymentNotice?.type === 'error');
  const canPay = Boolean(paymentInfo?.canPay && !isDemoApproved);

  const displayAmountMinor = paymentInfo?.payableAmountMinor ?? order.totalMinor;
  const isUnfinalized =
    order.deliveryFeeStatus === 'UNCONFIGURED' || paymentInfo?.blockedCode === 'PAYMENT_TOTAL_UNFINALIZED';

  if (!isCompleted && isDemoApproved) {
    return (
      <section
        data-testid="order-payment-demo-approved-section"
        className="rounded-2xl bg-surface-container-lowest border border-indigo-500/30 p-space-lg flex flex-col gap-space-sm"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="material-symbols-outlined text-indigo-500 text-xl">verified_user</span>
            <h2 className="font-headline-sm text-headline-sm font-bold text-on-surface">
              DEMO PAYMENT APPROVED — NO REAL TRANSACTION
            </h2>
          </div>
          <span
            data-testid="buyer-demo-approved-pill"
            className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-indigo-500/15 text-indigo-800 dark:text-indigo-200 border border-indigo-500/30"
          >
            DEMO APPROVED
          </span>
        </div>

        <p className="text-xs text-on-surface-variant leading-relaxed">
          Admin recorded a demonstration-only manual payment approval so fulfilment can continue in capstone demo mode.
          <strong> Actual Payment Status: {order.paymentStatus}</strong> — no real money was charged, collected, or transferred.
        </p>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
          <div className="rounded-xl bg-surface-container-low border border-surface-container p-3">
            <p className="text-[11px] text-on-surface-variant">Actual Payment Status</p>
            <p className="font-bold text-amber-700 dark:text-amber-300 mt-0.5">{order.paymentStatus} (No real charge)</p>
          </div>
          <div className="rounded-xl bg-surface-container-low border border-surface-container p-3">
            <p className="text-[11px] text-on-surface-variant">Approval Mode</p>
            <p className="font-bold text-indigo-700 dark:text-indigo-300 mt-0.5">
              {order.effectiveDemoPaymentMethod === 'DEMO_CASH'
                ? 'DEMO CASH COLLECTED (DEMO_MANUAL)'
                : order.effectiveDemoPaymentMethod === 'DEMO_UPI'
                  ? 'DEMO UPI CONFIRMED (DEMO_MANUAL)'
                  : 'DEMO_MANUAL'}
            </p>
          </div>
          <div className="rounded-xl bg-surface-container-low border border-surface-container p-3">
            <p className="text-[11px] text-on-surface-variant">Order Total (Simulated)</p>
            <p className="font-bold text-on-surface mt-0.5">{formatMinorInr(order.totalMinor)}</p>
          </div>
        </div>

        {demoApproval && (
          <p className="text-[11px] text-on-surface-variant">
            Note: &ldquo;{demoApproval.reason}&rdquo; · Approved {formatOrderDateTime(demoApproval.approvedAt)}.
          </p>
        )}
      </section>
    );
  }

  // Keep post-completion receipt in its own testid section so `order-payment-section` retires cleanly.
  if (isCompleted) {
    return (
      <section
        data-testid="order-payment-completed-section"
        className="rounded-2xl bg-surface-container-lowest border border-emerald-500/30 p-space-lg flex flex-col gap-space-sm"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="material-symbols-outlined text-emerald-500 text-xl">verified</span>
            <h2 className="font-headline-sm text-headline-sm font-bold text-on-surface">
              Test Payment Successful
            </h2>
          </div>
          <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30">
            Verified via Razorpay
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
          <div className="rounded-xl bg-surface-container-low border border-surface-container p-3">
            <p className="text-[11px] text-on-surface-variant">Merchant</p>
            <p className="font-bold text-on-surface mt-0.5 truncate">{order.storeName}</p>
          </div>
          <div className="rounded-xl bg-surface-container-low border border-surface-container p-3">
            <p className="text-[11px] text-on-surface-variant">Amount Paid</p>
            <p className="font-bold text-on-surface mt-0.5">{formatMinorInr(order.totalMinor)}</p>
          </div>
          <div className="rounded-xl bg-surface-container-low border border-surface-container p-3">
            <p className="text-[11px] text-on-surface-variant">Payment Reference</p>
            <p className="font-mono font-semibold text-on-surface mt-0.5 truncate">
              {paymentInfo?.latestAttempt?.razorpayPaymentId || 'Recorded on Server'}
            </p>
          </div>
        </div>

        {paymentInfo?.latestAttempt?.capturedAt && (
          <p className="text-[11px] text-on-surface-variant">
            Captured {formatOrderDateTime(paymentInfo.latestAttempt.capturedAt)}. Order status is updated only after
            server-side signature and provider verification.
          </p>
        )}
      </section>
    );
  }

  let stateBadgeLabel = 'Presentation Preview (Non-Payable)';
  let stateBadgeClass =
    'bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/30';

  if (isNotConfigured) {
    stateBadgeLabel = 'Payment Not Configured';
    stateBadgeClass = 'bg-surface-container text-on-surface-variant border border-outline-variant';
  } else if (verifying) {
    stateBadgeLabel = 'Processing — Verifying Payment';
    stateBadgeClass = 'bg-blue-500/15 text-blue-700 dark:text-blue-300 border border-blue-500/30';
  } else if (isProcessing) {
    stateBadgeLabel = 'Processing';
    stateBadgeClass = 'bg-blue-500/15 text-blue-700 dark:text-blue-300 border border-blue-500/30';
  } else if (isFailed) {
    stateBadgeLabel = 'Test Payment Failed';
    stateBadgeClass = 'bg-red-500/15 text-red-700 dark:text-red-300 border border-red-500/30';
  } else if (isCancelled) {
    stateBadgeLabel = 'Cancelled';
    stateBadgeClass = 'bg-surface-container text-on-surface-variant border border-outline-variant';
  } else if (canPay) {
    stateBadgeLabel = 'Ready for Test Checkout';
    stateBadgeClass =
      'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30';
  }

  return (
    <section
      data-testid="order-payment-section"
      className="rounded-2xl bg-surface-container-lowest border border-surface-container p-space-lg flex flex-col gap-space-md"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-headline-sm text-headline-sm font-bold text-on-surface">
              Pay with UPI &amp; Razorpay Checkout
            </h2>
            {paymentInfo?.razorpayKeyId?.startsWith('rzp_test_') && (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-500/15 text-blue-700 dark:text-blue-300 border border-blue-500/30">
                Test Mode
              </span>
            )}
          </div>
          <p className="text-[11px] text-on-surface-variant mt-0.5">
            Merchant: <strong className="text-on-surface">{order.storeName}</strong> · Order{' '}
            <span className="font-mono">{order.id.slice(0, 8)}</span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span
            data-testid="buyer-payment-state-badge"
            className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold ${stateBadgeClass}`}
          >
            {stateBadgeLabel}
          </span>
          {paymentInfo?.latestAttempt && (
            <span className="text-xs font-semibold text-on-surface-variant">
              {formatPaymentAttemptStatusLabel(paymentInfo.latestAttempt.status)}
            </span>
          )}
        </div>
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

      {/* Order Summary Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-surface-container-low border border-surface-container px-space-md py-space-sm">
        <div>
          <span className="text-xs text-on-surface-variant">Amount payable</span>
          {isUnfinalized && (
            <p className="text-[11px] text-amber-700 dark:text-amber-300 font-medium">
              Estimated items subtotal only — delivery fee unfinalized (non-payable preview)
            </p>
          )}
        </div>
        <span className="text-lg font-bold text-on-surface">{formatMinorInr(displayAmountMinor)}</span>
      </div>

      {/* Supported Payment Methods Presentation Grid */}
      <div className="flex flex-col gap-2">
        <p className="text-xs font-bold text-on-surface">Available Checkout Payment Methods</p>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
          {DEMONSTRATED_METHODS.map((method) => (
            <div
              key={method.id}
              data-testid={`payment-method-${method.id}`}
              className="rounded-xl border border-surface-container bg-surface-container-low px-3 py-2 flex items-center gap-2 min-w-0"
            >
              <span className="material-symbols-outlined text-base text-primary shrink-0">
                {method.icon}
              </span>
              <div className="min-w-0">
                <p className="text-xs font-semibold text-on-surface truncate">{method.label}</p>
                <p className="text-[10px] text-on-surface-variant truncate">{method.badge}</p>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Non-payable QR Demo Preview */}
      <DemoQrVisualPlaceholder />

      {/* Guard / Action Area */}
      {paymentLoading && !paymentInfo ? (
        <div className="h-14 rounded-xl bg-surface-container animate-pulse" />
      ) : order.status !== 'ACCEPTED' ? (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 flex flex-col gap-2">
          <p className="text-xs font-bold text-amber-800 dark:text-amber-200">
            Presentation-Only Preview (Non-Payable)
          </p>
          <p className="text-xs text-on-surface-variant leading-relaxed">
            Online payment becomes available only after the store accepts your order. Your payment status
            stays <strong>PENDING</strong> until then, and no payment record is created.
          </p>
        </div>
      ) : paymentInfo && !canPay ? (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 flex flex-col gap-2">
          <p className="text-xs font-bold text-amber-800 dark:text-amber-200">
            Presentation-Only Payment Preview (Non-Payable)
          </p>
          <p className="text-xs text-on-surface-variant leading-relaxed">
            {paymentInfo.blockedMessage || 'Online payment is not available for this order right now.'}
          </p>
          {paymentInfo.blockedCode === 'PAYMENT_TOTAL_UNFINALIZED' && (
            <p className="text-[11px] text-outline leading-relaxed">
              Your payable total is not finalized yet because the delivery fee has not been configured for
              this order. Payment is intentionally disabled until the total is finalized — we never charge
              an estimated amount.
            </p>
          )}
          {paymentInfo.blockedCode === 'PAYMENT_METHOD_UNSUPPORTED' && (
            <p className="text-[11px] text-outline leading-relaxed">
              This is a Cash on Delivery order. Cash is collected at delivery; no online payment is required.
            </p>
          )}
          <button
            type="button"
            onClick={onRefreshStatus}
            className="self-start px-3 py-1.5 rounded-xl bg-surface-container text-xs font-semibold text-on-surface hover:bg-surface-container-high"
          >
            Refresh Payment Status
          </button>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <p className="text-[11px] text-outline leading-relaxed">
            You will be redirected to Razorpay&apos;s secure Test Mode Checkout supporting UPI, Netbanking,
            Cards, and supported Wallets. Your UPI PIN, VPA, and card details are entered only inside
            Razorpay and are never stored by StreetVerse.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="order-pay-now"
              onClick={onPayNow}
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
              onClick={onRefreshStatus}
              disabled={paying || verifying}
              className="px-3 py-2 rounded-xl bg-surface-container text-xs font-semibold text-on-surface disabled:opacity-50"
            >
              Refresh Status
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
