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
  AuthenticatedBuyerUser,
  clearBuyerSession,
  hydrateBuyerSession,
  resolveBuyerApiUrl,
  saveBuyerAccessToken
} from '../../utils/buyerSession';
import { loginAdminAccount } from '../../utils/adminSession';
import { AuthWorkspace, buildWorkspaceLoginUrl } from '../../utils/portalOrigins';

export interface BuyerAuthProps {
  onAuthSuccess: (user: AuthenticatedBuyerUser, token: string) => void;
  sessionNotice?: string | null;
  returnTo?: string;
  embedded?: boolean;
  initialWorkspace?: 'BUYER' | 'ADMIN';
  onAdminLoginRedirect?: () => void;
}

export const BuyerAuth: React.FC<BuyerAuthProps> = ({
  onAuthSuccess,
  sessionNotice = null,
  returnTo,
  embedded = false,
  initialWorkspace = 'BUYER',
  onAdminLoginRedirect
}) => {
  const router = useRouter();
  const [workspace, setWorkspace] = useState<'BUYER' | 'ADMIN'>(initialWorkspace);
  const [isLogin, setIsLogin] = useState(true);
  const [step, setStep] = useState<'CREDENTIALS' | 'OTP'>('CREDENTIALS');

  // Form fields
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [homeAddress, setHomeAddress] = useState('');
  const [otp, setOtp] = useState('');

  // Admin fields
  const [adminEmail, setAdminEmail] = useState('');
  const [adminPassword, setAdminPassword] = useState('');
  const [retryAfterSeconds, setRetryAfterSeconds] = useState<number | null>(null);

  // Status state
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(sessionNotice || null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [resendCooldown, setResendCooldown] = useState(0);

  const API_URL = resolveBuyerApiUrl();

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

  return () => window.clearInterval(timer);
  }, [resendCooldown]);

  const defaultHeaders = {
    'Content-Type': 'application/json',
    'ngrok-skip-browser-warning': 'true'
  };

  const handleWorkspaceSwitch = (ws: AuthWorkspace) => {
    if (ws === 'SELLER') {
      if (typeof window !== 'undefined') {
        window.location.assign(buildWorkspaceLoginUrl('SELLER'));
      }
      return;
    }
    setWorkspace(ws);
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
    setLoading(true);

    try {
      if (isLogin) {
        const res = await fetch(`${API_URL}/api/v1/auth/buyer/login`, {
          method: 'POST',
          headers: defaultHeaders,
          body: JSON.stringify({ identifier: identifier.trim(), password })
        });
        const data = await res.json();

        if (!res.ok) {
          if (res.status === 401) {
            throw new Error(
              data.error ||
                'Invalid Buyer credentials. If you meant to sign into a Store or Admin account, switch workspace above.'
            );
          }
          throw new Error(data.error || 'Sign in failed. Please check your details.');
        }

        setEmail(data.email);
        setStep('OTP');
        setOtp('');
        setSuccessMsg(data.message || 'Verification code sent to your email.');
        setResendCooldown(45);
      } else {
        const res = await fetch(`${API_URL}/api/v1/auth/buyer/register`, {
          method: 'POST',
          headers: defaultHeaders,
          body: JSON.stringify({
            full_name: fullName.trim(),
            phone: phone.trim(),
            email: email.trim(),
            password,
            home_address: homeAddress.trim()
          })
        });
        const data = await res.json();

        if (!res.ok) {
          throw new Error(data.error || 'Account registration failed.');
        }

        setStep('OTP');
        setOtp('');
        setSuccessMsg(data.message || 'Verification code sent to your email.');
        setResendCooldown(45);
      }
    } catch (err: any) {
      setError(
        err?.message || 'Unable to reach the authentication service. Please check your connection.'
      );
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
      const res = await fetch(`${API_URL}/api/v1/auth/buyer/verify-otp`, {
        method: 'POST',
        headers: defaultHeaders,
        body: JSON.stringify({ email: email.trim(), otp: otp.trim() })
      });
      const data = await res.json();

      if (!res.ok) {
        throw new Error(data.error || 'Invalid or expired verification code.');
      }

      if (!saveBuyerAccessToken(data?.token)) {
        clearBuyerSession();
        throw new Error('Authentication server did not issue a valid Buyer session token.');
      }

      const hydration = await hydrateBuyerSession({
        apiUrl: API_URL,
        token: data.token
      });

      if (hydration.status !== 'authenticated' || !hydration.user || !hydration.token) {
        if (hydration.status === 'unauthenticated' || hydration.status === 'forbidden') {
          clearBuyerSession();
        }
        throw new Error(hydration.errorMessage || 'Unable to verify Buyer session.');
      }

      onAuthSuccess(hydration.user, hydration.token);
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
        body: JSON.stringify({ scope: 'buyer', email: email.trim() })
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
    <div
      className={
        embedded
          ? 'w-full flex flex-col gap-5'
          : 'w-full max-w-md bg-surface-container-lowest border border-outline-variant rounded-2xl p-6 sm:p-7 shadow-sm flex flex-col gap-5'
      }
    >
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
          aria-selected={workspace === 'BUYER'}
          onClick={() => handleWorkspaceSwitch('BUYER')}
          className={`flex items-center justify-center sm:flex-col gap-2 sm:gap-1 min-h-[44px] px-3 py-2.5 rounded-xl text-xs sm:text-[13px] text-center transition-colors ${
            workspace === 'BUYER'
              ? 'border-2 border-primary bg-primary/10 text-primary font-semibold'
              : 'border border-outline-variant bg-surface-container-low hover:bg-surface-container text-on-surface-variant hover:text-on-surface font-medium'
          }`}
        >
          <ShoppingBag className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>Shop as a Buyer</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected="false"
          onClick={() => handleWorkspaceSwitch('SELLER')}
          className="flex items-center justify-center sm:flex-col gap-2 sm:gap-1 min-h-[44px] px-3 py-2.5 rounded-xl border border-outline-variant bg-surface-container-low hover:bg-surface-container text-on-surface-variant hover:text-on-surface text-xs sm:text-[13px] font-medium text-center transition-colors"
        >
          <Store className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>Manage your Store</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={workspace === 'ADMIN'}
          onClick={() => handleWorkspaceSwitch('ADMIN')}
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

      {/* Mode Switch (Sign In vs Create Buyer Account) */}
      {workspace === 'BUYER' && step === 'CREDENTIALS' && (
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
            Create account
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
            <label htmlFor="buyer-unified-admin-email" className="text-sm font-medium text-on-surface">
              Administrator email
            </label>
            <input
              id="buyer-unified-admin-email"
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
            <label htmlFor="buyer-unified-admin-password" className="text-sm font-medium text-on-surface">
              Password
            </label>
            <div className="relative">
              <input
                id="buyer-unified-admin-password"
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
                <label htmlFor="buyer-login-identifier" className="text-sm font-medium text-on-surface">
                  Email or mobile number
                </label>
                <input
                  id="buyer-login-identifier"
                  type="text"
                  required
                  autoComplete="username"
                  value={identifier}
                  onChange={(e) => setIdentifier(e.target.value)}
                  placeholder="you@example.com or +919800000000"
                  className="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface placeholder:text-outline"
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <label htmlFor="buyer-login-password" className="text-sm font-medium text-on-surface">
                  Password
                </label>
                <div className="relative">
                  <input
                    id="buyer-login-password"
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
                <label htmlFor="buyer-reg-name" className="text-sm font-medium text-on-surface">
                  Full name
                </label>
                <input
                  id="buyer-reg-name"
                  type="text"
                  required
                  autoComplete="name"
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="Your full name"
                  className="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface placeholder:text-outline"
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <label htmlFor="buyer-reg-phone" className="text-sm font-medium text-on-surface">
                  Mobile number
                </label>
                <input
                  id="buyer-reg-phone"
                  type="tel"
                  required
                  autoComplete="tel"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="+919800000000"
                  className="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface placeholder:text-outline"
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <label htmlFor="buyer-reg-email" className="text-sm font-medium text-on-surface">
                  Email address
                </label>
                <input
                  id="buyer-reg-email"
                  type="email"
                  required
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="you@example.com"
                  className="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface placeholder:text-outline"
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <label htmlFor="buyer-reg-password" className="text-sm font-medium text-on-surface">
                  Password (at least 8 characters with letters and numbers)
                </label>
                <div className="relative">
                  <input
                    id="buyer-reg-password"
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

              <div className="flex flex-col gap-1.5">
                <label htmlFor="buyer-reg-address" className="text-sm font-medium text-on-surface">
                  Delivery address (optional)
                </label>
                <input
                  id="buyer-reg-address"
                  type="text"
                  autoComplete="street-address"
                  value={homeAddress}
                  onChange={(e) => setHomeAddress(e.target.value)}
                  placeholder="Street, neighborhood, and PIN code"
                  className="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface placeholder:text-outline"
                />
              </div>
            </>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full min-h-[44px] px-4 py-2.5 rounded-xl bg-primary text-on-primary text-sm font-semibold hover:opacity-95 disabled:opacity-50 inline-flex items-center justify-center gap-2 transition-opacity"
          >
            {loading ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                <span>{isLogin ? 'Checking credentials...' : 'Creating account...'}</span>
              </>
            ) : (
              <span>{isLogin ? 'Continue to verification code' : 'Create Buyer account'}</span>
            )}
          </button>

          {returnTo && returnTo !== '/' && (
            <p className="text-xs text-on-surface-variant text-center">
              After signing in, you will return to your requested page cleanly.
            </p>
          )}
        </form>
      ) : (
        <form onSubmit={handleVerifyOtp} className="flex flex-col gap-4">
          <p className="text-sm text-on-surface-variant">
            Enter the 6-digit verification code sent to <strong className="text-on-surface">{email}</strong>.
          </p>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="buyer-otp-input" className="text-sm font-medium text-on-surface">
              6-digit verification code
            </label>
            <input
              id="buyer-otp-input"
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
              <span>Verify and continue</span>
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
