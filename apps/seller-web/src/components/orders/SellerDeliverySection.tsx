import React from 'react';
import {
  buildSellerDeliveryTimeline,
  formatSellerFulfilmentOptionLabel,
  FulfilmentApprovalStatus,
  FulfilmentOption,
  FulfilmentStage,
  getSellerDeliveryStatusMeta,
  SellerDelivery,
  SellerPaymentStatus
} from '../../utils/sellerOrders';

export interface SellerDeliverySectionProps {
  orderStatus: string;
  paymentStatus?: SellerPaymentStatus;
  isDemoPaymentApproved?: boolean;
  fulfilmentOption?: FulfilmentOption;
  fulfilmentApprovalStatus?: FulfilmentApprovalStatus;
  fulfilmentStage?: FulfilmentStage;
  packingStartedAt?: string | null;
  readyForCollectionAt?: string | null;
  collectedAt?: string | null;
  delivery: SellerDelivery | null;
  loading: boolean;
  error: string | null;
  simulationEnabled: boolean;
  packingSubmitting?: boolean;
  readySubmitting: boolean;
  collectionSubmitting?: boolean;
  onStartPacking?: () => void;
  onMarkReadyForPickup: () => void;
  onConfirmCollection?: () => void;
  onRefresh: () => void;
}

function formatTs(value: string | null): string {
  if (!value) return '';
  return new Date(value).toLocaleString();
}

export const SellerDeliverySection: React.FC<SellerDeliverySectionProps> = ({
  orderStatus,
  paymentStatus = 'PENDING',
  isDemoPaymentApproved = false,
  fulfilmentOption = 'PRIORITY_DELIVERY',
  fulfilmentApprovalStatus = 'NOT_APPLICABLE',
  fulfilmentStage = 'PLACED',
  packingStartedAt,
  readyForCollectionAt,
  collectedAt,
  delivery,
  loading,
  error,
  simulationEnabled,
  packingSubmitting = false,
  readySubmitting,
  collectionSubmitting = false,
  onStartPacking,
  onMarkReadyForPickup,
  onConfirmCollection,
  onRefresh
}) => {
  const statusMeta = delivery ? getSellerDeliveryStatusMeta(delivery.status) : null;
  const timeline = buildSellerDeliveryTimeline(delivery);
  const isPickup = fulfilmentOption === 'STORE_PICKUP';
  const hasPaymentClearance = paymentStatus === 'COMPLETED' || Boolean(isDemoPaymentApproved);
  const paymentAndApprovalReady =
    orderStatus === 'ACCEPTED' &&
    hasPaymentClearance &&
    fulfilmentApprovalStatus === 'APPROVED';
  const canStartPacking = paymentAndApprovalReady && fulfilmentStage === 'APPROVED_FOR_PACKING';
  const canMarkReady = paymentAndApprovalReady && fulfilmentStage === 'PACKING';
  const canConfirmCollection =
    isPickup && paymentAndApprovalReady && fulfilmentStage === 'READY_FOR_COLLECTION';

  return (
    <div
      data-testid="seller-delivery-section"
      className="rounded-xl border border-outline-variant bg-surface-container-lowest p-space-md flex flex-col gap-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="w-8 h-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
            <span className="material-symbols-outlined text-lg">
              {isPickup ? 'storefront' : 'local_shipping'}
            </span>
          </span>
          <div>
            <h4 className="text-xs font-bold text-on-surface">
              {isPickup
                ? 'Store Counter Pickup Fulfilment'
                : `${formatSellerFulfilmentOptionLabel(fulfilmentOption)} Fulfilment`}
            </h4>
            <p className="text-xs text-on-surface-variant">
              {isPickup
                ? 'Customer collects directly from store counter — no courier dispatch created.'
                : 'Simulated third-party delivery — no real courier integration.'}
            </p>
          </div>
        </div>
        <span
          className={`px-2.5 py-0.5 rounded-full border text-[11px] font-bold ${
            isPickup
              ? 'bg-primary/10 border-primary/30 text-primary'
              : 'bg-red-500/10 border-red-500/30 text-red-700 dark:text-red-300'
          }`}
        >
          {isPickup ? 'STORE PICKUP' : 'DEMO SIMULATION'}
        </span>
      </div>

      {!isPickup && !simulationEnabled && (
        <p className="text-[11px] text-on-surface-variant bg-surface-container-low border border-surface-container rounded-lg p-space-sm">
          Delivery simulation is disabled by server configuration. No courier dispatch action is available.
        </p>
      )}

      {error && (
        <div className="rounded-lg bg-error/10 border border-error/25 px-space-sm py-2 text-[11px] text-error flex items-center justify-between gap-2">
          <span>{error}</span>
          <button
            type="button"
            onClick={onRefresh}
            className="px-2 py-1 rounded-md bg-surface-container text-on-surface font-semibold shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {/* Strict Pre-Fulfilment Payment + Admin Approval Gate */}
      {orderStatus === 'ACCEPTED' && !paymentAndApprovalReady && (
        <div
          data-testid="seller-fulfilment-locked-notice"
          className="rounded-lg bg-amber-500/10 border border-amber-500/30 p-space-sm text-[11px] text-amber-900 dark:text-amber-200 flex flex-col gap-2"
        >
          <p className="font-bold">
            Packing &amp; Dispatch Locked Until Payment &amp; Admin Approval
          </p>
          <p>
            {!hasPaymentClearance
              ? 'Step blocked: Buyer has not completed online payment yet.'
              : isDemoPaymentApproved && paymentStatus !== 'COMPLETED'
                ? 'Step blocked: Demo payment approved — awaiting Admin fulfilment approval before packing can start.'
                : 'Step blocked: Payment captured — awaiting Admin fulfilment approval before packing can start.'}
          </p>
          <div className="flex flex-wrap gap-2 pt-1">
            <button
              type="button"
              disabled
              data-testid="seller-start-packing-btn"
              className="px-3 py-1.5 rounded-lg bg-surface-container text-outline text-xs font-bold opacity-60 cursor-not-allowed"
            >
              Start Packing
            </button>
            <button
              type="button"
              disabled
              data-testid="seller-mark-ready"
              className="px-3 py-1.5 rounded-lg bg-surface-container text-outline text-xs font-bold opacity-60 cursor-not-allowed"
            >
              {isPickup ? 'Mark Ready for Customer Collection' : 'Mark Ready for Pickup'}
            </button>
          </div>
        </div>
      )}

      {/* Step A: Approved for Packing -> Start Packing */}
      {canStartPacking && onStartPacking && (
        <div className="rounded-lg bg-emerald-500/10 border border-emerald-500/30 p-space-sm flex flex-col gap-2">
          <p className="text-[11px] text-on-surface font-semibold">
            Admin approved this order for fulfilment. Start packing items now.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              data-testid="seller-start-packing-btn"
              onClick={onStartPacking}
              disabled={packingSubmitting}
              className="px-3.5 py-2 rounded-xl bg-primary text-on-primary text-xs font-bold disabled:opacity-50 inline-flex items-center gap-1.5"
            >
              <span className="material-symbols-outlined text-sm">inventory_2</span>
              {packingSubmitting ? 'Starting Packing…' : 'Start Packing'}
            </button>
            <button
              type="button"
              disabled
              data-testid="seller-mark-ready"
              className="px-3 py-2 rounded-xl bg-surface-container text-outline text-xs font-bold opacity-60 cursor-not-allowed"
            >
              {isPickup ? 'Mark Ready for Customer Collection' : 'Mark Ready for Pickup'}
            </button>
          </div>
        </div>
      )}

      {/* Step B: Packing Started -> Mark Ready for Pickup / Ready for Collection */}
      {canMarkReady && (isPickup || simulationEnabled) && !delivery && (
        <div className="flex flex-col gap-2">
          <p className="text-[11px] text-on-surface-variant leading-relaxed">
            {isPickup
              ? `Packing started (${formatTs(packingStartedAt || null)}). Mark ready once items are waiting at the counter for customer collection.`
              : `Packing started (${formatTs(packingStartedAt || null)}). Mark ready once packed to create a simulated ${formatSellerFulfilmentOptionLabel(fulfilmentOption)} dispatch with StreetVerse Demo Logistics.`}
          </p>
          <button
            type="button"
            data-testid="seller-mark-ready"
            onClick={onMarkReadyForPickup}
            disabled={readySubmitting}
            className="self-start px-3.5 py-2 rounded-xl bg-primary text-on-primary text-xs font-bold disabled:opacity-50 inline-flex items-center gap-1.5"
          >
            <span className="material-symbols-outlined text-sm">
              {isPickup ? 'storefront' : 'package_2'}
            </span>
            {readySubmitting
              ? 'Updating…'
              : isPickup
                ? 'Mark Ready for Customer Collection'
                : 'Mark Ready for Pickup'}
          </button>
        </div>
      )}

      {/* Step C (STORE_PICKUP only): Ready for Collection -> Confirm Customer Collection */}
      {canConfirmCollection && onConfirmCollection && (
        <div
          data-testid="seller-pickup-ready-panel"
          className="rounded-lg bg-emerald-500/10 border border-emerald-500/30 p-space-sm flex flex-col gap-2"
        >
          <p className="text-xs font-bold text-on-surface">
            Ready for Customer Collection (No Courier Created)
          </p>
          <p className="text-[11px] text-on-surface-variant">
            Marked ready at {formatTs(readyForCollectionAt || null)}. Confirm handover once the customer collects the order at the store.
          </p>
          <button
            type="button"
            data-testid="seller-confirm-collection-btn"
            onClick={onConfirmCollection}
            disabled={collectionSubmitting}
            className="self-start px-3.5 py-2 rounded-xl bg-secondary text-on-secondary text-xs font-bold disabled:opacity-50 inline-flex items-center gap-1.5"
          >
            <span className="material-symbols-outlined text-sm">how_to_reg</span>
            {collectionSubmitting ? 'Confirming…' : 'Confirm Customer Collection'}
          </button>
        </div>
      )}

      {isPickup && fulfilmentStage === 'COLLECTED' && (
        <div
          data-testid="seller-pickup-collected-panel"
          className="rounded-lg bg-emerald-500/10 border border-emerald-500/30 p-space-sm text-xs"
        >
          <p className="font-bold text-emerald-800 dark:text-emerald-300">
            Store Pickup Collected
          </p>
          <p className="text-[11px] text-on-surface-variant mt-0.5">
            Collected at {formatTs(collectedAt || null)}. Online stock reservation consumed cleanly.
          </p>
        </div>
      )}

      {delivery && (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
            <div className="rounded-lg bg-surface-container-low border border-outline-variant p-2.5">
              <p className="text-[11px] font-semibold text-on-surface-variant">Simulated partner</p>
              <p className="font-bold text-on-surface mt-0.5">{delivery.partnerName}</p>
              <p className="text-on-surface-variant mt-0.5">{delivery.serviceType} · Simulated</p>
            </div>
            <div className="rounded-lg bg-surface-container-low border border-outline-variant p-2.5">
              <p className="text-[11px] font-semibold text-on-surface-variant">Demo reference</p>
              <p className="font-mono font-bold text-on-surface mt-0.5">{delivery.partnerReference}</p>
              <div className="mt-1">
                <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-bold ${statusMeta?.badgeClass}`}>
                  <span className={`w-1.5 h-1.5 rounded-full ${statusMeta?.dotClass}`} />
                  {statusMeta?.label}
                </span>
              </div>
            </div>
          </div>

          {delivery.status === 'DELIVERY_EXCEPTION' && (
            <div className="rounded-lg bg-error/10 border border-error/25 p-2.5 text-xs text-error">
              <p className="font-bold">Delivery exception recorded</p>
              <p className="mt-0.5">{delivery.exceptionReason || 'Awaiting operations review.'}</p>
            </div>
          )}

          <div className="rounded-lg bg-surface-container-low border border-outline-variant p-2.5">
            <p className="text-xs font-semibold text-on-surface mb-2">Delivery progress</p>
            <ul className="flex flex-col gap-1.5">
              {timeline.map((step, idx) => (
                <li key={step.key} className="flex items-start gap-2 text-xs">
                  <span
                    className={`mt-0.5 w-5 h-5 rounded-full border flex items-center justify-center text-[11px] font-bold shrink-0 ${
                      step.state === 'complete'
                        ? 'bg-primary border-primary text-on-primary'
                        : step.state === 'current'
                          ? 'bg-primary/10 border-primary text-primary'
                          : 'bg-surface-container-lowest border-outline-variant text-on-surface-variant'
                    }`}
                  >
                    {step.state === 'complete' ? '✓' : idx + 1}
                  </span>
                  <div className="min-w-0">
                    <p className={`font-semibold ${step.state === 'pending' ? 'text-on-surface-variant' : 'text-on-surface'}`}>
                      {step.label}
                      {step.state === 'current' && (
                        <span className="ml-1.5 text-[11px] font-bold text-primary">Current</span>
                      )}
                    </p>
                    {step.timestamp && <p className="text-[11px] text-on-surface-variant">{formatTs(step.timestamp)}</p>}
                  </div>
                </li>
              ))}
            </ul>
          </div>

          <p className="text-xs text-on-surface-variant leading-relaxed">
            Pickup, out-for-delivery and delivery completion are controlled by Admin Delivery Operations.
            This demonstration never contacts a real courier.
          </p>
        </>
      )}

      <div className="flex items-center justify-end">
        <button
          type="button"
          data-testid="seller-delivery-refresh"
          onClick={onRefresh}
          disabled={loading}
          className="px-2.5 py-1 rounded-lg bg-surface-container text-[11px] font-semibold text-on-surface disabled:opacity-50"
        >
          {loading ? 'Refreshing…' : 'Refresh Delivery'}
        </button>
      </div>
    </div>
  );
};
