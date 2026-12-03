import React, { useEffect, useState } from 'react';
import { ArrowLeft, CheckCircle2, PackageCheck, ShieldAlert, Truck, XCircle } from 'lucide-react';
import { AdminFulfilmentOrderDetail } from '../../utils/adminFulfilment';
import { AdminDeliveryAction } from '../../utils/adminDeliveries';

export interface AdminOrderReviewPanelProps {
  order: AdminFulfilmentOrderDetail | null;
  demoPaymentModeEnabled?: boolean;
  loading: boolean;
  error: string | null;
  mutating: boolean;
  onClose: () => void;
  onRefresh: () => void;
  onApprove: (orderId: string, note?: string) => Promise<boolean>;
  onApproveDemoPayment?: (orderId: string, reason: string) => Promise<boolean>;
  onConfirmDemoCash?: (orderId: string, reason: string, amountMinor?: number) => Promise<boolean>;
  onConfirmDemoUpi?: (orderId: string, reason: string, amountMinor?: number) => Promise<boolean>;
  onReverseDemoPayment?: (orderId: string, reason: string) => Promise<boolean>;
  onRejectDemoPayment?: (orderId: string, reason: string) => Promise<boolean>;
  onInitiateDelivery?: (orderId: string, reason?: string) => Promise<boolean>;
  onDeliveryAction?: (deliveryId: string, action: AdminDeliveryAction, reason?: string) => Promise<boolean>;
  onPickupReady?: (orderId: string, note?: string) => Promise<boolean>;
  onConfirmCollection?: (orderId: string, note?: string) => Promise<boolean>;
  onCancelOrder?: (orderId: string, reason: string) => Promise<boolean>;
  onReject: (orderId: string, reason: string) => Promise<boolean>;
}

function fmtInr(minor: number | null | undefined, currency = 'INR'): string {
  if (minor === null || minor === undefined || !Number.isFinite(minor)) return '—';
  const symbol = currency === 'INR' ? '₹' : `${currency} `;
  return `${symbol}${(minor / 100).toFixed(2)}`;
}

function fmtTs(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
}

export const AdminOrderReviewPanel: React.FC<AdminOrderReviewPanelProps> = ({
  order,
  demoPaymentModeEnabled = false,
  loading,
  error,
  mutating,
  onClose,
  onRefresh,
  onApprove,
  onApproveDemoPayment,
  onConfirmDemoCash,
  onConfirmDemoUpi,
  onReverseDemoPayment,
  onRejectDemoPayment,
  onInitiateDelivery,
  onDeliveryAction,
  onPickupReady,
  onConfirmCollection,
  onCancelOrder,
  onReject
}) => {
  const [confirmApproveOpen, setConfirmApproveOpen] = useState(false);
  const [approveNote, setApproveNote] = useState('');
  const [demoActionMode, setDemoActionMode] = useState<
    null | 'LEGACY' | 'DEMO_CASH' | 'DEMO_UPI' | 'REVERSE' | 'REJECT_DEMO'
  >(null);
  const [demoReason, setDemoReason] = useState('');
  const [demoAmountRupees, setDemoAmountRupees] = useState('');
  const [deliveryReason, setDeliveryReason] = useState('');
  const [pickupNote, setPickupNote] = useState('');
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    if (order) {
      setDemoAmountRupees((order.totalMinor / 100).toFixed(2));
    }
    setDemoActionMode(null);
    setConfirmApproveOpen(false);
    setRejectOpen(false);
    setCancelOpen(false);
    setValidationError(null);
  }, [order?.orderId]);

  const handleConfirmApprove = async () => {
    if (!order) return;
    setValidationError(null);
    const ok = await onApprove(order.orderId, approveNote.trim() || undefined);
    if (ok) {
      setConfirmApproveOpen(false);
      setApproveNote('');
    }
  };

  const parseOptionalAmountMinor = (): { ok: true; value?: number } | { ok: false; error: string } => {
    const raw = demoAmountRupees.trim();
    if (!raw) return { ok: true, value: undefined };
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1000000) {
      return { ok: false, error: 'Enter a valid non-negative demo payment amount in rupees.' };
    }
    return { ok: true, value: Math.round(parsed * 100) };
  };

  const handleSubmitDemoAction = async () => {
    if (!order || !demoActionMode) return;
    const trimmed = demoReason.trim();
    if (trimmed.length < 3 || trimmed.length > 500) {
      setValidationError('Enter a mandatory demo audit reason (3-500 characters).');
      return;
    }

    let ok = false;
    if (demoActionMode === 'DEMO_CASH' && onConfirmDemoCash) {
      const amt = parseOptionalAmountMinor();
      if (!amt.ok) {
        setValidationError(amt.error);
        return;
      }
      setValidationError(null);
      ok = await onConfirmDemoCash(order.orderId, trimmed, amt.value);
    } else if (demoActionMode === 'DEMO_UPI' && onConfirmDemoUpi) {
      const amt = parseOptionalAmountMinor();
      if (!amt.ok) {
        setValidationError(amt.error);
        return;
      }
      setValidationError(null);
      ok = await onConfirmDemoUpi(order.orderId, trimmed, amt.value);
    } else if (demoActionMode === 'LEGACY' && onApproveDemoPayment) {
      setValidationError(null);
      ok = await onApproveDemoPayment(order.orderId, trimmed);
    } else if (demoActionMode === 'REVERSE' && onReverseDemoPayment) {
      setValidationError(null);
      ok = await onReverseDemoPayment(order.orderId, trimmed);
    } else if (demoActionMode === 'REJECT_DEMO' && onRejectDemoPayment) {
      setValidationError(null);
      ok = await onRejectDemoPayment(order.orderId, trimmed);
    }

    if (ok) {
      setDemoActionMode(null);
      setDemoReason('');
    }
  };

  const handleConfirmCancelOrder = async () => {
    if (!order || !onCancelOrder) return;
    const trimmed = cancelReason.trim();
    if (trimmed.length < 3 || trimmed.length > 500) {
      setValidationError('Enter a mandatory order cancellation reason (3-500 characters).');
      return;
    }
    setValidationError(null);
    const ok = await onCancelOrder(order.orderId, trimmed);
    if (ok) {
      setCancelOpen(false);
      setCancelReason('');
    }
  };

  const handleConfirmReject = async () => {
    if (!order) return;
    const trimmed = rejectReason.trim();
    if (trimmed.length < 3 || trimmed.length > 500) {
      setValidationError('Enter a mandatory rejection reason (3-500 characters).');
      return;
    }
    setValidationError(null);
    const ok = await onReject(order.orderId, trimmed);
    if (ok) {
      setRejectOpen(false);
      setRejectReason('');
    }
  };

  const isDemoOrder = Boolean(order?.isDemoPaymentApproved && order?.paymentStatus !== 'COMPLETED');
  const effectiveDemoStatus = order?.effectiveDemoPaymentStatus ?? (order?.isDemoPaymentApproved ? 'DEMO_UPI_CONFIRMED' : 'NONE');
  const demoStatusBadgeLabel =
    effectiveDemoStatus === 'DEMO_CASH_COLLECTED'
      ? 'DEMO CASH COLLECTED — NO REAL TRANSACTION'
      : effectiveDemoStatus === 'DEMO_UPI_CONFIRMED'
        ? 'DEMO UPI CONFIRMED — NO REAL TRANSACTION'
        : effectiveDemoStatus === 'DEMO_PAYMENT_REVERSED'
          ? 'DEMO PAYMENT REVERSED'
          : effectiveDemoStatus === 'DEMO_PAYMENT_REJECTED'
            ? 'DEMO PAYMENT REJECTED'
            : 'Not Approved';
  const isRejectEligible =
    Boolean(order) &&
    order!.orderStatus === 'ACCEPTED' &&
    (order!.paymentStatus === 'COMPLETED' || Boolean(order!.isDemoPaymentApproved)) &&
    order!.fulfilmentApprovalStatus === 'PENDING_APPROVAL';

  return (
    <section
      data-testid="admin-order-review-panel"
      aria-label="Individual order payment and fulfilment review"
      className="bg-surface-container-lowest p-5 sm:p-6 rounded-xl border border-outline-variant flex flex-col gap-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-outline-variant pb-4">
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            data-testid="admin-review-back-btn"
            onClick={onClose}
            className="min-h-[36px] px-3 py-1.5 rounded-lg bg-surface-container-low hover:bg-surface-container border border-outline-variant text-xs font-semibold text-on-surface inline-flex items-center gap-1.5"
          >
            <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Back to Queue</span>
          </button>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-display text-lg font-bold text-on-surface">
                Order &amp; Payment Review {order ? `#${order.orderId.slice(0, 8)}` : ''}
              </h2>
              {(demoPaymentModeEnabled || Boolean(order?.isDemoPaymentApproved) || Boolean(order?.deliveryReference)) && (
                <span
                  data-testid="admin-review-demo-simulation-badge"
                  className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-indigo-500/15 text-indigo-800 dark:text-indigo-200 border border-indigo-500/30"
                >
                  DEMO SIMULATION
                </span>
              )}
            </div>
            {order && (
              <p className="text-[11px] font-mono text-on-surface-variant break-all">
                Order Reference: {order.orderId}
              </p>
            )}
          </div>
        </div>
        <button
          type="button"
          onClick={onRefresh}
          disabled={loading || mutating}
          className="px-3 py-1.5 rounded-lg bg-surface-container-low hover:bg-surface-container border border-outline-variant text-xs font-semibold text-on-surface disabled:opacity-50"
        >
          Refresh Order
        </button>
      </div>

      {loading && <div className="h-48 rounded-xl bg-surface-container animate-pulse" />}

      {!loading && error && (
        <div role="alert" className="rounded-xl bg-error/10 border border-error/30 p-4 text-xs font-semibold text-error">
          {error}
        </div>
      )}

      {!loading && order && (
        <>
          <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 px-4 py-2.5 flex items-start gap-2.5 text-xs text-amber-900 dark:text-amber-200">
            <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
            <span>
              <strong>Payment Integrity Safeguard:</strong> Real Razorpay payment status (
              <span className="font-mono">{order.paymentStatus}</span>) is never modified by Admin. Demo Cash Collected /
              Demo UPI Confirmed actions are recorded strictly in the isolated{' '}
              <span className="font-mono">demo_order_payment_events</span> table and clearly marked as simulated.
            </span>
          </div>

          {validationError && (
            <div role="alert" className="rounded-xl bg-error/10 border border-error/30 px-4 py-2.5 text-xs font-semibold text-error">
              {validationError}
            </div>
          )}

          {/* Merchant / Buyer / Status / Payment Summary Grid */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 text-xs">
            <div className="rounded-xl bg-surface-container-low border border-outline-variant p-4 space-y-1.5">
              <p className="text-[10px] font-bold uppercase tracking-wider text-outline">Merchant &amp; Buyer</p>
              <p className="font-bold text-on-surface text-sm">{order.storeName}</p>
              <p className="text-on-surface-variant">
                {order.storeAddress || 'Store address on file'}
                {order.storePincode ? ` (${order.storePincode})` : ''}
              </p>
              <div className="pt-2 border-t border-outline-variant/60 space-y-1">
                <p className="text-on-surface">
                  Buyer: <strong>{order.buyerDisplayName}</strong>
                </p>
                <p className="text-[11px] font-mono text-on-surface-variant">Buyer ID: {order.buyerId}</p>
                {order.buyerContactHint && (
                  <p className="text-[11px] text-on-surface-variant">Contact: {order.buyerContactHint}</p>
                )}
                {order.addressSnapshot?.line1 && (
                  <p className="text-[11px] text-on-surface-variant">
                    Delivery Address: {order.addressSnapshot.line1}
                    {order.addressSnapshot.city ? `, ${order.addressSnapshot.city}` : ''}
                    {order.addressSnapshot.pincode ? ` - ${order.addressSnapshot.pincode}` : ''}
                  </p>
                )}
              </div>
            </div>

            <div className="rounded-xl bg-surface-container-low border border-outline-variant p-4 space-y-1.5">
              <p className="text-[10px] font-bold uppercase tracking-wider text-outline">
                Payment &amp; Demo Approval Statuses
              </p>
              <p>
                Actual Payment Status:{' '}
                <strong
                  data-testid="review-payment-status"
                  className={
                    order.paymentStatus === 'COMPLETED'
                      ? 'text-emerald-700 dark:text-emerald-300'
                      : 'text-amber-800 dark:text-amber-300'
                  }
                >
                  {order.paymentStatus}
                </strong>
              </p>
              <p>
                Demo Payment Approval:{' '}
                <strong
                  data-testid="review-demo-payment-status"
                  className={
                    order.isDemoPaymentApproved
                      ? 'text-indigo-700 dark:text-indigo-300'
                      : effectiveDemoStatus === 'DEMO_PAYMENT_REJECTED' || effectiveDemoStatus === 'DEMO_PAYMENT_REVERSED'
                        ? 'text-error'
                        : 'text-on-surface-variant'
                  }
                >
                  {order.isDemoPaymentApproved
                    ? 'DEMO PAYMENT APPROVED — NO REAL TRANSACTION'
                    : demoStatusBadgeLabel}
                </strong>
              </p>
              {order.effectiveDemoPaymentMethod && (
                <p>
                  Demo Payment Method:{' '}
                  <strong data-testid="review-demo-payment-method">
                    {order.effectiveDemoPaymentMethod === 'DEMO_CASH' ? 'Demo Cash Collected' : 'Demo UPI Confirmed'}
                  </strong>
                  {order.demoPaymentAmountMinor !== null && order.demoPaymentAmountMinor !== undefined
                    ? ` · ${fmtInr(order.demoPaymentAmountMinor, order.paymentCurrency)}`
                    : ''}
                </p>
              )}
              <p>
                Fulfilment Approval Status:{' '}
                <strong data-testid="review-fulfilment-payment-approval-status">
                  {order.fulfilmentApprovalStatus}
                </strong>
              </p>
              {order.isDemoPaymentApproved && (order.demoPaymentApproval || order.demoPaymentReason) && (
                <div
                  data-testid="review-demo-payment-evidence"
                  className="rounded-lg bg-indigo-500/10 border border-indigo-500/30 p-2.5 text-[11px] text-indigo-900 dark:text-indigo-200 space-y-0.5"
                >
                  <p className="font-bold">
                    {demoStatusBadgeLabel} ({order.demoPaymentApproval?.approvalMode || 'DEMO_MANUAL'})
                  </p>
                  <p>Reason: {order.demoPaymentReason || order.demoPaymentApproval?.reason}</p>
                  <p>
                    By:{' '}
                    {order.demoPaymentRecordedByEmail ||
                      order.demoPaymentApproval?.approvedByEmail ||
                      order.demoPaymentApproval?.approvedByName ||
                      order.demoPaymentApproval?.approvedByAdminId ||
                      'Admin'}{' '}
                    · {fmtTs(order.demoPaymentRecordedAt || order.demoPaymentApproval?.approvedAt)}
                  </p>
                </div>
              )}
              <p>
                Payment Provider:{' '}
                <strong>
                  {order.paymentProvider || (order.paymentMethod === 'UPI' ? 'RAZORPAY' : 'COD')}
                  {order.paymentProviderEnv ? ` (${order.paymentProviderEnv})` : ''}
                </strong>
              </p>
              <p>
                Method &amp; Currency:{' '}
                <strong data-testid="review-payment-method-currency">
                  {order.capturedPaymentMethod || order.paymentMethod} · {order.paymentCurrency}
                </strong>
              </p>
              <p className="break-all">
                Razorpay Payment ID:{' '}
                <strong data-testid="review-razorpay-payment-id" className="font-mono">
                  {order.razorpayPaymentId || 'Not yet captured'}
                </strong>
              </p>
              {order.razorpayOrderId && (
                <p className="break-all text-[11px] text-on-surface-variant">
                  Razorpay Order ID: <span className="font-mono">{order.razorpayOrderId}</span>
                </p>
              )}
              <p>
                Verified Timestamp:{' '}
                <strong data-testid="review-payment-verified-at">{fmtTs(order.paymentVerifiedAt)}</strong>
              </p>
              {order.paymentDueAt && order.paymentStatus === 'PENDING' && !order.isDemoPaymentApproved && (
                <p className="text-amber-800 dark:text-amber-300 font-semibold">
                  Payment Deadline: {fmtTs(order.paymentDueAt)}
                </p>
              )}
            </div>

            <div className="rounded-xl bg-surface-container-low border border-outline-variant p-4 space-y-1.5">
              <p className="text-[10px] font-bold uppercase tracking-wider text-outline">
                Fulfilment &amp; Reservation State
              </p>
              <p>
                Fulfilment Option: <strong data-testid="review-fulfilment-option">{order.fulfilmentOptionLabel}</strong>
              </p>
              <p>
                Current Order Status: <strong data-testid="review-order-status">{order.orderStatus}</strong>
              </p>
              <p>
                Approval Status:{' '}
                <strong data-testid="review-approval-status">{order.fulfilmentApprovalStatus}</strong>
              </p>
              <p>
                Fulfilment Stage: <strong data-testid="review-fulfilment-stage">{order.fulfilmentStage}</strong>
              </p>
              <p>
                Inventory Reservation:{' '}
                <strong data-testid="review-reservation-status">
                  {order.reservationStatus}
                </strong>{' '}
                (Reserved: {order.reservedUnits}, Released: {order.releasedUnits}, Consumed: {order.consumedUnits})
              </p>
              {order.lateCaptureReconciliationRequired && (
                <p className="text-error font-bold">
                  Flagged: Late capture arrived after expiry — requires refund/reconciliation.
                </p>
              )}
              {order.deliveryReference && (
                <p className="text-[11px] font-mono text-on-surface-variant">
                  Demo Delivery Ref: {order.deliveryReference} ({order.deliveryStatus})
                </p>
              )}
            </div>
          </div>

          {/* Order Items & Financial Breakdown */}
          <div className="rounded-xl border border-outline-variant overflow-hidden">
            <div className="px-4 py-3 bg-surface-container-low border-b border-outline-variant flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-bold text-on-surface">
                Order Items ({order.itemCount} line{order.itemCount === 1 ? '' : 's'} · {order.totalUnits} unit
                {order.totalUnits === 1 ? '' : 's'})
              </h3>
              <span className="text-xs text-on-surface-variant">Placed: {fmtTs(order.placedAt)}</span>
            </div>
            {order.items.length === 0 ? (
              <p className="p-4 text-xs text-on-surface-variant">No line items returned.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left text-[10px] uppercase tracking-wider text-outline border-b border-outline-variant bg-surface-container-lowest">
                      <th className="py-2.5 px-4">#</th>
                      <th className="py-2.5 px-4">Item</th>
                      <th className="py-2.5 px-4 text-right">Qty</th>
                      <th className="py-2.5 px-4 text-right">Unit Price</th>
                      <th className="py-2.5 px-4 text-right">Line Total</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-outline-variant/40">
                    {order.items.map((item) => (
                      <tr key={item.id}>
                        <td className="py-2.5 px-4 text-on-surface-variant">{item.lineNumber}</td>
                        <td className="py-2.5 px-4 font-semibold text-on-surface">{item.title}</td>
                        <td className="py-2.5 px-4 text-right tabular-nums">{item.quantity}</td>
                        <td className="py-2.5 px-4 text-right tabular-nums">
                          {fmtInr(item.unitPriceMinor, order.paymentCurrency)}
                        </td>
                        <td className="py-2.5 px-4 text-right font-semibold tabular-nums">
                          {fmtInr(item.lineTotalMinor, order.paymentCurrency)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <div className="px-4 py-3 bg-surface-container-low border-t border-outline-variant flex flex-col items-end gap-1 text-xs tabular-nums">
              <p>
                Item Subtotal:{' '}
                <strong data-testid="review-subtotal-minor">
                  {fmtInr(order.subtotalMinor, order.paymentCurrency)}
                </strong>
              </p>
              <p>
                Configured Fulfilment Charge ({order.fulfilmentOptionLabel}):{' '}
                <strong data-testid="review-delivery-fee">
                  {order.deliveryFeeStatus === 'CONFIGURED'
                    ? fmtInr(order.deliveryFeeMinor, order.paymentCurrency)
                    : 'UNCONFIGURED'}
                </strong>
              </p>
              <p className="text-sm font-bold text-on-surface pt-1 border-t border-outline-variant/60">
                Total Payable:{' '}
                <span data-testid="review-total-payable">{fmtInr(order.totalMinor, order.paymentCurrency)}</span>
              </p>
            </div>
          </div>

          {/* Refunds & Rejection History (Never claims pending/failed refund succeeded) */}
          {(order.fulfilmentRejectionReason || order.refunds.length > 0) && (
            <div className="rounded-xl bg-error/5 border border-error/25 p-4 flex flex-col gap-2 text-xs">
              <h3 className="text-sm font-bold text-on-surface">Rejection &amp; Refund Details</h3>
              {order.fulfilmentRejectionReason && (
                <p className="text-on-surface">
                  Rejection Reason: <strong>{order.fulfilmentRejectionReason}</strong> (Rejected at{' '}
                  {fmtTs(order.fulfilmentRejectedAt)})
                </p>
              )}
              {order.refunds.map((rf) => (
                <div
                  key={rf.id}
                  className="rounded-lg bg-surface-container-lowest border border-outline-variant p-3 flex flex-wrap items-center justify-between gap-2"
                >
                  <div className="space-y-0.5">
                    <p className="font-semibold text-on-surface">
                      Refund Amount: {fmtInr(rf.amountMinor, rf.currency)} · Status:{' '}
                      <span data-testid="review-refund-status" className="font-bold">
                        {rf.refundStatus}
                      </span>
                    </p>
                    <p className="text-[11px] text-on-surface-variant">
                      {rf.razorpayRefundId ? `Razorpay Refund ID: ${rf.razorpayRefundId} · ` : ''}
                      Reason: {rf.reason}
                    </p>
                    {rf.refundStatus === 'PENDING' && (
                      <p className="text-[11px] font-semibold text-amber-800 dark:text-amber-300">
                        Refund initiated and awaiting Razorpay completion confirmation (not yet marked PROCESSED).
                      </p>
                    )}
                    {rf.failureReason && (
                      <p className="text-[11px] font-semibold text-error">Failure note: {rf.failureReason}</p>
                    )}
                  </div>
                  <span className="text-[11px] text-on-surface-variant">
                    {rf.processedAt ? `Processed ${fmtTs(rf.processedAt)}` : `Created ${fmtTs(rf.createdAt)}`}
                  </span>
                </div>
              ))}
            </div>
          )}

          {/* Isolated Capstone Demo Payment Controls Panel (strictly non-monetary, separates actual paymentStatus) */}
          {order.paymentStatus !== 'COMPLETED' &&
            (order.orderStatus === 'ACCEPTED' || Boolean(order.isDemoPaymentApproved)) && (
              <div
                data-testid="admin-demo-payment-panel"
                className="rounded-xl bg-indigo-500/5 border border-indigo-500/30 p-4 flex flex-col gap-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-bold text-on-surface">
                        Demo Payment Controls (Capstone Demo Only)
                      </h3>
                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-500/15 text-indigo-800 dark:text-indigo-200 border border-indigo-500/30">
                        {demoPaymentModeEnabled ? 'Server Demo Mode ENABLED' : 'Server Demo Mode DISABLED'}
                      </span>
                    </div>
                    <p className="text-xs text-on-surface-variant mt-1">
                      Record Demo Cash Collected or Demo UPI Payment Confirmed without touching Razorpay records. Actual
                      Payment Status remains <strong>{order.paymentStatus}</strong>, and Admin must still approve
                      fulfilment separately.
                    </p>
                    {!order.isDemoPaymentApproved && !order.canApproveDemoPayment && order.demoPaymentBlockedReason && (
                      <p
                        data-testid="admin-demo-payment-blocked-reason"
                        className="text-xs font-semibold text-amber-800 dark:text-amber-300 mt-1"
                      >
                        {order.demoPaymentBlockedReason}
                      </p>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {!order.isDemoPaymentApproved && onConfirmDemoCash && (
                      <button
                        type="button"
                        disabled={!order.canConfirmDemoCash || mutating}
                        data-testid={`admin-demo-cash-btn-${order.orderId}`}
                        onClick={() => {
                          setDemoActionMode((m) => (m === 'DEMO_CASH' ? null : 'DEMO_CASH'));
                          setConfirmApproveOpen(false);
                          setRejectOpen(false);
                          setCancelOpen(false);
                          setValidationError(null);
                        }}
                        className="px-3.5 py-2 rounded-lg bg-emerald-700 text-white text-xs font-bold hover:opacity-95 disabled:opacity-40"
                      >
                        Demo Cash Collected
                      </button>
                    )}
                    {!order.isDemoPaymentApproved && onConfirmDemoUpi && (
                      <button
                        type="button"
                        disabled={!order.canConfirmDemoUpi || mutating}
                        data-testid={`admin-demo-upi-btn-${order.orderId}`}
                        onClick={() => {
                          setDemoActionMode((m) => (m === 'DEMO_UPI' ? null : 'DEMO_UPI'));
                          setConfirmApproveOpen(false);
                          setRejectOpen(false);
                          setCancelOpen(false);
                          setValidationError(null);
                        }}
                        className="px-3.5 py-2 rounded-lg bg-indigo-600 text-white text-xs font-bold hover:opacity-95 disabled:opacity-40"
                      >
                        Demo UPI Payment Confirmed
                      </button>
                    )}
                    {!order.isDemoPaymentApproved && onApproveDemoPayment && (
                      <button
                        type="button"
                        disabled={!order.canApproveDemoPayment || mutating}
                        data-testid={`admin-demo-payment-open-btn-${order.orderId}`}
                        onClick={() => {
                          setDemoActionMode((m) => (m === 'LEGACY' ? null : 'LEGACY'));
                          setConfirmApproveOpen(false);
                          setRejectOpen(false);
                          setCancelOpen(false);
                          setValidationError(null);
                        }}
                        className="px-3.5 py-2 rounded-lg bg-surface-container border border-indigo-500/40 text-indigo-800 dark:text-indigo-200 text-xs font-bold hover:bg-indigo-500/10 disabled:opacity-40"
                      >
                        Approve Demo Payment
                      </button>
                    )}
                    {order.canReverseDemoPayment && onReverseDemoPayment && (
                      <button
                        type="button"
                        disabled={mutating}
                        data-testid={`admin-demo-payment-reverse-btn-${order.orderId}`}
                        onClick={() => {
                          setDemoActionMode((m) => (m === 'REVERSE' ? null : 'REVERSE'));
                          setConfirmApproveOpen(false);
                          setRejectOpen(false);
                          setCancelOpen(false);
                          setValidationError(null);
                        }}
                        className="px-3.5 py-2 rounded-lg bg-amber-600 text-white text-xs font-bold hover:opacity-95 disabled:opacity-40"
                      >
                        Reverse Demo Payment
                      </button>
                    )}
                    {order.canRejectDemoPayment && onRejectDemoPayment && (
                      <button
                        type="button"
                        disabled={mutating}
                        data-testid={`admin-demo-payment-reject-btn-${order.orderId}`}
                        onClick={() => {
                          setDemoActionMode((m) => (m === 'REJECT_DEMO' ? null : 'REJECT_DEMO'));
                          setConfirmApproveOpen(false);
                          setRejectOpen(false);
                          setCancelOpen(false);
                          setValidationError(null);
                        }}
                        className="px-3.5 py-2 rounded-lg bg-error text-on-error text-xs font-bold hover:opacity-95 disabled:opacity-40"
                      >
                        Reject Demo Payment
                      </button>
                    )}
                  </div>
                </div>

                {demoActionMode && (
                  <div
                    data-testid="admin-demo-payment-confirm-box"
                    className="rounded-lg bg-surface-container-lowest border border-indigo-500/40 p-3.5 flex flex-col gap-2.5 text-xs"
                  >
                    <p
                      data-testid="admin-demo-payment-confirmation-statement"
                      className="font-bold text-indigo-900 dark:text-indigo-200"
                    >
                      This is a demonstration-only payment approval. No real payment has been received, and no money has been collected or transferred.
                    </p>
                    {(demoActionMode === 'DEMO_CASH' || demoActionMode === 'DEMO_UPI') && (
                      <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                        <label className="text-xs font-semibold text-on-surface-variant shrink-0">
                          Simulated Amount (INR):
                        </label>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          value={demoAmountRupees}
                          onChange={(e) => setDemoAmountRupees(e.target.value)}
                          data-testid={`admin-demo-payment-amount-${order.orderId}`}
                          className="w-40 px-3 py-1.5 rounded-lg bg-surface-container-low border border-outline-variant text-xs text-on-surface outline-none tabular-nums"
                        />
                        <span className="text-[11px] text-on-surface-variant">
                          Order Total: {fmtInr(order.totalMinor, order.paymentCurrency)}
                        </span>
                      </div>
                    )}
                    <input
                      type="text"
                      value={demoReason}
                      onChange={(e) => setDemoReason(e.target.value)}
                      placeholder={
                        demoActionMode === 'REVERSE'
                          ? 'Mandatory reversal reason (e.g. Marked on wrong order during demo)...'
                          : demoActionMode === 'REJECT_DEMO'
                            ? 'Mandatory rejection reason (e.g. Demo payment cancelled / cash not paid)...'
                            : 'Mandatory demo audit reason (min 3 chars, e.g. Capstone demo cash/UPI walkthrough)...'
                      }
                      data-testid={`admin-demo-payment-reason-${order.orderId}`}
                      className="px-3 py-2 rounded-lg bg-surface-container-low border border-outline-variant text-xs text-on-surface outline-none"
                    />
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={mutating}
                        data-testid={`admin-demo-payment-confirm-${order.orderId}`}
                        onClick={() => void handleSubmitDemoAction()}
                        className={`px-4 py-2 rounded-lg text-white text-xs font-bold disabled:opacity-50 ${
                          demoActionMode === 'REJECT_DEMO'
                            ? 'bg-error'
                            : demoActionMode === 'REVERSE'
                              ? 'bg-amber-600'
                              : demoActionMode === 'DEMO_CASH'
                                ? 'bg-emerald-700'
                                : 'bg-indigo-600'
                        }`}
                      >
                        {mutating
                          ? 'Saving Demo Payment Event…'
                          : demoActionMode === 'DEMO_CASH'
                            ? 'Confirm Demo Cash Collected'
                            : demoActionMode === 'DEMO_UPI'
                              ? 'Confirm Demo UPI Payment'
                              : demoActionMode === 'REVERSE'
                                ? 'Confirm Reverse Demo Payment'
                                : demoActionMode === 'REJECT_DEMO'
                                  ? 'Confirm Reject Demo Payment'
                                  : 'Confirm Demo Payment Approval'}
                      </button>
                      <button
                        type="button"
                        disabled={mutating}
                        onClick={() => setDemoActionMode(null)}
                        className="px-3 py-2 rounded-lg bg-surface-container border border-outline-variant text-xs font-semibold text-on-surface"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

          {/* Decision Controls with Mandatory Confirmation & Strict Backend Eligibility Display */}
          <div className="rounded-xl bg-surface-container-low border border-outline-variant p-4 flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-bold text-on-surface">Admin Fulfilment Decision</h3>
                {!order.canApprove && order.approveBlockedReason && (
                  <p data-testid="admin-approve-blocked-reason" className="text-xs text-on-surface-variant mt-0.5">
                    {order.approveBlockedReason}
                  </p>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={!order.canApprove || mutating}
                  data-testid={`admin-approve-fulfilment-${order.orderId}`}
                  onClick={() => {
                    setConfirmApproveOpen((v) => !v);
                    setRejectOpen(false);
                    setValidationError(null);
                  }}
                  className="px-4 py-2 rounded-lg bg-emerald-600 text-white text-xs font-bold hover:opacity-95 disabled:opacity-40 inline-flex items-center gap-1.5"
                >
                  <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
                  <span>Approve for Fulfilment</span>
                </button>
                {isRejectEligible && (
                  <button
                    type="button"
                    disabled={mutating}
                    data-testid={`admin-reject-fulfilment-${order.orderId}`}
                    onClick={() => {
                      setRejectOpen((v) => !v);
                      setConfirmApproveOpen(false);
                      setValidationError(null);
                    }}
                    className="px-4 py-2 rounded-lg bg-error text-on-error text-xs font-bold hover:opacity-95 disabled:opacity-40 inline-flex items-center gap-1.5"
                  >
                    <XCircle className="w-4 h-4" aria-hidden="true" />
                    <span>{isDemoOrder ? 'Reject Fulfilment (Demo)' : 'Reject &amp; Refund'}</span>
                  </button>
                )}
              </div>
            </div>

            {confirmApproveOpen && order.canApprove && (
              <div
                data-testid="admin-approve-confirm-box"
                className="rounded-lg bg-emerald-500/10 border border-emerald-500/30 p-3.5 flex flex-col gap-2.5 text-xs"
              >
                <p className="font-bold text-on-surface">
                  Confirm approving order #{order.orderId.slice(0, 8)} for store fulfilment?
                </p>
                <p className="text-on-surface-variant">
                  {isDemoOrder ? (
                    <>
                      <strong>DEMO PAYMENT APPROVED — NO REAL TRANSACTION</strong> (Actual Payment Status remains{' '}
                      <strong>{order.paymentStatus}</strong>). Mode <strong>{order.fulfilmentOptionLabel}</strong> and{' '}
                      {order.reservedUnits} reserved unit(s) verified. Approving unlocks Seller packing.
                    </>
                  ) : (
                    <>
                      Captured amount <strong>{fmtInr(order.totalMinor, order.paymentCurrency)}</strong> via Razorpay (
                      <span className="font-mono">{order.razorpayPaymentId}</span>), mode{' '}
                      <strong>{order.fulfilmentOptionLabel}</strong>, and {order.reservedUnits} reserved unit(s)
                      verified. Approving notifies Seller and Buyer and unlocks Seller packing.
                    </>
                  )}
                </p>
                <input
                  type="text"
                  value={approveNote}
                  onChange={(e) => setApproveNote(e.target.value)}
                  placeholder="Optional admin approval verification note..."
                  className="px-3 py-2 rounded-lg bg-surface-container-lowest border border-outline-variant text-xs text-on-surface outline-none"
                />
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={mutating}
                    data-testid={`admin-confirm-approve-${order.orderId}`}
                    onClick={() => void handleConfirmApprove()}
                    className="px-4 py-2 rounded-lg bg-emerald-600 text-white text-xs font-bold disabled:opacity-50"
                  >
                    {mutating ? 'Approving…' : 'Confirm Approve for Fulfilment'}
                  </button>
                  <button
                    type="button"
                    disabled={mutating}
                    onClick={() => setConfirmApproveOpen(false)}
                    className="px-3 py-2 rounded-lg bg-surface-container border border-outline-variant text-xs font-semibold text-on-surface"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {rejectOpen && isRejectEligible && (
              <div className="rounded-lg bg-error/5 border border-error/25 p-3.5 flex flex-col gap-2 text-xs">
                <p className="font-bold text-on-surface">
                  {isDemoOrder
                    ? 'Provide a mandatory reason to reject this demo-approved order and release reserved inventory (no real money refund will be triggered):'
                    : 'Provide a mandatory reason to reject this paid order, initiate refund, and release reserved inventory:'}
                </p>
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="text"
                    value={rejectReason}
                    onChange={(e) => setRejectReason(e.target.value)}
                    placeholder="Mandatory rejection reason (e.g. Store stock discrepancy)..."
                    data-testid={`admin-reject-reason-${order.orderId}`}
                    className="flex-1 px-3 py-2 rounded-lg bg-surface-container-lowest border border-outline-variant text-xs text-on-surface outline-none"
                  />
                  <button
                    type="button"
                    disabled={mutating}
                    data-testid={`admin-reject-confirm-${order.orderId}`}
                    onClick={() => void handleConfirmReject()}
                    className="px-4 py-2 rounded-lg bg-error text-on-error text-xs font-bold disabled:opacity-50"
                  >
                    {isDemoOrder ? 'Confirm Reject Demo Order' : 'Confirm Reject & Trigger Refund'}
                  </button>
                </div>
              </div>
            )}

            {order.canCancelOrder && onCancelOrder && (
              <div className="pt-2 border-t border-outline-variant/60 flex flex-col gap-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-on-surface-variant">
                    Need to abort this order cleanly and release inventory reservations?
                  </span>
                  <button
                    type="button"
                    disabled={mutating}
                    data-testid={`admin-cancel-order-open-${order.orderId}`}
                    onClick={() => {
                      setCancelOpen((v) => !v);
                      setConfirmApproveOpen(false);
                      setRejectOpen(false);
                    }}
                    className="px-3 py-1.5 rounded-lg bg-error/10 text-error border border-error/30 text-xs font-bold hover:bg-error/15 disabled:opacity-40"
                  >
                    Admin Cancel Order
                  </button>
                </div>
                {cancelOpen && (
                  <div className="flex flex-col sm:flex-row gap-2">
                    <input
                      type="text"
                      value={cancelReason}
                      onChange={(e) => setCancelReason(e.target.value)}
                      placeholder="Mandatory cancellation reason (min 3 chars)..."
                      data-testid={`admin-cancel-order-reason-${order.orderId}`}
                      className="flex-1 px-3 py-2 rounded-lg bg-surface-container-lowest border border-outline-variant text-xs text-on-surface outline-none"
                    />
                    <button
                      type="button"
                      disabled={mutating}
                      data-testid={`admin-cancel-order-confirm-${order.orderId}`}
                      onClick={() => void handleConfirmCancelOrder()}
                      className="px-4 py-2 rounded-lg bg-error text-on-error text-xs font-bold disabled:opacity-50"
                    >
                      Confirm Cancel Order
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Admin Delivery Operations OR Store Pickup Counter Controls */}
          {order.fulfilmentApprovalStatus === 'APPROVED' && (
            <div
              data-testid="admin-delivery-ops-panel"
              className="rounded-xl bg-surface-container-low border border-outline-variant p-4 flex flex-col gap-3 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {order.fulfilmentOption === 'STORE_PICKUP' ? (
                    <PackageCheck className="w-4 h-4 text-primary" aria-hidden="true" />
                  ) : (
                    <Truck className="w-4 h-4 text-primary" aria-hidden="true" />
                  )}
                  <h3 className="text-sm font-bold text-on-surface">
                    {order.fulfilmentOption === 'STORE_PICKUP'
                      ? 'Store Pickup Counter Collection Control'
                      : 'Admin Demo Delivery Operations'}
                  </h3>
                  {order.fulfilmentOption !== 'STORE_PICKUP' && (
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-500/15 text-indigo-800 dark:text-indigo-200 border border-indigo-500/30">
                      DEMO SIMULATION
                    </span>
                  )}
                </div>
                {order.deliveryReference && (
                  <span className="font-mono text-[11px] font-bold text-on-surface-variant">
                    Ref: {order.deliveryReference} · {order.deliveryStatus}
                  </span>
                )}
              </div>

              {order.fulfilmentOption === 'STORE_PICKUP' ? (
                <div className="flex flex-col gap-2.5">
                  <p className="text-on-surface-variant">
                    Store Pickup orders skip delivery partner dispatch and never create{' '}
                    <span className="font-mono">delivery_simulations</span> rows.
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      value={pickupNote}
                      onChange={(e) => setPickupNote(e.target.value)}
                      placeholder="Optional counter note..."
                      className="flex-1 min-w-[200px] px-3 py-1.5 rounded-lg bg-surface-container-lowest border border-outline-variant text-xs text-on-surface outline-none"
                    />
                    {onPickupReady &&
                      (order.fulfilmentStage === 'APPROVED_FOR_PACKING' || order.fulfilmentStage === 'PACKING') && (
                        <button
                          type="button"
                          disabled={mutating}
                          data-testid={`admin-pickup-ready-${order.orderId}`}
                          onClick={() => void onPickupReady(order.orderId, pickupNote.trim() || undefined)}
                          className="px-3.5 py-2 rounded-lg bg-primary text-on-primary text-xs font-bold hover:opacity-95 disabled:opacity-40"
                        >
                          Mark Ready for Collection
                        </button>
                      )}
                    {onConfirmCollection && order.fulfilmentStage === 'READY_FOR_COLLECTION' && (
                      <button
                        type="button"
                        disabled={mutating}
                        data-testid={`admin-pickup-collected-${order.orderId}`}
                        onClick={() => void onConfirmCollection(order.orderId, pickupNote.trim() || undefined)}
                        className="px-3.5 py-2 rounded-lg bg-emerald-600 text-white text-xs font-bold hover:opacity-95 disabled:opacity-40"
                      >
                        Confirm Customer Collected
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <div className="flex flex-col gap-2.5">
                  {!order.deliveryId ? (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-on-surface-variant">
                        {order.canInitiateDelivery
                          ? 'Ready to assign a simulated StreetVerse delivery partner.'
                          : order.initiateDeliveryBlockedReason || 'Waiting for Seller packing or readiness.'}
                      </p>
                      {onInitiateDelivery && (
                        <button
                          type="button"
                          disabled={!order.canInitiateDelivery || mutating}
                          data-testid={`admin-initiate-delivery-${order.orderId}`}
                          onClick={() => void onInitiateDelivery(order.orderId, deliveryReason.trim() || undefined)}
                          className="px-4 py-2 rounded-lg bg-primary text-on-primary text-xs font-bold hover:opacity-95 disabled:opacity-40"
                        >
                          Initiate Demo Delivery
                        </button>
                      )}
                    </div>
                  ) : (
                    <>
                      <input
                        type="text"
                        value={deliveryReason}
                        onChange={(e) => setDeliveryReason(e.target.value)}
                        placeholder="Optional delivery note or mandatory exception/cancel reason..."
                        data-testid={`admin-delivery-action-reason-${order.orderId}`}
                        className="px-3 py-1.5 rounded-lg bg-surface-container-lowest border border-outline-variant text-xs text-on-surface outline-none"
                      />
                      {onDeliveryAction && order.deliveryStatus !== 'DELIVERED' && order.deliveryStatus !== 'CANCELLED' && (
                        <div className="flex flex-wrap gap-2">
                          {order.deliveryStatus === 'PARTNER_ASSIGNED' && (
                            <button
                              type="button"
                              disabled={mutating}
                              data-testid={`admin-delivery-pickup-${order.orderId}`}
                              onClick={() =>
                                void onDeliveryAction(order.deliveryId!, 'pickup', deliveryReason.trim() || undefined)
                              }
                              className="px-3 py-1.5 rounded-lg bg-blue-600 text-white font-bold disabled:opacity-40"
                            >
                              Mark Picked Up
                            </button>
                          )}
                          {(order.deliveryStatus === 'PARTNER_ASSIGNED' || order.deliveryStatus === 'PICKED_UP') && (
                            <button
                              type="button"
                              disabled={mutating}
                              data-testid={`admin-delivery-ofd-${order.orderId}`}
                              onClick={() =>
                                void onDeliveryAction(
                                  order.deliveryId!,
                                  'out-for-delivery',
                                  deliveryReason.trim() || undefined
                                )
                              }
                              className="px-3 py-1.5 rounded-lg bg-primary text-on-primary font-bold disabled:opacity-40"
                            >
                              Mark Out for Delivery
                            </button>
                          )}
                          {(order.deliveryStatus === 'PICKED_UP' || order.deliveryStatus === 'OUT_FOR_DELIVERY') && (
                            <button
                              type="button"
                              disabled={mutating}
                              data-testid={`admin-delivery-deliver-${order.orderId}`}
                              onClick={() =>
                                void onDeliveryAction(order.deliveryId!, 'deliver', deliveryReason.trim() || undefined)
                              }
                              className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white font-bold disabled:opacity-40"
                            >
                              Mark Delivered
                            </button>
                          )}
                          {order.deliveryStatus !== 'DELIVERY_EXCEPTION' && (
                            <button
                              type="button"
                              disabled={mutating}
                              onClick={() =>
                                void onDeliveryAction(
                                  order.deliveryId!,
                                  'exception',
                                  deliveryReason.trim() || 'Buyer unavailable at doorstep (demo exception)'
                                )
                              }
                              className="px-3 py-1.5 rounded-lg bg-amber-600 text-white font-bold disabled:opacity-40"
                            >
                              Flag Exception
                            </button>
                          )}
                          {order.deliveryStatus === 'DELIVERY_EXCEPTION' && (
                            <button
                              type="button"
                              disabled={mutating}
                              onClick={() =>
                                void onDeliveryAction(
                                  order.deliveryId!,
                                  'resolve',
                                  deliveryReason.trim() || 'Exception resolved during demo'
                                )
                              }
                              className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white font-bold disabled:opacity-40"
                            >
                              Resolve Exception
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={mutating}
                            onClick={() =>
                              void onDeliveryAction(
                                order.deliveryId!,
                                'cancel',
                                deliveryReason.trim() || 'Demo delivery cancelled by Admin'
                              )
                            }
                            className="px-3 py-1.5 rounded-lg bg-error text-on-error font-bold disabled:opacity-40"
                          >
                            Cancel Delivery
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Isolated Demo Payment Ledger vs Real Razorpay Attempts */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
            <div className="rounded-xl border border-indigo-500/30 bg-indigo-500/5 p-4 flex flex-col gap-2">
              <h3 className="text-sm font-bold text-on-surface">Demo Payment Events (Simulated Only)</h3>
              {!order.demoPaymentEvents || order.demoPaymentEvents.length === 0 ? (
                <p className="text-on-surface-variant">No simulated demo payment events recorded for this order.</p>
              ) : (
                <div className="divide-y divide-indigo-500/20">
                  {order.demoPaymentEvents.map((ev) => (
                    <div key={ev.id} className="py-2 flex flex-col gap-0.5">
                      <div className="flex items-center justify-between gap-2 font-semibold text-on-surface">
                        <span>
                          {ev.eventType} ({ev.demoPaymentMethod})
                        </span>
                        <span className="tabular-nums">{fmtInr(ev.amountMinor, ev.currency)}</span>
                      </div>
                      <p className="text-[11px] text-on-surface-variant">Reason: {ev.reason}</p>
                      <p className="text-[10px] text-outline">
                        {ev.recordedByEmail || ev.recordedByName || ev.recordedByAdminId} · {fmtTs(ev.createdAt)}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="rounded-xl border border-outline-variant bg-surface-container-low p-4 flex flex-col gap-2">
              <h3 className="text-sm font-bold text-on-surface">Real Provider Payment Attempts (Razorpay)</h3>
              {!order.paymentAttempts || order.paymentAttempts.length === 0 ? (
                <p className="text-on-surface-variant">
                  0 real Razorpay payment attempts recorded (demo actions never create provider transactions).
                </p>
              ) : (
                <div className="divide-y divide-outline-variant/50">
                  {order.paymentAttempts.map((pa) => (
                    <div key={pa.id} className="py-2 flex flex-col gap-0.5">
                      <div className="flex items-center justify-between gap-2 font-semibold text-on-surface">
                        <span>
                          {pa.provider} · {pa.status} ({pa.paymentMethod})
                        </span>
                        <span className="tabular-nums">{fmtInr(pa.amountMinor, pa.currency)}</span>
                      </div>
                      <p className="text-[11px] font-mono text-on-surface-variant break-all">
                        {pa.razorpayPaymentId || pa.razorpayOrderId || 'No provider reference'}
                      </p>
                      <p className="text-[10px] text-outline">{fmtTs(pa.createdAt)}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Delivery Events Timeline */}
          {order.deliveryEvents && order.deliveryEvents.length > 0 && (
            <div className="rounded-xl border border-outline-variant p-4 flex flex-col gap-2 text-xs">
              <h3 className="text-sm font-bold text-on-surface">Simulated Delivery Event History</h3>
              <div className="divide-y divide-outline-variant/50">
                {order.deliveryEvents.map((dev) => (
                  <div key={dev.id} className="py-2 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="font-semibold text-on-surface">
                        {dev.previousStatus ? `${dev.previousStatus} → ` : ''}
                        {dev.newStatus}
                      </p>
                      {dev.reason && <p className="text-[11px] text-on-surface-variant">{dev.reason}</p>}
                    </div>
                    <span className="text-[11px] text-outline">
                      {dev.actorType} · {fmtTs(dev.createdAt)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Audit Timeline */}
          {order.auditLogs.length > 0 && (
            <div className="rounded-xl border border-outline-variant p-4 flex flex-col gap-2 text-xs">
              <h3 className="text-sm font-bold text-on-surface">Fulfilment &amp; Approval Audit Trail</h3>
              <div className="divide-y divide-outline-variant/50">
                {order.auditLogs.map((log) => (
                  <div key={log.id} className="py-2 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="font-semibold text-on-surface">
                        {log.action} · {log.newStage}
                      </p>
                      {log.reason && <p className="text-[11px] text-on-surface-variant">{log.reason}</p>}
                    </div>
                    <span className="text-[11px] text-outline">
                      {log.actorType} · {fmtTs(log.createdAt)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
};
