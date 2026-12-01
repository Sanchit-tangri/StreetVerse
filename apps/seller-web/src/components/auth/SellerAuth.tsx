import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/router';
import {
  AlertCircle,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  ShieldCheck,
  ShoppingBag,
  Store
} from 'lucide-react';
import {
  AuthorizedSellerStore,
  clearSellerSession,
  hydrateSellerSession,
  resolveSellerApiUrl,
  saveSellerAccessToken,
  SellerAccountProfile
} from '../../utils/sellerSession';
import { loginAdminAccount } from '../../utils/adminSession';
import { STORE_CATEGORY_OPTIONS } from '../../utils/onboardingConstants';
import { buildWorkspaceLoginUrl } from '../../utils/portalOrigins';

export interface AuthenticatedSellerSessionPayload {
  status: 'authenticated' | 'no_stores';
  sellerAccount: SellerAccountProfile;
  stores: AuthorizedSellerStore[];
  activeStore: AuthorizedSellerStore | null;
  token: string;
}

interface SellerAuthProps {
  onAuthSuccess: (session: AuthenticatedSellerSessionPayload) => void;
  sessionNotice?: string | null;
  initialWorkspace?: 'SELLER' | 'ADMIN';
  onAdminLoginRedirect?: () => void;
}

export const SellerAuth: React.FC<SellerAuthProps> = ({
  onAuthSuccess,
  sessionNotice = null,
  initialWorkspace = 'SELLER',
  onAdminLoginRedirect
}) => {
  const router = useRouter();
  const [workspace, setWorkspace] = useState<'SELLER' | 'ADMIN'>(initialWorkspace);
  const [isLogin, setIsLogin] = useState(true);
  const [step, setStep] = useState<'CREDENTIALS' | 'OTP'>('CREDENTIALS');

  // Seller login / registration fields
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [businessName, setBusinessName] = useState('');
  const [category, setCategory] = useState('GROCERY');
  const [ownerPhone, setOwnerPhone] = useState('');
  const [ownerEmail, setOwnerEmail] = useState('');
  const [upiVpa, setUpiVpa] = useState('');
  const [address, setAddress] = useState('');
  const [pincode, setPincode] = useState('411038');

  // Admin fields (when user toggles Admin Portal tab in-place on origin :3001)
  const [adminEmail, setAdminEmail] = useState('');
  const [adminPassword, setAdminPassword] = useState('');
  const [retryAfterSeconds, setRetryAfterSeconds] = useState<number | null>(null);

  // OTP state
  const [emailForOtp, setEmailForOtp] = useState('');
  const [otp, setOtp] = useState('');

  // Status UI
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(sessionNotice || null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [resendCooldown, setResendCooldown] = useState(0);

  const API_URL = resolveSellerApiUrl();

  useEffect(() => {
    setWorkspace(initialWorkspace);
  }, [initialWorkspace]);

  useEffect(() => {
    if (sessionNotice) {
      setError(sessionNotice);
    }
  }, [sessionNotice]);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = window.setInterval(() => {
      setResendCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [resendCooldown]);

  const defaultHeaders = {
    'Content-Type': 'application/json',
    'ngrok-skip-browser-warning': 'true'
  };

  const handleSelectBuyerWorkspace = () => {
    if (typeof window !== 'undefined') {
      window.location.assign(buildWorkspaceLoginUrl('BUYER'));
    }
  };

  const switchLocalWorkspace = (next: 'SELLER' | 'ADMIN') => {
    setWorkspace(next);
    setStep('CREDENTIALS');
    setIsLogin(true);
    setError(null);
    setSuccessMsg(null);
    setRetryAfterSeconds(null);
  };

  const handleSubmitCredentials = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;
    setError(null);
    setSuccessMsg(null);
    setRetryAfterSeconds(null);
    setLoading(true);

    try {
      if (isLogin) {
        const res = await fetch(`${API_URL}/api/v1/auth/seller/login`, {
          method: 'POST',
          headers: defaultHeaders,
          body: JSON.stringify({ identifier: identifier.trim(), password })
        });
        const data = await res.json();

        if (!res.ok) {
          throw new Error(data.error || 'Store sign in failed. Check your credentials.');
        }

        setEmailForOtp(data.email);
        setStep('OTP');
        setOtp('');
        setSuccessMsg(data.message || 'Verification code sent to your registered email.');
        setResendCooldown(45);
      } else {
        const res = await fetch(`${API_URL}/api/v1/auth/seller/register`, {
          method: 'POST',
          headers: defaultHeaders,
          body: JSON.stringify({
            business_name: businessName.trim(),
            category,
            owner_phone: ownerPhone.trim(),
            owner_email: ownerEmail.trim(),
            password,
            upi_vpa: upiVpa.trim(),
            address: address.trim(),
            pincode: pincode.trim(),
            latitude: 18.5074,
            longitude: 73.8077
          })
        });
        const data = await res.json();

        if (!res.ok) {
          throw new Error(data.error || 'Store registration failed.');
        }

        setEmailForOtp(data.email);
        setStep('OTP');
        setOtp('');
        setSuccessMsg(data.message || 'Verification code sent to your owner email.');
        setResendCooldown(45);
      }
    } catch (err: any) {
      setError(err?.message || 'Unable to reach authentication service.');
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;
    setError(null);
    setSuccessMsg(null);
    setLoading(true);

    try {
      const res = await fetch(`${API_URL}/api/v1/auth/seller/verify-otp`, {
        method: 'POST',
        headers: defaultHeaders,
        body: JSON.stringify({ email: emailForOtp.trim(), otp: otp.trim() })
      });
      const data = await res.json();

      if (!res.ok) {
        throw new Error(data.error || 'Invalid verification code.');
      }

      if (!saveSellerAccessToken(data?.token)) {
        clearSellerSession();
        throw new Error('Authentication server did not issue a valid store session token.');
      }

      const hydration = await hydrateSellerSession({
        apiUrl: API_URL,
        token: data.token
      });

      if (
        (hydration.status !== 'authenticated' && hydration.status !== 'no_stores') ||
        !hydration.sellerAccount ||
        !hydration.token
      ) {
        if (hydration.status === 'unauthenticated' || hydration.status === 'forbidden') {
          clearSellerSession();
        }
        throw new Error(hydration.errorMessage || 'Unable to verify store session.');
      }

      onAuthSuccess({
        status: hydration.status,
        sellerAccount: hydration.sellerAccount,
        stores: hydration.stores,
        activeStore: hydration.activeStore,
        token: hydration.token
      });
    } catch (err: any) {
      setError(err?.message || 'Verification failed.');
    } finally {
      setLoading(false);
    }
  };

  const handleResendOtp = async () => {
    if (resendCooldown > 0 || loading) return;
    setError(null);
    setLoading(true);

    try {
      const res = await fetch(`${API_URL}/api/v1/auth/resend-otp`, {
        method: 'POST',
        headers: defaultHeaders,
        body: JSON.stringify({ scope: 'seller', email: emailForOtp.trim() })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to resend verification code.');
      setSuccessMsg('A new 6-digit verification code has been sent.');
      setResendCooldown(45);
    } catch (err: any) {
      setError(err?.message || 'Could not resend verification code.');
    } finally {
      setLoading(false);
    }
  };

  const handleAdminSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;
    setError(null);
    setSuccessMsg(null);
    setRetryAfterSeconds(null);
    setLoading(true);

    const res = await loginAdminAccount({
      apiUrl: API_URL,
      email: adminEmail.trim(),
      password: adminPassword
    });

    setLoading(false);

    if (!res.ok || !res.data) {
      if (res.retryAfterSeconds) {
        setRetryAfterSeconds(res.retryAfterSeconds);
      }
      setError(res.error || 'Administrator authentication failed.');
      return;
    }

    if (onAdminLoginRedirect) {
      onAdminLoginRedirect();
    } else {
      void router.push('/admin');
    }
  };

  return (
    <div className="w-full max-w-md bg-surface-container-lowest border border-outline-variant rounded-2xl p-6 sm:p-7 shadow-sm flex flex-col gap-5">
      {/* Header */}
      <div className="flex flex-col gap-1">
        <h1 className="font-display text-2xl font-bold tracking-tight text-on-surface">
          Welcome to StreetVerse
        </h1>
        <p className="text-sm text-on-surface-variant">
          Choose where you want to continue
        </p>
      </div>

      {/* Unified Workspace Switcher */}
      <div
        role="tablist"
        aria-label="Choose workspace"
        className="grid grid-cols-1 sm:grid-cols-3 gap-2"
      >
        <button
          type="button"
          role="tab"
          aria-selected="false"
          onClick={handleSelectBuyerWorkspace}
          className="flex items-center justify-center sm:flex-col gap-2 sm:gap-1 min-h-[44px] px-3 py-2.5 rounded-xl border border-outline-variant bg-surface-container-low hover:bg-surface-container text-on-surface-variant hover:text-on-surface text-xs sm:text-[13px] font-medium text-center transition-colors"
        >
          <ShoppingBag className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>Shop as a Buyer</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={workspace === 'SELLER'}
          onClick={() => switchLocalWorkspace('SELLER')}
          className={`flex items-center justify-center sm:flex-col gap-2 sm:gap-1 min-h-[44px] px-3 py-2.5 rounded-xl text-xs sm:text-[13px] text-center transition-colors ${
            workspace === 'SELLER'
              ? 'border-2 border-primary bg-primary/10 text-primary font-semibold'
              : 'border border-outline-variant bg-surface-container-low hover:bg-surface-container text-on-surface-variant hover:text-on-surface font-medium'
          }`}
        >
          <Store className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>Manage your Store</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={workspace === 'ADMIN'}
          onClick={() => switchLocalWorkspace('ADMIN')}
          className={`flex items-center justify-center sm:flex-col gap-2 sm:gap-1 min-h-[44px] px-3 py-2.5 rounded-xl text-xs sm:text-[13px] text-center transition-colors ${
            workspace === 'ADMIN'
              ? 'border-2 border-primary bg-primary/10 text-primary font-semibold'
              : 'border border-outline-variant bg-surface-container-low hover:bg-surface-container text-on-surface-variant hover:text-on-surface font-medium'
          }`}
        >
          <ShieldCheck className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>Admin Portal</span>
        </button>
      </div>

      {/* Mode Switch (Seller only; Admin has no public registration) */}
      {workspace === 'SELLER' && step === 'CREDENTIALS' && (
        <div className="flex p-1 rounded-xl bg-surface-container-low border border-outline-variant/60">
          <button
            type="button"
            onClick={() => {
              setIsLogin(true);
              setError(null);
            }}
            className={`flex-1 min-h-[40px] px-3 py-1.5 rounded-lg text-sm font-semibold transition-colors ${
              isLogin
                ? 'bg-surface-container-lowest text-on-surface shadow-xs'
                : 'text-on-surface-variant hover:text-on-surface'
            }`}
          >
            Sign in
          </button>
          <button
            type="button"
            onClick={() => {
              setIsLogin(false);
              setError(null);
            }}
            className={`flex-1 min-h-[40px] px-3 py-1.5 rounded-lg text-sm font-semibold transition-colors ${
              !isLogin
                ? 'bg-surface-container-lowest text-on-surface shadow-xs'
                : 'text-on-surface-variant hover:text-on-surface'
            }`}
          >
            Register store
          </button>
        </div>
      )}

      {workspace === 'ADMIN' && (
        <div className="rounded-xl bg-surface-container-low border border-outline-variant/70 px-3.5 py-2.5 text-xs text-on-surface-variant">
          Authorized platform administrators only. Store and Buyer credentials are not valid here.
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-xl border border-error/30 bg-error-container px-3.5 py-2.5 text-sm text-on-error-container flex items-start gap-2.5"
        >
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <div>
            <p>{error}</p>
            {retryAfterSeconds !== null && (
              <p className="text-xs mt-1">
                Sign-in temporarily limited. Try again in about {retryAfterSeconds}s.
              </p>
            )}
          </div>
        </div>
      )}

      {successMsg && (
        <div className="rounded-xl border border-secondary/30 bg-secondary-container px-3.5 py-2.5 text-sm text-on-secondary-container flex items-start gap-2.5">
          <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{successMsg}</span>
        </div>
      )}

      {workspace === 'ADMIN' ? (
        <form onSubmit={handleAdminSubmit} className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="unified-admin-email" className="text-sm font-medium text-on-surface">
              Administrator email
            </label>
            <input
              id="unified-admin-email"
              type="email"
              required
              autoComplete="username"
              value={adminEmail}
              onChange={(e) => setAdminEmail(e.target.value)}
              placeholder="admin@streetverse.in"
              className="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface placeholder:text-outline"
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="unified-admin-password" className="text-sm font-medium text-on-surface">
              Password
            </label>
            <div className="relative">
              <input
                id="unified-admin-password"
                type={showPassword ? 'text' : 'password'}
                required
                autoComplete="current-password"
                value={adminPassword}
                onChange={(e) => setAdminPassword(e.target.value)}
                placeholder="Enter administrator password"
                className="w-full min-h-[44px] px-3.5 pr-11 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface placeholder:text-outline"
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-2 rounded-lg text-on-surface-variant hover:text-on-surface"
              >
                {showPassword ? (
                  <EyeOff className="w-4 h-4" aria-hidden="true" />
                ) : (
                  <Eye className="w-4 h-4" aria-hidden="true" />
                )}
              </button>
            </div>
          </div>

          <button
            type="submit"
            disabled={loading}
            className="w-full min-h-[44px] px-4 py-2.5 rounded-xl bg-primary text-on-primary text-sm font-semibold hover:opacity-95 disabled:opacity-50 inline-flex items-center justify-center gap-2"
          >
            {loading ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                <span>Verifying access...</span>
              </>
            ) : (
              <span>Sign in to Admin Portal</span>
            )}
          </button>
        </form>
      ) : step === 'CREDENTIALS' ? (
        <form onSubmit={handleSubmitCredentials} className="flex flex-col gap-4">
          {isLogin ? (
            <>
              <div className="flex flex-col gap-1.5">
                <label htmlFor="seller-login-identifier" className="text-sm font-medium text-on-surface">
                  Email or phone number
                </label>
                <input
                  id="seller-login-identifier"
                  type="text"
                  required
                  autoComplete="username"
                  value={identifier}
                  onChange={(e) => setIdentifier(e.target.value)}
                  placeholder="owner@yourstore.com or +919800000000"
                  className="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface placeholder:text-outline"
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <label htmlFor="seller-login-password" className="text-sm font-medium text-on-surface">
                  Password
                </label>
                <div className="relative">
                  <input
                    id="seller-login-password"
                    type={showPassword ? 'text' : 'password'}
                    required
                    autoComplete="current-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Enter your password"
                    className="w-full min-h-[44px] px-3.5 pr-11 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface placeholder:text-outline"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute right-2 top-1/2 -translate-y-1/2 p-2 rounded-lg text-on-surface-variant hover:text-on-surface"
                  >
                    {showPassword ? (
                      <EyeOff className="w-4 h-4" aria-hidden="true" />
                    ) : (
                      <Eye className="w-4 h-4" aria-hidden="true" />
                    )}
                  </button>
                </div>
              </div>
            </>
          ) : (
            <>
              <div className="flex flex-col gap-1.5">
                <label htmlFor="seller-reg-name" className="text-sm font-medium text-on-surface">
                  Store or shop name
                </label>
                <input
                  id="seller-reg-name"
                  type="text"
                  required
                  value={businessName}
                  onChange={(e) => setBusinessName(e.target.value)}
                  placeholder="e.g. Kothrud Kirana Mart"
                  className="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface placeholder:text-outline"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="seller-reg-category" className="text-sm font-medium text-on-surface">
                    Category
                  </label>
                  <select
                    id="seller-reg-category"
                    value={category}
                    onChange={(e) => setCategory(e.target.value)}
                    className="w-full min-h-[44px] px-3 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface"
                  >
                    {STORE_CATEGORY_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="flex flex-col gap-1.5">
                  <label htmlFor="seller-reg-upi" className="text-sm font-medium text-on-surface">
                    Store UPI ID
                  </label>
                  <input
                    id="seller-reg-upi"
                    type="text"
                    required
                    value={upiVpa}
                    onChange={(e) => setUpiVpa(e.target.value)}
                    placeholder="shop@okaxis"
                    className="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface placeholder:text-outline"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="seller-reg-phone" className="text-sm font-medium text-on-surface">
                    Owner phone
                  </label>
                  <input
                    id="seller-reg-phone"
                    type="tel"
                    required
                    value={ownerPhone}
                    onChange={(e) => setOwnerPhone(e.target.value)}
                    placeholder="+919876543210"
                    className="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface placeholder:text-outline"
                  />
                </div>

                <div className="flex flex-col gap-1.5">
                  <label htmlFor="seller-reg-email" className="text-sm font-medium text-on-surface">
                    Owner email
                  </label>
                  <input
                    id="seller-reg-email"
                    type="email"
                    required
                    value={ownerEmail}
                    onChange={(e) => setOwnerEmail(e.target.value)}
                    placeholder="owner@yourstore.com"
                    className="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface placeholder:text-outline"
                  />
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <label htmlFor="seller-reg-password" className="text-sm font-medium text-on-surface">
                  Password (min 8 characters)
                </label>
                <div className="relative">
                  <input
                    id="seller-reg-password"
                    type={showPassword ? 'text' : 'password'}
                    required
                    autoComplete="new-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Create a password"
                    className="w-full min-h-[44px] px-3.5 pr-11 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface placeholder:text-outline"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute right-2 top-1/2 -translate-y-1/2 p-2 rounded-lg text-on-surface-variant hover:text-on-surface"
                  >
                    {showPassword ? (
                      <EyeOff className="w-4 h-4" aria-hidden="true" />
                    ) : (
                      <Eye className="w-4 h-4" aria-hidden="true" />
                    )}
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-2 flex flex-col gap-1.5">
                  <label htmlFor="seller-reg-address" className="text-sm font-medium text-on-surface">
                    Shop address
                  </label>
                  <input
                    id="seller-reg-address"
                    type="text"
                    required
                    value={address}
                    onChange={(e) => setAddress(e.target.value)}
                    placeholder="Shop 4, Main Road"
                    className="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface placeholder:text-outline"
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="seller-reg-pincode" className="text-sm font-medium text-on-surface">
                    PIN code
                  </label>
                  <input
                    id="seller-reg-pincode"
                    type="text"
                    required
                    value={pincode}
                    onChange={(e) => setPincode(e.target.value)}
                    placeholder="411038"
                    className="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface placeholder:text-outline"
                  />
                </div>
              </div>
            </>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full min-h-[44px] px-4 py-2.5 rounded-xl bg-primary text-on-primary text-sm font-semibold hover:opacity-95 disabled:opacity-50 inline-flex items-center justify-center gap-2"
          >
            {loading ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                <span>{isLogin ? 'Checking credentials...' : 'Registering store...'}</span>
              </>
            ) : (
              <span>{isLogin ? 'Continue to verification code' : 'Register store'}</span>
            )}
          </button>
        </form>
      ) : (
        <form onSubmit={handleVerifyOtp} className="flex flex-col gap-4">
          <p className="text-sm text-on-surface-variant">
            Enter the 6-digit verification code sent to <strong className="text-on-surface">{emailForOtp}</strong>.
          </p>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="seller-otp-input" className="text-sm font-medium text-on-surface">
              6-digit verification code
            </label>
            <input
              id="seller-otp-input"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              required
              autoFocus
              value={otp}
              onChange={(e) => setOtp(e.target.value.replace(/\D/g, ''))}
              placeholder="000000"
              className="w-full min-h-[48px] px-4 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-lg font-semibold tracking-[0.35em] text-center text-on-surface tabular-nums"
            />
          </div>

          <button
            type="submit"
            disabled={loading || otp.length < 6}
            className="w-full min-h-[44px] px-4 py-2.5 rounded-xl bg-primary text-on-primary text-sm font-semibold hover:opacity-95 disabled:opacity-50 inline-flex items-center justify-center gap-2"
          >
            {loading ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                <span>Verifying...</span>
              </>
            ) : (
              <span>Verify and open Store</span>
            )}
          </button>

          <div className="flex items-center justify-between gap-2 pt-1">
            <button
              type="button"
              onClick={() => {
                setStep('CREDENTIALS');
                setError(null);
              }}
              className="text-sm font-medium text-on-surface-variant hover:text-on-surface min-h-[40px] px-2"
            >
              Change account
            </button>
            <button
              type="button"
              disabled={resendCooldown > 0 || loading}
              onClick={handleResendOtp}
              className="text-sm font-semibold text-primary hover:underline disabled:opacity-50 min-h-[40px] px-2 tabular-nums"
            >
              {resendCooldown > 0 ? `Resend code in ${resendCooldown}s` : 'Resend code'}
            </button>
          </div>
        </form>
      )}
    </div>
  );
};
