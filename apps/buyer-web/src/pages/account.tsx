import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import {
  Bookmark,
  Briefcase,
  CheckCircle2,
  Home,
  LogOut,
  Mail,
  MapPin,
  PackageCheck,
  Pencil,
  Plus,
  Trash2,
  User
} from 'lucide-react';
import { BuyerMarketplaceShell } from '../components/grocery/BuyerMarketplaceShell';
import { BuyerAddressModal } from '../components/grocery/BuyerAddressModal';
import { ProfileSettingsModal } from '../components/dashboard/ProfileSettingsModal';
import { AppearanceToggle } from '../components/common/AppearanceToggle';
import {
  BuyerSavedAddress,
  composeStructuredDisplayAddress,
  createUnsetLocation,
  deleteBuyerAddressOnServer,
  fetchBuyerAddressesFromServer,
  isValidCoordinatePair,
  mergeBuyerSavedAddresses,
  readSavedBuyerAddresses,
  readSelectedBuyerLocation,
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
  const [addressError, setAddressError] = useState<string | null>(null);
  const [addressSuccess, setAddressSuccess] = useState<string | null>(null);
  const [isEmailModalOpen, setIsEmailModalOpen] = useState(false);
  const [addressModalState, setAddressModalState] = useState<{
    open: boolean;
    mode: 'create' | 'edit';
    address: BuyerSavedAddress | null;
  }>({ open: false, mode: 'create', address: null });
  const [deleteTarget, setDeleteTarget] = useState<BuyerSavedAddress | null>(null);
  const [deleting, setDeleting] = useState(false);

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
        if (res.legacyHomeAddress !== undefined) {
          setBuyerUser((prev) => (prev ? { ...prev, address: res.legacyHomeAddress ?? null } : prev));
        }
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
    setAddressSuccess(`Active address set to "${res.address.label || addr.label}" for 2 km discovery.`);
    await loadAccountAddresses(buyerUser, buyerToken);
  };

  const handleConfirmDeleteAddress = async () => {
    const addr = deleteTarget;
    if (!buyerUser || !addr) return;
    setAddressError(null);
    setAddressSuccess(null);
    setDeleting(true);
    if (buyerToken && addr.source === 'SERVER_ADDRESS') {
      const res = await deleteBuyerAddressOnServer({
        token: buyerToken,
        addressId: addr.id
      });
      setDeleting(false);
      if (!res.ok) {
        setAddressError(res.error || 'Could not remove saved address.');
        return;
      }
      const activeLoc = readSelectedBuyerLocation(buyerUser.address ?? null);
      if (activeLoc.id === addr.id) {
        if (
          res.promotedDefaultAddress &&
          isValidCoordinatePair(
            res.promotedDefaultAddress.latitude,
            res.promotedDefaultAddress.longitude
          )
        ) {
          saveSelectedBuyerLocation(serverAddressToBuyerLocation(res.promotedDefaultAddress, 2));
        } else {
          saveSelectedBuyerLocation(createUnsetLocation(null));
        }
      }
      setDeleteTarget(null);
      setAddressSuccess('Delivery address deleted.');
      await loadAccountAddresses(buyerUser, buyerToken);
      return;
    }
    setDeleting(false);
    const nextLocal = removeSavedBuyerAddress(addr.id, buyerUser.address ?? null);
    setSavedAddresses(nextLocal);
    const activeLoc = readSelectedBuyerLocation(buyerUser.address ?? null);
    if (activeLoc.id === addr.id) {
      saveSelectedBuyerLocation(createUnsetLocation(buyerUser.address ?? null));
    }
    setDeleteTarget(null);
    setAddressSuccess('Delivery address deleted.');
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
            <section className="rounded-xl bg-surface-container-lowest border border-outline-variant p-5 flex flex-col gap-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="font-display text-base font-bold text-on-surface flex items-center gap-2">
                    <MapPin className="w-4 h-4 text-primary" aria-hidden="true" />
                    <span>Saved delivery addresses</span>
                  </h2>
                  <p className="text-xs text-on-surface-variant mt-0.5">
                    Add flat/house details, edit anytime, or switch your active address for 2 km store discovery.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setAddressError(null);
                      setAddressSuccess(null);
                      setAddressModalState({ open: true, mode: 'create', address: null });
                    }}
                    className="min-h-[40px] px-4 py-2 rounded-lg bg-primary text-on-primary text-sm font-semibold inline-flex items-center gap-1.5 hover:opacity-95"
                  >
                    <Plus className="w-4 h-4" aria-hidden="true" />
                    <span>Add New Address</span>
                  </button>
                  <Link href="/" className="min-h-[40px] px-3 py-2 rounded-lg border border-outline-variant bg-surface-container-low text-xs font-semibold text-on-surface inline-flex items-center">
                    Discover Nearby
                  </Link>
                </div>
              </div>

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
                <div className="rounded-xl bg-surface-container-low border border-dashed border-outline-variant p-5 text-center flex flex-col items-center gap-2">
                  <p className="text-sm font-medium text-on-surface">
                    No delivery addresses saved yet.
                  </p>
                  <p className="text-xs text-on-surface-variant max-w-md">
                    Add your House/Flat, Society, Area, and PIN code to discover eligible open stores within 2 km.
                  </p>
                </div>
              ) : (
                <div className="flex flex-col gap-2.5">
                  {savedAddresses.map((addr) => {
                    const TagIcon =
                      addr.addressType === 'WORK'
                        ? Briefcase
                        : addr.addressType === 'OTHER'
                          ? Bookmark
                          : Home;
                    const displayLine = composeStructuredDisplayAddress({
                      houseFlatFloor: addr.houseFlatFloor,
                      buildingSociety: addr.buildingSociety,
                      landmarkArea: addr.landmarkArea,
                      locality: addr.locality,
                      city: addr.city,
                      state: addr.state,
                      pincode: addr.pincode,
                      fallbackAddressLine: addr.label
                    });
                    return (
                      <div
                        key={addr.id}
                        className={`flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3 rounded-xl border text-sm ${
                          addr.isDefault
                            ? 'bg-primary/10 border-primary/40'
                            : 'bg-surface-container-low border-outline-variant'
                        }`}
                      >
                        <div className="min-w-0 flex-1 flex flex-col gap-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="inline-flex items-center gap-1 font-bold text-on-surface">
                              <TagIcon className="w-3.5 h-3.5 text-primary" aria-hidden="true" />
                              <span>{addr.tagLabel || (addr.source === 'PROFILE_ADDRESS' ? 'Profile Address' : 'Home')}</span>
                            </span>
                            {addr.isDefault && (
                              <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-primary text-on-primary">
                                Default
                              </span>
                            )}
                          </div>
                          <p className="text-sm text-on-surface break-words">{displayLine}</p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          {addr.source === 'SERVER_ADDRESS' && !addr.isDefault && (
                            <button
                              type="button"
                              onClick={() => void handleSelectAddress(addr)}
                              className="min-h-[36px] px-3 py-1.5 rounded-lg border border-outline-variant bg-surface-container-lowest text-xs font-semibold text-primary hover:bg-surface-container"
                            >
                              Set Default
                            </button>
                          )}
                          {(addr.source === 'SAVED_ADDRESS' || addr.source === 'SERVER_ADDRESS') && (
                            <button
                              type="button"
                              onClick={() => {
                                setAddressError(null);
                                setAddressSuccess(null);
                                setAddressModalState({ open: true, mode: 'edit', address: addr });
                              }}
                              aria-label={`Edit ${addr.tagLabel || addr.label}`}
                              className="min-h-[36px] px-3 py-1.5 rounded-lg border border-outline-variant bg-surface-container-lowest text-xs font-medium text-on-surface hover:bg-surface-container inline-flex items-center gap-1"
                            >
                              <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                              <span>Edit</span>
                            </button>
                          )}
                          {(addr.source === 'SAVED_ADDRESS' || addr.source === 'SERVER_ADDRESS') && (
                            <button
                              type="button"
                              aria-label={`Delete ${addr.tagLabel || addr.label}`}
                              onClick={() => setDeleteTarget(addr)}
                              className="min-h-[36px] px-3 py-1.5 rounded-lg border border-outline-variant bg-surface-container-lowest text-xs font-medium text-error hover:bg-error-container inline-flex items-center gap-1"
                            >
                              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                              <span>Delete</span>
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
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

      <BuyerAddressModal
        isOpen={addressModalState.open}
        mode={addressModalState.mode}
        editingAddress={addressModalState.address}
        buyerToken={buyerToken}
        profileAddress={buyerUser?.address ?? null}
        onClose={() => setAddressModalState({ open: false, mode: 'create', address: null })}
        onSaved={(result) => {
          if (isValidCoordinatePair(result.selectedLocation.latitude, result.selectedLocation.longitude)) {
            saveSelectedBuyerLocation(result.selectedLocation);
          }
          if (result.serverAddress?.isDefault) {
            setBuyerUser((prev) =>
              prev ? { ...prev, address: result.serverAddress!.addressLine } : prev
            );
          }
          setAddressSuccess(
            addressModalState.mode === 'edit'
              ? 'Delivery address updated and coordinates refreshed for 2 km discovery.'
              : 'Delivery address saved and set active for 2 km store discovery.'
          );
          void loadAccountAddresses(buyerUser, buyerToken);
        }}
      />

      {deleteTarget && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[2px] flex items-center justify-center p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-address-confirm-title"
            className="w-full max-w-md bg-surface-container-lowest border border-outline-variant rounded-2xl p-5 shadow-xl flex flex-col gap-3"
          >
            <h3 id="delete-address-confirm-title" className="font-display text-base font-bold text-on-surface">
              Delete delivery address?
            </h3>
            <p className="text-sm text-on-surface-variant">
              Remove <strong className="text-on-surface">{deleteTarget.label}</strong> from your saved addresses?
              Past orders retain their own delivery snapshot.
            </p>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setDeleteTarget(null)}
                className="min-h-[40px] px-4 py-2 rounded-lg border border-outline-variant bg-surface-container-low text-sm font-medium text-on-surface"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={() => void handleConfirmDeleteAddress()}
                className="min-h-[40px] px-4 py-2 rounded-lg bg-error text-on-error text-sm font-semibold disabled:opacity-60"
              >
                {deleting ? 'Deleting...' : 'Confirm Delete'}
              </button>
            </div>
          </div>
        </div>
      )}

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
