import React, { useCallback, useEffect, useState } from 'react';
import { RefreshCw, ShieldCheck, AlertTriangle, IndianRupee, Search } from 'lucide-react';
import {
  AdminBuyerUnpaidPolicy,
  AdminDemoPricingAuditEntry,
  AdminDemoPricingOption,
  AdminFulfilmentOrder,
  AdminFulfilmentOrderDetail,
  AdminFulfilmentQueueStoreOption,
  AdminFulfilmentQueueSummary,
  AdminFulfilmentSection,
  AdminUnpaidExpiredResponse,
  approveAdminDemoOrderPayment,
  approveAdminOrderFulfilment,
  cancelAdminDemoOrder,
  confirmAdminStorePickupCollection,
  fetchAdminDemoPricing,
  fetchAdminFulfilmentOrderDetail,
  fetchAdminFulfilmentQueue,
  fetchAdminUnpaidExpired,
  FulfilmentOption,
  initiateAdminDemoDelivery,
  markAdminStorePickupReady,
  recordAdminDemoCashPayment,
  recordAdminDemoUpiPayment,
  rejectAdminDemoOrderPayment,
  rejectAdminOrderFulfilment,
  reverseAdminDemoOrderPayment,
  updateAdminBuyerUnpaidPolicy,
  updateAdminDemoPricingOption
} from '../../utils/adminFulfilment';
import { AdminDeliveryAction, applyAdminDeliveryAction } from '../../utils/adminDeliveries';
import { AdminOrderReviewPanel } from './AdminOrderReviewPanel';

export interface AdminFulfilmentTabProps {
  mode: 'APPROVAL' | 'PRICING' | 'UNPAID';
  apiUrl: string;
  token: string;
  initialOrderId?: string;
  onAuthExpired: (msg?: string) => void;
  onPendingCountChange?: (count: number) => void;
}

const QUEUE_PAGE_SIZE = 10;

function fmtInr(minor: number | null | undefined, currency = 'INR'): string {
  if (minor === null || minor === undefined || !Number.isFinite(minor)) return '—';
  const sym = currency === 'INR' ? '₹' : `${currency} `;
  return `${sym}${(minor / 100).toFixed(2)}`;
}

function fmtTs(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
}

function formatPackingProgressLabel(ord: AdminFulfilmentOrder): string {
  switch (ord.fulfilmentStage) {
    case 'APPROVED_FOR_PACKING':
      return 'Approved — Waiting for Seller to start packing';
    case 'PACKING':
      return 'Seller currently packing order';
    case 'READY_FOR_PICKUP':
      return `Ready for Courier Pickup${ord.deliveryReference ? ` (${ord.deliveryReference})` : ''}`;
    case 'OUT_FOR_DELIVERY':
      return `Out for Delivery${ord.deliveryReference ? ` (${ord.deliveryReference})` : ''}`;
    case 'DELIVERED':
      return `Delivered${ord.deliveryReference ? ` (${ord.deliveryReference})` : ''}`;
    case 'READY_FOR_COLLECTION':
      return 'Ready for Customer Counter Collection';
    case 'COLLECTED':
      return 'Collected at Store Counter';
    default:
      return ord.fulfilmentStage;
  }
}

const SECTION_CONFIG: ReadonlyArray<{
  id: AdminFulfilmentSection;
  label: string;
  description: string;
  emptyText: string;
}> = [
  {
    id: 'ALL',
    label: 'All Orders',
    description: 'Complete Admin visibility across incoming, demo payment, fulfilment, delivery, and store pickup orders.',
    emptyText: 'No orders match the current filters.'
  },
  {
    id: 'PENDING_SELLER',
    label: 'Pending Seller',
    description: 'Incoming buyer orders awaiting initial Seller acceptance before payment or demo confirmation.',
    emptyText: 'No orders are currently awaiting Seller acceptance.'
  },
  {
    id: 'AWAITING_PAYMENT',
    label: 'A. Awaiting Payment',
    description: 'Orders accepted by Sellers awaiting Razorpay capture or Admin Demo Cash / Demo UPI confirmation.',
    emptyText: 'No accepted orders are currently awaiting payment.'
  },
  {
    id: 'PENDING_APPROVAL',
    label: 'B. Payment Verified — Awaiting Admin Approval',
    description: 'Verified Razorpay or Demo Cash / Demo UPI orders awaiting Admin fulfilment approval before packing.',
    emptyText: 'No payment-verified orders are currently awaiting Admin approval.'
  },
  {
    id: 'APPROVED',
    label: 'C. Approved for Fulfilment',
    description: 'Orders approved by Admin showing live Seller packing, Admin delivery simulation, or store counter collection.',
    emptyText: 'No orders have been approved for fulfilment yet.'
  },
  {
    id: 'REJECTED',
    label: 'D. Rejected Orders',
    description: 'Orders rejected during Seller or Admin review, showing rejection reason and stock release.',
    emptyText: 'No rejected orders found.'
  },
  {
    id: 'CANCELLED',
    label: 'E. Cancelled / Expired',
    description: 'Orders cancelled by Buyer or Admin or expired after payment deadline, with stock released.',
    emptyText: 'No cancelled or expired orders found.'
  }
];

export const AdminFulfilmentTab: React.FC<AdminFulfilmentTabProps> = ({
  mode,
  apiUrl,
  token,
  initialOrderId,
  onAuthExpired,
  onPendingCountChange
}) => {
  // Approval Queue State
  const [section, setSection] = useState<AdminFulfilmentSection>('PENDING_APPROVAL');
  const [optionFilter, setOptionFilter] = useState<'ALL' | FulfilmentOption>('ALL');
  const [paymentMethodFilter, setPaymentMethodFilter] = useState<'ALL' | 'UPI' | 'COD' | 'DEMO_CASH' | 'DEMO_UPI'>('ALL');
  const [storeFilter, setStoreFilter] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [storesList, setStoresList] = useState<AdminFulfilmentQueueStoreOption[]>([]);
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [queueOffset, setQueueOffset] = useState(0);

  const [queueOrders, setQueueOrders] = useState<AdminFulfilmentOrder[]>([]);
  const [queueTotal, setQueueTotal] = useState(0);
  const [demoPaymentModeEnabled, setDemoPaymentModeEnabled] = useState(false);
  const [queueSummary, setQueueSummary] = useState<AdminFulfilmentQueueSummary | null>(null);
  const [queueLoading, setQueueLoading] = useState(false);
  const [queueError, setQueueError] = useState<string | null>(null);

  // Individual Order Review Screen State
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(initialOrderId || null);
  const [selectedOrderDetail, setSelectedOrderDetail] = useState<AdminFulfilmentOrderDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [mutatingOrder, setMutatingOrder] = useState(false);

  // Pricing State
  const [pricingOptions, setPricingOptions] = useState<AdminDemoPricingOption[]>([]);
  const [pricingAudit, setPricingAudit] = useState<AdminDemoPricingAuditEntry[]>([]);
  const [pricingInputs, setPricingInputs] = useState<Record<string, string>>({});
  const [pricingReasons, setPricingReasons] = useState<Record<string, string>>({});
  const [pricingLoading, setPricingLoading] = useState(false);
  const [savingOption, setSavingOption] = useState<FulfilmentOption | null>(null);

  // Unpaid/Expired State
  const [unpaidData, setUnpaidData] = useState<AdminUnpaidExpiredResponse | null>(null);
  const [unpaidLoading, setUnpaidLoading] = useState(false);
  const [togglingBuyerId, setTogglingBuyerId] = useState<string | null>(null);

  const [notice, setNotice] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const loadQueue = useCallback(async () => {
    setQueueLoading(true);
    setQueueError(null);
    const res = await fetchAdminFulfilmentQueue({
      apiUrl,
      token,
      section,
      fulfilmentOption: optionFilter === 'ALL' ? undefined : optionFilter,
      paymentMethod: paymentMethodFilter === 'ALL' ? undefined : paymentMethodFilter,
      storeId: storeFilter || undefined,
      dateFrom: dateFrom || undefined,
      dateTo: dateTo || undefined,
      q: appliedSearch || undefined,
      limit: QUEUE_PAGE_SIZE,
      offset: queueOffset
    });
    setQueueLoading(false);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok || !res.data) {
      setQueueError(res.error || 'Failed to load payment & fulfilment approval queue.');
      return;
    }
    setQueueOrders(res.data.orders);
    setQueueTotal(res.data.total);
    setQueueSummary(res.data.summary);
    if (Array.isArray(res.data.storesList)) {
      setStoresList(res.data.storesList);
    }
    if (typeof res.data.demoPaymentModeEnabled === 'boolean') {
      setDemoPaymentModeEnabled(res.data.demoPaymentModeEnabled);
    }
    onPendingCountChange?.(res.data.summary.pendingApprovalCount);
  }, [
    apiUrl,
    token,
    section,
    optionFilter,
    paymentMethodFilter,
    storeFilter,
    dateFrom,
    dateTo,
    appliedSearch,
    queueOffset,
    onAuthExpired,
    onPendingCountChange
  ]);

  const loadOrderDetail = useCallback(
    async (orderId: string) => {
      setSelectedOrderId(orderId);
      setDetailLoading(true);
      setDetailError(null);
      const res = await fetchAdminFulfilmentOrderDetail({ apiUrl, token, orderId });
      setDetailLoading(false);
      if (res.authExpired) {
        onAuthExpired(res.error || undefined);
        return;
      }
      if (!res.ok || !res.data?.order) {
        setSelectedOrderDetail(null);
        setDetailError(res.error || 'Failed to load individual order details.');
        return;
      }
      setSelectedOrderDetail(res.data.order);
      if (typeof res.data.demoPaymentModeEnabled === 'boolean') {
        setDemoPaymentModeEnabled(res.data.demoPaymentModeEnabled);
      }
    },
    [apiUrl, token, onAuthExpired]
  );

  const loadPricing = useCallback(async () => {
    setPricingLoading(true);
    setErrorBanner(null);
    const res = await fetchAdminDemoPricing({ apiUrl, token });
    setPricingLoading(false);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok || !res.data) {
      setErrorBanner(res.error || 'Failed to load demo delivery pricing configuration.');
      return;
    }
    setPricingOptions(res.data.options);
    setPricingAudit(res.data.audit);
    const nextInputs: Record<string, string> = {};
    res.data.options.forEach((opt) => {
      nextInputs[opt.option] =
        opt.feeStatus === 'CONFIGURED' && opt.feeMinor !== null ? (opt.feeMinor / 100).toFixed(2) : '';
    });
    setPricingInputs(nextInputs);
  }, [apiUrl, token, onAuthExpired]);

  const loadUnpaid = useCallback(async () => {
    setUnpaidLoading(true);
    setErrorBanner(null);
    const res = await fetchAdminUnpaidExpired({ apiUrl, token, limit: 40 });
    setUnpaidLoading(false);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok || !res.data) {
      setErrorBanner(res.error || 'Failed to load unpaid & expired order monitoring.');
      return;
    }
    setUnpaidData(res.data);
  }, [apiUrl, token, onAuthExpired]);

  useEffect(() => {
    if (mode === 'APPROVAL') void loadQueue();
    if (mode === 'PRICING') void loadPricing();
    if (mode === 'UNPAID') void loadUnpaid();
  }, [mode, loadQueue, loadPricing, loadUnpaid]);

  useEffect(() => {
    if (mode === 'APPROVAL' && initialOrderId) {
      void loadOrderDetail(initialOrderId);
    }
  }, [mode, initialOrderId, loadOrderDetail]);

  const handleApproveOrder = async (orderId: string, note?: string): Promise<boolean> => {
    setMutatingOrder(true);
    setNotice(null);
    setErrorBanner(null);
    const res = await approveAdminOrderFulfilment({ apiUrl, token, orderId, note });
    setMutatingOrder(false);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return false;
    }
    if (!res.ok) {
      setErrorBanner(res.error || 'Failed to approve order for fulfilment.');
      return false;
    }
    setNotice(`Order #${orderId.slice(0, 8)} verified & approved for store packing.`);
    await Promise.all([loadQueue(), loadOrderDetail(orderId)]);
    return true;
  };

  const handleApproveDemoPayment = async (orderId: string, reason: string): Promise<boolean> => {
    setMutatingOrder(true);
    setNotice(null);
    setErrorBanner(null);
    const res = await approveAdminDemoOrderPayment({ apiUrl, token, orderId, reason });
    setMutatingOrder(false);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return false;
    }
    if (!res.ok) {
      setErrorBanner(res.error || 'Failed to record demonstration payment approval.');
      return false;
    }
    setNotice(
      `Demo Payment Approved for #${orderId.slice(0, 8)} (DEMO ONLY — no real money received). Now awaiting separate Admin Fulfilment Approval.`
    );
    await Promise.all([loadQueue(), loadOrderDetail(orderId)]);
    return true;
  };

  const handleConfirmDemoCash = async (orderId: string, reason: string, amountMinor?: number): Promise<boolean> => {
    setMutatingOrder(true);
    setNotice(null);
    setErrorBanner(null);
    const res = await recordAdminDemoCashPayment({ apiUrl, token, orderId, reason, amountMinor });
    setMutatingOrder(false);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return false;
    }
    if (!res.ok) {
      setErrorBanner(res.error || 'Failed to record Demo Cash Collected.');
      return false;
    }
    setNotice(
      `Demo Cash Collected recorded for #${orderId.slice(0, 8)} (DEMO SIMULATION — no real financial record modified).`
    );
    await Promise.all([loadQueue(), loadOrderDetail(orderId)]);
    return true;
  };

  const handleConfirmDemoUpi = async (orderId: string, reason: string, amountMinor?: number): Promise<boolean> => {
    setMutatingOrder(true);
    setNotice(null);
    setErrorBanner(null);
    const res = await recordAdminDemoUpiPayment({ apiUrl, token, orderId, reason, amountMinor });
    setMutatingOrder(false);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return false;
    }
    if (!res.ok) {
      setErrorBanner(res.error || 'Failed to record Demo UPI Payment Confirmed.');
      return false;
    }
    setNotice(
      `Demo UPI Payment Confirmed recorded for #${orderId.slice(0, 8)} (DEMO SIMULATION — no real Razorpay record created).`
    );
    await Promise.all([loadQueue(), loadOrderDetail(orderId)]);
    return true;
  };

  const handleReverseDemoPayment = async (orderId: string, reason: string): Promise<boolean> => {
    setMutatingOrder(true);
    setNotice(null);
    setErrorBanner(null);
    const res = await reverseAdminDemoOrderPayment({ apiUrl, token, orderId, reason });
    setMutatingOrder(false);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return false;
    }
    if (!res.ok) {
      setErrorBanner(res.error || 'Failed to reverse demo payment confirmation.');
      return false;
    }
    setNotice(`Demo payment reversed for #${orderId.slice(0, 8)} and logged to audit ledger.`);
    await Promise.all([loadQueue(), loadOrderDetail(orderId)]);
    return true;
  };

  const handleRejectDemoPayment = async (orderId: string, reason: string): Promise<boolean> => {
    setMutatingOrder(true);
    setNotice(null);
    setErrorBanner(null);
    const res = await rejectAdminDemoOrderPayment({ apiUrl, token, orderId, reason });
    setMutatingOrder(false);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return false;
    }
    if (!res.ok) {
      setErrorBanner(res.error || 'Failed to reject demo payment confirmation.');
      return false;
    }
    setNotice(`Demo payment rejected for #${orderId.slice(0, 8)}.`);
    await Promise.all([loadQueue(), loadOrderDetail(orderId)]);
    return true;
  };

  const handleInitiateDelivery = async (orderId: string, reason?: string): Promise<boolean> => {
    setMutatingOrder(true);
    setNotice(null);
    setErrorBanner(null);
    const res = await initiateAdminDemoDelivery({ apiUrl, token, orderId, reason });
    setMutatingOrder(false);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return false;
    }
    if (!res.ok || !res.data) {
      setErrorBanner(res.error || 'Failed to initiate simulated delivery.');
      return false;
    }
    setNotice(`Simulated delivery initiated (${res.data.delivery.partnerReference}) for #${orderId.slice(0, 8)}.`);
    await Promise.all([loadQueue(), loadOrderDetail(orderId)]);
    return true;
  };

  const handleDeliveryAction = async (
    deliveryId: string,
    action: AdminDeliveryAction,
    reason?: string
  ): Promise<boolean> => {
    setMutatingOrder(true);
    setNotice(null);
    setErrorBanner(null);
    const res = await applyAdminDeliveryAction({
      apiUrl,
      token,
      deliveryId,
      action,
      body: reason ? { reason } : {}
    });
    setMutatingOrder(false);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return false;
    }
    if (!res.ok || !res.data) {
      setErrorBanner(res.error || 'Failed to advance simulated delivery state.');
      return false;
    }
    setNotice(`Simulated delivery updated to ${res.data.delivery.status}.`);
    if (selectedOrderId) {
      await Promise.all([loadQueue(), loadOrderDetail(selectedOrderId)]);
    } else {
      await loadQueue();
    }
    return true;
  };

  const handlePickupReady = async (orderId: string, note?: string): Promise<boolean> => {
    setMutatingOrder(true);
    setNotice(null);
    setErrorBanner(null);
    const res = await markAdminStorePickupReady({ apiUrl, token, orderId, note });
    setMutatingOrder(false);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return false;
    }
    if (!res.ok) {
      setErrorBanner(res.error || 'Failed to mark Store Pickup order ready for collection.');
      return false;
    }
    setNotice(`Store Pickup order #${orderId.slice(0, 8)} marked READY_FOR_COLLECTION.`);
    await Promise.all([loadQueue(), loadOrderDetail(orderId)]);
    return true;
  };

  const handleConfirmCollection = async (orderId: string, note?: string): Promise<boolean> => {
    setMutatingOrder(true);
    setNotice(null);
    setErrorBanner(null);
    const res = await confirmAdminStorePickupCollection({ apiUrl, token, orderId, note });
    setMutatingOrder(false);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return false;
    }
    if (!res.ok) {
      setErrorBanner(res.error || 'Failed to confirm Store Pickup customer collection.');
      return false;
    }
    setNotice(`Store Pickup order #${orderId.slice(0, 8)} marked COLLECTED.`);
    await Promise.all([loadQueue(), loadOrderDetail(orderId)]);
    return true;
  };

  const handleCancelOrder = async (orderId: string, reason: string): Promise<boolean> => {
    setMutatingOrder(true);
    setNotice(null);
    setErrorBanner(null);
    const res = await cancelAdminDemoOrder({ apiUrl, token, orderId, reason });
    setMutatingOrder(false);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return false;
    }
    if (!res.ok) {
      setErrorBanner(res.error || 'Failed to cancel order.');
      return false;
    }
    setNotice(`Order #${orderId.slice(0, 8)} cancelled and reserved stock released.`);
    await Promise.all([loadQueue(), loadOrderDetail(orderId)]);
    return true;
  };

  const handleRejectOrder = async (orderId: string, reason: string): Promise<boolean> => {
    setMutatingOrder(true);
    setNotice(null);
    setErrorBanner(null);
    const res = await rejectAdminOrderFulfilment({ apiUrl, token, orderId, reason });
    setMutatingOrder(false);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return false;
    }
    if (!res.ok || !res.data) {
      setErrorBanner(res.error || 'Failed to reject order and initiate refund.');
      return false;
    }
    const rStatus = res.data.refundStatus;
    const refundSummary =
      rStatus === 'PROCESSED'
        ? `Refund PROCESSED (${res.data.refundId || 'recorded'}).`
        : rStatus === 'PENDING'
          ? `Refund initiated with status PENDING (awaiting provider confirmation).`
          : rStatus
            ? `Refund status: ${rStatus}.`
            : 'No captured settlement refund executed.';
    setNotice(`Order #${orderId.slice(0, 8)} rejected and reserved stock released. ${refundSummary}`);
    await Promise.all([loadQueue(), loadOrderDetail(orderId)]);
    return true;
  };

  const handleSavePricing = async (option: FulfilmentOption, resetUnconfigured = false) => {
    setSavingOption(option);
    setNotice(null);
    setErrorBanner(null);
    let feeStatus: 'UNCONFIGURED' | 'CONFIGURED' = 'UNCONFIGURED';
    let feeMinor: number | null = null;
    if (!resetUnconfigured) {
      const rawStr = (pricingInputs[option] ?? '').trim();
      const rupees = Number(rawStr);
      if (rawStr === '' || !Number.isFinite(rupees) || rupees < 0 || rupees > 10000) {
        setSavingOption(null);
        setErrorBanner('Enter a valid non-negative rupee amount (e.g. 0, 19, or 49.00).');
        return;
      }
      feeStatus = 'CONFIGURED';
      feeMinor = Math.round(rupees * 100);
    }

    const res = await updateAdminDemoPricingOption({
      apiUrl,
      token,
      option,
      feeStatus,
      feeMinor,
      reason: pricingReasons[option]?.trim() || undefined
    });
    setSavingOption(null);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok || !res.data) {
      setErrorBanner(res.error || 'Could not update demo delivery pricing.');
      return;
    }
    setNotice(
      `${option}: ${
        feeStatus === 'CONFIGURED' ? `Configured to ${fmtInr(feeMinor)} (applies to new orders only).` : 'Reset to UNCONFIGURED.'
      }`
    );
    await loadPricing();
  };

  const handleToggleBuyerPolicy = async (policy: AdminBuyerUnpaidPolicy) => {
    setTogglingBuyerId(policy.buyerId);
    setNotice(null);
    setErrorBanner(null);
    const res = await updateAdminBuyerUnpaidPolicy({
      apiUrl,
      token,
      buyerId: policy.buyerId,
      softRestricted: !policy.softRestricted
    });
    setTogglingBuyerId(null);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok) {
      setErrorBanner(res.error || 'Could not update Buyer unpaid-order policy.');
      return;
    }
    setNotice(
      `Buyer ${policy.buyerId.slice(0, 8)} policy updated to ${!policy.softRestricted ? 'Soft Restricted' : 'Active (No Restriction)'}.`
    );
    await loadUnpaid();
  };

  const activeSectionMeta = SECTION_CONFIG.find((s) => s.id === section) || SECTION_CONFIG[1];
  const currentPage = Math.floor(queueOffset / QUEUE_PAGE_SIZE) + 1;
  const totalPages = Math.max(1, Math.ceil(queueTotal / QUEUE_PAGE_SIZE));

  const getSectionCount = (secId: AdminFulfilmentSection): number | undefined => {
    if (!queueSummary) return undefined;
    if (secId === 'ALL') return queueSummary.totalOrdersCount;
    if (secId === 'PENDING_SELLER') return queueSummary.awaitingSellerAcceptanceCount;
    if (secId === 'AWAITING_PAYMENT') return queueSummary.awaitingPaymentCount;
    if (secId === 'PENDING_APPROVAL') return queueSummary.pendingApprovalCount;
    if (secId === 'APPROVED') return queueSummary.approvedCount;
    if (secId === 'REJECTED') return queueSummary.rejectedCount;
    if (secId === 'CANCELLED') return queueSummary.cancelledCount;
    return undefined;
  };

  return (
    <div className="flex flex-col gap-5">
      {notice && (
        <div
          role="status"
          className="rounded-xl bg-emerald-500/10 border border-emerald-500/30 px-4 py-3 text-xs font-semibold text-emerald-800 dark:text-emerald-300"
        >
          {notice}
        </div>
      )}
      {errorBanner && (
        <div
          role="alert"
          className="rounded-xl bg-error/10 border border-error/30 px-4 py-3 text-xs font-semibold text-error"
        >
          {errorBanner}
        </div>
      )}

      {mode === 'APPROVAL' && (
        <>
          {selectedOrderId ? (
            <AdminOrderReviewPanel
              order={selectedOrderDetail}
              demoPaymentModeEnabled={demoPaymentModeEnabled}
              loading={detailLoading}
              error={detailError}
              mutating={mutatingOrder}
              onClose={() => {
                setSelectedOrderId(null);
                setSelectedOrderDetail(null);
                setDetailError(null);
              }}
              onRefresh={() => void loadOrderDetail(selectedOrderId)}
              onApprove={handleApproveOrder}
              onApproveDemoPayment={handleApproveDemoPayment}
              onConfirmDemoCash={handleConfirmDemoCash}
              onConfirmDemoUpi={handleConfirmDemoUpi}
              onReverseDemoPayment={handleReverseDemoPayment}
              onRejectDemoPayment={handleRejectDemoPayment}
              onInitiateDelivery={handleInitiateDelivery}
              onDeliveryAction={handleDeliveryAction}
              onPickupReady={handlePickupReady}
              onConfirmCollection={handleConfirmCollection}
              onCancelOrder={handleCancelOrder}
              onReject={handleRejectOrder}
            />
          ) : (
            <div className="bg-surface-container-lowest p-5 sm:p-6 rounded-xl border border-outline-variant flex flex-col gap-5">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <ShieldCheck className="w-5 h-5 text-primary" aria-hidden="true" />
                    <h1 className="font-display text-xl font-bold text-on-surface">
                      Admin Demo Operations &amp; Fulfilment Control
                    </h1>
                    {demoPaymentModeEnabled && (
                      <span
                        data-testid="admin-demo-simulation-mode-badge"
                        className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-indigo-500/15 text-indigo-800 dark:text-indigo-200 border border-indigo-500/30"
                      >
                        DEMO SIMULATION ENABLED
                      </span>
                    )}
                  </div>
                  <p className="text-sm text-on-surface-variant mt-0.5">
                    Manage Demo Cash / Demo UPI confirmation, Admin fulfilment approval, simulated delivery stages, and
                    store pickup collection without touching real Razorpay transactions.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void loadQueue()}
                  className="min-h-[40px] px-3.5 py-2 rounded-lg bg-surface-container-low hover:bg-surface-container border border-outline-variant text-sm font-medium text-on-surface inline-flex items-center gap-2 self-start"
                >
                  <RefreshCw className="w-4 h-4" aria-hidden="true" />
                  <span>Refresh</span>
                </button>
              </div>

              {queueSummary && (
                <div className="grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-8 gap-2.5 tabular-nums">
                  {[
                    { label: 'Total Orders', value: queueSummary.totalOrdersCount, accent: 'bg-surface-container-low border-outline-variant' },
                    { label: 'Pending Seller', value: queueSummary.awaitingSellerAcceptanceCount, accent: 'bg-surface-container-low border-outline-variant' },
                    { label: 'Awaiting Payment', value: queueSummary.awaitingPaymentCount, accent: 'bg-surface-container-low border-outline-variant' },
                    { label: 'Demo Cash', value: queueSummary.demoCashCollectedCount, accent: 'bg-emerald-500/10 border-emerald-500/30' },
                    { label: 'Demo UPI', value: queueSummary.demoUpiConfirmedCount, accent: 'bg-indigo-500/10 border-indigo-500/30' },
                    { label: 'Ready Approval', value: queueSummary.pendingApprovalCount, accent: 'bg-amber-500/10 border-amber-500/30' },
                    { label: 'Packing / Ready', value: queueSummary.packingCount + queueSummary.awaitingPickupCount, accent: 'bg-primary/10 border-primary/30' },
                    { label: 'OFD / Delivered', value: `${queueSummary.outForDeliveryCount} / ${queueSummary.deliveredCount}`, accent: 'bg-emerald-500/10 border-emerald-500/30' },
                    { label: 'Pickup Ready/Done', value: `${queueSummary.storePickupReadyCount} / ${queueSummary.storePickupCollectedCount}`, accent: 'bg-primary/10 border-primary/30' },
                    { label: 'Approved', value: queueSummary.approvedCount, accent: 'bg-emerald-500/10 border-emerald-500/30' },
                    { label: 'Exceptions', value: queueSummary.deliveryExceptionCount, accent: 'bg-amber-500/10 border-amber-500/30' },
                    { label: 'Rejected / Cancel', value: `${queueSummary.rejectedCount} / ${queueSummary.cancelledCount}`, accent: 'bg-error/10 border-error/30' }
                  ].map((stat) => (
                    <div key={stat.label} className={`p-2.5 rounded-xl border ${stat.accent}`}>
                      <p className="text-[10px] font-semibold text-on-surface-variant">{stat.label}</p>
                      <p className="font-display text-lg font-bold text-on-surface mt-0.5">{stat.value}</p>
                    </div>
                  ))}
                </div>
              )}

              {/* Sections */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-7 gap-2" role="tablist" aria-label="Approval workflow sections">
                {SECTION_CONFIG.map((tab) => {
                  const active = section === tab.id;
                  const cnt = getSectionCount(tab.id);
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      data-testid={`admin-fulfilment-section-${tab.id}`}
                      onClick={() => {
                        setSection(tab.id);
                        setQueueOffset(0);
                      }}
                      className={`px-3.5 py-2.5 rounded-xl text-left border transition-colors ${
                        active
                          ? 'bg-primary text-on-primary border-primary'
                          : 'bg-surface-container-low text-on-surface border-outline-variant hover:bg-surface-container'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-bold">{tab.label}</span>
                        {cnt !== undefined && (
                          <span
                            className={`px-2 py-0.5 rounded-full text-[11px] font-bold tabular-nums ${
                              active ? 'bg-on-primary/20 text-on-primary' : 'bg-surface-container text-on-surface'
                            }`}
                          >
                            {cnt}
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Active section description + Search & Fulfilment Filter */}
              <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 rounded-xl bg-surface-container-low border border-outline-variant p-3">
                <p className="text-xs text-on-surface-variant">{activeSectionMeta.description}</p>
                <div className="flex flex-wrap items-center gap-2">
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      setQueueOffset(0);
                      setAppliedSearch(searchInput.trim());
                    }}
                    className="flex items-center gap-1.5"
                  >
                    <div className="relative">
                      <Search className="w-3.5 h-3.5 text-outline absolute left-2.5 top-1/2 -translate-y-1/2" aria-hidden="true" />
                      <input
                        type="text"
                        value={searchInput}
                        onChange={(e) => setSearchInput(e.target.value)}
                        data-testid="admin-fulfilment-search-input"
                        placeholder="Search order ID, store, or pay_..."
                        className="pl-8 pr-2.5 py-1.5 rounded-lg bg-surface-container-lowest border border-outline-variant text-xs text-on-surface outline-none w-52"
                      />
                    </div>
                    <button
                      type="submit"
                      data-testid="admin-fulfilment-search-btn"
                      className="px-3 py-1.5 rounded-lg bg-primary text-on-primary text-xs font-bold"
                    >
                      Search
                    </button>
                  </form>
                  <select
                    aria-label="Filter by fulfilment mode"
                    value={optionFilter}
                    onChange={(e) => {
                      setOptionFilter(e.target.value as 'ALL' | FulfilmentOption);
                      setQueueOffset(0);
                    }}
                    data-testid="admin-fulfilment-mode-filter"
                    className="px-2.5 py-1.5 rounded-lg bg-surface-container-lowest border border-outline-variant text-xs text-on-surface outline-none"
                  >
                    <option value="ALL">All Fulfilment Modes</option>
                    <option value="PRIORITY_DELIVERY">Priority Delivery</option>
                    <option value="ECO_DELIVERY">Eco Delivery</option>
                    <option value="STORE_PICKUP">Store Pickup</option>
                  </select>
                  <select
                    aria-label="Filter by payment method"
                    value={paymentMethodFilter}
                    onChange={(e) => {
                      setPaymentMethodFilter(
                        e.target.value as 'ALL' | 'UPI' | 'COD' | 'DEMO_CASH' | 'DEMO_UPI'
                      );
                      setQueueOffset(0);
                    }}
                    data-testid="admin-fulfilment-payment-filter"
                    className="px-2.5 py-1.5 rounded-lg bg-surface-container-lowest border border-outline-variant text-xs text-on-surface outline-none"
                  >
                    <option value="ALL">All Payment Methods</option>
                    <option value="UPI">UPI</option>
                    <option value="COD">COD</option>
                    <option value="DEMO_CASH">Demo Cash Collected</option>
                    <option value="DEMO_UPI">Demo UPI Confirmed</option>
                  </select>
                  <select
                    aria-label="Filter by merchant store"
                    value={storeFilter}
                    onChange={(e) => {
                      setStoreFilter(e.target.value);
                      setQueueOffset(0);
                    }}
                    data-testid="admin-fulfilment-store-filter"
                    className="px-2.5 py-1.5 rounded-lg bg-surface-container-lowest border border-outline-variant text-xs text-on-surface outline-none max-w-[180px]"
                  >
                    <option value="">All Merchants</option>
                    {storesList.map((st) => (
                      <option key={st.storeId} value={st.storeId}>
                        {st.storeName}
                      </option>
                    ))}
                  </select>
                  <input
                    type="date"
                    aria-label="Placed from date"
                    value={dateFrom}
                    onChange={(e) => {
                      setDateFrom(e.target.value);
                      setQueueOffset(0);
                    }}
                    data-testid="admin-fulfilment-date-from"
                    className="px-2 py-1.5 rounded-lg bg-surface-container-lowest border border-outline-variant text-xs text-on-surface outline-none"
                  />
                  <input
                    type="date"
                    aria-label="Placed to date"
                    value={dateTo}
                    onChange={(e) => {
                      setDateTo(e.target.value);
                      setQueueOffset(0);
                    }}
                    data-testid="admin-fulfilment-date-to"
                    className="px-2 py-1.5 rounded-lg bg-surface-container-lowest border border-outline-variant text-xs text-on-surface outline-none"
                  />
                </div>
              </div>

              {queueError && <p className="text-xs font-semibold text-error">{queueError}</p>}

              {queueLoading ? (
                <div className="h-36 rounded-xl bg-surface-container animate-pulse" />
              ) : queueOrders.length === 0 ? (
                <div
                  data-testid="admin-fulfilment-empty-state"
                  className="rounded-xl bg-surface-container-low border border-outline-variant p-8 text-center text-sm text-on-surface-variant"
                >
                  {activeSectionMeta.emptyText}
                </div>
              ) : (
                <div className="flex flex-col gap-3">
                  {queueOrders.map((ord) => {
                    const itemsText = ord.items.map((it) => `${it.title} × ${it.quantity}`).join(', ');
                    return (
                      <div
                        key={ord.orderId}
                        data-testid={`admin-fulfilment-card-${ord.orderId}`}
                        className="rounded-xl bg-surface-container-low border border-outline-variant p-4 flex flex-col gap-3"
                      >
                        <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-3">
                          <div className="min-w-0 flex flex-col gap-1.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-mono text-xs font-bold text-on-surface">
                                #{ord.orderId.slice(0, 8)}
                              </span>
                              <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-primary/15 text-primary">
                                {ord.fulfilmentOptionLabel}
                              </span>
                              <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-surface-container text-on-surface">
                                {ord.fulfilmentStage}
                              </span>
                              <span
                                className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${
                                  ord.paymentStatus === 'COMPLETED'
                                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                    : ord.orderStatus === 'EXPIRED'
                                      ? 'bg-error/15 text-error'
                                      : 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                                }`}
                              >
                                Payment: {ord.paymentStatus}
                              </span>
                              {ord.isDemoPaymentApproved && (
                                <span
                                  data-testid={`admin-queue-demo-badge-${ord.orderId}`}
                                  className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-indigo-500/15 text-indigo-800 dark:text-indigo-200 border border-indigo-500/30"
                                >
                                  {ord.effectiveDemoPaymentMethod === 'DEMO_CASH'
                                    ? 'DEMO CASH COLLECTED · DEMO PAYMENT APPROVED — NO REAL TRANSACTION'
                                    : 'DEMO UPI CONFIRMED · DEMO PAYMENT APPROVED — NO REAL TRANSACTION'}
                                </span>
                              )}
                              {ord.deliveryStatus && (
                                <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-primary/15 text-primary">
                                  Delivery (Simulated): {ord.deliveryStatus}
                                </span>
                              )}
                            </div>

                            <p className="text-sm font-bold text-on-surface">
                              {ord.storeName} · Buyer: {ord.buyerDisplayName}
                              {ord.buyerContactHint ? ` (${ord.buyerContactHint})` : ''}
                            </p>

                            {itemsText && (
                              <p className="text-xs text-on-surface-variant">
                                Items ({ord.totalUnits} unit{ord.totalUnits === 1 ? '' : 's'}):{' '}
                                <span className="text-on-surface font-medium">{itemsText}</span>
                              </p>
                            )}

                            {section === 'AWAITING_PAYMENT' && (
                              <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-on-surface-variant">
                                <span>Total: <strong>{fmtInr(ord.totalMinor, ord.paymentCurrency)}</strong></span>
                                <span>Deadline: <strong>{fmtTs(ord.paymentDueAt)}</strong></span>
                                <span>
                                  Expiry State:{' '}
                                  <strong className={ord.orderStatus === 'EXPIRED' ? 'text-error' : ''}>
                                    {ord.orderStatus === 'EXPIRED'
                                      ? `EXPIRED (${fmtTs(ord.paymentExpiredAt)})`
                                      : ord.canApproveDemoPayment
                                        ? 'Active window (Open Review to use Demo Payment Approval)'
                                        : 'Active window (Not eligible for approval until paid)'}
                                  </strong>
                                </span>
                              </div>
                            )}

                            {section === 'PENDING_APPROVAL' && (
                              <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-on-surface-variant">
                                {ord.isDemoPaymentApproved && ord.paymentStatus !== 'COMPLETED' ? (
                                  <>
                                    <span>
                                      Approval Mode: <strong className="text-indigo-700 dark:text-indigo-300">DEMO_MANUAL (No Real Charge)</strong>
                                    </span>
                                    <span>
                                      Order Total (Simulated): <strong>{fmtInr(ord.totalMinor, ord.paymentCurrency)}</strong>
                                    </span>
                                    {ord.demoPaymentApproval && (
                                      <span>
                                        Demo Reason: <strong>{ord.demoPaymentApproval.reason}</strong> · {fmtTs(ord.demoPaymentApproval.approvedAt)}
                                      </span>
                                    )}
                                  </>
                                ) : (
                                  <>
                                    <span>
                                      Amount Paid:{' '}
                                      <strong>
                                        {fmtInr(ord.capturedAttemptAmountMinor ?? ord.totalMinor, ord.paymentCurrency)}
                                      </strong>{' '}
                                      ({ord.paymentCurrency})
                                    </span>
                                    <span>
                                      Method: <strong>{ord.capturedPaymentMethod || ord.paymentMethod}</strong>
                                    </span>
                                    {ord.razorpayPaymentId && (
                                      <span className="font-mono">
                                        Razorpay Ref: <strong>{ord.razorpayPaymentId}</strong>
                                      </span>
                                    )}
                                    <span>Verified: <strong>{fmtTs(ord.paymentVerifiedAt)}</strong></span>
                                  </>
                                )}
                              </div>
                            )}

                            {(section === 'ALL' || section === 'PENDING_SELLER' || section === 'CANCELLED') && (
                              <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-on-surface-variant">
                                <span>
                                  Total: <strong>{fmtInr(ord.totalMinor, ord.paymentCurrency)}</strong>
                                </span>
                                <span>
                                  Method: <strong>{ord.effectiveDemoPaymentMethod || ord.paymentMethod}</strong>
                                </span>
                                <span>
                                  Stage: <strong className="text-on-surface">{formatPackingProgressLabel(ord)}</strong>
                                </span>
                                <span>Placed: <strong>{fmtTs(ord.placedAt)}</strong></span>
                              </div>
                            )}

                            {section === 'APPROVED' && (
                              <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-on-surface-variant">
                                <span>
                                  Total: <strong>{fmtInr(ord.totalMinor, ord.paymentCurrency)}</strong>
                                </span>
                                <span>
                                  Packing Progress: <strong className="text-on-surface">{formatPackingProgressLabel(ord)}</strong>
                                </span>
                                <span>Approved: <strong>{fmtTs(ord.fulfilmentApprovedAt)}</strong></span>
                              </div>
                            )}

                            {section === 'REJECTED' && (
                              <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-on-surface-variant">
                                <span>
                                  Reason: <strong className="text-error">{ord.fulfilmentRejectionReason || '—'}</strong>
                                </span>
                                <span>
                                  Refund Status:{' '}
                                  <strong className="text-on-surface">
                                    {ord.refundStatus || 'None'}
                                    {ord.refundAmountMinor !== null ? ` (${fmtInr(ord.refundAmountMinor, ord.paymentCurrency)})` : ''}
                                  </strong>
                                </span>
                                <span>
                                  Inventory Reservation:{' '}
                                  <strong className="text-on-surface">
                                    {ord.reservationStatus} ({ord.releasedUnits} released)
                                  </strong>
                                </span>
                              </div>
                            )}
                          </div>

                          <div className="flex flex-wrap items-center gap-2 shrink-0">
                            <button
                              type="button"
                              data-testid={`admin-review-order-${ord.orderId}`}
                              onClick={() => void loadOrderDetail(ord.orderId)}
                              className="px-4 py-2 rounded-lg bg-primary text-on-primary text-xs font-bold hover:opacity-95"
                            >
                              Review Order &amp; Payment
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Server Pagination */}
              <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-outline-variant text-xs">
                <span className="text-on-surface-variant tabular-nums">
                  Showing {queueOrders.length} of {queueTotal} order{queueTotal === 1 ? '' : 's'} · Page {currentPage} of{' '}
                  {totalPages}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={queueOffset === 0 || queueLoading}
                    onClick={() => setQueueOffset(Math.max(0, queueOffset - QUEUE_PAGE_SIZE))}
                    className="px-3 py-1.5 rounded-lg bg-surface-container-low border border-outline-variant font-semibold disabled:opacity-40"
                  >
                    Previous
                  </button>
                  <button
                    type="button"
                    disabled={queueOffset + QUEUE_PAGE_SIZE >= queueTotal || queueLoading}
                    onClick={() => setQueueOffset(queueOffset + QUEUE_PAGE_SIZE)}
                    className="px-3 py-1.5 rounded-lg bg-surface-container-low border border-outline-variant font-semibold disabled:opacity-40"
                  >
                    Next
                  </button>
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {mode === 'PRICING' && (
        <div className="bg-surface-container-lowest p-5 sm:p-6 rounded-xl border border-outline-variant flex flex-col gap-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <IndianRupee className="w-5 h-5 text-primary" aria-hidden="true" />
                <h1 className="font-display text-xl font-bold text-on-surface">
                  Delivery Pricing (Demo Config)
                </h1>
              </div>
              <p className="text-sm text-on-surface-variant mt-0.5">
                Configure capstone demo fees in INR (or keep explicit <code>UNCONFIGURED</code>). Only affects new orders;
                existing order totals remain immutably snapshotted.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void loadPricing()}
              className="min-h-[40px] px-3.5 py-2 rounded-lg bg-surface-container-low border border-outline-variant text-sm font-medium text-on-surface inline-flex items-center gap-2 self-start"
            >
              <RefreshCw className="w-4 h-4" aria-hidden="true" />
              <span>Refresh</span>
            </button>
          </div>

          {pricingLoading ? (
            <div className="h-40 rounded-xl bg-surface-container animate-pulse" />
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {pricingOptions.map((opt) => {
                const saving = savingOption === opt.option;
                return (
                  <div
                    key={opt.option}
                    className="rounded-xl bg-surface-container-low border border-outline-variant p-4 flex flex-col gap-3"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <h2 className="text-sm font-bold text-on-surface">{opt.label}</h2>
                        <p className="text-[11px] font-mono text-outline">{opt.option}</p>
                      </div>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                          opt.feeStatus === 'CONFIGURED'
                            ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                            : 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                        }`}
                      >
                        {opt.feeStatus === 'CONFIGURED' ? fmtInr(opt.feeMinor) : 'UNCONFIGURED'}
                      </span>
                    </div>
                    <p className="text-xs text-on-surface-variant leading-relaxed">{opt.shortDescription}</p>
                    <div>
                      <label
                        htmlFor={`pricing-${opt.option}`}
                        className="text-[11px] font-semibold text-on-surface block mb-1"
                      >
                        Demo Fee (INR Rupees, e.g. 0 or 49.00)
                      </label>
                      <input
                        id={`pricing-${opt.option}`}
                        type="number"
                        step="0.01"
                        min="0"
                        value={pricingInputs[opt.option] ?? ''}
                        onChange={(e) => setPricingInputs((prev) => ({ ...prev, [opt.option]: e.target.value }))}
                        data-testid={`admin-pricing-input-${opt.option}`}
                        placeholder="Leave empty or reset for UNCONFIGURED"
                        className="w-full px-3 py-2 rounded-lg bg-surface-container-lowest border border-outline-variant text-xs text-on-surface outline-none"
                      />
                    </div>
                    <input
                      type="text"
                      value={pricingReasons[opt.option] ?? ''}
                      onChange={(e) => setPricingReasons((prev) => ({ ...prev, [opt.option]: e.target.value }))}
                      placeholder="Optional change audit note..."
                      className="w-full px-3 py-1.5 rounded-lg bg-surface-container-lowest border border-outline-variant text-[11px] text-on-surface outline-none"
                    />
                    <div className="flex flex-wrap gap-2 mt-auto">
                      <button
                        type="button"
                        disabled={saving}
                        data-testid={`admin-pricing-save-${opt.option}`}
                        onClick={() => void handleSavePricing(opt.option, false)}
                        className="flex-1 px-3 py-2 rounded-lg bg-primary text-on-primary text-xs font-bold disabled:opacity-50"
                      >
                        {saving ? 'Saving…' : 'Save Demo Fee'}
                      </button>
                      <button
                        type="button"
                        disabled={saving}
                        data-testid={`admin-pricing-reset-${opt.option}`}
                        onClick={() => void handleSavePricing(opt.option, true)}
                        className="px-3 py-2 rounded-lg bg-surface-container border border-outline-variant text-xs font-semibold text-on-surface disabled:opacity-50"
                      >
                        Unconfigure
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div className="border-t border-outline-variant pt-4 flex flex-col gap-2">
            <h2 className="text-sm font-bold text-on-surface">Immutable Demo Pricing Change History</h2>
            {pricingAudit.length === 0 ? (
              <p className="text-xs text-on-surface-variant">No pricing changes recorded yet (all modes start UNCONFIGURED).</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left text-[10px] uppercase tracking-wider text-outline border-b border-outline-variant">
                      <th className="py-2 pr-3">Option</th>
                      <th className="py-2 pr-3">Previous</th>
                      <th className="py-2 pr-3">New</th>
                      <th className="py-2 pr-3">Admin</th>
                      <th className="py-2 pr-3">Reason</th>
                      <th className="py-2">Changed At</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-outline-variant/40">
                    {pricingAudit.map((entry) => (
                      <tr key={entry.id}>
                        <td className="py-2 pr-3 font-mono font-semibold text-on-surface">{entry.fulfilmentOption}</td>
                        <td className="py-2 pr-3 text-on-surface-variant">
                          {entry.previousFeeStatus === 'CONFIGURED' ? fmtInr(entry.previousFeeMinor) : 'UNCONFIGURED'}
                        </td>
                        <td className="py-2 pr-3 font-bold text-on-surface">
                          {entry.newFeeStatus === 'CONFIGURED' ? fmtInr(entry.newFeeMinor) : 'UNCONFIGURED'}
                        </td>
                        <td className="py-2 pr-3 text-on-surface-variant">{entry.changedByEmail || entry.changedByAdminId.slice(0, 8)}</td>
                        <td className="py-2 pr-3 text-on-surface-variant">{entry.reason || '—'}</td>
                        <td className="py-2 text-outline">{fmtTs(entry.changedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {mode === 'UNPAID' && (
        <div className="bg-surface-container-lowest p-5 sm:p-6 rounded-xl border border-outline-variant flex flex-col gap-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-5 h-5 text-amber-600" aria-hidden="true" />
                <h1 className="font-display text-xl font-bold text-on-surface">
                  Unpaid &amp; Expired Orders Monitoring
                </h1>
              </div>
              <p className="text-sm text-on-surface-variant mt-0.5">
                Track accepted UPI orders awaiting payment, expired order reservation releases, late-capture reconciliation
                flags, and configurable soft checkout restrictions (no automatic monetary fines or permanent bans).
              </p>
            </div>
            <button
              type="button"
              onClick={() => void loadUnpaid()}
              className="min-h-[40px] px-3.5 py-2 rounded-lg bg-surface-container-low border border-outline-variant text-sm font-medium text-on-surface inline-flex items-center gap-2 self-start"
            >
              <RefreshCw className="w-4 h-4" aria-hidden="true" />
              <span>Refresh</span>
            </button>
          </div>

          {unpaidLoading || !unpaidData ? (
            <div className="h-40 rounded-xl bg-surface-container animate-pulse" />
          ) : (
            <>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3 tabular-nums">
                {[
                  { label: 'Awaiting Payment', value: unpaidData.summary.awaitingPaymentCount },
                  { label: 'Expired & Released', value: unpaidData.summary.expiredCount },
                  { label: 'Late Capture Flags', value: unpaidData.summary.lateCaptureCount },
                  { label: 'Soft-Restricted Buyers', value: unpaidData.summary.softRestrictedBuyersCount }
                ].map((s) => (
                  <div key={s.label} className="p-3 rounded-xl bg-surface-container-low border border-outline-variant">
                    <p className="text-[11px] font-semibold text-on-surface-variant">{s.label}</p>
                    <p className="font-display text-xl font-bold text-on-surface mt-0.5">{s.value}</p>
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div className="rounded-xl border border-outline-variant p-4 flex flex-col gap-2">
                  <h2 className="text-sm font-bold text-on-surface">Accepted — Awaiting Online Payment</h2>
                  {unpaidData.awaitingPaymentOrders.length === 0 ? (
                    <p className="text-xs text-on-surface-variant">No accepted UPI orders currently awaiting payment.</p>
                  ) : (
                    unpaidData.awaitingPaymentOrders.map((ord) => (
                      <div key={ord.orderId} className="p-3 rounded-lg bg-surface-container-low border border-surface-container text-xs">
                        <div className="flex justify-between gap-2">
                          <span className="font-mono font-bold">#{ord.orderId.slice(0, 8)} · {ord.storeName}</span>
                          <span className="font-bold">{fmtInr(ord.totalMinor)}</span>
                        </div>
                        <p className="text-[11px] text-amber-800 dark:text-amber-300 mt-1">
                          Due: {fmtTs(ord.paymentDueAt)} · {ord.fulfilmentOptionLabel}
                        </p>
                      </div>
                    ))
                  )}
                </div>

                <div className="rounded-xl border border-outline-variant p-4 flex flex-col gap-2">
                  <h2 className="text-sm font-bold text-on-surface">Expired Unpaid Orders &amp; Stock Releases</h2>
                  {unpaidData.expiredOrders.length === 0 ? (
                    <p className="text-xs text-on-surface-variant">No expired unpaid orders recorded.</p>
                  ) : (
                    unpaidData.expiredOrders.map((ord) => (
                      <div key={ord.orderId} className="p-3 rounded-lg bg-surface-container-low border border-surface-container text-xs">
                        <div className="flex justify-between gap-2">
                          <span className="font-mono font-bold">#{ord.orderId.slice(0, 8)} · {ord.storeName}</span>
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-error/10 text-error">
                            {ord.lateCaptureReconciliationRequired ? 'LATE CAPTURE REVIEW' : 'EXPIRED'}
                          </span>
                        </div>
                        <p className="text-[11px] text-on-surface-variant mt-1">
                          Expired: {fmtTs(ord.paymentExpiredAt)} · Stock reservation released.
                        </p>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div className="rounded-xl border border-outline-variant p-4 flex flex-col gap-2">
                <h2 className="text-sm font-bold text-on-surface">Repeated Unpaid Buyer History &amp; Soft Policy</h2>
                {unpaidData.buyerPolicies.length === 0 ? (
                  <p className="text-xs text-on-surface-variant">No buyers have unpaid order expiries on record.</p>
                ) : (
                  <div className="divide-y divide-outline-variant/40 text-xs">
                    {unpaidData.buyerPolicies.map((pol) => (
                      <div key={pol.buyerId} className="py-2.5 flex flex-wrap items-center justify-between gap-3">
                        <div>
                          <p className="font-mono font-bold text-on-surface">Buyer {pol.buyerId}</p>
                          <p className="text-[11px] text-on-surface-variant">
                            Expired Unpaid Orders: <strong>{pol.expiredUnpaidCount}</strong> · Last:{' '}
                            {fmtTs(pol.lastExpiredAt)}
                            {pol.restrictionReason ? ` · ${pol.restrictionReason}` : ''}
                          </p>
                        </div>
                        <button
                          type="button"
                          disabled={togglingBuyerId === pol.buyerId}
                          onClick={() => void handleToggleBuyerPolicy(pol)}
                          className={`px-3 py-1.5 rounded-lg text-xs font-bold ${
                            pol.softRestricted
                              ? 'bg-emerald-600 text-white'
                              : 'bg-surface-container border border-outline-variant text-on-surface'
                          }`}
                        >
                          {togglingBuyerId === pol.buyerId
                            ? 'Updating…'
                            : pol.softRestricted
                              ? 'Lift Soft Restriction'
                              : 'Apply Soft Restriction'}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
};
