import { StrictPgClient, StrictPgPool, withPgTransaction } from '../db/postgres';
import {
  extractIndianPincode,
  geocodeAddressWithNominatim,
  GeocodeFetcher,
  isValidGeocodeCoordinates,
  isValidIndianPincode
} from './geocoding';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type BuyerAddressType = 'HOME' | 'WORK' | 'OTHER';

export interface BuyerAddressRecord {
  id: string;
  userId: string;
  label: string;
  addressType: BuyerAddressType;
  customLabel: string | null;
  houseFlatFloor: string | null;
  buildingSociety: string | null;
  landmarkArea: string | null;
  locality: string | null;
  formattedAddress: string | null;
  addressLine: string;
  city: string | null;
  state: string | null;
  pincode: string | null;
  latitude: number | null;
  longitude: number | null;
  geocodeProvider: string | null;
  geocodeStatus: 'RESOLVED' | 'FAILED' | 'PENDING';
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export type BuyerAddressResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: 400 | 404 | 422 | 503; code: string; error: string };

const ADDRESS_SELECT_COLUMNS = `
  id, user_id, label, address_type, custom_label,
  house_flat_floor, building_society, landmark_area, locality, formatted_address,
  address_line, city, state, pincode,
  latitude, longitude, geocode_provider, geocode_status,
  is_default, created_at, updated_at
`;

function normalizeOptionalField(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  return trimmed ? trimmed.slice(0, maxLen) : null;
}

function normalizeAddressType(
  rawType: unknown,
  fallbackLabel?: string | null
): { ok: true; value: BuyerAddressType } | { ok: false; error: string } {
  if (rawType === undefined || rawType === null || String(rawType).trim() === '') {
    const lbl = (fallbackLabel || '').trim().toUpperCase();
    if (lbl === 'WORK' || lbl === 'OFFICE') return { ok: true, value: 'WORK' };
    if (lbl && lbl !== 'HOME' && lbl !== 'DELIVERY ADDRESS') return { ok: true, value: 'OTHER' };
    return { ok: true, value: 'HOME' };
  }
  const upper = String(rawType).trim().toUpperCase();
  if (upper === 'HOME' || upper === 'WORK' || upper === 'OTHER') {
    return { ok: true, value: upper };
  }
  return { ok: false, error: 'Address type must be HOME, WORK, or OTHER.' };
}

function deriveAddressLabel(params: {
  addressType: BuyerAddressType;
  customLabel: string | null;
  explicitLabel: string | null;
}): string {
  if (params.addressType === 'OTHER') {
    return (params.customLabel || params.explicitLabel || 'Other').slice(0, 80);
  }
  if (params.explicitLabel && params.explicitLabel.toUpperCase() !== 'DELIVERY ADDRESS') {
    return params.explicitLabel.slice(0, 80);
  }
  return params.addressType === 'WORK' ? 'Work' : 'Home';
}

export function composeStructuredAddressLine(parts: {
  houseFlatFloor?: string | null;
  buildingSociety?: string | null;
  landmarkArea?: string | null;
  addressLine?: string | null;
  locality?: string | null;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
}): string {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const pushSegment = (rawSeg: string) => {
    const val = rawSeg.trim().replace(/\s+/g, ' ');
    if (!val) return;
    const lower = val.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    ordered.push(val);
  };
  const pushField = (raw?: string | null, splitCommas = false) => {
    const val = typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ') : '';
    if (!val) return;
    if (splitCommas) {
      for (const seg of val.split(',')) {
        pushSegment(seg);
      }
      return;
    }
    const partsSplit = val.split(',').map((s) => s.trim()).filter(Boolean);
    if (partsSplit.length > 1) {
      for (const seg of partsSplit) pushSegment(seg);
    } else {
      pushSegment(val);
    }
  };

  pushField(parts.houseFlatFloor, true);
  pushField(parts.buildingSociety, true);
  pushField(parts.landmarkArea, true);
  pushField(parts.addressLine, true);
  pushField(parts.locality, true);
  pushField(parts.city, false);
  pushField(parts.state, false);
  const fullWithoutPin = ordered.join(', ');
  if (parts.pincode && !fullWithoutPin.includes(parts.pincode)) {
    ordered.push(parts.pincode);
  }
  return ordered.join(', ').slice(0, 500);
}

function mapAddressRow(row: any): BuyerAddressRecord {
  const lat = row.latitude !== null && row.latitude !== undefined ? Number(row.latitude) : null;
  const lng = row.longitude !== null && row.longitude !== undefined ? Number(row.longitude) : null;
  const validCoords = isValidGeocodeCoordinates(lat, lng);
  const rawType = String(row.address_type || 'HOME').toUpperCase();
  const addressType: BuyerAddressType =
    rawType === 'WORK' || rawType === 'OTHER' ? rawType : 'HOME';
  return {
    id: String(row.id),
    userId: String(row.user_id),
    label: String(row.label || (addressType === 'WORK' ? 'Work' : addressType === 'OTHER' ? 'Other' : 'Home')),
    addressType,
    customLabel: row.custom_label ? String(row.custom_label) : null,
    houseFlatFloor: row.house_flat_floor ? String(row.house_flat_floor) : null,
    buildingSociety: row.building_society ? String(row.building_society) : null,
    landmarkArea: row.landmark_area ? String(row.landmark_area) : null,
    locality: row.locality ? String(row.locality) : null,
    formattedAddress: row.formatted_address ? String(row.formatted_address) : null,
    addressLine: String(row.address_line || ''),
    city: row.city ? String(row.city) : null,
    state: row.state ? String(row.state) : null,
    pincode: row.pincode ? String(row.pincode) : null,
    latitude: validCoords ? lat : null,
    longitude: validCoords ? lng : null,
    geocodeProvider: row.geocode_provider ? String(row.geocode_provider) : null,
    geocodeStatus:
      row.geocode_status === 'RESOLVED' || row.geocode_status === 'FAILED'
        ? row.geocode_status
        : 'PENDING',
    isDefault: Boolean(row.is_default),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString()
  };
}

export async function listBuyerAddresses(
  customerPool: Pick<StrictPgPool, 'query'>,
  userId: string
): Promise<BuyerAddressResult<{ addresses: BuyerAddressRecord[]; legacyHomeAddress: string | null }>> {
  const [addrRes, userRes] = await Promise.all([
    customerPool.query(
      `SELECT ${ADDRESS_SELECT_COLUMNS}
       FROM buyer_addresses
       WHERE user_id = $1
       ORDER BY is_default DESC, updated_at DESC, created_at DESC`,
      [userId]
    ),
    customerPool.query(`SELECT home_address FROM users WHERE id = $1 LIMIT 1`, [userId])
  ]);

  if (userRes.rows.length === 0) {
    return { ok: false, status: 404, code: 'USER_NOT_FOUND', error: 'User not found.' };
  }

  return {
    ok: true,
    data: {
      addresses: addrRes.rows.map(mapAddressRow),
      legacyHomeAddress: userRes.rows[0].home_address ? String(userRes.rows[0].home_address) : null
    }
  };
}

export async function createBuyerAddress(
  customerPool: StrictPgPool,
  userId: string,
  input: {
    label?: unknown;
    addressType?: unknown;
    customLabel?: unknown;
    houseFlatFloor?: unknown;
    buildingSociety?: unknown;
    landmarkArea?: unknown;
    locality?: unknown;
    formattedAddress?: unknown;
    addressLine?: unknown;
    city?: unknown;
    state?: unknown;
    pincode?: unknown;
    latitude?: unknown;
    longitude?: unknown;
    geocodeProvider?: unknown;
    isDefault?: unknown;
    structured?: unknown;
  },
  geocodeFetcher?: GeocodeFetcher
): Promise<BuyerAddressResult<{ address: BuyerAddressRecord }>> {
  const explicitLabel = normalizeOptionalField(input.label, 80);
  const typeCheck = normalizeAddressType(input.addressType, explicitLabel);
  if (!typeCheck.ok) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_ADDRESS_TYPE',
      error: typeCheck.error
    };
  }
  const addressType = typeCheck.value;
  const customLabel = normalizeOptionalField(input.customLabel, 80);
  const houseFlatFloor = normalizeOptionalField(input.houseFlatFloor, 150);
  const buildingSociety = normalizeOptionalField(input.buildingSociety, 150);
  const landmarkArea = normalizeOptionalField(input.landmarkArea, 150);
  const explicitLocality = normalizeOptionalField(input.locality, 150);
  const explicitFormatted = normalizeOptionalField(input.formattedAddress, 500);
  const city = normalizeOptionalField(input.city, 100);
  const state = normalizeOptionalField(input.state, 100);

  const isStructuredSubmission =
    input.structured === true ||
    input.houseFlatFloor !== undefined ||
    input.buildingSociety !== undefined ||
    input.landmarkArea !== undefined ||
    input.addressType !== undefined;

  if (isStructuredSubmission && (!houseFlatFloor || houseFlatFloor.length < 1)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_HOUSE_FLAT_FLOOR',
      error: 'House / Flat / Floor number is required to save a delivery address.'
    };
  }

  let explicitPin: string | null = null;
  if (typeof input.pincode === 'string' && input.pincode.trim()) {
    const rawPin = input.pincode.trim();
    if (!isValidIndianPincode(rawPin)) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_PINCODE',
        error: 'Please enter a valid 6-digit Indian PIN code (for example, 411038).'
      };
    }
    explicitPin = rawPin;
  }

  const inputAddressLine = normalizeOptionalField(input.addressLine, 500);
  const composedAddressLine = composeStructuredAddressLine({
    houseFlatFloor,
    buildingSociety,
    landmarkArea,
    addressLine: inputAddressLine,
    locality: explicitLocality,
    city,
    state,
    pincode: explicitPin
  });
  const rawAddressLine = (inputAddressLine && !isStructuredSubmission ? inputAddressLine : composedAddressLine || inputAddressLine || '').trim();

  if (rawAddressLine.length < 3 || rawAddressLine.length > 500) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_ADDRESS',
      error: 'Delivery address must be between 3 and 500 characters.'
    };
  }

  if (!explicitPin) {
    explicitPin = extractIndianPincode(rawAddressLine);
  }

  const label = deriveAddressLabel({
    addressType,
    customLabel,
    explicitLabel
  });

  const hasLat = input.latitude !== undefined && input.latitude !== null && String(input.latitude).trim() !== '';
  const hasLng = input.longitude !== undefined && input.longitude !== null && String(input.longitude).trim() !== '';
  if (hasLat !== hasLng) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_COORDINATES',
      error: 'Both latitude and longitude must be provided together.'
    };
  }

  let resolvedLat: number;
  let resolvedLng: number;
  let resolvedCity = city;
  let resolvedState = state;
  let resolvedPin = explicitPin;
  let resolvedLocality = explicitLocality || landmarkArea || null;
  let resolvedFormattedAddress = explicitFormatted;
  let geocodeProvider: string;

  if (hasLat && hasLng) {
    const latNum = Number(input.latitude);
    const lngNum = Number(input.longitude);
    if (!isValidGeocodeCoordinates(latNum, lngNum)) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_COORDINATES',
        error: 'Invalid latitude or longitude coordinates.'
      };
    }
    resolvedLat = Number(latNum.toFixed(6));
    resolvedLng = Number(lngNum.toFixed(6));
    geocodeProvider =
      typeof input.geocodeProvider === 'string' && input.geocodeProvider.trim()
        ? input.geocodeProvider.trim().slice(0, 40)
        : 'CLIENT_PIN';
  } else {
    const geocodeInputLine =
      composeStructuredAddressLine({
        buildingSociety,
        landmarkArea,
        addressLine: inputAddressLine,
        locality: explicitLocality,
        city,
        state,
        pincode: explicitPin
      }) || rawAddressLine;

    const geo = await geocodeAddressWithNominatim({
      addressLine: geocodeInputLine,
      landmarkArea: landmarkArea || buildingSociety,
      city,
      state,
      pincode: explicitPin,
      geocodeFetcher
    });
    if (!geo.ok) {
      return {
        ok: false,
        status: geo.status,
        code: geo.code,
        error: geo.error
      };
    }
    resolvedLat = geo.best.latitude;
    resolvedLng = geo.best.longitude;
    resolvedCity = resolvedCity || geo.best.city;
    resolvedState = resolvedState || geo.best.state;
    resolvedPin = resolvedPin || geo.best.pincode;
    resolvedLocality = resolvedLocality || geo.best.locality;
    resolvedFormattedAddress = resolvedFormattedAddress || geo.best.formattedAddress;
    geocodeProvider = geo.best.provider;
  }

  if (!resolvedFormattedAddress) {
    resolvedFormattedAddress = composeStructuredAddressLine({
      houseFlatFloor,
      buildingSociety,
      landmarkArea,
      addressLine: rawAddressLine,
      locality: resolvedLocality,
      city: resolvedCity,
      state: resolvedState,
      pincode: resolvedPin
    });
  }

  const makeDefault = input.isDefault !== false;

  const created = await withPgTransaction(customerPool, async (client: StrictPgClient) => {
    const userCheck = await client.query(`SELECT id FROM users WHERE id = $1 LIMIT 1`, [userId]);
    if (userCheck.rows.length === 0) {
      return null;
    }

    let shouldBeDefault = makeDefault;
    if (!shouldBeDefault) {
      const existingCountRes = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM buyer_addresses WHERE user_id = $1`,
        [userId]
      );
      if (Number(existingCountRes.rows[0]?.cnt ?? 0) === 0) {
        shouldBeDefault = true;
      }
    }

    if (shouldBeDefault) {
      await client.query(`UPDATE buyer_addresses SET is_default = false WHERE user_id = $1 AND is_default = true`, [
        userId
      ]);
      await client.query(`UPDATE users SET home_address = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`, [
        rawAddressLine,
        userId
      ]);
    }

    const insRes = await client.query(
      `INSERT INTO buyer_addresses (
         user_id, label, address_type, custom_label,
         house_flat_floor, building_society, landmark_area, locality, formatted_address,
         address_line, city, state, pincode,
         latitude, longitude, geocode_provider, geocode_status, is_default
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, 'RESOLVED', $17)
       RETURNING ${ADDRESS_SELECT_COLUMNS}`,
      [
        userId,
        label,
        addressType,
        customLabel,
        houseFlatFloor,
        buildingSociety,
        landmarkArea,
        resolvedLocality,
        resolvedFormattedAddress,
        rawAddressLine,
        resolvedCity,
        resolvedState,
        resolvedPin,
        resolvedLat,
        resolvedLng,
        geocodeProvider,
        shouldBeDefault
      ]
    );
    return mapAddressRow(insRes.rows[0]);
  });

  if (!created) {
    return { ok: false, status: 404, code: 'USER_NOT_FOUND', error: 'User not found.' };
  }
  return { ok: true, data: { address: created } };
}

export async function updateBuyerAddress(
  customerPool: StrictPgPool,
  userId: string,
  addressId: string,
  patch: {
    label?: unknown;
    addressType?: unknown;
    customLabel?: unknown;
    houseFlatFloor?: unknown;
    buildingSociety?: unknown;
    landmarkArea?: unknown;
    locality?: unknown;
    formattedAddress?: unknown;
    addressLine?: unknown;
    city?: unknown;
    state?: unknown;
    pincode?: unknown;
    latitude?: unknown;
    longitude?: unknown;
    geocodeProvider?: unknown;
    isDefault?: unknown;
    structured?: unknown;
  },
  geocodeFetcher?: GeocodeFetcher
): Promise<BuyerAddressResult<{ address: BuyerAddressRecord }>> {
  if (!UUID_REGEX.test(addressId.trim())) {
    return { ok: false, status: 400, code: 'INVALID_ADDRESS_ID', error: 'Invalid address ID.' };
  }

  const existingRes = await customerPool.query(
    `SELECT ${ADDRESS_SELECT_COLUMNS}
     FROM buyer_addresses
     WHERE id = $1 AND user_id = $2
     LIMIT 1`,
    [addressId.trim(), userId]
  );
  if (existingRes.rows.length === 0) {
    return { ok: false, status: 404, code: 'ADDRESS_NOT_FOUND', error: 'Saved address not found.' };
  }
  const current = mapAddressRow(existingRes.rows[0]);

  const nextHouseFlatFloor =
    patch.houseFlatFloor !== undefined
      ? normalizeOptionalField(patch.houseFlatFloor, 150)
      : current.houseFlatFloor;
  const nextBuildingSociety =
    patch.buildingSociety !== undefined
      ? normalizeOptionalField(patch.buildingSociety, 150)
      : current.buildingSociety;
  const nextLandmarkArea =
    patch.landmarkArea !== undefined
      ? normalizeOptionalField(patch.landmarkArea, 150)
      : current.landmarkArea;

  const isStructuredPatch =
    patch.structured === true ||
    patch.houseFlatFloor !== undefined ||
    patch.buildingSociety !== undefined ||
    patch.landmarkArea !== undefined ||
    patch.addressType !== undefined;

  if (isStructuredPatch && patch.houseFlatFloor !== undefined && (!nextHouseFlatFloor || nextHouseFlatFloor.length < 1)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_HOUSE_FLAT_FLOOR',
      error: 'House / Flat / Floor number is required.'
    };
  }

  const explicitLabel = patch.label !== undefined ? normalizeOptionalField(patch.label, 80) : current.label;
  let nextAddressType = current.addressType;
  if (patch.addressType !== undefined) {
    const typeCheck = normalizeAddressType(patch.addressType, explicitLabel);
    if (!typeCheck.ok) {
      return { ok: false, status: 400, code: 'INVALID_ADDRESS_TYPE', error: typeCheck.error };
    }
    nextAddressType = typeCheck.value;
  }
  const nextCustomLabel =
    patch.customLabel !== undefined
      ? normalizeOptionalField(patch.customLabel, 80)
      : current.customLabel;
  const nextLabel =
    patch.label !== undefined || patch.addressType !== undefined || patch.customLabel !== undefined
      ? deriveAddressLabel({
          addressType: nextAddressType,
          customLabel: nextCustomLabel,
          explicitLabel
        })
      : current.label;

  let nextCity =
    patch.city !== undefined
      ? normalizeOptionalField(patch.city, 100)
      : current.city;
  let nextState =
    patch.state !== undefined
      ? normalizeOptionalField(patch.state, 100)
      : current.state;

  let nextPincode = current.pincode;
  if (patch.pincode !== undefined) {
    if (typeof patch.pincode === 'string' && patch.pincode.trim()) {
      const rawPin = patch.pincode.trim();
      if (!isValidIndianPincode(rawPin)) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_PINCODE',
          error: 'Please enter a valid 6-digit Indian PIN code (for example, 411038).'
        };
      }
      nextPincode = rawPin;
    } else {
      nextPincode = null;
    }
  }

  const patchAddressLine =
    patch.addressLine !== undefined
      ? normalizeOptionalField(patch.addressLine, 500)
      : null;

  const anyStructuredLocationEdited =
    patch.houseFlatFloor !== undefined ||
    patch.buildingSociety !== undefined ||
    patch.landmarkArea !== undefined ||
    patch.city !== undefined ||
    patch.state !== undefined ||
    patch.pincode !== undefined;

  let nextAddressLine = current.addressLine;
  if (patchAddressLine && (!anyStructuredLocationEdited || !isStructuredPatch)) {
    nextAddressLine = patchAddressLine;
  } else if (anyStructuredLocationEdited || patchAddressLine) {
    const cleanedBaseLine =
      !patchAddressLine && current.pincode && patch.pincode !== undefined && current.pincode !== nextPincode
        ? current.addressLine.replace(new RegExp(`\\b${current.pincode}\\b`, 'g'), '').replace(/,\s*,/g, ',').trim()
        : current.addressLine;
    const composed = composeStructuredAddressLine({
      houseFlatFloor: nextHouseFlatFloor,
      buildingSociety: nextBuildingSociety,
      landmarkArea: nextLandmarkArea,
      addressLine: patchAddressLine || (nextHouseFlatFloor ? null : cleanedBaseLine),
      locality:
        patch.locality !== undefined
          ? normalizeOptionalField(patch.locality, 150)
          : patch.landmarkArea !== undefined || patch.city !== undefined || patch.pincode !== undefined
            ? null
            : current.locality,
      city: nextCity,
      state: nextState,
      pincode: nextPincode
    });
    if (composed) {
      nextAddressLine = composed;
    }
  }

  if (nextAddressLine.length < 3 || nextAddressLine.length > 500) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_ADDRESS',
      error: 'Delivery address must be between 3 and 500 characters.'
    };
  }

  if (patch.pincode === undefined) {
    const extractedFromLine = extractIndianPincode(nextAddressLine);
    if (extractedFromLine) {
      nextPincode = extractedFromLine;
    } else if (patch.addressLine !== undefined) {
      nextPincode = null;
    }
  }

  const hasLat = patch.latitude !== undefined && patch.latitude !== null && String(patch.latitude).trim() !== '';
  const hasLng = patch.longitude !== undefined && patch.longitude !== null && String(patch.longitude).trim() !== '';
  if (hasLat !== hasLng) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_COORDINATES',
      error: 'Both latitude and longitude must be provided together.'
    };
  }

  let nextLat = current.latitude;
  let nextLng = current.longitude;
  let nextProvider = current.geocodeProvider;
  let nextStatus: 'RESOLVED' | 'FAILED' | 'PENDING' = current.geocodeStatus;
  let nextLocality =
    patch.locality !== undefined
      ? normalizeOptionalField(patch.locality, 150)
      : anyStructuredLocationEdited
        ? null
        : current.locality;
  let nextFormattedAddress =
    patch.formattedAddress !== undefined
      ? normalizeOptionalField(patch.formattedAddress, 500)
      : current.formattedAddress;

  // Prevent stale coordinates whenever ANY spatial/location component changes without explicit new coordinates.
  const spatialFieldsChanged =
    nextAddressLine !== current.addressLine ||
    nextHouseFlatFloor !== current.houseFlatFloor ||
    nextBuildingSociety !== current.buildingSociety ||
    nextLandmarkArea !== current.landmarkArea ||
    nextCity !== current.city ||
    nextState !== current.state ||
    nextPincode !== current.pincode;

  if (hasLat && hasLng) {
    const latNum = Number(patch.latitude);
    const lngNum = Number(patch.longitude);
    if (!isValidGeocodeCoordinates(latNum, lngNum)) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_COORDINATES',
        error: 'Invalid latitude or longitude coordinates.'
      };
    }
    nextLat = Number(latNum.toFixed(6));
    nextLng = Number(lngNum.toFixed(6));
    nextProvider =
      typeof patch.geocodeProvider === 'string' && patch.geocodeProvider.trim()
        ? patch.geocodeProvider.trim().slice(0, 40)
        : 'CLIENT_PIN';
    nextStatus = 'RESOLVED';
    if (spatialFieldsChanged || !nextFormattedAddress) {
      nextFormattedAddress = composeStructuredAddressLine({
        houseFlatFloor: nextHouseFlatFloor,
        buildingSociety: nextBuildingSociety,
        landmarkArea: nextLandmarkArea,
        addressLine: nextAddressLine,
        locality: nextLocality,
        city: nextCity,
        state: nextState,
        pincode: nextPincode
      });
    }
  } else if (spatialFieldsChanged || nextLat === null || nextLng === null) {
    const geocodeTargetLine =
      composeStructuredAddressLine({
        buildingSociety: nextBuildingSociety,
        landmarkArea: nextLandmarkArea,
        addressLine: patchAddressLine || (nextHouseFlatFloor ? null : nextAddressLine),
        locality: nextLocality,
        city: nextCity,
        state: nextState,
        pincode: nextPincode
      }) || nextAddressLine;

    const geo = await geocodeAddressWithNominatim({
      addressLine: geocodeTargetLine,
      landmarkArea: nextLandmarkArea || nextBuildingSociety,
      city: nextCity,
      state: nextState,
      pincode: nextPincode,
      geocodeFetcher
    });
    if (!geo.ok) {
      return { ok: false, status: geo.status, code: geo.code, error: geo.error };
    }
    nextLat = geo.best.latitude;
    nextLng = geo.best.longitude;
    if (patch.city === undefined) {
      nextCity = geo.best.city || nextCity;
    } else {
      nextCity = nextCity || geo.best.city;
    }
    if (patch.state === undefined) {
      nextState = geo.best.state || nextState;
    } else {
      nextState = nextState || geo.best.state;
    }
    nextPincode = nextPincode || geo.best.pincode;
    nextLocality =
      patch.locality !== undefined && normalizeOptionalField(patch.locality, 150)
        ? nextLocality
        : geo.best.locality || nextLandmarkArea || nextLocality;
    if (anyStructuredLocationEdited && nextHouseFlatFloor && nextLocality) {
      const rebuiltWithLocality = composeStructuredAddressLine({
        houseFlatFloor: nextHouseFlatFloor,
        buildingSociety: nextBuildingSociety,
        landmarkArea: nextLandmarkArea,
        locality: nextLocality,
        city: nextCity,
        state: nextState,
        pincode: nextPincode
      });
      if (rebuiltWithLocality) nextAddressLine = rebuiltWithLocality;
    }
    nextFormattedAddress =
      composeStructuredAddressLine({
        houseFlatFloor: nextHouseFlatFloor,
        buildingSociety: nextBuildingSociety,
        landmarkArea: nextLandmarkArea,
        addressLine: nextAddressLine,
        locality: nextLocality,
        city: nextCity,
        state: nextState,
        pincode: nextPincode
      }) || geo.best.formattedAddress;
    nextProvider = geo.best.provider;
    nextStatus = 'RESOLVED';
  }

  const nextDefault = patch.isDefault !== undefined ? Boolean(patch.isDefault) : current.isDefault;

  const updated = await withPgTransaction(customerPool, async (client: StrictPgClient) => {
    if (nextDefault) {
      await client.query(
        `UPDATE buyer_addresses SET is_default = false WHERE user_id = $1 AND is_default = true AND id <> $2`,
        [userId, current.id]
      );
      await client.query(`UPDATE users SET home_address = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`, [
        nextAddressLine,
        userId
      ]);
    }

    const updRes = await client.query(
      `UPDATE buyer_addresses
       SET label = $1,
           address_type = $2,
           custom_label = $3,
           house_flat_floor = $4,
           building_society = $5,
           landmark_area = $6,
           locality = $7,
           formatted_address = $8,
           address_line = $9,
           city = $10,
           state = $11,
           pincode = $12,
           latitude = $13,
           longitude = $14,
           geocode_provider = $15,
           geocode_status = $16,
           is_default = $17,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $18 AND user_id = $19
       RETURNING ${ADDRESS_SELECT_COLUMNS}`,
      [
        nextLabel,
        nextAddressType,
        nextCustomLabel,
        nextHouseFlatFloor,
        nextBuildingSociety,
        nextLandmarkArea,
        nextLocality,
        nextFormattedAddress,
        nextAddressLine,
        nextCity,
        nextState,
        nextPincode,
        nextLat,
        nextLng,
        nextProvider,
        nextStatus,
        nextDefault,
        current.id,
        userId
      ]
    );
    return updRes.rows.length > 0 ? mapAddressRow(updRes.rows[0]) : null;
  });

  if (!updated) {
    return { ok: false, status: 404, code: 'ADDRESS_NOT_FOUND', error: 'Saved address not found.' };
  }
  return { ok: true, data: { address: updated } };
}

export async function deleteBuyerAddress(
  customerPool: StrictPgPool,
  userId: string,
  addressId: string
): Promise<BuyerAddressResult<{ deletedId: string; promotedDefaultAddress: BuyerAddressRecord | null }>> {
  if (!UUID_REGEX.test(addressId.trim())) {
    return { ok: false, status: 400, code: 'INVALID_ADDRESS_ID', error: 'Invalid address ID.' };
  }

  const outcome = await withPgTransaction(customerPool, async (client: StrictPgClient) => {
    const delRes = await client.query(
      `DELETE FROM buyer_addresses WHERE id = $1 AND user_id = $2 RETURNING id, is_default`,
      [addressId.trim(), userId]
    );
    if (delRes.rows.length === 0) return null;

    let promotedDefaultAddress: BuyerAddressRecord | null = null;
    if (delRes.rows[0].is_default) {
      const nextRes = await client.query(
        `SELECT id, address_line FROM buyer_addresses WHERE user_id = $1 ORDER BY updated_at DESC, created_at DESC LIMIT 1`,
        [userId]
      );
      if (nextRes.rows.length > 0) {
        const promoRes = await client.query(
          `UPDATE buyer_addresses
           SET is_default = true, updated_at = CURRENT_TIMESTAMP
           WHERE id = $1
           RETURNING ${ADDRESS_SELECT_COLUMNS}`,
          [nextRes.rows[0].id]
        );
        if (promoRes.rows.length > 0) {
          promotedDefaultAddress = mapAddressRow(promoRes.rows[0]);
        }
        await client.query(`UPDATE users SET home_address = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`, [
          nextRes.rows[0].address_line,
          userId
        ]);
      } else {
        await client.query(`UPDATE users SET home_address = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [
          userId
        ]);
      }
    }
    return {
      deletedId: String(delRes.rows[0].id),
      promotedDefaultAddress
    };
  });

  if (!outcome) {
    return { ok: false, status: 404, code: 'ADDRESS_NOT_FOUND', error: 'Saved address not found.' };
  }
  return { ok: true, data: outcome };
}
