/**
 * Phase 2.4B Unit Tests: Buyer UPI Order Payments (Razorpay Standard Checkout)
 *
 * Covers pure eligibility rules, provider entity validation, checkout signature
 * verification, env config, notification rendering, frontend helpers, rate-limit
 * fallback, and migration/schema/env safety. No database or network required.
 */

import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseGatewayConfig } from '../../services/api-gateway/src/config/env';
import {
  buildCheckoutSignaturePayload,
  verifyCheckoutPaymentSignature,
  verifyRazorpayWebhookSignature
} from '../../services/api-gateway/src/services/razorpayClient';
import {
  evaluateOrderPaymentEligibility,
  parsePaymentIdempotencyKey,
  parsePaymentVerificationInput,
  validateRazorpayOrderForAttempt,
  validateRazorpayPaymentForAttempt,
  OrderPaymentDomainError
} from '../../services/api-gateway/src/services/orderPayments';
import {
  checkAndConsumeOrderPaymentRateLimit,
  ORDER_PAYMENT_CREATE_LIMIT_PER_WINDOW
} from '../../services/api-gateway/src/services/orderPaymentRateLimit';
import { renderOwnerNotificationContent, ClaimedOutboxEvent } from '../../services/api-gateway/src/services/notificationOutbox';
import {
  formatPaymentAttemptStatusLabel,
  formatPaymentStatusMeta,
  getOrCreateOrderPaymentKey,
  clearOrderPaymentKey
} from '../../apps/buyer-web/src/utils/buyerCartOrders';

function makeValidEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    PORT: '5000',
    JWT_SECRET: 'unit-test-secret-minimum-32-bytes-long-ok!',
    ALLOWED_ORIGINS: 'http://127.0.0.1:3001',
    CUSTOMER_DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/cust',
    MERCHANT_DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/merch',
    REDIS_URL: 'redis://localhost:6379',
    ...overrides
  };
}

class FakeStorage {
  private map = new Map<string, string>();
  getItem(k: string): string | null {
    return this.map.has(k) ? (this.map.get(k) as string) : null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v);
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
}

async function runUnitTests(): Promise<void> {
  const passed: string[] = [];

  // 1. Env config: separate payment webhook secret + worker defaults OFF in test
  {
    const cfg = parseGatewayConfig(makeValidEnv());
    assert.equal(cfg.razorpayPaymentWebhookSecret, undefined);
    assert.equal(cfg.orderPaymentWorkerEnabled, false);
    assert.equal(cfg.orderPaymentWorkerPollMs, 5000);
    assert.equal(cfg.orderPaymentWorkerBatchSize, 20);
    assert.equal(cfg.orderPaymentWorkerLeaseMs, 30000);

    const on = parseGatewayConfig(
      makeValidEnv({
        RAZORPAY_PAYMENT_WEBHOOK_SECRET: 'whsec_payment_secret',
        ORDER_PAYMENT_WORKER_ENABLED: 'true',
        ORDER_PAYMENT_WORKER_POLL_MS: '1500',
        ORDER_PAYMENT_WORKER_BATCH_SIZE: '7',
        ORDER_PAYMENT_WORKER_LEASE_MS: '9000'
      })
    );
    assert.equal(on.razorpayPaymentWebhookSecret, 'whsec_payment_secret');
    assert.equal(on.orderPaymentWorkerEnabled, true);
    assert.equal(on.orderPaymentWorkerPollMs, 1500);
    assert.equal(on.orderPaymentWorkerBatchSize, 7);
    assert.equal(on.orderPaymentWorkerLeaseMs, 9000);

    // Subscription secret and payment secret are independent.
    assert.equal(cfg.razorpaySubscriptionWebhookSecret, undefined);
    passed.push('env-config-payment-webhook-secret-and-worker');
  }

  // 2. Checkout signature verification (HMAC-SHA256 over order_id|payment_id)
  {
    const secret = 'rzp_test_secret_key';
    const orderId = 'order_MockABC123';
    const paymentId = 'pay_MockXYZ789';
    assert.equal(buildCheckoutSignaturePayload({ razorpayOrderId: orderId, razorpayPaymentId: paymentId }), `${orderId}|${paymentId}`);
    const goodSig = crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');

    assert.deepEqual(
      verifyCheckoutPaymentSignature({
        razorpayOrderId: orderId,
        razorpayPaymentId: paymentId,
        signature: goodSig,
        keySecret: secret
      }),
      { valid: true }
    );
    assert.equal(
      verifyCheckoutPaymentSignature({
        razorpayOrderId: orderId,
        razorpayPaymentId: paymentId,
        signature: goodSig.toUpperCase(),
        keySecret: secret
      }).valid,
      true,
      'uppercase hex digest must be accepted'
    );
    assert.equal(
      verifyCheckoutPaymentSignature({
        razorpayOrderId: orderId,
        razorpayPaymentId: 'pay_other',
        signature: goodSig,
        keySecret: secret
      }).valid,
      false,
      'signature must bind the payment id'
    );
    assert.equal(
      verifyCheckoutPaymentSignature({ razorpayOrderId: orderId, razorpayPaymentId: paymentId, signature: 'deadbeef', keySecret: secret }).valid,
      false,
      'malformed signature rejected'
    );
    assert.equal(
      verifyCheckoutPaymentSignature({ razorpayOrderId: orderId, razorpayPaymentId: paymentId, signature: goodSig, keySecret: '' }).valid,
      false,
      'missing secret rejected'
    );
    passed.push('checkout-signature-verification');
  }

  // 3. Payment webhook signature uses raw body (constant-time) and rejects tampering
  {
    const secret = 'whsec_payment_webhook';
    const raw = Buffer.from(JSON.stringify({ event: 'payment.captured', payload: {} }), 'utf8');
    const sig = crypto.createHmac('sha256', secret).update(raw).digest('hex');
    assert.equal(verifyRazorpayWebhookSignature({ rawBody: raw, signatureHeader: sig, webhookSecret: secret }).valid, true);
    assert.equal(
      verifyRazorpayWebhookSignature({ rawBody: Buffer.from('{"event":"tampered"}'), signatureHeader: sig, webhookSecret: secret }).valid,
      false
    );
    assert.equal(verifyRazorpayWebhookSignature({ rawBody: raw, signatureHeader: undefined, webhookSecret: secret }).valid, false);
    passed.push('payment-webhook-raw-body-signature');
  }

  // 4. Eligibility: COD / pre-acceptance / rejected / already paid / unfinalized / happy path
  {
    const base = {
      orderStatus: 'ACCEPTED',
      paymentMethod: 'UPI',
      paymentStatus: 'PENDING',
      deliveryFeeStatus: 'CONFIGURED',
      deliveryFeeMinor: 2000,
      subtotalMinor: 8000,
      totalMinor: 10000
    };

    assert.equal(evaluateOrderPaymentEligibility({ ...base, paymentMethod: 'COD' }).eligible, false);
    assert.equal(
      (evaluateOrderPaymentEligibility({ ...base, paymentMethod: 'COD' }) as any).code,
      'PAYMENT_METHOD_UNSUPPORTED'
    );

    const preAccept = evaluateOrderPaymentEligibility({ ...base, orderStatus: 'PENDING' }) as any;
    assert.equal(preAccept.eligible, false);
    assert.equal(preAccept.code, 'PAYMENT_NOT_ALLOWED_BEFORE_ACCEPTANCE');

    assert.equal((evaluateOrderPaymentEligibility({ ...base, orderStatus: 'REJECTED' }) as any).code, 'ORDER_NOT_PAYABLE');
    assert.equal((evaluateOrderPaymentEligibility({ ...base, orderStatus: 'CANCELLED' }) as any).code, 'ORDER_NOT_PAYABLE');
    assert.equal((evaluateOrderPaymentEligibility({ ...base, paymentStatus: 'COMPLETED' }) as any).code, 'ORDER_ALREADY_PAID');

    // Delivery fee never defaulted to zero: unconfigured total is blocked.
    const unfinalized = evaluateOrderPaymentEligibility({
      ...base,
      deliveryFeeStatus: 'UNCONFIGURED',
      deliveryFeeMinor: null,
      totalMinor: 8000
    }) as any;
    assert.equal(unfinalized.eligible, false);
    assert.equal(unfinalized.code, 'PAYMENT_TOTAL_UNFINALIZED');

    // Configured status but inconsistent math is also blocked.
    assert.equal(
      (evaluateOrderPaymentEligibility({ ...base, totalMinor: 9999 }) as any).code,
      'PAYMENT_TOTAL_UNFINALIZED'
    );

    const ok = evaluateOrderPaymentEligibility(base) as any;
    assert.equal(ok.eligible, true);
    assert.equal(ok.amountMinor, 10000);
    passed.push('eligibility-rules');
  }

  // 5. Provider order validation
  {
    const good = { id: 'order_1', entity: 'order', amount: 10000, currency: 'INR', status: 'created' };
    assert.equal(validateRazorpayOrderForAttempt({ providerOrder: good as any, expectedAmountMinor: 10000 }).ok, true);
    assert.equal(validateRazorpayOrderForAttempt({ providerOrder: { ...good, amount: 9999 } as any, expectedAmountMinor: 10000 }).ok, false);
    assert.equal(validateRazorpayOrderForAttempt({ providerOrder: { ...good, currency: 'USD' } as any, expectedAmountMinor: 10000 }).ok, false);
    assert.equal(validateRazorpayOrderForAttempt({ providerOrder: { ...good, status: 'paid' } as any, expectedAmountMinor: 10000 }).ok, false);
    assert.equal(validateRazorpayOrderForAttempt({ providerOrder: { ...good, entity: 'payment' } as any, expectedAmountMinor: 10000 }).ok, false);
    passed.push('provider-order-validation');
  }

  // 6. Provider payment validation: authorized is never captured; amount/order/currency enforced
  {
    const good = {
      id: 'pay_1',
      entity: 'payment',
      amount: 10000,
      currency: 'INR',
      status: 'captured',
      order_id: 'order_1',
      captured: true
    };
    assert.equal(
      validateRazorpayPaymentForAttempt({ payment: good as any, expectedOrderId: 'order_1', expectedAmountMinor: 10000 }).ok,
      true
    );
    assert.equal(
      (validateRazorpayPaymentForAttempt({ payment: { ...good, order_id: 'order_2' } as any, expectedOrderId: 'order_1', expectedAmountMinor: 10000 }) as any).code,
      'PAYMENT_ORDER_MISMATCH'
    );
    assert.equal(
      (validateRazorpayPaymentForAttempt({ payment: { ...good, amount: 9999 } as any, expectedOrderId: 'order_1', expectedAmountMinor: 10000 }) as any).code,
      'PAYMENT_AMOUNT_MISMATCH'
    );
    assert.equal(
      (validateRazorpayPaymentForAttempt({ payment: { ...good, currency: 'USD' } as any, expectedOrderId: 'order_1', expectedAmountMinor: 10000 }) as any).code,
      'PAYMENT_CURRENCY_MISMATCH'
    );
    assert.equal(
      (validateRazorpayPaymentForAttempt({ payment: { ...good, status: 'failed' } as any, expectedOrderId: 'order_1', expectedAmountMinor: 10000 }) as any).code,
      'PAYMENT_PROVIDER_FAILED'
    );
    assert.equal(
      (validateRazorpayPaymentForAttempt({ payment: { ...good, status: 'authorized', captured: false } as any, expectedOrderId: 'order_1', expectedAmountMinor: 10000 }) as any).code,
      'PAYMENT_NOT_CAPTURED'
    );
    passed.push('provider-payment-validation-authorized-not-captured');
  }

  // 7. Input parsing & idempotency key bounds
  {
    assert.equal(parsePaymentIdempotencyKey(undefined, undefined), null);
    assert.equal(parsePaymentIdempotencyKey('  abc  ', undefined), 'abc');
    assert.equal(parsePaymentIdempotencyKey(undefined, 'hdr-key'), 'hdr-key');
    assert.throws(() => parsePaymentIdempotencyKey('x'.repeat(121), undefined), (e: unknown) => e instanceof OrderPaymentDomainError);
    assert.throws(() => parsePaymentIdempotencyKey(42, undefined), (e: unknown) => e instanceof OrderPaymentDomainError);

    const okVerify = parsePaymentVerificationInput({
      razorpayOrderId: 'order_1',
      razorpayPaymentId: 'pay_1',
      razorpaySignature: 'A'.repeat(64)
    });
    assert.equal(okVerify.razorpaySignature, 'a'.repeat(64));
    const snakeVerify = parsePaymentVerificationInput({
      razorpay_order_id: 'order_1',
      razorpay_payment_id: 'pay_1',
      razorpay_signature: 'B'.repeat(64)
    });
    assert.equal(snakeVerify.razorpayOrderId, 'order_1', 'accepts Razorpay snake_case order id');
    assert.equal(snakeVerify.razorpayPaymentId, 'pay_1');
    assert.equal(snakeVerify.razorpaySignature, 'b'.repeat(64));
    assert.throws(() => parsePaymentVerificationInput({ razorpayOrderId: 'order_1', razorpayPaymentId: 'pay_1', razorpaySignature: 'short' }), OrderPaymentDomainError);
    assert.throws(() => parsePaymentVerificationInput({ razorpayOrderId: '', razorpayPaymentId: 'pay_1', razorpaySignature: 'a'.repeat(64) }), OrderPaymentDomainError);
    passed.push('payment-input-parsing');
  }

  // 8. Notification rendering for captured/failed events (no secrets, no raw provider data)
  {
    const mkEvent = (eventType: string, payload: Record<string, unknown>): ClaimedOutboxEvent =>
      ({
        id: 'evt_1',
        eventType,
        payload,
        recipientRole: 'BUYER',
        storeBusinessName: 'Alpha Mart'
      }) as unknown as ClaimedOutboxEvent;

    const captured = renderOwnerNotificationContent(mkEvent('ORDER_PAYMENT_CAPTURED', { orderId: 'abcdef12-3456', amountMinor: 12345 }));
    assert.ok(captured.title.includes('Payment Successful'));
    assert.ok(captured.message.includes('₹123.45'));
    assert.ok(!/razorpay|pay_|order_|signature/i.test(captured.message), 'must not leak provider identifiers');

    const ownerCaptured = renderOwnerNotificationContent({
      ...mkEvent('ORDER_PAYMENT_CAPTURED', { orderId: 'abcdef12-3456', amountMinor: 12345 }),
      recipientRole: 'OWNER'
    } as unknown as ClaimedOutboxEvent);
    assert.ok(ownerCaptured.title.includes('Payment Received'), 'seller-owner title');
    assert.ok(/prepare the order/i.test(ownerCaptured.message), 'seller-owner action-oriented copy');
    assert.ok(!/razorpay|pay_|order_|signature/i.test(ownerCaptured.message), 'owner copy must not leak provider identifiers');

    const failed = renderOwnerNotificationContent(mkEvent('ORDER_PAYMENT_FAILED', { orderId: 'abcdef12-3456' }));
    assert.ok(failed.title.includes('Payment Failed'));
    assert.ok(/retry payment/i.test(failed.message));
    passed.push('notification-rendering');
  }

  // 9. Frontend helpers: status labels, UPI copy, idempotency key persistence
  {
    assert.equal(formatPaymentAttemptStatusLabel('AUTHORIZED'), 'Authorized — confirming capture');
    assert.equal(formatPaymentAttemptStatusLabel('CAPTURED'), 'Payment captured');
    const upi = formatPaymentStatusMeta('PENDING', 'UPI');
    assert.ok(/Pay with UPI after the store accepts/i.test(upi.honestNotice));
    assert.ok(!/not active yet/i.test(upi.honestNotice));

    const storage = new FakeStorage();
    const k1 = getOrCreateOrderPaymentKey('order-123', storage as any);
    const k2 = getOrCreateOrderPaymentKey('order-123', storage as any);
    assert.equal(k1, k2, 'same order reuses the persisted idempotency key');
    assert.ok(k1.startsWith('ord-'));
    clearOrderPaymentKey('order-123', storage as any);
    const k3 = getOrCreateOrderPaymentKey('order-123', storage as any);
    assert.notEqual(k1, k3, 'cleared key yields a fresh key');
    passed.push('frontend-payment-helpers');
  }

  // 10. Rate limiter in-memory fallback enforces the window then blocks
  {
    const buyerId = crypto.randomUUID();
    const orderId = crypto.randomUUID();
    let last = { allowed: true, retryAfterSeconds: 0 } as { allowed: boolean; retryAfterSeconds: number };
    for (let i = 0; i < ORDER_PAYMENT_CREATE_LIMIT_PER_WINDOW; i++) {
      last = await checkAndConsumeOrderPaymentRateLimit(null, { action: 'create', buyerId, orderId });
      assert.equal(last.allowed, true, `attempt ${i + 1} within limit must be allowed`);
    }
    const blocked = await checkAndConsumeOrderPaymentRateLimit(null, { action: 'create', buyerId, orderId });
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retryAfterSeconds >= 1);
    passed.push('rate-limit-fallback');
  }

  // 11. Migration 013, schema.sql & .env.example safety
  {
    const repoRoot = path.resolve(__dirname, '..', '..');
    const migSql = fs.readFileSync(
      path.join(repoRoot, 'packages/database-schemas/merchant-db/migrations/013_order_payments.sql'),
      'utf8'
    );
    const schemaSql = fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/merchant-db/schema.sql'), 'utf8');
    const envExample = fs.readFileSync(path.join(repoRoot, 'services/api-gateway/.env.example'), 'utf8');

    for (const sql of [migSql, schemaSql]) {
      assert.ok(/CREATE TABLE IF NOT EXISTS order_payment_attempts/.test(sql), 'order_payment_attempts table present');
      assert.ok(/CREATE TABLE IF NOT EXISTS order_payment_webhook_events/.test(sql), 'separate payment webhook inbox present');
      assert.ok(/uq_order_payment_attempt_rzp_order/.test(sql), 'unique provider order id index present');
      assert.ok(/uq_order_payment_attempt_rzp_payment/.test(sql), 'unique provider payment id index present');
      assert.ok(/uq_order_payment_one_captured/.test(sql), 'one captured payment per order index present');
      assert.ok(/guard_order_payment_attempt_mutation/.test(sql), 'immutability trigger present');
      assert.ok(/checkout_signature_verified/.test(sql), 'checkout signature verification audit column present');
      assert.ok(/ORDER_PAYMENT_CAPTURED/.test(sql), 'outbox check extended for payment events');
    }
    // Payment webhook inbox must NOT be the subscription inbox table.
    assert.ok(!/INSERT\s+INTO\s+razorpay_webhook_events/i.test(migSql), 'payment migration must not touch subscription inbox');
    assert.ok(/RAZORPAY_PAYMENT_WEBHOOK_SECRET=/.test(envExample), '.env.example documents payment webhook secret');
    assert.ok(/ORDER_PAYMENT_WORKER_ENABLED=false/.test(envExample), '.env.example keeps payment worker OFF by default');
    assert.ok(!/rzp_live_[A-Za-z0-9]{10,}/.test(envExample), '.env.example must never contain real live keys');
    passed.push('migration-schema-env-safety');
  }

  console.log(`ALL ${passed.length} PHASE 2.4B UNIT TEST GROUPS PASSED: ${passed.join(', ')}`);
}

runUnitTests().catch((err) => {
  console.error('UNIT TEST FAILURE:', err);
  process.exit(1);
});
