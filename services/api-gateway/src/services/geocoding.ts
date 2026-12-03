export type GeocodePrecision = 'EXACT_ADDRESS' | 'STREET_OR_LOCALITY' | 'POSTAL_AREA';
export type GeocodeProvider = 'NOMINATIM_OSM' | 'GOOGLE_MAPS' | 'MAPBOX';

export interface GeocodeCandidate {
  displayName: string;
  formattedAddress: string;
  locality: string | null;
  latitude: number;
  longitude: number;
  city: string | null;
  state: string | null;
  pincode: string | null;
  provider: GeocodeProvider;
  precision: GeocodePrecision;
  fallbackUsed: boolean;
}

export type GeocodeFetcher = (
  input: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal }
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

const INDIAN_PINCODE_REGEX = /^[1-9]\d{5}$/;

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

export function isValidIndianPincode(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  return INDIAN_PINCODE_REGEX.test(raw.trim());
}

/**
 * Strips Indian flat/apartment/floor/unit prefixes and conversational landmark hints
 * ("Flat 302", "B-12", "Near Karve Statue", "Opp Bank") so area/road/city lookups
 * match cleanly in OpenStreetMap Nominatim when exact doorstep numbers are unindexed.
 */
export function stripIndianUnitAndLandmarkTokens(raw: string): string {
  const segments = raw
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const cleaned: string[] = [];
  for (const seg of segments) {
    if (
      /^(flat|apt|apartment|unit|room|floor|flr|house|h\.?\s*no\.?|door|shop|plot|block|wing|tower|gate|survey|sr\.?\s*no\.?|s\.?\s*no\.?)\b/i.test(
        seg
      )
    ) {
      continue;
    }
    if (/^[a-zA-Z]?\s*[-/]?\s*\d{1,5}[a-zA-Z]?$/.test(seg)) {
      continue;
    }
    if (/^(near|opp\.?|opposite|behind|beside|next\s+to|above|below|adj\.?|adjacent\s+to)\b/i.test(seg)) {
      continue;
    }
    if (
      /\b(society|chs|residency|apartments?|apts|heights|enclave|towers?|greens?|vihar|complex|building|bldg|estate|chambers|plaza|arcade)\b/i.test(
        seg
      ) &&
      segments.length >= 3
    ) {
      continue;
    }
    cleaned.push(seg);
  }
  return cleaned.join(', ').trim();
}

export interface GeocodeQueryStage {
  query?: string;
  structuredParams?: Record<string, string>;
  precision: GeocodePrecision;
  fallbackUsed: boolean;
}

/**
 * Builds deterministic hierarchical geocoding stages ordered from most specific to broader locality/pincode.
 * Never invents arbitrary city fallbacks for unlocatable strings lacking city/PIN signals.
 */
export function buildGeocodeQueryStages(params: {
  addressLine: string;
  landmarkArea?: string | null;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
}): GeocodeQueryStage[] {
  const seenKeys = new Set<string>();
  const stages: GeocodeQueryStage[] = [];

  const pushTextStage = (text: string, precision: GeocodePrecision, fallbackUsed: boolean) => {
    const clean = text
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .filter((seg, idx, arr) => idx === 0 || seg.toLowerCase() !== arr[idx - 1].toLowerCase())
      .join(', ');
    if (clean.length < 3 || clean.length > 350) return;
    const key = `Q:${clean.toLowerCase()}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    stages.push({ query: clean, precision, fallbackUsed });
  };

  const fullParts = [
    params.addressLine?.trim(),
    params.landmarkArea?.trim(),
    params.city?.trim(),
    params.state?.trim(),
    params.pincode?.trim()
  ].filter((p): p is string => Boolean(p && p.length > 0));

  const fullQuery = fullParts.join(', ');
  if (fullQuery) {
    pushTextStage(fullQuery, 'EXACT_ADDRESS', false);
  }

  // Stage 2: strip unit/flat/floor/society & "Near ..." hints while preserving area + city + state + pincode
  const strippedMain = stripIndianUnitAndLandmarkTokens(params.addressLine || '');
  const strippedLandmark = params.landmarkArea ? stripIndianUnitAndLandmarkTokens(params.landmarkArea) : '';
  const strippedParts = [
    strippedMain,
    strippedLandmark,
    params.city?.trim(),
    params.state?.trim(),
    params.pincode?.trim()
  ].filter((p): p is string => Boolean(p && p.length > 0));
  if (strippedParts.length > 0) {
    pushTextStage(strippedParts.join(', '), 'STREET_OR_LOCALITY', true);
  }

  // Stage 3: progressive comma-tail narrowing (e.g. drop building/society segments down to locality + city + pincode)
  const segments = (strippedMain || params.addressLine || '')
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (let start = 1; start < segments.length; start++) {
    const tail = segments.slice(start);
    const tailCombined = [
      ...tail,
      params.city?.trim(),
      params.state?.trim(),
      params.pincode?.trim()
    ].filter((p): p is string => Boolean(p && p.length > 0));
    if (tailCombined.length >= 2) {
      pushTextStage(tailCombined.join(', '), 'STREET_OR_LOCALITY', true);
    }
  }

  // Stage 4: explicit structured locality/city + pincode or valid pincode in India (never if neither exists)
  const cleanCity = params.city?.trim() || '';
  const cleanState = params.state?.trim() || '';
  const resolvedPin =
    (params.pincode?.trim() && isValidIndianPincode(params.pincode) ? params.pincode.trim() : null) ||
    extractIndianPincode(fullQuery);

  if (cleanCity && resolvedPin) {
    pushTextStage(`${cleanCity}${cleanState ? `, ${cleanState}` : ''}, ${resolvedPin}`, 'POSTAL_AREA', true);
    seenKeys.add(`S:${cleanCity.toLowerCase()}:${resolvedPin}`);
    stages.push({
      structuredParams: {
        city: cleanCity,
        ...(cleanState ? { state: cleanState } : {}),
        postalcode: resolvedPin
      },
      precision: 'POSTAL_AREA',
      fallbackUsed: true
    });
  } else if (resolvedPin && fullQuery.trim().length > resolvedPin.length) {
    stages.push({
      structuredParams: {
        ...(cleanState ? { state: cleanState } : {}),
        postalcode: resolvedPin
      },
      precision: 'POSTAL_AREA',
      fallbackUsed: true
    });
  }

  return stages;
}

function cleanIndianDistrictOrCity(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .trim()
    .replace(/\s+(City\s+)?Subdistrict$/i, '')
    .replace(/\s+District$/i, '')
    .trim();
  return cleaned || null;
}

function parseNominatimCandidate(
  row: Record<string, unknown>,
  fallbackQuery: string,
  precision: GeocodePrecision,
  fallbackUsed: boolean,
  provider: GeocodeProvider = 'NOMINATIM_OSM'
): GeocodeCandidate | null {
  const lat = Number(row.lat);
  const lng = Number(row.lon);
  if (!isValidGeocodeCoordinates(lat, lng)) return null;

  const addrObj = (row.address && typeof row.address === 'object' ? row.address : {}) as Record<string, unknown>;
  const displayName =
    typeof row.display_name === 'string' && row.display_name.trim() ? row.display_name.trim() : fallbackQuery;

  const localityRaw =
    typeof addrObj.neighbourhood === 'string'
      ? addrObj.neighbourhood
      : typeof addrObj.suburb === 'string'
        ? addrObj.suburb
        : typeof addrObj.quarter === 'string'
          ? addrObj.quarter
          : typeof addrObj.residential === 'string'
            ? addrObj.residential
            : typeof addrObj.road === 'string'
              ? addrObj.road
              : typeof addrObj.city_district === 'string'
                ? addrObj.city_district
                : null;

  const city =
    (typeof addrObj.city === 'string' && addrObj.city.trim()) ||
    (typeof addrObj.town === 'string' && addrObj.town.trim()) ||
    (typeof addrObj.village === 'string' && addrObj.village.trim()) ||
    (typeof addrObj.municipality === 'string' && addrObj.municipality.trim()) ||
    cleanIndianDistrictOrCity(addrObj.state_district) ||
    cleanIndianDistrictOrCity(addrObj.county) ||
    null;

  const state = typeof addrObj.state === 'string' && addrObj.state.trim() ? addrObj.state.trim() : null;
  const postcode =
    typeof addrObj.postcode === 'string'
      ? extractIndianPincode(addrObj.postcode) || addrObj.postcode.trim()
      : extractIndianPincode(displayName);

  const locality = localityRaw ? localityRaw.trim() : null;
  const compactParts = [locality, city, state, postcode].filter(
    (p): p is string => Boolean(p && p.length > 0)
  );
  const formattedAddress =
    compactParts.length >= 2
      ? compactParts.filter((s, idx, arr) => idx === 0 || s.toLowerCase() !== arr[idx - 1].toLowerCase()).join(', ')
      : displayName;

  return {
    displayName,
    formattedAddress,
    locality,
    latitude: Number(lat.toFixed(6)),
    longitude: Number(lng.toFixed(6)),
    city,
    state,
    pincode: postcode,
    provider,
    precision,
    fallbackUsed
  };
}

const GEOCODE_CACHE = new Map<string, { expiresAt: number; best: GeocodeCandidate; candidates: GeocodeCandidate[] }>();
const CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_CACHE_SIZE = 500;

function readCache(key: string) {
  const hit = GEOCODE_CACHE.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    GEOCODE_CACHE.delete(key);
    return null;
  }
  return hit;
}

function writeCache(key: string, best: GeocodeCandidate, candidates: GeocodeCandidate[]) {
  if (GEOCODE_CACHE.size >= MAX_CACHE_SIZE) {
    const oldest = GEOCODE_CACHE.keys().next().value;
    if (oldest) GEOCODE_CACHE.delete(oldest);
  }
  GEOCODE_CACHE.set(key, {
    expiresAt: Date.now() + CACHE_TTL_MS,
    best,
    candidates
  });
}

async function queryOptionalPaidProvider(params: {
  query: string;
  countryCode: string;
  fetcher: GeocodeFetcher;
}): Promise<GeocodeCandidate[] | null> {
  const configuredProvider = (process.env.GEOCODING_PROVIDER || '').trim().toUpperCase();
  const googleKey = (process.env.GOOGLE_MAPS_API_KEY || '').trim();
  const mapboxToken = (process.env.MAPBOX_ACCESS_TOKEN || '').trim();

  if ((configuredProvider === 'GOOGLE' || configuredProvider === 'GOOGLE_MAPS') && googleKey) {
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), 5000);
    try {
      const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(
        params.query
      )}&region=${encodeURIComponent(params.countryCode)}&key=${encodeURIComponent(googleKey)}`;
      const res = await params.fetcher(url, { signal: controller.signal });
      if (!res.ok) return null;
      const body = (await res.json().catch(() => null)) as any;
      if (!body || body.status !== 'OK' || !Array.isArray(body.results)) return null;
      const out: GeocodeCandidate[] = [];
      for (const item of body.results.slice(0, 3)) {
        const lat = Number(item?.geometry?.location?.lat);
        const lng = Number(item?.geometry?.location?.lng);
        if (!isValidGeocodeCoordinates(lat, lng)) continue;
        const comps = Array.isArray(item.address_components) ? item.address_components : [];
        const pick = (t: string) =>
          comps.find((c: any) => Array.isArray(c.types) && c.types.includes(t))?.long_name || null;
        out.push({
          displayName: String(item.formatted_address || params.query),
          formattedAddress: String(item.formatted_address || params.query),
          locality: pick('sublocality_level_1') || pick('sublocality') || pick('neighborhood'),
          city: pick('locality') || pick('administrative_area_level_2'),
          state: pick('administrative_area_level_1'),
          pincode: pick('postal_code'),
          latitude: Number(lat.toFixed(6)),
          longitude: Number(lng.toFixed(6)),
          provider: 'GOOGLE_MAPS',
          precision: 'EXACT_ADDRESS',
          fallbackUsed: false
        });
      }
      return out.length > 0 ? out : null;
    } finally {
      clearTimeout(tid);
    }
  }

  if (configuredProvider === 'MAPBOX' && mapboxToken) {
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), 5000);
    try {
      const url = `https://api.mapbox.com/geocoding/v5/mapbox.places/${encodeURIComponent(
        params.query
      )}.json?country=${encodeURIComponent(params.countryCode)}&limit=3&access_token=${encodeURIComponent(
        mapboxToken
      )}`;
      const res = await params.fetcher(url, { signal: controller.signal });
      if (!res.ok) return null;
      const body = (await res.json().catch(() => null)) as any;
      if (!body || !Array.isArray(body.features)) return null;
      const out: GeocodeCandidate[] = [];
      for (const f of body.features.slice(0, 3)) {
        const coords = Array.isArray(f?.center) ? f.center : [];
        const lng = Number(coords[0]);
        const lat = Number(coords[1]);
        if (!isValidGeocodeCoordinates(lat, lng)) continue;
        const placeName = String(f.place_name || params.query);
        out.push({
          displayName: placeName,
          formattedAddress: placeName,
          locality: typeof f.text === 'string' ? f.text : null,
          city: null,
          state: null,
          pincode: extractIndianPincode(placeName),
          latitude: Number(lat.toFixed(6)),
          longitude: Number(lng.toFixed(6)),
          provider: 'MAPBOX',
          precision: 'EXACT_ADDRESS',
          fallbackUsed: false
        });
      }
      return out.length > 0 ? out : null;
    } finally {
      clearTimeout(tid);
    }
  }

  return null;
}

/**
 * Resolves a human-entered Indian street/society/locality/pincode address via hierarchical
 * OpenStreetMap Nominatim lookup (or explicitly configured paid provider).
 * Never fabricates fallback coordinates when all lookup stages return zero matches or fail.
 */
export async function geocodeAddressWithNominatim(params: {
  addressLine: string;
  landmarkArea?: string | null;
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
  if (params.pincode !== undefined && params.pincode !== null && String(params.pincode).trim() !== '') {
    if (!isValidIndianPincode(String(params.pincode))) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_PINCODE',
        error: 'PIN code must be a valid 6-digit Indian postal code.'
      };
    }
  }

  const rawCombined = [
    params.addressLine?.trim(),
    params.landmarkArea?.trim(),
    params.city?.trim(),
    params.state?.trim(),
    params.pincode?.trim()
  ]
    .filter((p): p is string => Boolean(p && p.length > 0))
    .join(', ');

  if (rawCombined.length < 3) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_ADDRESS_QUERY',
      error: 'Enter an area, society, street, city, or 6-digit PIN code to locate your delivery address.'
    };
  }
  if (rawCombined.length > 350) {
    return {
      ok: false,
      status: 400,
      code: 'ADDRESS_QUERY_TOO_LONG',
      error: 'Address query must not exceed 350 characters.'
    };
  }

  const fetcher: GeocodeFetcher | null =
    params.geocodeFetcher ||
    (typeof fetch !== 'undefined' ? (url, init) => fetch(url, init) : null);

  if (!fetcher) {
    return {
      ok: false,
      status: 503,
      code: 'GEOCODER_UNAVAILABLE',
      error: 'Address geocoding service is unavailable right now.'
    };
  }

  const useCache = !params.geocodeFetcher;
  const country = (params.countryCode || 'in').trim().toLowerCase();
  const cacheKey = `${country}|${rawCombined.toLowerCase()}`;
  if (useCache) {
    const cached = readCache(cacheKey);
    if (cached) {
      return { ok: true, best: cached.best, candidates: cached.candidates };
    }
  }

  const limit = Math.min(5, Math.max(1, params.limit ?? 3));

  // Optional explicitly configured paid provider when operator opted in
  const paidCandidates = await queryOptionalPaidProvider({
    query: rawCombined,
    countryCode: country,
    fetcher
  });
  if (paidCandidates && paidCandidates.length > 0) {
    if (useCache) writeCache(cacheKey, paidCandidates[0], paidCandidates);
    return { ok: true, best: paidCandidates[0], candidates: paidCandidates };
  }

  const stages = buildGeocodeQueryStages({
    addressLine: params.addressLine,
    landmarkArea: params.landmarkArea,
    city: params.city,
    state: params.state,
    pincode: params.pincode
  });

  if (stages.length === 0) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_ADDRESS_QUERY',
      error: 'Enter a clearer locality, street, city, or 6-digit PIN code.'
    };
  }

  let upstreamFailureStatus: number | null = null;
  let hadNetworkError = false;

  for (let i = 0; i < stages.length; i++) {
    const stage = stages[i];
    const qs = new URLSearchParams({
      format: 'jsonv2',
      addressdetails: '1',
      limit: String(limit),
      countrycodes: country
    });
    if (stage.query) {
      qs.set('q', stage.query);
    } else if (stage.structuredParams) {
      for (const [k, v] of Object.entries(stage.structuredParams)) {
        qs.set(k, v);
      }
    }
    const url = `https://nominatim.openstreetmap.org/search?${qs.toString().replace(/\+/g, '%20')}`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 6000);

    try {
      const res = await fetcher(url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'StreetVerse-Marketplace-Gateway/1.0 (hyperlocal-discovery)'
        },
        signal: controller.signal
      });

      if (!res.ok) {
        if (res.status === 429 && !params.geocodeFetcher) {
          await new Promise((r) => setTimeout(r, 450));
          upstreamFailureStatus = res.status;
          continue;
        }
        upstreamFailureStatus = res.status;
        if (i === 0 && stages.length === 1) {
          return {
            ok: false,
            status: 503,
            code: 'GEOCODER_UPSTREAM_ERROR',
            error: `Could not verify this address location right now (status ${res.status}). Please try again.`
          };
        }
        continue;
      }

      const rows = await res.json().catch(() => null);
      if (!Array.isArray(rows) || rows.length === 0) {
        continue;
      }

      const labelSeed = stage.query || rawCombined;
      const candidates: GeocodeCandidate[] = [];
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const parsed = parseNominatimCandidate(
          row as Record<string, unknown>,
          labelSeed,
          stage.precision,
          stage.fallbackUsed
        );
        if (parsed) candidates.push(parsed);
      }

      if (candidates.length > 0) {
        if (useCache) writeCache(cacheKey, candidates[0], candidates);
        return {
          ok: true,
          candidates,
          best: candidates[0]
        };
      }
    } catch {
      hadNetworkError = true;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  if (hadNetworkError || (upstreamFailureStatus !== null && upstreamFailureStatus >= 500) || upstreamFailureStatus === 429) {
    return {
      ok: false,
      status: 503,
      code: upstreamFailureStatus !== null ? 'GEOCODER_UPSTREAM_ERROR' : 'GEOCODER_UNAVAILABLE',
      error: 'Unable to reach address location lookup right now. Please try again in a few seconds or refine your locality.'
    };
  }

  return {
    ok: false,
    status: 422,
    code: 'ADDRESS_GEOCODE_FAILED',
    error:
      'We could not pinpoint this address yet. Search by your neighborhood, road, city, or 6-digit PIN code (or place the optional map pin).'
  };
}
