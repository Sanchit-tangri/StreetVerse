import { buildBuyerAuthHeaders, resolveBuyerApiUrl, SessionStorageLike } from './buyerSession';

export const BUYER_SELECTED_LOCATION_STORAGE_KEY = 'streetverse_buyer_selected_location';
export const BUYER_SAVED_ADDRESSES_STORAGE_KEY = 'streetverse_buyer_saved_addresses';

export const DEFAULT_DISCOVERY_RADIUS_KM = 2 as const;
export const EXPANDED_DISCOVERY_RADIUS_KM = 5 as const;
export const MAX_DISCOVERY_RADIUS_KM = 5 as const;

export function normalizeDiscoveryRadiusKm(radius: number | null | undefined): 2 | 5 {
  return radius === 5 ? 5 : 2;
}

export type BuyerLocationSource =
  | 'PROFILE_ADDRESS'
  | 'SAVED_ADDRESS'
  | 'SERVER_ADDRESS'
  | 'MANUAL'
  | 'MAP_PIN'
  | 'GPS'
  | 'UNSET';

export type BuyerAddressType = 'HOME' | 'WORK' | 'OTHER';

export interface BuyerSelectedLocation {
  id: string;
  label: string;
  tagLabel?: string | null;
  addressType?: BuyerAddressType | null;
  searchToken: string | null;
  pincode: string | null;
  latitude: number | null;
  longitude: number | null;
  preferredRadiusKm?: number | null;
  source: BuyerLocationSource;
}

export interface BuyerSavedAddress {
  id: string;
  label: string;
  tagLabel?: string | null;
  addressType?: BuyerAddressType;
  customLabel?: string | null;
  houseFlatFloor?: string | null;
  buildingSociety?: string | null;
  landmarkArea?: string | null;
  locality?: string | null;
  formattedAddress?: string | null;
  addressLine?: string;
  city?: string | null;
  state?: string | null;
  pincode: string | null;
  latitude: number | null;
  longitude: number | null;
  isDefault?: boolean;
  geocodeStatus?: 'RESOLVED' | 'FAILED' | 'PENDING';
  source: 'PROFILE_ADDRESS' | 'SAVED_ADDRESS' | 'SERVER_ADDRESS';
}

export interface ServerBuyerAddress {
  id: string;
  label: string | null;
  addressType?: BuyerAddressType;
  customLabel?: string | null;
  houseFlatFloor?: string | null;
  buildingSociety?: string | null;
  landmarkArea?: string | null;
  locality?: string | null;
  formattedAddress?: string | null;
  addressLine: string;
  city: string | null;
  state: string | null;
  pincode: string | null;
  latitude: number | null;
  longitude: number | null;
  geocodeProvider?: string | null;
  geocodeStatus: 'RESOLVED' | 'FAILED' | 'PENDING';
  isDefault: boolean;
  updatedAt: string;
}

export interface GeolocationResult {
  ok: true;
  location: BuyerSelectedLocation;
}

export interface GeolocationErrorResult {
  ok: false;
  code: 'PERMISSION_DENIED' | 'POSITION_UNAVAILABLE' | 'TIMEOUT' | 'UNSUPPORTED';
  message: string;
}

export interface DiscoveryMetadataLike {
  mode: 'SPATIAL' | 'UNSCOPED';
  appliedRadiusKm: number | null;
  expanded: boolean;
  initialRadiusKm: number;
  maxRadiusKm: number;
  eligibility?: {
    note?: string;
    deliveryEligibilityStatus?: string;
  };
}

export interface StoreCoverageNotice {
  tone: 'info' | 'warning';
  title: string;
  detail: string;
}

export interface OsmGeocodeCandidate {
  displayName: string;
  formattedAddress?: string;
  locality?: string | null;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
  provider?: string;
  precision?: string;
  fallbackUsed?: boolean;
  latitude: number;
  longitude: number;
}

function getStorage(override?: SessionStorageLike | null): SessionStorageLike | null {
  if (override !== undefined) return override;
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function isValidCoordinatePair(
  latitude: number | null | undefined,
  longitude: number | null | undefined
): boolean {
  return (
    typeof latitude === 'number' &&
    typeof longitude === 'number' &&
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    latitude >= -90 &&
    latitude <= 90 &&
    longitude >= -180 &&
    longitude <= 180 &&
    !(latitude === 0 && longitude === 0)
  );
}

export function isValidIndianPincodeClient(raw: string | null | undefined): boolean {
  if (!raw) return false;
  return /^[1-9]\d{5}$/.test(raw.trim());
}

export function extractPincodeFromText(text: string | null | undefined): string | null {
  if (!text) return null;
  const match = text.match(/\b([1-9]\d{5})\b/);
  return match ? match[1] : null;
}

export function composeStructuredDisplayAddress(parts: {
  houseFlatFloor?: string | null;
  buildingSociety?: string | null;
  landmarkArea?: string | null;
  locality?: string | null;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
  fallbackAddressLine?: string | null;
}): string {
  const ordered: string[] = [];
  const pushUnique = (raw?: string | null) => {
    const clean = typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ') : '';
    if (!clean) return;
    const lower = clean.toLowerCase();
    for (const prev of ordered) {
      if (prev.toLowerCase() === lower || prev.toLowerCase().includes(lower)) return;
    }
    ordered.push(clean);
  };
  pushUnique(parts.houseFlatFloor);
  pushUnique(parts.buildingSociety);
  pushUnique(parts.landmarkArea);
  if (ordered.length === 0) {
    pushUnique(parts.fallbackAddressLine);
  }
  pushUnique(parts.locality);
  pushUnique(parts.city);
  pushUnique(parts.state);
  const joined = ordered.join(', ');
  if (parts.pincode && !joined.includes(parts.pincode)) {
    ordered.push(parts.pincode);
  }
  return ordered.join(', ');
}

export function deriveLocationSearchToken(label: string | null | undefined): string | null {
  if (!label) return null;
  const trimmed = label.trim();
  if (!trimmed || trimmed.startsWith('GPS:') || trimmed.startsWith('GPS (')) return null;
  const pincode = extractPincodeFromText(trimmed);
  if (pincode) return pincode;
  const firstSegment = trimmed.split(',')[0]?.trim() || trimmed;
  return firstSegment.slice(0, 60) || null;
}

export function createUnsetLocation(profileAddress?: string | null): BuyerSelectedLocation {
  const cleaned = typeof profileAddress === 'string' ? profileAddress.trim() : '';
  if (cleaned) {
    return {
      id: 'profile-address',
      label: cleaned,
      searchToken: deriveLocationSearchToken(cleaned),
      pincode: extractPincodeFromText(cleaned),
      latitude: null,
      longitude: null,
      preferredRadiusKm: null,
      source: 'PROFILE_ADDRESS'
    };
  }
  return {
    id: 'unset',
    label: 'All covered platform areas (no address selected)',
    searchToken: null,
    pincode: null,
    latitude: null,
    longitude: null,
    preferredRadiusKm: null,
    source: 'UNSET'
  };
}

export function createManualBuyerLocation(
  rawLabel: string,
  coords?: { latitude?: number | null; longitude?: number | null; radiusKm?: number | null; source?: BuyerLocationSource }
): BuyerSelectedLocation {
  const cleaned = rawLabel.trim();
  const hasCoords = isValidCoordinatePair(coords?.latitude, coords?.longitude);
  if (!cleaned && !hasCoords) {
    return createUnsetLocation(null);
  }
  const lat = hasCoords ? Number(coords!.latitude!.toFixed(6)) : null;
  const lng = hasCoords ? Number(coords!.longitude!.toFixed(6)) : null;
  const resolvedLabel = cleaned || `Map Pin (${lat}, ${lng})`;
  return {
    id: `loc-${resolvedLabel.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 32)}`,
    label: resolvedLabel,
    searchToken: cleaned ? deriveLocationSearchToken(cleaned) : null,
    pincode: extractPincodeFromText(resolvedLabel),
    latitude: lat,
    longitude: lng,
    preferredRadiusKm: hasCoords ? normalizeDiscoveryRadiusKm(coords?.radiusKm) : null,
    source: coords?.source ?? (hasCoords && !cleaned ? 'MAP_PIN' : 'MANUAL')
  };
}

export function readSelectedBuyerLocation(
  profileAddress?: string | null,
  storageOverride?: SessionStorageLike | null
): BuyerSelectedLocation {
  const storage = getStorage(storageOverride);
  if (storage) {
    try {
      const raw = storage.getItem(BUYER_SELECTED_LOCATION_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<BuyerSelectedLocation>;
        if (parsed && typeof parsed.label === 'string' && parsed.label.trim().length > 0 && parsed.source !== 'UNSET') {
          const lat = typeof parsed.latitude === 'number' && Number.isFinite(parsed.latitude) ? parsed.latitude : null;
          const lng = typeof parsed.longitude === 'number' && Number.isFinite(parsed.longitude) ? parsed.longitude : null;
          const validCoords = isValidCoordinatePair(lat, lng);
          return {
            id: typeof parsed.id === 'string' ? parsed.id : 'saved-loc',
            label: parsed.label.trim(),
            searchToken: typeof parsed.searchToken === 'string' ? parsed.searchToken : deriveLocationSearchToken(parsed.label),
            pincode: typeof parsed.pincode === 'string' ? parsed.pincode : extractPincodeFromText(parsed.label),
            latitude: validCoords ? lat : null,
            longitude: validCoords ? lng : null,
            preferredRadiusKm: validCoords ? normalizeDiscoveryRadiusKm(parsed.preferredRadiusKm) : null,
            source:
              parsed.source === 'PROFILE_ADDRESS' ||
                parsed.source === 'SAVED_ADDRESS' ||
                parsed.source === 'SERVER_ADDRESS' ||
                parsed.source === 'MANUAL' ||
                parsed.source === 'MAP_PIN' ||
                parsed.source === 'GPS'
                ? parsed.source
                : 'MANUAL'
          };
        }
      }
    } catch {
      // Ignore malformed stored location
    }
  }
  return createUnsetLocation(profileAddress);
}

export function saveSelectedBuyerLocation(
  location: BuyerSelectedLocation | null,
  storageOverride?: SessionStorageLike | null
): void {
  const storage = getStorage(storageOverride);
  if (!storage) return;
  try {
    if (!location || location.source === 'UNSET') {
      storage.removeItem(BUYER_SELECTED_LOCATION_STORAGE_KEY);
      return;
    }
    storage.setItem(BUYER_SELECTED_LOCATION_STORAGE_KEY, JSON.stringify(location));
  } catch {
    // Ignore storage quota/privacy mode errors
  }
}

export function readSavedBuyerAddresses(
  profileAddress?: string | null,
  storageOverride?: SessionStorageLike | null
): BuyerSavedAddress[] {
  const results: BuyerSavedAddress[] = [];
  const cleanProfile = typeof profileAddress === 'string' ? profileAddress.trim() : '';
  if (cleanProfile) {
    results.push({
      id: 'profile-address',
      label: cleanProfile,
      pincode: extractPincodeFromText(cleanProfile),
      latitude: null,
      longitude: null,
      source: 'PROFILE_ADDRESS'
    });
  }

  const storage = getStorage(storageOverride);
  if (storage) {
    try {
      const raw = storage.getItem(BUYER_SAVED_ADDRESSES_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (!item || typeof item !== 'object') continue;
            const label = typeof item.label === 'string' ? item.label.trim() : '';
            if (!label || results.some((r) => r.label.toLowerCase() === label.toLowerCase())) continue;
            const lat = typeof item.latitude === 'number' ? item.latitude : null;
            const lng = typeof item.longitude === 'number' ? item.longitude : null;
            results.push({
              id: typeof item.id === 'string' ? item.id : `saved-${results.length + 1}`,
              label,
              pincode: typeof item.pincode === 'string' ? item.pincode : extractPincodeFromText(label),
              latitude: isValidCoordinatePair(lat, lng) ? lat : null,
              longitude: isValidCoordinatePair(lat, lng) ? lng : null,
              source: 'SAVED_ADDRESS'
            });
          }
        }
      }
    } catch {
      // Ignore corrupt saved list
    }
  }

  return results;
}

export function addSavedBuyerAddress(
  label: string,
  profileAddress?: string | null,
  storageOverride?: SessionStorageLike | null,
  coords?: { latitude?: number | null; longitude?: number | null } | null
): BuyerSavedAddress[] {
  const cleaned = label.trim();
  const current = readSavedBuyerAddresses(profileAddress, storageOverride);
  if (!cleaned) return current;

  const hasCoords = isValidCoordinatePair(coords?.latitude, coords?.longitude);
  const customOnly = current.filter((a) => a.source === 'SAVED_ADDRESS');
  const existingIdx = customOnly.findIndex((a) => a.label.toLowerCase() === cleaned.toLowerCase());
  if (existingIdx >= 0) {
    if (hasCoords) {
      customOnly[existingIdx] = {
        ...customOnly[existingIdx],
        latitude: Number(coords!.latitude!.toFixed(6)),
        longitude: Number(coords!.longitude!.toFixed(6))
      };
    }
  } else if (!current.some((a) => a.label.toLowerCase() === cleaned.toLowerCase())) {
    customOnly.unshift({
      id: `addr-${Date.now()}`,
      label: cleaned,
      pincode: extractPincodeFromText(cleaned),
      latitude: hasCoords ? Number(coords!.latitude!.toFixed(6)) : null,
      longitude: hasCoords ? Number(coords!.longitude!.toFixed(6)) : null,
      source: 'SAVED_ADDRESS'
    });
  }
  const trimmedCustom = customOnly.slice(0, 6);
  const storage = getStorage(storageOverride);
  if (storage) {
    try {
      storage.setItem(BUYER_SAVED_ADDRESSES_STORAGE_KEY, JSON.stringify(trimmedCustom));
    } catch {
      // Ignore quota errors
    }
  }
  return readSavedBuyerAddresses(profileAddress, storageOverride);
}

export function removeSavedBuyerAddress(
  addressId: string,
  profileAddress?: string | null,
  storageOverride?: SessionStorageLike | null
): BuyerSavedAddress[] {
  const current = readSavedBuyerAddresses(profileAddress, storageOverride).filter(
    (a) => a.source === 'SAVED_ADDRESS' && a.id !== addressId
  );
  const storage = getStorage(storageOverride);
  if (storage) {
    try {
      storage.setItem(BUYER_SAVED_ADDRESSES_STORAGE_KEY, JSON.stringify(current));
    } catch {
      // Ignore quota errors
    }
  }
  return readSavedBuyerAddresses(profileAddress, storageOverride);
}

export interface GeolocationLike {
  getCurrentPosition: (
    success: (pos: { coords: { latitude: number; longitude: number } }) => void,
    error?: (err: { code: number; message?: string }) => void,
    options?: { timeout?: number; enableHighAccuracy?: boolean; maximumAge?: number }
  ) => void;
}

export function requestBrowserGeolocation(
  geolocationOverride?: GeolocationLike | null
): Promise<GeolocationResult | GeolocationErrorResult> {
  const geo =
    geolocationOverride !== undefined
      ? geolocationOverride
      : typeof navigator !== 'undefined' && 'geolocation' in navigator
        ? navigator.geolocation
        : null;

  if (!geo) {
    return Promise.resolve({
      ok: false,
      code: 'UNSUPPORTED',
      message: 'Browser GPS location is unavailable in this device/context. Enter your area, pincode, or map coordinates manually.'
    });
  }

  return new Promise((resolve) => {
    geo.getCurrentPosition(
      (pos) => {
        const lat = Number(pos.coords.latitude.toFixed(4));
        const lng = Number(pos.coords.longitude.toFixed(4));
        resolve({
          ok: true,
          location: {
            id: `gps-${lat}-${lng}`,
            label: `GPS (${lat}, ${lng})`,
            searchToken: null,
            pincode: null,
            latitude: lat,
            longitude: lng,
            preferredRadiusKm: null,
            source: 'GPS'
          }
        });
      },
      (err) => {
        const codeNum = err?.code;
        if (codeNum === 1) {
          resolve({
            ok: false,
            code: 'PERMISSION_DENIED',
            message: 'Location permission was denied. Enter your city/pincode or select map coordinates manually instead.'
          });
          return;
        }
        if (codeNum === 3) {
          resolve({
            ok: false,
            code: 'TIMEOUT',
            message: 'GPS location timed out. Enter your city/pincode or map coordinates manually instead.'
          });
          return;
        }
        resolve({
          ok: false,
          code: 'POSITION_UNAVAILABLE',
          message: 'Unable to determine your GPS position. Enter your city/pincode or map coordinates manually instead.'
        });
      },
      { timeout: 8000, maximumAge: 60000 }
    );
  });
}

/**
 * Uses free OpenStreetMap Nominatim search when Buyer triggers coordinate lookup for a text address.
 * Never depends on paid APIs and fails gracefully back to manual coordinates or area text filtering.
 */
export async function geocodeAddressWithOsm(params: {
  query: string;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: true; candidates: OsmGeocodeCandidate[] } | { ok: false; error: string }> {
  const trimmed = params.query.trim();
  if (!trimmed) {
    return { ok: false, error: 'Enter an area, landmark, or pincode before looking up coordinates.' };
  }
  const fetchImpl = params.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
  if (!fetchImpl) {
    return { ok: false, error: 'Coordinate lookup unavailable here. Enter latitude/longitude manually.' };
  }
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=3&countrycodes=in&q=${encodeURIComponent(
      trimmed
    )}`;
    const res = await fetchImpl(url, { method: 'GET', headers: { Accept: 'application/json' } });
    if (!res.ok) {
      return {
        ok: false,
        error: `OpenStreetMap lookup returned status ${res.status}. Enter coordinates manually or use area text fallback.`
      };
    }
    const rows = (await res.json()) as Array<{ display_name?: string; lat?: string; lon?: string }>;
    const candidates: OsmGeocodeCandidate[] = [];
    if (Array.isArray(rows)) {
      for (const row of rows) {
        const lat = Number(row.lat);
        const lng = Number(row.lon);
        if (isValidCoordinatePair(lat, lng)) {
          candidates.push({
            displayName: typeof row.display_name === 'string' ? row.display_name : trimmed,
            latitude: Number(lat.toFixed(6)),
            longitude: Number(lng.toFixed(6))
          });
        }
      }
    }
    if (candidates.length === 0) {
      return {
        ok: false,
        error: 'No coordinates matched that address. Adjust text or enter latitude/longitude manually.'
      };
    }
    return { ok: true, candidates };
  } catch {
    return {
      ok: false,
      error: 'Unable to reach OpenStreetMap lookup. Enter latitude/longitude manually or filter by area text.'
    };
  }
}

export async function geocodeBuyerAddress(params: {
  address: string;
  landmarkArea?: string | null;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
  apiUrl?: string;
  fetchImpl?: typeof fetch;
}): Promise<
  | { ok: true; best: OsmGeocodeCandidate; candidates: OsmGeocodeCandidate[] }
  | { ok: false; code?: string; error: string }
> {
  const trimmed = params.address.trim();
  if (!trimmed) {
    return {
      ok: false,
      code: 'ADDRESS_REQUIRED',
      error: 'Please enter your delivery address, neighborhood, or 6-digit PIN code.'
    };
  }
  const fetchImpl = params.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
  if (!fetchImpl) {
    return {
      ok: false,
      code: 'FETCH_UNAVAILABLE',
      error: 'Unable to locate this address right now because network access is unavailable.'
    };
  }

  const baseUrl = resolveBuyerApiUrl(params.apiUrl);
  try {
    const res = await fetchImpl(`${baseUrl}/api/v1/location/geocode`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'ngrok-skip-browser-warning': 'true'
      },
      body: JSON.stringify({
        address: trimmed,
        ...(params.landmarkArea ? { landmarkArea: params.landmarkArea } : {}),
        ...(params.city ? { city: params.city } : {}),
        ...(params.state ? { state: params.state } : {}),
        ...(params.pincode ? { pincode: params.pincode } : {})
      })
    });
    const data = (await res.json().catch(() => null)) as {
      ok?: boolean;
      success?: boolean;
      error?: string;
      code?: string;
      best?: OsmGeocodeCandidate;
      candidates?: OsmGeocodeCandidate[];
    } | null;

    if (!res.ok || !data?.best || !isValidCoordinatePair(data.best.latitude, data.best.longitude)) {
      return {
        ok: false,
        code: typeof data?.code === 'string' ? data.code : 'ADDRESS_GEOCODE_FAILED',
        error:
          typeof data?.error === 'string' && data.error.trim()
            ? data.error
            : 'We could not pinpoint this address on the map. Please add a landmark, neighborhood, city, or 6-digit PIN code.'
      };
    }

    const candidates = Array.isArray(data.candidates) && data.candidates.length > 0 ? data.candidates : [data.best];
    return {
      ok: true,
      best: data.best,
      candidates
    };
  } catch {
    return {
      ok: false,
      code: 'GEOCODE_NETWORK_ERROR',
      error: 'Could not verify address coordinates right now. Please try again or refine your address.'
    };
  }
}

export function serverAddressToBuyerLocation(
  addr: ServerBuyerAddress,
  radiusKm: 2 | 5 = 2
): BuyerSelectedLocation {
  const validCoords = isValidCoordinatePair(addr.latitude, addr.longitude);
  const text = (addr.addressLine || addr.formattedAddress || addr.label || '').trim();
  const tagLabel =
    addr.addressType === 'OTHER'
      ? addr.customLabel || addr.label || 'Other'
      : addr.addressType === 'WORK'
        ? 'Work'
        : addr.addressType === 'HOME'
          ? 'Home'
          : addr.label && addr.label !== text
            ? addr.label
            : null;
  return {
    id: addr.id,
    label: text,
    tagLabel,
    addressType: addr.addressType ?? null,
    searchToken: deriveLocationSearchToken(text),
    pincode: addr.pincode ?? extractPincodeFromText(text),
    latitude: validCoords ? addr.latitude : null,
    longitude: validCoords ? addr.longitude : null,
    preferredRadiusKm: validCoords ? radiusKm : null,
    source: 'SAVED_ADDRESS'
  };
}

export function mergeBuyerSavedAddresses(
  serverAddresses: ServerBuyerAddress[],
  localAddresses: BuyerSavedAddress[]
): BuyerSavedAddress[] {
  const merged: BuyerSavedAddress[] = [];
  const seenLabels = new Set<string>();

  for (const s of serverAddresses) {
    const clean = (s.addressLine || s.formattedAddress || '').trim();
    if (!clean) continue;
    seenLabels.add(clean.toLowerCase());
    const tagLabel =
      s.addressType === 'OTHER'
        ? s.customLabel || s.label || 'Other'
        : s.addressType === 'WORK'
          ? 'Work'
          : s.addressType === 'HOME'
            ? 'Home'
            : s.label || 'Saved';
    merged.push({
      id: s.id,
      label: clean,
      tagLabel,
      addressType: s.addressType ?? 'HOME',
      customLabel: s.customLabel ?? null,
      houseFlatFloor: s.houseFlatFloor ?? null,
      buildingSociety: s.buildingSociety ?? null,
      landmarkArea: s.landmarkArea ?? null,
      locality: s.locality ?? null,
      formattedAddress: s.formattedAddress ?? clean,
      addressLine: clean,
      city: s.city ?? null,
      state: s.state ?? null,
      pincode: s.pincode ?? extractPincodeFromText(clean),
      latitude: isValidCoordinatePair(s.latitude, s.longitude) ? s.latitude : null,
      longitude: isValidCoordinatePair(s.latitude, s.longitude) ? s.longitude : null,
      isDefault: s.isDefault,
      geocodeStatus: s.geocodeStatus,
      source: 'SERVER_ADDRESS'
    });
  }

  for (const loc of localAddresses) {
    const key = loc.label.trim().toLowerCase();
    if (!key || seenLabels.has(key)) continue;
    seenLabels.add(key);
    merged.push(loc);
  }

  return merged;
}

export interface ServerAddressMutationPayload {
  label?: string | null;
  addressType?: BuyerAddressType;
  customLabel?: string | null;
  houseFlatFloor?: string | null;
  buildingSociety?: string | null;
  landmarkArea?: string | null;
  locality?: string | null;
  formattedAddress?: string | null;
  addressLine?: string;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  isDefault?: boolean;
  structured?: boolean;
}

export async function fetchBuyerAddressesFromServer(params: {
  token: string;
  apiUrl?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: true; addresses: ServerBuyerAddress[]; legacyHomeAddress?: string | null } | { ok: false; error: string }> {
  const fetchImpl = params.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
  if (!fetchImpl || !params.token) {
    return { ok: false, error: 'Authentication or network client missing.' };
  }
  const baseUrl = resolveBuyerApiUrl(params.apiUrl);
  try {
    const res = await fetchImpl(`${baseUrl}/api/user/addresses`, {
      method: 'GET',
      headers: buildBuyerAuthHeaders(params.token)
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      return {
        ok: false,
        error: typeof data?.error === 'string' ? data.error : 'Unable to fetch saved addresses.'
      };
    }
    return {
      ok: true,
      addresses: Array.isArray(data?.addresses) ? data.addresses : [],
      legacyHomeAddress: typeof data?.legacyHomeAddress === 'string' ? data.legacyHomeAddress : null
    };
  } catch {
    return { ok: false, error: 'Network error while fetching saved addresses.' };
  }
}

export async function createBuyerAddressOnServer(params: {
  token: string;
  payload: ServerAddressMutationPayload;
  apiUrl?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: true; address: ServerBuyerAddress } | { ok: false; code?: string; error: string }> {
  const fetchImpl = params.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
  if (!fetchImpl || !params.token) {
    return { ok: false, error: 'Authentication or network client missing.' };
  }
  const baseUrl = resolveBuyerApiUrl(params.apiUrl);
  try {
    const res = await fetchImpl(`${baseUrl}/api/user/addresses`, {
      method: 'POST',
      headers: {
        ...buildBuyerAuthHeaders(params.token),
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(params.payload)
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.address) {
      return {
        ok: false,
        code: typeof data?.code === 'string' ? data.code : 'CREATE_ADDRESS_FAILED',
        error: typeof data?.error === 'string' ? data.error : 'Could not save delivery address.'
      };
    }
    return { ok: true, address: data.address };
  } catch {
    return { ok: false, error: 'Network error while saving delivery address.' };
  }
}

export async function updateBuyerAddressOnServer(params: {
  token: string;
  addressId: string;
  payload: ServerAddressMutationPayload;
  apiUrl?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: true; address: ServerBuyerAddress } | { ok: false; code?: string; error: string }> {
  const fetchImpl = params.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
  if (!fetchImpl || !params.token) {
    return { ok: false, error: 'Authentication or network client missing.' };
  }
  const baseUrl = resolveBuyerApiUrl(params.apiUrl);
  try {
    const res = await fetchImpl(`${baseUrl}/api/user/addresses/${encodeURIComponent(params.addressId)}`, {
      method: 'PATCH',
      headers: {
        ...buildBuyerAuthHeaders(params.token),
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(params.payload)
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.address) {
      return {
        ok: false,
        code: typeof data?.code === 'string' ? data.code : 'UPDATE_ADDRESS_FAILED',
        error: typeof data?.error === 'string' ? data.error : 'Could not update delivery address.'
      };
    }
    return { ok: true, address: data.address };
  } catch {
    return { ok: false, error: 'Network error while updating delivery address.' };
  }
}

export async function selectDefaultBuyerAddressOnServer(params: {
  token: string;
  addressId: string;
  payload?: ServerAddressMutationPayload;
  apiUrl?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: true; address: ServerBuyerAddress } | { ok: false; error: string }> {
  const res = await updateBuyerAddressOnServer({
    token: params.token,
    addressId: params.addressId,
    payload: { ...(params.payload || {}), isDefault: true },
    apiUrl: params.apiUrl,
    fetchImpl: params.fetchImpl
  });
  if (!res.ok) return { ok: false, error: res.error };
  return res;
}

export async function deleteBuyerAddressOnServer(params: {
  token: string;
  addressId: string;
  apiUrl?: string;
  fetchImpl?: typeof fetch;
}): Promise<
  | { ok: true; deletedId?: string; promotedDefaultAddress?: ServerBuyerAddress | null }
  | { ok: false; error: string }
> {
  const fetchImpl = params.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
  if (!fetchImpl || !params.token) {
    return { ok: false, error: 'Authentication or network client missing.' };
  }
  const baseUrl = resolveBuyerApiUrl(params.apiUrl);
  try {
    const res = await fetchImpl(`${baseUrl}/api/user/addresses/${encodeURIComponent(params.addressId)}`, {
      method: 'DELETE',
      headers: buildBuyerAuthHeaders(params.token)
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      return {
        ok: false,
        error: typeof data?.error === 'string' ? data.error : 'Could not delete saved address.'
      };
    }
    return {
      ok: true,
      deletedId: typeof data?.deletedId === 'string' ? data.deletedId : undefined,
      promotedDefaultAddress: data?.promotedDefaultAddress ?? null
    };
  } catch {
    return { ok: false, error: 'Network error while deleting saved address.' };
  }
}

export function buildStoreCoverageNotice(params: {
  selectedLocation: BuyerSelectedLocation;
  filterByLocationText: boolean;
  totalStores: number;
  discovery?: DiscoveryMetadataLike | null;
}): StoreCoverageNotice {
  const { selectedLocation, filterByLocationText, totalStores, discovery } = params;
  const hasCoords = isValidCoordinatePair(selectedLocation.latitude, selectedLocation.longitude);
  const hasExplicitArea = selectedLocation.source !== 'UNSET' && Boolean(selectedLocation.searchToken);

  if (discovery?.mode === 'SPATIAL' && discovery.appliedRadiusKm !== null) {
    if (totalStores === 0) {
      return {
        tone: 'warning',
        title: `No stores found within ${discovery.appliedRadiusKm} km (${selectedLocation.label})`,
        detail:
          discovery.appliedRadiusKm === 2
            ? `No stores found within 2 km of your selected address. You can expand search to 5 km or choose another delivery address.`
            : `No open, Admin-approved stores with in-stock listings were found within the 5 km maximum radius of your selected address.`
      };
    }
    if (discovery.appliedRadiusKm === 5) {
      return {
        tone: 'info',
        title: `Expanded search active: within 5 km (${selectedLocation.label})`,
        detail:
          discovery.eligibility?.note ||
          'Showing nearest eligible stores within 5 km straight-line distance (2 km stores shown first, followed by additional stores in 2–5 km). Stores beyond 5 km never appear.'
      };
    }
    return {
      tone: 'info',
      title: `Delivering within 2 km of ${selectedLocation.label}`,
      detail:
        discovery.eligibility?.note ||
        'Showing nearest eligible open stores within 2 km straight-line distance. Optionally expand to 5 km max if you want more options.'
    };
  }

  if (selectedLocation.source === 'GPS' || hasCoords) {
    return {
      tone: 'info',
      title: `Location coordinates ready (${selectedLocation.label})`,
      detail:
        'Nearby discovery searches open, Admin-approved stores within 2 km first, with an optional expansion to 5 km max.'
    };
  }

  if (filterByLocationText && hasExplicitArea && totalStores === 0) {
    return {
      tone: 'warning',
      title: `No Eligible Stores Matched "${selectedLocation.searchToken}"`,
      detail:
        'No open, Admin-approved stores currently matched this area/pincode text fallback. Add/locate your address coordinates for 2 km spatial discovery.'
    };
  }

  if (hasExplicitArea) {
    return {
      tone: 'warning',
      title: `Coordinates missing for "${selectedLocation.label}"`,
      detail:
        'We could not locate coordinates for this address yet. Click Change Location to refine the address (city, landmark, 6-digit PIN) or drop a map pin.'
    };
  }

  return {
    tone: 'info',
    title: 'Select a delivery address to discover nearby stores within 2 km',
    detail:
      'Add or select a delivery address to automatically see eligible stores within 2 km (optionally expandable up to 5 km max).'
  };
}

export { resolveBuyerApiUrl };
