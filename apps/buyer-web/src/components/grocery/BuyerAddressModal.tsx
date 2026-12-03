import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  Bookmark,
  Briefcase,
  Check,
  ChevronDown,
  ChevronUp,
  Home,
  LocateFixed,
  MapPin,
  Search,
  X
} from 'lucide-react';
import {
  addSavedBuyerAddress,
  BuyerAddressType,
  BuyerSavedAddress,
  BuyerSelectedLocation,
  composeStructuredDisplayAddress,
  createBuyerAddressOnServer,
  createManualBuyerLocation,
  extractPincodeFromText,
  geocodeBuyerAddress,
  isValidCoordinatePair,
  isValidIndianPincodeClient,
  OsmGeocodeCandidate,
  requestBrowserGeolocation,
  serverAddressToBuyerLocation,
  ServerBuyerAddress,
  updateBuyerAddressOnServer
} from '../../utils/buyerLocation';

interface BuyerAddressModalProps {
  isOpen: boolean;
  mode: 'create' | 'edit';
  editingAddress?: BuyerSavedAddress | null;
  buyerToken?: string | null;
  profileAddress?: string | null;
  onClose: () => void;
  onSaved: (result: {
    selectedLocation: BuyerSelectedLocation;
    serverAddress?: ServerBuyerAddress;
    localSavedAddresses?: BuyerSavedAddress[];
  }) => void;
}

export const BuyerAddressModal: React.FC<BuyerAddressModalProps> = ({
  isOpen,
  mode,
  editingAddress,
  buyerToken,
  profileAddress,
  onClose,
  onSaved
}) => {
  const [step, setStep] = useState<1 | 2>(1);
  const [searchQuery, setSearchQuery] = useState('');
  const [candidates, setCandidates] = useState<OsmGeocodeCandidate[]>([]);
  const [selectedCandidate, setSelectedCandidate] = useState<OsmGeocodeCandidate | null>(null);
  const [resolvedLat, setResolvedLat] = useState<number | null>(null);
  const [resolvedLng, setResolvedLng] = useState<number | null>(null);
  const [pinAdjustedManually, setPinAdjustedManually] = useState(false);
  const [step1AreaPicked, setStep1AreaPicked] = useState(false);

  // Step 2: Structured Indian delivery details (Zepto-style)
  const [houseFlatFloor, setHouseFlatFloor] = useState('');
  const [buildingSociety, setBuildingSociety] = useState('');
  const [landmarkArea, setLandmarkArea] = useState('');
  const [locality, setLocality] = useState('');
  const [city, setCity] = useState('');
  const [stateName, setStateName] = useState('');
  const [pincode, setPincode] = useState('');
  const [addressType, setAddressType] = useState<BuyerAddressType>('HOME');
  const [customLabel, setCustomLabel] = useState('');
  const [setAsDefault, setSetAsDefault] = useState(true);

  const [showMapAdjust, setShowMapAdjust] = useState(false);
  const [lookupLoading, setLookupLoading] = useState(false);
  const [gpsLoading, setGpsLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setErrorMsg(null);
    setInfoMsg(null);
    setCandidates([]);
    setSelectedCandidate(null);
    setShowMapAdjust(false);
    setPinAdjustedManually(false);
    setStep1AreaPicked(false);

    if (mode === 'edit' && editingAddress) {
      // Populate Step 2 directly on Edit, with quick Change Area back to Step 1
      setStep(2);
      setSearchQuery(editingAddress.addressLine || editingAddress.label || '');
      setHouseFlatFloor(editingAddress.houseFlatFloor || '');
      setBuildingSociety(editingAddress.buildingSociety || '');
      setLandmarkArea(editingAddress.landmarkArea || '');
      setLocality(editingAddress.locality || '');
      setCity(editingAddress.city || '');
      setStateName(editingAddress.state || '');
      setPincode(editingAddress.pincode || extractPincodeFromText(editingAddress.label) || '');
      setAddressType(editingAddress.addressType || 'HOME');
      setCustomLabel(editingAddress.customLabel || '');
      setSetAsDefault(editingAddress.isDefault !== false);
      setResolvedLat(editingAddress.latitude);
      setResolvedLng(editingAddress.longitude);
    } else {
      setStep(1);
      setSearchQuery('');
      setHouseFlatFloor('');
      setBuildingSociety('');
      setLandmarkArea('');
      setLocality('');
      setCity('');
      setStateName('');
      setPincode('');
      setAddressType('HOME');
      setCustomLabel('');
      setSetAsDefault(true);
      setResolvedLat(null);
      setResolvedLng(null);
    }
  }, [isOpen, mode, editingAddress]);

  if (!isOpen) return null;

  const applyCandidate = (cand: OsmGeocodeCandidate) => {
    setSelectedCandidate(cand);
    setResolvedLat(cand.latitude);
    setResolvedLng(cand.longitude);
    setPinAdjustedManually(false);
    setStep1AreaPicked(true);
    setLocality(cand.locality || '');
    if (cand.locality && !landmarkArea) setLandmarkArea(cand.locality);
    if (cand.city) setCity(cand.city);
    if (cand.state) setStateName(cand.state);
    const typedPin = extractPincodeFromText(searchQuery);
    setPincode(typedPin || cand.pincode || pincode);
    setErrorMsg(null);
    setInfoMsg(`Area located: ${cand.formattedAddress || cand.displayName}`);
  };

  const handleSearchArea = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const cleaned = searchQuery.trim();
    if (!cleaned) {
      setErrorMsg('Enter your neighborhood, society, street, or 6-digit PIN code to locate your area.');
      return;
    }
    setErrorMsg(null);
    setInfoMsg(null);
    setLookupLoading(true);
    const res = await geocodeBuyerAddress({
      address: cleaned,
      city: city || null,
      state: stateName || null,
      pincode: extractPincodeFromText(cleaned) || (isValidIndianPincodeClient(pincode) ? pincode : null)
    });
    setLookupLoading(false);
    if (!res.ok) {
      setCandidates([]);
      setSelectedCandidate(null);
      setErrorMsg(res.error);
      return;
    }
    setCandidates(res.candidates);
    applyCandidate(res.best);
  };

  const handleUseGpsOptional = async () => {
    setErrorMsg(null);
    setInfoMsg(null);
    setGpsLoading(true);
    const res = await requestBrowserGeolocation();
    setGpsLoading(false);
    if (!res.ok) {
      setErrorMsg(res.message);
      return;
    }
    setResolvedLat(res.location.latitude);
    setResolvedLng(res.location.longitude);
    setPinAdjustedManually(true);
    setInfoMsg('Current location pin captured. Confirm below and add your house/flat details.');
  };

  const handleMapOffsetClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const baseLat = resolvedLat ?? 18.5074;
    const baseLng = resolvedLng ?? 73.8077;
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = (e.clientX - rect.left) / rect.width - 0.5;
    const relY = 0.5 - (e.clientY - rect.top) / rect.height;
    const nextLat = Number(Math.max(-90, Math.min(90, baseLat + relY * 0.01)).toFixed(6));
    const nextLng = Number(Math.max(-180, Math.min(180, baseLng + relX * 0.01)).toFixed(6));
    setResolvedLat(nextLat);
    setResolvedLng(nextLng);
    setPinAdjustedManually(true);
    setInfoMsg('Delivery pin adjusted. Complete your address details and save.');
  };

  const handleProceedToDetails = async () => {
    setErrorMsg(null);
    if (!isValidCoordinatePair(resolvedLat, resolvedLng)) {
      if (!searchQuery.trim()) {
        setErrorMsg('Search your area/PIN or use optional current location first.');
        return;
      }
      setLookupLoading(true);
      const res = await geocodeBuyerAddress({
        address: searchQuery.trim(),
        pincode: extractPincodeFromText(searchQuery)
      });
      setLookupLoading(false);
      if (!res.ok) {
        setErrorMsg(res.error);
        return;
      }
      setCandidates(res.candidates);
      applyCandidate(res.best);
    }
    setStep(2);
  };

  const handleSaveStructuredAddress = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    const cleanHouse = houseFlatFloor.trim();
    const cleanBuilding = buildingSociety.trim();
    const cleanLandmark = landmarkArea.trim();
    const cleanLocality = locality.trim();
    const cleanCity = city.trim();
    const cleanState = stateName.trim();
    const cleanPin = pincode.trim();

    if (!cleanHouse) {
      setErrorMsg('House / Flat / Floor No. is required.');
      return;
    }
    if (!cleanPin || !isValidIndianPincodeClient(cleanPin)) {
      setErrorMsg('Please enter a valid 6-digit Indian PIN code (for example, 411038).');
      return;
    }
    if (addressType === 'OTHER' && customLabel.trim().length === 0) {
      setErrorMsg('Please provide a label for "Other" (for example, Friends & Family).');
      return;
    }

    const editLocationChanged = Boolean(
      mode === 'edit' &&
      editingAddress &&
      (cleanBuilding !== (editingAddress.buildingSociety || '') ||
        cleanLandmark !== (editingAddress.landmarkArea || '') ||
        cleanCity !== (editingAddress.city || '') ||
        cleanState !== (editingAddress.state || '') ||
        cleanPin !== (editingAddress.pincode || ''))
    );

    const resolvedLocalityForMutation =
      mode === 'edit' && editLocationChanged && !step1AreaPicked
        ? null
        : (cleanLocality || cleanLandmark || null);

    const fullDisplayAddress = composeStructuredDisplayAddress({
      houseFlatFloor: cleanHouse,
      buildingSociety: cleanBuilding || null,
      landmarkArea: cleanLandmark || null,
      locality: resolvedLocalityForMutation,
      city: cleanCity || null,
      state: cleanState || null,
      pincode: cleanPin,
      fallbackAddressLine: searchQuery.trim() || null
    });

    // Determine whether we send refined coordinates or let backend re-geocode cleanly on edit
    const shouldSendPinCoords =
      (pinAdjustedManually || step1AreaPicked || (mode === 'create' && isValidCoordinatePair(resolvedLat, resolvedLng))) &&
      isValidCoordinatePair(resolvedLat, resolvedLng);

    if (buyerToken) {
      setSaving(true);
      if (mode === 'edit' && editingAddress?.source === 'SERVER_ADDRESS') {
        const sendCoordsOnEdit =
          (pinAdjustedManually || step1AreaPicked) && isValidCoordinatePair(resolvedLat, resolvedLng);
        const res = await updateBuyerAddressOnServer({
          token: buyerToken,
          addressId: editingAddress.id,
          payload: {
            structured: true,
            addressType,
            customLabel: addressType === 'OTHER' ? customLabel.trim() : null,
            houseFlatFloor: cleanHouse,
            buildingSociety: cleanBuilding || null,
            landmarkArea: cleanLandmark || null,
            locality: resolvedLocalityForMutation,
            city: cleanCity || null,
            state: cleanState || null,
            pincode: cleanPin,
            isDefault: setAsDefault,
            ...(sendCoordsOnEdit ? { latitude: resolvedLat, longitude: resolvedLng } : {})
          }
        });
        setSaving(false);
        if (!res.ok) {
          setErrorMsg(res.error);
          return;
        }
        onSaved({
          selectedLocation: serverAddressToBuyerLocation(res.address, 2),
          serverAddress: res.address
        });
        onClose();
        return;
      }

      const res = await createBuyerAddressOnServer({
        token: buyerToken,
        payload: {
          structured: true,
          addressType,
          customLabel: addressType === 'OTHER' ? customLabel.trim() : null,
          houseFlatFloor: cleanHouse,
          buildingSociety: cleanBuilding || null,
          landmarkArea: cleanLandmark || null,
          locality: resolvedLocalityForMutation,
          city: cleanCity || null,
          state: cleanState || null,
          pincode: cleanPin,
          isDefault: setAsDefault,
          ...(shouldSendPinCoords ? { latitude: resolvedLat, longitude: resolvedLng } : {})
        }
      });
      setSaving(false);
      if (!res.ok) {
        setErrorMsg(res.error);
        return;
      }
      onSaved({
        selectedLocation: serverAddressToBuyerLocation(res.address, 2),
        serverAddress: res.address
      });
      onClose();
      return;
    }

    // Guest / unauthenticated session: verify coordinates via server geocoder if needed, never invent fallback coords
    let finalLat = resolvedLat;
    let finalLng = resolvedLng;
    if (!isValidCoordinatePair(finalLat, finalLng) || editLocationChanged) {
      setSaving(true);
      const geo = await geocodeBuyerAddress({
        address: fullDisplayAddress,
        landmarkArea: cleanLandmark || cleanBuilding || null,
        city: cleanCity || null,
        state: cleanState || null,
        pincode: cleanPin
      });
      setSaving(false);
      if (!geo.ok) {
        setErrorMsg(geo.error);
        return;
      }
      finalLat = geo.best.latitude;
      finalLng = geo.best.longitude;
    }

    const nextLoc = createManualBuyerLocation(fullDisplayAddress, {
      latitude: finalLat,
      longitude: finalLng,
      radiusKm: 2,
      source: 'SAVED_ADDRESS'
    });
    nextLoc.addressType = addressType;
    nextLoc.tagLabel =
      addressType === 'OTHER' ? customLabel.trim() || 'Other' : addressType === 'WORK' ? 'Work' : 'Home';
    const nextSaved = addSavedBuyerAddress(fullDisplayAddress, profileAddress, undefined, {
      latitude: finalLat,
      longitude: finalLng
    });
    onSaved({
      selectedLocation: nextLoc,
      localSavedAddresses: nextSaved
    });
    onClose();
  };

  const resolvedPreviewBanner =
    composeStructuredDisplayAddress({
      locality: locality || landmarkArea,
      city,
      state: stateName,
      pincode
    }) ||
    selectedCandidate?.formattedAddress ||
    selectedCandidate?.displayName ||
    searchQuery.trim();

  const osmEmbedUrl = isValidCoordinatePair(resolvedLat, resolvedLng)
    ? `https://www.openstreetmap.org/export/embed.html?bbox=${(resolvedLng! - 0.008).toFixed(6)}%2C${(
        resolvedLat! - 0.008
      ).toFixed(6)}%2C${(resolvedLng! + 0.008).toFixed(6)}%2C${(resolvedLat! + 0.008).toFixed(
        6
      )}&layer=mapnik&marker=${resolvedLat!.toFixed(6)}%2C${resolvedLng!.toFixed(6)}`
    : null;

  return (
    <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[2px] flex items-center justify-center p-4 overflow-y-auto">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="structured-address-modal-title"
        className="w-full max-w-xl bg-surface-container-lowest border border-outline-variant rounded-2xl shadow-xl overflow-hidden my-auto"
      >
        <div className="px-5 py-4 border-b border-outline-variant flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            {step === 2 && (
              <button
                type="button"
                aria-label="Back to area search"
                onClick={() => {
                  setErrorMsg(null);
                  setStep(1);
                }}
                className="min-h-[36px] min-w-[36px] rounded-lg hover:bg-surface-container-low flex items-center justify-center text-on-surface-variant"
              >
                <ArrowLeft className="w-4 h-4" aria-hidden="true" />
              </button>
            )}
            <div>
              <h2 id="structured-address-modal-title" className="font-display text-lg font-bold text-on-surface">
                {mode === 'edit'
                  ? 'Edit delivery address'
                  : step === 1
                    ? 'Select delivery area'
                    : 'Enter complete address details'}
              </h2>
              <p className="text-xs text-on-surface-variant mt-0.5">
                {step === 1
                  ? 'Step 1 of 2 — Locate your neighborhood or PIN code for 2 km store discovery.'
                  : 'Step 2 of 2 — Add house/flat details so stores can fulfil accurately.'}
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label="Close address dialog"
            onClick={onClose}
            className="min-h-[40px] min-w-[40px] rounded-lg hover:bg-surface-container-low flex items-center justify-center text-on-surface-variant"
          >
            <X className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>

        <div className="p-5 flex flex-col gap-4 max-h-[82vh] overflow-y-auto">
          {errorMsg && (
            <div role="alert" className="rounded-xl bg-error-container border border-error/30 px-3.5 py-2.5 text-sm text-on-error-container">
              {errorMsg}
            </div>
          )}
          {infoMsg && (
            <div className="rounded-xl bg-secondary-container border border-secondary/30 px-3.5 py-2.5 text-sm text-on-secondary-container font-medium">
              {infoMsg}
            </div>
          )}

          {step === 1 ? (
            <div className="flex flex-col gap-4">
              <form onSubmit={(e) => void handleSearchArea(e)} className="flex flex-col gap-2">
                <label htmlFor="structured-area-search" className="text-sm font-medium text-on-surface">
                  Search area, building, street, or 6-digit PIN code
                </label>
                <div className="flex flex-col sm:flex-row gap-2">
                  <div className="relative flex-1 min-w-0">
                    <Search className="w-4 h-4 text-on-surface-variant absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
                    <input
                      id="structured-area-search"
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="e.g. Mayur Colony, Kothrud, Pune 411038"
                      className="w-full min-h-[44px] pl-9 pr-3 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface placeholder:text-outline"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={lookupLoading}
                    className="min-h-[44px] px-4 py-2 rounded-xl bg-primary text-on-primary text-sm font-semibold disabled:opacity-60 shrink-0"
                  >
                    {lookupLoading ? 'Locating...' : 'Find Area'}
                  </button>
                </div>
              </form>

              <button
                type="button"
                disabled={gpsLoading}
                onClick={() => void handleUseGpsOptional()}
                className="w-full min-h-[42px] px-4 py-2 rounded-xl border border-primary/40 bg-primary/10 hover:bg-primary/15 text-primary text-sm font-semibold inline-flex items-center justify-center gap-2 disabled:opacity-50"
              >
                <LocateFixed className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>{gpsLoading ? 'Detecting location...' : 'Use current location (optional)'}</span>
              </button>

              {candidates.length > 0 && (
                <div className="flex flex-col gap-2">
                  <span className="text-xs font-semibold text-on-surface-variant">Select matching neighborhood</span>
                  <div className="flex flex-col gap-1.5 max-h-40 overflow-y-auto">
                    {candidates.map((cand, idx) => {
                      const isChosen =
                        selectedCandidate &&
                        selectedCandidate.latitude === cand.latitude &&
                        selectedCandidate.longitude === cand.longitude;
                      return (
                        <button
                          key={`${cand.latitude}-${cand.longitude}-${idx}`}
                          type="button"
                          onClick={() => applyCandidate(cand)}
                          className={`px-3 py-2.5 rounded-xl border text-left text-sm flex items-start justify-between gap-2 ${
                            isChosen
                              ? 'bg-primary/10 border-primary text-on-surface font-medium'
                              : 'bg-surface-container-low border-outline-variant text-on-surface-variant hover:bg-surface-container'
                          }`}
                        >
                          <div className="flex items-start gap-2 min-w-0">
                            <MapPin className="w-4 h-4 text-primary shrink-0 mt-0.5" aria-hidden="true" />
                            <div className="min-w-0">
                              <p className="text-on-surface truncate">
                                {cand.locality || cand.city || cand.displayName}
                              </p>
                              <p className="text-xs text-on-surface-variant truncate">
                                {cand.formattedAddress || cand.displayName}
                              </p>
                            </div>
                          </div>
                          {isChosen && <Check className="w-4 h-4 text-primary shrink-0 mt-0.5" aria-hidden="true" />}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {osmEmbedUrl && (
                <div className="flex flex-col gap-2">
                  <div className="rounded-xl overflow-hidden border border-outline-variant h-44 bg-surface-container-low">
                    <iframe
                      title="Selected delivery area map"
                      src={osmEmbedUrl}
                      className="w-full h-full border-0"
                      loading="lazy"
                    />
                  </div>
                  <button
                    type="button"
                    aria-expanded={showMapAdjust}
                    onClick={() => setShowMapAdjust((v) => !v)}
                    className="inline-flex items-center gap-1.5 text-xs font-medium text-on-surface-variant hover:text-on-surface self-start"
                  >
                    {showMapAdjust ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                    <span>Optional: fine-tune pin on map</span>
                  </button>
                  {showMapAdjust && (
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={handleMapOffsetClick}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setPinAdjustedManually(true);
                          setInfoMsg('Delivery pin confirmed.');
                        }
                      }}
                      className="rounded-lg border border-dashed border-primary/50 bg-surface-container-low px-3 py-2 text-xs text-center text-primary font-medium cursor-crosshair hover:bg-primary/5"
                    >
                      Click anywhere here to fine-tune pin inside this area (~1 km span)
                    </div>
                  )}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-outline-variant/60">
                <button
                  type="button"
                  onClick={onClose}
                  className="min-h-[42px] px-4 py-2 rounded-xl border border-outline-variant bg-surface-container-low text-sm font-medium text-on-surface"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={lookupLoading}
                  onClick={() => void handleProceedToDetails()}
                  className="min-h-[42px] px-5 py-2 rounded-xl bg-primary text-on-primary text-sm font-semibold hover:opacity-95 disabled:opacity-60"
                >
                  Confirm &amp; Enter House Details
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={(e) => void handleSaveStructuredAddress(e)} className="flex flex-col gap-3.5">
              {/* Resolved Area Preview Pill */}
              <div className="rounded-xl bg-surface-container-low border border-outline-variant px-3.5 py-2.5 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <MapPin className="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-on-surface-variant">Neighborhood / Area</p>
                    <p className="text-sm font-medium text-on-surface truncate">
                      {resolvedPreviewBanner || 'Change area to locate neighborhood'}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setErrorMsg(null);
                    setStep(1);
                  }}
                  className="px-2.5 py-1 rounded-lg border border-outline-variant bg-surface-container-lowest text-xs font-semibold text-primary shrink-0"
                >
                  Change Area
                </button>
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor="addr-house-flat" className="text-xs font-semibold text-on-surface">
                  House / Flat / Floor No. <span className="text-error">*</span>
                </label>
                <input
                  id="addr-house-flat"
                  type="text"
                  required
                  value={houseFlatFloor}
                  onChange={(e) => setHouseFlatFloor(e.target.value)}
                  placeholder="e.g. Flat 302, 3rd Floor, Wing B"
                  className="w-full min-h-[42px] px-3 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface"
                />
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor="addr-building-society" className="text-xs font-semibold text-on-surface">
                  Apartment / Building / Society (optional)
                </label>
                <input
                  id="addr-building-society"
                  type="text"
                  value={buildingSociety}
                  onChange={(e) => setBuildingSociety(e.target.value)}
                  placeholder="e.g. Sai Darshan Co-op Housing Society"
                  className="w-full min-h-[42px] px-3 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface"
                />
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor="addr-landmark-area" className="text-xs font-semibold text-on-surface">
                  Landmark / Street / Sector (optional)
                </label>
                <input
                  id="addr-landmark-area"
                  type="text"
                  value={landmarkArea}
                  onChange={(e) => setLandmarkArea(e.target.value)}
                  placeholder="e.g. Near Karve Statue, Mayur Colony"
                  className="w-full min-h-[42px] px-3 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <div className="flex flex-col gap-1">
                  <label htmlFor="addr-city" className="text-xs font-semibold text-on-surface">
                    City
                  </label>
                  <input
                    id="addr-city"
                    type="text"
                    value={city}
                    onChange={(e) => setCity(e.target.value)}
                    placeholder="Pune"
                    className="w-full min-h-[40px] px-3 py-1.5 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor="addr-state" className="text-xs font-semibold text-on-surface">
                    State
                  </label>
                  <input
                    id="addr-state"
                    type="text"
                    value={stateName}
                    onChange={(e) => setStateName(e.target.value)}
                    placeholder="Maharashtra"
                    className="w-full min-h-[40px] px-3 py-1.5 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor="addr-pincode" className="text-xs font-semibold text-on-surface">
                    6-digit PIN Code <span className="text-error">*</span>
                  </label>
                  <input
                    id="addr-pincode"
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    required
                    value={pincode}
                    onChange={(e) => setPincode(e.target.value.replace(/[^0-9]/g, '').slice(0, 6))}
                    placeholder="411038"
                    className="w-full min-h-[40px] px-3 py-1.5 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface tabular-nums"
                  />
                </div>
              </div>

              {/* Save As Tag Pills */}
              <div className="flex flex-col gap-2">
                <span className="text-xs font-semibold text-on-surface">Save address as</span>
                <div className="flex flex-wrap gap-2">
                  {(
                    [
                      { value: 'HOME', label: 'Home', Icon: Home },
                      { value: 'WORK', label: 'Work', Icon: Briefcase },
                      { value: 'OTHER', label: 'Other', Icon: Bookmark }
                    ] as const
                  ).map(({ value, label, Icon }) => {
                    const active = addressType === value;
                    return (
                      <button
                        key={value}
                        type="button"
                        onClick={() => setAddressType(value)}
                        className={`min-h-[38px] px-3.5 py-1.5 rounded-full border text-xs font-semibold inline-flex items-center gap-1.5 transition-colors ${
                          active
                            ? 'bg-primary text-on-primary border-primary'
                            : 'bg-surface-container-low text-on-surface border-outline-variant hover:bg-surface-container'
                        }`}
                      >
                        <Icon className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>{label}</span>
                      </button>
                    );
                  })}
                </div>
                {addressType === 'OTHER' && (
                  <input
                    id="addr-custom-label"
                    type="text"
                    value={customLabel}
                    onChange={(e) => setCustomLabel(e.target.value)}
                    placeholder="Custom label (e.g. Parents House, Studio)"
                    aria-label="Custom address label"
                    className="w-full min-h-[40px] px-3 py-1.5 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface"
                  />
                )}
              </div>

              <label className="inline-flex items-center gap-2 text-sm text-on-surface-variant cursor-pointer pt-1">
                <input
                  type="checkbox"
                  checked={setAsDefault}
                  onChange={(e) => setSetAsDefault(e.target.checked)}
                  className="rounded border-outline-variant text-primary"
                />
                <span>Use as default delivery address (discovers stores within 2 km)</span>
              </label>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-outline-variant/60">
                <button
                  type="button"
                  onClick={onClose}
                  className="min-h-[42px] px-4 py-2 rounded-xl border border-outline-variant bg-surface-container-low text-sm font-medium text-on-surface"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="min-h-[42px] px-5 py-2 rounded-xl bg-primary text-on-primary text-sm font-semibold hover:opacity-95 disabled:opacity-60"
                >
                  {saving
                    ? mode === 'edit'
                      ? 'Updating...'
                      : 'Saving...'
                    : mode === 'edit'
                      ? 'Update Address'
                      : 'Save Address & Discover'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
