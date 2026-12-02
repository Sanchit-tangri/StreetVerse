import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseGatewayConfig, GatewayConfig } from '../../services/api-gateway/src/config/env';
import {
  buildSubscriptionCheckoutSignaturePayload,
  createRazorpayClient,
  RazorpayProviderError,
  resolveRazorpayCredentials,
  scrubRazorpayPayload,
  verifyRazorpayWebhookSignature,
  verifySubscriptionCheckoutSignature
} from '../../services/api-gateway/src/services/razorpayClient';
import {
  assertRazorpayPlanMatchesConfig,
  computeRecurringTotalCount,
  isStoreSubscriptionEntitlementActive,
  isSubscriptionActiveEntitlement,
  mapProviderToLocalSubscriptionStatus,
  SubscriptionDomainError
} from '../../services/api-gateway/src/services/subscriptions';
import { checkAndConsumeBillingRateLimit } from '../../services/api-gateway/src/services/subscriptionRateLimit';
import { renderOwnerNotificationContent } from '../../services/api-gateway/src/services/notificationOutbox';
import {
  formatBillingPeriodLabel,
  formatInrFromMinor,
  formatLocalSubscriptionStatus,
  getSellerBillingErrorMessage,
  isTerminalSubscriptionStatus,
  fetchStoreSubscriptionOverview,
  createStoreSubscriptionApi,
  cancelStoreSubscriptionApi,
  verifyStoreSubscriptionCheckoutApi
} from '../../apps/seller-web/src/utils/sellerBilling';
import { fetchAdminSubscriptionPlans, createAdminSubscriptionPlanApi } from '../../apps/seller-web/src/utils/adminBilling';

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

async function runUnitTests(): Promise<void> {
  const passed: string[] = [];

  // 1. Env config defaults: SUBSCRIPTION_ENFORCEMENT_ENABLED defaults OFF, recurring max years bounded
  {
    const cfg = parseGatewayConfig(makeValidEnv());
    assert.equal(cfg.razorpayMode, 'test');
    assert.equal(cfg.razorpayKeyId, undefined);
    assert.equal(cfg.razorpayKeySecret, undefined);
    assert.equal(cfg.razorpaySubscriptionWebhookSecret, undefined);
    assert.equal(cfg.razorpayRecurringMaxYears, 10);
    assert.equal(cfg.subscriptionEnforcementEnabled, false);
    passed.push('env-config-defaults-and-flag-off');
  }

  // 2. Test/live Razorpay credential cross-contamination rejected at parse + resolve time
  {
    assert.throws(
      () => parseGatewayConfig(makeValidEnv({ RAZORPAY_MODE: 'test', RAZORPAY_KEY_ID: 'rzp_live_12345' })),
      /Live RAZORPAY_KEY_ID cannot be used when RAZORPAY_MODE=test/
    );
    assert.throws(
      () => parseGatewayConfig(makeValidEnv({ RAZORPAY_MODE: 'live', RAZORPAY_KEY_ID: 'rzp_test_12345' })),
      /Test RAZORPAY_KEY_ID cannot be used when RAZORPAY_MODE=live/
    );
    assert.throws(
      () => parseGatewayConfig(makeValidEnv({ RAZORPAY_RECURRING_MAX_YEARS: '101' })),
      /cannot exceed Razorpay maximum/
    );

    assert.throws(
      () =>
        resolveRazorpayCredentials({
          razorpayMode: 'test',
          razorpayKeyId: '',
          razorpayKeySecret: ''
        }),
      (e: unknown) => e instanceof RazorpayProviderError && e.code === 'PROVIDER_NOT_CONFIGURED' && e.status === 503
    );

    assert.throws(
      () =>
        resolveRazorpayCredentials({
          razorpayMode: 'test',
          razorpayKeyId: 'rzp_live_abc',
          razorpayKeySecret: 'sec_123'
        }),
      (e: unknown) => e instanceof RazorpayProviderError && e.code === 'PROVIDER_ENVIRONMENT_MISMATCH' && e.status === 503
    );

    const okCreds = resolveRazorpayCredentials({
      razorpayMode: 'test',
      razorpayKeyId: 'rzp_test_abc',
      razorpayKeySecret: 'sec_123'
    });
    assert.equal(okCreds.mode, 'test');
    assert.equal(okCreds.keyId, 'rzp_test_abc');
    passed.push('test-live-provider-isolation');
  }

  // 3. Razorpay REST client sends Basic auth + customer_notify=false + required total_count
  {
    let capturedUrl = '';
    let capturedAuth = '';
    let capturedBody: any = null;

    const client = createRazorpayClient(
      {
        razorpayMode: 'test',
        razorpayKeyId: 'rzp_test_key1',
        razorpayKeySecret: 'rzp_test_sec1'
      },
      {
        fetchImpl: (async (url: any, init: any) => {
          capturedUrl = String(url);
          capturedAuth = String(init?.headers?.Authorization || '');
          capturedBody = init?.body ? JSON.parse(init.body) : null;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              id: 'sub_test_001',
              entity: 'subscription',
              plan_id: 'plan_test_001',
              status: 'created',
              current_start: null,
              current_end: null,
              ended_at: null,
              quantity: 1,
              charge_at: null,
              start_at: null,
              end_at: null,
              paid_count: 0,
              total_count: 120,
              short_url: 'https://rzp.io/i/mock123'
            })
          } as any;
        }) as typeof fetch
      }
    );

    assert.equal(client.isConfigured(), true);
    const sub = await client.createSubscription({
      planId: 'plan_test_001',
      totalCount: 120,
      customerNotify: false,
      notes: { merchant_id: 'm1' }
    });
    assert.equal(sub.id, 'sub_test_001');
    assert.equal(capturedUrl, 'https://api.razorpay.com/v1/subscriptions');
    assert.equal(
      capturedAuth,
      `Basic ${Buffer.from('rzp_test_key1:rzp_test_sec1', 'utf8').toString('base64')}`
    );
    assert.equal(capturedBody.plan_id, 'plan_test_001');
    assert.equal(capturedBody.total_count, 120);
    assert.equal(capturedBody.quantity, 1);
    assert.equal(capturedBody.customer_notify, false);
    passed.push('razorpay-client-auth-and-payload');
  }

  // 4. Plan provider matching rules (period, interval, INR currency, exact paise amount)
  {
    const basePlan = {
      id: 'plan_test_999',
      entity: 'plan',
      interval: 1,
      period: 'monthly',
      item: { name: 'Merchant Monthly', amount: 49900, currency: 'INR' }
    };
    assertRazorpayPlanMatchesConfig({
      providerPlan: basePlan,
      expectedBillingPeriod: 'MONTHLY',
      expectedIntervalCount: 1,
      expectedPriceMinor: 49900
    });

    assert.throws(
      () =>
        assertRazorpayPlanMatchesConfig({
          providerPlan: { ...basePlan, item: { name: 'Merchant Monthly', amount: 99900, currency: 'INR' } },
          expectedBillingPeriod: 'MONTHLY',
          expectedIntervalCount: 1,
          expectedPriceMinor: 49900
        }),
      (e: unknown) => e instanceof SubscriptionDomainError && e.code === 'PROVIDER_PLAN_MISMATCH' && e.status === 422
    );

    assert.throws(
      () =>
        assertRazorpayPlanMatchesConfig({
          providerPlan: { ...basePlan, period: 'yearly' },
          expectedBillingPeriod: 'MONTHLY',
          expectedIntervalCount: 1,
          expectedPriceMinor: 49900
        }),
      (e: unknown) => e instanceof SubscriptionDomainError && e.code === 'PROVIDER_PLAN_MISMATCH'
    );

    assert.throws(
      () =>
        assertRazorpayPlanMatchesConfig({
          providerPlan: { ...basePlan, item: { name: 'USD Plan', amount: 49900, currency: 'USD' } },
          expectedBillingPeriod: 'MONTHLY',
          expectedIntervalCount: 1,
          expectedPriceMinor: 49900
        }),
      (e: unknown) => e instanceof SubscriptionDomainError && e.code === 'PROVIDER_PLAN_MISMATCH'
    );

    assert.equal(computeRecurringTotalCount({ billingPeriod: 'MONTHLY', intervalCount: 1, maxYears: 10 }), 120);
    assert.equal(computeRecurringTotalCount({ billingPeriod: 'YEARLY', intervalCount: 1, maxYears: 10 }), 10);
    assert.equal(computeRecurringTotalCount({ billingPeriod: 'MONTHLY', intervalCount: 3, maxYears: 10 }), 40);
    passed.push('plan-provider-matching-and-total-count');
  }

  // 5. Status mapping & entitlement invariant (ONLY ACTIVE grants entitlement)
  {
    assert.equal(mapProviderToLocalSubscriptionStatus('PENDING_INIT'), 'AWAITING_AUTHORISATION');
    assert.equal(mapProviderToLocalSubscriptionStatus('created'), 'AWAITING_AUTHORISATION');
    assert.equal(mapProviderToLocalSubscriptionStatus('authenticated'), 'AUTHORISED_PENDING_ACTIVATION');
    assert.equal(mapProviderToLocalSubscriptionStatus('active'), 'ACTIVE');
    assert.equal(mapProviderToLocalSubscriptionStatus('pending'), 'PAYMENT_ATTENTION_REQUIRED');
    assert.equal(mapProviderToLocalSubscriptionStatus('halted'), 'HALTED');
    assert.equal(mapProviderToLocalSubscriptionStatus('cancelled'), 'CANCELLED');
    assert.equal(mapProviderToLocalSubscriptionStatus('completed'), 'COMPLETED');
    assert.equal(mapProviderToLocalSubscriptionStatus('expired'), 'EXPIRED');
    assert.equal(mapProviderToLocalSubscriptionStatus('FAILED_INIT'), 'CREATION_FAILED');

    assert.equal(isSubscriptionActiveEntitlement('ACTIVE'), true);
    for (const s of [
      'AWAITING_AUTHORISATION',
      'AUTHORISED_PENDING_ACTIVATION',
      'PAYMENT_ATTENTION_REQUIRED',
      'HALTED',
      'CANCELLED',
      'COMPLETED',
      'EXPIRED',
      'CREATION_FAILED'
    ] as const) {
      assert.equal(isSubscriptionActiveEntitlement(s), false);
    }
    passed.push('status-mapping-and-active-entitlement-rule');
  }

  // 6. Webhook HMAC-SHA256 verification over raw bytes + payload scrubbing
  {
    const secret = 'whsec_test_secret_123456';
    const rawBody = Buffer.from('{"event":"subscription.activated","created_at":1700000000}', 'utf8');
    const validSig = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');

    assert.deepEqual(
      verifyRazorpayWebhookSignature({ rawBody, signatureHeader: validSig, webhookSecret: secret }),
      { valid: true }
    );
    assert.equal(
      verifyRazorpayWebhookSignature({ rawBody, signatureHeader: '0'.repeat(64), webhookSecret: secret }).valid,
      false
    );
    assert.equal(
      verifyRazorpayWebhookSignature({
        rawBody: Buffer.from('{"event": "subscription.activated","created_at":1700000000}', 'utf8'),
        signatureHeader: validSig,
        webhookSecret: secret
      }).valid,
      false
    );
    assert.equal(
      verifyRazorpayWebhookSignature({ rawBody, signatureHeader: 'not-hex', webhookSecret: secret }).valid,
      false
    );

    const scrubbed = scrubRazorpayPayload({
      id: 'pay_123',
      card: { last4: '1111' },
      vpa: 'merchant@upi',
      bank: 'HDFC',
      token_id: 'tok_abc',
      nested: { key_secret: 'shh', amount: 49900 }
    });
    assert.equal((scrubbed as any).card, '[REDACTED]');
    assert.equal((scrubbed as any).vpa, '[REDACTED]');
    assert.equal((scrubbed as any).bank, '[REDACTED]');
    assert.equal((scrubbed as any).token_id, '[REDACTED]');
    assert.equal((scrubbed as any).nested.key_secret, '[REDACTED]');
    assert.equal((scrubbed as any).nested.amount, 49900);

    // Subscription Checkout HMAC (`<subscription_id>|<payment_id>`)
    const keySec = 'rzp_sub_checkout_secret_123';
    const subPayload = buildSubscriptionCheckoutSignaturePayload({
      razorpaySubscriptionId: 'sub_Demo123',
      razorpayPaymentId: 'pay_Demo456'
    });
    assert.equal(subPayload, 'sub_Demo123|pay_Demo456');
    const validSubCheckoutSig = crypto.createHmac('sha256', keySec).update(subPayload).digest('hex');
    assert.deepEqual(
      verifySubscriptionCheckoutSignature({
        razorpaySubscriptionId: 'sub_Demo123',
        razorpayPaymentId: 'pay_Demo456',
        signature: validSubCheckoutSig,
        keySecret: keySec
      }),
      { valid: true }
    );
    // Swapped order `<payment_id>|<subscription_id>` must fail
    const swappedSig = crypto.createHmac('sha256', keySec).update('pay_Demo456|sub_Demo123').digest('hex');
    assert.equal(
      verifySubscriptionCheckoutSignature({
        razorpaySubscriptionId: 'sub_Demo123',
        razorpayPaymentId: 'pay_Demo456',
        signature: swappedSig,
        keySecret: keySec
      }).valid,
      false
    );
    passed.push('webhook-hmac-and-payload-scrubbing');
  }

  // 7. Billing rate limiter (ioredis eval signature + memory fallback)
  {
    let redisCalls = 0;
    const mockRedis = {
      status: 'ready',
      eval: async (_script: string, numKeys: number, ...args: (string | number)[]) => {
        assert.equal(numKeys, 1);
        assert.equal(args.length, 2);
        redisCalls += 1;
        return [redisCalls, 300];
      }
    };

    for (let i = 0; i < 3; i++) {
      const check = await checkAndConsumeBillingRateLimit(mockRedis as any, {
        action: 'create',
        storeId: '11111111-1111-4111-8111-111111111111',
        sellerAccountId: '22222222-2222-4222-8222-222222222222',
        maxAttempts: 2
      });
      assert.equal(check.allowed, i < 2);
    }

    // Memory fallback when redis is null
    const storeId = `mem-${crypto.randomUUID()}`;
    const sellerId = `sel-${crypto.randomUUID()}`;
    const r1 = await checkAndConsumeBillingRateLimit(null, {
      action: 'cancel',
      storeId,
      sellerAccountId: sellerId,
      maxAttempts: 1,
      windowSeconds: 60
    });
    const r2 = await checkAndConsumeBillingRateLimit(null, {
      action: 'cancel',
      storeId,
      sellerAccountId: sellerId,
      maxAttempts: 1,
      windowSeconds: 60
    });
    assert.equal(r1.allowed, true);
    assert.equal(r2.allowed, false);
    assert.ok(r2.retryAfterSeconds > 0);
    passed.push('billing-rate-limiter-redis-and-fallback');
  }

  // 8. Feature flag helper: OFF by default never blocks stores; ON checks ACTIVE subscription
  {
    const offRes = await isStoreSubscriptionEntitlementActive(
      { query: async () => { throw new Error('Should not query DB when enforcement is OFF'); } } as any,
      { subscriptionEnforcementEnabled: false, razorpayMode: 'test' },
      '11111111-1111-4111-8111-111111111111'
    );
    assert.deepEqual(offRes, { enforcementEnabled: false, entitled: true, reason: null });

    const onDenied = await isStoreSubscriptionEntitlementActive(
      { query: async () => ({ rows: [] }) } as any,
      { subscriptionEnforcementEnabled: true, razorpayMode: 'test' },
      '11111111-1111-4111-8111-111111111111'
    );
    assert.deepEqual(onDenied, {
      enforcementEnabled: true,
      entitled: false,
      reason: 'SUBSCRIPTION_ENTITLEMENT_REQUIRED'
    });

    const onGranted = await isStoreSubscriptionEntitlementActive(
      { query: async () => ({ rows: [{ id: 'sub-1' }] }) } as any,
      { subscriptionEnforcementEnabled: true, razorpayMode: 'test' },
      '11111111-1111-4111-8111-111111111111'
    );
    assert.deepEqual(onGranted, { enforcementEnabled: true, entitled: true, reason: null });
    passed.push('feature-flag-entitlement-guard');
  }

  // 9. Notification outbox renders all 8 subscription event types cleanly without secrets
  {
    const subEvents = [
      'SUBSCRIPTION_AUTHORISATION_REQUIRED',
      'SUBSCRIPTION_ACTIVATED',
      'SUBSCRIPTION_CHARGED',
      'SUBSCRIPTION_PAYMENT_FAILED',
      'SUBSCRIPTION_HALTED',
      'SUBSCRIPTION_CANCELLED',
      'SUBSCRIPTION_COMPLETED',
      'SUBSCRIPTION_EXPIRED'
    ] as const;

    for (const eventType of subEvents) {
      const rendered = renderOwnerNotificationContent({
        id: crypto.randomUUID(),
        merchantId: crypto.randomUUID(),
        eventType,
        recipientRole: 'OWNER',
        payload: {
          businessName: 'Sunrise Mart',
          planName: 'Growth Monthly',
          priceMinor: 49900
        }
      });
      assert.ok(rendered.title.includes('Sunrise Mart'), `${eventType} title should include store name`);
      assert.ok(rendered.message.includes('Growth Monthly'), `${eventType} message should include plan name`);
      assert.ok(!rendered.emailText.includes('rzp_test_'), 'Must never include Razorpay keys in email');
    }
    passed.push('subscription-notification-outbox-rendering');
  }

  // 10. Frontend Seller & Admin Billing client guards (OWNER-only, no hardcoded prices, permission guards)
  {
    const staffStore = {
      id: '11111111-1111-4111-8111-111111111111',
      businessName: 'Test Store',
      category: 'GROCERY',
      upiVpa: 'test@upi',
      address: 'Road 1',
      pincode: '411001',
      isOpen: true,
      membershipId: 'mem-1',
      role: 'STAFF' as const,
      permissions: ['ORDER_MANAGE' as const]
    };
    const fakeJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig';

    const staffOv = await fetchStoreSubscriptionOverview({ token: fakeJwt, activeStore: staffStore });
    assert.equal(staffOv.ok, false);
    assert.equal(staffOv.status, 403);
    assert.equal(staffOv.code, 'BILLING_OWNER_REQUIRED');

    const staffCreate = await createStoreSubscriptionApi({
      token: fakeJwt,
      activeStore: staffStore,
      planId: 'plan-1'
    });
    assert.equal(staffCreate.status, 403);

    const staffCancel = await cancelStoreSubscriptionApi({
      token: fakeJwt,
      activeStore: staffStore,
      subscriptionId: 'sub-1',
      cancelAtCycleEnd: false
    });
    assert.equal(staffCancel.status, 403);

    const staffVerify = await verifyStoreSubscriptionCheckoutApi({
      token: fakeJwt,
      activeStore: staffStore,
      subscriptionId: 'sub-1',
      razorpaySubscriptionId: 'sub_Demo1',
      razorpayPaymentId: 'pay_Demo1',
      razorpaySignature: 'a'.repeat(64)
    });
    assert.equal(staffVerify.status, 403);
    assert.equal(staffVerify.code, 'BILLING_OWNER_REQUIRED');

    const reviewerAdmin = {
      id: 'adm-1',
      email: 'rev@sv.test',
      fullName: 'Reviewer',
      role: 'KYC_REVIEWER' as const,
      permissions: ['KYC_QUEUE_READ' as const]
    };
    const adminCreateDenied = await createAdminSubscriptionPlanApi({
      apiUrl: 'http://127.0.0.1:5000',
      token: fakeJwt,
      admin: reviewerAdmin,
      payload: {
        planCode: 'PRO',
        displayName: 'Pro',
        billingPeriod: 'MONTHLY',
        intervalCount: 1,
        priceMinor: 49900,
        razorpayPlanId: 'plan_123456',
        activate: true
      }
    });
    assert.equal(adminCreateDenied.status, 403);
    assert.equal(adminCreateDenied.code, 'ADMIN_PERMISSION_REQUIRED');

    assert.equal(formatInrFromMinor(49900), '₹499.00');
    assert.equal(formatBillingPeriodLabel('MONTHLY', 1), 'Monthly');
    assert.equal(formatBillingPeriodLabel('YEARLY', 2), 'Every 2 years');
    assert.equal(formatLocalSubscriptionStatus('ACTIVE'), 'Active');
    assert.equal(isTerminalSubscriptionStatus('CANCELLED'), true);
    assert.equal(isTerminalSubscriptionStatus('ACTIVE'), false);
    assert.ok(
      getSellerBillingErrorMessage({ error: '', code: 'SUBSCRIPTION_NOT_CANCELLABLE', status: 409 }, 'err').includes(
        'terminal'
      )
    );
    passed.push('frontend-billing-clients-and-guards');
  }

  // 11. Migration 012 & schema.sql contain zero pre-seeded plan prices + correct .env.example safety
  {
    const repoRoot = path.resolve(__dirname, '..', '..');
    const migSql = fs.readFileSync(
      path.join(repoRoot, 'packages/database-schemas/merchant-db/migrations/012_merchant_subscriptions.sql'),
      'utf8'
    );
    const schemaSql = fs.readFileSync(
      path.join(repoRoot, 'packages/database-schemas/merchant-db/schema.sql'),
      'utf8'
    );
    const envExample = fs.readFileSync(path.join(repoRoot, 'services/api-gateway/.env.example'), 'utf8');

    assert.ok(!/INSERT\s+INTO\s+merchant_subscription_plans/i.test(migSql), 'Migration 012 must not pre-seed paid plans');
    assert.ok(!/INSERT\s+INTO\s+merchant_subscription_plans/i.test(schemaSql), 'schema.sql must not pre-seed paid plans');
    assert.ok(/SUBSCRIPTION_ENFORCEMENT_ENABLED=false/.test(envExample), '.env.example must keep enforcement OFF');
    assert.ok(!/rzp_live_[A-Za-z0-9]{10,}/.test(envExample), '.env.example must never contain real live keys');
    passed.push('zero-preseeded-prices-and-env-safety');
  }

  console.log(`ALL ${passed.length} PHASE 2.4A UNIT TEST GROUPS PASSED: ${passed.join(', ')}`);
}

runUnitTests().catch((err) => {
  console.error('UNIT TEST FAILURE:', err);
  process.exit(1);
});
