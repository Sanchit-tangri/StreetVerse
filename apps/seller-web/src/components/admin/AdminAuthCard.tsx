import React, { useState } from 'react';
import { useRouter } from 'next/router';
import {
  AlertCircle,
  Eye,
  EyeOff,
  Loader2,
  ShieldCheck,
  ShoppingBag,
  Store
} from 'lucide-react';
import {
  AdminAccountPublic,
  loginAdminAccount,
  resolveAdminApiUrl
} from '../../utils/adminSession';
import { buildWorkspaceLoginUrl } from '../../utils/portalOrigins';
import { AppearanceToggle } from '../common/AppearanceToggle';
import { BrandLogo } from '../common/BrandLogo';

export interface AdminAuthCardProps {
  sessionNotice?: string | null;
  onLoginSuccess: (payload: { token: string; admin: AdminAccountPublic }) => void;
}

export const AdminAuthCard: React.FC<AdminAuthCardProps> = ({
  sessionNotice = null,
  onLoginSuccess
}) => {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(sessionNotice || null);
  const [retryAfterSeconds, setRetryAfterSeconds] = useState<number | null>(null);

  const apiUrl = resolveAdminApiUrl();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;
    setError(null);
    setRetryAfterSeconds(null);
    setLoading(true);

    const res = await loginAdminAccount({
      apiUrl,
      email: email.trim(),
      password
    });

    setLoading(false);

    if (!res.ok || !res.data) {
      if (res.retryAfterSeconds) {
        setRetryAfterSeconds(res.retryAfterSeconds);
      }
      setError(res.error || 'Administrative authentication failed.');
      return;
    }

    onLoginSuccess({
      token: res.data.token,
      admin: res.data.admin
    });
  };

  return (
    <div className="min-h-screen bg-surface text-on-surface flex flex-col">
      <header className="w-full border-b border-outline-variant bg-surface-container-lowest">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
          <BrandLogo subtitle="Operations" />
          <AppearanceToggle />
        </div>
      </header>

      <main className="flex-1 flex items-center justify-center px-4 py-8 sm:py-12">
        <div className="w-full max-w-md bg-surface-container-lowest border border-outline-variant rounded-2xl p-6 sm:p-7 shadow-sm flex flex-col gap-5">
          <div className="flex flex-col gap-1">
            <p className="text-xs font-semibold text-primary">Welcome to StreetVerse</p>
            <h1 className="font-display text-2xl font-bold text-on-surface tracking-tight">
              Admin Operations Portal
            </h1>
            <p className="text-sm text-on-surface-variant">
              Choose where you want to continue
            </p>
          </div>

          <div
            role="tablist"
            aria-label="Choose workspace"
            className="grid grid-cols-1 sm:grid-cols-3 gap-2"
          >
            <button
              type="button"
              role="tab"
              aria-selected="false"
              onClick={() => {
                if (typeof window !== 'undefined') {
                  window.location.assign(buildWorkspaceLoginUrl('BUYER'));
                }
              }}
              className="flex items-center justify-center sm:flex-col gap-2 sm:gap-1 min-h-[44px] px-3 py-2.5 rounded-xl border border-outline-variant bg-surface-container-low hover:bg-surface-container text-on-surface-variant hover:text-on-surface text-xs sm:text-[13px] font-medium text-center transition-colors"
            >
              <ShoppingBag className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>Shop as a Buyer</span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected="false"
              onClick={() => void router.push('/login?workspace=seller')}
              className="flex items-center justify-center sm:flex-col gap-2 sm:gap-1 min-h-[44px] px-3 py-2.5 rounded-xl border border-outline-variant bg-surface-container-low hover:bg-surface-container text-on-surface-variant hover:text-on-surface text-xs sm:text-[13px] font-medium text-center transition-colors"
            >
              <Store className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>Manage your Store</span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected="true"
              className="flex items-center justify-center sm:flex-col gap-2 sm:gap-1 min-h-[44px] px-3 py-2.5 rounded-xl border-2 border-primary bg-primary/10 text-primary text-xs sm:text-[13px] font-semibold text-center"
            >
              <ShieldCheck className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>Admin Portal</span>
            </button>
          </div>

          <div className="rounded-xl bg-surface-container-low border border-outline-variant/70 px-3.5 py-2.5 text-xs text-on-surface-variant">
            Isolated Admin session (`streetverse-admin`). Store and Buyer tokens cannot grant access here.
          </div>

          {(error || sessionNotice) && (
            <div
              role="alert"
              className="rounded-xl border border-error/30 bg-error-container px-3.5 py-2.5 text-sm text-on-error-container flex items-start gap-2.5"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <div>
                <p>{error || sessionNotice}</p>
                {retryAfterSeconds !== null && (
                  <p className="text-xs mt-1">
                    Too many failed attempts. Retry in about {retryAfterSeconds}s.
                  </p>
                )}
              </div>
            </div>
          )}

          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <label htmlFor="admin-email-input" className="text-sm font-medium text-on-surface">
                Administrator email
              </label>
              <input
                id="admin-email-input"
                type="email"
                required
                autoComplete="username"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="admin@streetverse.in"
                className="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface placeholder:text-outline"
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="admin-password-input" className="text-sm font-medium text-on-surface">
                Password
              </label>
              <div className="relative">
                <input
                  id="admin-password-input"
                  type={showPassword ? 'text' : 'password'}
                  required
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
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
        </div>
      </main>
    </div>
  );
};
