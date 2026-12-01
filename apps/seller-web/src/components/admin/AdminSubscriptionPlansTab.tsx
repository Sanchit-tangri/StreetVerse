import React, { useCallback, useEffect, useState } from 'react';
import { AdminAccountPublic, hasAdminPermission } from '../../utils/adminSession';
import {
  activateAdminSubscriptionPlanApi,
  AdminSubscriptionPlanRecord,
  archiveAdminSubscriptionPlanApi,
  createAdminSubscriptionPlanApi,
  fetchAdminSubscriptionPlans,
  SubscriptionBillingPeriod
} from '../../utils/adminBilling';

export interface AdminSubscriptionPlansTabProps {
  apiUrl: string;
  token: string;
  admin: AdminAccountPublic;
  onAuthExpired: (message?: string) => void;
}

export const AdminSubscriptionPlansTab: React.FC<AdminSubscriptionPlansTabProps> = ({
  apiUrl,
  token,
  admin,
  onAuthExpired
}) => {
  const canManage = hasAdminPermission(admin, 'SUBSCRIPTION_PLAN_MANAGE');

  const [plans, setPlans] = useState<AdminSubscriptionPlanRecord[]>([]);
  const [providerEnv, setProviderEnv] = useState<'test' | 'live'>('test');
  const [providerConfigured, setProviderConfigured] = useState<boolean>(false);
  const [enforcementEnabled, setEnforcementEnabled] = useState<boolean>(false);
  const [statusTotals, setStatusTotals] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [busyPlanId, setBusyPlanId] = useState<string | null>(null);

  // Create form (zero pre-seeded or hardcoded commercial prices)
  const [planCode, setPlanCode] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [description, setDescription] = useState('');
  const [billingPeriod, setBillingPeriod] = useState<SubscriptionBillingPeriod>('MONTHLY');
  const [intervalCount, setIntervalCount] = useState('1');
  const [priceRupees, setPriceRupees] = useState('');
  const [razorpayPlanId, setRazorpayPlanId] = useState('');
  const [activateImmediately, setActivateImmediately] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const loadPlans = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await fetchAdminSubscriptionPlans({ apiUrl, token, admin });
    setLoading(false);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok || !res.data) {
      setError(res.error || 'Failed to load subscription plans.');
      return;
    }
    setPlans(res.data.plans);
    setProviderEnv(res.data.providerEnv);
    setProviderConfigured(res.data.providerConfigured);
    setEnforcementEnabled(res.data.subscriptionEnforcementEnabled);
    setStatusTotals(res.data.statusTotals || {});
  }, [apiUrl, token, admin, onAuthExpired]);

  useEffect(() => {
    void loadPlans();
  }, [loadPlans]);

  const handleCreatePlan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManage || submitting) return;
    setError(null);
    setSuccessMsg(null);

    const parsedRupees = Number(priceRupees);
    const priceMinor = Number.isFinite(parsedRupees) ? Math.round(parsedRupees * 100) : 0;
    if (!Number.isSafeInteger(priceMinor) || priceMinor <= 0) {
      setError('Enter an explicit positive price in INR (matching the Razorpay Dashboard Plan).');
      return;
    }

    setSubmitting(true);
    const res = await createAdminSubscriptionPlanApi({
      apiUrl,
      token,
      admin,
      payload: {
        planCode: planCode.trim().toUpperCase(),
        displayName: displayName.trim(),
        description: description.trim() || undefined,
        billingPeriod,
        intervalCount: Number(intervalCount) || 1,
        priceMinor,
        razorpayPlanId: razorpayPlanId.trim(),
        activate: activateImmediately
      }
    });
    setSubmitting(false);

    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok || !res.data) {
      setError(res.error || 'Failed to validate and register Razorpay subscription plan.');
      return;
    }

    setSuccessMsg(
      `Plan "${res.data.plan.planCode}" verified against Razorpay (${res.data.plan.providerEnv}) and saved as ${res.data.plan.status}.`
    );
    setPlanCode('');
    setDisplayName('');
    setDescription('');
    setPriceRupees('');
    setRazorpayPlanId('');
    await loadPlans();
  };

  const handleActivate = async (planId: string) => {
    if (!canManage || busyPlanId) return;
    setBusyPlanId(planId);
    setError(null);
    setSuccessMsg(null);
    const res = await activateAdminSubscriptionPlanApi({ apiUrl, token, admin, planId });
    setBusyPlanId(null);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok || !res.data) {
      setError(res.error || 'Failed to verify and activate plan.');
      return;
    }
    setSuccessMsg(`Plan "${res.data.plan.planCode}" verified and activated.`);
    await loadPlans();
  };

  const handleArchive = async (planId: string) => {
    if (!canManage || busyPlanId) return;
    setBusyPlanId(planId);
    setError(null);
    setSuccessMsg(null);
    const res = await archiveAdminSubscriptionPlanApi({ apiUrl, token, admin, planId });
    setBusyPlanId(null);
    if (res.authExpired) {
      onAuthExpired(res.error || undefined);
      return;
    }
    if (!res.ok || !res.data) {
      setError(res.error || 'Failed to archive plan.');
      return;
    }
    setSuccessMsg(`Plan "${res.data.plan.planCode}" archived cleanly (historical subscriptions preserved).`);
    await loadPlans();
  };

  return (
    <div className="bg-surface-container-lowest p-space-lg rounded-2xl border border-surface-container shadow-xs flex flex-col gap-space-md">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div>
          <h2 className="font-headline-sm text-lg font-bold text-on-surface">
            Merchant Subscription Plans (Razorpay)
          </h2>
          <p className="text-xs text-on-surface-variant mt-0.5">
            Register, provider-verify, activate, and archive store subscription plans. Plan pricing and billing interval become immutable once linked to Razorpay.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadPlans()}
          disabled={loading}
          className="px-3 py-1.5 rounded-xl bg-surface-container hover:bg-surface-container-high text-xs font-bold inline-flex items-center gap-1 self-start"
        >
          <span className="material-symbols-outlined text-sm w-4 overflow-hidden text-center">refresh</span>
          <span>Refresh</span>
        </button>
      </div>

      {/* Environment & Flag Banner */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-2 text-xs">
        <div className="rounded-xl bg-surface-container-low border border-surface-container p-3">
          <p className="text-[11px] font-semibold text-outline uppercase">Razorpay Environment</p>
          <p className="font-bold text-on-surface mt-0.5 uppercase">
            {providerEnv} · {providerConfigured ? 'Keys Configured' : 'Keys Not Configured'}
          </p>
        </div>
        <div className="rounded-xl bg-surface-container-low border border-surface-container p-3">
          <p className="text-[11px] font-semibold text-outline uppercase">Enforcement Flag</p>
          <p className="font-bold text-on-surface mt-0.5">
            {enforcementEnabled ? 'ENABLED' : 'OFF (Default — Store discovery unchanged)'}
          </p>
        </div>
        <div className="rounded-xl bg-surface-container-low border border-surface-container p-3">
          <p className="text-[11px] font-semibold text-outline uppercase">Store Subscriptions Summary</p>
          <p className="font-bold text-on-surface mt-0.5">
            {Object.keys(statusTotals).length === 0
              ? 'No subscriptions yet'
              : Object.entries(statusTotals)
                  .map(([st, cnt]) => `${st}: ${cnt}`)
                  .join(' · ')}
          </p>
        </div>
      </div>

      {!providerConfigured && (
        <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 p-3 text-xs text-amber-800 dark:text-amber-200 font-medium">
          Razorpay API credentials are not configured on the gateway server (`PROVIDER_NOT_CONFIGURED`). Creating or verifying provider-linked plans requires valid server-side `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`.
        </div>
      )}

      {error && (
        <div role="alert" className="rounded-xl bg-error/10 border border-error/30 p-3 text-xs font-semibold text-error">
          {error}
        </div>
      )}
      {successMsg && (
        <div role="status" className="rounded-xl bg-secondary/10 border border-secondary/30 p-3 text-xs font-semibold text-secondary">
          {successMsg}
        </div>
      )}

      {/* Register & Verify New Plan Form */}
      {canManage && (
        <form
          onSubmit={(e) => void handleCreatePlan(e)}
          className="rounded-2xl bg-surface-container-low border border-surface-container p-space-md flex flex-col gap-3"
        >
          <h3 className="text-xs font-bold uppercase tracking-wider text-on-surface">
            Register &amp; Provider-Verify Plan ({providerEnv} mode)
          </h3>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
            <div>
              <label htmlFor="admin-plan-code" className="block font-semibold mb-1">
                Unique Plan Code
              </label>
              <input
                id="admin-plan-code"
                type="text"
                required
                value={planCode}
                onChange={(e) => setPlanCode(e.target.value)}
                placeholder="e.g. STORE_PRO_MONTHLY"
                className="w-full rounded-xl border border-surface-container bg-surface-container-lowest px-3 py-2"
              />
            </div>

            <div>
              <label htmlFor="admin-plan-name" className="block font-semibold mb-1">
                Display Name
              </label>
              <input
                id="admin-plan-name"
                type="text"
                required
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="e.g. Store Monthly Plan"
                className="w-full rounded-xl border border-surface-container bg-surface-container-lowest px-3 py-2"
              />
            </div>

            <div>
              <label htmlFor="admin-plan-rzp-id" className="block font-semibold mb-1">
                Razorpay Plan ID
              </label>
              <input
                id="admin-plan-rzp-id"
                type="text"
                required
                value={razorpayPlanId}
                onChange={(e) => setRazorpayPlanId(e.target.value)}
                placeholder="plan_..."
                className="w-full rounded-xl border border-surface-container bg-surface-container-lowest px-3 py-2 font-mono"
              />
            </div>

            <div>
              <label htmlFor="admin-plan-period" className="block font-semibold mb-1">
                Billing Period
              </label>
              <select
                id="admin-plan-period"
                value={billingPeriod}
                onChange={(e) => setBillingPeriod(e.target.value as SubscriptionBillingPeriod)}
                className="w-full rounded-xl border border-surface-container bg-surface-container-lowest px-3 py-2"
              >
                <option value="MONTHLY">MONTHLY</option>
                <option value="YEARLY">YEARLY</option>
              </select>
            </div>

            <div>
              <label htmlFor="admin-plan-interval" className="block font-semibold mb-1">
                Interval Count
              </label>
              <input
                id="admin-plan-interval"
                type="number"
                min={1}
                max={12}
                required
                value={intervalCount}
                onChange={(e) => setIntervalCount(e.target.value)}
                className="w-full rounded-xl border border-surface-container bg-surface-container-lowest px-3 py-2"
              />
            </div>

            <div>
              <label htmlFor="admin-plan-price" className="block font-semibold mb-1">
                Price (INR ₹) — Matches Razorpay Plan
              </label>
              <input
                id="admin-plan-price"
                type="number"
                step="0.01"
                min="1"
                required
                value={priceRupees}
                onChange={(e) => setPriceRupees(e.target.value)}
                placeholder="Enter exact Razorpay plan price"
                className="w-full rounded-xl border border-surface-container bg-surface-container-lowest px-3 py-2"
              />
            </div>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Optional description shown to Store Owners..."
              aria-label="Plan description"
              className="flex-1 rounded-xl border border-surface-container bg-surface-container-lowest px-3 py-2 text-xs"
            />
            <label className="inline-flex items-center gap-2 text-xs font-semibold">
              <input
                type="checkbox"
                checked={activateImmediately}
                onChange={(e) => setActivateImmediately(e.target.checked)}
              />
              <span>Activate immediately after verification</span>
            </label>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-2 rounded-xl bg-primary text-on-primary text-xs font-bold disabled:opacity-50"
            >
              {submitting ? 'Verifying & Saving...' : 'Verify & Register Plan'}
            </button>
          </div>
        </form>
      )}

      {/* Plans Table */}
      {loading ? (
        <div className="p-6 text-center text-xs text-on-surface-variant">Loading subscription plans...</div>
      ) : plans.length === 0 ? (
        <div className="p-6 rounded-xl bg-surface-container-low border border-dashed border-surface-container text-center text-xs text-on-surface-variant">
          No merchant subscription plans have been configured yet. Commercial prices must be explicitly created in Razorpay Dashboard and verified above.
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {plans.map((plan) => (
            <div
              key={plan.id}
              data-testid={`admin-plan-row-${plan.planCode}`}
              className="rounded-xl bg-surface-container-low border border-outline-variant p-space-md flex flex-col md:flex-row md:items-center justify-between gap-3 text-xs"
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-bold text-sm text-on-surface">{plan.displayName}</span>
                  <span className="px-2 py-0.5 rounded-full font-mono text-[11px] bg-surface-container text-on-surface">
                    {plan.planCode}
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${
                      plan.status === 'ACTIVE'
                        ? 'bg-secondary/15 text-secondary'
                        : plan.status === 'DRAFT'
                          ? 'bg-amber-500/15 text-amber-800 dark:text-amber-200'
                          : 'bg-surface-container-high text-on-surface-variant'
                    }`}
                  >
                    {plan.status}
                  </span>
                  <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-primary/10 text-primary uppercase">
                    {plan.providerEnv}
                  </span>
                </div>
                <p className="text-on-surface-variant mt-1">
                  ₹{(plan.priceMinor / 100).toFixed(2)} {plan.currency} · Every {plan.intervalCount}{' '}
                  {plan.billingPeriod === 'MONTHLY' ? 'month(s)' : 'year(s)'} · Razorpay ID:{' '}
                  <code className="font-mono">{plan.razorpayPlanId}</code>
                </p>
                {plan.subscriptionCounts && Object.keys(plan.subscriptionCounts).length > 0 && (
                  <p className="text-[11px] text-outline mt-0.5">
                    Subscriptions:{' '}
                    {Object.entries(plan.subscriptionCounts)
                      .map(([k, v]) => `${k}: ${v}`)
                      .join(' · ')}
                  </p>
                )}
              </div>

              {canManage && (
                <div className="flex items-center gap-2 shrink-0">
                  {plan.status === 'DRAFT' && (
                    <button
                      type="button"
                      disabled={busyPlanId === plan.id}
                      onClick={() => void handleActivate(plan.id)}
                      className="px-3 py-1.5 rounded-lg bg-secondary text-on-secondary font-bold disabled:opacity-40"
                    >
                      Verify &amp; Activate
                    </button>
                  )}
                  {plan.status !== 'ARCHIVED' && (
                    <button
                      type="button"
                      disabled={busyPlanId === plan.id}
                      onClick={() => void handleArchive(plan.id)}
                      className="px-3 py-1.5 rounded-lg bg-error/15 text-error font-bold disabled:opacity-40"
                    >
                      Archive
                    </button>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
