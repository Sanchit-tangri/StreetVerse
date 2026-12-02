import React, { useCallback, useEffect, useState } from 'react';
import Head from 'next/head';
import Link from 'next/link';
import { useRouter } from 'next/router';
import {
  Bell,
  ChevronDown,
  LogIn,
  LogOut,
  MapPin,
  Menu,
  PackageCheck,
  Search,
  ShoppingCart,
  User,
  X
} from 'lucide-react';
import {
  AuthenticatedBuyerUser,
  buildBuyerAuthHeaders,
  clearBuyerSession,
  hydrateBuyerSession,
  resolveBuyerApiUrl
} from '../../utils/buyerSession';
import { buildWorkspaceLoginUrl } from '../../utils/portalOrigins';
import {
  BUYER_CART_UPDATED_EVENT,
  BUYER_NOTIF_UPDATED_EVENT,
  BUYER_REQUIRE_AUTH_EVENT,
  BuyerNotificationRecord,
  fetchActiveBuyerCart,
  fetchBuyerNotifications,
  formatOrderDateTime,
  markAllBuyerNotificationsRead,
  markBuyerNotificationRead
} from '../../utils/buyerCartOrders';
import { AppearanceToggle } from '../common/AppearanceToggle';
import { BrandLogo } from '../common/BrandLogo';

interface BuyerMarketplaceShellProps {
  title?: string;
  description?: string;
  locationLabel?: string;
  onOpenLocationPicker?: () => void;
  searchValue?: string;
  onSearchChange?: (value: string) => void;
  onSearchSubmit?: (value: string) => void;
  searchPlaceholder?: string;
  onUserHydrated?: (user: AuthenticatedBuyerUser | null, token: string | null) => void;
  children: React.ReactNode;
}

export const BuyerMarketplaceShell: React.FC<BuyerMarketplaceShellProps> = ({
  title = 'StreetVerse — Fresh Groceries from Local Stores',
  description = 'Discover nearby verified kirana stores, compare pack prices, and place local grocery orders.',
  locationLabel,
  onOpenLocationPicker,
  searchValue,
  onSearchChange,
  onSearchSubmit,
  searchPlaceholder = 'Search rice, milk, groceries, or stores...',
  onUserHydrated,
  children
}) => {
  const router = useRouter();
  const [currentUser, setCurrentUser] = useState<AuthenticatedBuyerUser | null>(null);
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [sessionNotice, setSessionNotice] = useState<string | null>(null);
  const [isProfileDropdownOpen, setIsProfileDropdownOpen] = useState(false);
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);

  const [cartItemCount, setCartItemCount] = useState<number>(0);
  const [cartStoreName, setCartStoreName] = useState<string | null>(null);
  const [notifications, setNotifications] = useState<BuyerNotificationRecord[]>([]);
  const [unreadNotifCount, setUnreadNotifCount] = useState<number>(0);
  const [isNotifOpen, setIsNotifOpen] = useState(false);

  const apiUrl = resolveBuyerApiUrl();

  const navigateToUnifiedLogin = useCallback(
    (noticeMsg?: string) => {
      const targetReturn = router.asPath && router.asPath !== '/login' ? router.asPath : '/';
      const params = new URLSearchParams({ workspace: 'buyer', returnTo: targetReturn });
      if (noticeMsg) {
        params.set('reason', 'auth_required');
      }
      void router.push(`/login?${params.toString()}`);
    },
    [router]
  );

  const refreshBuyerSession = useCallback(async () => {
    const result = await hydrateBuyerSession({ apiUrl });
    if (result.status === 'authenticated' && result.user && result.token) {
      setCurrentUser(result.user);
      setAuthToken(result.token);
      setSessionError(null);
      setSessionNotice(null);
      onUserHydrated?.(result.user, result.token);
    } else if (result.status === 'service_unavailable') {
      setCurrentUser(null);
      setAuthToken(null);
      setSessionError(result.errorMessage || 'Unable to reach StreetVerse authentication service.');
      onUserHydrated?.(null, null);
    } else {
      setCurrentUser(null);
      setAuthToken(null);
      setSessionError(null);
      if (result.errorMessage) {
        setSessionNotice(result.errorMessage);
      }
      onUserHydrated?.(null, null);
    }
  }, [apiUrl, onUserHydrated]);

  useEffect(() => {
    void refreshBuyerSession();
  }, [refreshBuyerSession]);

  const refreshCartAndNotifications = useCallback(
    async (tokenOverride?: string | null) => {
      const activeToken = tokenOverride !== undefined ? tokenOverride : authToken;
      if (!activeToken) {
        setCartItemCount(0);
        setCartStoreName(null);
        setNotifications([]);
        setUnreadNotifCount(0);
        return;
      }

      const [cartRes, notifRes] = await Promise.all([
        fetchActiveBuyerCart({ tokenOverride: activeToken }),
        fetchBuyerNotifications({ limit: 8, offset: 0, tokenOverride: activeToken })
      ]);

      if (cartRes.ok && cartRes.data?.cart) {
        setCartItemCount(Number(cartRes.data.cart.itemCount ?? 0));
        setCartStoreName(cartRes.data.cart.storeName || null);
      } else if (cartRes.unauthorized) {
        setCartItemCount(0);
        setCartStoreName(null);
      }

      if (notifRes.ok && notifRes.data) {
        setNotifications(notifRes.data.notifications || []);
        setUnreadNotifCount(Number(notifRes.data.unreadCount ?? 0));
      }
    },
    [authToken]
  );

  useEffect(() => {
    void refreshCartAndNotifications();
  }, [refreshCartAndNotifications]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onCartEvt = () => void refreshCartAndNotifications();
    const onNotifEvt = () => void refreshCartAndNotifications();
    const onAuthEvt = (e: Event) => {
      const detail = (e as CustomEvent<{ notice?: string }>).detail;
      navigateToUnifiedLogin(detail?.notice || 'Please sign in to continue.');
    };
    window.addEventListener(BUYER_CART_UPDATED_EVENT, onCartEvt);
    window.addEventListener(BUYER_NOTIF_UPDATED_EVENT, onNotifEvt);
    window.addEventListener(BUYER_REQUIRE_AUTH_EVENT, onAuthEvt);
    return () => {
      window.removeEventListener(BUYER_CART_UPDATED_EVENT, onCartEvt);
      window.removeEventListener(BUYER_NOTIF_UPDATED_EVENT, onNotifEvt);
      window.removeEventListener(BUYER_REQUIRE_AUTH_EVENT, onAuthEvt);
    };
  }, [refreshCartAndNotifications, navigateToUnifiedLogin]);

  const handleLogout = (notice?: string) => {
    clearBuyerSession();
    setCurrentUser(null);
    setAuthToken(null);
    setSessionError(null);
    setSessionNotice(typeof notice === 'string' && notice.trim() ? notice.trim() : null);
    setIsProfileDropdownOpen(false);
    setIsMobileMenuOpen(false);
    setIsNotifOpen(false);
    setCartItemCount(0);
    setCartStoreName(null);
    setNotifications([]);
    setUnreadNotifCount(0);
    onUserHydrated?.(null, null);
  };

  const handleVerifyActiveSession = async () => {
    if (!authToken) {
      navigateToUnifiedLogin();
      return;
    }
    try {
      const res = await fetch(`${apiUrl}/api/v1/auth/me`, {
        method: 'GET',
        headers: buildBuyerAuthHeaders(authToken)
      });
      if (res.status === 401 || res.status === 403) {
        handleLogout('Your Buyer session expired. Sign in again to continue.');
        return;
      }
      await refreshBuyerSession();
    } catch {
      setSessionError('Unable to reach authentication service right now.');
    }
  };

  return (
    <div className="bg-surface text-on-surface min-h-screen flex flex-col">
      <Head>
        <title>{title}</title>
        <meta name="description" content={description} />
      </Head>

      <header className="sticky top-0 left-0 w-full z-40 bg-surface-container-lowest border-b border-outline-variant">
        {/* Desktop Header (>= 1024px) */}
        <div className="hidden lg:flex h-16 max-w-7xl mx-auto px-6 items-center justify-between gap-4">
          <div className="flex items-center gap-4 shrink-0">
            <Link href="/" className="shrink-0">
              <BrandLogo />
            </Link>

            {locationLabel && (
              onOpenLocationPicker ? (
                <button
                  type="button"
                  onClick={onOpenLocationPicker}
                  className="inline-flex items-center gap-2 min-h-[40px] px-3 py-1.5 rounded-lg bg-surface-container-low hover:bg-surface-container border border-outline-variant/70 text-sm text-on-surface max-w-[220px] transition-colors"
                >
                  <MapPin className="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
                  <span className="truncate font-medium">{locationLabel}</span>
                  <ChevronDown className="w-3.5 h-3.5 text-on-surface-variant shrink-0" aria-hidden="true" />
                </button>
              ) : (
                <Link
                  href="/"
                  className="inline-flex items-center gap-2 min-h-[40px] px-3 py-1.5 rounded-lg bg-surface-container-low hover:bg-surface-container border border-outline-variant/70 text-sm text-on-surface max-w-[220px] transition-colors"
                >
                  <MapPin className="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
                  <span className="truncate font-medium">{locationLabel}</span>
                </Link>
              )
            )}
          </div>

          {onSearchChange && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                onSearchSubmit?.(searchValue || '');
              }}
              className="flex-1 min-w-[200px] max-w-md"
            >
              <div className="flex items-center min-h-[42px] bg-surface-container-low rounded-xl px-3.5 border border-outline-variant focus-within:border-primary transition-colors">
                <Search className="w-4 h-4 text-on-surface-variant mr-2.5 shrink-0" aria-hidden="true" />
                <input
                  type="search"
                  aria-label="Search groceries or stores"
                  value={searchValue ?? ''}
                  onChange={(e) => onSearchChange(e.target.value)}
                  placeholder={searchPlaceholder}
                  className="w-full bg-transparent border-0 outline-none text-sm text-on-surface placeholder:text-outline"
                />
                {searchValue && (
                  <button
                    type="button"
                    onClick={() => {
                      onSearchChange('');
                      onSearchSubmit?.('');
                    }}
                    aria-label="Clear search"
                    className="p-1 text-on-surface-variant hover:text-on-surface"
                  >
                    <X className="w-4 h-4" aria-hidden="true" />
                  </button>
                )}
              </div>
            </form>
          )}

          <div className="flex items-center gap-2 shrink-0">
            <Link
              href="/orders"
              className="inline-flex items-center gap-1.5 min-h-[40px] px-3 py-1.5 rounded-lg text-sm font-medium text-on-surface-variant hover:text-on-surface hover:bg-surface-container-low transition-colors"
            >
              <PackageCheck className="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
              <span>Orders</span>
            </Link>

            {currentUser && (
              <div className="relative">
                <button
                  type="button"
                  aria-label="Order notifications"
                  aria-expanded={isNotifOpen}
                  onClick={() => {
                    setIsNotifOpen((prev) => !prev);
                    setIsProfileDropdownOpen(false);
                  }}
                  className="relative inline-flex items-center justify-center min-h-[40px] min-w-[40px] px-2.5 rounded-lg text-on-surface hover:bg-surface-container-low transition-colors"
                >
                  <Bell className="w-4 h-4 shrink-0" aria-hidden="true" />
                  {unreadNotifCount > 0 && (
                    <span className="ml-1 px-1.5 py-0.5 rounded-full bg-primary text-on-primary text-xs font-bold leading-none tabular-nums">
                      {unreadNotifCount}
                    </span>
                  )}
                </button>

                {isNotifOpen && (
                  <div className="fixed sm:absolute left-4 right-4 sm:left-auto sm:right-0 top-16 sm:top-full sm:pt-2 z-50 sm:w-80">
                    <div className="bg-surface-container-lowest rounded-xl shadow-lg border border-outline-variant overflow-hidden">
                      <div className="px-4 py-3 border-b border-outline-variant flex items-center justify-between gap-2">
                        <span className="text-sm font-semibold text-on-surface">
                          Notifications {unreadNotifCount > 0 ? `(${unreadNotifCount})` : ''}
                        </span>
                        {unreadNotifCount > 0 && (
                          <button
                            type="button"
                            onClick={async () => {
                              await markAllBuyerNotificationsRead({ tokenOverride: authToken });
                              await refreshCartAndNotifications(authToken);
                            }}
                            className="text-xs font-semibold text-primary hover:underline"
                          >
                            Mark all read
                          </button>
                        )}
                      </div>
                      <div className="max-h-72 overflow-y-auto divide-y divide-outline-variant/60">
                        {notifications.length === 0 ? (
                          <p className="p-4 text-sm text-on-surface-variant text-center">
                            Order updates from local stores will appear here.
                          </p>
                        ) : (
                          notifications.map((n) => (
                            <div
                              key={n.id}
                              className={`p-3.5 text-sm flex flex-col gap-1 ${n.isRead ? '' : 'bg-primary/5'
                                }`}
                            >
                              <div className="flex items-start justify-between gap-2">
                                <span className="font-semibold text-on-surface">{n.title}</span>
                                {!n.isRead && (
                                  <button
                                    type="button"
                                    onClick={async () => {
                                      await markBuyerNotificationRead({
                                        notificationId: n.id,
                                        tokenOverride: authToken
                                      });
                                      await refreshCartAndNotifications(authToken);
                                    }}
                                    className="text-xs text-primary font-semibold shrink-0 hover:underline"
                                  >
                                    Read
                                  </button>
                                )}
                              </div>
                              <p className="text-xs text-on-surface-variant leading-relaxed">{n.message}</p>
                              <div className="flex items-center justify-between text-xs text-outline mt-0.5">
                                <span>{formatOrderDateTime(n.createdAt)}</span>
                                {n.orderId && (
                                  <Link
                                    href={`/orders/${encodeURIComponent(n.orderId)}`}
                                    onClick={() => setIsNotifOpen(false)}
                                    className="font-semibold text-primary hover:underline"
                                  >
                                    View order
                                  </Link>
                                )}
                              </div>
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}

            <Link
              href="/cart"
              aria-label="Shopping Cart"
              title={cartStoreName ? `Cart from ${cartStoreName}` : 'Shopping Cart'}
              className="inline-flex items-center gap-2 min-h-[40px] px-3 py-1.5 rounded-lg border border-outline-variant bg-surface-container-low hover:bg-surface-container text-sm font-semibold text-on-surface transition-colors"
            >
              <ShoppingCart className="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
              <span>Cart</span>
              {cartItemCount > 0 && (
                <span
                  data-testid="header-cart-count"
                  className="px-2 py-0.5 rounded-full bg-primary text-on-primary text-xs font-bold leading-none tabular-nums"
                >
                  {cartItemCount}
                </span>
              )}
            </Link>

            <AppearanceToggle compact />

            {currentUser ? (
              <div className="relative">
                <button
                  type="button"
                  aria-expanded={isProfileDropdownOpen}
                  onClick={() => {
                    setIsProfileDropdownOpen((prev) => !prev);
                    setIsNotifOpen(false);
                  }}
                  className="inline-flex items-center gap-2 min-h-[40px] px-3 py-1.5 rounded-lg border border-outline-variant bg-surface-container-lowest hover:bg-surface-container-low text-sm font-medium text-on-surface"
                >
                  <span className="w-6 h-6 rounded-full bg-primary text-on-primary flex items-center justify-center text-xs font-bold shrink-0">
                    {currentUser.fullName ? currentUser.fullName.charAt(0).toUpperCase() : 'B'}
                  </span>
                  <span className="max-w-[110px] truncate">
                    {currentUser.fullName.split(' ')[0] || 'Account'}
                  </span>
                  <ChevronDown className="w-3.5 h-3.5 text-on-surface-variant" aria-hidden="true" />
                </button>

                {isProfileDropdownOpen && (
                  <div className="absolute right-0 top-full pt-2 z-50 w-64">
                    <div className="bg-surface-container-lowest rounded-xl shadow-lg p-2 border border-outline-variant flex flex-col gap-1">
                      <div className="px-3 py-2 border-b border-outline-variant/60">
                        <p className="text-sm font-semibold text-on-surface truncate">
                          {currentUser.fullName || 'Verified Buyer'}
                        </p>
                        <p className="text-xs text-on-surface-variant truncate">{currentUser.email}</p>
                      </div>
                      <Link
                        href="/account"
                        onClick={() => setIsProfileDropdownOpen(false)}
                        className="flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm font-medium text-on-surface hover:bg-surface-container-low"
                      >
                        <User className="w-4 h-4 text-on-surface-variant" aria-hidden="true" />
                        <span>Account &amp; saved addresses</span>
                      </Link>
                      <button
                        type="button"
                        onClick={() => {
                          setIsProfileDropdownOpen(false);
                          void handleVerifyActiveSession();
                        }}
                        className="flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm font-medium text-on-surface hover:bg-surface-container-low text-left"
                      >
                        <PackageCheck className="w-4 h-4 text-on-surface-variant" aria-hidden="true" />
                        <span>Refresh session</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleLogout('Signed out. You can keep browsing stores.')}
                        className="flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm font-semibold text-error hover:bg-error-container text-left"
                      >
                        <LogOut className="w-4 h-4" aria-hidden="true" />
                        <span>Sign out</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <button
                type="button"
                onClick={() => navigateToUnifiedLogin()}
                className="inline-flex items-center gap-2 min-h-[40px] px-4 py-1.5 rounded-lg bg-primary text-on-primary text-sm font-semibold hover:opacity-95 transition-opacity whitespace-nowrap"
              >
                <LogIn className="w-4 h-4" aria-hidden="true" />
                <span>Sign in</span>
              </button>
            )}
          </div>
        </div>

        {/* Dedicated Tablet & Mobile Header (< 1024px) */}
        <div className="flex lg:hidden flex-col gap-2.5 px-4 py-3">
          <div className="flex items-center justify-between gap-2">
            <Link href="/" className="shrink-0">
              <BrandLogo size="sm" />
            </Link>
            <div className="flex items-center gap-1.5">
              <Link
                href="/cart"
                aria-label="Shopping Cart"
                className="inline-flex items-center gap-1.5 min-h-[40px] px-3 rounded-lg border border-outline-variant bg-surface-container-low text-sm font-semibold text-on-surface"
              >
                <ShoppingCart className="w-4 h-4 text-primary" aria-hidden="true" />
                {cartItemCount > 0 && (
                  <span className="px-1.5 py-0.5 rounded-full bg-primary text-on-primary text-xs font-bold tabular-nums">
                    {cartItemCount}
                  </span>
                )}
              </Link>
              <AppearanceToggle compact />
              <button
                type="button"
                aria-label="Open menu"
                aria-expanded={isMobileMenuOpen}
                onClick={() => setIsMobileMenuOpen((prev) => !prev)}
                className="inline-flex items-center justify-center min-h-[40px] min-w-[40px] rounded-lg border border-outline-variant bg-surface-container-low text-on-surface"
              >
                {isMobileMenuOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
              </button>
            </div>
          </div>

          {onSearchChange && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                onSearchSubmit?.(searchValue || '');
              }}
              className="flex items-center min-h-[44px] bg-surface-container-low rounded-xl px-3.5 border border-outline-variant focus-within:border-primary"
            >
              <Search className="w-4 h-4 text-on-surface-variant mr-2 shrink-0" aria-hidden="true" />
              <input
                type="search"
                aria-label="Search groceries or stores"
                value={searchValue ?? ''}
                onChange={(e) => onSearchChange(e.target.value)}
                placeholder={searchPlaceholder}
                className="w-full bg-transparent border-0 outline-none text-sm text-on-surface placeholder:text-outline"
              />
            </form>
          )}

          {isMobileMenuOpen && (
            <nav aria-label="Mobile menu" className="pt-2 border-t border-outline-variant flex flex-col gap-1.5">
              {locationLabel && onOpenLocationPicker && (
                <button
                  type="button"
                  onClick={() => {
                    setIsMobileMenuOpen(false);
                    onOpenLocationPicker();
                  }}
                  className="w-full min-h-[44px] px-3 rounded-lg bg-surface-container-low text-left text-sm font-medium text-on-surface flex items-center justify-between"
                >
                  <span className="flex items-center gap-2 truncate">
                    <MapPin className="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
                    <span className="truncate">{locationLabel}</span>
                  </span>
                  <span className="text-xs font-semibold text-primary">Change</span>
                </button>
              )}
              <Link
                href="/orders"
                onClick={() => setIsMobileMenuOpen(false)}
                className="min-h-[44px] px-3 rounded-lg hover:bg-surface-container-low text-sm font-medium text-on-surface flex items-center gap-2.5"
              >
                <PackageCheck className="w-4 h-4 text-primary" aria-hidden="true" />
                <span>My orders</span>
              </Link>
              {currentUser ? (
                <>
                  <Link
                    href="/account"
                    onClick={() => setIsMobileMenuOpen(false)}
                    className="min-h-[44px] px-3 rounded-lg hover:bg-surface-container-low text-sm font-medium text-on-surface flex items-center gap-2.5"
                  >
                    <User className="w-4 h-4 text-primary" aria-hidden="true" />
                    <span>Account ({currentUser.fullName.split(' ')[0] || 'Buyer'})</span>
                  </Link>
                  <button
                    type="button"
                    onClick={() => handleLogout('Signed out.')}
                    className="min-h-[44px] px-3 rounded-lg text-sm font-semibold text-error hover:bg-error-container flex items-center gap-2.5 text-left"
                  >
                    <LogOut className="w-4 h-4" aria-hidden="true" />
                    <span>Sign out</span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setIsMobileMenuOpen(false);
                    navigateToUnifiedLogin();
                  }}
                  className="min-h-[44px] px-4 rounded-xl bg-primary text-on-primary text-sm font-semibold flex items-center justify-center gap-2"
                >
                  <LogIn className="w-4 h-4" aria-hidden="true" />
                  <span>Sign in to StreetVerse</span>
                </button>
              )}
            </nav>
          )}
        </div>
      </header>

      {(sessionError || sessionNotice) && (
        <div className="w-full max-w-7xl mx-auto px-4 sm:px-6 pt-4">
          <div className="rounded-xl bg-tertiary-container border border-tertiary/30 px-4 py-3 text-sm flex flex-wrap items-center justify-between gap-2 text-on-tertiary-container">
            <span>{sessionError || sessionNotice}</span>
            <div className="flex items-center gap-2">
              {sessionError && (
                <button
                  type="button"
                  onClick={() => void refreshBuyerSession()}
                  className="min-h-[36px] px-3 py-1 rounded-lg bg-primary text-on-primary text-xs font-semibold"
                >
                  Retry
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setSessionError(null);
                  setSessionNotice(null);
                }}
                className="min-h-[36px] px-3 py-1 rounded-lg bg-surface-container text-on-surface text-xs font-medium"
              >
                Dismiss
              </button>
            </div>
          </div>
        </div>
      )}

      <main className="w-full flex-1">{children}</main>

      <footer className="w-full bg-surface-container-low py-6 mt-12 border-t border-outline-variant">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 text-sm text-on-surface-variant">
          <span className="font-semibold text-on-surface">StreetVerse Local Grocery Marketplace</span>
          <div className="flex flex-wrap items-center gap-4 text-xs">
            <Link href="/login?workspace=buyer" className="hover:text-primary font-medium">
              Buyer sign in
            </Link>
            <Link href="/orders" className="hover:text-primary font-medium">
              Orders
            </Link>
            <Link href="/account" className="hover:text-primary font-medium">
              Account
            </Link>
            <a href={buildWorkspaceLoginUrl('SELLER')} className="hover:text-primary font-medium">
              Seller Portal
            </a>
            <Link href="/admin" className="hover:text-primary font-medium">
              Admin Portal
            </Link>
          </div>
        </div>
      </footer>
    </div>
  );
};
