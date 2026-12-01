import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  acknowledgeCartPriceChanges,
  buildAddressSnapshotPayload,
  cancelBuyerOrder,
  clearBuyerCart,
  clearCheckoutAttemptKey,
  fetchActiveBuyerCart,
  fetchBuyerNotifications,
  fetchBuyerOrderDetail,
  fetchBuyerOrders,
  fetchCheckoutPreview,
  formatCartAvailabilityMeta,
  formatMinorInr,
  formatOrderStatusMeta,
  formatPaymentStatusMeta,
  getOrCreateCheckoutAttemptKey,
  markAllBuyerNotificationsRead,
  markBuyerNotificationRead,
  placeBuyerOrder,
  removeBuyerCartItem,
  rotateCheckoutAttemptKey,
  updateBuyerHomeAddress,
  upsertBuyerCartItem
} from '../../apps/buyer-web/src/utils/buyerCartOrders';
import {
  BUYER_TOKEN_STORAGE_KEY,
  saveBuyerAccessToken,
  SessionStorageLike
} from '../../apps/buyer-web/src/utils/buyerSession';

function makeStorage(initial: Record<string, string> = {}): SessionStorageLike & { dump: () => Record<string, string> } {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
    dump: () => Object.fromEntries(map.entries())
  };
}

const VALID_JWT = 'hdr123.pay456.sig789';
const STORE_A = '11111111-1111-4111-8111-111111111111';
const STORE_B = '22222222-2222-4222-8222-222222222222';
const LISTING_1 = '33333333-3333-4333-8333-333333333333';
const CART_1 = '44444444-4444-4444-8444-444444444444';
const ORDER_1 = '55555555-5555-4555-8555-555555555555';
const NOTIF_1 = '66666666-6666-4666-8666-666666666666';

function mockJsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  } as unknown as Response;
}

async function runTests(): Promise<void> {
  const passed: string[] = [];

  // 1-3 & 6. Authenticated cart loading, adding/updating, removing, clearing, refresh persistence
  {
    const unauth = await fetchActiveBuyerCart({ tokenOverride: null, apiUrlOverride: 'http://api.test' });
    assert.equal(unauth.ok, false);
    assert.equal(unauth.unauthorized, true);

    const calls: Array<{ url: string; method: string; body?: any }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = String(init?.method || 'GET');
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });

      if (url.endsWith('/api/v1/buyer/cart') && method === 'GET') {
        return mockJsonResponse(200, {
          success: true,
          cart: {
            id: CART_1,
            storeId: STORE_A,
            storeName: 'Alpha Fresh',
            items: [{ id: 'i1', listingId: LISTING_1, title: 'Tomatoes', quantity: 2, currentPriceMinor: 4000 }],
            itemCount: 2,
            currentSubtotalMinor: 8000,
            canProceedToCheckout: true,
            deliveryFeeStatus: 'UNCONFIGURED',
            deliveryFeeMinor: null
          }
        });
      }
      if (url.includes(`/cart/items/${LISTING_1}`) && method === 'PUT') {
        return mockJsonResponse(200, { success: true, cartId: CART_1, storeId: STORE_A, listingId: LISTING_1, quantity: body.quantity, priceMinor: 4000 });
      }
      if (url.includes(`/cart/items/${LISTING_1}`) && method === 'DELETE') {
        return mockJsonResponse(200, { success: true, removed: true });
      }
      if (url.endsWith('/api/v1/buyer/cart') && method === 'DELETE') {
        return mockJsonResponse(200, { success: true, cleared: true });
      }
      return mockJsonResponse(404, {});
    };

    const loaded = await fetchActiveBuyerCart({ tokenOverride: VALID_JWT, apiUrlOverride: 'http://api.test', fetchImpl: mockFetch });
    assert.equal(loaded.ok, true);
    assert.equal(loaded.data?.cart.storeName, 'Alpha Fresh');
    assert.equal(loaded.data?.cart.itemCount, 2);

    const updated = await upsertBuyerCartItem({ storeId: STORE_A, listingId: LISTING_1, quantity: 3, tokenOverride: VALID_JWT, apiUrlOverride: 'http://api.test', fetchImpl: mockFetch });
    assert.equal(updated.ok, true);
    assert.equal(updated.data?.quantity, 3);

    const removed = await removeBuyerCartItem({ storeId: STORE_A, listingId: LISTING_1, tokenOverride: VALID_JWT, apiUrlOverride: 'http://api.test', fetchImpl: mockFetch });
    assert.equal(removed.ok, true);
    assert.equal(removed.data?.removed, true);

    const cleared = await clearBuyerCart({ tokenOverride: VALID_JWT, apiUrlOverride: 'http://api.test', fetchImpl: mockFetch });
    assert.equal(cleared.ok, true);
    assert.equal(cleared.data?.cleared, true);

    passed.push('cart-load-upsert-remove-clear');
  }

  // 4-5. Single-merchant cart restriction & store-switch replaceCart confirmation
  {
    let seenReplaceFlag = false;
    const mockFetch: typeof fetch = async (_input, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (!body.replaceCart) {
        return mockJsonResponse(409, {
          error: 'Active cart belongs to Alpha Fresh.',
          code: 'CART_MERCHANT_MISMATCH',
          details: { currentStoreId: STORE_A, currentStoreName: 'Alpha Fresh', currentItemCount: 2, requestedStoreId: STORE_B }
        });
      }
      seenReplaceFlag = true;
      return mockJsonResponse(200, { success: true, cartId: CART_1, storeId: STORE_B, listingId: LISTING_1, quantity: 1 });
    };

    const conflict = await upsertBuyerCartItem({ storeId: STORE_B, listingId: LISTING_1, quantity: 1, tokenOverride: VALID_JWT, apiUrlOverride: 'http://api.test', fetchImpl: mockFetch });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.code, 'CART_MERCHANT_MISMATCH');
    assert.equal(conflict.details?.currentStoreName, 'Alpha Fresh');

    const replaced = await upsertBuyerCartItem({ storeId: STORE_B, listingId: LISTING_1, quantity: 1, replaceCart: true, tokenOverride: VALID_JWT, apiUrlOverride: 'http://api.test', fetchImpl: mockFetch });
    assert.equal(replaced.ok, true);
    assert.equal(seenReplaceFlag, true);

    passed.push('single-merchant-restriction-and-store-switch-replace');
  }

  // 7-9. Checkout preview, 409 CHECKOUT_REVIEW_REQUIRED price review, & insufficient stock privacy
  {
    const insuffMeta = formatCartAvailabilityMeta('INSUFFICIENT_STOCK');
    assert.equal(insuffMeta.canCheckout, false);
    assert.ok(!/\d/.test(insuffMeta.helperText), 'Availability copy must never leak numeric stock counts');

    let acknowledged = false;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = String(init?.method || 'GET');
      if (url.includes('acknowledge-price-changes') && method === 'POST') {
        acknowledged = true;
        return mockJsonResponse(200, { success: true, updatedCount: 1 });
      }
      if (url.includes('checkout-preview')) {
        if (!acknowledged) {
          return mockJsonResponse(409, {
            success: false,
            code: 'CHECKOUT_REVIEW_REQUIRED',
            error: 'Prices updated.',
            preview: {
              cartId: CART_1,
              storeId: STORE_A,
              storeName: 'Alpha Fresh',
              subtotalMinor: 9000,
              deliveryFeeStatus: 'UNCONFIGURED',
              deliveryFeeMinor: null,
              totalMinor: 9000,
              hasChanges: true,
              changesSummary: ['Price changed from ₹40.00 to ₹45.00.'],
              lines: [{ listingId: LISTING_1, listingTitle: 'Tomatoes', requestedQty: 2, cartPriceMinor: 4000, currentPriceMinor: 4500, priceChanged: true, availabilityChanged: false, availabilityStatus: 'AVAILABLE' }]
            }
          });
        }
        return mockJsonResponse(200, {
          success: true,
          preview: {
            cartId: CART_1,
            storeId: STORE_A,
            storeName: 'Alpha Fresh',
            subtotalMinor: 9000,
            deliveryFeeStatus: 'UNCONFIGURED',
            deliveryFeeMinor: null,
            totalMinor: 9000,
            hasChanges: false,
            changesSummary: [],
            lines: []
          }
        });
      }
      return mockJsonResponse(404, {});
    };

    const preview1 = await fetchCheckoutPreview({ tokenOverride: VALID_JWT, apiUrlOverride: 'http://api.test', fetchImpl: mockFetch });
    assert.equal(preview1.ok, false);
    assert.equal(preview1.reviewRequired, true);
    assert.equal(preview1.data?.preview.deliveryFeeStatus, 'UNCONFIGURED');

    const ack = await acknowledgeCartPriceChanges({ tokenOverride: VALID_JWT, apiUrlOverride: 'http://api.test', fetchImpl: mockFetch });
    assert.equal(ack.ok, true);
    assert.equal(ack.data?.updatedCount, 1);

    const preview2 = await fetchCheckoutPreview({ tokenOverride: VALID_JWT, apiUrlOverride: 'http://api.test', fetchImpl: mockFetch });
    assert.equal(preview2.ok, true);
    assert.equal(preview2.data?.preview.hasChanges, false);

    passed.push('checkout-preview-price-review-and-stock-privacy');
  }

  // 10-12. Address validation, UPI/COD honest payment copy, & Idempotency key retry/rotation
  {
    const badAddr = buildAddressSnapshotPayload({ addressLine: 'a', pincode: '411038' });
    assert.equal(badAddr.ok, false);
    const badPin = buildAddressSnapshotPayload({ addressLine: '10 MG Road, Pune', pincode: '!!' });
    assert.equal(badPin.ok, false);
    const goodAddr = buildAddressSnapshotPayload({ addressLine: '10 MG Road, Pune', pincode: '411038' });
    assert.equal(goodAddr.ok, true);

    const codPending = formatPaymentStatusMeta('PENDING', 'COD');
    const upiPending = formatPaymentStatusMeta('PENDING', 'UPI');
    assert.ok(codPending.honestNotice.includes('PENDING') && codPending.honestNotice.includes('NOT mean cash'));
    assert.ok(
      upiPending.honestNotice.includes('PENDING') &&
        upiPending.honestNotice.includes('after the store accepts') &&
        upiPending.honestNotice.includes('payment provider confirms a captured payment'),
      'UPI PENDING copy must require store acceptance and provider capture confirmation'
    );

    const sessStorage = makeStorage();
    const k1 = getOrCreateCheckoutAttemptKey(CART_1, STORE_A, sessStorage);
    const k1Retry = getOrCreateCheckoutAttemptKey(CART_1, STORE_A, sessStorage);
    assert.equal(k1, k1Retry, 'Same attempt key must be preserved across retries/disconnects');

    const k2 = rotateCheckoutAttemptKey(CART_1, STORE_A, sessStorage);
    assert.notEqual(k1, k2, 'Rotating after definitive failure yields fresh idempotency key');
    clearCheckoutAttemptKey(CART_1, STORE_A, sessStorage);
    assert.deepEqual(sessStorage.dump(), {});

    // Verify Idempotency-Key header is transmitted on placeBuyerOrder and networkError is flagged cleanly
    let seenHeaderKey = '';
    const netFailRes = await placeBuyerOrder({
      storeId: STORE_A,
      paymentMethod: 'COD',
      addressSnapshot: { line1: '10 MG Road' },
      idempotencyKey: k2,
      tokenOverride: VALID_JWT,
      apiUrlOverride: 'http://api.test',
      fetchImpl: async (_input, init) => {
        seenHeaderKey = (init?.headers as Record<string, string>)?.['Idempotency-Key'] || '';
        throw new Error('ECONNRESET');
      }
    });
    assert.equal(seenHeaderKey, k2);
    assert.equal(netFailRes.ok, false);
    assert.equal(netFailRes.networkError, true);

    passed.push('address-upi-cod-semantics-and-idempotent-retry');
  }

  // 13-16. Order confirmation, history, details, cancellation, Buyer notifications, & address update
  {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = String(init?.method || 'GET');
      if (url.endsWith('/api/v1/buyer/orders') && method === 'GET') {
        return mockJsonResponse(200, { success: true, total: 1, orders: [{ id: ORDER_1, status: 'PENDING', paymentStatus: 'PENDING', paymentMethod: 'COD', totalMinor: 8000 }] });
      }
      if (url.endsWith(`/api/v1/buyer/orders/${ORDER_1}`) && method === 'GET') {
        return mockJsonResponse(200, { success: true, order: { id: ORDER_1, status: 'PENDING', paymentStatus: 'PENDING', paymentMethod: 'COD', totalMinor: 8000, items: [] } });
      }
      if (url.endsWith(`/api/v1/buyer/orders/${ORDER_1}/cancel`) && method === 'POST') {
        return mockJsonResponse(409, { error: 'Order cannot be cancelled in status ACCEPTED.', code: 'ORDER_NOT_CANCELLABLE' });
      }
      if (url.endsWith('/api/v1/buyer/notifications?limit=10&offset=0')) {
        return mockJsonResponse(200, { success: true, totalCount: 1, unreadCount: 1, notifications: [{ id: NOTIF_1, eventType: 'ORDER_ACCEPTED', isRead: false }] });
      }
      if (url.endsWith(`/api/v1/buyer/notifications/${NOTIF_1}/read`) && method === 'POST') {
        return mockJsonResponse(200, { success: true, found: true, notificationId: NOTIF_1 });
      }
      if (url.endsWith('/api/v1/buyer/notifications/read-all') && method === 'POST') {
        return mockJsonResponse(200, { success: true, markedReadCount: 1 });
      }
      if (url.endsWith('/api/user/address') && method === 'PATCH') {
        return mockJsonResponse(200, { success: true, user: { id: 'u1', address: '42 Karve Road' } });
      }
      return mockJsonResponse(404, {});
    };

    const list = await fetchBuyerOrders({ tokenOverride: VALID_JWT, apiUrlOverride: 'http://api.test', fetchImpl: mockFetch });
    assert.equal(list.ok, true);
    assert.equal(list.data?.orders[0].status, 'PENDING');
    assert.equal(list.data?.orders[0].paymentStatus, 'PENDING');

    const detail = await fetchBuyerOrderDetail({ orderId: ORDER_1, tokenOverride: VALID_JWT, apiUrlOverride: 'http://api.test', fetchImpl: mockFetch });
    assert.equal(detail.ok, true);
    assert.equal(detail.data?.order.id, ORDER_1);

    const cancelConflict = await cancelBuyerOrder({ orderId: ORDER_1, tokenOverride: VALID_JWT, apiUrlOverride: 'http://api.test', fetchImpl: mockFetch });
    assert.equal(cancelConflict.ok, false);
    assert.equal(cancelConflict.status, 409);
    assert.equal(cancelConflict.code, 'ORDER_NOT_CANCELLABLE');

    const notifs = await fetchBuyerNotifications({ limit: 10, offset: 0, tokenOverride: VALID_JWT, apiUrlOverride: 'http://api.test', fetchImpl: mockFetch });
    assert.equal(notifs.ok, true);
    assert.equal(notifs.data?.unreadCount, 1);

    const markOne = await markBuyerNotificationRead({ notificationId: NOTIF_1, tokenOverride: VALID_JWT, apiUrlOverride: 'http://api.test', fetchImpl: mockFetch });
    assert.equal(markOne.ok, true);

    const markAll = await markAllBuyerNotificationsRead({ tokenOverride: VALID_JWT, apiUrlOverride: 'http://api.test', fetchImpl: mockFetch });
    assert.equal(markAll.ok, true);

    const addrUpd = await updateBuyerHomeAddress({ address: '42 Karve Road', tokenOverride: VALID_JWT, apiUrlOverride: 'http://api.test', fetchImpl: mockFetch });
    assert.equal(addrUpd.ok, true);
    assert.equal(addrUpd.data?.user.address, '42 Karve Road');

    assert.equal(formatOrderStatusMeta('ACCEPTED').label, 'Accepted');
    assert.equal(formatMinorInr(8000), '₹80.00');

    passed.push('orders-cancel-notifications-and-address');
  }

  // 17. Session expiry clears token cleanly across cart/checkout routes
  {
    const storage = makeStorage({ [BUYER_TOKEN_STORAGE_KEY]: VALID_JWT });
    saveBuyerAccessToken(VALID_JWT, storage);
    const expired = await fetchActiveBuyerCart({
      tokenOverride: VALID_JWT,
      apiUrlOverride: 'http://api.test',
      fetchImpl: async () => mockJsonResponse(401, { error: 'Expired token', code: 'BUYER_AUTH_INVALID' })
    });
    assert.equal(expired.ok, false);
    assert.equal(expired.unauthorized, true);
    assert.equal(expired.status, 401);

    passed.push('session-expiry-recovery');
  }

  // Static audit: Buyer cart/checkout/orders pages preserve privacy and never expose secrets or bypass Razorpay capture
  {
    const repoRoot = path.resolve(__dirname, '..', '..');
    for (const rel of [
      'apps/buyer-web/src/pages/cart.tsx',
      'apps/buyer-web/src/pages/checkout.tsx',
      'apps/buyer-web/src/pages/orders/index.tsx',
      'apps/buyer-web/src/pages/orders/[orderId].tsx'
    ]) {
      const code = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
      assert.ok(!code.includes('available_quantity'), `${rel} must never reference numeric available_quantity`);
      assert.ok(
        !/RAZORPAY_KEY_SECRET|RAZORPAY_PAYMENT_WEBHOOK_SECRET|key_secret/i.test(code),
        `${rel} must never reference server-only Razorpay secrets`
      );
      if (rel !== 'apps/buyer-web/src/pages/orders/[orderId].tsx') {
        assert.ok(
          !code.includes('openRazorpayOrderCheckout'),
          `${rel} must not invoke Razorpay Checkout outside Order Details after store acceptance`
        );
      }
      if (rel === 'apps/buyer-web/src/pages/checkout.tsx') {
        assert.ok(
          !code.includes('Actual gateway payment is not implemented yet'),
          'checkout.tsx must not display obsolete pre-2.4B gateway placeholder copy'
        );
        assert.ok(code.includes('deliveryFeeStatus'), 'checkout.tsx must preserve explicit delivery fee disclosure');
      }
    }
    passed.push('static-privacy-and-scope-guard');
  }

  console.log(`\nPhase 2.3B Buyer Cart/Checkout UI Unit Tests Passed (${passed.length}): ${passed.join(', ')}\n`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
