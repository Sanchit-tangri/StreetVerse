import React from 'react';
import Link from 'next/link';
import { ArrowLeftRight } from 'lucide-react';

export interface BuyerStoreSwitchModalProps {
  open: boolean;
  currentStoreName: string;
  currentItemCount: number;
  targetStoreName: string;
  pendingItemTitle: string;
  replacing?: boolean;
  errorMessage?: string | null;
  onKeepExisting: () => void;
  onConfirmReplace: () => void;
}

export const BuyerStoreSwitchModal: React.FC<BuyerStoreSwitchModalProps> = ({
  open,
  currentStoreName,
  currentItemCount,
  targetStoreName,
  pendingItemTitle,
  replacing = false,
  errorMessage = null,
  onKeepExisting,
  onConfirmReplace
}) => {
  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="store-switch-title"
      className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[2px] p-4 flex items-center justify-center"
    >
      <div className="w-full max-w-md rounded-2xl bg-surface-container-lowest border border-outline-variant p-6 shadow-xl flex flex-col gap-4">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-tertiary-container text-on-tertiary-container flex items-center justify-center shrink-0">
            <ArrowLeftRight className="w-5 h-5" aria-hidden="true" />
          </div>
          <div>
            <h2 id="store-switch-title" className="font-display text-lg font-bold text-on-surface">
              Replace Existing Cart?
            </h2>
            <p className="text-sm text-on-surface-variant mt-1 leading-relaxed">
              Your cart can only hold groceries from one neighborhood store at a time.
            </p>
          </div>
        </div>

        <div className="rounded-xl bg-surface-container-low border border-outline-variant p-3.5 text-sm flex flex-col gap-1.5">
          <p className="text-on-surface-variant">
            <span className="font-semibold text-on-surface">Current cart:</span>{' '}
            {currentStoreName || 'Another store'}{' '}
            {currentItemCount > 0 ? `(${currentItemCount} ${currentItemCount === 1 ? 'item' : 'items'})` : ''}
          </p>
          <p className="text-on-surface-variant">
            <span className="font-semibold text-on-surface">Adding item:</span>{' '}
            {pendingItemTitle} from <span className="font-semibold text-on-surface">{targetStoreName}</span>
          </p>
        </div>

        {errorMessage && (
          <div
            role="alert"
            className="rounded-xl bg-error-container border border-error/30 px-3.5 py-2.5 text-sm text-on-error-container"
          >
            {errorMessage}
          </div>
        )}

        <div className="flex flex-col sm:flex-row gap-2 justify-end pt-1">
          <button
            type="button"
            disabled={replacing}
            onClick={onKeepExisting}
            className="min-h-[42px] px-4 py-2 rounded-xl bg-surface-container hover:bg-surface-container-high border border-outline-variant text-on-surface text-sm font-medium disabled:opacity-50"
          >
            Keep Existing Cart
          </button>
          <Link
            href="/cart"
            className="min-h-[42px] px-4 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-on-surface text-sm font-medium inline-flex items-center justify-center hover:bg-surface-container"
          >
            View Cart
          </Link>
          <button
            type="button"
            disabled={replacing}
            onClick={onConfirmReplace}
            className="min-h-[42px] px-4 py-2 rounded-xl bg-primary text-on-primary text-sm font-semibold hover:opacity-95 disabled:opacity-50"
          >
            {replacing ? 'Replacing...' : 'Replace Cart & Add'}
          </button>
        </div>
      </div>
    </div>
  );
};
