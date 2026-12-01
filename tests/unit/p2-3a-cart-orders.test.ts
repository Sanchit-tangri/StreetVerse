import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  CartDomainError,
  minorToPrice,
  parseCartQuantity,
  parseCartUuid,
  priceToMinor
} from '../../services/api-gateway/src/services/cart';
import {
  acceptOrder,
  OrderDomainError,
  parseOrderListQuery,
  parsePlaceOrderInput,
  parseRejectOrderReason,
  resolveOrderIdempotencyKey,
  validateAddressSnapshot
} from '../../services/api-gateway/src/services/orders';
import { StrictPgPool } from '../../services/api-gateway/src/db/postgres';
import { renderOwnerNotificationContent } from '../../services/api-gateway/src/services/notificationOutbox';

function runUnitTests(): void {
  const passed: string[] = [];

  // 1. Money conversions and cart quantity/UUID validators
  {
    assert.equal(priceToMinor(49.99), 4999);
    assert.equal(priceToMinor('145.50'), 14550);
    assert.equal(minorToPrice(4999), 49.99);
    assert.throws(() => priceToMinor(-1), (e: unknown) => e instanceof CartDomainError && e.code === 'INVALID_PRICE');

    assert.equal(parseCartQuantity(3), 3);
    assert.equal(parseCartQuantity('12'), 12);
    assert.throws(
      () => parseCartQuantity(0),
      (e: unknown) => e instanceof CartDomainError && e.code === 'INVALID_QUANTITY' && e.status === 400
    );
    assert.throws(
      () => parseCartQuantity('2.5'),
      (e: unknown) => e instanceof CartDomainError && e.code === 'INVALID_QUANTITY'
    );
    assert.throws(
      () => parseCartUuid('not-a-uuid', 'listingId'),
      (e: unknown) => e instanceof CartDomainError && e.code === 'INVALID_INPUT' && e.status === 400
    );
    passed.push('money-conversions-and-cart-validators');
  }

  // 2. Order placement input & address snapshot validation
  {
    const parsed = parsePlaceOrderInput({
      storeIdParam: '11111111-1111-4111-8111-111111111111',
      body: {
        paymentMethod: 'cod',
        addressSnapshot: { line1: '42 Karve Road', city: 'Pune', pincode: '411004' },
        expectedTotalMinor: 8000
      },
      headerIdempotencyKey: '  chk-key-01  ',
      buyerAuth: { sub: '22222222-2222-4222-8222-222222222222', email: 'b@sv.test', fullName: 'Asha' }
    });

    assert.equal(parsed.paymentMethod, 'COD');
    assert.equal(parsed.idempotencyKey, 'chk-key-01');
    assert.equal(parsed.expectedTotalMinor, 8000);
    assert.equal(parsed.acceptPriceChanges, false);
    assert.equal(parsed.buyerSnapshot.fullName, 'Asha');

    assert.throws(
      () =>
        parsePlaceOrderInput({
          body: { paymentMethod: 'CARD', addressSnapshot: { line1: '10 Main St' } },
          buyerAuth: { sub: '22222222-2222-4222-8222-222222222222' }
        }),
      (e: unknown) => e instanceof OrderDomainError && e.code === 'INVALID_PAYMENT_METHOD' && e.status === 400
    );

    assert.throws(
      () => validateAddressSnapshot({}),
      (e: unknown) => e instanceof OrderDomainError && e.code === 'INVALID_ADDRESS' && e.status === 400
    );

    assert.throws(
      () => validateAddressSnapshot({ line1: '10 Main St', pincode: '!' }),
      (e: unknown) => e instanceof OrderDomainError && e.code === 'INVALID_ADDRESS'
    );

    const pickupAddr = validateAddressSnapshot({ fulfillmentType: 'PICKUP' });
    assert.equal(pickupAddr.fulfillmentType, 'PICKUP');

    assert.throws(
      () => resolveOrderIdempotencyKey('x'.repeat(121), undefined),
      (e: unknown) => e instanceof OrderDomainError && e.code === 'INVALID_IDEMPOTENCY_KEY'
    );

    passed.push('order-placement-and-address-validation');
  }

  // 3. Reject reason and list query parsers
  {
    assert.equal(parseRejectOrderReason('  Counter out of milk  '), 'Counter out of milk');
    assert.throws(
      () => parseRejectOrderReason('no'),
      (e: unknown) => e instanceof OrderDomainError && e.code === 'REJECTION_REASON_REQUIRED' && e.status === 400
    );

    const listQ = parseOrderListQuery({ status: 'pending', limit: '10', offset: '20' });
    assert.equal(listQ.status, 'PENDING');
    assert.equal(listQ.limit, 10);
    assert.equal(listQ.offset, 20);

    assert.throws(
      () => parseOrderListQuery({ status: 'SHIPPED' }),
      (e: unknown) => e instanceof OrderDomainError && e.code === 'INVALID_FILTER'
    );

    passed.push('reject-reason-and-list-query-parsers');
  }

  // 4. Outbox renderer handles ORDER_PLACED, ORDER_ACCEPTED, ORDER_REJECTED, ORDER_CANCELLED cleanly
  {
    const placedRendered = renderOwnerNotificationContent({
      id: '11111111-1111-4111-8111-111111111111',
      merchantId: '22222222-2222-4222-8222-222222222222',
      storeBusinessName: 'Alpha Grocery',
      submissionId: null,
      submissionVersion: null,
      warningId: null,
      ownerSellerAccountId: '33333333-3333-4333-8333-333333333333',
      recipientRole: 'OWNER',
      eventType: 'ORDER_PLACED',
      payload: {
        orderId: '44444444-4444-4444-8444-444444444444',
        businessName: 'Alpha Grocery',
        totalMinor: 14500,
        itemCount: 2
      },
      deliveryAttempts: 1,
      maxAttempts: 5,
      inAppStatus: 'PENDING',
      emailStatus: 'PENDING'
    });
    assert.ok(placedRendered.title.includes('New Order Received'));
    assert.ok(placedRendered.message.includes('145.00'));
    assert.ok(placedRendered.emailText.includes('StreetVerse Seller portal'));

    const acceptedCodRendered = renderOwnerNotificationContent({
      id: '11111111-1111-4111-8111-111111111113',
      merchantId: '22222222-2222-4222-8222-222222222222',
      storeBusinessName: 'Alpha Grocery',
      submissionId: null,
      submissionVersion: null,
      warningId: null,
      ownerSellerAccountId: null,
      recipientRole: 'BUYER',
      eventType: 'ORDER_ACCEPTED',
      payload: {
        orderId: '44444444-4444-4444-8444-444444444444',
        businessName: 'Alpha Grocery',
        paymentMethod: 'COD',
        paymentStatus: 'PENDING'
      },
      deliveryAttempts: 1,
      maxAttempts: 5,
      inAppStatus: 'PENDING',
      emailStatus: 'PENDING'
    });
    assert.ok(acceptedCodRendered.title.includes('Order Accepted'));
    assert.ok(acceptedCodRendered.message.includes('PENDING'));
    assert.ok(!acceptedCodRendered.message.includes('COMPLETED'));
    assert.ok(acceptedCodRendered.emailText.includes('StreetVerse Buyer app'));

    const rejectedRendered = renderOwnerNotificationContent({
      id: '11111111-1111-4111-8111-111111111114',
      merchantId: '22222222-2222-4222-8222-222222222222',
      storeBusinessName: 'Alpha Grocery',
      submissionId: null,
      submissionVersion: null,
      warningId: null,
      ownerSellerAccountId: null,
      recipientRole: 'BUYER',
      eventType: 'ORDER_REJECTED',
      payload: {
        orderId: '44444444-4444-4444-8444-444444444444',
        businessName: 'Alpha Grocery',
        reason: 'Item out of stock'
      },
      deliveryAttempts: 1,
      maxAttempts: 5,
      inAppStatus: 'PENDING',
      emailStatus: 'PENDING'
    });
    assert.ok(rejectedRendered.title.includes('Order Rejected'));
    assert.ok(rejectedRendered.message.includes('Item out of stock'));
    assert.ok(rejectedRendered.emailText.includes('StreetVerse Buyer app'));

    const cancelledRendered = renderOwnerNotificationContent({
      id: '11111111-1111-4111-8111-111111111112',
      merchantId: '22222222-2222-4222-8222-222222222222',
      storeBusinessName: 'Alpha Grocery',
      submissionId: null,
      submissionVersion: null,
      warningId: null,
      ownerSellerAccountId: '33333333-3333-4333-8333-333333333333',
      recipientRole: 'OWNER',
      eventType: 'ORDER_CANCELLED',
      payload: { orderId: '44444444-4444-4444-8444-444444444444', businessName: 'Alpha Grocery' },
      deliveryAttempts: 1,
      maxAttempts: 5,
      inAppStatus: 'PENDING',
      emailStatus: 'PENDING'
    });
    assert.ok(cancelledRendered.title.includes('Order Cancelled'));

    passed.push('outbox-order-notification-rendering');
  }

  // 5. Migration 011 & schema.sql structural invariants parity
  {
    const repoRoot = path.resolve(__dirname, '..', '..');
    const migSql = fs.readFileSync(
      path.join(repoRoot, 'packages/database-schemas/merchant-db/migrations/011_cart_and_orders.sql'),
      'utf8'
    );
    const schemaSql = fs.readFileSync(
      path.join(repoRoot, 'packages/database-schemas/merchant-db/schema.sql'),
      'utf8'
    );

    for (const token of [
      'buyer_carts',
      'buyer_cart_items',
      'buyer_orders',
      'buyer_order_items',
      'order_reservations',
      'reservation_events',
      'buyer_notifications',
      'uq_buyer_carts_one_active_per_buyer',
      'uq_buyer_orders_buyer_idempotency',
      'chk_buyer_orders_delivery_fee_consistency',
      'trg_reservation_events_immutable',
      'chk_owner_notification_recipient_role',
      'chk_owner_notification_recipient_actor',
      'ORDER_PLACED',
      'ORDER_ACCEPTED',
      'ORDER_REJECTED',
      'ORDER_CANCELLED'
    ]) {
      assert.ok(migSql.includes(token), `Migration 011 must define ${token}`);
      assert.ok(schemaSql.includes(token), `schema.sql must mirror ${token}`);
    }

    passed.push('migration-011-and-schema-parity');
  }

  console.log(`\nPhase 2.3A Unit Tests Passed (${passed.length}): ${passed.join(', ')}`);
}

async function runAsyncUnitTests(): Promise<void> {
  const passed: string[] = [];

  // 6. COD acceptOrder preserves payment_status = 'PENDING' and emits BUYER ORDER_ACCEPTED
  {
    const storeId = '11111111-1111-4111-8111-111111111111';
    const orderId = '22222222-2222-4222-8222-222222222222';
    const sellerId = '33333333-3333-4333-8333-333333333333';
    const buyerId = '44444444-4444-4444-8444-444444444444';
    const listingId = '55555555-5555-4555-8555-555555555555';

    let currentPaymentStatus = 'PENDING';
    let currentOrderStatus = 'PENDING';
    const outboxInserts: Array<{ eventType: string; recipientRole: string; payload: any }> = [];

    const mockPool = {
      connect: async () => ({
        query: async (sql: string, params: any[] = []) => {
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
            return { rows: [], rowCount: 0 };
          }
          if (sql.includes('FROM buyer_orders o') && sql.includes('FOR UPDATE OF o')) {
            return {
              rows: [{
                id: orderId,
                status: currentOrderStatus,
                payment_method: 'COD',
                payment_status: currentPaymentStatus,
                store_name: 'Alpha Grocery'
              }],
              rowCount: 1
            };
          }
          if (sql.startsWith('UPDATE buyer_orders')) {
            assert.ok(!sql.includes('payment_status'), 'acceptOrder SQL must NOT mutate payment_status to COMPLETED');
            currentOrderStatus = 'ACCEPTED';
            return { rows: [], rowCount: 1 };
          }
          if (sql.includes('INSERT INTO owner_notification_events')) {
            outboxInserts.push({
              eventType: params[1],
              recipientRole: 'BUYER',
              payload: JSON.parse(params[2])
            });
            return { rows: [], rowCount: 1 };
          }
          if (sql.includes('FROM buyer_orders o') && sql.includes('WHERE o.id = $1')) {
            return {
              rows: [{
                id: orderId,
                buyer_id: buyerId,
                store_id: storeId,
                store_name: 'Alpha Grocery',
                buyer_snapshot: {},
                address_snapshot: { line1: '10 MG Road' },
                payment_method: 'COD',
                payment_status: currentPaymentStatus,
                status: currentOrderStatus,
                subtotal_minor: 8000,
                delivery_fee_status: 'UNCONFIGURED',
                delivery_fee_minor: null,
                total_minor: 8000,
                rejection_reason: null,
                accepted_by_seller_account_id: sellerId,
                accepted_at: new Date(),
                rejected_by_seller_account_id: null,
                rejected_at: null,
                cancelled_at: null,
                placed_at: new Date(),
                updated_at: new Date()
              }],
              rowCount: 1
            };
          }
          if (sql.includes('FROM buyer_order_items')) {
            return {
              rows: [{
                id: '66666666-6666-4666-8666-666666666666',
                line_number: 1,
                listing_id: listingId,
                quantity: 2,
                unit_price_minor: 4000,
                line_total_minor: 8000,
                snapshot: { title: 'Tomatoes 1kg' }
              }],
              rowCount: 1
            };
          }
          return { rows: [], rowCount: 0 };
        },
        release: () => { }
      })
    } as unknown as StrictPgPool;

    const { order } = await acceptOrder(mockPool, {
      storeId,
      orderId,
      actorSellerAccountId: sellerId
    });

    assert.equal(order.status, 'ACCEPTED');
    assert.equal(order.paymentMethod, 'COD');
    assert.equal(order.paymentStatus, 'PENDING');
    assert.equal(outboxInserts.length, 1);
    assert.equal(outboxInserts[0].eventType, 'ORDER_ACCEPTED');
    assert.equal(outboxInserts[0].payload.paymentStatus, 'PENDING');

    passed.push('cod-accept-keeps-payment-pending');
  }

  console.log(`Phase 2.3A Async Unit Tests Passed (${passed.length}): ${passed.join(', ')}\n`);
}

runUnitTests();
runAsyncUnitTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
