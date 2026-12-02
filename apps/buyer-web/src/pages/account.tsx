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
  createBuyerAddressOnServer,
  deleteBuyerAddressOnServer,
  fetchBuyerAddressesFromServer,
  isValidCoordinatePair,
  mergeBuyerSavedAddresses,
  readSavedBuyerAddresses,
  removeSavedBuyerAddress,
  saveSelectedBuyerLocation,
  selectDefaultBuyerAddressOnServer,
  serverAddressToBuyerLocation
} from '../utils/buyerLocation';
import { connectDiscoverySocket } from '../utils/discoveryRealtime';
import { AuthenticatedBuyerUser, clearBuyerSession } from '../utils/buyerSession';

export default function BuyerAccountPage() {
  const router = useRouter();
  const [buyerUser, setBuyerUser] = useState<AuthenticatedBuyerUser | null>(null);
  const [buyerToken, setBuyerToken] = useState<string | null>(null);
  const [sessionResolved, setSessionResolved] = useState(false);
  const [savedAddresses, setSavedAddresses] = useState<BuyerSavedAddress[]>([]);
  const [newAddressInput, setNewAddressInput] = useState('');
  const [addressSaving, setAddressSaving] = useState(false);
  const [addressError, setAddressError] = useState<string | null>(null);
  const [addressSuccess, setAddressSuccess] = useState<string | null>(null);
  const [isEmailModalOpen, setIsEmailModalOpen] = useState(false);

  const loadAccountAddresses = useCallback(
    async (user: AuthenticatedBuyerUser | null, token: string | null) => {
      const localList = readSavedBuyerAddresses(user?.address ?? null);
      if (!token) {
        setSavedAddresses(localList);
        return;
      }
      const res = await fetchBuyerAddressesFromServer({ token });
      if (res.ok) {
        setSavedAddresses(mergeBuyerSavedAddresses(res.addresses, localList));
      } else {
        setSavedAddresses(localList);
      }
    },
    []
  );

  const handleUserHydrated = useCallback(
    (user: AuthenticatedBuyerUser | null, token: string | null) => {
      setBuyerUser(user);
      setBuyerToken(token);
      setSessionResolved(true);
      void loadAccountAddresses(user, token);
    },
    [loadAccountAddresses]
  );

  useEffect(() => {
    if (!buyerToken) return;
    const conn = connectDiscoverySocket({
      token: buyerToken,
      onBuyerAddressUpdate: () => {
        void loadAccountAddresses(buyerUser, buyerToken);
      }
    });
    return () => conn.disconnect();
  }, [buyerToken, buyerUser, loadAccountAddresses]);

  useEffect(() => {
    if (sessionResolved && (!buyerUser || !buyerToken)) {
      void router.replace('/login?workspace=buyer&returnTo=%2Faccount&reason=auth_required');
    }
  }, [sessionResolved, buyerUser, buyerToken, router]);

  const handleAddServerAddress = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!buyerToken) return;
    const cleaned = newAddressInput.trim();
    if (!cleaned) {
      setAddressError('Please enter a delivery address, neighborhood, or 6-digit PIN code.');
      return;
    }
    setAddressError(null);
    setAddressSuccess(null);
    setAddressSaving(true);
    const res = await createBuyerAddressOnServer({
      token: buyerToken,
      payload: {
        addressLine: cleaned,
        isDefault: true
      }
    });
    setAddressSaving(false);
    if (!res.ok) {
      setAddressError(res.error);
      return;
    }
    if (isValidCoordinatePair(res.address.latitude, res.address.longitude)) {
      saveSelectedBuyerLocation(serverAddressToBuyerLocation(res.address, 2));
    }
    setNewAddressInput('');
    setAddressSuccess('Delivery address saved and set as active for 2 km store discovery.');
    await loadAccountAddresses(buyerUser, buyerToken);
  };

  const handleSelectAddress = async (addr: BuyerSavedAddress) => {
    if (!buyerToken || addr.source !== 'SERVER_ADDRESS') return;
    setAddressError(null);
    setAddressSuccess(null);
    const res = await selectDefaultBuyerAddressOnServer({
      token: buyerToken,
      addressId: addr.id,
      payload: { isDefault: true }
    });
    if (!res.ok) {
      setAddressError(res.error);
      return;
    }
    if (isValidCoordinatePair(res.address.latitude, res.address.longitude)) {
      saveSelectedBuyerLocation(serverAddressToBuyerLocation(res.address, 2));
    }
    setAddressSuccess(`Selected "${addr.label}" for 2 km nearby discovery.`);
    await loadAccountAddresses(buyerUser, buyerToken);
  };

  const handleDeleteAddress = async (addr: BuyerSavedAddress) => {
    if (!buyerUser) return;
    setAddressError(null);
    setAddressSuccess(null);
    if (buyerToken && addr.source === 'SERVER_ADDRESS') {
      const res = await deleteBuyerAddressOnServer({
        token: buyerToken,
        addressId: addr.id
      });
      if (!res.ok) {
        setAddressError(res.error || 'Could not remove saved address.');
        return;
      }
      await loadAccountAddresses(buyerUser, buyerToken);
      return;
    }
    setSavedAddresses(removeSavedBuyerAddress(addr.id, buyerUser.address ?? null));
  };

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

              <form onSubmit={(e) => void handleAddServerAddress(e)} className="flex flex-col sm:flex-row gap-2">
                <input
                  type="text"
                  value={newAddressInput}
                  onChange={(e) => setNewAddressInput(e.target.value)}
                  placeholder="Add delivery address (e.g. Kothrud, Pune 411038)"
                  aria-label="New delivery address"
                  className="flex-1 min-h-[42px] px-3 py-2 rounded-lg bg-surface-container-low border border-outline-variant text-sm text-on-surface"
                />
                <button
                  type="submit"
                  disabled={addressSaving}
                  className="min-h-[42px] px-4 py-2 rounded-lg bg-primary text-on-primary text-sm font-semibold disabled:opacity-60"
                >
                  {addressSaving ? 'Locating & Saving...' : 'Add Address'}
                </button>
              </form>

              {addressError && (
                <div role="alert" className="rounded-lg bg-error-container px-3 py-2 text-xs text-on-error-container">
                  {addressError}
                </div>
              )}
              {addressSuccess && (
                <div className="rounded-lg bg-secondary-container px-3 py-2 text-xs text-on-secondary-container font-medium">
                  {addressSuccess}
                </div>
              )}

              {savedAddresses.length === 0 ? (
                <p className="text-sm text-on-surface-variant">
                  No delivery addresses saved yet. Add one above to discover stores within 2 km.
                </p>
              ) : (
                <div className="flex flex-col gap-2">
                  {savedAddresses.map((addr) => (
                    <div
                      key={addr.id}
                      className={`flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-lg border text-sm ${
                        addr.isDefault
                          ? 'bg-primary/10 border-primary/40'
                          : 'bg-surface-container-low border-outline-variant'
                      }`}
                    >
                      <div className="min-w-0 flex-1 flex items-center gap-2">
                        <span className="text-on-surface truncate">{addr.label}</span>
                        {addr.isDefault && (
                          <span className="shrink-0 text-[11px] font-semibold px-2 py-0.5 rounded-full bg-primary text-on-primary">
                            Default
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {addr.source === 'SERVER_ADDRESS' && !addr.isDefault && (
                          <button
                            type="button"
                            onClick={() => void handleSelectAddress(addr)}
                            className="px-2.5 py-1 rounded-md border border-outline-variant bg-surface-container-lowest text-xs font-medium text-primary hover:bg-surface-container"
                          >
                            Use this
                          </button>
                        )}
                        {(addr.source === 'SAVED_ADDRESS' || addr.source === 'SERVER_ADDRESS') && (
                          <button
                            type="button"
                            aria-label={`Remove ${addr.label}`}
                            onClick={() => void handleDeleteAddress(addr)}
                            className="p-1.5 text-on-surface-variant hover:text-error"
                          >
                            <Trash2 className="w-4 h-4" aria-hidden="true" />
                          </button>
                        )}
                      </div>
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
