import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import {
  CheckCircle2,
  LogOut,
  Mail,
  MapPin,
  PackageCheck,
  Trash2,
  User
} from 'lucide-react';
import { BuyerMarketplaceShell } from '../components/grocery/BuyerMarketplaceShell';
import { ProfileSettingsModal } from '../components/dashboard/ProfileSettingsModal';
import { AppearanceToggle } from '../components/common/AppearanceToggle';
import {
  BuyerSavedAddress,
  readSavedBuyerAddresses,
  removeSavedBuyerAddress
} from '../utils/buyerLocation';
import { AuthenticatedBuyerUser, clearBuyerSession } from '../utils/buyerSession';

export default function BuyerAccountPage() {
  const router = useRouter();
  const [buyerUser, setBuyerUser] = useState<AuthenticatedBuyerUser | null>(null);
  const [buyerToken, setBuyerToken] = useState<string | null>(null);
  const [sessionResolved, setSessionResolved] = useState(false);
  const [savedAddresses, setSavedAddresses] = useState<BuyerSavedAddress[]>([]);
  const [isEmailModalOpen, setIsEmailModalOpen] = useState(false);

  const handleUserHydrated = useCallback(
    (user: AuthenticatedBuyerUser | null, token: string | null) => {
      setBuyerUser(user);
      setBuyerToken(token);
      setSessionResolved(true);
      setSavedAddresses(readSavedBuyerAddresses(user?.address ?? null));
    },
    []
  );

  useEffect(() => {
    if (sessionResolved && (!buyerUser || !buyerToken)) {
      void router.replace('/login?workspace=buyer&returnTo=%2Faccount&reason=auth_required');
    }
  }, [sessionResolved, buyerUser, buyerToken, router]);

  return (
    <BuyerMarketplaceShell
      title="My Account — StreetVerse"
      onUserHydrated={handleUserHydrated}
    >
      <div className="w-full max-w-4xl mx-auto px-4 sm:px-6 py-6 sm:py-8 flex flex-col gap-6">
        <div>
          <Link href="/" className="text-sm font-medium text-primary hover:underline">
            Back to marketplace
          </Link>
          <h1 className="font-display text-2xl font-bold text-on-surface mt-1">
            Your account
          </h1>
        </div>

        {!sessionResolved || !buyerUser ? (
          <div className="h-44 rounded-xl bg-surface-container-lowest border border-outline-variant animate-pulse" />
        ) : (
          <div className="flex flex-col gap-5">
            {/* Profile Details */}
            <section className="rounded-xl bg-surface-container-lowest border border-outline-variant p-5 flex flex-col gap-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className="w-11 h-11 rounded-full bg-primary text-on-primary flex items-center justify-center font-bold text-base shrink-0">
                    {buyerUser.fullName ? buyerUser.fullName.charAt(0).toUpperCase() : 'B'}
                  </div>
                  <div>
                    <h2 className="font-display text-lg font-bold text-on-surface flex items-center gap-2">
                      <span>{buyerUser.fullName || 'Buyer Account'}</span>
                      {buyerUser.isEmailVerified && (
                        <CheckCircle2 className="w-4 h-4 text-secondary shrink-0" aria-label="Verified email" />
                      )}
                    </h2>
                    <p className="text-sm text-on-surface-variant">{buyerUser.email}</p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setIsEmailModalOpen(true)}
                  className="min-h-[40px] px-4 py-2 rounded-lg border border-outline-variant bg-surface-container-low hover:bg-surface-container text-sm font-medium text-on-surface inline-flex items-center gap-2"
                >
                  <Mail className="w-4 h-4 text-primary" aria-hidden="true" />
                  <span>Update email</span>
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-3 border-t border-outline-variant/60 text-sm">
                <div>
                  <span className="text-xs font-medium text-on-surface-variant block">Mobile number</span>
                  <span className="font-medium text-on-surface">{buyerUser.phone || 'Not provided'}</span>
                </div>
                <div>
                  <span className="text-xs font-medium text-on-surface-variant block">Primary address</span>
                  <span className="font-medium text-on-surface">{buyerUser.address || 'Not saved yet'}</span>
                </div>
              </div>
            </section>

            {/* Saved Neighborhood Addresses */}
            <section className="rounded-xl bg-surface-container-lowest border border-outline-variant p-5 flex flex-col gap-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="font-display text-base font-bold text-on-surface flex items-center gap-2">
                  <MapPin className="w-4 h-4 text-primary" aria-hidden="true" />
                  <span>Saved addresses</span>
                </h2>
                <Link href="/" className="text-sm font-semibold text-primary hover:underline">
                  Manage on homepage
                </Link>
              </div>
              {savedAddresses.length === 0 ? (
                <p className="text-sm text-on-surface-variant">
                  No additional local addresses saved yet.
                </p>
              ) : (
                <div className="flex flex-col gap-2">
                  {savedAddresses.map((addr) => (
                    <div
                      key={addr.id}
                      className="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-lg bg-surface-container-low border border-outline-variant text-sm"
                    >
                      <span className="text-on-surface truncate">{addr.label}</span>
                      {addr.source === 'SAVED_ADDRESS' && (
                        <button
                          type="button"
                          aria-label={`Remove ${addr.label}`}
                          onClick={() =>
                            setSavedAddresses(removeSavedBuyerAddress(addr.id, buyerUser.address ?? null))
                          }
                          className="p-1.5 text-on-surface-variant hover:text-error"
                        >
                          <Trash2 className="w-4 h-4" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Appearance & Quick Actions */}
            <section className="rounded-xl bg-surface-container-lowest border border-outline-variant p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <User className="w-5 h-5 text-primary shrink-0" aria-hidden="true" />
                <div>
                  <h2 className="font-display text-base font-bold text-on-surface">
                    Appearance and shortcuts
                  </h2>
                  <p className="text-sm text-on-surface-variant">
                    Switch between Light and Dark mode, view your orders, or sign out.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <AppearanceToggle />
                <Link
                  href="/orders"
                  className="min-h-[40px] px-4 py-2 rounded-lg border border-outline-variant bg-surface-container-low text-sm font-medium text-on-surface inline-flex items-center gap-2"
                >
                  <PackageCheck className="w-4 h-4 text-primary" aria-hidden="true" />
                  <span>Orders</span>
                </Link>
                <button
                  type="button"
                  onClick={() => {
                    clearBuyerSession();
                    void router.replace('/login?workspace=buyer');
                  }}
                  className="min-h-[40px] px-4 py-2 rounded-lg bg-error-container text-on-error-container text-sm font-semibold inline-flex items-center gap-2"
                >
                  <LogOut className="w-4 h-4" aria-hidden="true" />
                  <span>Sign out</span>
                </button>
              </div>
            </section>
          </div>
        )}
      </div>

      {isEmailModalOpen && buyerUser && (
        <ProfileSettingsModal
          user={buyerUser}
          onClose={() => setIsEmailModalOpen(false)}
          onSessionExpired={() => {
            setIsEmailModalOpen(false);
            clearBuyerSession();
            void router.replace('/login?workspace=buyer&returnTo=%2Faccount&reason=auth_required');
          }}
          onUserUpdated={(updated) => {
            setBuyerUser(updated);
          }}
        />
      )}
    </BuyerMarketplaceShell>
  );
}
