import React, { useState } from 'react';
import {
  formatInrFromMinor,
  formatShortOrderId,
  SellerOrderSummaryRecord,
  validateSellerRejectionReason
} from '../../utils/sellerOrders';

export interface SellerOrderActionModalProps {
  mode: 'ACCEPT' | 'REJECT';
  order: SellerOrderSummaryRecord;
  storeBusinessName: string;
  submitting: boolean;
  errorMessage: string | null;
  onClose: () => void;
  onConfirmAccept: () => void;
  onConfirmReject: (reason: string) => void;
}

const REJECT_PRESETS = [
  'Item out of stock at store counter',
  'Store closing early or unable to pack now',
  'Delivery address outside serviceable area'
] as const;

export const SellerOrderActionModal: React.FC<SellerOrderActionModalProps> = ({
  mode,
  order,
  storeBusinessName,
  submitting,
  errorMessage,
  onClose,
  onConfirmAccept,
  onConfirmReject
}) => {
  const [reason, setReason] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;

    if (mode === 'ACCEPT') {
      onConfirmAccept();
      return;
    }

    const validationError = validateSellerRejectionReason(reason);
    if (validationError) {
      setLocalError(validationError);
      return;
    }
    setLocalError(null);
    onConfirmReject(reason.trim());
  };

  const displayError = localError || errorMessage;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="seller-order-action-modal-title"
    >
      <div className="w-full max-w-lg rounded-2xl bg-surface-container-lowest border border-surface-container shadow-2xl overflow-hidden">
        <div className="px-space-lg py-space-md border-b border-surface-container flex items-start justify-between gap-3">
          <div>
            <p className="text-[11px] font-bold uppercase tracking-wider text-primary">
              {storeBusinessName} · Order #{formatShortOrderId(order.id)}
            </p>
            <h3
              id="seller-order-action-modal-title"
              className="font-headline-sm text-headline-sm font-bold text-on-surface mt-0.5"
            >
              {mode === 'ACCEPT' ? 'Confirm Order Acceptance' : 'Reject Order & Release Stock'}
            </h3>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label="Close order action dialog"
            className="w-8 h-8 rounded-full bg-surface-container hover:bg-surface-container-high flex items-center justify-center text-on-surface-variant disabled:opacity-40 shrink-0"
          >
            <span className="material-symbols-outlined text-lg w-5 overflow-hidden text-center">close</span>
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-space-lg flex flex-col gap-space-md">
          <div className="rounded-xl bg-surface-container-low border border-surface-container p-space-sm text-xs flex flex-col gap-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-on-surface-variant">Order Subtotal</span>
              <span className="font-bold text-on-surface">{formatInrFromMinor(order.subtotalMinor)}</span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-on-surface-variant">Payment Method &amp; Status</span>
              <span className="font-semibold text-on-surface">
                {order.paymentMethod} · {order.paymentStatus}
              </span>
            </div>
          </div>

          {mode === 'ACCEPT' ? (
            <div className="rounded-xl bg-secondary/10 border border-secondary/25 p-space-md text-xs text-on-surface flex flex-col gap-1.5">
              <p className="font-bold text-secondary">Before Accepting This Order</p>
              <ul className="list-disc pl-4 space-y-1 text-on-surface-variant">
                <li>
                  Order status transitions from <strong className="text-on-surface">ORDER_PLACED (PENDING)</strong>{' '}
                  to <strong className="text-on-surface">MERCHANT_ACCEPTED (ACCEPTED)</strong>, and the Buyer receives an{' '}
                  <code className="font-mono">ORDER_ACCEPTED</code> notification.
                </li>
                <li>
                  Online stock reservations remain <strong className="text-on-surface">RESERVED / HELD</strong>;
                  accepting does not release online stock or modify physical shop stock.
                </li>
                <li>
                  Payment status remains <strong className="text-on-surface">PENDING</strong> (including COD orders)
                  until cash collection/payment workflows occur.
                </li>
              </ul>
            </div>
          ) : (
            <div className="flex flex-col gap-space-sm">
              <div className="rounded-xl bg-error/10 border border-error/25 p-space-sm text-xs text-on-surface">
                <p className="font-bold text-error">Rejection Impact</p>
                <p className="text-on-surface-variant mt-0.5">
                  Rejecting sets status to <strong className="text-on-surface">MERCHANT_REJECTED (REJECTED)</strong>,
                  atomically releases all held online stock reservations back to available online inventory, keeps payment{' '}
                  <strong className="text-on-surface">PENDING</strong>, and notifies the Buyer with your reason.
                </p>
              </div>

              <div className="flex flex-wrap gap-1.5">
                {REJECT_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    disabled={submitting}
                    onClick={() => {
                      setReason(preset);
                      setLocalError(null);
                    }}
                    className="px-2.5 py-1 rounded-full bg-surface-container-low hover:bg-surface-container border border-surface-container text-[11px] font-semibold text-on-surface-variant"
                  >
                    {preset}
                  </button>
                ))}
              </div>

              <div>
                <label
                  htmlFor="seller-reject-reason-input"
                  className="block text-xs font-bold text-on-surface mb-1"
                >
                  Mandatory Rejection Reason <span className="text-error">*</span>
                </label>
                <textarea
                  id="seller-reject-reason-input"
                  rows={3}
                  maxLength={500}
                  value={reason}
                  disabled={submitting}
                  onChange={(e) => {
                    setReason(e.target.value);
                    if (localError) setLocalError(null);
                  }}
                  placeholder="Explain clearly why the store cannot fulfil this order (minimum 3 characters)..."
                  className="w-full rounded-xl border border-surface-container bg-surface-container-lowest px-3 py-2 text-xs text-on-surface outline-none focus:ring-2 focus:ring-primary/40"
                />
                <p className="text-[11px] text-outline mt-1">
                  {reason.trim().length}/500 characters (visible in Buyer order details &amp; notification)
                </p>
              </div>
            </div>
          )}

          {displayError && (
            <div
              role="alert"
              className="rounded-xl bg-error/10 border border-error/30 px-3 py-2 text-xs font-semibold text-error"
            >
              {displayError}
            </div>
          )}

          <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2 pt-2 border-t border-surface-container">
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="px-4 py-2 rounded-xl bg-surface-container hover:bg-surface-container-high text-xs font-semibold text-on-surface disabled:opacity-40"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className={`px-4 py-2 rounded-xl text-xs font-bold disabled:opacity-50 inline-flex items-center justify-center gap-1.5 ${
                mode === 'ACCEPT'
                  ? 'bg-secondary text-on-secondary hover:opacity-95'
                  : 'bg-error text-on-error hover:opacity-95'
              }`}
            >
              <span className="material-symbols-outlined text-base w-4 overflow-hidden text-center shrink-0">
                {submitting ? 'progress_activity' : mode === 'ACCEPT' ? 'check_circle' : 'cancel'}
              </span>
              <span>
                {submitting
                  ? mode === 'ACCEPT'
                    ? 'Accepting Order...'
                    : 'Rejecting Order...'
                  : mode === 'ACCEPT'
                    ? 'Confirm Accept Order'
                    : 'Confirm Reject Order'}
              </span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
