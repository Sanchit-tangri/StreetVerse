/**
 * Phase 2.1A unit tests: grocery catalogue attribute rules.
 * No database; the route handlers are covered by the live PostgreSQL suite.
 */

import {
  escapeSqlLikePattern,
  parseAdminCatalogueListQuery,
  parsePublicCatalogueProductsQuery,
  parsePublicCatalogueStoresQuery,
  parsePublicStoreListingsQuery,
  validateCatalogueAttributes,
  validateCatalogueImageUrl
} from '../../services/api-gateway/src/services/catalogueValidation';

type TestFn = () => void | Promise<void>;
const TESTS: Array<{ name: string; fn: TestFn }> = [];

function test(name: string, fn: TestFn): void {
  TESTS.push({ name, fn });
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

test('GROCERY accepts required unit and optional vegetarian flag', () => {
  const result = validateCatalogueAttributes('GROCERY', { unit: 'KG', vegetarian: true });
  assert(result.ok, 'expected valid grocery attributes');
  if (result.ok) {
    assert(result.value.unit === 'KG', 'unit preserved');
    assert(result.value.vegetarian === true, 'vegetarian preserved');
  }
});

test('missing required unit is rejected', () => {
  const result = validateCatalogueAttributes('GROCERY', { vegetarian: false });
  assert(!result.ok, 'missing unit must fail');
  if (!result.ok) assert(result.error.includes('unit'), result.error);
});

test('unsupported attribute and category are rejected', () => {
  const extra = validateCatalogueAttributes('PANTRY', { unit: 'G', colour: 'red' });
  assert(!extra.ok && extra.error.includes('colour'), 'unknown key rejected');
  const category = validateCatalogueAttributes('ELECTRONICS', { unit: 'PCS' });
  assert(!category.ok, 'unknown category rejected');
});

test('category rules are distinct: BEVERAGES rejects PCS, HOUSEHOLD checks packSize', () => {
  const beverages = validateCatalogueAttributes('BEVERAGES', { unit: 'PCS', flavour: 'Mango' });
  assert(!beverages.ok, 'PCS is not a beverage unit');
  const household = validateCatalogueAttributes('HOUSEHOLD', { unit: 'PCS', packSize: 6 });
  assert(household.ok, 'numeric packSize accepted');
  const badPack = validateCatalogueAttributes('HOUSEHOLD', { unit: 'ML', packSize: 'six' });
  assert(!badPack.ok, 'string packSize rejected');
});

test('attributes must be a plain object', () => {
  for (const value of [null, [], 'KG', 1]) {
    const result = validateCatalogueAttributes('DAIRY', value);
    assert(!result.ok, `rejected non-object ${JSON.stringify(value)}`);
  }
});

test('PERSONAL_CARE accepts optional skinType and deprecated categories FRESH_PRODUCE / SNACKS are rejected', () => {
  const care = validateCatalogueAttributes('PERSONAL_CARE', { unit: 'ML', skinType: 'dry' });
  assert(care.ok, 'optional PERSONAL_CARE field accepted');
  const deprecatedProduce = validateCatalogueAttributes('FRESH_PRODUCE', { unit: 'PCS', organic: false });
  const deprecatedSnacks = validateCatalogueAttributes('SNACKS', { unit: 'G', vegetarian: true });
  assert(!deprecatedProduce.ok, 'FRESH_PRODUCE must be rejected after marketplace cleanup');
  assert(!deprecatedSnacks.ok, 'SNACKS must be rejected after marketplace cleanup');
});

test('quantity and BOX itemsPerBox rules support milk volumes and protein bar boxes', () => {
  const milk500 = validateCatalogueAttributes('DAIRY', { unit: 'ML', quantity: 500, vegetarian: true });
  assert(milk500.ok, '500 ML DAIRY must be accepted');

  const proteinBox = validateCatalogueAttributes('GROCERY', { unit: 'BOX', quantity: 1, itemsPerBox: 10 });
  assert(proteinBox.ok, '1 BOX with 10 itemsPerBox must be accepted');

  const badQty = validateCatalogueAttributes('DAIRY', { unit: 'ML', quantity: 0 });
  assert(!badQty.ok, 'non-positive quantity must be rejected');

  const strayBoxCount = validateCatalogueAttributes('PANTRY', { unit: 'PCS', quantity: 1, itemsPerBox: 10 });
  assert(!strayBoxCount.ok, 'itemsPerBox without unit=BOX must be rejected');
});

test('parseAdminCatalogueListQuery validates status, category, search escaping, and pagination', () => {
  const valid = parseAdminCatalogueListQuery({
    status: 'merged',
    category: 'pantry',
    q: '50%_off\\oil',
    limit: '25',
    offset: '5'
  });
  assert(valid.ok, 'valid admin query parsed');
  if (valid.ok) {
    assert(valid.value.status === 'MERGED', 'status uppercased');
    assert(valid.value.category === 'PANTRY', 'category uppercased');
    assert(valid.value.q === '50\\%\\_off\\\\oil', 'LIKE wildcards escaped');
    assert(valid.value.limit === 25 && valid.value.offset === 5, 'bounded pagination parsed');
  }
  assert(!parseAdminCatalogueListQuery({ status: 'DELETED' }).ok, 'invalid status rejected');
  assert(!parseAdminCatalogueListQuery({ category: 'ELECTRONICS' }).ok, 'invalid category rejected');
  assert(!parseAdminCatalogueListQuery({ limit: '101' }).ok, 'limit > 100 rejected');
  assert(!parseAdminCatalogueListQuery({ offset: '-1' }).ok, 'negative offset rejected');
});

test('parsePublicCatalogueStoresQuery validates category, productId UUID, search, and bounded limit', () => {
  const valid = parsePublicCatalogueStoresQuery({
    category: 'dairy',
    productId: '11111111-1111-4111-8111-111111111101',
    q: 'fresh',
    limit: '10',
    offset: '0'
  });
  assert(valid.ok, 'valid public store query parsed');
  if (valid.ok) {
    assert(valid.value.category === 'DAIRY', 'category uppercased');
    assert(valid.value.limit === 10 && valid.value.offset === 0, 'pagination parsed');
  }
  assert(!parsePublicCatalogueStoresQuery({ productId: 'bad-uuid' }).ok, 'non-UUID productId rejected');
  assert(!parsePublicCatalogueStoresQuery({ category: 'TOYS' }).ok, 'non-grocery category rejected');
  assert(!parsePublicCatalogueStoresQuery({ limit: '51' }).ok, 'limit > 50 rejected');
  assert(escapeSqlLikePattern('a%b_c\\d') === 'a\\%b\\_c\\\\d', 'escapeSqlLikePattern escapes %, _, \\');
});

test('parsePublicStoreListingsQuery validates category, search, default limit=50, and offset', () => {
  const defaulted = parsePublicStoreListingsQuery({});
  assert(defaulted.ok && defaulted.value.limit === 50 && defaulted.value.offset === 0, 'defaults to limit 50 offset 0');

  const valid = parsePublicStoreListingsQuery({ category: 'grocery', q: 'atta_5kg', limit: '100', offset: '12' });
  assert(
    valid.ok &&
      valid.value.category === 'GROCERY' &&
      valid.value.q === 'atta\\_5kg' &&
      valid.value.limit === 100 &&
      valid.value.offset === 12,
    'parses category, escaped query, limit<=100, offset'
  );
  assert(!parsePublicStoreListingsQuery({ category: 'INVALID_CAT' }).ok, 'invalid category rejected');
  assert(!parsePublicStoreListingsQuery({ limit: '101' }).ok, 'limit > 100 rejected');
});

test('parsePublicCatalogueStoresQuery validates spatial lat/lng pairs and strict 2 km / 5 km radii', () => {
  const defaulted = parsePublicCatalogueStoresQuery({
    lat: '18.5074',
    lng: '73.8077',
    limit: '10',
    offset: '0'
  });
  assert(
    defaulted.ok &&
      defaulted.value.lat === 18.5074 &&
      defaulted.value.lng === 73.8077 &&
      defaulted.value.radiusKm === null,
    'omitted radiusKm parses cleanly as null (gateway applies strict 2 km default)'
  );

  const expanded = parsePublicCatalogueStoresQuery({
    lat: '18.5074',
    lng: '73.8077',
    radiusKm: '5'
  });
  assert(expanded.ok && expanded.value.radiusKm === 5, 'accepts expanded radiusKm=5');

  assert(!parsePublicCatalogueStoresQuery({ lat: '18.5074' }).ok, 'lat without lng rejected');
  assert(!parsePublicCatalogueStoresQuery({ lat: '95', lng: '73.8' }).ok, 'out-of-range lat rejected');
  assert(!parsePublicCatalogueStoresQuery({ lat: '18.5', lng: '73.8', radiusKm: '3' }).ok, 'radiusKm=3 rejected');
  assert(!parsePublicCatalogueStoresQuery({ lat: '18.5', lng: '73.8', radiusKm: '8' }).ok, 'radiusKm > 5 rejected');
  assert(!parsePublicCatalogueStoresQuery({ lat: '18.5', lng: '73.8', radiusKm: 'unlimited' }).ok, 'unlimited radiusKm rejected');
  assert(!parsePublicCatalogueStoresQuery({ radiusKm: '2' }).ok, 'radiusKm without coordinates rejected');
});

test('parsePublicCatalogueProductsQuery validates category, search escaping, and bounded pagination', () => {
  const prod = parsePublicCatalogueProductsQuery({ category: 'dairy', q: 'milk%20', limit: '15', offset: '30' });
  assert(
    prod.ok &&
      prod.value.category === 'DAIRY' &&
      prod.value.q === 'milk\\%20' &&
      prod.value.limit === 15 &&
      prod.value.offset === 30,
    'parses product pagination and filters'
  );
  assert(!parsePublicCatalogueProductsQuery({ limit: '51' }).ok, 'limit > 50 rejected');
  assert(!parsePublicCatalogueProductsQuery({ offset: '-1' }).ok, 'negative offset rejected');
  assert(!parsePublicCatalogueProductsQuery({ category: 'FRESH_PRODUCE' }).ok, 'FRESH_PRODUCE query rejected');
  assert(!parsePublicCatalogueProductsQuery({ category: 'SNACKS' }).ok, 'SNACKS query rejected');
});

test('validateCatalogueImageUrl enforces HTTPS-only URLs without credentials or excessive length', () => {
  const okEmpty = validateCatalogueImageUrl('');
  assert(okEmpty.ok && okEmpty.value === null, 'blank image URL clears to null');
  const okHttps = validateCatalogueImageUrl('https://cdn.streetverse.example/products/amul-milk.jpg?w=400');
  assert(okHttps.ok && okHttps.value?.startsWith('https://'), 'HTTPS URL accepted');
  const httpRejected = validateCatalogueImageUrl('http://cdn.streetverse.example/img.jpg');
  assert(!httpRejected.ok, 'plain http URL must be rejected');
  const jsRejected = validateCatalogueImageUrl('javascript:alert(1)');
  assert(!jsRejected.ok, 'javascript URI must be rejected');
  const credsRejected = validateCatalogueImageUrl('https://user:pass@cdn.streetverse.example/img.jpg');
  assert(!credsRejected.ok, 'embedded URL credentials must be rejected');
  const spaceRejected = validateCatalogueImageUrl('https://cdn.streetverse.example/my img.jpg');
  assert(!spaceRejected.ok, 'spaces in URL must be rejected');
  const longRejected = validateCatalogueImageUrl(`https://cdn.streetverse.example/${'a'.repeat(1000)}.jpg`);
  assert(!longRejected.ok, 'URL > 1000 chars must be rejected');
});

async function run() {
  let failed = 0;
  for (const t of TESTS) {
    try {
      await t.fn();
      console.log(`PASS: ${t.name}`);
    } catch (err: unknown) {
      failed++;
      console.error(`FAIL: ${t.name}`);
      console.error(err instanceof Error ? err.stack || err.message : String(err));
    }
  }
  const skipped = 0;
  console.log(`\nCatalogue unit summary: ${TESTS.length - failed} passed, ${failed} failed, ${skipped} skipped (${TESTS.length} total)`);
  if (failed > 0) process.exit(1);
}

run();
