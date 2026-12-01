import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  fetchCrossStoreGlobalPriceComparison,
  fetchPublicEligibleStores,
  fetchPublicStoreListings,
  resolveBuyerAvailabilityMeta
} from '../../apps/buyer-web/src/utils/buyerCatalogue';

function makeJsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  } as Response;
}

async function runTests(): Promise<void> {
  const passed: string[] = [];

  // 1. Authoritative availability mapping & never inferring AVAILABLE from is_available alone
  {
    const avail = resolveBuyerAvailabilityMeta({ availabilityStatus: 'AVAILABLE', isAvailable: true });
    assert.equal(avail.code, 'AVAILABLE');
    assert.equal(avail.label, 'Available online');

    const oos = resolveBuyerAvailabilityMeta({ availabilityStatus: 'OUT_OF_STOCK', isAvailable: true });
    assert.equal(oos.code, 'OUT_OF_STOCK');
    assert.equal(oos.label, 'Out of stock');

    const notTracked = resolveBuyerAvailabilityMeta({ availabilityStatus: 'NOT_TRACKED', isAvailable: true });
    assert.equal(notTracked.code, 'NOT_TRACKED');
    assert.equal(notTracked.label, 'Availability not confirmed');

    // Never infer AVAILABLE when server omitted availability_status
    const omitted = resolveBuyerAvailabilityMeta({ availabilityStatus: null, isAvailable: true });
    assert.equal(omitted.code, 'NOT_TRACKED');
    assert.equal(omitted.label, 'Availability not confirmed');

    const unavailByFlag = resolveBuyerAvailabilityMeta({ availabilityStatus: 'AVAILABLE', isAvailable: false });
    assert.equal(unavailByFlag.code, 'LISTING_UNAVAILABLE');
    assert.equal(unavailByFlag.label, 'Listing unavailable');

    const closed = resolveBuyerAvailabilityMeta({
      availabilityStatus: 'AVAILABLE',
      isAvailable: true,
      storeUnavailableReason: 'STORE_CLOSED'
    });
    assert.equal(closed.code, 'STORE_CLOSED');
    assert.equal(closed.label, 'Store currently closed');

    const notListed = resolveBuyerAvailabilityMeta({ notListed: true });
    assert.equal(notListed.code, 'NOT_LISTED');
    assert.equal(notListed.label, 'Variant not offered by this store');

    passed.push('buyer-availability-status-mapping');
  }

  // 2. Store-scoped read parsing & cross-store global variant availability isolation
  {
    const storesRes = await fetchPublicEligibleStores({
      apiUrl: 'http://localhost:5000',
      fetchImpl: (async () =>
        makeJsonResponse(200, {
          success: true,
          totalCount: 1,
          limit: 9,
          offset: 0,
          stores: [
            {
              id: 's1',
              business_name: 'Alpha Fresh',
              category: 'GROCERY',
              address: 'MG Road',
              pincode: '560001',
              latitude: 12.97,
              longitude: 77.59,
              is_open: true,
              rating: 4.7,
              active_listing_count: 3,
              available_listing_count: 2,
              min_price: 30,
              max_price: 120,
              matched_categories: ['DAIRY'],
              sample_listings: [
                {
                  id: 'l1',
                  title: 'Milk 500ml',
                  price: 32,
                  is_available: true,
                  availability_status: 'AVAILABLE',
                  category: 'DAIRY',
                  catalogue_product_id: 'g-milk',
                  catalogue_variant_id: 'v-500',
                  store_specific_product_id: null,
                  variant_name: '500 ml'
                }
              ]
            }
          ]
        })) as typeof fetch
    });
    assert.equal(storesRes.ok, true);
    assert.equal(storesRes.data?.stores[0].available_listing_count, 2);
    assert.equal(storesRes.data?.stores[0].sample_listings[0].availability_status, 'AVAILABLE');

    const storeListingsRes = await fetchPublicStoreListings({
      apiUrl: 'http://localhost:5000',
      storeId: 's1',
      fetchImpl: (async () =>
        makeJsonResponse(200, {
          success: true,
          store: {
            id: 's1',
            business_name: 'Alpha Fresh',
            category: 'GROCERY',
            address: 'MG Road',
            pincode: '560001',
            is_open: true,
            eligible: true,
            unavailable_reason: null
          },
          totalCount: 4,
          limit: 12,
          offset: 0,
          listings: [
            {
              id: 'l1',
              title: 'Milk 500ml',
              price: 32,
              is_available: true,
              availability_status: 'AVAILABLE',
              category: 'DAIRY',
              catalogue_product_id: 'g-milk',
              catalogue_variant_id: 'v-500',
              store_specific_product_id: null,
              store_specific_variant_id: null,
              product_name: 'Fresh Milk',
              global_name: 'Fresh Milk',
              store_product_name: null,
              brand: 'Nandini',
              variant_name: '500 ml',
              images: []
            },
            {
              id: 'l2',
              title: 'Milk 1L',
              price: 62,
              is_available: true,
              availability_status: 'OUT_OF_STOCK',
              category: 'DAIRY',
              catalogue_product_id: 'g-milk',
              catalogue_variant_id: 'v-1l',
              store_specific_product_id: null,
              store_specific_variant_id: null,
              product_name: 'Fresh Milk',
              global_name: 'Fresh Milk',
              store_product_name: null,
              brand: 'Nandini',
              variant_name: '1 L',
              images: []
            }
          ]
        })) as typeof fetch
    });
    assert.equal(storeListingsRes.ok, true);
    assert.equal(storeListingsRes.data?.listings[0].availability_status, 'AVAILABLE');
    assert.equal(storeListingsRes.data?.listings[1].availability_status, 'OUT_OF_STOCK');

    // Cross-store comparison keeps exact variant + independent availabilityStatus & ignores store-specific match
    const cmpRes = await fetchCrossStoreGlobalPriceComparison({
      apiUrl: 'http://localhost:5000',
      catalogueProductId: 'g-milk',
      catalogueVariantId: 'v-1l',
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/catalogue/stores?')) {
          return makeJsonResponse(200, {
            success: true,
            totalCount: 2,
            limit: 24,
            offset: 0,
            stores: [
              { id: 's1', business_name: 'Alpha Fresh', address: 'MG Road', pincode: '560001' },
              { id: 's2', business_name: 'Beta Mart', address: 'HSR', pincode: '560102' }
            ]
          });
        }
        if (url.includes('/stores/s1/listings')) {
          return makeJsonResponse(200, {
            success: true,
            listings: [
              {
                id: 'l1-500',
                title: 'Alpha Milk 500ml',
                price: 32,
                is_available: true,
                availability_status: 'AVAILABLE',
                catalogue_product_id: 'g-milk',
                catalogue_variant_id: 'v-500',
                store_specific_product_id: null
              },
              {
                id: 'l1-1l',
                title: 'Alpha Milk 1L',
                price: 62,
                is_available: true,
                availability_status: 'OUT_OF_STOCK',
                catalogue_product_id: 'g-milk',
                catalogue_variant_id: 'v-1l',
                store_specific_product_id: null
              }
            ]
          });
        }
        return makeJsonResponse(200, {
          success: true,
          listings: [
            {
              id: 'l2-1l',
              title: 'Beta Milk 1L',
              price: 59,
              is_available: true,
              availability_status: 'AVAILABLE',
              catalogue_product_id: 'g-milk',
              catalogue_variant_id: 'v-1l',
              store_specific_product_id: null
            },
            {
              // Store-specific product with identical name must never appear in global variant comparison
              id: 'l2-sp',
              title: 'Beta Milk 1L Local',
              price: 49,
              is_available: true,
              availability_status: 'AVAILABLE',
              catalogue_product_id: null,
              catalogue_variant_id: null,
              store_specific_product_id: 'sp-milk-1l'
            }
          ]
        });
      }) as typeof fetch
    });

    assert.equal(cmpRes.ok, true);
    assert.deepEqual(
      cmpRes.data?.offers.map((o) => ({
        storeId: o.storeId,
        price: o.price,
        status: o.availabilityStatus,
        verified: o.deliveryEligibilityVerified
      })),
      [
        { storeId: 's2', price: 59, status: 'AVAILABLE', verified: false },
        { storeId: 's1', price: 62, status: 'OUT_OF_STOCK', verified: false }
      ]
    );

    passed.push('cross-store-variant-availability-and-name-isolation');
  }

  // 3. Static UI privacy, snapshot disclosures, and strict scope boundary audit
  {
    const root = path.resolve(__dirname, '..', '..');
    const files = [
      'apps/buyer-web/src/utils/buyerCatalogue.ts',
      'apps/buyer-web/src/components/grocery/BuyerProductComparisonPanel.tsx',
      'apps/buyer-web/src/pages/index.tsx',
      'apps/buyer-web/src/pages/stores/[storeId].tsx',
      'apps/buyer-web/src/pages/stores/[storeId]/products/[listingId].tsx',
      'apps/buyer-web/src/pages/products/[productId].tsx'
    ];
    for (const rel of files) {
      const src = fs.readFileSync(path.join(root, rel), 'utf8');
      for (const forbidden of [
        'allocated_quantity',
        'reserved_quantity',
        'available_quantity',
        'stockQuantity',
        'inventoryCount',
        'Reserve Stock',
        'Place Order'
      ]) {
        assert.equal(src.includes(forbidden), false, `${rel} must not contain "${forbidden}"`);
      }
    }

    const detailSrc = fs.readFileSync(
      path.join(root, 'apps/buyer-web/src/pages/stores/[storeId]/products/[listingId].tsx'),
      'utf8'
    );
    assert(detailSrc.includes('Informational Snapshot Only'));
    assert(detailSrc.includes('not reserved before checkout'));

    const globalSrc = fs.readFileSync(
      path.join(root, 'apps/buyer-web/src/pages/products/[productId].tsx'),
      'utf8'
    );
    assert(globalSrc.includes('Global catalogue specifications do not hold stock levels'));

    passed.push('static-privacy-and-snapshot-boundary-audit');
  }

  console.log(`PASS p2-2c-buyer-availability (${passed.length}/3 unit groups)`);
  for (const name of passed) {
    console.log(` - ${name}`);
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
