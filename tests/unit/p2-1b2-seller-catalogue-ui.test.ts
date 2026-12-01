import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  computeStoreCatalogueOverview,
  createSellerStoreListing,
  createSellerStoreProduct,
  createSellerStoreProductVariant,
  fetchGlobalCatalogueProductDetail,
  fetchSellerStoreListings,
  fetchSellerStoreProductDetail,
  fetchSellerStoreProducts,
  fetchSellerStoreProductVariants,
  resolveStoreCatalogueEligibilityBanner,
  searchGlobalCatalogueProducts,
  updateSellerStoreListing,
  updateSellerStoreProduct,
  updateSellerStoreProductVariant,
  type StoreProductListing,
  type StoreSpecificProduct,
} from '../../apps/seller-web/src/utils/sellerCatalogue';
import {
  SELLER_SELECTED_STORE_STORAGE_KEY,
  SELLER_TOKEN_STORAGE_KEY,
  switchSelectedSellerStore,
  type AuthorizedSellerStore,
  type SellerPermission,
  type SessionStorageLike,
} from '../../apps/seller-web/src/utils/sellerSession';

const TEST_SELLER_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzZWxsZXItdGVzdCJ9.sig123456';

function makeStore(overrides: Partial<AuthorizedSellerStore> = {}): AuthorizedSellerStore {
  return {
    id: 'store-alpha',
    businessName: 'Fresh Basket Alpha',
    category: 'FOOD_GROCERY',
    upiVpa: 'fresh@upi',
    address: '12 MG Road, Bengaluru',
    pincode: '560001',
    isOpen: true,
    membershipId: 'mem-alpha',
    role: 'OWNER',
    membershipStatus: 'ACTIVE',
    permissions: [
      'STORE_SETTINGS_WRITE',
      'STAFF_MANAGE',
      'KYC_MANAGE',
      'INVENTORY_READ',
      'INVENTORY_WRITE',
      'PRICE_WRITE',
      'ORDER_MANAGE',
    ],
    ...overrides,
  };
}

function makeJsonResponse(status: number, payload: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as Response;
}

class MemoryStorage implements SessionStorageLike {
  private readonly store = new Map<string, string>();
  getItem(key: string): string | null {
    return this.store.has(key) ? this.store.get(key)! : null;
  }
  removeItem(key: string): void {
    this.store.delete(key);
  }
  setItem(key: string, value: string): void {
    this.store.set(key, String(value));
  }
}

async function runTests(): Promise<void> {
  const passed: string[] = [];

  // 1. Seller auth & permission guards
  {
    const ownerStore = makeStore();
    const readOnlyStore = makeStore({
      id: 'store-readonly',
      businessName: 'Read Only Store',
      role: 'STAFF',
      permissions: ['INVENTORY_READ'],
    });
    const noInventoryStore = makeStore({
      id: 'store-no-inv',
      businessName: 'No Inventory Store',
      role: 'STAFF',
      permissions: ['ORDER_MANAGE'] as SellerPermission[],
    });

    const missingJwt = await fetchSellerStoreListings({
      apiUrl: 'http://localhost:4000',
      token: null,
      activeStore: ownerStore,
    });
    assert.equal(missingJwt.ok, false);
    assert.equal(missingJwt.status, 401);
    assert.equal(missingJwt.authExpired, true);

    const missingStore = await fetchSellerStoreListings({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: null,
    });
    assert.equal(missingStore.ok, false);
    assert.equal(missingStore.status, 400);
    assert.equal(missingStore.code, 'STORE_REQUIRED');

    const missingReadPerm = await fetchSellerStoreProducts({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: noInventoryStore,
    });
    assert.equal(missingReadPerm.ok, false);
    assert.equal(missingReadPerm.status, 403);
    assert.equal(missingReadPerm.forbidden, true);

    const readOnlyWriteBlocked = await createSellerStoreListing({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: readOnlyStore,
      title: 'Organic Apples',
      price: 120,
      catalogueProductId: 'cat-1',
    });
    assert.equal(readOnlyWriteBlocked.ok, false);
    assert.equal(readOnlyWriteBlocked.status, 403);
    assert.equal(readOnlyWriteBlocked.forbidden, true);

    passed.push('seller-auth-and-permission-guards');
  }

  // 2. Store switching scopes API endpoints cleanly & updates selected store storage
  {
    const storage = new MemoryStorage();
    const storeA = makeStore({ id: 'store-a', businessName: 'Store A' });
    const storeB = makeStore({ id: 'store-b', businessName: 'Store B' });
    storage.setItem(SELLER_TOKEN_STORAGE_KEY, TEST_SELLER_JWT);
    storage.setItem(SELLER_SELECTED_STORE_STORAGE_KEY, 'store-a');

    const nextActive = switchSelectedSellerStore([storeA, storeB], 'store-b', storage);
    assert.equal(nextActive?.id, 'store-b');
    assert.equal(storage.getItem(SELLER_SELECTED_STORE_STORAGE_KEY), 'store-b');

    const seenUrls: string[] = [];
    const seenAuthHeaders: string[] = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seenUrls.push(String(input));
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenAuthHeaders.push(headers.Authorization ?? '');
      return makeJsonResponse(200, { success: true, listings: [], products: [] });
    }) as typeof fetch;

    await fetchSellerStoreListings({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: storeA,
      fetchImpl: mockFetch,
    });
    await fetchSellerStoreProducts({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: nextActive,
      fetchImpl: mockFetch,
    });

    assert.equal(seenUrls[0], 'http://localhost:4000/api/v1/seller/stores/store-a/catalogue/listings');
    assert.equal(seenUrls[1], 'http://localhost:4000/api/v1/seller/stores/store-b/catalogue/products');
    assert.deepEqual(seenAuthHeaders, [`Bearer ${TEST_SELLER_JWT}`, `Bearer ${TEST_SELLER_JWT}`]);

    passed.push('store-switching-isolation-and-scoping');
  }

  // 3. Server-derived eligibility banner rules
  {
    const openApproved = resolveStoreCatalogueEligibilityBanner({
      activeStore: makeStore({ isOpen: true }),
      onboardingStatus: 'APPROVED',
    });
    assert.equal(openApproved.tone, 'success');
    assert.equal(openApproved.isPubliclyEligible, true);

    const closedApproved = resolveStoreCatalogueEligibilityBanner({
      activeStore: makeStore({ isOpen: false }),
      onboardingStatus: 'APPROVED',
    });
    assert.equal(closedApproved.tone, 'warning');
    assert.equal(closedApproved.isPubliclyEligible, false);

    const suspended = resolveStoreCatalogueEligibilityBanner({
      activeStore: makeStore({ isOpen: true }),
      onboardingStatus: 'SUSPENDED',
    });
    assert.equal(suspended.tone, 'error');
    assert.equal(suspended.isPubliclyEligible, false);

    const reverification = resolveStoreCatalogueEligibilityBanner({
      activeStore: makeStore({ isOpen: true }),
      onboardingStatus: 'REVERIFICATION_REQUIRED',
    });
    assert.equal(reverification.tone, 'warning');
    assert.equal(reverification.isPubliclyEligible, false);

    const pendingSubmission = resolveStoreCatalogueEligibilityBanner({
      activeStore: makeStore({ isOpen: true }),
      onboardingStatus: 'PENDING_SUBMISSION',
    });
    assert.equal(pendingSubmission.tone, 'info');
    assert.equal(pendingSubmission.isPubliclyEligible, false);

    const staffStoreOpen = resolveStoreCatalogueEligibilityBanner({
      activeStore: makeStore({ role: 'STAFF', isOpen: true }),
      onboardingStatus: null,
    });
    assert.equal(staffStoreOpen.tone, 'info');
    assert.equal(staffStoreOpen.isPubliclyEligible, false);

    passed.push('eligibility-banner-server-derived');
  }

  // 4. Global catalogue search & detail read APIs
  {
    const captured: string[] = [];
    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      captured.push(url);
      if (url.includes('/api/v1/catalogue/products?')) {
        return makeJsonResponse(200, {
          success: true,
          products: [
            {
              id: 'global-1',
              name: 'Aashirvaad Atta',
              category: 'FOOD_GROCERY',
              brand: 'ITC',
              description: 'Whole wheat flour',
              barcode: null,
              attributes: { shelfLife: '90 days', storageType: 'AMBIENT' },
              created_at: '2026-11-27T10:00:00.000Z',
              variants: [],
            },
          ],
        });
      }
      return makeJsonResponse(200, {
        success: true,
        product: {
          id: 'global-1',
          name: 'Aashirvaad Atta',
          category: 'FOOD_GROCERY',
          brand: 'ITC',
          description: 'Whole wheat flour',
          barcode: null,
          attributes: { shelfLife: '90 days', storageType: 'AMBIENT' },
          created_at: '2026-11-27T10:00:00.000Z',
          variants: [
            {
              id: 'gvar-1',
              name: '5 kg',
              barcode: '8901725101015',
              attributes: { packSize: '5 kg' },
            },
          ],
        },
      });
    }) as typeof fetch;

    const searchRes = await searchGlobalCatalogueProducts({
      apiUrl: 'http://localhost:4000',
      q: 'atta',
      category: 'FOOD_GROCERY',
      fetchImpl: mockFetch,
    });
    assert.equal(searchRes.ok, true);
    assert.equal(searchRes.data?.products.length, 1);
    assert.equal(
      captured[0],
      'http://localhost:4000/api/v1/catalogue/products?q=atta&category=FOOD_GROCERY',
    );

    const detailRes = await fetchGlobalCatalogueProductDetail({
      apiUrl: 'http://localhost:4000',
      productId: 'global-1',
      fetchImpl: mockFetch,
    });
    assert.equal(detailRes.ok, true);
    assert.equal(detailRes.data?.product.variants[0]?.id, 'gvar-1');
    assert.equal(captured[1], 'http://localhost:4000/api/v1/catalogue/products/global-1');

    passed.push('global-catalogue-search-and-detail');
  }

  // 5. Create, update, availability toggle, and soft-archive Store Listings + 409 conflict
  {
    const store = makeStore();
    const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ url, method, body });

      if (method === 'POST' && body.catalogueVariantId === 'dup-var') {
        return makeJsonResponse(409, {
          error: 'An active store listing already exists for this product/variant.',
          code: 'DUPLICATE_STORE_LISTING',
        });
      }

      return makeJsonResponse(method === 'POST' ? 201 : 200, {
        success: true,
        listing: {
          id: 'lst-1',
          merchant_id: store.id,
          catalogue_product_id: 'global-1',
          catalogue_variant_id: 'gvar-1',
          store_specific_product_id: null,
          store_specific_variant_id: null,
          title: (body.title as string) ?? 'Aashirvaad Atta 5 kg',
          price: typeof body.price === 'number' ? body.price : 299,
          description_override: (body.descriptionOverride as string | null) ?? null,
          images: (body.images as string[]) ?? [],
          is_available: typeof body.isAvailable === 'boolean' ? body.isAvailable : true,
          status: body.archive === true ? 'ARCHIVED' : 'ACTIVE',
          created_at: '2026-11-27T11:00:00.000Z',
          updated_at: '2026-11-27T12:00:00.000Z',
        },
      });
    }) as typeof fetch;

    const createRes = await createSellerStoreListing({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: store,
      title: 'Aashirvaad Atta 5 kg',
      price: 299,
      catalogueProductId: 'global-1',
      catalogueVariantId: 'gvar-1',
      descriptionOverride: 'Fresh stock from mill',
      images: ['https://cdn.example.com/store-atta.jpg'],
      isAvailable: true,
      fetchImpl: mockFetch,
    });
    assert.equal(createRes.ok, true);
    assert.equal(createRes.data?.listing.price, 299);
    assert.equal(calls[0].method, 'POST');
    assert.equal(
      calls[0].url,
      'http://localhost:4000/api/v1/seller/stores/store-alpha/catalogue/listings',
    );

    const dupRes = await createSellerStoreListing({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: store,
      title: 'Duplicate Atta',
      price: 305,
      catalogueProductId: 'global-1',
      catalogueVariantId: 'dup-var',
      fetchImpl: mockFetch,
    });
    assert.equal(dupRes.ok, false);
    assert.equal(dupRes.status, 409);
    assert.equal(dupRes.code, 'DUPLICATE_STORE_LISTING');

    const patchRes = await updateSellerStoreListing({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: store,
      listingId: 'lst-1',
      price: 285,
      isAvailable: false,
      descriptionOverride: 'Weekend offer',
      fetchImpl: mockFetch,
    });
    assert.equal(patchRes.ok, true);
    assert.equal(patchRes.data?.listing.is_available, false);
    assert.equal(calls[2].method, 'PATCH');
    assert.equal(
      calls[2].url,
      'http://localhost:4000/api/v1/seller/stores/store-alpha/catalogue/listings/lst-1',
    );

    const archiveRes = await updateSellerStoreListing({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: store,
      listingId: 'lst-1',
      archive: true,
      fetchImpl: mockFetch,
    });
    assert.equal(archiveRes.ok, true);
    assert.equal(archiveRes.data?.listing.status, 'ARCHIVED');
    assert.equal(calls[3].body.archive, true);

    passed.push('store-listings-crud-duplicate-and-archive');
  }

  // 6. Store-specific product & variant CRUD + soft archive + attribute validation error
  {
    const store = makeStore();
    const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ url, method, body });

      if (method === 'POST' && url.endsWith('/catalogue/products') && body.name === 'BadProduct') {
        return makeJsonResponse(400, {
          error: 'Category attributes validation failed: shelfLife is required.',
          code: 'INVALID_CATALOGUE_ATTRIBUTES',
        });
      }

      if (url.includes('/variants')) {
        return makeJsonResponse(method === 'POST' ? 201 : 200, {
          success: true,
          variants:
            method === 'GET'
              ? [
                  {
                    id: 'svar-1',
                    store_product_id: 'sprod-1',
                    name: '500 g',
                    barcode: null,
                    status: 'ACTIVE',
                    attributes: {},
                    created_at: '2026-11-27T11:00:00.000Z',
                  },
                ]
              : undefined,
          variant:
            method !== 'GET'
              ? {
                  id: 'svar-1',
                  store_product_id: 'sprod-1',
                  name: (body.name as string) ?? '500 ml',
                  barcode: null,
                  attributes: (body.attributes as Record<string, unknown>) ?? { unit: '500 ml' },
                  status: body.archive === true ? 'ARCHIVED' : 'ACTIVE',
                  created_at: '2026-11-27T11:00:00.000Z',
                }
              : undefined,
        });
      }

      return makeJsonResponse(method === 'POST' ? 201 : 200, {
        success: true,
        product: {
          id: 'sprod-1',
          merchant_id: store.id,
          name: (body.name as string) ?? 'House Paneer',
          category: (body.category as string) ?? 'DAIRY_EGGS',
          description: (body.description as string | null) ?? 'Daily fresh paneer',
          barcode: null,
          attributes: (body.attributes as Record<string, unknown>) ?? { storageType: 'REFRIGERATED' },
          images: [],
          status: body.archive === true ? 'ARCHIVED' : 'ACTIVE',
          created_at: '2026-11-27T11:00:00.000Z',
          updated_at: '2026-11-27T12:00:00.000Z',
          variants: [],
        },
      });
    }) as typeof fetch;

    const badAttr = await createSellerStoreProduct({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: store,
      name: 'BadProduct',
      category: 'FOOD_GROCERY',
      attributes: {},
      fetchImpl: mockFetch,
    });
    assert.equal(badAttr.ok, false);
    assert.equal(badAttr.status, 400);
    assert.equal(badAttr.code, 'INVALID_CATALOGUE_ATTRIBUTES');

    const createdProd = await createSellerStoreProduct({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: store,
      name: 'House Paneer',
      category: 'DAIRY_EGGS',
      attributes: { storageType: 'REFRIGERATED', origin: 'Local' },
      fetchImpl: mockFetch,
    });
    assert.equal(createdProd.ok, true);
    assert.equal(createdProd.data?.product.id, 'sprod-1');

    const detailProd = await fetchSellerStoreProductDetail({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: store,
      productId: 'sprod-1',
      fetchImpl: mockFetch,
    });
    assert.equal(detailProd.ok, true);

    const updatedProd = await updateSellerStoreProduct({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: store,
      productId: 'sprod-1',
      name: 'House Malai Paneer',
      fetchImpl: mockFetch,
    });
    assert.equal(updatedProd.ok, true);
    assert.equal(updatedProd.data?.product.name, 'House Malai Paneer');

    const createdVar = await createSellerStoreProductVariant({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: store,
      productId: 'sprod-1',
      name: '250 g',
      barcode: '8900001234',
      attributes: { weight: '250g' },
      fetchImpl: mockFetch,
    });
    assert.equal(createdVar.ok, true);

    const listVars = await fetchSellerStoreProductVariants({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: store,
      productId: 'sprod-1',
      fetchImpl: mockFetch,
    });
    assert.equal(listVars.ok, true);
    assert.equal(listVars.data?.variants.length, 1);

    const updatedVar = await updateSellerStoreProductVariant({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: store,
      productId: 'sprod-1',
      variantId: 'svar-1',
      name: '500 g',
      fetchImpl: mockFetch,
    });
    assert.equal(updatedVar.ok, true);
    assert.equal(updatedVar.data?.variant.name, '500 g');

    const archivedVar = await updateSellerStoreProductVariant({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: store,
      productId: 'sprod-1',
      variantId: 'svar-1',
      archive: true,
      fetchImpl: mockFetch,
    });
    assert.equal(archivedVar.ok, true);
    assert.equal(archivedVar.data?.variant.status, 'ARCHIVED');

    const archivedProd = await updateSellerStoreProduct({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: store,
      productId: 'sprod-1',
      archive: true,
      fetchImpl: mockFetch,
    });
    assert.equal(archivedProd.ok, true);
    assert.equal(archivedProd.data?.product.status, 'ARCHIVED');

    assert.equal(calls.some((call) => call.method === 'DELETE'), false);
    passed.push('store-specific-products-and-variants-crud');
  }

  // 7. Overview stats & error-handling paths (401/500/network)
  {
    const listings: StoreProductListing[] = [
      {
        id: 'l1',
        merchant_id: 'store-alpha',
        catalogue_product_id: 'g1',
        catalogue_variant_id: null,
        store_specific_product_id: null,
        store_specific_variant_id: null,
        title: 'Global Available',
        category: 'FOOD_GROCERY',
        price: 100,
        description_override: null,
        images: [],
        is_available: true,
        status: 'ACTIVE',
        created_at: '2026-11-27T10:00:00.000Z',
      },
      {
        id: 'l2',
        merchant_id: 'store-alpha',
        catalogue_product_id: null,
        catalogue_variant_id: null,
        store_specific_product_id: 'sp1',
        store_specific_variant_id: null,
        title: 'Store Hidden',
        category: 'BAKERY',
        price: 55,
        description_override: null,
        images: [],
        is_available: false,
        status: 'ACTIVE',
        created_at: '2026-11-27T10:00:00.000Z',
      },
      {
        id: 'l3',
        merchant_id: 'store-alpha',
        catalogue_product_id: 'g2',
        catalogue_variant_id: null,
        store_specific_product_id: null,
        store_specific_variant_id: null,
        title: 'Global Archived',
        category: 'BEVERAGES',
        price: 45,
        description_override: null,
        images: [],
        is_available: true,
        status: 'ARCHIVED',
        created_at: '2026-11-27T10:00:00.000Z',
      },
    ];
    const storeProducts: StoreSpecificProduct[] = [
      {
        id: 'sp1',
        merchant_id: 'store-alpha',
        name: 'Sourdough Bread',
        category: 'BAKERY',
        description: null,
        barcode: null,
        attributes: {},
        images: [],
        status: 'ACTIVE',
        created_at: '2026-11-27T10:00:00.000Z',
      },
      {
        id: 'sp2',
        merchant_id: 'store-alpha',
        name: 'Old Loaf',
        category: 'BAKERY',
        description: null,
        barcode: null,
        attributes: {},
        images: [],
        status: 'ARCHIVED',
        created_at: '2026-11-27T10:00:00.000Z',
      },
    ];

    const overview = computeStoreCatalogueOverview(listings, storeProducts);
    assert.deepEqual(overview, {
      totalListings: 3,
      activeAvailableListings: 1,
      unavailableOrArchivedListings: 2,
      storeSpecificProductsCount: 2,
      globalLinkedListingsCount: 2,
    });

    const store = makeStore();
    const expiredRes = await fetchSellerStoreListings({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: store,
      fetchImpl: (async () => makeJsonResponse(401, { error: 'Token expired' })) as typeof fetch,
    });
    assert.equal(expiredRes.ok, false);
    assert.equal(expiredRes.status, 401);
    assert.equal(expiredRes.authExpired, true);

    const serverErr = await searchGlobalCatalogueProducts({
      apiUrl: 'http://localhost:4000',
      q: 'milk',
      fetchImpl: (async () => makeJsonResponse(500, { error: 'Upstream DB error' })) as typeof fetch,
    });
    assert.equal(serverErr.ok, false);
    assert.equal(serverErr.status, 500);

    const netErr = await fetchSellerStoreListings({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: store,
      fetchImpl: (async () => {
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
    });
    assert.equal(netErr.ok, false);
    assert.equal(netErr.status, 0);

    passed.push('overview-stats-and-api-error-handling');
  }

  // 8. Static UI & scope guardrails audit
  {
    const root = path.resolve(__dirname, '..', '..');
    const filesToCheck = [
      'apps/seller-web/src/utils/sellerCatalogue.ts',
      'apps/seller-web/src/components/catalogue/SellerCatalogueWorkspace.tsx',
      'apps/seller-web/src/components/catalogue/SellerListingModal.tsx',
      'apps/seller-web/src/components/catalogue/SellerStoreProductDrawer.tsx',
      'apps/seller-web/src/pages/index.tsx',
    ];

    for (const rel of filesToCheck) {
      const content = fs.readFileSync(path.join(root, rel), 'utf8');
      assert.equal(
        content.includes('streetverse_admin_token'),
        false,
        `${rel} must never reference Admin token key`,
      );
      assert.equal(
        content.includes('DEFAULT_INVENTORY'),
        false,
        `${rel} must never include demo inventory constants`,
      );
      assert.equal(
        content.includes("method: 'DELETE'"),
        false,
        `${rel} must use soft-archival PATCH instead of DELETE`,
      );
      assert.equal(
        /\bstockQuantity\b|\binventoryCount\b/.test(content),
        false,
        `${rel} must not invent deferred inventory quantity fields`,
      );
    }

    const indexSource = fs.readFileSync(
      path.join(root, 'apps/seller-web/src/pages/index.tsx'),
      'utf8',
    );
    assert.equal(indexSource.includes('SellerCatalogueWorkspace'), true);
    assert.equal(indexSource.includes("activeTab === 'CATALOGUE'"), true);

    passed.push('static-security-scope-and-integration-audit');
  }

  console.log(`PASS p2-1b2-seller-catalogue-ui (${passed.length}/8 test groups)`);
  for (const name of passed) {
    console.log(` - ${name}`);
  }
}

runTests().catch((error) => {
  console.error('FAIL p2-1b2-seller-catalogue-ui:', error);
  process.exitCode = 1;
});
