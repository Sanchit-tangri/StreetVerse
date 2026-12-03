import React, { useEffect, useState } from 'react';
import {
  Bookmark,
  Briefcase,
  ChevronDown,
  ChevronUp,
  Home,
  LocateFixed,
  MapPin,
  Pencil,
  Plus,
  Search,
  Trash2,
  X
} from 'lucide-react';
import {
  addSavedBuyerAddress,
  BuyerSavedAddress,
  BuyerSelectedLocation,
  createBuyerAddressOnServer,
  createManualBuyerLocation,
  createUnsetLocation,
  deleteBuyerAddressOnServer,
  extractPincodeFromText,
  geocodeBuyerAddress,
  isValidCoordinatePair,
  mergeBuyerSavedAddresses,
  removeSavedBuyerAddress,
  requestBrowserGeolocation,
  selectDefaultBuyerAddressOnServer,
  serverAddressToBuyerLocation,
  StoreCoverageNotice
} from '../../utils/buyerLocation';
import type { DiscoverySocketState } from '../../utils/discoveryRealtime';
import { BuyerAddressModal } from './BuyerAddressModal';

interface BuyerLocationBarProps {
  selectedLocation: BuyerSelectedLocation;
  savedAddresses: BuyerSavedAddress[];
  profileAddress?: string | null;
  buyerToken?: string | null;
  filterByLocationText: boolean;
  selectedRadiusKm: number | null;
  coverageNotice: StoreCoverageNotice;
  realtimeStatus?: DiscoverySocketState;
  lastRealtimeUpdateAt?: string | null;
  externalOpen?: boolean;
  onExternalOpenHandled?: () => void;
  onSelectLocation: (next: BuyerSelectedLocation, nextSaved?: BuyerSavedAddress[]) => void;
  onToggleFilterByLocation: (enabled: boolean) => void;
  onSelectRadiusKm: (radiusKm: number | null) => void;
  onAddressesSynced?: () => void;
}

export const BuyerLocationBar: React.FC<BuyerLocationBarProps> = ({
  selectedLocation,
  savedAddresses,
  profileAddress,
  buyerToken,
  filterByLocationText,
  selectedRadiusKm,
  coverageNotice,
  realtimeStatus,
  lastRealtimeUpdateAt,
  externalOpen = false,
  onExternalOpenHandled,
  onSelectLocation,
  onToggleFilterByLocation,
  onSelectRadiusKm,
  onAddressesSynced
}) => {
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [structuredModalState, setStructuredModalState] = useState<{
    open: boolean;
    mode: 'create' | 'edit';
    address: BuyerSavedAddress | null;
  }>({ open: false, mode: 'create', address: null });
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [showAdvancedMap, setShowAdvancedMap] = useState(false);

  const [manualInput, setManualInput] = useState('');
  const [latInput, setLatInput] = useState(
    selectedLocation.latitude !== null ? String(selectedLocation.latitude) : ''
  );
  const [lngInput, setLngInput] = useState(
    selectedLocation.longitude !== null ? String(selectedLocation.longitude) : ''
  );
  const [saveToAddressBook, setSaveToAddressBook] = useState(true);
  const [gpsLoading, setGpsLoading] = useState(false);
  const [osmLoading, setOsmLoading] = useState(false);
  const [coordsEditedManually, setCoordsEditedManually] = useState(false);
  const [locationError, setLocationError] = useState<string | null>(null);
  const [lookupSuccess, setLookupSuccess] = useState<string | null>(null);

  useEffect(() => {
    if (externalOpen) {
      setLocationError(null);
      setLookupSuccess(null);
      setCoordsEditedManually(false);
      setIsModalOpen(true);
      onExternalOpenHandled?.();
    }
  }, [externalOpen, onExternalOpenHandled]);

  const parsedLat = latInput.trim() ? Number(latInput.trim()) : Number.NaN;
  const parsedLng = lngInput.trim() ? Number(lngInput.trim()) : Number.NaN;
  const hasDraftCoords = isValidCoordinatePair(parsedLat, parsedLng);
  const activeCoordsAvailable = isValidCoordinatePair(
    selectedLocation.latitude,
    selectedLocation.longitude
  );

  const handleManualApply = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = manualInput.trim();
    const hasLatInput = latInput.trim().length > 0;
    const hasLngInput = lngInput.trim().length > 0;

    if (hasLatInput !== hasLngInput) {
      setLocationError('Enter both coordinates or leave them blank to locate your address automatically.');
      return;
    }
    if (hasLatInput && !hasDraftCoords) {
      setLocationError('Invalid coordinates entered.');
      return;
    }
    if (!cleaned && !hasDraftCoords) {
      setLocationError('Please enter a delivery address, neighborhood, city, or 6-digit PIN code.');
      return;
    }

    setLocationError(null);
    setLookupSuccess(null);

    const useManualCoords = coordsEditedManually && hasDraftCoords;

    let resolvedLat: number | null = useManualCoords || (!cleaned && hasDraftCoords) ? parsedLat : null;
    let resolvedLng: number | null = useManualCoords || (!cleaned && hasDraftCoords) ? parsedLng : null;

    // Automatically geocode typed address unless coordinates were explicitly edited in this modal session.
    // Do NOT require browser GPS permission and NEVER invent fallback coordinates.
    if (cleaned && !useManualCoords) {
      setOsmLoading(true);
      const geo = await geocodeBuyerAddress({ address: cleaned });
      setOsmLoading(false);
      if (!geo.ok) {
        setLocationError(geo.error);
        return;
      }
      resolvedLat = geo.best.latitude;
      resolvedLng = geo.best.longitude;
      setLatInput(String(resolvedLat));
      setLngInput(String(resolvedLng));
    }

    if (buyerToken && saveToAddressBook && cleaned && resolvedLat !== null && resolvedLng !== null) {
      setOsmLoading(true);
      const savedRes = await createBuyerAddressOnServer({
        token: buyerToken,
        payload: {
          addressLine: cleaned,
          pincode: extractPincodeFromText(cleaned),
          latitude: resolvedLat,
          longitude: resolvedLng,
          isDefault: true
        }
      });
      setOsmLoading(false);
      if (!savedRes.ok) {
        setLocationError(savedRes.error);
        return;
      }
      const nextLoc = serverAddressToBuyerLocation(savedRes.address, 2);
      const nextSaved = mergeBuyerSavedAddresses(
        [savedRes.address],
        addSavedBuyerAddress(cleaned, profileAddress, undefined, {
          latitude: resolvedLat,
          longitude: resolvedLng
        })
      );
      onSelectLocation(nextLoc, nextSaved);
      onAddressesSynced?.();
      setManualInput('');
      setCoordsEditedManually(false);
      setIsModalOpen(false);
      return;
    }

    const nextLoc = createManualBuyerLocation(cleaned, {
      latitude: resolvedLat,
      longitude: resolvedLng,
      radiusKm: 2,
      source: hasDraftCoords && !cleaned ? 'MAP_PIN' : 'MANUAL'
    });
    const nextSaved =
      saveToAddressBook && cleaned
        ? addSavedBuyerAddress(cleaned, profileAddress, undefined, {
          latitude: nextLoc.latitude,
          longitude: nextLoc.longitude
        })
        : savedAddresses;
    onSelectLocation(nextLoc, nextSaved);
    setManualInput('');
    setCoordsEditedManually(false);
    setIsModalOpen(false);
  };

  const handleLookupOsmCoordinates = async () => {
    setLocationError(null);
    setLookupSuccess(null);
    setOsmLoading(true);
    const res = await geocodeBuyerAddress({ address: manualInput });
    setOsmLoading(false);
    if (!res.ok) {
      setLocationError(res.error);
      return;
    }
    const best = res.best;
    setLatInput(String(best.latitude));
    setLngInput(String(best.longitude));
    setCoordsEditedManually(true);
    setLookupSuccess(
      `Address located (${best.displayName.split(',').slice(0, 2).join(',')}). Select Apply Location to view stores within 2 km.`
    );
  };

  const handleUseGps = async () => {
    setLocationError(null);
    setLookupSuccess(null);
    setGpsLoading(true);
    const res = await requestBrowserGeolocation();
    setGpsLoading(false);
    if (!res.ok) {
      setLocationError(res.message);
      return;
    }
    setLatInput(String(res.location.latitude ?? ''));
    setLngInput(String(res.location.longitude ?? ''));
    onSelectLocation({
      ...res.location,
      preferredRadiusKm: 2
    });
    setIsModalOpen(false);
  };

  const handleMapGridClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const baseLat = hasDraftCoords ? parsedLat : selectedLocation.latitude ?? 18.5074;
    const baseLng = hasDraftCoords ? parsedLng : selectedLocation.longitude ?? 73.8077;
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = (e.clientX - rect.left) / rect.width - 0.5;
    const relY = 0.5 - (e.clientY - rect.top) / rect.height;
    const nextLat = Math.max(-90, Math.min(90, baseLat + relY * 0.01)).toFixed(6);
    const nextLng = Math.max(-180, Math.min(180, baseLng + relX * 0.01)).toFixed(6);
    setLatInput(nextLat);
    setLngInput(nextLng);
    setCoordsEditedManually(true);
    setLookupSuccess('Map pin updated. Select Apply Location to browse stores within 2 km.');
  };

  const handleSelectSaved = async (addr: BuyerSavedAddress) => {
    setLocationError(null);
    setLookupSuccess(null);

    let resolvedLat = addr.latitude;
    let resolvedLng = addr.longitude;

    if (!isValidCoordinatePair(resolvedLat, resolvedLng)) {
      setOsmLoading(true);
      const geo = await geocodeBuyerAddress({
        address: addr.label,
        landmarkArea: addr.landmarkArea ?? null,
        city: addr.city ?? null,
        state: addr.state ?? null,
        pincode: addr.pincode ?? null
      });
      setOsmLoading(false);
      if (!geo.ok) {
        setManualInput(addr.label);
        setLocationError(geo.error);
        return;
      }
      resolvedLat = geo.best.latitude;
      resolvedLng = geo.best.longitude;
    }

    if (buyerToken && addr.source === 'SERVER_ADDRESS') {
      setOsmLoading(true);
      const selRes = await selectDefaultBuyerAddressOnServer({
        token: buyerToken,
        addressId: addr.id,
        payload:
          addr.latitude !== resolvedLat || addr.longitude !== resolvedLng
            ? { latitude: resolvedLat, longitude: resolvedLng, isDefault: true }
            : { isDefault: true }
      });
      setOsmLoading(false);
      if (!selRes.ok) {
        setLocationError(selRes.error);
        return;
      }
      setLatInput(String(resolvedLat));
      setLngInput(String(resolvedLng));
      onSelectLocation(serverAddressToBuyerLocation(selRes.address, 2));
      onAddressesSynced?.();
      setIsModalOpen(false);
      return;
    }

    const manual = createManualBuyerLocation(addr.label, {
      latitude: resolvedLat,
      longitude: resolvedLng,
      radiusKm: 2,
      source: addr.source === 'PROFILE_ADDRESS' ? 'PROFILE_ADDRESS' : 'SAVED_ADDRESS'
    });
    setLatInput(resolvedLat !== null ? String(resolvedLat) : '');
    setLngInput(resolvedLng !== null ? String(resolvedLng) : '');
    onSelectLocation({
      ...manual,
      id: addr.id
    });
    setIsModalOpen(false);
  };

  const handleRemoveSaved = async (addr: BuyerSavedAddress) => {
    setLocationError(null);
    if (buyerToken && addr.source === 'SERVER_ADDRESS') {
      const delRes = await deleteBuyerAddressOnServer({ token: buyerToken, addressId: addr.id });
      if (!delRes.ok) {
        setLocationError(delRes.error || 'Could not remove saved address.');
        return;
      }
      setConfirmDeleteId(null);
      const nextSaved = savedAddresses.filter((item) => item.id !== addr.id);
      if (selectedLocation.id === addr.id) {
        if (
          delRes.promotedDefaultAddress &&
          isValidCoordinatePair(
            delRes.promotedDefaultAddress.latitude,
            delRes.promotedDefaultAddress.longitude
          )
        ) {
          onSelectLocation(serverAddressToBuyerLocation(delRes.promotedDefaultAddress, 2), nextSaved);
        } else {
          onSelectLocation(createUnsetLocation(nextSaved.length > 0 ? profileAddress : null), nextSaved);
        }
      } else {
        onSelectLocation(selectedLocation, nextSaved);
      }
      onAddressesSynced?.();
      return;
    }

    setConfirmDeleteId(null);
    const nextSaved = removeSavedBuyerAddress(addr.id, profileAddress);
    if (selectedLocation.id === addr.id) {
      onSelectLocation(createUnsetLocation(profileAddress), nextSaved);
    } else {
      onSelectLocation(selectedLocation, nextSaved);
    }
  };

  const previewLat = hasDraftCoords ? parsedLat : selectedLocation.latitude;
  const previewLng = hasDraftCoords ? parsedLng : selectedLocation.longitude;
  const osmEmbedUrl = isValidCoordinatePair(previewLat, previewLng)
    ? `https://www.openstreetmap.org/export/embed.html?bbox=${(previewLng! - 0.01).toFixed(6)}%2C${(
      previewLat! - 0.01
    ).toFixed(6)}%2C${(previewLng! + 0.01).toFixed(6)}%2C${(previewLat! + 0.01).toFixed(
      6
    )}&layer=mapnik&marker=${previewLat!.toFixed(6)}%2C${previewLng!.toFixed(6)}`
    : null;

  return (
    <>
      {/* Clean Compact Location Strip on Homepage (No exposed lat/lng) */}
      <div className="rounded-xl bg-surface-container-lowest border border-outline-variant px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-9 h-9 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
            <MapPin className="w-4 h-4" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              {selectedLocation.source !== 'UNSET' && selectedLocation.tagLabel && (
                <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-primary/15 text-primary text-[11px] font-bold uppercase tracking-wide shrink-0">
                  {selectedLocation.tagLabel}
                </span>
              )}
              <p className="text-sm font-semibold text-on-surface truncate">
                {selectedLocation.source === 'UNSET'
                  ? 'Delivering to: Select delivery address'
                  : `Delivering to: ${selectedLocation.label}`}
              </p>
              {realtimeStatus === 'connected' && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-secondary/15 text-secondary text-[11px] font-semibold">
                  <span className="w-1.5 h-1.5 rounded-full bg-secondary" aria-hidden="true" />
                  {lastRealtimeUpdateAt ? 'Updated just now' : 'Live updates'}
                </span>
              )}
            </div>
            <p className="text-xs text-on-surface-variant truncate">
              {coverageNotice.tone === 'warning'
                ? coverageNotice.detail
                : 'Showing nearest eligible open stores within your selected radius. Delivery eligibility is checked at checkout.'}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {activeCoordsAvailable && (
            <>
              <select
                aria-label="Discovery radius"
                value={selectedRadiusKm === 5 ? '5' : '2'}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  onSelectRadiusKm(val === 5 ? 5 : 2);
                }}
                className="min-h-[40px] px-3 py-1.5 rounded-lg bg-surface-container-low border border-outline-variant text-xs font-medium text-on-surface cursor-pointer"
              >
                <option value="2">Within 2 km</option>
                <option value="5">Within 5 km</option>
              </select>
              <button
                type="button"
                onClick={() => onSelectRadiusKm(selectedRadiusKm === 5 ? 2 : 5)}
                className="min-h-[40px] px-3 py-1.5 rounded-lg border border-outline-variant bg-surface-container-low hover:bg-surface-container text-xs font-semibold text-primary transition-colors"
              >
                {selectedRadiusKm === 5 ? 'Show stores within 2 km' : 'Show stores within 5 km'}
              </button>
            </>
          )}

          {!activeCoordsAvailable && selectedLocation.searchToken && (
            <label className="inline-flex items-center gap-2 min-h-[40px] px-3 rounded-lg bg-surface-container-low border border-outline-variant text-xs font-medium text-on-surface cursor-pointer select-none">
              <input
                type="checkbox"
                checked={filterByLocationText}
                onChange={(e) => onToggleFilterByLocation(e.target.checked)}
                className="rounded border-outline-variant text-primary"
              />
              <span>Match &ldquo;{selectedLocation.searchToken}&rdquo;</span>
            </label>
          )}

          <button
            type="button"
            onClick={() => {
              setLocationError(null);
              setLookupSuccess(null);
              setCoordsEditedManually(false);
              setIsModalOpen(true);
            }}
            className="min-h-[40px] px-4 py-1.5 rounded-lg bg-primary text-on-primary text-sm font-semibold hover:opacity-95 transition-opacity"
          >
            {selectedLocation.source === 'UNSET' ? 'Set Location' : 'Change Location'}
          </button>

          {selectedLocation.source !== 'UNSET' && (
            <button
              type="button"
              onClick={() => {
                setLatInput('');
                setLngInput('');
                onSelectLocation(createUnsetLocation(null));
              }}
              className="min-h-[40px] px-3 py-1.5 rounded-lg bg-surface-container-low hover:bg-surface-container border border-outline-variant text-sm font-medium text-on-surface-variant"
            >
              Clear
            </button>
          )}
        </div>
      </div>

      {/* Location Selector Modal */}
      {isModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[2px] flex items-center justify-center p-4 overflow-y-auto">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="location-modal-title"
            className="w-full max-w-xl bg-surface-container-lowest border border-outline-variant rounded-2xl shadow-xl overflow-hidden my-auto"
          >
            <div className="px-5 py-4 border-b border-outline-variant flex items-center justify-between gap-3">
              <div>
                <h2 id="location-modal-title" className="font-display text-lg font-bold text-on-surface">
                  Choose your neighborhood
                </h2>
                <p className="text-xs text-on-surface-variant mt-0.5">
                  Find open grocery stores close to your area or PIN code.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close location modal"
                onClick={() => setIsModalOpen(false)}
                className="min-h-[40px] min-w-[40px] rounded-lg hover:bg-surface-container-low flex items-center justify-center text-on-surface-variant"
              >
                <X className="w-5 h-5" aria-hidden="true" />
              </button>
            </div>

            <div className="p-5 flex flex-col gap-4 max-h-[80vh] overflow-y-auto">
              {locationError && (
                <div
                  role="alert"
                  className="rounded-xl bg-error-container border border-error/30 px-3.5 py-2.5 text-sm text-on-error-container"
                >
                  {locationError}
                </div>
              )}
              {lookupSuccess && (
                <div className="rounded-xl bg-secondary-container border border-secondary/30 px-3.5 py-2.5 text-sm text-on-secondary-container font-medium">
                  {lookupSuccess}
                </div>
              )}

              <button
                type="button"
                disabled={gpsLoading}
                onClick={handleUseGps}
                className="w-full min-h-[44px] px-4 py-2.5 rounded-xl border border-primary/40 bg-primary/10 hover:bg-primary/15 text-primary text-sm font-semibold inline-flex items-center justify-center gap-2 disabled:opacity-50"
              >
                <LocateFixed className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>{gpsLoading ? 'Detecting current location...' : 'Use my current location'}</span>
              </button>

              <form onSubmit={handleManualApply} className="flex flex-col gap-3">
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="buyer-location-input" className="text-sm font-medium text-on-surface">
                    Search area, neighborhood, or 6-digit PIN code
                  </label>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <div className="relative flex-1 min-w-0">
                      <Search className="w-4 h-4 text-on-surface-variant absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
                      <input
                        id="buyer-location-input"
                        type="text"
                        value={manualInput}
                        onChange={(e) => setManualInput(e.target.value)}
                        placeholder="e.g. Kothrud, Pune 411038"
                        className="w-full min-h-[44px] pl-9 pr-3 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface placeholder:text-outline"
                      />
                    </div>
                    <button
                      type="button"
                      disabled={osmLoading || !manualInput.trim()}
                      onClick={handleLookupOsmCoordinates}
                      className="min-h-[44px] px-4 py-2 rounded-xl bg-surface-container hover:bg-surface-container-high border border-outline-variant text-sm font-medium text-on-surface disabled:opacity-50 shrink-0"
                    >
                      {osmLoading ? 'Finding...' : 'Find area'}
                    </button>
                  </div>
                </div>

                <label className="inline-flex items-center gap-2 text-sm text-on-surface-variant cursor-pointer">
                  <input
                    type="checkbox"
                    checked={saveToAddressBook}
                    onChange={(e) => setSaveToAddressBook(e.target.checked)}
                    className="rounded border-outline-variant text-primary"
                  />
                  <span>Save to my address list</span>
                </label>

                {/* Saved Addresses */}
                {savedAddresses.length > 0 && (
                  <div className="flex flex-col gap-2 pt-2 border-t border-outline-variant/60">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-on-surface-variant">Saved addresses</span>
                      <button
                        type="button"
                        onClick={() => {
                          setIsModalOpen(false);
                          setStructuredModalState({ open: true, mode: 'create', address: null });
                        }}
                        className="inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline"
                      >
                        <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Add complete address</span>
                      </button>
                    </div>
                    <div className="flex flex-col gap-1.5 max-h-48 overflow-y-auto">
                      {savedAddresses.map((addr) => {
                        const isSelected =
                          selectedLocation.id === addr.id || selectedLocation.label === addr.label;
                        const isConfirming = confirmDeleteId === addr.id;
                        const IconComponent =
                          addr.addressType === 'WORK'
                            ? Briefcase
                            : addr.source === 'PROFILE_ADDRESS' || addr.addressType === 'HOME'
                              ? Home
                              : Bookmark;
                        return (
                          <div
                            key={addr.id}
                            className={`flex flex-col gap-1.5 px-3 py-2 rounded-xl border text-sm ${
                              isSelected
                                ? 'bg-primary/10 border-primary text-on-surface font-semibold'
                                : 'bg-surface-container-low border-outline-variant text-on-surface-variant'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2 min-w-0 flex-1">
                                <IconComponent className="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
                                <div className="min-w-0 flex-1">
                                  {(addr.tagLabel || addr.isDefault) && (
                                    <div className="flex items-center gap-1.5 mb-0.5">
                                      {addr.tagLabel && (
                                        <span className="text-[10px] font-bold uppercase tracking-wide text-primary">
                                          {addr.tagLabel}
                                        </span>
                                      )}
                                      {addr.isDefault && (
                                        <span className="text-[10px] font-semibold px-1.5 py-0.2 rounded bg-primary/15 text-primary">
                                          Default
                                        </span>
                                      )}
                                    </div>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => handleSelectSaved(addr)}
                                    className="w-full text-left truncate font-normal text-on-surface min-h-[28px] block"
                                  >
                                    {addr.label}
                                  </button>
                                </div>
                              </div>
                              <div className="flex items-center gap-1 shrink-0">
                                {(addr.source === 'SAVED_ADDRESS' || addr.source === 'SERVER_ADDRESS') && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setIsModalOpen(false);
                                      setStructuredModalState({ open: true, mode: 'edit', address: addr });
                                    }}
                                    aria-label={`Edit ${addr.label}`}
                                    className="p-1.5 text-on-surface-variant hover:text-primary"
                                  >
                                    <Pencil className="w-4 h-4" aria-hidden="true" />
                                  </button>
                                )}
                                {(addr.source === 'SAVED_ADDRESS' || addr.source === 'SERVER_ADDRESS') && (
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteId(isConfirming ? null : addr.id)}
                                    aria-label={`Remove ${addr.label}`}
                                    className="p-1.5 text-on-surface-variant hover:text-error"
                                  >
                                    <Trash2 className="w-4 h-4" aria-hidden="true" />
                                  </button>
                                )}
                              </div>
                            </div>
                            {isConfirming && (
                              <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-outline-variant/60 text-xs">
                                <span className="text-on-surface-variant">Delete this address?</span>
                                <div className="flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteId(null)}
                                    className="px-2 py-1 rounded-md border border-outline-variant bg-surface-container-lowest text-on-surface"
                                  >
                                    Cancel
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void handleRemoveSaved(addr)}
                                    className="px-2.5 py-1 rounded-md bg-error text-on-error font-semibold"
                                  >
                                    Confirm Delete
                                  </button>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {savedAddresses.length === 0 && (
                  <div className="flex items-center justify-between gap-2 pt-2 border-t border-outline-variant/60">
                    <span className="text-xs text-on-surface-variant">Need flat, building, or Home/Work labels?</span>
                    <button
                      type="button"
                      onClick={() => {
                        setIsModalOpen(false);
                        setStructuredModalState({ open: true, mode: 'create', address: null });
                      }}
                      className="inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline shrink-0"
                    >
                      <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Add complete address</span>
                    </button>
                  </div>
                )}

                {/* Collapsible Advanced Map Pin & Coordinates (Hidden in default customer view) */}
                <div className="pt-2 border-t border-outline-variant/60">
                  <button
                    type="button"
                    aria-expanded={showAdvancedMap}
                    onClick={() => setShowAdvancedMap((prev) => !prev)}
                    className="inline-flex items-center gap-1.5 text-xs font-semibold text-on-surface-variant hover:text-on-surface py-1"
                  >
                    {showAdvancedMap ? (
                      <ChevronUp className="w-4 h-4" aria-hidden="true" />
                    ) : (
                      <ChevronDown className="w-4 h-4" aria-hidden="true" />
                    )}
                    <span>Advanced: Map pin and coordinates</span>
                  </button>

                  {showAdvancedMap && (
                    <div className="mt-3 flex flex-col gap-3 p-3.5 rounded-xl bg-surface-container-low border border-outline-variant">
                      <div className="grid grid-cols-2 gap-3">
                        <div className="flex flex-col gap-1">
                          <label htmlFor="adv-lat" className="text-xs font-medium text-on-surface-variant">
                            Latitude
                          </label>
                          <input
                            id="adv-lat"
                            type="number"
                            step="any"
                            value={latInput}
                            onChange={(e) => {
                              setLatInput(e.target.value);
                              setCoordsEditedManually(true);
                            }}
                            placeholder="18.5074"
                            className="w-full min-h-[40px] px-3 py-1.5 rounded-lg bg-surface-container-lowest border border-outline-variant text-sm text-on-surface tabular-nums"
                          />
                        </div>
                        <div className="flex flex-col gap-1">
                          <label htmlFor="adv-lng" className="text-xs font-medium text-on-surface-variant">
                            Longitude
                          </label>
                          <input
                            id="adv-lng"
                            type="number"
                            step="any"
                            value={lngInput}
                            onChange={(e) => {
                              setLngInput(e.target.value);
                              setCoordsEditedManually(true);
                            }}
                            placeholder="73.8077"
                            className="w-full min-h-[40px] px-3 py-1.5 rounded-lg bg-surface-container-lowest border border-outline-variant text-sm text-on-surface tabular-nums"
                          />
                        </div>
                      </div>

                      {osmEmbedUrl && (
                        <div className="rounded-lg overflow-hidden border border-outline-variant h-40 bg-surface-container-lowest">
                          <iframe
                            title="Map preview"
                            src={osmEmbedUrl}
                            className="w-full h-full border-0"
                            loading="lazy"
                          />
                        </div>
                      )}

                      <div
                        role="button"
                        tabIndex={0}
                        onClick={handleMapGridClick}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            const baseLat = hasDraftCoords ? parsedLat : selectedLocation.latitude ?? 18.5074;
                            const baseLng = hasDraftCoords ? parsedLng : selectedLocation.longitude ?? 73.8077;
                            setLatInput(baseLat.toFixed(6));
                            setLngInput(baseLng.toFixed(6));
                            setLookupSuccess('Map pin updated. Select Apply Location to browse near this spot.');
                          }
                        }}
                        className="rounded-lg border border-dashed border-primary/50 bg-surface-container-lowest px-3 py-2 text-xs text-center text-primary font-medium cursor-crosshair hover:bg-primary/5"
                      >
                        Click here to adjust the map pin (~1 km span)
                      </div>
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setIsModalOpen(false)}
                    className="min-h-[44px] px-4 py-2 rounded-xl border border-outline-variant bg-surface-container-low text-sm font-medium text-on-surface"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={osmLoading}
                    className="min-h-[44px] px-5 py-2 rounded-xl bg-primary text-on-primary text-sm font-semibold hover:opacity-95 disabled:opacity-60"
                  >
                    {osmLoading ? 'Locating address...' : 'Apply Location'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        </div>
      )}

      <BuyerAddressModal
        isOpen={structuredModalState.open}
        mode={structuredModalState.mode}
        editingAddress={structuredModalState.address}
        buyerToken={buyerToken}
        profileAddress={profileAddress}
        onClose={() => setStructuredModalState({ open: false, mode: 'create', address: null })}
        onSaved={(result) => {
          setLatInput(result.selectedLocation.latitude !== null ? String(result.selectedLocation.latitude) : '');
          setLngInput(result.selectedLocation.longitude !== null ? String(result.selectedLocation.longitude) : '');
          if (result.serverAddress) {
            const nextSaved = mergeBuyerSavedAddresses([result.serverAddress], savedAddresses);
            onSelectLocation(result.selectedLocation, nextSaved);
            onAddressesSynced?.();
          } else if (result.localSavedAddresses) {
            onSelectLocation(result.selectedLocation, result.localSavedAddresses);
          } else {
            onSelectLocation(result.selectedLocation);
          }
        }}
      />
    </>
  );
};
