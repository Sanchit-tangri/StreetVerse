import React, { useCallback, useEffect, useState } from 'react';
import Head from 'next/head';
import Link from 'next/link';
import { useRouter } from 'next/router';
import {
  BellRing,
  CheckSquare,
  Clock,
  CreditCard,
  Gavel,
  IndianRupee,
  Landmark,
  Package,
  RefreshCw,
  ShieldCheck,
  Truck
} from 'lucide-react';
import { useAdminSession } from '../../hooks/useAdminSession';
import { AdminAuthCard } from '../../components/admin/AdminAuthCard';
import { AdminPortalHeader } from '../../components/admin/AdminPortalHeader';
import { AdminOutboxTab } from '../../components/admin/AdminOutboxTab';
import { AdminCatalogueTab } from '../../components/admin/AdminCatalogueTab';
import { AdminSubscriptionPlansTab } from '../../components/admin/AdminSubscriptionPlansTab';
import { AdminFinanceTab } from '../../components/admin/AdminFinanceTab';
import { AdminDeliveriesTab } from '../../components/admin/AdminDeliveriesTab';
import { AdminFulfilmentTab } from '../../components/admin/AdminFulfilmentTab';
import {
  AdminQueueItem,
  AdminStoreWarning,
  fetchAdminOnboardingQueue,
  fetchAdminWarningsList,
  hasAdminPermission
} from '../../utils/adminSession';
import { fetchAdminFulfilmentQueue } from '../../utils/adminFulfilment';
import {
  formatCategoryLabel,
  getOnboardingStatusMeta,
  STORE_CATEGORY_OPTIONS,
  WARNING_SEVERITY_OPTIONS
} from '../../utils/onboardingConstants';

type AdminHubTab =
  | 'QUEUE'
  | 'COMPLIANCE'
  | 'OUTBOX'
  | 'CATALOGUE'
  | 'SUBSCRIPTIONS'
  | 'FINANCE'
  | 'DELIVERIES'
  | 'FULFILMENT_APPROVAL'
  | 'DELIVERY_PRICING'
  | 'UNPAID_EXPIRED';

const QUEUE_STATUS_TABS: ReadonlyArray<{ value: string; label: string }> = [
  { value: '', label: 'Active Queue' },
  { value: 'SUBMITTED', label: 'Submitted' },
  { value: 'UNDER_REVIEW', label: 'Under Review' },
  { value: 'MORE_INFO_REQUIRED', label: 'More Info' },
  { value: 'REVERIFICATION_REQUIRED', label: 'Re-verification' },
  { value: 'APPROVED', label: 'Approved' },
  { value: 'REJECTED', label: 'Rejected' },
  { value: 'SUSPENDED', label: 'Suspended' },
  { value: 'ALL', label: 'All Stores' }
];

export default function AdminOperationsDashboard() {
  const router = useRouter();
  const session = useAdminSession();
  const [activeTab, setActiveTab] = useState<AdminHubTab>('QUEUE');
  const [pendingFulfilmentCount, setPendingFulfilmentCount] = useState<number>(0);
  const initialReviewOrderId = typeof router.query.orderId === 'string' ? router.query.orderId.trim() : '';

  useEffect(() => {
    if (!router.isReady) return;
    const rawTab = typeof router.query.tab === 'string' ? router.query.tab.toUpperCase() : '';
    if (
      rawTab === 'QUEUE' ||
      rawTab === 'COMPLIANCE' ||
      rawTab === 'OUTBOX' ||
      rawTab === 'CATALOGUE' ||
      rawTab === 'SUBSCRIPTIONS' ||
      rawTab === 'FINANCE' ||
      rawTab === 'DELIVERIES' ||
      rawTab === 'FULFILMENT_APPROVAL' ||
      rawTab === 'DELIVERY_PRICING' ||
      rawTab === 'UNPAID_EXPIRED'
    ) {
      setActiveTab(rawTab);
    }
  }, [router.isReady, router.query.tab]);

  // Queue filters & state
  const [statusFilter, setStatusFilter] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [sortOrder, setSortOrder] = useState<'submitted_asc' | 'submitted_desc'>('submitted_asc');
  const [queueOffset, setQueueOffset] = useState(0);
  const queueLimit = 20;

  const [queueItems, setQueueItems] = useState<AdminQueueItem[]>([]);
  const [queueTotal, setQueueTotal] = useState(0);
  const [statusCounts, setStatusCounts] = useState<Record<string, number>>({});
  const [queueLoading, setQueueLoading] = useState(false);
  const [queueError, setQueueError] = useState<string | null>(null);

  // Compliance global warnings state
  const [warnStatus, setWarnStatus] = useState('OPEN');
  const [warnOverdueOnly, setWarnOverdueOnly] = useState(false);
  const [warnSeverity, setWarnSeverity] = useState('');
  const [warnOffset, setWarnOffset] = useState(0);
  const warnLimit = 25;
  const [warnings, setWarnings] = useState<
    Array<AdminStoreWarning & { businessName: string; category: string }>
  >([]);
  const [warningsTotal, setWarningsTotal] = useState(0);
  const [warningsLoading, setWarningsLoading] = useState(false);
  const [warningsError, setWarningsError] = useState<string | null>(null);

  const loadQueue = useCallback(async () => {
    if (session.status !== 'authenticated' || !session.token || !session.admin) return;
    if (!hasAdminPermission(session.admin, 'KYC_QUEUE_READ')) return;
    setQueueLoading(true);
    setQueueError(null);
    const res = await fetchAdminOnboardingQueue({
      apiUrl: session.apiUrl,
      token: session.token,
      status: statusFilter || undefined,
      category: categoryFilter || undefined,
      search: appliedSearch || undefined,
      sort: sortOrder,
      limit: queueLimit,
      offset: queueOffset
    });
    setQueueLoading(false);
    if (res.authExpired) {
      session.logout(res.error || undefined);
      return;
    }
    if (!res.ok || !res.data) {
      setQueueError(res.error || 'Failed to load onboarding review queue.');
      return;
    }
    setQueueItems(res.data.items);
    setQueueTotal(res.data.totalCount);
    setStatusCounts(res.data.statusCounts || {});
  }, [session, statusFilter, categoryFilter, appliedSearch, sortOrder, queueOffset]);

  const loadWarnings = useCallback(async () => {
    if (session.status !== 'authenticated' || !session.token || !session.admin) return;
    if (!hasAdminPermission(session.admin, 'STORE_COMPLIANCE_MANAGE')) return;
    setWarningsLoading(true);
    setWarningsError(null);
    const res = await fetchAdminWarningsList({
      apiUrl: session.apiUrl,
      token: session.token,
      status: warnStatus,
      overdueOnly: warnOverdueOnly,
      severity: warnSeverity || undefined,
      limit: warnLimit,
      offset: warnOffset
    });
    setWarningsLoading(false);
    if (res.authExpired) {
      session.logout(res.error || undefined);
      return;
    }
    if (!res.ok || !res.data) {
      setWarningsError(res.error || 'Failed to load compliance warnings.');
      return;
    }
    setWarnings(res.data.warnings);
    setWarningsTotal(res.data.totalCount);
  }, [session, warnStatus, warnOverdueOnly, warnSeverity, warnOffset]);

  useEffect(() => {
    if (session.status === 'authenticated' && activeTab === 'QUEUE') {
      void loadQueue();
    }
  }, [session.status, activeTab, loadQueue]);

  useEffect(() => {
    if (session.status === 'authenticated' && activeTab === 'COMPLIANCE') {
      void loadWarnings();
    }
  }, [session.status, activeTab, loadWarnings]);

  useEffect(() => {
    if (session.status !== 'authenticated' || !session.token || !session.admin) return;
    if (!hasAdminPermission(session.admin, 'DELIVERY_SIMULATION_MANAGE')) return;
    let cancelled = false;
    void fetchAdminFulfilmentQueue({
      apiUrl: session.apiUrl,
      token: session.token,
      section: 'PENDING_APPROVAL',
      limit: 1,
      offset: 0
    }).then((res) => {
      if (!cancelled && res.ok && res.data?.summary) {
        setPendingFulfilmentCount(res.data.summary.pendingApprovalCount);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [session.status, session.apiUrl, session.token, session.admin]);

  if (!session.authChecked) {
    return (
      <div className="min-h-screen bg-surface flex items-center justify-center text-sm text-on-surface">
        <span>Verifying Admin session...</span>
      </div>
    );
  }

  if (session.status === 'service_unavailable') {
    return (
      <div className="min-h-screen bg-surface flex items-center justify-center p-6 text-on-surface">
        <div className="max-w-md w-full bg-surface-container-lowest p-6 rounded-2xl border border-outline-variant text-center flex flex-col gap-3">
          <h2 className="font-display text-lg font-bold">Admin service unavailable</h2>
          <p className="text-sm text-on-surface-variant">
            {session.errorMessage || 'Unable to verify Admin session. Your token has been preserved.'}
          </p>
          <div className="flex justify-center gap-2 mt-2">
            <button
              type="button"
              onClick={() => void session.refresh()}
              className="min-h-[40px] px-4 py-2 rounded-xl bg-primary text-on-primary text-sm font-semibold"
            >
              Retry
            </button>
            <button
              type="button"
              onClick={() => session.logout()}
              className="min-h-[40px] px-4 py-2 rounded-xl border border-outline-variant bg-surface-container-low text-sm font-medium"
            >
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (session.status !== 'authenticated' || !session.admin || !session.token) {
    return (
      <AdminAuthCard
        sessionNotice={session.errorMessage}
        onLoginSuccess={session.acceptLogin}
      />
    );
  }

  const canReadQueue = hasAdminPermission(session.admin, 'KYC_QUEUE_READ');
  const canManageCompliance = hasAdminPermission(session.admin, 'STORE_COMPLIANCE_MANAGE');
  const canManageDeliveries = hasAdminPermission(session.admin, 'DELIVERY_SIMULATION_MANAGE');

  const navGroups: Array<{
    heading: string;
    items: Array<{
      id: AdminHubTab;
      label: string;
      visible: boolean;
      testId?: string;
      Icon: React.ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }>;
      badge?: number;
    }>;
  }> = [
      {
        heading: 'Merchant Oversight',
        items: [
          {
            id: 'QUEUE',
            label: `Verification Queue`,
            visible: canReadQueue,
            Icon: CheckSquare,
            badge: queueTotal > 0 ? queueTotal : undefined
          },
          {
            id: 'COMPLIANCE',
            label: 'Store Compliance',
            visible: canManageCompliance,
            Icon: Gavel
          }
        ]
      },
      {
        heading: 'Platform Operations',
        items: [
          {
            id: 'FULFILMENT_APPROVAL',
            label: 'Demo Ops · Payment & Fulfilment Approval',
            visible: canManageDeliveries,
            testId: 'admin-fulfilment-approval-tab',
            Icon: ShieldCheck,
            badge: pendingFulfilmentCount > 0 ? pendingFulfilmentCount : undefined
          },
          {
            id: 'CATALOGUE',
            label: 'Global Catalogue',
            visible: canReadQueue,
            Icon: Package
          },
          {
            id: 'SUBSCRIPTIONS',
            label: 'Subscription Plans',
            visible: canReadQueue,
            Icon: CreditCard
          },
          {
            id: 'FINANCE',
            label: 'Finance & Settlements',
            visible: canReadQueue,
            testId: 'admin-finance-tab',
            Icon: Landmark
          },
          {
            id: 'DELIVERIES',
            label: 'Delivery Operations',
            visible: canManageDeliveries,
            testId: 'admin-deliveries-tab',
            Icon: Truck
          },
          {
            id: 'DELIVERY_PRICING',
            label: 'Delivery Pricing (Demo)',
            visible: canManageDeliveries,
            testId: 'admin-delivery-pricing-tab',
            Icon: IndianRupee
          },
          {
            id: 'UNPAID_EXPIRED',
            label: 'Unpaid & Expired Orders',
            visible: canManageDeliveries,
            testId: 'admin-unpaid-expired-tab',
            Icon: Clock
          },
          {
            id: 'OUTBOX',
            label: 'Notification Outbox',
            visible: true,
            Icon: BellRing
          }
        ]
      }
    ];

  return (
    <div className="min-h-screen bg-surface text-on-surface flex flex-col">
      <Head>
        <title>Admin Operations — StreetVerse</title>
      </Head>

      <AdminPortalHeader
        admin={session.admin}
        subtitle="Operations & Moderation"
        onLogout={session.logout}
      />

      <main className="w-full flex-1 py-6">
        <div className="w-full max-w-7xl mx-auto px-4 sm:px-6 flex flex-col lg:flex-row gap-6 items-start">
          {/* Desktop Left Operations Rail & Mobile Scrollable Nav */}
          <aside className="w-full lg:w-72 shrink-0 lg:sticky lg:top-22 flex flex-col gap-4">
            <nav
              aria-label="Admin sections"
              className="flex lg:flex-col gap-1.5 bg-surface-container-lowest p-2 rounded-xl border border-outline-variant overflow-x-auto lg:overflow-x-visible"
            >
              {navGroups.map((group) => (
                <div key={group.heading} className="flex lg:flex-col gap-1 lg:mb-2 shrink-0 lg:w-full">
                  <span className="hidden lg:block px-3 py-1.5 text-xs font-semibold text-on-surface-variant">
                    {group.heading}
                  </span>
                  {group.items
                    .filter((item) => item.visible)
                    .map(({ id, label, testId, Icon, badge }) => {
                      const active = activeTab === id;
                      return (
                        <button
                          key={id}
                          type="button"
                          data-testid={testId}
                          aria-current={active ? 'page' : undefined}
                          onClick={() => setActiveTab(id)}
                          className={`shrink-0 whitespace-nowrap lg:shrink lg:w-full lg:whitespace-normal text-left leading-snug min-h-[42px] px-3 py-2 rounded-lg text-sm transition-colors flex items-center justify-between gap-2 ${active
                            ? 'bg-primary text-on-primary font-semibold'
                            : 'text-on-surface-variant hover:bg-surface-container-low hover:text-on-surface font-medium'
                            }`}
                        >
                          <span className="inline-flex items-center gap-2.5 min-w-0">
                            <Icon className="w-4 h-4 shrink-0" aria-hidden={true} />
                            <span>{label}</span>
                          </span>
                          {badge !== undefined && (
                            <span
                              className={`px-2 py-0.5 rounded-full text-xs font-bold tabular-nums ${active
                                ? 'bg-on-primary/20 text-on-primary'
                                : 'bg-surface-container text-on-surface'
                                }`}
                            >
                              {badge}
                            </span>
                          )}
                        </button>
                      );
                    })}
                </div>
              ))}
            </nav>
          </aside>

          {/* Main Operational Workspace */}
          <div className="flex-1 min-w-0 w-full flex flex-col gap-5">
            {activeTab === 'QUEUE' && canReadQueue && (
              <div className="bg-surface-container-lowest p-5 sm:p-6 rounded-xl border border-outline-variant flex flex-col gap-5">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div>
                    <h1 className="font-display text-xl font-bold text-on-surface">
                      Merchant KYC &amp; Onboarding Queue
                    </h1>
                    <p className="text-sm text-on-surface-variant mt-0.5">
                      Inspect store photos, premises proofs, and approve physical shop onboarding.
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

                {/* Queue Status Snapshot from live statusCounts */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 tabular-nums">
                  {[
                    { label: 'Submitted', value: statusCounts.SUBMITTED ?? 0 },
                    { label: 'Under Review', value: statusCounts.UNDER_REVIEW ?? 0 },
                    { label: 'Approved', value: statusCounts.APPROVED ?? 0 },
                    { label: 'Suspended', value: statusCounts.SUSPENDED ?? 0 }
                  ].map((stat) => (
                    <div
                      key={stat.label}
                      className="rounded-xl bg-surface-container-low border border-outline-variant px-3.5 py-3"
                    >
                      <span className="text-xs font-medium text-on-surface-variant block">
                        {stat.label}
                      </span>
                      <span className="font-display text-2xl font-bold text-on-surface mt-0.5 block">
                        {stat.value}
                      </span>
                    </div>
                  ))}
                </div>

                {/* Status Filter Row */}
                <div className="flex flex-wrap gap-1.5">
                  {QUEUE_STATUS_TABS.map((t) => {
                    const count = t.value && t.value !== 'ALL' ? statusCounts[t.value] : undefined;
                    const active = statusFilter === t.value;
                    return (
                      <button
                        key={t.value || 'DEFAULT'}
                        type="button"
                        onClick={() => {
                          setStatusFilter(t.value);
                          setQueueOffset(0);
                        }}
                        className={`min-h-[36px] px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${active
                          ? 'bg-primary text-on-primary border-primary'
                          : 'bg-surface-container-low text-on-surface-variant border-outline-variant hover:text-on-surface'
                          }`}
                      >
                        {t.label}
                        {count !== undefined ? ` (${count})` : ''}
                      </button>
                    );
                  })}
                </div>

                {/* Search & Sort Controls */}
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    setAppliedSearch(searchInput.trim());
                    setQueueOffset(0);
                  }}
                  className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-2.5"
                >
                  <input
                    type="text"
                    value={searchInput}
                    onChange={(e) => setSearchInput(e.target.value)}
                    placeholder="Search store name, PIN code, email..."
                    aria-label="Search merchant queue"
                    className="md:col-span-2 min-w-0 min-h-[42px] bg-surface-container-low border border-outline-variant rounded-lg px-3.5 py-2 text-sm text-on-surface"
                  />
                  <select
                    aria-label="Filter category"
                    value={categoryFilter}
                    onChange={(e) => {
                      setCategoryFilter(e.target.value);
                      setQueueOffset(0);
                    }}
                    className="min-w-0 min-h-[42px] bg-surface-container-low border border-outline-variant rounded-lg px-3 py-2 text-sm text-on-surface"
                  >
                    <option value="">All Categories</option>
                    {STORE_CATEGORY_OPTIONS.map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                  <div className="flex gap-2 min-w-0">
                    <select
                      aria-label="Sort queue"
                      value={sortOrder}
                      onChange={(e) => {
                        setSortOrder(e.target.value as 'submitted_asc' | 'submitted_desc');
                        setQueueOffset(0);
                      }}
                      className="flex-1 min-w-0 min-h-[42px] bg-surface-container-low border border-outline-variant rounded-lg px-3 py-2 text-sm text-on-surface"
                    >
                      <option value="submitted_asc">Oldest First</option>
                      <option value="submitted_desc">Newest First</option>
                    </select>
                    <button
                      type="submit"
                      className="min-h-[42px] px-4 py-2 rounded-lg bg-primary text-on-primary text-sm font-semibold shrink-0"
                    >
                      Search
                    </button>
                  </div>
                </form>

                {queueError && (
                  <div
                    role="alert"
                    className="p-3.5 rounded-xl bg-error-container border border-error/30 text-on-error-container text-sm font-medium"
                  >
                    {queueError}
                  </div>
                )}

                {queueLoading ? (
                  <div className="p-8 text-center text-sm text-on-surface-variant">
                    Loading merchant submissions...
                  </div>
                ) : queueItems.length === 0 ? (
                  <div className="p-8 rounded-xl bg-surface-container-low border border-outline-variant text-center text-sm text-on-surface-variant">
                    No store submissions match these filters.
                  </div>
                ) : (
                  <div className="flex flex-col gap-3">
                    {queueItems.map((item) => {
                      const stMeta = getOnboardingStatusMeta(item.onboardingStatus);
                      const sub = item.currentSubmission;
                      return (
                        <div
                          key={item.storeId}
                          className="p-4 rounded-xl bg-surface-container-low border border-outline-variant flex flex-col lg:flex-row lg:items-center justify-between gap-4"
                        >
                          <div className="flex flex-col gap-1.5 min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <Link
                                href={`/admin/stores/${item.storeId}`}
                                className="font-display text-base font-bold text-primary hover:underline"
                              >
                                {item.businessName}
                              </Link>
                              <span className={`px-2.5 py-0.5 rounded-full text-xs font-semibold ${stMeta.toneClass}`}>
                                {stMeta.label}
                              </span>
                              <span className="px-2.5 py-0.5 rounded-lg bg-surface-container text-xs font-medium text-on-surface-variant">
                                {formatCategoryLabel(item.category)}
                              </span>
                              {item.isResubmission && (
                                <span className="px-2.5 py-0.5 rounded-full bg-primary/10 text-primary text-xs font-semibold">
                                  Resubmission
                                </span>
                              )}
                              {item.reverificationRequired && (
                                <span className="px-2.5 py-0.5 rounded-full bg-tertiary-container text-on-tertiary-container text-xs font-semibold">
                                  Location Changed
                                </span>
                              )}
                            </div>
                            <p className="text-sm text-on-surface-variant truncate">
                              {item.currentLocation.address || 'No address saved'}
                              {item.currentLocation.pincode ? `, ${item.currentLocation.pincode}` : ''}
                              {item.primaryOwner ? ` — Owner: ${item.primaryOwner.email}` : ''}
                            </p>
                            {sub && (
                              <div className="flex flex-wrap items-center gap-3 text-xs text-on-surface-variant tabular-nums">
                                <span>Application v{sub.submissionVersion}</span>
                                <span>
                                  Mandatory docs: {sub.requiredDocumentSummary.mandatoryUploadedCount}/
                                  {sub.requiredDocumentSummary.mandatoryRequiredCount}
                                </span>
                                <span>Files: {sub.documentCount}</span>
                                {sub.submittedAt && (
                                  <span>Submitted {new Date(sub.submittedAt).toLocaleDateString()}</span>
                                )}
                              </div>
                            )}
                          </div>

                          <div className="flex items-center gap-2 shrink-0">
                            <Link
                              href={`/admin/stores/${item.storeId}?tab=compliance`}
                              className="min-h-[40px] px-3.5 py-2 rounded-lg bg-surface-container-lowest border border-outline-variant hover:border-primary text-xs font-semibold text-on-surface inline-flex items-center"
                            >
                              Compliance
                            </Link>
                            <Link
                              href={`/admin/stores/${item.storeId}`}
                              className="min-h-[40px] px-4 py-2 rounded-lg bg-primary text-on-primary text-xs font-semibold inline-flex items-center"
                            >
                              Inspect Store
                            </Link>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {queueTotal > queueLimit && (
                  <div className="flex items-center justify-between pt-3 border-t border-outline-variant text-sm">
                    <span className="text-on-surface-variant tabular-nums">
                      Showing {queueOffset + 1}–{Math.min(queueOffset + queueItems.length, queueTotal)} of {queueTotal}
                    </span>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        disabled={queueOffset === 0}
                        onClick={() => setQueueOffset(Math.max(0, queueOffset - queueLimit))}
                        className="min-h-[38px] px-3 py-1.5 rounded-lg bg-surface-container disabled:opacity-40 text-xs font-semibold"
                      >
                        Previous
                      </button>
                      <button
                        type="button"
                        disabled={queueOffset + queueLimit >= queueTotal}
                        onClick={() => setQueueOffset(queueOffset + queueLimit)}
                        className="min-h-[38px] px-3 py-1.5 rounded-lg bg-surface-container disabled:opacity-40 text-xs font-semibold"
                      >
                        Next
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {activeTab === 'COMPLIANCE' && canManageCompliance && (
              <div className="bg-surface-container-lowest p-5 sm:p-6 rounded-xl border border-outline-variant flex flex-col gap-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h1 className="font-display text-xl font-bold text-on-surface">
                      Store Compliance Warnings
                    </h1>
                    <p className="text-sm text-on-surface-variant mt-0.5">
                      Monitor open, overdue, and escalated compliance warnings across onboarded stores.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <select
                      aria-label="Filter warning status"
                      value={warnStatus}
                      onChange={(e) => {
                        setWarnStatus(e.target.value);
                        setWarnOffset(0);
                      }}
                      className="min-h-[40px] bg-surface-container-low border border-outline-variant rounded-lg px-3 py-1.5 text-sm"
                    >
                      <option value="OPEN">Open Warnings</option>
                      <option value="RESOLVED">Resolved Warnings</option>
                      <option value="ALL">All Statuses</option>
                    </select>
                    <select
                      aria-label="Filter warning severity"
                      value={warnSeverity}
                      onChange={(e) => {
                        setWarnSeverity(e.target.value);
                        setWarnOffset(0);
                      }}
                      className="min-h-[40px] bg-surface-container-low border border-outline-variant rounded-lg px-3 py-1.5 text-sm"
                    >
                      <option value="">All Severities</option>
                      {WARNING_SEVERITY_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                    <label className="inline-flex items-center gap-2 min-h-[40px] px-3 rounded-lg bg-surface-container-low border border-outline-variant text-sm font-medium cursor-pointer">
                      <input
                        type="checkbox"
                        checked={warnOverdueOnly}
                        onChange={(e) => {
                          setWarnOverdueOnly(e.target.checked);
                          setWarnOffset(0);
                        }}
                      />
                      <span>Overdue Only</span>
                    </label>
                  </div>
                </div>

                {warningsError && (
                  <div role="alert" className="p-3.5 rounded-xl bg-error-container border border-error/30 text-on-error-container text-sm font-medium">
                    {warningsError}
                  </div>
                )}

                {warningsLoading ? (
                  <div className="p-6 text-center text-sm text-on-surface-variant">Loading warnings...</div>
                ) : warnings.length === 0 ? (
                  <div className="p-6 rounded-xl bg-surface-container-low border border-outline-variant text-center text-sm text-on-surface-variant">
                    No warnings match these filters.
                  </div>
                ) : (
                  <div className="flex flex-col gap-3">
                    {warnings.map((w) => (
                      <div
                        key={w.id}
                        className="p-4 rounded-xl bg-surface-container-low border border-outline-variant flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                      >
                        <div>
                          <div className="flex items-center gap-2 flex-wrap">
                            <Link
                              href={`/admin/stores/${w.storeId}?tab=compliance`}
                              className="font-display text-base font-bold text-primary hover:underline"
                            >
                              {w.businessName} — Warning #{w.warningNumber}
                            </Link>
                            <span className="px-2.5 py-0.5 rounded-lg bg-surface-container-high font-semibold text-xs">
                              {w.status} / {w.severity}
                            </span>
                            {w.isOverdue && w.status === 'OPEN' && (
                              <span className="px-2.5 py-0.5 rounded-full bg-tertiary-container text-on-tertiary-container font-semibold text-xs">
                                Overdue
                              </span>
                            )}
                            {w.escalatedAt && (
                              <span className="px-2.5 py-0.5 rounded-full bg-error-container text-on-error-container font-semibold text-xs">
                                Escalated
                              </span>
                            )}
                          </div>
                          <p className="text-sm text-on-surface mt-1">{w.reason}</p>
                          <p className="text-xs text-on-surface-variant mt-1">
                            Category: {w.violationCategory} — Owner responses: {w.responses.length} — Issued{' '}
                            {new Date(w.issuedAt).toLocaleString()}
                          </p>
                        </div>
                        <Link
                          href={`/admin/stores/${w.storeId}?tab=compliance`}
                          className="min-h-[40px] px-4 py-2 rounded-lg bg-primary text-on-primary text-xs font-semibold shrink-0 inline-flex items-center self-start sm:self-center"
                        >
                          Manage Store
                        </Link>
                      </div>
                    ))}
                  </div>
                )}

                {warningsTotal > warnLimit && (
                  <div className="flex items-center justify-between pt-3 border-t border-outline-variant text-sm">
                    <span className="tabular-nums text-on-surface-variant">
                      Showing {warnOffset + 1}–{Math.min(warnOffset + warnings.length, warningsTotal)} of {warningsTotal}
                    </span>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        disabled={warnOffset === 0}
                        onClick={() => setWarnOffset(Math.max(0, warnOffset - warnLimit))}
                        className="min-h-[38px] px-3 py-1.5 rounded-lg bg-surface-container disabled:opacity-40 text-xs font-semibold"
                      >
                        Previous
                      </button>
                      <button
                        type="button"
                        disabled={warnOffset + warnLimit >= warningsTotal}
                        onClick={() => setWarnOffset(warnOffset + warnLimit)}
                        className="min-h-[38px] px-3 py-1.5 rounded-lg bg-surface-container disabled:opacity-40 text-xs font-semibold"
                      >
                        Next
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {activeTab === 'OUTBOX' && (
              <AdminOutboxTab
                apiUrl={session.apiUrl}
                token={session.token}
                onAuthExpired={session.logout}
              />
            )}

            {activeTab === 'CATALOGUE' && canReadQueue && (
              <AdminCatalogueTab
                apiUrl={session.apiUrl}
                token={session.token}
                admin={session.admin}
                onAuthExpired={session.logout}
              />
            )}

            {activeTab === 'SUBSCRIPTIONS' && canReadQueue && (
              <AdminSubscriptionPlansTab
                apiUrl={session.apiUrl}
                token={session.token}
                admin={session.admin}
                onAuthExpired={session.logout}
              />
            )}

            {activeTab === 'FINANCE' && canReadQueue && (
              <AdminFinanceTab
                apiUrl={session.apiUrl}
                token={session.token}
                admin={session.admin}
                onAuthExpired={session.logout}
                onOpenFulfilmentApproval={canManageDeliveries ? () => setActiveTab('FULFILMENT_APPROVAL') : undefined}
              />
            )}

            {activeTab === 'DELIVERIES' && canManageDeliveries && session.admin && session.token && (
              <AdminDeliveriesTab
                apiUrl={session.apiUrl}
                token={session.token}
                admin={session.admin}
                onAuthExpired={session.logout}
                onOpenFulfilmentApproval={() => setActiveTab('FULFILMENT_APPROVAL')}
              />
            )}

            {activeTab === 'FULFILMENT_APPROVAL' && canManageDeliveries && session.admin && session.token && (
              <AdminFulfilmentTab
                mode="APPROVAL"
                apiUrl={session.apiUrl}
                token={session.token}
                initialOrderId={initialReviewOrderId || undefined}
                onAuthExpired={session.logout}
                onPendingCountChange={setPendingFulfilmentCount}
              />
            )}

            {activeTab === 'DELIVERY_PRICING' && canManageDeliveries && session.admin && session.token && (
              <AdminFulfilmentTab
                mode="PRICING"
                apiUrl={session.apiUrl}
                token={session.token}
                onAuthExpired={session.logout}
              />
            )}

            {activeTab === 'UNPAID_EXPIRED' && canManageDeliveries && session.admin && session.token && (
              <AdminFulfilmentTab
                mode="UNPAID"
                apiUrl={session.apiUrl}
                token={session.token}
                onAuthExpired={session.logout}
              />
            )}
          </div>
        </div>
      </main>
    </div>
  );
}
