export interface GeocodeCandidate {
  displayName: string;
  latitude: number;
  longitude: number;
  city: string | null;
  state: string | null;
  pincode: string | null;
  provider: 'NOMINATIM_OSM';
}

export type GeocodeFetcher = (
  input: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal }
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export function isValidGeocodeCoordinates(
  latitude: unknown,
  longitude: unknown
): latitude is number {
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

export function extractIndianPincode(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const m = raw.match(/\b([1-9]\d{5})\b/);
  return m ? m[1] : null;
}

/**
 * Resolves a human-entered Indian street/area/pincode address via OpenStreetMap Nominatim.
 * Never fabricates fallback coordinates when lookup fails or returns zero matches.
 */
export async function geocodeAddressWithNominatim(params: {
  addressLine: string;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
  countryCode?: string;
  limit?: number;
  geocodeFetcher?: GeocodeFetcher;
}): Promise<
  | { ok: true; candidates: GeocodeCandidate[]; best: GeocodeCandidate }
  | { ok: false; status: 400 | 422 | 503; code: string; error: string }
> {
  const parts = [
    params.addressLine?.trim(),
    params.city?.trim(),
    params.state?.trim(),
    params.pincode?.trim()
  ].filter((p): p is string => Boolean(p && p.length > 0));

  const query = parts.join(', ');
  if (query.length < 3) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_ADDRESS_QUERY',
      error: 'Enter a full street, neighborhood, or 6-digit PIN code to locate your delivery address.'
    };
  }
  if (query.length > 350) {
    return {
      ok: false,
      status: 400,
      code: 'ADDRESS_QUERY_TOO_LONG',
      error: 'Address query must not exceed 350 characters.'
    };
  }

  const fetcher: GeocodeFetcher | null =
    params.geocodeFetcher ||
    (typeof fetch !== 'undefined'
      ? (url, init) => fetch(url, init)
      : null);

  if (!fetcher) {
    return {
      ok: false,
      status: 503,
      code: 'GEOCODER_UNAVAILABLE',
      error: 'Address geocoding service is unavailable right now.'
    };
  }

  const limit = Math.min(5, Math.max(1, params.limit ?? 3));
  const country = (params.countryCode || 'in').trim().toLowerCase();
  const url =
    `https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1` +
    `&limit=${limit}&countrycodes=${encodeURIComponent(country)}&q=${encodeURIComponent(query)}`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 6000);

  try {
    const res = await fetcher(url, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'StreetVerse-Marketplace-Gateway/1.0'
      },
      signal: controller.signal
    });

    if (!res.ok) {
      return {
        ok: false,
        status: 503,
        code: 'GEOCODER_UPSTREAM_ERROR',
        error: `Could not verify this address location right now (status ${res.status}). Please try again.`
      };
    }

    const rows = await res.json().catch(() => null);
    if (!Array.isArray(rows)) {
      return {
        ok: false,
        status: 422,
        code: 'ADDRESS_GEOCODE_FAILED',
        error: 'We could not locate this address accurately. Please include your locality and 6-digit PIN code.'
      };
    }

    const candidates: GeocodeCandidate[] = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const r = row as Record<string, unknown>;
      const lat = Number(r.lat);
      const lng = Number(r.lon);
      if (!isValidGeocodeCoordinates(lat, lng)) continue;

      const addrObj = (r.address && typeof r.address === 'object' ? r.address : {}) as Record<string, unknown>;
      const displayName = typeof r.display_name === 'string' && r.display_name.trim()
        ? r.display_name.trim()
        : query;
      const city =
        typeof addrObj.city === 'string'
          ? addrObj.city.trim()
          : typeof addrObj.town === 'string'
            ? addrObj.town.trim()
            : typeof addrObj.village === 'string'
              ? addrObj.village.trim()
              : null;
      const state = typeof addrObj.state === 'string' ? addrObj.state.trim() : null;
      const postcode =
        typeof addrObj.postcode === 'string'
          ? extractIndianPincode(addrObj.postcode) || addrObj.postcode.trim()
          : extractIndianPincode(displayName);

      candidates.push({
        displayName,
        latitude: Number(lat.toFixed(6)),
        longitude: Number(lng.toFixed(6)),
        city,
        state,
        pincode: postcode,
        provider: 'NOMINATIM_OSM'
      });
    }

    if (candidates.length === 0) {
      return {
        ok: false,
        status: 422,
        code: 'ADDRESS_GEOCODE_FAILED',
        error: 'We could not locate this address accurately. Please include your street, neighborhood, and 6-digit PIN code.'
      };
    }

    return {
      ok: true,
      candidates,
      best: candidates[0]
    };
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'GEOCODER_UNAVAILABLE',
      error: 'Unable to reach address location lookup right now. Please try again or enter a clearer street/PIN code.'
    };
  } finally {
    clearTimeout(timeoutId);
  }
}
