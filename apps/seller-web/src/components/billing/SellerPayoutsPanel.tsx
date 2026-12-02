import React, { useCallback, useEffect, useState } from 'react';
import {
  fetchSellerPayoutOverview,
  formatInrFromMinor,
  PayoutActivationStatus,
  PayoutOnboardingStatus,
  SellerPayoutOverviewResponse,
  submitSellerRouteOnboardingApi,
  syncSellerRouteAccountApi
} from '../../utils/sellerBilling';
import { AuthorizedSellerStore } from '../../utils/sellerSession';

interface SellerPayoutsPanelProps {
  apiUrl?: string;
  token: string;
  activeStore: AuthorizedSellerStore;
  onAuthExpired?: () => void;
}

function payoutBadgeClass(status: string): string {
  switch (status) {
    case 'ACTIVATED':
    case 'TRANSFERRED':
    case 'PROCESSED':
    case 'ELIGIBLE':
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

function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString('en-IN', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return iso;
  }
}

function onboardingStatusLabel(status: PayoutOnboardingStatus): string {
  const labels: Record<PayoutOnboardingStatus, string> = {
    NOT_STARTED: 'Not Started',
    DRAFT: 'Draft Saved',
    PENDING_DASHBOARD_CREATION: 'Pending Dashboard Linking',
    SUBMITTED: 'Submitted to Razorpay',
    UNDER_REVIEW: 'Under Razorpay Review',
    NEEDS_CLARIFICATION: 'Action Needed',
    ACTIVATED: 'Onboarding Approved',
    SUSPENDED: 'Suspended',
    FAILED: 'Failed'
  };
  return labels[status] || status;
}

function activationStatusLabel(status: PayoutActivationStatus): string {
  const labels: Record<PayoutActivationStatus, string> = {
    INACTIVE: 'Inactive',
    PENDING_KYC: 'Pending Route KYC',
    ACTIVATED: 'Ready for Payouts',
    SUSPENDED: 'Payouts Suspended',
    DISABLED: 'Disabled'
  };
  return labels[status] || status;
}

export function SellerPayoutsPanel({
  apiUrl,
  token,
  activeStore,
  onAuthExpired
}: SellerPayoutsPanelProps) {
  const [data, setData] = useState<SellerPayoutOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);

  const [showForm, setShowForm] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formMsg, setFormMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const [legalBusinessName, setLegalBusinessName] = useState(activeStore.businessName || '');
  const [businessType, setBusinessType] = useState('proprietorship');
  const [contactName, setContactName] = useState('');
  const [contactEmail, setContactEmail] = useState('');
  const [contactPhone, setContactPhone] = useState('');
  const [beneficiaryName, setBeneficiaryName] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [ifscCode, setIfscCode] = useState('');
  const [bankAccountLast4Hint, setBankAccountLast4Hint] = useState('');
  const [bankIfscPrefixHint, setBankIfscPrefixHint] = useState('');
  const [pan, setPan] = useState('');

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await fetchSellerPayoutOverview({ apiUrl, token, activeStore });
    setLoading(false);
    if (res.authExpired) {
      onAuthExpired?.();
      return;
    }
    if (!res.ok || !res.data) {
      setError(res.error || 'Unable to load store payout and settlement ledger.');
      return;
    }
    setData(res.data);
  }, [apiUrl, token, activeStore, onAuthExpired]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  async function handleSyncStatus() {
    setSyncing(true);
    setFormMsg(null);
    const res = await syncSellerRouteAccountApi({ apiUrl, token, activeStore });
    setSyncing(false);
    if (res.authExpired) {
      onAuthExpired?.();
      return;
    }
    if (!res.ok || !res.data) {
      setFormMsg({ type: 'error', text: res.error || 'Could not sync Razorpay Linked Account status.' });
      return;
    }
    setFormMsg({ type: 'success', text: 'Synced latest Razorpay Route Linked Account status.' });
    await loadOverview();
  }

  async function handleOnboardingSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setFormMsg(null);
    const apiOnboarding = Boolean(data?.linkedAccountApiEnabled);
    const res = await submitSellerRouteOnboardingApi({
      apiUrl,
      token,
      activeStore,
      payload: apiOnboarding
        ? {
            legalBusinessName,
            businessType,
            contactName,
            contactEmail,
            contactPhone,
            beneficiaryName,
            accountNumber,
            ifscCode,
            pan: pan.trim() || undefined
          }
        : {
            legalBusinessName,
            businessType,
            contactName,
            contactEmail,
            contactPhone,
            beneficiaryName: beneficiaryName.trim() || undefined,
            bankAccountLast4Hint: bankAccountLast4Hint.trim() || undefined,
            bankIfscPrefixHint: bankIfscPrefixHint.trim().toUpperCase() || undefined
          }
    });
    setSubmitting(false);
    if (res.authExpired) {
      onAuthExpired?.();
      return;
    }
    if (!res.ok || !res.data) {
      setFormMsg({ type: 'error', text: res.error || 'Failed to submit Route payout onboarding.' });
      return;
    }
    setAccountNumber('');
    setPan('');
    setShowForm(false);
    setFormMsg({
      type: 'success',
      text: apiOnboarding
        ? 'Payout details submitted to Razorpay Route. Bank account number was cleared from memory and only masked digits are saved.'
        : 'Payout readiness details saved. Your Razorpay Linked Account has NOT been created automatically — an admin will complete setup in Razorpay Dashboard and link your account ID.'
    });
    await loadOverview();
  }

  if (loading && !data) {
    return (
      <div className="flex items-center justify-center py-14">
        <div className="animate-spin rounded-full h-9 w-9 border-b-2 border-primary" />
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="rounded-2xl border border-red-500/30 bg-red-500/10 p-6 text-center">
        <p className="font-body-sm text-red-700 dark:text-red-300 mb-3">{error || 'Unable to load payouts.'}</p>
        <button
          type="button"
          onClick={() => void loadOverview()}
          className="px-4 py-2 rounded-xl bg-primary text-on-primary text-xs font-bold"
        >
          Retry
        </button>
      </div>
    );
  }

  const acct = data.payoutAccount;
  const s = data.summary;

  return (
    <div className="space-y-6">
      {/* Route Activation Banner */}
      {!data.routeEnabled && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-800 dark:text-amber-200 leading-relaxed">
          <p className="font-bold">Razorpay Route Settlement Is Currently Inactive</p>
          <p className="mt-1">
            Order payments captured via Razorpay Checkout are recorded safely in your Store Settlement Ledger below,
            while automated Route linked-account transfers remain paused pending platform Route activation.
          </p>
        </div>
      )}

      {/* Three Strictly Decoupled Compliance & Payout Status Cards */}
      <section className="rounded-2xl border border-surface-container bg-surface-container-low p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div>
            <h2 className="font-title-md text-on-surface font-bold">Verification &amp; Payout Readiness</h2>
            <p className="text-xs text-on-surface-variant mt-0.5">
              StreetVerse store approval and Razorpay Route payout activation are tracked independently.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {acct?.razorpayAccountId && data.providerConfigured && (
              <button
                type="button"
                disabled={syncing}
                onClick={() => void handleSyncStatus()}
                className="px-3 py-1.5 rounded-xl border border-outline-variant bg-surface-container-lowest text-xs font-semibold text-on-surface hover:bg-surface-container disabled:opacity-50"
              >
                {syncing ? 'Syncing...' : 'Sync Route Status'}
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowForm((v) => !v)}
              className="px-4 py-1.5 rounded-xl bg-primary text-on-primary text-xs font-bold hover:opacity-95"
            >
              {acct ? 'Update Payout Details' : 'Set Up Bank Payouts'}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
          <div className="rounded-xl border border-surface-container bg-surface-container-lowest p-4">
            <p className="text-[11px] font-semibold text-on-surface-variant uppercase">1. StreetVerse Store KYC</p>
            <div className="mt-2">
              <span className={`inline-flex px-2.5 py-0.5 rounded-full font-semibold ${payoutBadgeClass(data.streetverseKyc.isVerified ? 'ACTIVATED' : 'PENDING_KYC')}`}>
                {data.streetverseKyc.isVerified ? 'Approved to Sell' : 'Pending Verification'}
              </span>
            </div>
            <p className="text-[11px] text-on-surface-variant mt-2">
              Covers store storefront visibility only — does not enable bank settlements.
            </p>
          </div>

          <div className="rounded-xl border border-surface-container bg-surface-container-lowest p-4">
            <p className="text-[11px] font-semibold text-on-surface-variant uppercase">2. Razorpay Route Onboarding</p>
            <div className="mt-2">
              <span className={`inline-flex px-2.5 py-0.5 rounded-full font-semibold ${payoutBadgeClass(acct?.onboardingStatus || 'NOT_STARTED')}`}>
                {onboardingStatusLabel(acct?.onboardingStatus || 'NOT_STARTED')}
              </span>
            </div>
            <p className="text-[11px] text-on-surface-variant mt-2 font-mono">
              {acct?.razorpayAccountId || 'No linked account yet'}
            </p>
            {acct && (
              <p className="text-[10px] text-on-surface-variant mt-1">
                Mode: {acct.onboardingMode} · Verified by: {acct.verificationSource}
              </p>
            )}
          </div>

          <div className="rounded-xl border border-surface-container bg-surface-container-lowest p-4">
            <p className="text-[11px] font-semibold text-on-surface-variant uppercase">3. Razorpay Settlement Activation</p>
            <div className="mt-2">
              <span className={`inline-flex px-2.5 py-0.5 rounded-full font-semibold ${payoutBadgeClass(acct?.activationStatus || 'INACTIVE')}`}>
                {activationStatusLabel(acct?.activationStatus || 'INACTIVE')}
              </span>
            </div>
            <p className="text-[11px] text-on-surface-variant mt-2">
              {acct?.bankAccountLast4
                ? `Bank: ${acct.bankIfscPrefix || 'IFSC'} · Acct ••••${acct.bankAccountLast4}`
                : 'Settlement account not configured'}
            </p>
          </div>
        </div>

        {acct?.clarificationReason && (
          <div className="mt-3 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-200">
            <strong>Razorpay Clarification Note:</strong> {acct.clarificationReason}
          </div>
        )}

        {formMsg && (
          <div
            role={formMsg.type === 'error' ? 'alert' : 'status'}
            className={`mt-3 rounded-xl border p-3 text-xs ${
              formMsg.type === 'error'
                ? 'border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300'
                : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
            }`}
          >
            {formMsg.text}
          </div>
        )}

        {showForm && (
          <form onSubmit={handleOnboardingSubmit} className="mt-4 pt-4 border-t border-surface-container grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
            <div className="sm:col-span-2">
              <p className="text-[11px] text-on-surface-variant">
                {data.linkedAccountApiEnabled
                  ? 'Full bank account number and PAN are forwarded to Razorpay Route Linked Account Onboarding v2 and never persisted unmasked in StreetVerse.'
                  : 'Dashboard-Assisted Route Onboarding: Submit business contact info below (with optional last-4 bank hint only — do NOT enter full bank numbers here). An Admin will register your Linked Account inside Razorpay Dashboard and link your acc_... ID.'}
              </p>
            </div>
            <label className="flex flex-col gap-1">
              <span className="font-semibold text-on-surface">Legal Business Name</span>
              <input
                required
                value={legalBusinessName}
                onChange={(e) => setLegalBusinessName(e.target.value)}
                className="px-3 py-2 rounded-xl bg-surface-container-lowest border border-outline-variant text-on-surface"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="font-semibold text-on-surface">Business Type</span>
              <select
                value={businessType}
                onChange={(e) => setBusinessType(e.target.value)}
                className="px-3 py-2 rounded-xl bg-surface-container-lowest border border-outline-variant text-on-surface"
              >
                <option value="proprietorship">Proprietorship</option>
                <option value="partnership">Partnership</option>
                <option value="private_limited">Private Limited</option>
                <option value="llp">LLP</option>
                <option value="individual">Individual / Kirana</option>
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span className="font-semibold text-on-surface">Contact Name</span>
              <input
                required
                value={contactName}
                onChange={(e) => setContactName(e.target.value)}
                className="px-3 py-2 rounded-xl bg-surface-container-lowest border border-outline-variant text-on-surface"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="font-semibold text-on-surface">Contact Email</span>
              <input
                type="email"
                required
                value={contactEmail}
                onChange={(e) => setContactEmail(e.target.value)}
                className="px-3 py-2 rounded-xl bg-surface-container-lowest border border-outline-variant text-on-surface"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="font-semibold text-on-surface">Contact Phone</span>
              <input
                required
                value={contactPhone}
                onChange={(e) => setContactPhone(e.target.value)}
                className="px-3 py-2 rounded-xl bg-surface-container-lowest border border-outline-variant text-on-surface"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="font-semibold text-on-surface">
                Bank Beneficiary Name {data.linkedAccountApiEnabled ? '' : '(optional)'}
              </span>
              <input
                required={data.linkedAccountApiEnabled}
                value={beneficiaryName}
                onChange={(e) => setBeneficiaryName(e.target.value)}
                className="px-3 py-2 rounded-xl bg-surface-container-lowest border border-outline-variant text-on-surface"
              />
            </label>
            {data.linkedAccountApiEnabled ? (
              <>
                <label className="flex flex-col gap-1">
                  <span className="font-semibold text-on-surface">Bank Account Number</span>
                  <input
                    required
                    inputMode="numeric"
                    autoComplete="off"
                    value={accountNumber}
                    onChange={(e) => setAccountNumber(e.target.value)}
                    className="px-3 py-2 rounded-xl bg-surface-container-lowest border border-outline-variant text-on-surface"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="font-semibold text-on-surface">IFSC Code</span>
                  <input
                    required
                    placeholder="e.g. HDFC0001234"
                    value={ifscCode}
                    onChange={(e) => setIfscCode(e.target.value.toUpperCase())}
                    className="px-3 py-2 rounded-xl bg-surface-container-lowest border border-outline-variant text-on-surface uppercase"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="font-semibold text-on-surface">PAN (optional for stakeholder KYC)</span>
                  <input
                    placeholder="ABCDE1234F"
                    value={pan}
                    onChange={(e) => setPan(e.target.value.toUpperCase())}
                    className="px-3 py-2 rounded-xl bg-surface-container-lowest border border-outline-variant text-on-surface uppercase"
                  />
                </label>
              </>
            ) : (
              <>
                <label className="flex flex-col gap-1">
                  <span className="font-semibold text-on-surface">Bank Account Last 4 Digits Hint (optional)</span>
                  <input
                    maxLength={4}
                    placeholder="e.g. 7890"
                    value={bankAccountLast4Hint}
                    onChange={(e) => setBankAccountLast4Hint(e.target.value.replace(/[^0-9]/g, '').slice(0, 4))}
                    className="px-3 py-2 rounded-xl bg-surface-container-lowest border border-outline-variant text-on-surface"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="font-semibold text-on-surface">Bank IFSC Prefix Hint (optional 4 letters)</span>
                  <input
                    maxLength={4}
                    placeholder="e.g. HDFC"
                    value={bankIfscPrefixHint}
                    onChange={(e) => setBankIfscPrefixHint(e.target.value.replace(/[^A-Za-z]/g, '').slice(0, 4).toUpperCase())}
                    className="px-3 py-2 rounded-xl bg-surface-container-lowest border border-outline-variant text-on-surface uppercase"
                  />
                </label>
              </>
            )}
            <div className="sm:col-span-2 flex items-center gap-2 pt-2">
              <button
                type="submit"
                disabled={submitting || !data.routeEnabled}
                className="px-4 py-2 rounded-xl bg-primary text-on-primary font-bold disabled:opacity-50"
              >
                {submitting
                  ? 'Submitting...'
                  : data.linkedAccountApiEnabled
                    ? 'Submit to Razorpay Route'
                    : 'Save Payout Readiness Intake'}
              </button>
              <button
                type="button"
                onClick={() => setShowForm(false)}
                className="px-3 py-2 rounded-xl bg-surface-container text-on-surface font-semibold"
              >
                Cancel
              </button>
            </div>
          </form>
        )}
      </section>

      {/* Settlement Ledger Totals (strictly backed by PostgreSQL obligations) */}
      <section className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div className="rounded-xl border border-surface-container bg-surface-container-low p-4">
          <p className="text-[11px] font-semibold text-on-surface-variant">Captured UPI Sales ({s.capturedOrdersCount})</p>
          <p className="text-lg font-bold text-on-surface mt-1">{formatInrFromMinor(s.grossCapturedMinor)}</p>
        </div>
        <div className="rounded-xl border border-surface-container bg-surface-container-low p-4">
          <p className="text-[11px] font-semibold text-on-surface-variant">
            Platform Commission ({data.commissionPolicy.status})
          </p>
          <p className="text-lg font-bold text-on-surface mt-1">{formatInrFromMinor(s.commissionMinor)}</p>
        </div>
        <div className="rounded-xl border border-surface-container bg-surface-container-low p-4">
          <p className="text-[11px] font-semibold text-on-surface-variant">Pending Settlement</p>
          <p className="text-lg font-bold text-amber-700 dark:text-amber-300 mt-1">
            {formatInrFromMinor(s.pendingSettlementMinor)}
          </p>
        </div>
        <div className="rounded-xl border border-surface-container bg-surface-container-low p-4">
          <p className="text-[11px] font-semibold text-on-surface-variant">Transferred / Settled</p>
          <p className="text-lg font-bold text-emerald-700 dark:text-emerald-300 mt-1">
            {formatInrFromMinor(s.transferredMinor)}
          </p>
        </div>
      </section>

      {/* Store Order Settlement Obligations Table */}
      <section className="rounded-2xl border border-surface-container bg-surface-container-low p-5">
        <h3 className="font-title-md text-on-surface font-semibold mb-3">Order Settlement Obligations</h3>
        {data.obligations.length === 0 ? (
          <p className="text-xs text-on-surface-variant italic">
            No captured UPI order settlements recorded yet.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full text-xs">
              <thead>
                <tr className="text-left border-b border-surface-container text-on-surface-variant">
                  <th className="pb-2 pr-4 font-medium">Order</th>
                  <th className="pb-2 pr-4 font-medium">Gross</th>
                  <th className="pb-2 pr-4 font-medium">Seller Payable</th>
                  <th className="pb-2 pr-4 font-medium">Transferred</th>
                  <th className="pb-2 pr-4 font-medium">Refunded</th>
                  <th className="pb-2 font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-surface-container">
                {data.obligations.map((obl) => (
                  <tr key={obl.id}>
                    <td className="py-2.5 pr-4 font-mono text-on-surface">
                      {obl.orderId.slice(0, 8)}…
                      <div className="text-[10px] text-on-surface-variant">{formatDate(obl.createdAt)}</div>
                    </td>
                    <td className="py-2.5 pr-4 font-semibold text-on-surface">{formatInrFromMinor(obl.grossAmountMinor)}</td>
                    <td className="py-2.5 pr-4 font-semibold text-on-surface">{formatInrFromMinor(obl.sellerPayableMinor)}</td>
                    <td className="py-2.5 pr-4 text-emerald-700 dark:text-emerald-300 font-semibold">
                      {formatInrFromMinor(obl.transferredAmountMinor)}
                    </td>
                    <td className="py-2.5 pr-4 text-on-surface-variant">{formatInrFromMinor(obl.refundedAmountMinor)}</td>
                    <td className="py-2.5">
                      <span className={`inline-flex px-2 py-0.5 rounded-full text-[11px] font-semibold ${payoutBadgeClass(obl.settlementStatus)}`}>
                        {obl.settlementStatus}
                      </span>
                      <div className="text-[10px] text-on-surface-variant mt-0.5">
                        Bank payout: {obl.recipientSettlementStatus}
                        {obl.recipientSettlementId ? ` (${obl.recipientSettlementId})` : ''}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
