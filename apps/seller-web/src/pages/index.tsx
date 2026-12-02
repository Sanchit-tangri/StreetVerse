import React, { useState, useEffect, useCallback } from 'react';
import Head from 'next/head';
import Link from 'next/link';
import { useRouter } from 'next/router';
import {
  Bell,
  Boxes,
  CheckCircle2,
  CreditCard,
  Home,
  LogOut,
  Package,
  ShieldAlert,
  ShieldCheck,
  ShoppingBag,
  Store
} from 'lucide-react';
import { SellerAuth } from '../components/auth/SellerAuth';
import { AppearanceToggle } from '../components/common/AppearanceToggle';
import { BrandLogo } from '../components/common/BrandLogo';
import { SellerHomeWorkspace, SellerTabTarget } from '../components/seller/SellerHomeWorkspace';
import { SellerOnboardingWorkspace } from '../components/onboarding/SellerOnboardingWorkspace';
import { SellerComplianceWorkspace } from '../components/onboarding/SellerComplianceWorkspace';
import { OwnerNotificationsWorkspace } from '../components/onboarding/OwnerNotificationsWorkspace';
import { SellerCatalogueWorkspace } from '../components/catalogue/SellerCatalogueWorkspace';
import { SellerInventoryWorkspace } from '../components/inventory/SellerInventoryWorkspace';
import { SellerOrdersWorkspace } from '../components/orders/SellerOrdersWorkspace';
import { SellerBillingWorkspace } from '../components/billing/SellerBillingWorkspace';
import {
  resolveSellerKycDisplayStatus,
  SellerKycSubmission
} from '../utils/kycUpload';
import {
  AuthorizedSellerStore,
  canManageStoreKyc,
  clearSellerSession,
  hydrateSellerSession,
  resolveSellerApiUrl,
  SellerAccountProfile,
  switchSelectedSellerStore
} from '../utils/sellerSession';
import {
  fetchAccountUnreadSummary,
  fetchSellerOnboardingOverview,
  fetchSellerOnboardingSubmissions
} from '../utils/sellerOnboarding';
import {
  formatCategoryLabel,
  getOnboardingStatusMeta
} from '../utils/onboardingConstants';

type SellerPortalTab = SellerTabTarget;

const NAV_ITEMS: ReadonlyArray<{
  id: SellerPortalTab;
  label: string;
  Icon: React.ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }>;
}> = [
    { id: 'HOME', label: 'Home', Icon: Home },
    { id: 'ORDERS', label: 'Orders', Icon: ShoppingBag },
    { id: 'CATALOGUE', label: 'Products', Icon: Package },
    { id: 'INVENTORY', label: 'Inventory', Icon: Boxes },
    { id: 'ONBOARDING', label: 'Store Profile', Icon: Store },
    { id: 'COMPLIANCE', label: 'Compliance', Icon: ShieldAlert },
    { id: 'NOTIFICATIONS', label: 'Notifications', Icon: Bell },
    { id: 'BILLING', label: 'Billing', Icon: CreditCard }
  ];

export default function SellerDashboard() {
  const router = useRouter();
  const [sellerAccount, setSellerAccount] = useState<SellerAccountProfile | null>(null);
  const [authorizedStores, setAuthorizedStores] = useState<AuthorizedSellerStore[]>([]);
  const [activeStore, setActiveStore] = useState<AuthorizedSellerStore | null>(null);
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [sessionStatus, setSessionStatus] = useState<
    'unauthenticated' | 'authenticated' | 'no_stores' | 'service_unavailable'
  >('unauthenticated');
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [activeTab, setActiveTab] = useState<SellerPortalTab>('HOME');

  const [onboardingStatus, setOnboardingStatus] = useState<string | null>(null);
  const [submissionsCount, setSubmissionsCount] = useState<number>(0);
  const [serverConfirmedSubmissions, setServerConfirmedSubmissions] = useState<SellerKycSubmission[]>([]);
  const [unreadAlertsCount, setUnreadAlertsCount] = useState<number>(0);

  const API_URL = resolveSellerApiUrl();

  useEffect(() => {
    if (!router.isReady) return;
    const rawTab = typeof router.query.tab === 'string' ? router.query.tab.toUpperCase() : '';
    if (
      rawTab === 'HOME' ||
      rawTab === 'ONBOARDING' ||
      rawTab === 'COMPLIANCE' ||
      rawTab === 'NOTIFICATIONS' ||
      rawTab === 'CATALOGUE' ||
      rawTab === 'INVENTORY' ||
      rawTab === 'ORDERS' ||
      rawTab === 'BILLING'
    ) {
      setActiveTab(rawTab);
    }
  }, [router.isReady, router.query.tab]);

  useEffect(() => {
    if (!router.isReady) return;
    const rawStoreId = typeof router.query.storeId === 'string' ? router.query.storeId : '';
    if (rawStoreId && authorizedStores.length > 0) {
      const switched = switchSelectedSellerStore(authorizedStores, rawStoreId);
      if (switched) {
        setActiveStore(switched);
      }
    }
  }, [router.isReady, router.query.storeId, authorizedStores]);

  const refreshSellerSession = useCallback(async () => {
    const result = await hydrateSellerSession({ apiUrl: API_URL });

    if (result.status === 'authenticated' && result.sellerAccount && result.activeStore && result.token) {
      setSellerAccount(result.sellerAccount);
      setAuthorizedStores(result.stores);
      setActiveStore(result.activeStore);
      setAuthToken(result.token);
      setSessionStatus('authenticated');
      setSessionError(null);
    } else if (result.status === 'no_stores' && result.sellerAccount && result.token) {
      setSellerAccount(result.sellerAccount);
      setAuthorizedStores([]);
      setActiveStore(null);
      setAuthToken(result.token);
      setSessionStatus('no_stores');
      setSessionError(result.errorMessage);
    } else if (result.status === 'service_unavailable') {
      setSellerAccount(null);
      setAuthorizedStores([]);
      setActiveStore(null);
      setAuthToken(result.token);
      setSessionStatus('service_unavailable');
      setSessionError(
        result.errorMessage || 'Authentication service is temporarily unavailable. Please retry.'
      );
    } else {
      setSellerAccount(null);
      setAuthorizedStores([]);
      setActiveStore(null);
      setAuthToken(null);
      setSessionStatus('unauthenticated');
      setSessionError(result.errorMessage);
    }

    setAuthChecked(true);
  }, [API_URL]);

  useEffect(() => {
    void refreshSellerSession();
  }, [refreshSellerSession]);

  const handleLogout = useCallback((notice?: string) => {
    clearSellerSession();
    setSellerAccount(null);
    setAuthorizedStores([]);
    setActiveStore(null);
    setAuthToken(null);
    setOnboardingStatus(null);
    setSubmissionsCount(0);
    setServerConfirmedSubmissions([]);
    setUnreadAlertsCount(0);
    setSessionStatus('unauthenticated');
    setSessionError(typeof notice === 'string' && notice.trim().length > 0 ? notice : null);
  }, []);

  useEffect(() => {
    if (sessionStatus !== 'authenticated' || !authToken || !activeStore) return;
    let cancelled = false;

    void fetchAccountUnreadSummary({ apiUrl: API_URL, token: authToken }).then((res) => {
      if (!cancelled && res.ok && res.data) {
        setUnreadAlertsCount(res.data.unreadCount);
      }
    });

    if (canManageStoreKyc(activeStore)) {
      void Promise.all([
        fetchSellerOnboardingOverview({ apiUrl: API_URL, token: authToken, activeStore }),
        fetchSellerOnboardingSubmissions({ apiUrl: API_URL, token: authToken, activeStore })
      ]).then(([ovRes, subRes]) => {
        if (cancelled) return;
        if (ovRes.authExpired || subRes.authExpired) {
          handleLogout(ovRes.error || subRes.error || undefined);
          return;
        }
        if (ovRes.ok && ovRes.data) {
          setOnboardingStatus(ovRes.data.verificationStatus.status);
        }
        if (subRes.ok && subRes.data) {
          setSubmissionsCount(subRes.data.submissions.length);
          const mapped: SellerKycSubmission[] = subRes.data.submissions
            .filter((s) => s.status !== 'DRAFT')
            .map((s) => ({
              submissionId: s.id,
              merchantId: activeStore.id,
              documentType: s.categorySnapshot,
              documentNumber: `v${s.submissionVersion}`,
              status:
                s.status === 'UNDER_REVIEW' || s.status === 'MORE_INFO_REQUIRED'
                  ? s.status
                  : 'SUBMITTED',
              submittedAt: s.submittedAt || s.createdAt
            }));
          setServerConfirmedSubmissions(mapped);
        }
      });
    } else {
      setOnboardingStatus(null);
      setSubmissionsCount(0);
      setServerConfirmedSubmissions([]);
    }

    return () => {
      cancelled = true;
    };
  }, [API_URL, sessionStatus, authToken, activeStore, handleLogout]);

  const handleSelectStore = (nextStoreId: string) => {
    const switched = switchSelectedSellerStore(authorizedStores, nextStoreId);
    if (!switched) return;
    setActiveStore(switched);
    setOnboardingStatus(null);
    setSubmissionsCount(0);
    setServerConfirmedSubmissions([]);
  };

  const handleStatusSync = useCallback(
    (summary: { onboardingStatus: string; submissionsCount: number }) => {
      setOnboardingStatus(summary.onboardingStatus);
      setSubmissionsCount(summary.submissionsCount);
    },
    []
  );

  if (!authChecked) {
    return (
      <div className="min-h-screen bg-surface flex items-center justify-center text-sm text-on-surface">
        <span>Loading Store Workspace...</span>
      </div>
    );
  }

  if (sessionStatus === 'service_unavailable') {
    return (
      <div className="min-h-screen bg-surface flex items-center justify-center p-6 text-on-surface">
        <div className="max-w-md w-full bg-surface-container-lowest rounded-2xl border border-outline-variant p-6 shadow-sm flex flex-col gap-4 text-center">
          <h2 className="font-display text-lg font-bold">Store connection unavailable</h2>
          <p className="text-sm text-on-surface-variant">
            {sessionError || 'Unable to verify your store session right now. Your session is preserved.'}
          </p>
          <div className="flex flex-col sm:flex-row gap-2 justify-center mt-1">
            <button
              className="min-h-[42px] px-4 py-2 rounded-xl bg-primary text-on-primary text-sm font-semibold"
              onClick={() => {
                setAuthChecked(false);
                void refreshSellerSession();
              }}
              type="button"
            >
              Retry Connection
            </button>
            <button
              className="min-h-[42px] px-4 py-2 rounded-xl border border-outline-variant bg-surface-container-low text-on-surface text-sm font-medium"
              onClick={() => handleLogout()}
              type="button"
            >
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (sessionStatus === 'unauthenticated' || !sellerAccount || !authToken) {
    return (
      <div className="min-h-screen bg-surface text-on-surface flex flex-col">
        <header className="w-full border-b border-outline-variant bg-surface-container-lowest">
          <div className="max-w-5xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
            <BrandLogo subtitle="Store Workspace" />
            <AppearanceToggle />
          </div>
        </header>
        <main className="flex-1 flex items-center justify-center px-4 py-8 sm:py-12">
          <SellerAuth
            sessionNotice={sessionError}
            onAuthSuccess={(session) => {
              setSellerAccount(session.sellerAccount);
              setAuthorizedStores(session.stores);
              setActiveStore(session.activeStore);
              setAuthToken(session.token);
              setSessionStatus(session.status);
              setSessionError(null);
            }}
          />
        </main>
      </div>
    );
  }

  if (sessionStatus === 'no_stores' || !activeStore) {
    return (
      <div className="min-h-screen bg-surface flex items-center justify-center p-6 text-on-surface">
        <div className="max-w-lg w-full bg-surface-container-lowest rounded-2xl border border-outline-variant p-6 shadow-sm flex flex-col gap-4">
          <div className="flex items-center gap-2.5 text-primary">
            <Store className="w-6 h-6" aria-hidden="true" />
            <h2 className="font-display text-lg font-bold text-on-surface">
              No Authorized Stores Assigned
            </h2>
          </div>
          <p className="text-sm text-on-surface-variant">
            Signed in as <strong className="text-on-surface">{sellerAccount.email}</strong>, but this account has no active store memberships yet.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              className="min-h-[42px] px-4 py-2 rounded-xl bg-primary text-on-primary text-sm font-semibold"
              onClick={() => {
                setAuthChecked(false);
                void refreshSellerSession();
              }}
              type="button"
            >
              Refresh Store Memberships
            </button>
            <button
              className="min-h-[42px] px-4 py-2 rounded-xl bg-error-container text-on-error-container text-sm font-semibold"
              onClick={() => handleLogout()}
              type="button"
            >
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  const allowKycManage = canManageStoreKyc(activeStore);
  const kycFallbackDisplay = resolveSellerKycDisplayStatus({
    serverConfirmedSubmissions
  });
  const statusMeta = onboardingStatus ? getOnboardingStatusMeta(onboardingStatus) : null;
  const isApprovedByServer = onboardingStatus === 'APPROVED';

  return (
    <div className="bg-surface text-on-surface min-h-screen flex flex-col">
      <Head>
        <title>{activeStore.businessName} — StreetVerse Store Portal</title>
      </Head>

      {/* Top Store Header */}
      <header className="sticky top-0 left-0 w-full z-40 bg-surface-container-lowest border-b border-outline-variant">
        <div className="min-h-16 py-2.5 w-full max-w-7xl mx-auto px-4 sm:px-6 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <BrandLogo subtitle={activeStore.businessName} size="sm" />
            <span className="hidden sm:inline-flex items-center px-2.5 py-0.5 rounded-lg bg-surface-container text-xs font-medium text-on-surface-variant">
              {formatCategoryLabel(activeStore.category)}
            </span>
            <span className="hidden md:inline-flex items-center px-2.5 py-0.5 rounded-lg bg-primary/10 text-primary text-xs font-semibold">
              {activeStore.role === 'OWNER' ? 'Owner' : 'Staff'}
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setActiveTab('NOTIFICATIONS')}
              className="min-h-[40px] px-3 py-1.5 rounded-lg bg-surface-container-low hover:bg-surface-container border border-outline-variant text-sm font-medium text-on-surface inline-flex items-center gap-1.5"
              title="Store notifications"
            >
              <Bell className="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
              <span className="hidden sm:inline">Alerts</span>
              {unreadAlertsCount > 0 && (
                <span className="px-1.5 py-0.5 rounded-full bg-error text-on-error text-xs font-bold tabular-nums">
                  {unreadAlertsCount}
                </span>
              )}
            </button>

            <AppearanceToggle compact />

            <Link
              href="/admin"
              className="hidden lg:inline-flex items-center gap-1.5 min-h-[40px] px-3 py-1.5 rounded-lg bg-surface-container-low hover:bg-surface-container border border-outline-variant text-xs font-semibold text-on-surface-variant"
            >
              <ShieldCheck className="w-4 h-4 text-primary" aria-hidden="true" />
              <span>Admin Portal</span>
            </Link>

            <button
              className="min-h-[40px] px-3 py-1.5 rounded-lg bg-error-container hover:opacity-90 text-on-error-container text-sm font-semibold inline-flex items-center gap-1.5"
              onClick={() => handleLogout()}
              type="button"
            >
              <LogOut className="w-4 h-4" aria-hidden="true" />
              <span className="hidden sm:inline">Sign Out</span>
            </button>
          </div>
        </div>
      </header>

      <main className="w-full min-w-0 flex-1 py-6">
        <div className="w-full min-w-0 max-w-7xl mx-auto px-4 sm:px-6 flex flex-col gap-5">
          {/* Store Context Strip */}
          <div className="flex flex-wrap items-center justify-between gap-3 bg-surface-container-lowest rounded-xl px-4 py-3 border border-outline-variant min-w-0">
            <div className="flex flex-wrap items-center gap-4 min-w-0 w-full sm:w-auto">
              <div className="flex items-center gap-2 min-w-0 w-full sm:w-auto">
                <label
                  htmlFor="seller-store-selector"
                  className="text-xs font-semibold text-on-surface-variant shrink-0"
                >
                  Managing store:
                </label>
                <select
                  id="seller-store-selector"
                  aria-label="Select Authorized Store"
                  className="min-w-0 flex-1 sm:flex-initial max-w-full min-h-[40px] bg-surface-container-low border border-outline-variant rounded-lg px-3 py-1.5 text-sm font-semibold text-on-surface"
                  value={activeStore.id}
                  onChange={(e) => handleSelectStore(e.target.value)}
                >
                  {authorizedStores.map((store) => (
                    <option key={store.id} value={store.id}>
                      {store.businessName} ({store.role})
                    </option>
                  ))}
                </select>
              </div>

              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-on-surface-variant">
                <span
                  className={`w-2 h-2 rounded-full ${activeStore.isOpen ? 'bg-secondary' : 'bg-outline'}`}
                  aria-hidden="true"
                />
                <span>{activeStore.isOpen ? 'Open to shoppers' : 'Storefront not yet active'}</span>
              </span>

              <span className="hidden md:inline text-xs text-on-surface-variant">
                UPI: <strong className="text-on-surface">{activeStore.upiVpa || 'Not set'}</strong>
              </span>
            </div>

            <div className="flex items-center gap-1.5 text-xs font-semibold">
              {isApprovedByServer ? (
                <CheckCircle2 className="w-4 h-4 text-secondary shrink-0" aria-hidden="true" />
              ) : (
                <ShieldCheck className="w-4 h-4 text-on-surface-variant shrink-0" aria-hidden="true" />
              )}
              <span className={isApprovedByServer ? 'text-secondary' : 'text-on-surface-variant'}>
                {statusMeta ? statusMeta.label : kycFallbackDisplay.headerLabel}
              </span>
            </div>
          </div>

          {/* Shopkeeper Navigation Tabs */}
          <nav
            aria-label="Store sections"
            className="flex items-center gap-1.5 bg-surface-container-low p-1.5 rounded-xl overflow-x-auto border border-outline-variant"
          >
            {NAV_ITEMS.map(({ id, label, Icon }) => {
              const active = activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  aria-current={active ? 'page' : undefined}
                  onClick={() => setActiveTab(id)}
                  className={`shrink-0 whitespace-nowrap min-h-[40px] px-3.5 py-2 rounded-lg text-sm transition-colors inline-flex items-center gap-2 ${active
                    ? 'bg-surface-container-lowest text-primary font-semibold shadow-xs'
                    : 'text-on-surface-variant hover:text-on-surface font-medium'
                    }`}
                >
                  <Icon className="w-4 h-4 shrink-0" aria-hidden={true} />
                  <span>
                    {id === 'NOTIFICATIONS' ? `${label} (${unreadAlertsCount})` : label}
                  </span>
                </button>
              );
            })}
          </nav>

          {activeTab === 'HOME' && (
            <SellerHomeWorkspace
              apiUrl={API_URL}
              token={authToken}
              activeStore={activeStore}
              onboardingStatus={onboardingStatus}
              unreadAlertsCount={unreadAlertsCount}
              onNavigateTab={setActiveTab}
              onAuthExpired={handleLogout}
            />
          )}

          {activeTab === 'ONBOARDING' && (
            <SellerOnboardingWorkspace
              apiUrl={API_URL}
              token={authToken}
              activeStore={activeStore}
              onStatusSync={handleStatusSync}
              onStorefrontUpdated={(sf) => {
                setAuthorizedStores((prev) =>
                  prev.map((s) =>
                    s.id === sf.storeId ? { ...s, isOpen: sf.isOpen, businessName: sf.businessName } : s
                  )
                );
                setActiveStore((prev) =>
                  prev && prev.id === sf.storeId
                    ? { ...prev, isOpen: sf.isOpen, businessName: sf.businessName }
                    : prev
                );
                void refreshSellerSession();
              }}
              onAuthExpired={handleLogout}
            />
          )}

          {activeTab === 'COMPLIANCE' && (
            <SellerComplianceWorkspace
              apiUrl={API_URL}
              token={authToken}
              activeStore={activeStore}
              onAuthExpired={handleLogout}
            />
          )}

          {activeTab === 'NOTIFICATIONS' && (
            <OwnerNotificationsWorkspace
              apiUrl={API_URL}
              token={authToken}
              activeStore={activeStore}
              authorizedStores={authorizedStores}
              onUnreadCountChange={setUnreadAlertsCount}
              onNavigateTarget={({ storeId, tab }) => {
                const switched = switchSelectedSellerStore(authorizedStores, storeId);
                if (switched) {
                  setActiveStore(switched);
                }
                setActiveTab(tab);
              }}
              onAuthExpired={handleLogout}
            />
          )}

          {activeTab === 'CATALOGUE' && (
            <SellerCatalogueWorkspace
              apiUrl={API_URL}
              token={authToken}
              activeStore={activeStore}
              onboardingStatus={onboardingStatus}
              onNavigateTab={setActiveTab}
              onAuthExpired={handleLogout}
            />
          )}

          {activeTab === 'INVENTORY' && (
            <SellerInventoryWorkspace
              apiUrl={API_URL}
              token={authToken}
              activeStore={activeStore}
              onNavigateTab={setActiveTab}
              onAuthExpired={handleLogout}
            />
          )}

          {activeTab === 'ORDERS' && (
            <SellerOrdersWorkspace
              apiUrl={API_URL}
              token={authToken}
              activeStore={activeStore}
              onAuthExpired={handleLogout}
              onOrderActionSuccess={() => {
                void fetchAccountUnreadSummary({ apiUrl: API_URL, token: authToken }).then((res) => {
                  if (res.ok && res.data) {
                    setUnreadAlertsCount(res.data.unreadCount);
                  }
                });
              }}
            />
          )}

          {activeTab === 'BILLING' && (
            <SellerBillingWorkspace
              apiUrl={API_URL}
              token={authToken}
              activeStore={activeStore}
              onAuthExpired={handleLogout}
            />
          )}
        </div>
      </main>

      <footer className="w-full bg-surface-container-low py-6 mt-12 border-t border-outline-variant">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 text-xs text-on-surface-variant">
          <span className="font-semibold text-on-surface">StreetVerse Store Portal</span>
          <div className="flex flex-wrap items-center gap-4">
            <Link href="/login?workspace=seller" className="hover:text-primary font-medium">
              Switch workspace
            </Link>
            <Link href="/admin" className="hover:text-primary font-medium">
              Admin Portal
            </Link>
          </div>
        </div>
      </footer>
    </div>
  );
}
