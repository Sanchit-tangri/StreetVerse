import React from 'react';
import {
  buildSellerDeliveryTimeline,
  getSellerDeliveryStatusMeta,
  SellerDelivery
} from '../../utils/sellerOrders';

export interface SellerDeliverySectionProps {
  orderStatus: string;
  delivery: SellerDelivery | null;
  loading: boolean;
  error: string | null;
  simulationEnabled: boolean;
  readySubmitting: boolean;
  onMarkReadyForPickup: () => void;
  onRefresh: () => void;
}

function formatTs(value: string | null): string {
  if (!value) return '';
  return new Date(value).toLocaleString();
}

export const SellerDeliverySection: React.FC<SellerDeliverySectionProps> = ({
  orderStatus,
  delivery,
  loading,
  error,
  simulationEnabled,
  readySubmitting,
  onMarkReadyForPickup,
  onRefresh
}) => {
  const statusMeta = delivery ? getSellerDeliveryStatusMeta(delivery.status) : null;
  const timeline = buildSellerDeliveryTimeline(delivery);

  return (
    <div
      data-testid="seller-delivery-section"
      className="rounded-xl border border-outline-variant bg-surface-container-lowest p-space-md flex flex-col gap-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="w-8 h-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
            <span className="material-symbols-outlined text-lg">local_shipping</span>
          </span>
          <div>
            <h4 className="text-xs font-bold text-on-surface">Delivery Fulfilment</h4>
            <p className="text-xs text-on-surface-variant">
              Simulated third-party delivery — no real courier integration.
            </p>
          </div>
        </div>
        <span className="px-2.5 py-0.5 rounded-full bg-red-500/10 border border-red-500/30 text-[11px] font-bold text-red-700 dark:text-red-300">
          DEMO SIMULATION
        </span>
      </div>

      {!simulationEnabled && (
        <p className="text-[11px] text-on-surface-variant bg-surface-container-low border border-surface-container rounded-lg p-space-sm">
          Delivery simulation is disabled by server configuration. No fulfilment action is available.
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

      {simulationEnabled && !delivery && (
        <div className="flex flex-col gap-2">
          {orderStatus === 'ACCEPTED' ? (
            <>
              <p className="text-[11px] text-on-surface-variant leading-relaxed">
                Mark this order ready once it is packed. The platform will create a demo delivery record and
                assign a simulated partner reference (for example <span className="font-mono">SV-DEMO-0001</span>).
                Only delivery operations can advance pickup and delivery statuses.
              </p>
              <button
                type="button"
                data-testid="seller-mark-ready"
                onClick={onMarkReadyForPickup}
                disabled={readySubmitting}
                className="self-start px-3.5 py-2 rounded-xl bg-primary text-on-primary text-xs font-bold disabled:opacity-50 inline-flex items-center gap-1.5"
              >
                <span className="material-symbols-outlined text-sm">package_2</span>
                {readySubmitting ? 'Marking ready…' : 'Mark Ready for Pickup'}
              </button>
            </>
          ) : (
            <p className="text-[11px] text-on-surface-variant">
              Delivery preparation is available after you accept the order.
            </p>
          )}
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
