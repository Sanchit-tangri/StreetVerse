import React from 'react';
import {
  buildDeliveryTimeline,
  BuyerDelivery,
  DeliveryTimelineStep,
  formatDeliveryTimestamp,
  getDeliveryStatusMeta
} from '../../utils/buyerDelivery';

export interface BuyerDeliveryCardProps {
  orderStatus: string;
  orderAcceptedAt: string | null;
  fulfilmentOption?: string | null;
  delivery: BuyerDelivery | null;
  simulationEnabled?: boolean;
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
}

function StepIcon({ state }: { state: DeliveryTimelineStep['state'] }) {
  if (state === 'complete') {
    return <span className="material-symbols-outlined text-[16px] text-white">check</span>;
  }
  if (state === 'exception') {
    return <span className="material-symbols-outlined text-[16px] text-white">priority_high</span>;
  }
  if (state === 'current') {
    return <span className="material-symbols-outlined text-[16px] text-primary">local_shipping</span>;
  }
  return <span className="w-1.5 h-1.5 rounded-full bg-outline" />;
}

function stepCircleClass(state: DeliveryTimelineStep['state']): string {
  switch (state) {
    case 'complete':
      return 'bg-primary border-primary';
    case 'current':
      return 'bg-primary/10 border-primary ring-4 ring-primary/10';
    case 'exception':
      return 'bg-red-600 border-red-600';
    default:
      return 'bg-surface-container-lowest border-outline-variant/50';
  }
}

const BuyerDeliveryCard: React.FC<BuyerDeliveryCardProps> = ({
  orderStatus,
  orderAcceptedAt,
  fulfilmentOption,
  delivery,
  simulationEnabled = true,
  loading,
  error,
  onRefresh
}) => {
  if (fulfilmentOption === 'STORE_PICKUP') {
    return null;
  }
  if (orderStatus !== 'ACCEPTED' && !delivery) {
    return null;
  }

  const statusMeta = delivery ? getDeliveryStatusMeta(delivery.status) : null;
  const steps = buildDeliveryTimeline({
    delivery,
    orderAcceptedAt,
    orderAccepted: orderStatus === 'ACCEPTED' || Boolean(orderAcceptedAt)
  });

  return (
    <section
      data-testid="buyer-delivery-card"
      className="rounded-2xl bg-surface-container-lowest border border-surface-container p-space-lg flex flex-col gap-space-md"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="w-9 h-9 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
              <span className="material-symbols-outlined text-xl">local_shipping</span>
            </span>
            <div>
              <h2 className="font-headline-sm text-headline-sm font-bold text-on-surface">
                Third-party Delivery
              </h2>
              <p className="text-[11px] text-on-surface-variant leading-relaxed">
                Simulated delivery experience for this capstone demonstration.
              </p>
            </div>
          </div>
        </div>
        <span
          data-testid="delivery-demo-badge"
          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-red-500/10 border border-red-500/30 text-[11px] font-bold text-red-700 dark:text-red-300"
        >
          <span className="w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse" />
          DEMO SIMULATION
        </span>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-xl bg-red-500/10 border border-red-500/30 px-space-md py-space-sm text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-3"
        >
          <span>{error}</span>
          <button
            type="button"
            onClick={onRefresh}
            className="px-3 py-1.5 rounded-xl bg-surface-container text-xs font-semibold text-on-surface shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {!delivery ? (
        <div className="rounded-xl bg-surface-container-low border border-surface-container p-space-md text-xs text-on-surface-variant leading-relaxed">
          {!simulationEnabled ? (
            <>
              <p className="font-bold text-on-surface">Delivery simulation disabled</p>
              <p className="mt-1">
                Simulated delivery updates are currently turned off on this server. Order details remain available below.
              </p>
            </>
          ) : orderStatus === 'ACCEPTED' ? (
            <>
              <p className="font-bold text-on-surface">Preparing your order</p>
              <p className="mt-1">
                <strong>{loading ? 'Loading delivery state…' : 'The store is preparing your order.'}</strong>{' '}
                A demo delivery partner is assigned automatically when the store marks the order{' '}
                <em>Ready for Pickup</em>. No real courier is involved.
              </p>
            </>
          ) : (
            <p>Delivery tracking begins after the store accepts your order.</p>
          )}
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
            <div className="rounded-xl bg-surface-container-low border border-outline-variant p-space-md flex flex-col gap-2">
              <div>
                <p className="text-[11px] font-semibold text-on-surface-variant">Simulated partner</p>
                <p className="font-bold text-on-surface mt-0.5">{delivery.partnerName}</p>
              </div>
              <div>
                <p className="text-[11px] font-semibold text-on-surface-variant">Demo reference</p>
                <p
                  data-testid="delivery-partner-reference"
                  className="font-mono font-semibold text-on-surface mt-0.5"
                >
                  {delivery.partnerReference}
                </p>
              </div>
              <div>
                <p className="text-[11px] font-semibold text-on-surface-variant">Service</p>
                <p className="text-on-surface mt-0.5">
                  {delivery.serviceType === 'PRIORITY_DELIVERY'
                    ? 'Priority Delivery'
                    : delivery.serviceType === 'ECO_DELIVERY'
                      ? 'Eco Delivery'
                      : delivery.serviceType}{' '}
                  · Simulated assignment
                </p>
              </div>
            </div>

            <div className="rounded-xl bg-surface-container-low border border-outline-variant p-space-md flex flex-col gap-2">
              <div>
                <p className="text-[11px] font-semibold text-on-surface-variant">Current status</p>
                <span
                  data-testid="delivery-status-label"
                  className={`inline-flex items-center gap-1.5 mt-1 px-2.5 py-1 rounded-full text-xs font-bold ${statusMeta?.badgeClass}`}
                >
                  <span className={`w-1.5 h-1.5 rounded-full ${statusMeta?.dotClass}`} />
                  {statusMeta?.label}
                </span>
              </div>
              <p className="text-xs text-on-surface-variant leading-relaxed">
                {statusMeta?.description}
              </p>
              <div className="text-xs text-on-surface-variant">
                Last updated: {formatDeliveryTimestamp(delivery.updatedAt)}
              </div>
            </div>
          </div>

          {delivery.status === 'DELIVERY_EXCEPTION' && (
            <div
              role="status"
              className="rounded-xl bg-red-500/10 border border-red-500/30 p-space-md text-xs text-red-800 dark:text-red-200"
            >
              <p className="font-bold flex items-center gap-1.5">
                <span className="material-symbols-outlined text-base">report</span>
                Delivery exception recorded
              </p>
              <p className="mt-1 leading-relaxed">
                {delivery.exceptionReason ||
                  'Delivery operations flagged an exception for this simulated delivery.'}{' '}
                The operations team will review and resolve it. No real courier is involved.
              </p>
            </div>
          )}

          {delivery.status === 'CANCELLED' && (
            <div className="rounded-xl bg-surface-container-low border border-surface-container p-space-md text-xs text-on-surface-variant">
              <p className="font-bold text-on-surface">Simulated delivery cancelled</p>
              <p className="mt-1 leading-relaxed">
                Operations cancelled this demonstration delivery. Your order details remain available below.
              </p>
            </div>
          )}
        </>
      )}

      <div data-testid="delivery-timeline" className="rounded-xl bg-surface-container-low border border-outline-variant p-space-md">
        <p className="text-xs font-bold text-on-surface mb-3">Delivery Progress</p>
        <ol className="flex flex-col">
          {steps.map((step, index) => {
            const isLast = index === steps.length - 1;
            return (
              <li
                key={step.key}
                data-testid={`delivery-step-${step.key}`}
                data-state={step.state}
                className="flex gap-3"
              >
                <div className="flex flex-col items-center">
                  <span
                    className={`w-7 h-7 rounded-full border-2 flex items-center justify-center shrink-0 ${stepCircleClass(
                      step.state
                    )}`}
                  >
                    <StepIcon state={step.state} />
                  </span>
                  {!isLast && (
                    <span
                      className={`w-0.5 flex-1 min-h-[26px] ${
                        step.state === 'complete' ? 'bg-primary' : 'bg-surface-container-high'
                      }`}
                    />
                  )}
                </div>
                <div className={`${isLast ? 'pb-0' : 'pb-3'} min-w-0`}>
                  <div className="flex flex-wrap items-center gap-2">
                    <p
                      className={`text-xs font-bold ${
                        step.state === 'pending' ? 'text-on-surface-variant' : 'text-on-surface'
                      }`}
                    >
                      {step.label}
                    </p>
                    {step.state === 'current' && (
                      <span className="px-2 py-0.5 rounded-full bg-primary/15 text-primary text-[11px] font-bold">
                        Current
                      </span>
                    )}
                    {step.state === 'exception' && (
                      <span className="px-2 py-0.5 rounded-full bg-red-500/15 text-red-700 dark:text-red-300 text-[11px] font-bold">
                        Exception
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-on-surface-variant leading-relaxed mt-0.5">
                    {step.description}
                  </p>
                  {step.timestamp && (
                    <p className="text-[11px] text-on-surface-variant mt-0.5">{formatDeliveryTimestamp(step.timestamp)}</p>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-on-surface-variant leading-relaxed max-w-md">
          This is a demonstration delivery managed inside StreetVerse. No external courier API, real rider,
          live map, position or delivery charge is involved.
        </p>
        <button
          type="button"
          data-testid="delivery-refresh"
          onClick={onRefresh}
          disabled={loading}
          className="px-3 py-1.5 rounded-xl bg-surface-container text-xs font-semibold text-on-surface disabled:opacity-50"
        >
          {loading ? 'Refreshing…' : 'Refresh Delivery'}
        </button>
      </div>
    </section>
  );
};

export default BuyerDeliveryCard;
