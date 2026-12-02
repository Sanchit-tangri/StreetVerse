import React, { useCallback, useEffect, useState } from 'react';
import { AdminAccountPublic, hasAdminPermission } from '../../utils/adminSession';
import {
  AdminFinanceOverviewResponse,
  executeAdminSettlementTransferApi,
  fetchAdminFinanceOverview,
  initiateAdminOrderRefundApi,
  linkAdminSellerPayoutAccountApi,
  reconcileAdminTransferApi,
  syncAdminSellerPayoutAccountApi,
  syncAdminTransferSettlementApi
} from '../../utils/adminBilling';

export interface AdminFinanceTabProps {
  apiUrl: string;
  token: string;
  admin: AdminAccountPublic;
  onAuthExpired: (message?: string) => void;
  onOpenFulfilmentApproval?: () => void;
}

const INR = new Intl.NumberFormat('en-IN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
});

function formatInr(minor: number): string {
  return `₹${INR.format((minor || 0) / 100)}`;
}

function statusPillClass(status: string): string {
  switch (status) {
    case 'ACTIVATED':
    case 'TRANSFERRED':
    case 'PROCESSED':
    case 'ELIGIBLE':
    case 'ACTIVE':
      return 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30';
    case 'SUBMITTED':
    case 'UNDER_REVIEW':
    case 'PENDING_KYC':
    case 'TRANSFER_PENDING':
    case 'PENDING':
      return 'bg-blue-500/15 text-blue-700 dark:text-blue-300 border border-blue-500/30';
    case 'NEEDS_CLARIFICATION':
    case 'PENDING_ELIGIBILITY':
    case 'ON_HOLD':
    case 'PARTIALLY_REFUNDED':
      return 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30';
    case 'SUSPENDED':
    case 'FAILED':
    case 'DISABLED':
    case 'RECONCILIATION_REQUIRED':
    case 'CLAWBACK_REQUIRED':
      return 'bg-red-500/15 text-red-700 dark:text-red-300 border border-red-500/30';
    default:
      return 'bg-surface-container text-on-surface-variant border border-outline-variant';
  }
}

export const AdminFinanceTab: React.FC<AdminFinanceTabProps> = ({
  apiUrl,
  token,
  admin,
  onAuthExpired,
  onOpenFulfilmentApproval
}) => {
  const canManage = hasAdminPermission(admin, 'SUBSCRIPTION_PLAN_MANAGE');
  const [data, setData] = useState<AdminFinanceOverviewResponse | null>(null);
  const [statusFilter, setStatusFilter] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Refund prompt state
  const [refundOrder, setRefundOrder] = useState<{
    orderId: string;
    maxRefundableMinor: number;
    transferredMinor: number;
  } | null>(null);
  const [refundRupees, setRefundRupees] = useState('');
  const [refundReason, setRefundReason] = useState('');
  const [allowClawback, setAllowClawback] = useState(false);

  // Dashboard-assisted Linked Account linker state
  const [linkStore, setLinkStore] = useState<{ merchantId: string; businessName: string } | null>(null);
  const [linkAccId, setLinkAccId] = useState('');
  const [linkPrdId, setLinkPrdId] = useState('');
  const [linkConfirmActivated, setLinkConfirmActivated] = useState(false);

  const loadFinance = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await fetchAdminFinanceOverview({
      apiUrl,
      token,
      admin,
      status: statusFilter || undefined
    });
    setLoading(false);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok || !res.data) {
      setError(res.error || 'Failed to load marketplace finance overview.');
      return;
    }
    setData(res.data);
  }, [apiUrl, token, admin, statusFilter, onAuthExpired]);

  useEffect(() => {
    void loadFinance();
  }, [loadFinance]);

  const handleTransfer = async (obligationId: string) => {
    if (!canManage || busyId) return;
    setBusyId(obligationId);
    setNotice(null);
    const res = await executeAdminSettlementTransferApi({ apiUrl, token, admin, obligationId });
    setBusyId(null);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok || !res.data) {
      setNotice({ type: 'error', text: res.error || 'Settlement transfer failed.' });
      await loadFinance();
      return;
    }
    setNotice({
      type: res.data.reconciliationRequired ? 'error' : 'success',
      text: res.data.reconciliationRequired
        ? 'Transfer request timed out or returned ambiguous state — flagged RECONCILIATION_REQUIRED.'
        : 'Razorpay Route settlement transfer executed.'
    });
    await loadFinance();
  };

  const handleReconcile = async (obligationId: string) => {
    if (!canManage || busyId) return;
    setBusyId(obligationId);
    setNotice(null);
    const res = await reconcileAdminTransferApi({ apiUrl, token, admin, obligationId });
    setBusyId(null);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok || !res.data) {
      setNotice({ type: 'error', text: res.error || 'Failed to reconcile transfer.' });
      return;
    }
    setNotice({
      type: 'success',
      text: `Transfer reconciled cleanly (${res.data.resolvedStatus}).`
    });
    await loadFinance();
  };

  const handleSyncPayout = async (storeId: string) => {
    if (!canManage || busyId) return;
    setBusyId(storeId);
    setNotice(null);
    const res = await syncAdminSellerPayoutAccountApi({ apiUrl, token, admin, storeId });
    setBusyId(null);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok) {
      setNotice({ type: 'error', text: res.error || 'Could not sync seller payout account.' });
      return;
    }
    setNotice({
      type: 'success',
      text: 'Seller Razorpay Route linked-account status synced.'
    });
    await loadFinance();
  };

  const handleSyncTransfer = async (obligationId: string) => {
    if (!canManage || busyId) return;
    setBusyId(obligationId);
    setNotice(null);
    const res = await syncAdminTransferSettlementApi({ apiUrl, token, admin, obligationId });
    setBusyId(null);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok) {
      setNotice({ type: 'error', text: res.error || 'Could not sync Razorpay transfer status.' });
      return;
    }
    setNotice({ type: 'success', text: 'Synced Razorpay transfer & bank settlement state.' });
    await loadFinance();
  };

  const handleLinkSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!linkStore || !canManage || busyId) return;
    setBusyId(linkStore.merchantId);
    setNotice(null);
    const res = await linkAdminSellerPayoutAccountApi({
      apiUrl,
      token,
      admin,
      storeId: linkStore.merchantId,
      razorpayAccountId: linkAccId.trim(),
      razorpayProductId: linkPrdId.trim() || undefined,
      dashboardConfirmedActivated: linkConfirmActivated
    });
    setBusyId(null);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok) {
      setNotice({ type: 'error', text: res.error || 'Could not link Dashboard account.' });
      return;
    }
    setLinkStore(null);
    setLinkAccId('');
    setLinkPrdId('');
    setLinkConfirmActivated(false);
    setNotice({ type: 'success', text: 'Linked Razorpay Dashboard Route account cleanly.' });
    await loadFinance();
  };

  const handleSubmitRefund = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!refundOrder || !canManage || busyId) return;
    const rupeesNum = Number(refundRupees);
    const amountMinor = Math.round(rupeesNum * 100);
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || amountMinor > refundOrder.maxRefundableMinor) {
      setNotice({
        type: 'error',
        text: `Refund must be between ₹0.01 and ${formatInr(refundOrder.maxRefundableMinor)}.`
      });
      return;
    }
    setBusyId(refundOrder.orderId);
    setNotice(null);
    const res = await initiateAdminOrderRefundApi({
      apiUrl,
      token,
      admin,
      orderId: refundOrder.orderId,
      amountMinor,
      reason: refundReason,
      allowClawbackAdvance: allowClawback
    });
    setBusyId(null);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok) {
      setNotice({ type: 'error', text: res.error || 'Refund failed.' });
      return;
    }
    setRefundOrder(null);
    setRefundReason('');
    setRefundRupees('');
    setAllowClawback(false);
    setNotice({ type: 'success', text: 'Refund and settlement reversal processed.' });
    await loadFinance();
  };

  return (
    <div className="flex flex-col gap-5">
      <div className="bg-surface-container-lowest p-5 rounded-2xl border border-surface-container shadow-xs flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-headline-sm text-lg font-bold text-on-surface">
              Marketplace Finance, Route Settlements &amp; Ledger
            </h2>
            <p className="text-xs text-on-surface-variant mt-0.5">
              Oversight for subscriptions, captured UPI order payments, Razorpay Route linked accounts, transfers, reversals, and reconciliation.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {onOpenFulfilmentApproval && (
              <button
                type="button"
                onClick={onOpenFulfilmentApproval}
                className="px-3 py-1.5 rounded-xl bg-primary text-on-primary text-xs font-bold"
              >
                Payment &amp; Fulfilment Approval →
              </button>
            )}
            <button
              type="button"
              disabled={loading}
              onClick={() => void loadFinance()}
              className="px-3 py-1.5 rounded-xl bg-surface-container hover:bg-surface-container-high text-xs font-bold"
            >
              {loading ? 'Loading...' : 'Refresh'}
            </button>
          </div>
        </div>

        {error && (
          <div role="alert" className="rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-700 dark:text-red-300">
            {error}
          </div>
        )}
        {notice && (
          <div
            role={notice.type === 'error' ? 'alert' : 'status'}
            className={`rounded-xl border p-3 text-xs ${
              notice.type === 'error'
                ? 'border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300'
                : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
            }`}
          >
            {notice.text}
          </div>
        )}

        {data && (
          <>
            {/* Status & Commission Policy Strip */}
            <div className="grid grid-cols-1 md:grid-cols-4 gap-3 text-xs">
              <div className="rounded-xl border border-surface-container bg-surface-container-low p-3">
                <p className="text-[11px] font-semibold text-on-surface-variant uppercase">Environment &amp; Route</p>
                <p className="font-bold text-on-surface mt-1 uppercase">
                  {data.providerEnv} · {data.routeEnabled ? 'Route Enabled' : 'Route Disabled'}
                </p>
              </div>
              <div className="rounded-xl border border-surface-container bg-surface-container-low p-3">
                <p className="text-[11px] font-semibold text-on-surface-variant uppercase">Commission Policy</p>
                <p className="font-bold text-on-surface mt-1">
                  {data.commissionPolicy.status} ({data.commissionPolicy.bps} bps)
                </p>
              </div>
              <div className="rounded-xl border border-surface-container bg-surface-container-low p-3">
                <p className="text-[11px] font-semibold text-on-surface-variant uppercase">Seller Subscriptions</p>
                <p className="font-bold text-on-surface mt-1">
                  {data.subscriptionsSummary.activeCount} active · {data.subscriptionsSummary.attentionRequiredCount + data.subscriptionsSummary.haltedCount} alerts
                </p>
              </div>
              <div className="rounded-xl border border-surface-container bg-surface-container-low p-3">
                <p className="text-[11px] font-semibold text-on-surface-variant uppercase">Reconciliation Queue</p>
                <p className="font-bold text-on-surface mt-1">
                  {data.paymentsAndSettlementSummary.reconciliationCount} recon · {data.paymentsAndSettlementSummary.clawbackCount} clawback
                </p>
              </div>
            </div>

            {/* Financial Totals */}
            <div className="grid grid-cols-2 md:grid-cols-5 gap-3 text-xs">
              <div className="rounded-xl border border-surface-container bg-surface-container-low p-3">
                <p className="text-[11px] text-on-surface-variant">Captured Gross ({data.paymentsAndSettlementSummary.capturedOrdersCount})</p>
                <p className="text-base font-bold text-on-surface mt-1">
                  {formatInr(data.paymentsAndSettlementSummary.grossCapturedMinor)}
                </p>
              </div>
              <div className="rounded-xl border border-surface-container bg-surface-container-low p-3">
                <p className="text-[11px] text-on-surface-variant">Platform Commission</p>
                <p className="text-base font-bold text-on-surface mt-1">
                  {formatInr(data.paymentsAndSettlementSummary.commissionMinor)}
                </p>
              </div>
              <div className="rounded-xl border border-surface-container bg-surface-container-low p-3">
                <p className="text-[11px] text-on-surface-variant">Pending Seller Payout</p>
                <p className="text-base font-bold text-amber-700 dark:text-amber-300 mt-1">
                  {formatInr(data.paymentsAndSettlementSummary.pendingSettlementMinor)}
                </p>
              </div>
              <div className="rounded-xl border border-surface-container bg-surface-container-low p-3">
                <p className="text-[11px] text-on-surface-variant">Transferred via Route</p>
                <p className="text-base font-bold text-emerald-700 dark:text-emerald-300 mt-1">
                  {formatInr(data.paymentsAndSettlementSummary.transferredMinor)}
                </p>
              </div>
              <div className="rounded-xl border border-surface-container bg-surface-container-low p-3">
                <p className="text-[11px] text-on-surface-variant">Refunded / Reversed</p>
                <p className="text-base font-bold text-on-surface mt-1">
                  {formatInr(data.paymentsAndSettlementSummary.refundedMinor)} / {formatInr(data.paymentsAndSettlementSummary.reversedMinor)}
                </p>
              </div>
            </div>
          </>
        )}
      </div>

      {/* Refund Prompt Modal Inline */}
      {refundOrder && (
        <form
          onSubmit={handleSubmitRefund}
          className="bg-surface-container-lowest p-5 rounded-2xl border border-primary/40 flex flex-col gap-3 text-xs"
        >
          <div className="flex items-center justify-between">
            <h3 className="font-bold text-sm text-on-surface">
              Initiate Buyer Refund &amp; Route Reversal (Order {refundOrder.orderId.slice(0, 8)}…)
            </h3>
            <button
              type="button"
              onClick={() => setRefundOrder(null)}
              className="text-on-surface-variant hover:text-on-surface font-semibold"
            >
              Close
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="flex flex-col gap-1">
              <span className="font-semibold">Refund Amount in INR (Max {formatInr(refundOrder.maxRefundableMinor)})</span>
              <input
                required
                type="number"
                step="0.01"
                value={refundRupees}
                onChange={(e) => setRefundRupees(e.target.value)}
                className="px-3 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-on-surface"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="font-semibold">Reason</span>
              <input
                required
                placeholder="e.g. Order damaged / cancelled by operations"
                value={refundReason}
                onChange={(e) => setRefundReason(e.target.value)}
                className="px-3 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-on-surface"
              />
            </label>
          </div>
          {refundOrder.transferredMinor > 0 && (
            <label className="inline-flex items-center gap-2 text-xs text-on-surface-variant">
              <input
                type="checkbox"
                checked={allowClawback}
                onChange={(e) => setAllowClawback(e.target.checked)}
              />
              Allow buyer refund from platform balance &amp; flag CLAWBACK_REQUIRED if seller Route balance is insufficient
            </label>
          )}
          <div className="flex items-center gap-2">
            <button
              type="submit"
              disabled={busyId === refundOrder.orderId}
              className="px-4 py-2 rounded-xl bg-red-600 text-white font-bold disabled:opacity-50"
            >
              {busyId === refundOrder.orderId ? 'Refunding...' : 'Confirm Refund'}
            </button>
          </div>
        </form>
      )}

      {/* Settlement Obligations & Actions */}
      {data && (
        <div className="bg-surface-container-lowest p-5 rounded-2xl border border-surface-container shadow-xs flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-title-md text-on-surface font-bold">Order Settlement Obligations</h3>
            <div className="flex flex-wrap gap-1.5 text-xs">
              {['', 'ELIGIBLE', 'PENDING_ELIGIBILITY', 'TRANSFERRED', 'RECONCILIATION_REQUIRED', 'CLAWBACK_REQUIRED'].map((st) => (
                <button
                  key={st || 'ALL'}
                  type="button"
                  onClick={() => setStatusFilter(st)}
                  className={`px-2.5 py-1 rounded-lg font-semibold ${
                    statusFilter === st
                      ? 'bg-primary text-on-primary'
                      : 'bg-surface-container-low text-on-surface-variant hover:bg-surface-container'
                  }`}
                >
                  {st || 'All'}
                </button>
              ))}
            </div>
          </div>

          {data.obligations.length === 0 ? (
            <p className="text-xs text-on-surface-variant italic">No settlement obligations match the filter.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="min-w-full text-xs">
                <thead>
                  <tr className="text-left border-b border-surface-container text-on-surface-variant">
                    <th className="pb-2 pr-3 font-medium">Order / Merchant</th>
                    <th className="pb-2 pr-3 font-medium">Gross / Payable</th>
                    <th className="pb-2 pr-3 font-medium">Transferred / Refunded</th>
                    <th className="pb-2 pr-3 font-medium">Status</th>
                    <th className="pb-2 font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-surface-container">
                  {data.obligations.map((obl) => {
                    const maxRefund = obl.grossAmountMinor - obl.refundedAmountMinor;
                    return (
                      <tr key={obl.id}>
                        <td className="py-2.5 pr-3">
                          <div className="font-bold text-on-surface">{obl.merchantName || obl.merchantId.slice(0, 8)}</div>
                          <div className="font-mono text-[11px] text-on-surface-variant">{obl.orderId.slice(0, 8)}… · {obl.razorpayPaymentId}</div>
                        </td>
                        <td className="py-2.5 pr-3">
                          <div className="font-semibold text-on-surface">{formatInr(obl.grossAmountMinor)}</div>
                          <div className="text-[11px] text-on-surface-variant">Payable: {formatInr(obl.sellerPayableMinor)}</div>
                        </td>
                        <td className="py-2.5 pr-3">
                          <div className="font-semibold text-emerald-700 dark:text-emerald-300">{formatInr(obl.transferredAmountMinor)}</div>
                          <div className="text-[11px] text-on-surface-variant">Refunded: {formatInr(obl.refundedAmountMinor)}</div>
                        </td>
                        <td className="py-2.5 pr-3">
                          <span className={`inline-flex px-2 py-0.5 rounded-full text-[11px] font-semibold ${statusPillClass(obl.settlementStatus)}`}>
                            {obl.settlementStatus}
                          </span>
                          {obl.recipientSettlementStatus && (
                            <div className="text-[10px] text-on-surface-variant mt-0.5">
                              Bank: {obl.recipientSettlementStatus}
                              {obl.recipientSettlementId ? ` (${obl.recipientSettlementId})` : ''}
                            </div>
                          )}
                          {obl.lastError && <div className="text-[10px] text-red-600 dark:text-red-300 mt-0.5 max-w-[200px]">{obl.lastError}</div>}
                        </td>
                        <td className="py-2.5 flex flex-wrap gap-1.5">
                          {canManage && obl.settlementStatus === 'ELIGIBLE' && (
                            <button
                              type="button"
                              disabled={busyId === obl.id || !data.routeEnabled}
                              onClick={() => void handleTransfer(obl.id)}
                              className="px-2.5 py-1 rounded-lg bg-primary text-on-primary font-semibold disabled:opacity-50"
                            >
                              Settle
                            </button>
                          )}
                          {canManage &&
                            (obl.settlementStatus === 'TRANSFER_PENDING' ||
                              (obl.settlementStatus === 'TRANSFERRED' && obl.recipientSettlementStatus !== 'SETTLED')) && (
                              <button
                                type="button"
                                disabled={busyId === obl.id || !data.providerConfigured}
                                onClick={() => void handleSyncTransfer(obl.id)}
                                className="px-2.5 py-1 rounded-lg bg-surface-container hover:bg-surface-container-high font-semibold disabled:opacity-50"
                              >
                                Sync Transfer
                              </button>
                            )}
                          {canManage &&
                            (obl.settlementStatus === 'RECONCILIATION_REQUIRED' ||
                              obl.settlementStatus === 'TRANSFER_PENDING') && (
                              <button
                                type="button"
                                disabled={busyId === obl.id}
                                onClick={() => void handleReconcile(obl.id)}
                                className="px-2.5 py-1 rounded-lg bg-amber-600 text-white font-semibold disabled:opacity-50"
                              >
                                Reconcile
                              </button>
                            )}
                          {canManage && maxRefund > 0 && (
                            <button
                              type="button"
                              onClick={() => {
                                setRefundOrder({
                                  orderId: obl.orderId,
                                  maxRefundableMinor: maxRefund,
                                  transferredMinor: obl.transferredAmountMinor
                                });
                                setRefundRupees((maxRefund / 100).toFixed(2));
                              }}
                              className="px-2.5 py-1 rounded-lg border border-outline-variant bg-surface-container-low text-on-surface font-semibold"
                            >
                              Refund
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Seller Linked Accounts Oversight */}
      {data && (
        <div className="bg-surface-container-lowest p-5 rounded-2xl border border-surface-container shadow-xs flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-title-md text-on-surface font-bold">Seller KYC vs Razorpay Route Linked Accounts</h3>
            <span className="text-[11px] text-on-surface-variant">
              Onboarding Mode: {data.linkedAccountApiEnabled ? 'Route v2 API' : 'Dashboard-Assisted (create acc_... in Razorpay Dashboard)'}
            </span>
          </div>

          {linkStore && (
            <form onSubmit={handleLinkSubmit} className="rounded-xl border border-primary/40 bg-surface-container-low p-4 flex flex-col gap-3 text-xs">
              <div className="flex items-center justify-between">
                <p className="font-bold text-on-surface">Link Razorpay Dashboard Account for {linkStore.businessName}</p>
                <button type="button" onClick={() => setLinkStore(null)} className="text-on-surface-variant hover:text-on-surface font-semibold">
                  Close
                </button>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="flex flex-col gap-1">
                  <span className="font-semibold">Razorpay Linked Account ID (required)</span>
                  <input
                    required
                    placeholder="acc_..."
                    value={linkAccId}
                    onChange={(e) => setLinkAccId(e.target.value)}
                    className="px-3 py-2 rounded-xl bg-surface-container-lowest border border-outline-variant text-on-surface font-mono"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="font-semibold">Route Product ID (optional)</span>
                  <input
                    placeholder="acc_prd_..."
                    value={linkPrdId}
                    onChange={(e) => setLinkPrdId(e.target.value)}
                    className="px-3 py-2 rounded-xl bg-surface-container-lowest border border-outline-variant text-on-surface font-mono"
                  />
                </label>
              </div>
              <label className="inline-flex items-center gap-2 text-on-surface-variant">
                <input
                  type="checkbox"
                  checked={linkConfirmActivated}
                  onChange={(e) => setLinkConfirmActivated(e.target.checked)}
                />
                Confirm Razorpay Dashboard shows this Linked Account is Activated for Route payouts (when Read API is unavailable)
              </label>
              <button
                type="submit"
                disabled={busyId === linkStore.merchantId}
                className="self-start px-4 py-2 rounded-xl bg-primary text-on-primary font-bold disabled:opacity-50"
              >
                {busyId === linkStore.merchantId ? 'Linking...' : 'Save Linked Account ID'}
              </button>
            </form>
          )}

          <div className="overflow-x-auto">
            <table className="min-w-full text-xs">
              <thead>
                <tr className="text-left border-b border-surface-container text-on-surface-variant">
                  <th className="pb-2 pr-3 font-medium">Merchant</th>
                  <th className="pb-2 pr-3 font-medium">StreetVerse KYC</th>
                  <th className="pb-2 pr-3 font-medium">Route Onboarding</th>
                  <th className="pb-2 pr-3 font-medium">Route Activation</th>
                  <th className="pb-2 pr-3 font-medium">Account / Mode / Source</th>
                  <th className="pb-2 font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-surface-container">
                {data.sellerAccounts.map((sa) => (
                  <tr key={sa.merchantId}>
                    <td className="py-2 pr-3 font-semibold text-on-surface">{sa.businessName}</td>
                    <td className="py-2 pr-3">
                      <span className={`inline-flex px-2 py-0.5 rounded-full text-[11px] font-semibold ${statusPillClass(sa.streetverseIsVerified ? 'ACTIVATED' : 'PENDING_KYC')}`}>
                        {sa.streetverseIsVerified ? 'Verified Store' : 'Unverified Store'}
                      </span>
                    </td>
                    <td className="py-2 pr-3">
                      <span className={`inline-flex px-2 py-0.5 rounded-full text-[11px] font-semibold ${statusPillClass(sa.payoutAccount?.onboardingStatus || 'NOT_STARTED')}`}>
                        {sa.payoutAccount?.onboardingStatus || 'NOT_STARTED'}
                      </span>
                    </td>
                    <td className="py-2 pr-3">
                      <span className={`inline-flex px-2 py-0.5 rounded-full text-[11px] font-semibold ${statusPillClass(sa.payoutAccount?.activationStatus || 'INACTIVE')}`}>
                        {sa.payoutAccount?.activationStatus || 'INACTIVE'}
                      </span>
                    </td>
                    <td className="py-2 pr-3 font-mono text-[11px] text-on-surface-variant">
                      <div>
                        {sa.payoutAccount?.razorpayAccountId || '—'}
                        {sa.payoutAccount?.bankAccountLast4 ? ` · ••••${sa.payoutAccount.bankAccountLast4}` : ''}
                      </div>
                      {sa.payoutAccount && (
                        <div className="text-[10px]">
                          {sa.payoutAccount.onboardingMode || 'DASHBOARD_MANUAL'} · {sa.payoutAccount.verificationSource || 'NONE'}
                        </div>
                      )}
                    </td>
                    <td className="py-2 flex flex-wrap gap-1.5">
                      {canManage && (
                        <button
                          type="button"
                          onClick={() => {
                            setLinkStore({ merchantId: sa.merchantId, businessName: sa.businessName });
                            setLinkAccId(sa.payoutAccount?.razorpayAccountId || '');
                            setLinkPrdId(sa.payoutAccount?.razorpayProductId || '');
                            setLinkConfirmActivated(false);
                          }}
                          className="px-2.5 py-1 rounded-lg border border-outline-variant bg-surface-container-low font-semibold"
                        >
                          {sa.payoutAccount?.razorpayAccountId ? 'Edit Link' : 'Link acc_...'}
                        </button>
                      )}
                      {canManage && sa.payoutAccount?.razorpayAccountId && (
                        <button
                          type="button"
                          disabled={busyId === sa.merchantId || !data.providerConfigured}
                          onClick={() => void handleSyncPayout(sa.merchantId)}
                          className="px-2.5 py-1 rounded-lg bg-surface-container hover:bg-surface-container-high font-semibold disabled:opacity-50"
                        >
                          Sync
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
