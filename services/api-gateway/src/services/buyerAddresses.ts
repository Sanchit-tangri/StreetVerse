import { StrictPgClient, StrictPgPool, withPgTransaction } from '../db/postgres';
import {
  extractIndianPincode,
  geocodeAddressWithNominatim,
  GeocodeFetcher,
  isValidGeocodeCoordinates
} from './geocoding';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface BuyerAddressRecord {
  id: string;
  userId: string;
  label: string;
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

function mapAddressRow(row: any): BuyerAddressRecord {
  const lat = row.latitude !== null && row.latitude !== undefined ? Number(row.latitude) : null;
  const lng = row.longitude !== null && row.longitude !== undefined ? Number(row.longitude) : null;
  const validCoords = isValidGeocodeCoordinates(lat, lng);
  return {
    id: String(row.id),
    userId: String(row.user_id),
    label: String(row.label || 'Delivery Address'),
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
      `SELECT id, user_id, label, address_line, city, state, pincode,
              latitude, longitude, geocode_provider, geocode_status,
              is_default, created_at, updated_at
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
    addressLine?: unknown;
    city?: unknown;
    state?: unknown;
    pincode?: unknown;
    latitude?: unknown;
    longitude?: unknown;
    geocodeProvider?: unknown;
    isDefault?: unknown;
  },
  geocodeFetcher?: GeocodeFetcher
): Promise<BuyerAddressResult<{ address: BuyerAddressRecord }>> {
  const rawAddressLine = typeof input.addressLine === 'string' ? input.addressLine.trim() : '';
  if (rawAddressLine.length < 3 || rawAddressLine.length > 500) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_ADDRESS',
      error: 'Delivery address must be between 3 and 500 characters.'
    };
  }

  const label =
    typeof input.label === 'string' && input.label.trim()
      ? input.label.trim().slice(0, 80)
      : 'Delivery Address';
  const city = typeof input.city === 'string' && input.city.trim() ? input.city.trim().slice(0, 100) : null;
  const state = typeof input.state === 'string' && input.state.trim() ? input.state.trim().slice(0, 100) : null;
  const explicitPin =
    typeof input.pincode === 'string' && input.pincode.trim()
      ? extractIndianPincode(input.pincode.trim()) || input.pincode.trim().slice(0, 10)
      : extractIndianPincode(rawAddressLine);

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
    const geo = await geocodeAddressWithNominatim({
      addressLine: rawAddressLine,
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
    geocodeProvider = geo.best.provider;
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
         user_id, label, address_line, city, state, pincode,
         latitude, longitude, geocode_provider, geocode_status, is_default
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'RESOLVED', $10)
       RETURNING id, user_id, label, address_line, city, state, pincode,
                 latitude, longitude, geocode_provider, geocode_status,
                 is_default, created_at, updated_at`,
      [
        userId,
        label,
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
    addressLine?: unknown;
    city?: unknown;
    state?: unknown;
    pincode?: unknown;
    latitude?: unknown;
    longitude?: unknown;
    geocodeProvider?: unknown;
    isDefault?: unknown;
  },
  geocodeFetcher?: GeocodeFetcher
): Promise<BuyerAddressResult<{ address: BuyerAddressRecord }>> {
  if (!UUID_REGEX.test(addressId.trim())) {
    return { ok: false, status: 400, code: 'INVALID_ADDRESS_ID', error: 'Invalid address ID.' };
  }

  const existingRes = await customerPool.query(
    `SELECT id, user_id, label, address_line, city, state, pincode,
            latitude, longitude, geocode_provider, geocode_status, is_default,
            created_at, updated_at
     FROM buyer_addresses
     WHERE id = $1 AND user_id = $2
     LIMIT 1`,
    [addressId.trim(), userId]
  );
  if (existingRes.rows.length === 0) {
    return { ok: false, status: 404, code: 'ADDRESS_NOT_FOUND', error: 'Saved address not found.' };
  }
  const current = mapAddressRow(existingRes.rows[0]);

  const nextAddressLine =
    patch.addressLine !== undefined
      ? typeof patch.addressLine === 'string'
        ? patch.addressLine.trim()
        : ''
      : current.addressLine;

  if (nextAddressLine.length < 3 || nextAddressLine.length > 500) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_ADDRESS',
      error: 'Delivery address must be between 3 and 500 characters.'
    };
  }

  const nextLabel =
    patch.label !== undefined
      ? typeof patch.label === 'string' && patch.label.trim()
        ? patch.label.trim().slice(0, 80)
        : 'Delivery Address'
      : current.label;
  let nextCity =
    patch.city !== undefined
      ? typeof patch.city === 'string' && patch.city.trim()
        ? patch.city.trim().slice(0, 100)
        : null
      : current.city;
  let nextState =
    patch.state !== undefined
      ? typeof patch.state === 'string' && patch.state.trim()
        ? patch.state.trim().slice(0, 100)
        : null
      : current.state;
  let nextPincode =
    patch.pincode !== undefined
      ? typeof patch.pincode === 'string' && patch.pincode.trim()
        ? extractIndianPincode(patch.pincode.trim()) || patch.pincode.trim().slice(0, 10)
        : null
      : current.pincode || extractIndianPincode(nextAddressLine);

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

  const addressTextChanged = nextAddressLine !== current.addressLine;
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
  } else if (addressTextChanged || nextLat === null || nextLng === null) {
    const geo = await geocodeAddressWithNominatim({
      addressLine: nextAddressLine,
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
    nextCity = nextCity || geo.best.city;
    nextState = nextState || geo.best.state;
    nextPincode = nextPincode || geo.best.pincode;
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
           address_line = $2,
           city = $3,
           state = $4,
           pincode = $5,
           latitude = $6,
           longitude = $7,
           geocode_provider = $8,
           geocode_status = $9,
           is_default = $10,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $11 AND user_id = $12
       RETURNING id, user_id, label, address_line, city, state, pincode,
                 latitude, longitude, geocode_provider, geocode_status,
                 is_default, created_at, updated_at`,
      [
        nextLabel,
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
): Promise<BuyerAddressResult<{ deletedId: string }>> {
  if (!UUID_REGEX.test(addressId.trim())) {
    return { ok: false, status: 400, code: 'INVALID_ADDRESS_ID', error: 'Invalid address ID.' };
  }

  const deleted = await withPgTransaction(customerPool, async (client: StrictPgClient) => {
    const delRes = await client.query(
      `DELETE FROM buyer_addresses WHERE id = $1 AND user_id = $2 RETURNING id, is_default`,
      [addressId.trim(), userId]
    );
    if (delRes.rows.length === 0) return null;

    if (delRes.rows[0].is_default) {
      const nextRes = await client.query(
        `SELECT id, address_line FROM buyer_addresses WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 1`,
        [userId]
      );
      if (nextRes.rows.length > 0) {
        await client.query(`UPDATE buyer_addresses SET is_default = true WHERE id = $1`, [nextRes.rows[0].id]);
        await client.query(`UPDATE users SET home_address = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`, [
          nextRes.rows[0].address_line,
          userId
        ]);
      }
    }
    return String(delRes.rows[0].id);
  });

  if (!deleted) {
    return { ok: false, status: 404, code: 'ADDRESS_NOT_FOUND', error: 'Saved address not found.' };
  }
  return { ok: true, data: { deletedId: deleted } };
}
