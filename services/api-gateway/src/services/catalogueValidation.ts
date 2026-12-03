export const GROCERY_CATEGORIES = new Set([
  'GROCERY',
  'BEVERAGES',
  'PANTRY',
  'DAIRY',
  'HOUSEHOLD',
  'PERSONAL_CARE'
]);

type Rule = { required?: boolean; type: 'string' | 'number' | 'boolean'; values?: readonly string[] };
const RULES: Record<string, Record<string, Rule>> = {
  GROCERY: { unit: { required: true, type: 'string', values: ['PCS', 'G', 'KG', 'ML', 'L', 'BOX'] }, quantity: { type: 'number' }, itemsPerBox: { type: 'number' }, vegetarian: { type: 'boolean' } },
  BEVERAGES: { unit: { required: true, type: 'string', values: ['ML', 'L', 'BOX'] }, quantity: { type: 'number' }, itemsPerBox: { type: 'number' }, flavour: { type: 'string' } },
  PANTRY: { unit: { required: true, type: 'string', values: ['G', 'KG', 'ML', 'L', 'BOX'] }, quantity: { type: 'number' }, itemsPerBox: { type: 'number' }, vegetarian: { type: 'boolean' } },
  DAIRY: { unit: { required: true, type: 'string', values: ['G', 'KG', 'ML', 'L', 'BOX'] }, quantity: { type: 'number' }, itemsPerBox: { type: 'number' }, vegetarian: { type: 'boolean' } },
  HOUSEHOLD: { unit: { required: true, type: 'string', values: ['PCS', 'ML', 'L', 'BOX'] }, quantity: { type: 'number' }, itemsPerBox: { type: 'number' }, packSize: { type: 'number' } },
  PERSONAL_CARE: { unit: { required: true, type: 'string', values: ['PCS', 'ML', 'L', 'BOX'] }, quantity: { type: 'number' }, itemsPerBox: { type: 'number' }, skinType: { type: 'string' } }
};

export function validateCatalogueImageUrl(
  raw: unknown
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: null };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Image URL must be a string.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  if (trimmed.length > 1000) {
    return { ok: false, error: 'Image URL must not exceed 1000 characters.' };
  }
  if (/\s/.test(trimmed)) {
    return { ok: false, error: 'Image URL must not contain spaces.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Image URL must be a valid https:// URL.' };
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname) {
    return { ok: false, error: 'Image URL must use https:// with a valid host.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Image URL must not include embedded credentials.' };
  }
  return { ok: true, value: trimmed };
}

export const ADMIN_CATALOGUE_STATUSES = new Set(['ACTIVE', 'ARCHIVED', 'MERGED']);
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function escapeSqlLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&');
}

function parseBoundedInt(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
  field: string
): { ok: true; value: number } | { ok: false; error: string } {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    return { ok: true, value: fallback };
  }
  const str = typeof raw === 'string' ? raw.trim() : typeof raw === 'number' ? String(raw) : '';
  if (!/^-?\d+$/.test(str)) {
    return { ok: false, error: `Invalid ${field} parameter.` };
  }
  const parsed = Number(str);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return { ok: false, error: `${field} must be an integer between ${min} and ${max}.` };
  }
  return { ok: true, value: parsed };
}

export function parseAdminCatalogueListQuery(query: Record<string, unknown>):
  | { ok: true; value: { status: string | null; category: string | null; q: string | null; limit: number; offset: number } }
  | { ok: false; error: string } {
  let status: string | null = null;
  if (query.status !== undefined) {
    if (typeof query.status !== 'string' || !query.status.trim()) {
      return { ok: false, error: 'Invalid status filter.' };
    }
    const normalized = query.status.trim().toUpperCase();
    if (!ADMIN_CATALOGUE_STATUSES.has(normalized)) {
      return { ok: false, error: 'Unsupported status filter. Allowed: ACTIVE, ARCHIVED, MERGED.' };
    }
    status = normalized;
  }

  let category: string | null = null;
  if (query.category !== undefined) {
    if (typeof query.category !== 'string' || !query.category.trim()) {
      return { ok: false, error: 'Invalid category filter.' };
    }
    const normalized = query.category.trim().toUpperCase();
    if (!GROCERY_CATEGORIES.has(normalized)) {
      return { ok: false, error: 'Unsupported grocery category filter.' };
    }
    category = normalized;
  }

  let q: string | null = null;
  if (query.q !== undefined) {
    if (typeof query.q !== 'string') {
      return { ok: false, error: 'Search query q must be a string.' };
    }
    const trimmed = query.q.trim();
    if (trimmed.length > 120) {
      return { ok: false, error: 'Search query q exceeds 120 characters.' };
    }
    q = trimmed ? escapeSqlLikePattern(trimmed) : null;
  }

  const limitRes = parseBoundedInt(query.limit, 20, 1, 100, 'limit');
  if (!limitRes.ok) return limitRes;
  const offsetRes = parseBoundedInt(query.offset, 0, 0, 100000, 'offset');
  if (!offsetRes.ok) return offsetRes;

  return {
    ok: true,
    value: { status, category, q, limit: limitRes.value, offset: offsetRes.value }
  };
}

export const INITIAL_DISCOVERY_RADIUS_KM = 2;
export const EXPANDED_DISCOVERY_RADIUS_KM = 5;
export const MAX_DISCOVERY_RADIUS_KM = 5;
export const ALLOWED_DISCOVERY_RADII_KM = new Set<number>([
  INITIAL_DISCOVERY_RADIUS_KM,
  EXPANDED_DISCOVERY_RADIUS_KM
]);

function parseOptionalFiniteNumber(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : Number.NaN;
  return Number.isFinite(num) ? num : Number.NaN;
}

export function parsePublicCatalogueProductsQuery(query: Record<string, unknown>):
  | { ok: true; value: { category: string | null; q: string | null; limit: number; offset: number } }
  | { ok: false; error: string } {
  let category: string | null = null;
  if (query.category !== undefined && String(query.category).trim() !== '') {
    if (typeof query.category !== 'string') {
      return { ok: false, error: 'Invalid category filter.' };
    }
    const normalized = query.category.trim().toUpperCase();
    if (!GROCERY_CATEGORIES.has(normalized)) {
      return { ok: false, error: 'Unsupported grocery category filter.' };
    }
    category = normalized;
  }

  let q: string | null = null;
  if (query.q !== undefined) {
    if (typeof query.q !== 'string') {
      return { ok: false, error: 'Search query q must be a string.' };
    }
    const trimmed = query.q.trim();
    if (trimmed.length > 120) {
      return { ok: false, error: 'Search query q exceeds 120 characters.' };
    }
    q = trimmed ? escapeSqlLikePattern(trimmed) : null;
  }

  const limitRes = parseBoundedInt(query.limit, 20, 1, 50, 'limit');
  if (!limitRes.ok) return limitRes;
  const offsetRes = parseBoundedInt(query.offset, 0, 0, 100000, 'offset');
  if (!offsetRes.ok) return offsetRes;

  return {
    ok: true,
    value: { category, q, limit: limitRes.value, offset: offsetRes.value }
  };
}

export interface ParsedPublicCatalogueStoresQuery {
  category: string | null;
  productId: string | null;
  q: string | null;
  lat: number | null;
  lng: number | null;
  radiusKm: number | null;
  limit: number;
  offset: number;
}

export function parsePublicCatalogueStoresQuery(query: Record<string, unknown>):
  | { ok: true; value: ParsedPublicCatalogueStoresQuery }
  | { ok: false; error: string } {
  let category: string | null = null;
  if (query.category !== undefined && String(query.category).trim() !== '') {
    if (typeof query.category !== 'string') {
      return { ok: false, error: 'Invalid category filter.' };
    }
    const normalized = query.category.trim().toUpperCase();
    if (!GROCERY_CATEGORIES.has(normalized)) {
      return { ok: false, error: 'Unsupported grocery category filter.' };
    }
    category = normalized;
  }

  const rawProductId = query.productId !== undefined ? query.productId : query.catalogueProductId;
  let productId: string | null = null;
  if (rawProductId !== undefined && String(rawProductId).trim() !== '') {
    if (typeof rawProductId !== 'string' || !UUID_REGEX.test(rawProductId.trim())) {
      return { ok: false, error: 'Invalid productId filter. Expected UUID.' };
    }
    productId = rawProductId.trim();
  }

  let q: string | null = null;
  if (query.q !== undefined) {
    if (typeof query.q !== 'string') {
      return { ok: false, error: 'Search query q must be a string.' };
    }
    const trimmed = query.q.trim();
    if (trimmed.length > 120) {
      return { ok: false, error: 'Search query q exceeds 120 characters.' };
    }
    q = trimmed ? escapeSqlLikePattern(trimmed) : null;
  }

  const rawLat = query.lat !== undefined ? query.lat : query.latitude;
  const rawLng =
    query.lng !== undefined ? query.lng : query.lon !== undefined ? query.lon : query.longitude;
  const lat = parseOptionalFiniteNumber(rawLat);
  const lng = parseOptionalFiniteNumber(rawLng);

  if ((lat === null) !== (lng === null)) {
    return { ok: false, error: 'Both latitude (lat) and longitude (lng/lon) must be provided together.' };
  }
  if (lat !== null && lng !== null) {
    if (Number.isNaN(lat) || lat < -90 || lat > 90) {
      return { ok: false, error: 'Invalid latitude coordinate. Expected a number between -90 and 90.' };
    }
    if (Number.isNaN(lng) || lng < -180 || lng > 180) {
      return { ok: false, error: 'Invalid longitude coordinate. Expected a number between -180 and 180.' };
    }
    if (lat === 0 && lng === 0) {
      return { ok: false, error: 'Invalid coordinates (0, 0).' };
    }
  }

  const rawRadius = query.radiusKm !== undefined ? query.radiusKm : query.radius;
  const radiusKm = parseOptionalFiniteNumber(rawRadius);
  if (radiusKm !== null) {
    if (lat === null || lng === null) {
      return { ok: false, error: 'Discovery radiusKm requires lat and lng coordinates.' };
    }
    if (Number.isNaN(radiusKm) || !ALLOWED_DISCOVERY_RADII_KM.has(radiusKm)) {
      return {
        ok: false,
        error: `Discovery radiusKm must be ${INITIAL_DISCOVERY_RADIUS_KM} or ${MAX_DISCOVERY_RADIUS_KM} km.`
      };
    }
  }

  const limitRes = parseBoundedInt(query.limit, 20, 1, 50, 'limit');
  if (!limitRes.ok) return limitRes;
  const offsetRes = parseBoundedInt(query.offset, 0, 0, 100000, 'offset');
  if (!offsetRes.ok) return offsetRes;

  return {
    ok: true,
    value: {
      category,
      productId,
      q,
      lat,
      lng,
      radiusKm,
      limit: limitRes.value,
      offset: offsetRes.value
    }
  };
}

export function parsePublicStoreListingsQuery(query: Record<string, unknown>):
  | { ok: true; value: { category: string | null; q: string | null; limit: number; offset: number } }
  | { ok: false; error: string } {
  const storesParsed = parsePublicCatalogueStoresQuery({
    category: query.category,
    q: query.q,
    offset: query.offset
  });
  if (!storesParsed.ok) {
    return storesParsed;
  }
  const limitRes = parseBoundedInt(query.limit, 50, 1, 100, 'limit');
  if (!limitRes.ok) return limitRes;
  return {
    ok: true,
    value: {
      category: storesParsed.value.category,
      q: storesParsed.value.q,
      limit: limitRes.value,
      offset: storesParsed.value.offset
    }
  };
}

export function validateCatalogueAttributes(category: string, value: unknown): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const rules = RULES[category];
  if (!rules) return { ok: false, error: 'Unsupported grocery category.' };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'Attributes must be an object.' };
  const attributes = value as Record<string, unknown>;
  for (const [key, raw] of Object.entries(attributes)) {
    const rule = rules[key];
    if (!rule) return { ok: false, error: `Unsupported attribute: ${key}.` };
    if (typeof raw !== rule.type || (rule.values && !rule.values.includes(String(raw).toUpperCase()))) return { ok: false, error: `Invalid attribute: ${key}.` };
    if (rule.type === 'number' && (!Number.isFinite(raw) || (raw as number) <= 0)) {
      return { ok: false, error: `Invalid attribute: ${key} must be a positive number.` };
    }
  }
  for (const [key, rule] of Object.entries(rules)) if (rule.required && attributes[key] === undefined) return { ok: false, error: `Missing required attribute: ${key}.` };
  if (attributes.itemsPerBox !== undefined && String(attributes.unit || '').toUpperCase() !== 'BOX') {
    return { ok: false, error: 'itemsPerBox is only applicable when unit is BOX.' };
  }
  return { ok: true, value: attributes };
}
