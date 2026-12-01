import React, { useEffect, useState } from 'react';
import Head from 'next/head';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { CheckCircle2, LogOut, ShieldCheck, Store } from 'lucide-react';
import { SellerAuth } from '../components/auth/SellerAuth';
import { AppearanceToggle } from '../components/common/AppearanceToggle';
import { BrandLogo } from '../components/common/BrandLogo';
import {
  clearSellerSession,
  hydrateSellerSession,
  SellerAccountProfile
} from '../utils/sellerSession';
import {
  AdminAccountPublic,
  clearAdminSession,
  hydrateAdminSession
} from '../utils/adminSession';

export default function UnifiedSellerAdminLoginPage() {
  const router = useRouter();
  const [checking, setChecking] = useState(true);
  const [sellerAcct, setSellerAcct] = useState<SellerAccountProfile | null>(null);
  const [sellerStoreCount, setSellerStoreCount] = useState(0);
  const [adminAcct, setAdminAcct] = useState<AdminAccountPublic | null>(null);

  const initialWs: 'SELLER' | 'ADMIN' =
    typeof router.query.workspace === 'string' &&
    router.query.workspace.toLowerCase() === 'admin'
      ? 'ADMIN'
      : 'SELLER';

  useEffect(() => {
    if (!router.isReady) return;
    const raw = typeof router.query.workspace === 'string' ? router.query.workspace.toLowerCase() : '';
    if (raw === 'buyer') {
      if (typeof window !== 'undefined') {
        const { buildWorkspaceLoginUrl } = require('../utils/portalOrigins');
        window.location.assign(buildWorkspaceLoginUrl('BUYER'));
      }
      return;
    }

    let cancelled = false;
    void Promise.all([hydrateSellerSession(), hydrateAdminSession({})]).then(([sRes, aRes]) => {
      if (cancelled) return;
      if ((sRes.status === 'authenticated' || sRes.status === 'no_stores') && sRes.sellerAccount) {
        setSellerAcct(sRes.sellerAccount);
        setSellerStoreCount(sRes.stores.length);
      } else {
        setSellerAcct(null);
      }
      if (aRes.status === 'authenticated' && aRes.admin) {
        setAdminAcct(aRes.admin);
      } else {
        setAdminAcct(null);
      }
      setChecking(false);
    });
    return () => {
      cancelled = true;
    };
  }, [router.isReady, router.query.workspace]);

  return (
    <div className="min-h-screen bg-surface text-on-surface flex flex-col">
      <Head>
        <title>Sign in — StreetVerse</title>
      </Head>

      <header className="w-full border-b border-outline-variant bg-surface-container-lowest">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
          <Link href="/" className="shrink-0">
            <BrandLogo />
          </Link>
          <AppearanceToggle />
        </div>
      </header>

      <main className="flex-1 flex flex-col items-center justify-center px-4 py-8 sm:py-12 gap-5">
        {!checking && (sellerAcct || adminAcct) && (
          <div className="w-full max-w-md rounded-2xl border border-outline-variant bg-surface-container-lowest p-5 shadow-sm flex flex-col gap-3">
            <div className="flex items-center gap-2 text-primary text-sm font-semibold">
              <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>Active sessions on this browser</span>
            </div>

            {sellerAcct && (
              <div className="rounded-xl border border-outline-variant/80 bg-surface-container-low p-3.5 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-on-surface flex items-center gap-1.5">
                    <Store className="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
                    <span>Store Workspace</span>
                  </p>
                  <p className="text-xs text-on-surface-variant truncate mt-0.5">
                    {sellerAcct.email} ({sellerStoreCount} {sellerStoreCount === 1 ? 'store' : 'stores'})
                  </p>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => void router.push('/')}
                    className="min-h-[36px] px-3 py-1.5 rounded-lg bg-primary text-on-primary text-xs font-semibold"
                  >
                    Open
                  </button>
                  <button
                    type="button"
                    aria-label="Sign out Seller session"
                    onClick={() => {
                      clearSellerSession();
                      setSellerAcct(null);
                    }}
                    className="p-2 rounded-lg text-on-surface-variant hover:text-error"
                  >
                    <LogOut className="w-4 h-4" aria-hidden="true" />
                  </button>
                </div>
              </div>
            )}

            {adminAcct && (
              <div className="rounded-xl border border-outline-variant/80 bg-surface-container-low p-3.5 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-on-surface flex items-center gap-1.5">
                    <ShieldCheck className="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
                    <span>Admin Portal</span>
                  </p>
                  <p className="text-xs text-on-surface-variant truncate mt-0.5">
                    {adminAcct.email}
                  </p>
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
          </div>
        )}

        <SellerAuth
          initialWorkspace={initialWs}
          onAuthSuccess={() => {
            void router.replace('/');
          }}
          onAdminLoginRedirect={() => {
            void router.replace('/admin');
          }}
        />
      </main>
    </div>
  );
}
