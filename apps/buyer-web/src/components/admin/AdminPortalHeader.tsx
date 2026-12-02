import React from 'react';
import Link from 'next/link';
import { LogOut, ShieldCheck, ShoppingBag, Store } from 'lucide-react';
import { AdminAccountPublic } from '../../utils/adminSession';
import { resolveSellerPortalOrigin } from '../../utils/portalOrigins';
import { AppearanceToggle } from '../common/AppearanceToggle';
import { BrandLogo } from '../common/BrandLogo';

export interface AdminPortalHeaderProps {
  admin: AdminAccountPublic;
  subtitle?: string;
  onLogout: (notice?: string) => void;
}

export const AdminPortalHeader: React.FC<AdminPortalHeaderProps> = ({
  admin,
  subtitle,
  onLogout
}) => {
  return (
    <header className="sticky top-0 left-0 w-full z-40 bg-surface-container-lowest border-b border-outline-variant">
      <div className="min-h-16 py-2.5 w-full max-w-7xl mx-auto px-4 sm:px-6 flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <Link href="/admin" className="shrink-0">
            <BrandLogo subtitle={subtitle || 'Admin Operations'} size="sm" />
          </Link>
          <span className="hidden sm:inline-flex items-center gap-1 px-2.5 py-0.5 rounded-lg bg-primary/10 text-primary text-xs font-semibold">
            <ShieldCheck className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>{admin.role}</span>
          </span>
          <span className="hidden lg:inline text-xs text-on-surface-variant truncate">
            {admin.fullName} ({admin.email})
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <AppearanceToggle compact />
          <Link
            href="/"
            className="hidden sm:inline-flex items-center gap-1.5 min-h-[40px] px-3 py-1.5 rounded-lg bg-surface-container-low hover:bg-surface-container border border-outline-variant text-xs font-semibold text-on-surface-variant"
          >
            <ShoppingBag className="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
            <span>Buyer Marketplace</span>
          </Link>
          <a
            href={resolveSellerPortalOrigin()}
            className="hidden md:inline-flex items-center gap-1.5 min-h-[40px] px-3 py-1.5 rounded-lg bg-surface-container-low hover:bg-surface-container border border-outline-variant text-xs font-semibold text-on-surface-variant"
          >
            <Store className="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
            <span>Store Portal</span>
          </a>
          <button
            type="button"
            onClick={() => onLogout()}
            className="min-h-[40px] px-3 py-1.5 rounded-lg bg-error-container hover:opacity-90 text-on-error-container text-sm font-semibold inline-flex items-center gap-1.5"
          >
            <LogOut className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span className="hidden sm:inline">Sign Out</span>
          </button>
        </div>
      </div>
    </header>
  );
};
