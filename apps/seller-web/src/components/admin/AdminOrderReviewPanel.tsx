import React, { useState } from 'react';
import { ArrowLeft, CheckCircle2, ShieldAlert, XCircle } from 'lucide-react';
import { AdminFulfilmentOrderDetail } from '../../utils/adminFulfilment';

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
  onReject
}) => {
  const [confirmApproveOpen, setConfirmApproveOpen] = useState(false);
  const [approveNote, setApproveNote] = useState('');
  const [demoConfirmOpen, setDemoConfirmOpen] = useState(false);
  const [demoReason, setDemoReason] = useState('');
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);

  const handleConfirmApprove = async () => {
    if (!order) return;
    setValidationError(null);
    const ok = await onApprove(order.orderId, approveNote.trim() || undefined);
    if (ok) {
      setConfirmApproveOpen(false);
      setApproveNote('');
    }
  };

  const handleConfirmDemoPayment = async () => {
    if (!order || !onApproveDemoPayment) return;
    const trimmed = demoReason.trim();
    if (trimmed.length < 3 || trimmed.length > 500) {
      setValidationError('Enter a mandatory demo payment approval reason (3-500 characters).');
      return;
    }
    setValidationError(null);
    const ok = await onApproveDemoPayment(order.orderId, trimmed);
    if (ok) {
      setDemoConfirmOpen(false);
      setDemoReason('');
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
            <h2 className="font-display text-lg font-bold text-on-surface">
              Order &amp; Payment Review {order ? `#${order.orderId.slice(0, 8)}` : ''}
            </h2>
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
              <strong>Payment Integrity Safeguard:</strong> Admin cannot mark unpaid orders as paid. Payment status is
              updated strictly through Razorpay verification or authenticated webhooks.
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
                      : 'text-on-surface-variant'
                  }
                >
                  {order.isDemoPaymentApproved
                    ? 'DEMO PAYMENT APPROVED — NO REAL TRANSACTION'
                    : 'Not Approved'}
                </strong>
              </p>
              <p>
                Fulfilment Approval Status:{' '}
                <strong data-testid="review-fulfilment-payment-approval-status">
                  {order.fulfilmentApprovalStatus}
                </strong>
              </p>
              {order.isDemoPaymentApproved && order.demoPaymentApproval && (
                <div
                  data-testid="review-demo-payment-evidence"
                  className="rounded-lg bg-indigo-500/10 border border-indigo-500/30 p-2.5 text-[11px] text-indigo-900 dark:text-indigo-200 space-y-0.5"
                >
                  <p className="font-bold">DEMO APPROVED ({order.demoPaymentApproval.approvalMode})</p>
                  <p>Reason: {order.demoPaymentApproval.reason}</p>
                  <p>
                    By: {order.demoPaymentApproval.approvedByEmail || order.demoPaymentApproval.approvedByName || order.demoPaymentApproval.approvedByAdminId} ·{' '}
                    {fmtTs(order.demoPaymentApproval.approvedAt)}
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

          {/* Isolated Capstone Demo Payment Approval Card (strictly non-monetary, separates actual paymentStatus) */}
          {!order.isDemoPaymentApproved &&
            order.paymentStatus !== 'COMPLETED' &&
            order.orderStatus === 'ACCEPTED' && (
              <div
                data-testid="admin-demo-payment-panel"
                className="rounded-xl bg-indigo-500/5 border border-indigo-500/30 p-4 flex flex-col gap-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-bold text-on-surface">
                        Demo Payment Approval (Capstone Demo Only)
                      </h3>
                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-500/15 text-indigo-800 dark:text-indigo-200 border border-indigo-500/30">
                        {demoPaymentModeEnabled ? 'Server Demo Mode ENABLED' : 'Server Demo Mode DISABLED'}
                      </span>
                    </div>
                    <p className="text-xs text-on-surface-variant mt-1">
                      Unlocks Admin fulfilment review without collecting real money. Actual Payment Status remains{' '}
                      <strong>PENDING</strong>, and Admin must still approve fulfilment separately.
                    </p>
                    {!order.canApproveDemoPayment && order.demoPaymentBlockedReason && (
                      <p
                        data-testid="admin-demo-payment-blocked-reason"
                        className="text-xs font-semibold text-amber-800 dark:text-amber-300 mt-1"
                      >
                        {order.demoPaymentBlockedReason}
                      </p>
                    )}
                  </div>

                  {onApproveDemoPayment && (
                    <button
                      type="button"
                      disabled={!order.canApproveDemoPayment || mutating}
                      data-testid={`admin-demo-payment-open-btn-${order.orderId}`}
                      onClick={() => {
                        setDemoConfirmOpen((v) => !v);
                        setConfirmApproveOpen(false);
                        setRejectOpen(false);
                        setValidationError(null);
                      }}
                      className="px-4 py-2 rounded-lg bg-indigo-600 text-white text-xs font-bold hover:opacity-95 disabled:opacity-40 shrink-0"
                    >
                      Approve Demo Payment
                    </button>
                  )}
                </div>

                {demoConfirmOpen && order.canApproveDemoPayment && onApproveDemoPayment && (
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
                    <input
                      type="text"
                      value={demoReason}
                      onChange={(e) => setDemoReason(e.target.value)}
                      placeholder="Mandatory demo approval reason (min 3 chars, e.g. Capstone demo walkthrough)..."
                      data-testid={`admin-demo-payment-reason-${order.orderId}`}
                      className="px-3 py-2 rounded-lg bg-surface-container-low border border-outline-variant text-xs text-on-surface outline-none"
                    />
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={mutating}
                        data-testid={`admin-demo-payment-confirm-${order.orderId}`}
                        onClick={() => void handleConfirmDemoPayment()}
                        className="px-4 py-2 rounded-lg bg-indigo-600 text-white text-xs font-bold disabled:opacity-50"
                      >
                        {mutating ? 'Recording Demo Approval…' : 'Confirm Demo Payment Approval'}
                      </button>
                      <button
                        type="button"
                        disabled={mutating}
                        onClick={() => setDemoConfirmOpen(false)}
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
          </div>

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
