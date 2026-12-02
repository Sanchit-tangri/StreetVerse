import React, { useEffect, useState } from 'react';
import Head from 'next/head';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { ArrowLeft, CheckCircle2, LogOut, ShieldCheck } from 'lucide-react';
import { BuyerAuth } from '../components/auth/BuyerAuth';
import { AppearanceToggle } from '../components/common/AppearanceToggle';
import { BrandLogo } from '../components/common/BrandLogo';
import {
  AuthenticatedBuyerUser,
  clearBuyerSession,
  hydrateBuyerSession
} from '../utils/buyerSession';
import {
  AdminAccountPublic,
  clearAdminSession,
  hydrateAdminSession
} from '../utils/adminSession';
import { buildWorkspaceLoginUrl, sanitizeReturnTo } from '../utils/portalOrigins';

export default function UnifiedBuyerLoginPage() {
  const router = useRouter();
  const [checkingSession, setCheckingSession] = useState(true);
  const [signedInUser, setSignedInUser] = useState<AuthenticatedBuyerUser | null>(null);
  const [adminAcct, setAdminAcct] = useState<AdminAccountPublic | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const initialWs: 'BUYER' | 'ADMIN' =
    typeof router.query.workspace === 'string' &&
    router.query.workspace.toLowerCase() === 'admin'
      ? 'ADMIN'
      : 'BUYER';

  const returnTo = sanitizeReturnTo(
    typeof router.query.returnTo === 'string' ? router.query.returnTo : '/',
    '/'
  );

  useEffect(() => {
    if (!router.isReady) return;
    const rawWorkspace =
      typeof router.query.workspace === 'string' ? router.query.workspace.toUpperCase() : '';
    if (rawWorkspace === 'SELLER') {
      window.location.assign(buildWorkspaceLoginUrl('SELLER'));
      return;
    }

    const reason = typeof router.query.reason === 'string' ? router.query.reason : '';
    if (reason === 'auth_required') {
      setNotice('Please sign in to access this Buyer page.');
    }

    let cancelled = false;
    void Promise.all([hydrateBuyerSession(), hydrateAdminSession({})]).then(([bRes, aRes]) => {
      if (cancelled) return;
      if (bRes.status === 'authenticated' && bRes.user) {
        setSignedInUser(bRes.user);
      } else {
        setSignedInUser(null);
      }
      if (aRes.status === 'authenticated' && aRes.admin) {
        setAdminAcct(aRes.admin);
      } else {
        setAdminAcct(null);
      }
      setCheckingSession(false);
    });
    return () => {
      cancelled = true;
    };
  }, [router.isReady, router.query.workspace, router.query.reason]);

  return (
    <div className="min-h-screen bg-surface text-on-surface flex flex-col">
      <Head>
        <title>Sign in — StreetVerse</title>
      </Head>

      <header className="w-full border-b border-outline-variant bg-surface-container-lowest">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <Link href="/" className="shrink-0">
              <BrandLogo />
            </Link>
            <Link
              href="/"
              className="hidden sm:inline-flex items-center gap-1.5 text-sm font-medium text-on-surface-variant hover:text-on-surface ml-2"
            >
              <ArrowLeft className="w-4 h-4" aria-hidden="true" />
              <span>Browse marketplace</span>
            </Link>
          </div>
          <AppearanceToggle />
        </div>
      </header>

      <main className="flex-1 flex items-center justify-center px-4 py-8 sm:py-12">
        {checkingSession ? (
          <div className="w-full max-w-md rounded-2xl border border-outline-variant bg-surface-container-lowest p-8 text-center text-sm text-on-surface-variant">
            Checking your session...
          </div>
        ) : signedInUser ? (
          <div className="w-full max-w-md rounded-2xl border border-outline-variant bg-surface-container-lowest p-6 sm:p-7 shadow-sm flex flex-col gap-5">
            <div className="flex items-start gap-3">
              <CheckCircle2 className="w-6 h-6 text-primary shrink-0 mt-0.5" aria-hidden="true" />
              <div>
                <h1 className="font-display text-xl font-bold text-on-surface">
                  You are signed in as {signedInUser.fullName || 'Buyer'}
                </h1>
                <p className="text-sm text-on-surface-variant mt-1">{signedInUser.email}</p>
              </div>
            </div>

            <div className="flex flex-col gap-2.5">
              <button
                type="button"
                onClick={() => void router.replace(returnTo)}
                className="w-full min-h-[44px] px-4 py-2.5 rounded-xl bg-primary text-on-primary text-sm font-semibold hover:opacity-95"
              >
                {returnTo !== '/' ? 'Continue to requested page' : 'Go to Buyer marketplace'}
              </button>
              <button
                type="button"
                onClick={() => {
                  clearBuyerSession();
                  setSignedInUser(null);
                  setNotice(null);
                }}
                className="w-full min-h-[44px] px-4 py-2.5 rounded-xl border border-outline-variant bg-surface-container-low hover:bg-surface-container text-sm font-medium text-on-surface inline-flex items-center justify-center gap-2"
              >
                <LogOut className="w-4 h-4" aria-hidden="true" />
                <span>Sign in with another account</span>
              </button>
            </div>

            <div className="pt-3 border-t border-outline-variant/60 flex flex-wrap gap-2 justify-between text-xs text-on-surface-variant">
              <a href={buildWorkspaceLoginUrl('SELLER')} className="hover:text-primary font-medium">
                Manage a Store instead
              </a>
              <Link href="/admin" className="hover:text-primary font-medium">
                Open Admin Portal
              </Link>
            </div>
          </div>
        ) : (
          <div className="w-full max-w-md flex flex-col gap-5">
            {adminAcct && (
              <div className="w-full rounded-2xl border border-outline-variant bg-surface-container-lowest p-4 shadow-sm flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-on-surface flex items-center gap-1.5">
                    <ShieldCheck className="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
                    <span>Admin Portal session active</span>
                  </p>
                  <p className="text-xs text-on-surface-variant truncate mt-0.5">{adminAcct.email}</p>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => void router.push('/admin')}
                    className="min-h-[36px] px-3 py-1.5 rounded-lg bg-primary text-on-primary text-xs font-semibold"
                  >
                    Open
                  </button>
                  <button
                    type="button"
                    aria-label="Sign out Admin session"
                    onClick={() => {
                      clearAdminSession();
                      setAdminAcct(null);
                    }}
                    className="p-2 rounded-lg text-on-surface-variant hover:text-error"
                  >
                    <LogOut className="w-4 h-4" aria-hidden="true" />
                  </button>
                </div>
              </div>
            )}
            <BuyerAuth
              initialWorkspace={initialWs}
              returnTo={returnTo}
              sessionNotice={notice}
              onAuthSuccess={() => {
                void router.replace(returnTo);
              }}
              onAdminLoginRedirect={() => {
                void router.replace('/admin');
              }}
            />
          </div>
        )}
      </main>
    </div>
  );
}
