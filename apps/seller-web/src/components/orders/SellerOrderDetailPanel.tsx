import React from 'react';
import {
  extractFulfilmentBuyerSummary,
  formatInrFromMinor,
  formatSellerFulfilmentOptionLabel,
  formatShortOrderId,
  getSellerFulfilmentStageMeta,
  getSellerOrderStatusMeta,
  getSellerPaymentStatusMeta,
  SellerDelivery,
  SellerOrderDetailRecord
} from '../../utils/sellerOrders';
import { SellerDeliverySection } from './SellerDeliverySection';

export interface SellerOrderDetailPanelProps {
  order: SellerOrderDetailRecord;
  canManageOrders: boolean;
  actionSubmitting: boolean;
  onAcceptClick: () => void;
  onRejectClick: () => void;
  onRefreshDetail?: () => void;
  onBackMobile?: () => void;
  delivery?: SellerDelivery | null;
  deliveryLoading?: boolean;
  deliveryError?: string | null;
  deliverySimulationEnabled?: boolean;
  packingSubmitting?: boolean;
  readySubmitting?: boolean;
  collectionSubmitting?: boolean;
  onStartPacking?: () => void;
  onMarkReadyForPickup?: () => void;
  onConfirmCollection?: () => void;
  onRefreshDelivery?: () => void;
}

export const SellerOrderDetailPanel: React.FC<SellerOrderDetailPanelProps> = ({
  order,
  canManageOrders,
  actionSubmitting,
  onAcceptClick,
  onRejectClick,
  onRefreshDetail,
  onBackMobile,
  delivery = null,
  deliveryLoading = false,
  deliveryError = null,
  deliverySimulationEnabled = true,
  packingSubmitting = false,
  readySubmitting = false,
  collectionSubmitting = false,
  onStartPacking,
  onMarkReadyForPickup,
  onConfirmCollection,
  onRefreshDelivery
}) => {
  const statusMeta = getSellerOrderStatusMeta(order.status);
  const stageMeta = getSellerFulfilmentStageMeta(order);
  const paymentMeta = getSellerPaymentStatusMeta(
    order.paymentMethod,
    order.paymentStatus,
    order.isDemoPaymentApproved,
    order.effectiveDemoPaymentMethod
  );
  const buyerInfo = extractFulfilmentBuyerSummary(order);
  const isActionable = order.status === 'PENDING';
  const fulfilmentLabel = formatSellerFulfilmentOptionLabel(order.fulfilmentOption);

  const rsvSummary = order.reservationSummary;
  const reservationHeadline =
    rsvSummary?.status === 'RESERVED'
      ? `Online Stock Reserved (${rsvSummary.heldUnits} unit${rsvSummary.heldUnits === 1 ? '' : 's'} held)`
      : rsvSummary?.status === 'RELEASED'
        ? `Reservation Released (${rsvSummary.releasedUnits} unit${rsvSummary.releasedUnits === 1 ? '' : 's'} returned online)`
        : order.status === 'PENDING' || order.status === 'ACCEPTED'
          ? 'Online Stock Reserved (held for this order)'
          : 'Online Stock Reservation Released';

  return (
    <div className="bg-surface-container-lowest border border-surface-container rounded-2xl p-space-md sm:p-space-lg shadow-xs flex flex-col gap-space-md min-w-0">
      {/* Header Row */}
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3 pb-3 border-b border-surface-container">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            {onBackMobile && (
              <button
                type="button"
                onClick={onBackMobile}
                className="xl:hidden px-2.5 py-1 rounded-lg bg-surface-container text-xs font-semibold text-on-surface inline-flex items-center gap-1"
              >
                <span className="material-symbols-outlined text-sm w-4 overflow-hidden text-center shrink-0">arrow_back</span>
                <span>Back</span>
              </button>
            )}
            <span className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold ${stageMeta.badgeClass}`}>
              <span className={`w-1.5 h-1.5 rounded-full ${stageMeta.dotClass}`} />
              <span>{stageMeta.label}</span>
              <span className="font-mono opacity-80">({statusMeta.specCode})</span>
            </span>
            <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-primary/10 text-primary border border-primary/25">
              {fulfilmentLabel}
            </span>
          </div>

          <h3 className="font-headline-sm text-base sm:text-headline-sm font-bold text-on-surface mt-2 break-all">
            Order #{formatShortOrderId(order.id)}
          </h3>
          <p className="text-[11px] font-mono text-outline break-all">ID: {order.id}</p>
          <p className="text-xs text-on-surface-variant mt-1">
            Placed {new Date(order.placedAt).toLocaleString()}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {onRefreshDetail && (
            <button
              type="button"
              onClick={onRefreshDetail}
              disabled={actionSubmitting}
              className="px-3 py-1.5 rounded-xl bg-surface-container-low hover:bg-surface-container border border-surface-container text-xs font-semibold text-on-surface inline-flex items-center gap-1 disabled:opacity-40"
            >
              <span className="material-symbols-outlined text-sm w-4 overflow-hidden text-center shrink-0">refresh</span>
              <span>Refresh</span>
            </button>
          )}
          {isActionable && canManageOrders && (
            <>
              <button
                type="button"
                disabled={actionSubmitting}
                onClick={onAcceptClick}
                data-testid="seller-accept-order-btn"
                className="px-3.5 py-1.5 rounded-xl bg-secondary text-on-secondary text-xs font-bold hover:opacity-95 disabled:opacity-40 inline-flex items-center gap-1.5"
              >
                <span className="material-symbols-outlined text-base w-4 overflow-hidden text-center shrink-0">check_circle</span>
                <span>Accept Order</span>
              </button>
              <button
                type="button"
                disabled={actionSubmitting}
                onClick={onRejectClick}
                data-testid="seller-reject-order-btn"
                className="px-3.5 py-1.5 rounded-xl bg-error text-on-error text-xs font-bold hover:opacity-95 disabled:opacity-40 inline-flex items-center gap-1.5"
              >
                <span className="material-symbols-outlined text-base w-4 overflow-hidden text-center shrink-0">cancel</span>
                <span>Reject Order</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Status Timeline / Reason */}
      <div className="rounded-xl bg-surface-container-low border border-surface-container px-space-md py-space-sm text-xs flex flex-col gap-1.5">
        <p className="font-semibold text-on-surface">{stageMeta.description}</p>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-outline">
          <span>Created: {new Date(order.placedAt).toLocaleString()}</span>
          {order.acceptedAt && <span>Accepted: {new Date(order.acceptedAt).toLocaleString()}</span>}
          {order.paymentDueAt &&
            order.paymentStatus === 'PENDING' &&
            order.status === 'ACCEPTED' &&
            !order.isDemoPaymentApproved && (
              <span className="text-amber-700 dark:text-amber-300 font-semibold">
                Payment Due: {new Date(order.paymentDueAt).toLocaleString()}
              </span>
            )}
          {order.fulfilmentApprovedAt && (
            <span>Admin Approved: {new Date(order.fulfilmentApprovedAt).toLocaleString()}</span>
          )}
          {order.packingStartedAt && (
            <span>Packing Started: {new Date(order.packingStartedAt).toLocaleString()}</span>
          )}
          {order.readyForCollectionAt && (
            <span>Pickup Ready: {new Date(order.readyForCollectionAt).toLocaleString()}</span>
          )}
          {order.collectedAt && (
            <span>Collected: {new Date(order.collectedAt).toLocaleString()}</span>
          )}
          {order.paymentExpiredAt && (
            <span>Expired: {new Date(order.paymentExpiredAt).toLocaleString()}</span>
          )}
          {order.rejectedAt && <span>Rejected: {new Date(order.rejectedAt).toLocaleString()}</span>}
          {order.cancelledAt && <span>Cancelled: {new Date(order.cancelledAt).toLocaleString()}</span>}
        </div>
        {(order.fulfilmentRejectionReason || order.rejectionReason) && (
          <p className="mt-1 rounded-lg bg-error/10 border border-error/25 px-2.5 py-1.5 text-error font-semibold break-words">
            Rejection Reason: {order.fulfilmentRejectionReason || order.rejectionReason}
          </p>
        )}
      </div>

      {(order.status === 'ACCEPTED' || delivery) && onMarkReadyForPickup && onRefreshDelivery && (
        <SellerDeliverySection
          orderStatus={order.status}
          paymentStatus={order.paymentStatus}
          isDemoPaymentApproved={order.isDemoPaymentApproved}
          fulfilmentOption={order.fulfilmentOption}
          fulfilmentApprovalStatus={order.fulfilmentApprovalStatus}
          fulfilmentStage={order.fulfilmentStage}
          packingStartedAt={order.packingStartedAt}
          readyForCollectionAt={order.readyForCollectionAt}
          collectedAt={order.collectedAt}
          delivery={delivery}
          loading={deliveryLoading}
          error={deliveryError}
          simulationEnabled={deliverySimulationEnabled}
          packingSubmitting={packingSubmitting}
          readySubmitting={readySubmitting}
          collectionSubmitting={collectionSubmitting}
          onStartPacking={onStartPacking}
          onMarkReadyForPickup={onMarkReadyForPickup}
          onConfirmCollection={onConfirmCollection}
          onRefresh={onRefreshDelivery}
        />
      )}

      {/* Buyer Fulfilment Snapshot & Payment */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-space-sm">
        <div className="rounded-xl bg-surface-container-low border border-surface-container p-space-md text-xs flex flex-col gap-1.5 min-w-0">
          <div className="flex items-center gap-1.5 font-bold uppercase tracking-wider text-[11px] text-outline">
            <span className="material-symbols-outlined text-sm text-primary w-4 overflow-hidden text-center shrink-0">location_on</span>
            <span>Delivery &amp; Buyer Fulfilment Snapshot</span>
          </div>
          <p className="font-bold text-sm text-on-surface break-words">{buyerInfo.recipientName}</p>
          {buyerInfo.contactPhone && (
            <p className="text-on-surface-variant font-medium">
              Contact Phone: <strong className="text-on-surface">{buyerInfo.contactPhone}</strong>
            </p>
          )}
          <div className="text-on-surface-variant space-y-0.5 break-words">
            {buyerInfo.addressLines.map((line, i) => (
              <p key={i}>{line}</p>
            ))}
            {buyerInfo.landmark && <p>Landmark: {buyerInfo.landmark}</p>}
            {buyerInfo.pincode && (
              <p>
                Pincode: <strong className="text-on-surface">{buyerInfo.pincode}</strong>
              </p>
            )}
            {buyerInfo.deliveryNotes && (
              <p className="italic text-outline">Buyer note: {buyerInfo.deliveryNotes}</p>
            )}
          </div>
        </div>

        <div className="rounded-xl bg-surface-container-low border border-surface-container p-space-md text-xs flex flex-col gap-1.5 min-w-0">
          <div className="flex items-center gap-1.5 font-bold uppercase tracking-wider text-[11px] text-outline">
            <span className="material-symbols-outlined text-sm text-primary w-4 overflow-hidden text-center shrink-0">payments</span>
            <span>Payment &amp; Inventory Reservation</span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-on-surface-variant">Method</span>
            <span className="font-bold text-on-surface">{paymentMeta.methodLabel}</span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-on-surface-variant">Payment Status</span>
            <span
              data-testid="seller-payment-status-badge"
              className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${paymentMeta.toneClass}`}
            >
              {paymentMeta.statusLabel}
            </span>
          </div>
          {order.isDemoPaymentApproved && order.demoPaymentApproval && (
            <div
              data-testid="seller-demo-payment-banner"
              className="rounded-lg bg-indigo-500/10 border border-indigo-500/30 p-2 text-[11px] text-indigo-800 dark:text-indigo-200"
            >
              <strong>DEMO APPROVED (No Real Transaction)</strong> — Actual Payment Status:{' '}
              <strong>{order.paymentStatus}</strong>. Note: &ldquo;{order.demoPaymentApproval.reason}&rdquo;.{' '}
              {order.fulfilmentApprovalStatus === 'APPROVED'
                ? 'Fulfilment approved by Admin.'
                : 'Packing unlocks once Admin approves fulfilment.'}
            </div>
          )}
          <p className="text-[11px] text-outline leading-relaxed">{paymentMeta.helper}</p>

          <div className="mt-1 pt-2 border-t border-surface-container">
            <p className="font-bold text-on-surface">Stock reserved for this order — {reservationHeadline}</p>
            <p className="text-[11px] text-outline mt-0.5">
              Items reserved come only from the online stock set aside on StreetVerse; walk-in shop shelf stock stays untouched.
            </p>
          </div>
        </div>
      </div>

      {/* Immutable Order Line Items */}
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-xs font-bold uppercase tracking-wider text-outline">
            Immutable Order Items ({order.items.length})
          </h4>
          <span className="text-[11px] text-outline">Captured at order placement</span>
        </div>

        <div className="divide-y divide-surface-container rounded-xl border border-surface-container bg-surface-container-lowest overflow-hidden">
          {order.items.map((item) => (
            <div
              key={item.id}
              className="p-space-sm sm:p-space-md flex items-center justify-between gap-3"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-12 h-12 rounded-xl bg-surface-container-low border border-surface-container overflow-hidden shrink-0 flex items-center justify-center">
                  {item.imageUrl ? (
                    <img
                      src={item.imageUrl}
                      alt={item.title}
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <span className="material-symbols-outlined text-xl text-outline w-5 overflow-hidden text-center">grocery</span>
                  )}
                </div>
                <div className="min-w-0">
                  <p className="text-xs sm:text-sm font-bold text-on-surface break-words">
                    {item.title}
                  </p>
                  {item.variantName && (
                    <p className="text-[11px] text-secondary font-semibold truncate">
                      Variant: {item.variantName}
                    </p>
                  )}
                  <p className="text-[11px] text-on-surface-variant mt-0.5">
                    Qty: <strong>{item.quantity}</strong> × {formatInrFromMinor(item.unitPriceMinor)}
                  </p>
                </div>
              </div>

              <div className="text-right shrink-0">
                <p className="text-xs sm:text-sm font-bold text-on-surface">
                  {formatInrFromMinor(item.lineTotalMinor)}
                </p>
                <p className="text-[10px] text-outline">Line #{item.lineNumber}</p>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Pricing Summary */}
      <div className="rounded-xl bg-surface-container-low border border-surface-container p-space-md text-xs flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-on-surface-variant">Order Subtotal</span>
          <span className="font-semibold text-on-surface">{formatInrFromMinor(order.subtotalMinor)}</span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-on-surface-variant">Delivery Fee Configuration</span>
          <span className="font-semibold text-amber-700 dark:text-amber-300">
            {order.deliveryFeeStatus === 'UNCONFIGURED' || order.deliveryFeeMinor === null
              ? 'UNCONFIGURED (Not calculated in platform)'
              : formatInrFromMinor(order.deliveryFeeMinor)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-2 pt-2 border-t border-surface-container text-sm font-bold text-on-surface">
          <span>Order Total</span>
          <span>{formatInrFromMinor(order.totalMinor)}</span>
        </div>
      </div>
    </div>
  );
};
