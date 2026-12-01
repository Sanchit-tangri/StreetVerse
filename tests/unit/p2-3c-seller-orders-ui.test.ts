import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  acceptSellerOrder,
  extractFulfilmentBuyerSummary,
  fetchSellerOrderDetail,
  fetchSellerOrders,
  formatInrFromMinor,
  getSellerOrderErrorMessage,
  getSellerOrderStatusMeta,
  getSellerPaymentStatusMeta,
  rejectSellerOrder,
  SellerOrderDetailRecord,
  validateSellerRejectionReason
} from '../../apps/seller-web/src/utils/sellerOrders';
import {
  AuthorizedSellerStore,
  SellerPermission
} from '../../apps/seller-web/src/utils/sellerSession';
import { resolveNotificationTargetTab } from '../../apps/seller-web/src/components/onboarding/OwnerNotificationsWorkspace';
import { OrderDomainError, parseOrderListQuery } from '../../services/api-gateway/src/services/orders';

const TEST_SELLER_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzZWxsZXItb3JkLXRlc3QifQ.sig12345';

function makeStore(overrides: Partial<AuthorizedSellerStore> = {}): AuthorizedSellerStore {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    businessName: 'Alpha Kirana Hub',
    category: 'FOOD_GROCERY',
    upiVpa: 'alpha@upi',
    address: '12 MG Road',
    pincode: '411038',
    isOpen: true,
    membershipId: 'mem-1',
    role: 'OWNER',
    membershipStatus: 'ACTIVE',
    permissions: ['INVENTORY_READ', 'INVENTORY_WRITE', 'ORDER_MANAGE', 'STORE_SETTINGS_WRITE'],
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

function makeOrderDetail(overrides: Partial<SellerOrderDetailRecord> = {}): SellerOrderDetailRecord {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    storeId: '11111111-1111-4111-8111-111111111111',
    storeName: 'Alpha Kirana Hub',
    buyerSnapshot: {
      fullName: 'Ananya Rao',
      phone: '+919900330001'
    },
    addressSnapshot: {
      recipientName: 'Ananya Rao',
      phone: '+919900330001',
      line1: 'Flat 12, Law College Road',
      city: 'Pune',
      pincode: '411004',
      landmark: 'Near Film Institute'
    },
    paymentMethod: 'COD',
    paymentStatus: 'PENDING',
    status: 'PENDING',
    subtotalMinor: 14000,
    deliveryFeeStatus: 'UNCONFIGURED',
    deliveryFeeMinor: null,
    totalMinor: 14000,
    rejectionReason: null,
    acceptedBySellerAccountId: null,
    acceptedAt: null,
    rejectedBySellerAccountId: null,
    rejectedAt: null,
    cancelledAt: null,
    placedAt: '2026-11-27T10:00:00.000Z',
    updatedAt: '2026-11-27T10:00:00.000Z',
    items: [
      {
        id: 'item-1',
        lineNumber: 1,
        listingId: 'list-1',
        title: 'Alpha Sahyadri Milk 1 L',
        variantName: '1 L Bottle',
        imageUrl: 'https://cdn.example/milk.jpg',
        quantity: 2,
        unitPriceMinor: 7000,
        unitPrice: 70,
        lineTotalMinor: 14000,
        snapshot: { title: 'Alpha Sahyadri Milk 1 L', unitPriceMinor: 7000 }
      }
    ],
    reservationSummary: {
      status: 'RESERVED',
      totalUnits: 2,
      heldUnits: 2,
      releasedUnits: 0,
      consumedUnits: 0,
      items: [{ listingId: 'list-1', reservedQty: 2, status: 'RESERVED' }]
    },
    ...overrides
  };
}

async function runTests(): Promise<void> {
  const passed: string[] = [];

  // 1. Store-specific order listing, filters, search, pagination, summary
  {
    let capturedUrl = '';
    const storeA = makeStore();
    const res = await fetchSellerOrders({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: storeA,
      status: 'PENDING',
      q: 'aaaa',
      limit: 15,
      offset: 30,
      fetchImpl: async (url) => {
        capturedUrl = String(url);
        return makeJsonResponse(200, {
          success: true,
          total: 1,
          summary: {
            totalOrders: 5,
            pendingCount: 2,
            acceptedCount: 1,
            rejectedCount: 1,
            cancelledCount: 1,
            pendingSubtotalMinor: 14000
          },
          orders: [makeOrderDetail()]
        });
      }
    });
    assert.equal(res.ok, true);
    assert.ok(capturedUrl.includes(`/api/v1/seller/stores/${storeA.id}/orders`));
    assert.ok(capturedUrl.includes('status=PENDING'));
    assert.ok(capturedUrl.includes('q=aaaa'));
    assert.ok(capturedUrl.includes('limit=15'));
    assert.ok(capturedUrl.includes('offset=30'));
    assert.equal(res.data?.summary?.pendingCount, 2);

    // Backend query parser supports both canonical & spec status aliases plus q
    const q1 = parseOrderListQuery({ status: 'ORDER_PLACED', q: '  ord-12  ', limit: '20', offset: '0' });
    assert.equal(q1.status, 'PENDING');
    assert.equal(q1.q, 'ord-12');
    const q2 = parseOrderListQuery({ status: 'MERCHANT_REJECTED' });
    assert.equal(q2.status, 'REJECTED');
    assert.throws(
      () => parseOrderListQuery({ status: 'DELIVERED' }),
      (e: unknown) => e instanceof OrderDomainError && e.code === 'INVALID_FILTER'
    );
    passed.push('store-order-list-filters-search-pagination');
  }

  // 2. Order details, immutable snapshots, buyer privacy, honest payment/delivery formatting
  {
    const detail = makeOrderDetail();
    const buyerSummary = extractFulfilmentBuyerSummary({
      buyerSnapshot: { ...detail.buyerSnapshot, email: 'private@buyer.test', buyerId: 'secret-uuid' },
      addressSnapshot: detail.addressSnapshot
    });
    assert.equal(buyerSummary.recipientName, 'Ananya Rao');
    assert.equal(buyerSummary.contactPhone, '+919900330001');
    assert.equal(buyerSummary.pincode, '411004');
    assert.ok(!('email' in buyerSummary));

    const payCod = getSellerPaymentStatusMeta('COD', 'PENDING');
    assert.equal(payCod.statusLabel, 'PENDING');
    assert.ok(payCod.helper.includes('acceptance does not mark paid'));
    const payUpi = getSellerPaymentStatusMeta('UPI', 'PENDING');
    assert.equal(payUpi.statusLabel, 'PENDING');
    assert.equal(formatInrFromMinor(14000), '₹140.00');

    const statusMeta = getSellerOrderStatusMeta('ACCEPTED');
    assert.equal(statusMeta.specCode, 'MERCHANT_ACCEPTED');
    assert.ok(statusMeta.description.includes('remains held'));
    passed.push('order-detail-immutable-snapshots-and-privacy');
  }

  // 3. Accept & reject actions + mandatory reason validation + conflict feedback
  {
    const storeA = makeStore();

    const acc = await acceptSellerOrder({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: storeA,
      orderId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      fetchImpl: async () =>
        makeJsonResponse(200, {
          success: true,
          order: makeOrderDetail({ status: 'ACCEPTED', paymentStatus: 'PENDING' })
        })
    });
    assert.equal(acc.ok, true);
    assert.equal(acc.data?.order.status, 'ACCEPTED');
    assert.equal(acc.data?.order.paymentStatus, 'PENDING');
    assert.equal(acc.data?.order.reservationSummary?.status, 'RESERVED');

    // Empty / too short rejection reason fails before network call
    let rejectNetworkCalled = false;
    const badRej = await rejectSellerOrder({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: storeA,
      orderId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      reason: 'no',
      fetchImpl: async () => {
        rejectNetworkCalled = true;
        return makeJsonResponse(500, {});
      }
    });
    assert.equal(badRej.ok, false);
    assert.equal(badRej.code, 'REJECTION_REASON_REQUIRED');
    assert.equal(rejectNetworkCalled, false);
    assert.ok(validateSellerRejectionReason('') !== null);
    assert.equal(validateSellerRejectionReason('Out of stock at store'), null);

    const goodRej = await rejectSellerOrder({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: storeA,
      orderId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      reason: 'Out of stock at store',
      fetchImpl: async () =>
        makeJsonResponse(200, {
          success: true,
          order: makeOrderDetail({
            status: 'REJECTED',
            rejectionReason: 'Out of stock at store',
            paymentStatus: 'PENDING',
            reservationSummary: {
              status: 'RELEASED',
              totalUnits: 2,
              heldUnits: 0,
              releasedUnits: 2,
              consumedUnits: 0,
              items: [{ listingId: 'list-1', reservedQty: 2, status: 'RELEASED' }]
            }
          })
        })
    });
    assert.equal(goodRej.ok, true);
    assert.equal(goodRej.data?.order.status, 'REJECTED');
    assert.equal(goodRej.data?.order.reservationSummary?.status, 'RELEASED');

    // Concurrent buyer cancellation conflict message
    const conflictMsg = getSellerOrderErrorMessage(
      { status: 409, code: 'ORDER_ALREADY_ACTIONED', error: 'Order is already in status CANCELLED.' },
      'fallback'
    );
    assert.ok(conflictMsg.includes('CANCELLED'));
    passed.push('accept-reject-mandatory-reason-and-conflict-handling');
  }

  // 4. Owner & authorized Staff allowed; unauthorized Staff blocked with 403
  {
    const staffAuthorized = makeStore({
      id: 'store-staff-ok',
      role: 'STAFF',
      permissions: ['ORDER_MANAGE']
    });
    const staffDenied = makeStore({
      id: 'store-staff-denied',
      role: 'STAFF',
      permissions: ['INVENTORY_READ', 'INVENTORY_WRITE'] as SellerPermission[]
    });

    const okList = await fetchSellerOrders({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: staffAuthorized,
      fetchImpl: async () => makeJsonResponse(200, { success: true, total: 0, orders: [] })
    });
    assert.equal(okList.ok, true);

    let unauthorizedFetched = false;
    const deniedList = await fetchSellerOrders({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: staffDenied,
      fetchImpl: async () => {
        unauthorizedFetched = true;
        return makeJsonResponse(200, {});
      }
    });
    assert.equal(deniedList.ok, false);
    assert.equal(deniedList.status, 403);
    assert.equal(deniedList.forbidden, true);
    assert.equal(deniedList.code, 'INSUFFICIENT_STORE_PERMISSIONS');
    assert.equal(unauthorizedFetched, false);

    const deniedAccept = await acceptSellerOrder({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: staffDenied,
      orderId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    });
    assert.equal(deniedAccept.forbidden, true);
    passed.push('owner-and-staff-rbac-order-manage');
  }

  // 5. Store switching AbortSignal + Session expiry (401) + Notifications target routing
  {
    const storeA = makeStore();
    const controller = new AbortController();
    const promise = fetchSellerOrderDetail({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: storeA,
      orderId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      signal: controller.signal,
      fetchImpl: async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        })
    });
    controller.abort();
    const abortedRes = await promise;
    assert.equal(abortedRes.aborted, true);
    assert.equal(abortedRes.ok, false);

    const expiredRes = await fetchSellerOrders({
      apiUrl: 'http://localhost:4000',
      token: TEST_SELLER_JWT,
      activeStore: storeA,
      fetchImpl: async () => makeJsonResponse(401, { error: 'Expired JWT', code: 'TOKEN_EXPIRED' })
    });
    assert.equal(expiredRes.authExpired, true);
    assert.equal(expiredRes.status, 401);

    assert.equal(resolveNotificationTargetTab('ORDER_PLACED'), 'ORDERS');
    assert.equal(resolveNotificationTargetTab('ORDER_CANCELLED'), 'ORDERS');
    assert.equal(resolveNotificationTargetTab('WARNING_ISSUED'), 'COMPLIANCE');
    passed.push('store-switch-abort-session-expiry-and-notification-routing');
  }

  // 6. Static scope, lifecycle separation & workspace security guard
  {
    const workspaceSrc = fs.readFileSync(
      path.join(process.cwd(), 'apps/seller-web/src/components/orders/SellerOrdersWorkspace.tsx'),
      'utf8'
    );
    const detailSrc = fs.readFileSync(
      path.join(process.cwd(), 'apps/seller-web/src/components/orders/SellerOrderDetailPanel.tsx'),
      'utf8'
    );
    const deliverySectionSrc = fs.readFileSync(
      path.join(process.cwd(), 'apps/seller-web/src/components/orders/SellerDeliverySection.tsx'),
      'utf8'
    );
    const utilsSrc = fs.readFileSync(
      path.join(process.cwd(), 'apps/seller-web/src/utils/sellerOrders.ts'),
      'utf8'
    );
    const combined = `${workspaceSrc}\n${detailSrc}\n${utilsSrc}`;

    assert.ok(workspaceSrc.includes('AbortController'), 'Uses AbortController for store-switch cancellation');
    assert.ok(workspaceSrc.includes('activeStoreIdRef.current !== requestedStoreId'), 'Guards against stale cross-store responses');
    assert.ok(!/razorpay|assign_rider|\bPICKING\b/i.test(combined), 'No out-of-scope payment gateway checkout or fake rider dispatch');
    assert.ok(
      !/OUT_FOR_DELIVERY|DELIVERED|PARTNER_ASSIGNED/.test(
        getSellerOrderStatusMeta('ACCEPTED').specCode +
          getSellerOrderStatusMeta('PENDING').specCode +
          getSellerOrderStatusMeta('REJECTED').specCode +
          getSellerOrderStatusMeta('CANCELLED').specCode
      ),
      'Order lifecycle states must remain strictly separated from Phase 2.4C delivery states'
    );
    assert.ok(!/live tracking|\bGPS\b|\bETA\b/i.test(deliverySectionSrc), 'Seller delivery UI must not fabricate GPS or ETA claims');
    assert.ok(!detailSrc.includes('buyerSnapshot.email'), 'Never exposes buyer email in order details');
    passed.push('static-scope-and-privacy-guard');
  }

  console.log(`\nPhase 2.3C Seller Orders UI Unit Tests Passed (${passed.length}): ${passed.join(', ')}\n`);
}

runTests().catch((err) => {
  console.error('Phase 2.3C Seller Orders UI Unit Tests Failed:', err);
  process.exit(1);
});
