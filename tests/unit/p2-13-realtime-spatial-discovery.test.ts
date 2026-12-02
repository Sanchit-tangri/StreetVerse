import assert from 'node:assert/strict';
import {
  ALLOWED_DISCOVERY_RADII_KM,
  EXPANDED_DISCOVERY_RADIUS_KM,
  INITIAL_DISCOVERY_RADIUS_KM,
  MAX_DISCOVERY_RADIUS_KM,
  parsePublicCatalogueStoresQuery
} from '../../services/api-gateway/src/services/catalogueValidation';
import {
  extractIndianPincode,
  geocodeAddressWithNominatim,
  GeocodeFetcher,
  isValidGeocodeCoordinates
} from '../../services/api-gateway/src/services/geocoding';
import {
  buildStoreCoverageNotice,
  geocodeBuyerAddress,
  normalizeDiscoveryRadiusKm
} from '../../apps/buyer-web/src/utils/buyerLocation';
import { fetchPublicEligibleStores } from '../../apps/buyer-web/src/utils/buyerCatalogue';

function makeJsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  } as unknown as Response;
}

const TESTS: Array<{ name: string; fn: () => Promise<void> | void }> = [];
function test(name: string, fn: () => Promise<void> | void) {
  TESTS.push({ name, fn });
}

test('1. Backend radius validation strictly allows only 2 km (default) and 5 km', () => {
  assert.equal(INITIAL_DISCOVERY_RADIUS_KM, 2);
  assert.equal(EXPANDED_DISCOVERY_RADIUS_KM, 5);
  assert.equal(MAX_DISCOVERY_RADIUS_KM, 5);
  assert.deepEqual([...ALLOWED_DISCOVERY_RADII_KM].sort(), [2, 5]);

  const defaulted = parsePublicCatalogueStoresQuery({ lat: '18.5074', lng: '73.8077' });
  assert.equal(defaulted.ok, true);
  if (defaulted.ok) {
    assert.equal(defaulted.value.radiusKm, null);
  }

  const r2 = parsePublicCatalogueStoresQuery({ lat: '18.5074', lng: '73.8077', radiusKm: '2' });
  assert.equal(r2.ok, true);
  if (r2.ok) assert.equal(r2.value.radiusKm, 2);

  const r5 = parsePublicCatalogueStoresQuery({ lat: '18.5074', lng: '73.8077', radiusKm: '5' });
  assert.equal(r5.ok, true);
  if (r5.ok) assert.equal(r5.value.radiusKm, 5);

  for (const invalid of ['0', '-2', '1', '1.5', '3', '4', '6', '8', '10', '50', 'unlimited', 'NaN']) {
    const res = parsePublicCatalogueStoresQuery({ lat: '18.5074', lng: '73.8077', radiusKm: invalid });
    assert.equal(res.ok, false, `Expected radiusKm=${invalid} to be rejected`);
  }
});

test('2. Coordinate validation rejects (0,0), partial coords, and out-of-bounds coordinates', () => {
  assert.equal(parsePublicCatalogueStoresQuery({ lat: '0', lng: '0' }).ok, false);
  assert.equal(parsePublicCatalogueStoresQuery({ lat: '18.5074' }).ok, false);
  assert.equal(parsePublicCatalogueStoresQuery({ lng: '73.8077' }).ok, false);
  assert.equal(parsePublicCatalogueStoresQuery({ lat: '91', lng: '73.8077' }).ok, false);
  assert.equal(parsePublicCatalogueStoresQuery({ lat: '18.5074', lng: '-181' }).ok, false);
  assert.equal(isValidGeocodeCoordinates(0, 0), false);
  assert.equal(isValidGeocodeCoordinates(18.5074, 73.8077), true);
  assert.equal(extractIndianPincode('Shop 4, Paud Rd, Pune 411038'), '411038');
});

test('3. Server Nominatim geocoder resolves valid coords and fails closed without fabricated coords', async () => {
  const validFetcher: GeocodeFetcher = async () => ({
    ok: true,
    status: 200,
    json: async () => [
      { display_name: 'Kothrud, Pune, Maharashtra, 411038, India', lat: '18.507401', lon: '73.807702' }
    ]
  });
  const ok = await geocodeAddressWithNominatim({
    addressLine: 'Kothrud Depot, Pune',
    pincode: '411038',
    geocodeFetcher: validFetcher
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.best.latitude, 18.507401);
    assert.equal(ok.best.longitude, 73.807702);
  }

  // Empty Nominatim response -> 422 ADDRESS_GEOCODE_FAILED, never fake fallback coords
  const emptyFetcher: GeocodeFetcher = async () => ({
    ok: true,
    status: 200,
    json: async () => []
  });
  const failed = await geocodeAddressWithNominatim({
    addressLine: 'Nonexistent Imaginary Landmark 999999',
    geocodeFetcher: emptyFetcher
  });
  assert.equal(failed.ok, false);
  if (!failed.ok) {
    assert.equal(failed.status, 422);
    assert.equal(failed.code, 'ADDRESS_GEOCODE_FAILED');
  }

  // Zero-zero returned by upstream is ignored -> fail closed
  const zeroFetcher: GeocodeFetcher = async () => ({
    ok: true,
    status: 200,
    json: async () => [{ display_name: 'Null Island', lat: '0', lon: '0' }]
  });
  const zeroRes = await geocodeAddressWithNominatim({
    addressLine: 'Atlantic Null',
    geocodeFetcher: zeroFetcher
  });
  assert.equal(zeroRes.ok, false);

  // Upstream network failure -> 503 GEOCODER_UNAVAILABLE
  const brokenFetcher: GeocodeFetcher = async () => {
    throw new Error('ECONNREFUSED');
  };
  const errRes = await geocodeAddressWithNominatim({
    addressLine: 'Kothrud Pune',
    geocodeFetcher: brokenFetcher
  });
  assert.equal(errRes.ok, false);
  if (!errRes.ok) {
    assert.equal(errRes.status, 503);
    assert.equal(errRes.code, 'GEOCODER_UNAVAILABLE');
  }
});

test('4. Buyer frontend helpers normalize strictly to 2 km / 5 km and handle geocode & AbortController safely', async () => {
  assert.equal(normalizeDiscoveryRadiusKm(null), 2);
  assert.equal(normalizeDiscoveryRadiusKm(3), 2);
  assert.equal(normalizeDiscoveryRadiusKm(10), 2);
  assert.equal(normalizeDiscoveryRadiusKm(2), 2);
  assert.equal(normalizeDiscoveryRadiusKm(5), 5);

  // fetchPublicEligibleStores clamps invalid radiusKm=3 to 2 cleanly
  const capturedUrls: string[] = [];
  await fetchPublicEligibleStores({
    apiUrl: 'http://localhost:5000',
    lat: 18.5074,
    lng: 73.8077,
    radiusKm: 3,
    fetchImpl: (async (url: RequestInfo | URL) => {
      capturedUrls.push(String(url));
      return makeJsonResponse(200, { success: true, totalCount: 0, limit: 9, offset: 0, stores: [] });
    }) as typeof fetch
  });
  assert.ok(capturedUrls[0].includes('radiusKm=2'));
  assert.ok(!capturedUrls[0].includes('radiusKm=3'));

  // Aborted request returns ABORTED code cleanly without surfacing error state
  const abortController = new AbortController();
  abortController.abort();
  const aborted = await fetchPublicEligibleStores({
    apiUrl: 'http://localhost:5000',
    lat: 18.5074,
    lng: 73.8077,
    signal: abortController.signal,
    fetchImpl: (async () => {
      const e = new Error('The operation was aborted.');
      e.name = 'AbortError';
      throw e;
    }) as typeof fetch
  });
  assert.equal(aborted.ok, false);
  assert.equal(aborted.code, 'ABORTED');

  // Client geocode wrapper calls /api/v1/location/geocode and fails closed
  const geoFail = await geocodeBuyerAddress({
    apiUrl: 'http://localhost:5000',
    address: 'Unknown Fantasy Road',
    fetchImpl: (async () =>
      makeJsonResponse(422, {
        success: false,
        code: 'ADDRESS_GEOCODE_FAILED',
        error: 'We could not pinpoint this address on the map.'
      })) as typeof fetch
  });
  assert.equal(geoFail.ok, false);

  const empty2kmNotice = buildStoreCoverageNotice({
    selectedLocation: {
      id: 'addr-1',
      label: 'Kothrud 411038',
      searchToken: '411038',
      pincode: '411038',
      latitude: 18.5074,
      longitude: 73.8077,
      preferredRadiusKm: 2,
      source: 'SAVED_ADDRESS'
    },
    filterByLocationText: false,
    totalStores: 0,
    discovery: {
      mode: 'SPATIAL',
      appliedRadiusKm: 2,
      expanded: false,
      initialRadiusKm: 2,
      maxRadiusKm: 5
    }
  });
  assert.equal(empty2kmNotice.tone, 'warning');
  assert.ok(empty2kmNotice.detail.includes('No stores found within 2 km of your selected address'));
});

async function run() {
  let failed = 0;
  for (const t of TESTS) {
    try {
      await t.fn();
      console.log(`PASS: ${t.name}`);
    } catch (err) {
      failed++;
      console.error(`FAIL: ${t.name}`);
      console.error(err instanceof Error ? err.stack || err.message : String(err));
    }
  }
  console.log(`\nPhase 2.13 unit summary: ${TESTS.length - failed} passed, ${failed} failed (${TESTS.length} total)`);
  if (failed > 0) process.exit(1);
}

run();
