import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  computeUnallocatedReceiptQty,
  createInventoryIdempotencyKey,
  fetchInventoryMovements,
  fetchListingInventoryDetail,
  fetchStoreInventory,
  fetchSupplierReceiptDetail,
  fetchSupplierReceipts,
  formatMovementTypeLabel,
  getInventoryErrorMessage,
  getInventoryStatusMeta,
  initializeListingInventoryApi,
  mutateListingInventoryApi,
  recordSupplierReceiptApi
} from '../../apps/seller-web/src/utils/sellerInventory';
import {
  type AuthorizedSellerStore,
  type SellerPermission,
  switchSelectedSellerStore,
  type SessionStorageLike
} from '../../apps/seller-web/src/utils/sellerSession';

const TEST_SELLER_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzZWxsZXItaW52LXRlc3QifQ.sig98765';

function makeStore(overrides: Partial<AuthorizedSellerStore> = {}): AuthorizedSellerStore {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    businessName: 'Fresh Basket Alpha',
    category: 'FOOD_GROCERY',
    upiVpa: 'alpha@upi',
    address: '12 MG Road',
    pincode: '560001',
    isOpen: true,
    membershipId: 'mem-1',
    role: 'OWNER',
    membershipStatus: 'ACTIVE',
    permissions: [
      'INVENTORY_READ',
      'INVENTORY_WRITE',
      'STORE_SETTINGS_WRITE',
      'ORDER_MANAGE'
    ],
    ...overrides
  };
}

function makeJsonResponse(status: number, payload: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload
  } as Response;
}

class MemoryStorage implements SessionStorageLike {
  private readonly store = new Map<string, string>();
  getItem(key: string): string | null {
    return this.store.has(key) ? this.store.get(key)! : null;
  }
  setItem(key: string, value: string): void {
    this.store.set(key, String(value));
  }
  removeItem(key: string): void {
    this.store.delete(key);
  }
}

async function runTests(): Promise<void> {
  const passed: string[] = [];

  // 1. Permission guards & session expiry / authorization failure handling
  {
    const ownerStore = makeStore();
    const readOnlyStore = makeStore({
      id: 'store-ro',
      role: 'STAFF',
      permissions: ['INVENTORY_READ']
    });
    const noInvStore = makeStore({
      id: 'store-no-inv',
      role: 'STAFF',
      permissions: ['ORDER_MANAGE'] as SellerPermission[]
    });

    const missingAuth = await fetchStoreInventory({
      apiUrl: 'http://localhost:4000',
      token: '',
      activeStore: ownerStore
    });
    assert.equal(missingAuth.ok, false);
    assert.equal(missingAuth.status, 401);
    assert.equal(missingAuth.authExpired, true);

    const noRead = await fetchStoreInventory({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: noInvStore
    });
    assert.equal(noRead.ok, false);
    assert.equal(noRead.status, 403);
    assert.equal(noRead.forbidden, true);

    const noWriteInit = await initializeListingInventoryApi({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: readOnlyStore,
      listingId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    });
    assert.equal(noWriteInit.ok, false);
    assert.equal(noWriteInit.status, 403);
    assert.equal(noWriteInit.forbidden, true);

    // HTTP 401 from gateway maps to authExpired=true
    const expiredRes = await fetchStoreInventory({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: ownerStore,
      fetchImpl: async () =>
        makeJsonResponse(401, { error: 'Token expired.', code: 'TOKEN_EXPIRED' })
    });
    assert.equal(expiredRes.ok, false);
    assert.equal(expiredRes.status, 401);
    assert.equal(expiredRes.authExpired, true);

    // Network failure fails closed gracefully
    const netFail = await fetchInventoryMovements({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: ownerStore,
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      }
    });
    assert.equal(netFail.ok, false);
    assert.equal(netFail.code, 'NETWORK_ERROR');

    passed.push('session-expiry-auth-and-network-failures');
  }

  // 2. Store switching & stale request cancellation via AbortController
  {
    const storeA = makeStore({ id: '11111111-1111-4111-8111-111111111111', businessName: 'Store Alpha' });
    const storeB = makeStore({ id: '22222222-2222-4222-8222-222222222222', businessName: 'Store Beta' });
    const storage = new MemoryStorage();

    const switched = switchSelectedSellerStore([storeA, storeB], storeB.id, storage);
    assert.equal(switched?.id, storeB.id);

    const controllerA = new AbortController();
    let seenUrlA = '';
    const reqAPromise = fetchStoreInventory({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: storeA,
      signal: controllerA.signal,
      fetchImpl: (input, init) => {
        seenUrlA = String(input);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
    });

    controllerA.abort();
    const resA = await reqAPromise;
    assert.equal(resA.ok, false);
    assert.equal(resA.aborted, true);
    assert.equal(resA.code, 'REQUEST_CANCELLED');
    assert(seenUrlA.includes(`/stores/${storeA.id}/inventory`));

    let seenUrlB = '';
    const resB = await fetchStoreInventory({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: storeB,
      category: 'DAIRY',
      status: 'IN_STOCK',
      q: 'milk',
      limit: 20,
      offset: 0,
      fetchImpl: async (input) => {
        seenUrlB = String(input);
        return makeJsonResponse(200, {
          success: true,
          summary: {
            total_listings: 1,
            initialized_listings: 1,
            in_stock_listings: 1,
            reserved_only_listings: 0,
            out_of_stock_listings: 0,
            total_allocated_units: 12,
            total_reserved_units: 2,
            total_available_units: 10
          },
          totalCount: 1,
          limit: 20,
          offset: 0,
          items: []
        });
      }
    });
    assert.equal(resB.ok, true);
    assert(seenUrlB.includes(`/stores/${storeB.id}/inventory`));
    assert(seenUrlB.includes('category=DAIRY'));
    assert(seenUrlB.includes('status=IN_STOCK'));
    assert(seenUrlB.includes('q=milk'));

    passed.push('store-isolation-and-stale-abort-cancellation');
  }

  // 3. Explicit initialization, uninitialized badges & mutation routes + idempotency key preservation
  {
    const ownerStore = makeStore();
    const listingId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

    const uninitMeta = getInventoryStatusMeta('OUT_OF_STOCK', false);
    assert.equal(uninitMeta.label, 'Not Initialized');
    const inStockMeta = getInventoryStatusMeta('IN_STOCK', true);
    assert.equal(inStockMeta.label, 'In Stock Online');
    const reservedMeta = getInventoryStatusMeta('RESERVED_ONLY', true);
    assert.equal(reservedMeta.label, 'Reserved Only');

    let calledUrl = '';
    let calledMethod = '';
    const initRes = await initializeListingInventoryApi({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: ownerStore,
      listingId,
      fetchImpl: async (input, init) => {
        calledUrl = String(input);
        calledMethod = String(init?.method);
        return makeJsonResponse(201, {
          success: true,
          initialized: true,
          balance: {
            listing_id: listingId,
            merchant_id: ownerStore.id,
            allocated_quantity: 0,
            reserved_quantity: 0,
            available_quantity: 0,
            stock_status: 'OUT_OF_STOCK',
            version: 0,
            last_movement_at: null,
            updated_at: '2026-11-27T00:00:00Z'
          }
        });
      }
    });
    assert.equal(initRes.ok, true);
    assert.equal(calledMethod, 'POST');
    assert(calledUrl.endsWith(`/stores/${ownerStore.id}/inventory/listings/${listingId}/initialize`));

    // Verify Idempotency-Key header & body preserved across retries and routes mapped cleanly
    const fixedKey = createInventoryIdempotencyKey('alloc-retry');
    const seenHeaders: Array<Record<string, string>> = [];
    const seenBodies: Array<Record<string, unknown>> = [];
    const seenPaths: string[] = [];

    const allocRes = await mutateListingInventoryApi({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: ownerStore,
      listingId,
      movementType: 'ONLINE_ALLOCATION',
      quantity: 10,
      supplierReceiptItemId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      notes: 'Linked batch',
      idempotencyKey: fixedKey,
      fetchImpl: async (input, init) => {
        seenPaths.push(String(input));
        seenHeaders.push((init?.headers || {}) as Record<string, string>);
        seenBodies.push(JSON.parse(String(init?.body || '{}')));
        return makeJsonResponse(201, {
          success: true,
          idempotentReplay: false,
          balance: {
            listing_id: listingId,
            merchant_id: ownerStore.id,
            allocated_quantity: 10,
            reserved_quantity: 0,
            available_quantity: 10,
            stock_status: 'IN_STOCK',
            version: 1,
            last_movement_at: '2026-11-27T00:01:00Z',
            updated_at: '2026-11-27T00:01:00Z'
          },
          movement: { id: 'mov-1' }
        });
      }
    });
    assert.equal(allocRes.ok, true);
    assert(seenPaths[0].endsWith('/allocations'));
    assert.equal(seenHeaders[0]['Idempotency-Key'], fixedKey);
    assert.equal(seenBodies[0].idempotencyKey, fixedKey);
    assert.equal(seenBodies[0].supplierReceiptItemId, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');

    // Reduction, walk-in, damage/expiry, correction route mappings
    const mutationCases: Array<{
      type: 'ALLOCATION_REDUCTION' | 'WALK_IN_CONSUMPTION' | 'DAMAGE_EXPIRY' | 'CORRECTION';
      expectedSuffix: string;
      extra: { quantity?: number; quantityDelta?: number; reason?: string };
    }> = [
      { type: 'ALLOCATION_REDUCTION', expectedSuffix: '/allocations/reduce', extra: { quantity: 2 } },
      { type: 'WALK_IN_CONSUMPTION', expectedSuffix: '/walk-in-consumption', extra: { quantity: 3 } },
      { type: 'DAMAGE_EXPIRY', expectedSuffix: '/damage-expiry', extra: { quantity: 1, reason: 'Expired shelf life' } },
      { type: 'CORRECTION', expectedSuffix: '/corrections', extra: { quantityDelta: -2, reason: 'Shelf recount match' } }
    ];

    for (const c of mutationCases) {
      let pathHit = '';
      let bodySent: Record<string, unknown> = {};
      await mutateListingInventoryApi({
        apiUrl: 'http://localhost:4000',
        token: TEST_SELLER_JWT,
        activeStore: ownerStore,
        listingId,
        movementType: c.type,
        ...c.extra,
        fetchImpl: async (input, init) => {
          pathHit = String(input);
          bodySent = JSON.parse(String(init?.body || '{}'));
          return makeJsonResponse(201, {
            success: true,
            idempotentReplay: false,
            balance: {
              listing_id: listingId,
              merchant_id: ownerStore.id,
              allocated_quantity: 5,
              reserved_quantity: 0,
              available_quantity: 5,
              stock_status: 'IN_STOCK',
              version: 2,
              last_movement_at: '2026-11-27T00:02:00Z',
              updated_at: '2026-11-27T00:02:00Z'
            },
            movement: { id: 'mov-x' }
          });
        }
      });
      assert(pathHit.endsWith(c.expectedSuffix), `Expected ${pathHit} to end with ${c.expectedSuffix}`);
      if (c.type === 'CORRECTION') {
        assert.equal(bodySent.quantityDelta, -2);
        assert.equal(bodySent.reason, 'Shelf recount match');
      } else {
        assert.equal(bodySent.quantity, c.extra.quantity);
      }
    }

    passed.push('explicit-init-mutations-and-idempotency');
  }

  // 4. Error code translations (reserved conflict, correction reason, receipt over-allocation)
  {
    const reservedMsg = getInventoryErrorMessage(
      {
        error: 'raw err',
        code: 'EXCEEDS_RESERVED_STOCK',
        details: { currentReserved: 4 }
      },
      'fallback'
    );
    assert(reservedMsg.includes('committed online stock'));
    assert(reservedMsg.includes('4 unit(s)'));

    const corrMsg = getInventoryErrorMessage(
      { error: 'missing reason', code: 'CORRECTION_REASON_REQUIRED' },
      'fallback'
    );
    assert(corrMsg.includes('mandatory for inventory corrections'));

    const rcptMsg = getInventoryErrorMessage(
      { error: null, code: 'EXCEEDS_RECEIPT_QUANTITY' },
      'fallback'
    );
    assert(rcptMsg.includes('remaining unallocated quantity'));

    assert.equal(computeUnallocatedReceiptQty({ received_quantity: 20, allocated_online_quantity: 8 }), 12);
    assert.equal(computeUnallocatedReceiptQty({ received_quantity: 5, allocated_online_quantity: 10 }), 0);

    assert.equal(formatMovementTypeLabel('WALK_IN_CONSUMPTION').label, 'Walk-in Consumption');

    passed.push('error-translations-and-receipt-math');
  }

  // 5. Supplier receipt APIs, movement history filters, detail endpoints, & UI boundary checks
  {
    const ownerStore = makeStore();
    let receiptBody: Record<string, unknown> = {};
    const recRes = await recordSupplierReceiptApi({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: ownerStore,
      supplierName: 'Metro Agro',
      receiptReference: 'INV-881',
      receiptDate: '2026-11-27',
      items: [{ listingId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', receivedQuantity: 25 }],
      fetchImpl: async (_input, init) => {
        receiptBody = JSON.parse(String(init?.body || '{}'));
        return makeJsonResponse(201, {
          success: true,
          idempotentReplay: false,
          receipt: { id: 'rcpt-1', receipt_reference: 'INV-881' },
          items: [{ id: 'ri-1', received_quantity: 25, allocated_online_quantity: 0, remaining_unallocated_quantity: 25 }]
        });
      }
    });
    assert.equal(recRes.ok, true);
    assert.equal(receiptBody.receiptReference, 'INV-881');

    const detRes = await fetchListingInventoryDetail({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: ownerStore,
      listingId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      fetchImpl: async () => makeJsonResponse(200, { success: true, inventory: {}, recentMovements: [] })
    });
    assert.equal(detRes.ok, true);

    const rcptListRes = await fetchSupplierReceipts({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: ownerStore,
      listingId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      fetchImpl: async (input) => {
        assert(String(input).includes('listingId=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'));
        return makeJsonResponse(200, { success: true, totalCount: 0, limit: 20, offset: 0, receipts: [] });
      }
    });
    assert.equal(rcptListRes.ok, true);

    const rcptDetRes = await fetchSupplierReceiptDetail({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: ownerStore,
      receiptId: 'rcpt-1',
      fetchImpl: async () => makeJsonResponse(200, { success: true, receipt: {}, items: [] })
    });
    assert.equal(rcptDetRes.ok, true);

    // Structural UI sanity checks across new Seller inventory files
    const workspaceSrc = fs.readFileSync(
      path.join(process.cwd(), 'apps/seller-web/src/components/inventory/SellerInventoryWorkspace.tsx'),
      'utf8'
    );
    const movementsSrc = fs.readFileSync(
      path.join(process.cwd(), 'apps/seller-web/src/components/inventory/StockMovementsPanel.tsx'),
      'utf8'
    );
    const receiptsSrc = fs.readFileSync(
      path.join(process.cwd(), 'apps/seller-web/src/components/inventory/SupplierReceiptsPanel.tsx'),
      'utf8'
    );
    const clientSrc = fs.readFileSync(
      path.join(process.cwd(), 'apps/seller-web/src/utils/sellerInventory.ts'),
      'utf8'
    );

    assert(workspaceSrc.includes('Available online = Allocated online − Reserved online'));
    assert(workspaceSrc.includes('never your total physical'));
    assert(receiptsSrc.includes('Zero Auto-Allocation'));
    assert(movementsSrc.includes('cannot be edited or deleted'));
    assert(!clientSrc.includes("method: 'DELETE'") && !clientSrc.includes("method: 'PATCH'"));

    passed.push('receipts-movements-detail-and-ui-boundaries');
  }

  console.log(`PASS p2-2b-seller-inventory-ui (${passed.length}/5 test groups)`);
  for (const name of passed) {
    console.log(` - ${name}`);
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
