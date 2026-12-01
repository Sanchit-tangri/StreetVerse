import { resolveBuyerApiUrl, SessionStorageLike } from './buyerSession';

export const BUYER_SELECTED_LOCATION_STORAGE_KEY = 'streetverse_buyer_selected_location';
export const BUYER_SAVED_ADDRESSES_STORAGE_KEY = 'streetverse_buyer_saved_addresses';

export type BuyerLocationSource =
  | 'PROFILE_ADDRESS'
  | 'SAVED_ADDRESS'
  | 'MANUAL'
  | 'MAP_PIN'
  | 'GPS'
  | 'UNSET';

export interface BuyerSelectedLocation {
  id: string;
  label: string;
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
  pincode: string | null;
  latitude: number | null;
  longitude: number | null;
  source: 'PROFILE_ADDRESS' | 'SAVED_ADDRESS';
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

export function extractPincodeFromText(text: string | null | undefined): string | null {
  if (!text) return null;
  const match = text.match(/\b([1-9]\d{5})\b/);
  return match ? match[1] : null;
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
    preferredRadiusKm:
      typeof coords?.radiusKm === 'number' && coords.radiusKm >= 0.1 && coords.radiusKm <= 5
        ? coords.radiusKm
        : null,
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
          return {
            id: typeof parsed.id === 'string' ? parsed.id : 'saved-loc',
            label: parsed.label.trim(),
            searchToken: typeof parsed.searchToken === 'string' ? parsed.searchToken : deriveLocationSearchToken(parsed.label),
            pincode: typeof parsed.pincode === 'string' ? parsed.pincode : extractPincodeFromText(parsed.label),
            latitude: isValidCoordinatePair(lat, lng) ? lat : null,
            longitude: isValidCoordinatePair(lat, lng) ? lng : null,
            preferredRadiusKm:
              typeof parsed.preferredRadiusKm === 'number' &&
              parsed.preferredRadiusKm >= 0.1 &&
              parsed.preferredRadiusKm <= 5
                ? parsed.preferredRadiusKm
                : null,
            source:
              parsed.source === 'PROFILE_ADDRESS' ||
              parsed.source === 'SAVED_ADDRESS' ||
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
        title: `No Eligible Stores Within ${discovery.appliedRadiusKm} km (${selectedLocation.label})`,
        detail:
          discovery.eligibility?.note ||
          `No open, Admin-approved stores with active listings fell within the ${discovery.appliedRadiusKm} km straight-line discovery radius (max ${discovery.maxRadiusKm} km). Clear location coordinates to browse all covered stores.`
      };
    }
    if (discovery.expanded) {
      return {
        tone: 'warning',
        title: `Discovery Expanded to ${discovery.appliedRadiusKm} km Straight-Line Radius`,
        detail:
          discovery.eligibility?.note ||
          `No eligible stores were within ${discovery.initialRadiusKm} km, so straight-line discovery expanded automatically to ${discovery.appliedRadiusKm} km (serviceability confirmation and delivery ETA remain unverified).`
      };
    }
    return {
      tone: 'info',
      title: `Nearby Discovery Active Within ${discovery.appliedRadiusKm} km (${selectedLocation.label})`,
      detail:
        discovery.eligibility?.note ||
        `Showing open, Admin-approved stores within ${discovery.appliedRadiusKm} km straight-line distance. Delivery eligibility and platform coverage are tracked separately.`
    };
  }

  if (selectedLocation.source === 'GPS' || hasCoords) {
    return {
      tone: 'warning',
      title: `Coordinates Ready (${selectedLocation.latitude}, ${selectedLocation.longitude})`,
      detail:
        'Public catalogue discovery filters open, Admin-approved stores by straight-line radius (2 km → 3 km → 5 km max). Merchant delivery radius and platform coverage remain separate.'
    };
  }

  if (filterByLocationText && hasExplicitArea && totalStores === 0) {
    return {
      tone: 'warning',
      title: `No Eligible Stores Matched "${selectedLocation.searchToken}"`,
      detail:
        'No open, Admin-approved stores currently matched this area/pincode text fallback. You can add map coordinates for spatial discovery or clear the filter.'
    };
  }

  if (hasExplicitArea) {
    return {
      tone: 'info',
      title: `Selected Address (Text Fallback): ${selectedLocation.label}`,
      detail:
        'No coordinates are attached to this saved address yet. Add GPS or map coordinates for radius-based spatial discovery, or filter by pincode/area text.'
    };
  }

  return {
    tone: 'info',
    title: 'Browsing All Eligible Open Stores Across StreetVerse',
    detail:
      'Set GPS or map coordinates for hyperlocal radius discovery (2 km → 3 km → 5 km max), or enter a pincode/area fallback. Delivery eligibility is not assumed.'
  };
}

export { resolveBuyerApiUrl };
