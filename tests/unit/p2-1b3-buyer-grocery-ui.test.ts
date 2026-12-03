import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  BUYER_GROCERY_CATEGORIES,
  fetchCrossStoreGlobalPriceComparison,
  fetchPublicEligibleStores,
  fetchPublicGlobalProductDetail,
  fetchPublicGlobalProducts,
  fetchPublicStoreListings,
  formatAttributeEntries,
  formatGroceryCategoryLabel,
  formatInrPrice,
  formatStraightLineDistance,
  groupStoreSpecificProductListings,
  resolveListingSourceType,
  type PublicStoreListing
} from '../../apps/buyer-web/src/utils/buyerCatalogue';
import {
  addSavedBuyerAddress,
  buildStoreCoverageNotice,
  BUYER_SAVED_ADDRESSES_STORAGE_KEY,
  BUYER_SELECTED_LOCATION_STORAGE_KEY,
  createManualBuyerLocation,
  geocodeAddressWithOsm,
  readSavedBuyerAddresses,
  readSelectedBuyerLocation,
  removeSavedBuyerAddress,
  requestBrowserGeolocation,
  saveSelectedBuyerLocation
} from '../../apps/buyer-web/src/utils/buyerLocation';
import { hydrateBuyerSession, saveBuyerAccessToken, type SessionStorageLike } from '../../apps/buyer-web/src/utils/buyerSession';

function makeJsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  } as Response;
}

class MemoryStorage implements SessionStorageLike {
  private readonly data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.has(key) ? this.data.get(key)! : null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
}

async function runTests(): Promise<void> {
  const passed: string[] = [];

  // 1. Public store discovery + Search/Category filtering + Pagination
  {
    const urls: string[] = [];
    const mockFetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return makeJsonResponse(200, {
        success: true,
        totalCount: 2,
        limit: 9,
        offset: 0,
        stores: [
          {
            id: 'store-1',
            business_name: 'Kothrud Kirana Kendra',
            category: 'Grocery',
            address: 'Paud Road, Kothrud, Pune',
            pincode: '411038',
            latitude: 18.5074,
            longitude: 73.8077,
            is_open: true,
            rating: 4.6,
            active_listing_count: 5,
            min_price: 28,
            max_price: 340,
            matched_categories: ['DAIRY', 'GROCERY'],
            sample_listings: [
              {
                id: 'lst-1',
                title: 'A2 Cow Milk 500ml',
                price: 36,
                is_available: true,
                category: 'DAIRY',
                catalogue_product_id: 'g-milk',
                catalogue_variant_id: 'v-500ml',
                store_specific_product_id: null,
                variant_name: '500 ml'
              }
            ]
          }
        ]
      });
    }) as typeof fetch;

    const res = await fetchPublicEligibleStores({
      apiUrl: 'http://localhost:5000',
      category: 'DAIRY',
      q: '411038',
      lat: 18.5074,
      lng: 73.8077,
      radiusKm: 2,
      limit: 9,
      offset: 0,
      fetchImpl: mockFetch
    });

    assert.equal(res.ok, true);
    assert.equal(res.data?.stores.length, 1);
    assert.equal(res.data?.stores[0].business_name, 'Kothrud Kirana Kendra');
    assert.equal(
      urls[0],
      'http://localhost:5000/api/v1/catalogue/stores?category=DAIRY&q=411038&lat=18.5074&lng=73.8077&radiusKm=2&limit=9&offset=0'
    );

    const prodSearch = await fetchPublicGlobalProducts({
      apiUrl: 'http://localhost:5000',
      category: 'ALL',
      q: 'atta',
      limit: 8,
      offset: 16,
      fetchImpl: (async (input: RequestInfo | URL) => {
        urls.push(String(input));
        return makeJsonResponse(200, { success: true, totalCount: 24, limit: 8, offset: 16, products: [] });
      }) as typeof fetch
    });
    assert.equal(prodSearch.ok, true);
    assert.equal(prodSearch.data?.totalCount, 24);
    assert.equal(urls[1], 'http://localhost:5000/api/v1/catalogue/products?q=atta&limit=8&offset=16');
    assert.equal(formatStraightLineDistance(1420), '1.4 km (straight-line)');
    passed.push('1-public-store-discovery-search-category-pagination');
  }

  // 2. Selected Buyer address persistence, GPS fallback, & honest coverage notice
  {
    const storage = new MemoryStorage();
    const initialProfileLoc = readSelectedBuyerLocation('Paud Road, Kothrud, Pune 411038', storage);
    assert.equal(initialProfileLoc.source, 'PROFILE_ADDRESS');
    assert.equal(initialProfileLoc.pincode, '411038');
    assert.equal(initialProfileLoc.searchToken, '411038');

    const savedList1 = addSavedBuyerAddress('Baner Pashan Link Road 411021', 'Paud Road, Kothrud, Pune 411038', storage);
    assert.equal(savedList1.length, 2);
    assert.equal(savedList1[0].source, 'PROFILE_ADDRESS');
    assert.equal(savedList1[1].pincode, '411021');

    const manualLoc = createManualBuyerLocation('Baner, Pune 411045');
    saveSelectedBuyerLocation(manualLoc, storage);
    assert.ok(storage.getItem(BUYER_SELECTED_LOCATION_STORAGE_KEY)?.includes('411045'));
    assert.equal(readSelectedBuyerLocation(null, storage).pincode, '411045');

    const afterRemove = removeSavedBuyerAddress(savedList1[1].id, 'Paud Road, Kothrud, Pune 411038', storage);
    assert.equal(afterRemove.length, 1);
    assert.ok(storage.getItem(BUYER_SAVED_ADDRESSES_STORAGE_KEY) !== null);

    // GPS success and error paths
    const gpsOk = await requestBrowserGeolocation({
      getCurrentPosition: (ok) => ok({ coords: { latitude: 18.52041, longitude: 73.85672 } })
    });
    assert.equal(gpsOk.ok, true);
    if (gpsOk.ok) {
      assert.equal(gpsOk.location.source, 'GPS');
      assert.equal(gpsOk.location.latitude, 18.5204);
      const gpsNotice = buildStoreCoverageNotice({
        selectedLocation: gpsOk.location,
        filterByLocationText: false,
        totalStores: 3
      });
      assert.equal(gpsNotice.tone, 'info');
      assert.ok(gpsNotice.detail.includes('within 2 km'));
    }

    const gpsDenied = await requestBrowserGeolocation({
      getCurrentPosition: (_ok, err) => err?.({ code: 1 })
    });
    assert.equal(gpsDenied.ok, false);
    if (!gpsDenied.ok) {
      assert.equal(gpsDenied.code, 'PERMISSION_DENIED');
      assert.ok(gpsDenied.message.includes('manually'));
    }

    const gpsUnsupported = await requestBrowserGeolocation(null);
    assert.equal(gpsUnsupported.ok, false);

    const noAreaMatchNotice = buildStoreCoverageNotice({
      selectedLocation: manualLoc,
      filterByLocationText: true,
      totalStores: 0
    });
    assert.equal(noAreaMatchNotice.tone, 'warning');
    assert.ok(noAreaMatchNotice.title.includes('411045'));

    const expandedSpatialNotice = buildStoreCoverageNotice({
      selectedLocation: createManualBuyerLocation('Pin', { latitude: 18.5074, longitude: 73.8077, source: 'MAP_PIN' }),
      filterByLocationText: false,
      totalStores: 1,
      discovery: {
        mode: 'SPATIAL',
        appliedRadiusKm: 5,
        expanded: true,
        initialRadiusKm: 2,
        maxRadiusKm: 5
      }
    });
    assert.equal(expandedSpatialNotice.tone, 'info');
    assert.ok(expandedSpatialNotice.title.includes('5 km'));

    const osmOk = await geocodeAddressWithOsm({
      query: 'Kothrud Pune',
      fetchImpl: (async () =>
        makeJsonResponse(200, [
          { display_name: 'Kothrud, Pune, Maharashtra, India', lat: '18.5074', lon: '73.8077' }
        ])) as typeof fetch
    });
    assert.equal(osmOk.ok, true);
    if (osmOk.ok) {
      assert.equal(osmOk.candidates[0].latitude, 18.5074);
      assert.equal(osmOk.candidates[0].longitude, 73.8077);
    }

    const osmFail = await geocodeAddressWithOsm({
      query: 'Nowhere',
      fetchImpl: (async () => makeJsonResponse(200, [])) as typeof fetch
    });
    assert.equal(osmFail.ok, false);

    passed.push('2-buyer-location-saved-addresses-gps-fallback-coverage-notice');
  }

  // 3. Storefront listing retrieval & Unavailable / Closed store handling
  {
    const openRes = await fetchPublicStoreListings({
      apiUrl: 'http://localhost:5000',
      storeId: 'store-open-1',
      category: 'GROCERY',
      q: 'rice',
      limit: 12,
      offset: 0,
      fetchImpl: (async (input: RequestInfo | URL) => {
        assert.equal(
          String(input),
          'http://localhost:5000/api/v1/catalogue/stores/store-open-1/listings?category=GROCERY&q=rice&limit=12&offset=0'
        );
        return makeJsonResponse(200, {
          success: true,
          store: {
            id: 'store-open-1',
            business_name: 'Annapurna Supermart',
            category: 'Grocery',
            address: 'Lane 5, Koregaon Park',
            pincode: '411001',
            is_open: true,
            eligible: true,
            unavailable_reason: null
          },
          totalCount: 1,
          listings: [
            {
              id: 'lst-rice',
              title: 'Indrayani Basmati Blend',
              description_override: 'Aged 12 months',
              price: 165,
              images: [],
              is_available: true,
              created_at: '2026-11-27T08:00:00Z',
              catalogue_product_id: 'g-rice',
              catalogue_variant_id: 'v-1kg',
              store_specific_product_id: null,
              store_specific_variant_id: null,
              product_name: 'Indrayani Rice',
              global_name: 'Indrayani Rice',
              store_product_name: null,
              brand: 'Sahyadri',
              category: 'GROCERY',
              variant_name: '1 kg',
              product_description: 'Aromatic rice',
              attributes: { unit: 'KG', vegetarian: true },
              product_images: []
            }
          ]
        });
      }) as typeof fetch
    });

    assert.equal(openRes.ok, true);
    assert.equal(openRes.data?.store?.eligible, true);
    assert.equal(openRes.data?.listings.length, 1);

    const closedRes = await fetchPublicStoreListings({
      apiUrl: 'http://localhost:5000',
      storeId: 'store-closed-1',
      fetchImpl: (async () =>
        makeJsonResponse(200, {
          success: true,
          store: {
            id: 'store-closed-1',
            business_name: 'Night Owl Kirana',
            category: 'Grocery',
            address: 'Karve Nagar',
            pincode: '411052',
            is_open: false,
            eligible: false,
            unavailable_reason: 'STORE_CLOSED'
          },
          totalCount: 0,
          listings: []
        })) as typeof fetch
    });

    assert.equal(closedRes.ok, true);
    assert.equal(closedRes.data?.store?.eligible, false);
    assert.equal(closedRes.data?.store?.unavailable_reason, 'STORE_CLOSED');
    assert.equal(closedRes.data?.listings.length, 0);

    passed.push('3-storefront-listings-and-closed-store-handling');
  }

  // 4. Global product details + Store-specific product details & Variant grouping
  {
    const globalRes = await fetchPublicGlobalProductDetail({
      apiUrl: 'http://localhost:5000',
      productId: 'g-milk',
      fetchImpl: (async (input: RequestInfo | URL) => {
        assert.equal(String(input), 'http://localhost:5000/api/v1/catalogue/products/g-milk');
        return makeJsonResponse(200, {
          success: true,
          product: {
            id: 'g-milk',
            name: 'Desi A2 Gir Cow Milk',
            brand: 'Gokul',
            category: 'DAIRY',
            description: 'Pasteurized farm milk',
            barcode: '890123456',
            attributes: { unit: 'ML', vegetarian: true },
            created_at: '2026-11-27T08:00:00Z',
            variants: [
              { id: 'v-500', name: '500 ml', barcode: null, attributes: { unit: 'ML' } },
              { id: 'v-1l', name: '1 L', barcode: null, attributes: { unit: 'L' } }
            ]
          }
        });
      }) as typeof fetch
    });
    assert.equal(globalRes.ok, true);
    assert.equal(globalRes.data?.product.variants.length, 2);

    const storeListings: PublicStoreListing[] = [
      {
        id: 'sp-l1',
        title: 'Store Besan Ladoo 250g',
        description_override: 'Pure ghee',
        price: 140,
        images: [],
        is_available: true,
        created_at: '2026-11-27T08:00:00Z',
        catalogue_product_id: null,
        catalogue_variant_id: null,
        store_specific_product_id: 'sp-ladoo',
        store_specific_variant_id: 'sv-250',
        product_name: 'Homemade Besan Ladoo',
        global_name: null,
        store_product_name: 'Homemade Besan Ladoo',
        brand: null,
        category: 'PANTRY',
        variant_name: '250 g Box',
        product_description: 'Made daily in store kitchen',
        attributes: { unit: 'G', vegetarian: true }
      },
      {
        id: 'sp-l2',
        title: 'Store Besan Ladoo 500g',
        description_override: 'Pure ghee',
        price: 265,
        images: [],
        is_available: true,
        created_at: '2026-11-27T08:00:00Z',
        catalogue_product_id: null,
        catalogue_variant_id: null,
        store_specific_product_id: 'sp-ladoo',
        store_specific_variant_id: 'sv-500',
        product_name: 'Homemade Besan Ladoo',
        global_name: null,
        store_product_name: 'Homemade Besan Ladoo',
        brand: null,
        category: 'PANTRY',
        variant_name: '500 g Box',
        product_description: 'Made daily in store kitchen',
        attributes: { unit: 'G', vegetarian: true }
      },
      {
        id: 'other-global',
        title: 'Global Biscuit Pack',
        description_override: null,
        price: 20,
        images: [],
        is_available: true,
        created_at: '2026-11-27T08:00:00Z',
        catalogue_product_id: 'g-biscuit',
        catalogue_variant_id: null,
        store_specific_product_id: null,
        store_specific_variant_id: null,
        product_name: 'Global Biscuit',
        global_name: 'Global Biscuit',
        store_product_name: null,
        brand: 'Parle',
        category: 'GROCERY',
        variant_name: null
      }
    ];

    assert.equal(resolveListingSourceType(storeListings[0]), 'STORE_SPECIFIC');
    assert.equal(resolveListingSourceType(storeListings[2]), 'GLOBAL');

    const grouped = groupStoreSpecificProductListings(storeListings, storeListings[0]);
    assert.equal(grouped.length, 2);
    assert.deepEqual(
      grouped.map((g) => g.store_specific_variant_id),
      ['sv-250', 'sv-500']
    );

    const formattedAttrs = formatAttributeEntries(storeListings[0].attributes);
    assert.deepEqual(formattedAttrs, [
      { key: 'unit', label: 'Unit', value: 'G' },
      { key: 'vegetarian', label: 'Vegetarian', value: 'Yes' }
    ]);

    passed.push('4-global-and-store-specific-details-and-variants');
  }

  // 5. Cross-store price comparison: identical global variant only, independent store prices, never store-specific
  {
    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/v1/catalogue/stores?')) {
        return makeJsonResponse(200, {
          success: true,
          totalCount: 2,
          limit: 24,
          offset: 0,
          stores: [
            {
              id: 's1',
              business_name: 'Alpha Fresh',
              category: 'Grocery',
              address: 'Kothrud',
              pincode: '411038',
              latitude: null,
              longitude: null,
              is_open: true,
              rating: null,
              active_listing_count: 3,
              min_price: 58,
              max_price: 120,
              matched_categories: ['DAIRY'],
              sample_listings: []
            },
            {
              id: 's2',
              business_name: 'Beta Mart',
              category: 'Grocery',
              address: 'Baner',
              pincode: '411045',
              latitude: null,
              longitude: null,
              is_open: true,
              rating: null,
              active_listing_count: 2,
              min_price: 54,
              max_price: 110,
              matched_categories: ['DAIRY'],
              sample_listings: []
            }
          ]
        });
      }
      if (url.includes('/stores/s1/listings')) {
        return makeJsonResponse(200, {
          success: true,
          listings: [
            {
              id: 'l-s1-500',
              title: 'Alpha Cow Milk 500ml',
              price: 58,
              is_available: true,
              catalogue_product_id: 'g-milk',
              catalogue_variant_id: 'v-500',
              store_specific_product_id: null,
              store_specific_variant_id: null,
              variant_name: '500 ml'
            },
            {
              id: 'l-s1-1l',
              title: 'Alpha Cow Milk 1L',
              price: 110,
              is_available: true,
              catalogue_product_id: 'g-milk',
              catalogue_variant_id: 'v-1l',
              store_specific_product_id: null,
              store_specific_variant_id: null,
              variant_name: '1 L'
            }
          ]
        });
      }
      return makeJsonResponse(200, {
        success: true,
        listings: [
          {
            id: 'l-s2-500',
            title: 'Beta Cow Milk 500ml',
            price: 54,
            is_available: true,
            catalogue_product_id: 'g-milk',
            catalogue_variant_id: 'v-500',
            store_specific_product_id: null,
            store_specific_variant_id: null,
            variant_name: '500 ml'
          },
          {
            // Store-specific product with similar name must NEVER be matched!
            id: 'l-s2-local',
            title: 'Beta Cow Milk 500ml (Local)',
            price: 49,
            is_available: true,
            catalogue_product_id: null,
            catalogue_variant_id: null,
            store_specific_product_id: 'sp-milk',
            store_specific_variant_id: null,
            variant_name: null
          }
        ]
      });
    }) as typeof fetch;

    const cmp = await fetchCrossStoreGlobalPriceComparison({
      apiUrl: 'http://localhost:5000',
      catalogueProductId: 'g-milk',
      catalogueVariantId: 'v-500',
      fetchImpl: mockFetch
    });

    assert.equal(cmp.ok, true);
    assert.equal(cmp.data?.offers.length, 2);
    assert.deepEqual(
      cmp.data?.offers.map((o) => ({ storeId: o.storeId, price: o.price, variant: o.catalogueVariantId })),
      [
        { storeId: 's2', price: 54, variant: 'v-500' },
        { storeId: 's1', price: 58, variant: 'v-500' }
      ]
    );
    assert.equal(cmp.data?.offers.every((o) => o.deliveryEligibilityVerified === false), true);
    passed.push('5-cross-store-variant-price-comparison-isolation');
  }

  // 6. API error & Buyer session expiry handling
  {
    const err500 = await fetchPublicEligibleStores({
      apiUrl: 'http://localhost:5000',
      fetchImpl: (async () => makeJsonResponse(500, { error: 'PG pool busy' })) as typeof fetch
    });
    assert.equal(err500.ok, false);
    assert.equal(err500.status, 500);
    assert.equal(err500.error, 'PG pool busy');

    const netErr = await fetchPublicGlobalProductDetail({
      apiUrl: 'http://localhost:5000',
      productId: 'g-1',
      fetchImpl: (async () => {
        throw new Error('ECONNRESET');
      }) as typeof fetch
    });
    assert.equal(netErr.ok, false);
    assert.equal(netErr.status, 0);

    // Authenticated session expiry still clears buyer token cleanly via buyerSession.ts
    const storage = new MemoryStorage();
    saveBuyerAccessToken('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJiMSJ9.sig', storage);
    const expired = await hydrateBuyerSession({
      apiUrl: 'http://localhost:5000',
      storage,
      fetchImpl: (async () => makeJsonResponse(401, { error: 'JWT expired' })) as typeof fetch
    });
    assert.equal(expired.status, 'unauthenticated');
    assert.equal(expired.token, null);

    assert.equal(BUYER_GROCERY_CATEGORIES.length, 7);
    assert.equal(
      BUYER_GROCERY_CATEGORIES.some((c) => c.value === 'FRESH_PRODUCE' || c.value === 'SNACKS'),
      false
    );
    assert.equal(formatGroceryCategoryLabel('DAIRY'), 'Dairy & Refrigerated');
    assert.equal(formatInrPrice(125), '₹125');

    passed.push('6-api-errors-and-session-expiry');
  }

  // 7. Static scope, security & public browsing guardrail audit
  {
    const root = path.resolve(__dirname, '..', '..');
    const buyerFiles = [
      'apps/buyer-web/src/utils/buyerLocation.ts',
      'apps/buyer-web/src/utils/buyerCatalogue.ts',
      'apps/buyer-web/src/components/grocery/BuyerLocationBar.tsx',
      'apps/buyer-web/src/components/grocery/BuyerMarketplaceShell.tsx',
      'apps/buyer-web/src/components/grocery/BuyerProductComparisonPanel.tsx',
      'apps/buyer-web/src/pages/index.tsx',
      'apps/buyer-web/src/pages/stores/[storeId].tsx',
      'apps/buyer-web/src/pages/stores/[storeId]/products/[listingId].tsx',
      'apps/buyer-web/src/pages/products/[productId].tsx'
    ];

    for (const rel of buyerFiles) {
      const src = fs.readFileSync(path.join(root, rel), 'utf8');
      assert.equal(src.includes('INDIAN_CATALOG'), false, `${rel} must not use INDIAN_CATALOG`);
      assert.equal(src.includes('inventory_items'), false, `${rel} must not use inventory_items`);
      assert.equal(src.includes('streetverse_admin_token'), false, `${rel} must not touch admin token`);
      assert.equal(src.includes('streetverse_seller_token'), false, `${rel} must not touch seller token`);
      assert.equal(src.includes('Add to Tray'), false, `${rel} must not render deferred Cart/Tray actions`);
      assert.equal(src.includes('Checkout with Direct UPI'), false, `${rel} must not render deferred Checkout`);
      assert.equal(/\bstockQuantity\b|\binventoryCount\b/.test(src), false, `${rel} must not invent stock counts`);
    }

    const indexSrc = fs.readFileSync(path.join(root, 'apps/buyer-web/src/pages/index.tsx'), 'utf8');
    assert.equal(indexSrc.includes('hydrateBuyerSession'), true);
    assert.equal(indexSrc.includes('buildBuyerAuthHeaders'), true);
    assert.equal(indexSrc.includes('BuyerLocationBar'), true);

    passed.push('7-static-scope-and-security-audit');
  }

  console.log(`PASS p2-1b3-buyer-grocery-ui (${passed.length}/7 test groups)`);
  for (const label of passed) {
    console.log(` - ${label}`);
  }
}

runTests().catch((err) => {
  console.error('FAIL p2-1b3-buyer-grocery-ui:', err);
  process.exitCode = 1;
});
