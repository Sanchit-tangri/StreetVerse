/**
 * Phase 2.10 Unit Tests:
 * Marketplace Financial Ledger, Razorpay Route Linked Accounts,
 * Split Safety, Settlement Eligibility, Timeout Reconciliation & Refunds/Reversals.
 *
 * Pure deterministic checks (no database or live Razorpay HTTP calls required).
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseGatewayConfig } from '../../services/api-gateway/src/config/env';
import {
  createRazorpayClient,
  scrubRazorpayPayload,
  verifyRazorpayWebhookSignature
} from '../../services/api-gateway/src/services/razorpayClient';
import {
  computeMarketplaceSplitMinor,
  evaluateTransferEligibility,
  mapRazorpayRouteAccountStatus,
  parseRouteOnboardingInput,
  SettlementDomainError
} from '../../services/api-gateway/src/services/marketplaceSettlement';
import {
  fetchSellerPayoutOverview,
  submitSellerRouteOnboardingApi,
  syncSellerRouteAccountApi
} from '../../apps/seller-web/src/utils/sellerBilling';
import {
  executeAdminSettlementTransferApi,
  fetchAdminFinanceOverview,
  initiateAdminOrderRefundApi,
  linkAdminSellerPayoutAccountApi,
  reconcileAdminTransferApi,
  syncAdminTransferSettlementApi
} from '../../apps/seller-web/src/utils/adminBilling';

const repoRoot = path.resolve(__dirname, '..', '..');

async function run(): Promise<void> {
  const passed: string[] = [];

  // 1. Env defaults fail closed for Route & Commission
  {
    const baseEnv: NodeJS.ProcessEnv = {
      NODE_ENV: 'test',
      ALLOWED_ORIGINS: 'http://localhost:3001',
      JWT_SECRET: 'super-strong-random-test-secret-with-more-than-32-chars-ok',
      CUSTOMER_DB_URL: 'postgresql://postgres:postgres@localhost:5433/cust',
      MERCHANT_DB_URL: 'postgresql://postgres:postgres@localhost:5434/merch'
    };

    const cfg = parseGatewayConfig(baseEnv);
    assert.equal(cfg.razorpayRouteEnabled, false, 'RAZORPAY_ROUTE_ENABLED must default false');
    assert.equal(
      cfg.razorpayRouteLinkedAccountApiEnabled,
      false,
      'RAZORPAY_ROUTE_LINKED_ACCOUNT_API_ENABLED must default false'
    );
    assert.equal(cfg.platformCommissionEnabled, false, 'PLATFORM_COMMISSION_ENABLED must default false');
    assert.equal(cfg.platformCommissionBps, 0, 'PLATFORM_COMMISSION_BPS must default 0');
    assert.equal(cfg.subscriptionEnforcementEnabled, false);

    const cfgApiOn = parseGatewayConfig({
      ...baseEnv,
      RAZORPAY_ROUTE_LINKED_ACCOUNT_API_ENABLED: 'true'
    });
    assert.equal(cfgApiOn.razorpayRouteLinkedAccountApiEnabled, true);

    assert.throws(
      () => parseGatewayConfig({ ...baseEnv, PLATFORM_COMMISSION_BPS: '250' }),
      /Non-zero PLATFORM_COMMISSION_BPS is forbidden/
    );
    assert.throws(
      () => parseGatewayConfig({ ...baseEnv, PLATFORM_COMMISSION_ENABLED: 'true', PLATFORM_COMMISSION_BPS: '15000' }),
      /Invalid PLATFORM_COMMISSION_BPS/
    );
    passed.push('route-and-commission-fail-closed-defaults');
  }

  // 2. Integer paise split math preserves commission=0 until explicitly enabled
  {
    const unconfigured = computeMarketplaceSplitMinor({ grossAmountMinor: 49900 });
    assert.equal(unconfigured.commissionStatus, 'UNCONFIGURED');
    assert.equal(unconfigured.commissionBps, 0);
    assert.equal(unconfigured.platformCommissionMinor, 0);
    assert.equal(unconfigured.sellerPayableMinor, 49900);

    const enabledZero = computeMarketplaceSplitMinor({
      grossAmountMinor: 49900,
      platformCommissionEnabled: true,
      platformCommissionBps: 0
    });
    assert.equal(enabledZero.commissionStatus, 'DISABLED');
    assert.equal(enabledZero.platformCommissionMinor, 0);
    assert.equal(enabledZero.sellerPayableMinor, 49900);

    const explicit = computeMarketplaceSplitMinor({
      grossAmountMinor: 10005,
      platformCommissionEnabled: true,
      platformCommissionBps: 250 // 2.5%
    });
    assert.equal(explicit.commissionStatus, 'APPLIED');
    assert.equal(explicit.platformCommissionMinor, 250);
    assert.equal(explicit.sellerPayableMinor, 9755);
    assert.equal(explicit.platformCommissionMinor + explicit.sellerPayableMinor, explicit.grossAmountMinor);

    assert.throws(() => computeMarketplaceSplitMinor({ grossAmountMinor: 0 }), SettlementDomainError);
    assert.throws(() => computeMarketplaceSplitMinor({ grossAmountMinor: 100.5 }), SettlementDomainError);
    passed.push('paise-split-math-and-zero-commission-policy');
  }

  // 3. Linked account status separation (never treats StreetVerse KYC as Route activation)
  {
    const requested = mapRazorpayRouteAccountStatus({
      account: { status: 'created' },
      product: { activation_status: 'requested' }
    });
    assert.equal(requested.onboardingStatus, 'SUBMITTED');
    assert.equal(requested.activationStatus, 'PENDING_KYC');

    const review = mapRazorpayRouteAccountStatus({
      account: { status: 'created' },
      product: { activation_status: 'under_review' }
    });
    assert.equal(review.onboardingStatus, 'UNDER_REVIEW');
    assert.equal(review.activationStatus, 'PENDING_KYC');

    const clarify = mapRazorpayRouteAccountStatus({
      account: { status: 'created' },
      product: {
        activation_status: 'needs_clarification',
        requirements: [{ field_reference: 'bank_proof_document' }]
      }
    });
    assert.equal(clarify.onboardingStatus, 'NEEDS_CLARIFICATION');
    assert.equal(clarify.activationStatus, 'INACTIVE');
    assert.match(clarify.clarificationReason || '', /bank_proof_document/);

    const active = mapRazorpayRouteAccountStatus({
      account: { status: 'activated' },
      product: { activation_status: 'activated' }
    });
    assert.equal(active.onboardingStatus, 'ACTIVATED');
    assert.equal(active.activationStatus, 'ACTIVATED');

    const suspended = mapRazorpayRouteAccountStatus({
      account: { status: 'suspended' },
      product: { activation_status: 'activated' }
    });
    assert.equal(suspended.onboardingStatus, 'SUSPENDED');
    assert.equal(suspended.activationStatus, 'SUSPENDED');
    passed.push('linked-account-state-decoupling');
  }

  // 4. Transfer eligibility guard enforces Route flag, activation, order/payment/delivery states & reconciliation
  {
    const baseInput = {
      routeEnabled: true,
      orderStatus: 'ACCEPTED',
      paymentStatus: 'COMPLETED',
      deliverySimulationStatus: null,
      settlementStatus: 'ELIGIBLE' as const,
      sellerPayableMinor: 25000,
      transferredAmountMinor: 0,
      refundedAmountMinor: 0,
      commissionStatus: 'UNCONFIGURED' as const,
      payoutAccount: {
        onboardingStatus: 'ACTIVATED' as const,
        activationStatus: 'ACTIVATED' as const,
        razorpayAccountId: 'acc_MockRoute01'
      }
    };

    const ok = evaluateTransferEligibility(baseInput);
    assert.equal(ok.eligible, true);
    if (ok.eligible) assert.equal(ok.transferAmountMinor, 25000);

    const routeDisabled = evaluateTransferEligibility({ ...baseInput, routeEnabled: false });
    assert.equal(routeDisabled.eligible, false);
    if (!routeDisabled.eligible) assert.equal(routeDisabled.code, 'ROUTE_NOT_ENABLED');

    const notActivated = evaluateTransferEligibility({
      ...baseInput,
      payoutAccount: {
        onboardingStatus: 'UNDER_REVIEW',
        activationStatus: 'PENDING_KYC',
        razorpayAccountId: 'acc_MockRoute01'
      }
    });
    assert.equal(notActivated.eligible, false);
    if (!notActivated.eligible) assert.equal(notActivated.code, 'LINKED_ACCOUNT_NOT_ACTIVATED');

    const deliveryException = evaluateTransferEligibility({
      ...baseInput,
      deliverySimulationStatus: 'DELIVERY_EXCEPTION'
    });
    assert.equal(deliveryException.eligible, false);
    if (!deliveryException.eligible) assert.equal(deliveryException.code, 'DELIVERY_HOLD_ACTIVE');

    const reconBlocked = evaluateTransferEligibility({
      ...baseInput,
      settlementStatus: 'RECONCILIATION_REQUIRED'
    });
    assert.equal(reconBlocked.eligible, false);
    if (!reconBlocked.eligible) assert.equal(reconBlocked.code, 'SETTLEMENT_IN_PROGRESS_OR_RECONCILIATION');

    const pendingTransferBlocked = evaluateTransferEligibility({
      ...baseInput,
      settlementStatus: 'TRANSFER_PENDING'
    });
    assert.equal(pendingTransferBlocked.eligible, false);
    if (!pendingTransferBlocked.eligible) {
      assert.equal(pendingTransferBlocked.code, 'SETTLEMENT_IN_PROGRESS_OR_RECONCILIATION');
    }

    const partialRefundAdjusted = evaluateTransferEligibility({
      ...baseInput,
      refundedAmountMinor: 5000
    });
    assert.equal(partialRefundAdjusted.eligible, true);
    if (partialRefundAdjusted.eligible) assert.equal(partialRefundAdjusted.transferAmountMinor, 20000);
    passed.push('settlement-transfer-eligibility-gates');
  }

  // 5. Razorpay v2 vs v1 REST URL routing & sensitive bank/PAN payload scrubbing
  {
    const seenUrls: Array<{ method: string; url: string; body?: string }> = [];
    const client = createRazorpayClient(
      {
        razorpayMode: 'test',
        razorpayKeyId: 'rzp_test_mock_key',
        razorpayKeySecret: 'mock_secret_123456'
      },
      {
        fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
          seenUrls.push({
            method: String(init?.method || 'GET'),
            url: String(url),
            body: typeof init?.body === 'string' ? init.body : undefined
          });
          if (String(url).includes('/v2/accounts/acc_1/products')) {
            return new Response(JSON.stringify({ id: 'prd_1', activation_status: 'under_review' }), { status: 200 });
          }
          if (String(url).includes('/v2/accounts')) {
            return new Response(JSON.stringify({ id: 'acc_1', status: 'created' }), { status: 200 });
          }
          if (String(url).includes('/v1/transfers/trf_1')) {
            return new Response(
              JSON.stringify({
                id: 'trf_1',
                entity: 'transfer',
                status: 'processed',
                amount: 10000,
                currency: 'INR',
                fees: 295,
                tax: 53,
                settlement_status: 'settled',
                recipient_settlement_id: 'setl_mock_99'
              }),
              { status: 200 }
            );
          }
          return new Response(
            JSON.stringify({ items: [{ id: 'trf_1', entity: 'transfer', status: 'created', amount: 10000, currency: 'INR', fees: 295, tax: 53, settlement_status: 'pending' }] }),
            { status: 200 }
          );
        }) as typeof fetch
      }
    );

    await client.createLinkedAccount!({
      email: 'owner@kirana.test',
      phone: '9876543210',
      legalBusinessName: 'Demo Kirana',
      businessType: 'proprietorship',
      contactName: 'Owner',
      referenceId: 'sv_merch_1234',
      profile: {
        category: 'ecommerce',
        subcategory: 'grocery',
        addresses: {
          registered: {
            street1: '12 Main Rd',
            city: 'Pune',
            state: 'MH',
            postal_code: '411001',
            country: 'IN'
          }
        }
      },
      legalInfo: { pan: 'ABCDE1234F' }
    });
    await client.updateRouteProduct!('acc_1', 'prd_1', {
      beneficiaryName: 'Owner',
      accountNumber: '123456789012',
      ifscCode: 'HDFC0001234'
    });
    await client.createPaymentTransfer!('pay_1', {
      transfers: [{ account: 'acc_1', amount: 10000, currency: 'INR' }]
    });
    const expandedTransfer = await client.fetchTransfer!('trf_1', { expandRecipientSettlement: true });
    assert.equal(expandedTransfer.fees, 295);
    assert.equal(expandedTransfer.settlement_status, 'settled');
    assert.equal(expandedTransfer.recipient_settlement_id, 'setl_mock_99');

    assert.equal(seenUrls[0].url, 'https://api.razorpay.com/v2/accounts');
    const createBody = JSON.parse(seenUrls[0].body || '{}');
    assert.equal(createBody.profile?.category, 'ecommerce');
    assert.equal(createBody.legal_info?.pan, 'ABCDE1234F');
    assert.equal(seenUrls[1].method, 'PATCH');
    assert.equal(seenUrls[1].url, 'https://api.razorpay.com/v2/accounts/acc_1/products/prd_1');
    assert.equal(seenUrls[2].url, 'https://api.razorpay.com/v1/payments/pay_1/transfers');
    assert.equal(seenUrls[3].url, 'https://api.razorpay.com/v1/transfers/trf_1?expand[]=recipient_settlement');

    const scrubbed = scrubRazorpayPayload({
      id: 'acc_1',
      settlements: { account_number: '123456789012', ifsc_code: 'HDFC0001234' },
      kyc: { pan: 'ABCDE1234F' },
      legal_info: { pan: 'ABCDE1234F', gst: '27ABCDE1234F1Z5' },
      nested: { upi: { vpa: 'user@upi' }, secret: 'topsecret' }
    });
    assert.equal((scrubbed as any).settlements, '[REDACTED]');
    assert.equal((scrubbed as any).kyc.pan, '[REDACTED]');
    assert.equal((scrubbed as any).legal_info.pan, '[REDACTED]');
    assert.equal((scrubbed as any).nested.upi, '[REDACTED]');
    assert.equal((scrubbed as any).nested.secret, '[REDACTED]');

    // Dashboard-assisted intake accepts optional hints without raw full bank details
    const dashParsed = parseRouteOnboardingInput(
      {
        legalBusinessName: 'Kirana',
        businessType: 'proprietorship',
        contactName: 'Owner',
        contactEmail: 'owner@example.com',
        contactPhone: '9876543210',
        bankAccountLast4Hint: '7890',
        bankIfscPrefixHint: 'hdfc',
        pan: 'ABCDE1234F'
      },
      { requireFullBankForApi: false }
    );
    assert.equal(dashParsed.bankAccountLast4Hint, '7890');
    assert.equal(dashParsed.bankIfscPrefixHint, 'HDFC••••');

    assert.throws(
      () =>
        parseRouteOnboardingInput(
          {
            legalBusinessName: 'Kirana',
            businessType: 'proprietorship',
            contactName: 'Owner',
            contactEmail: 'owner@example.com',
            contactPhone: '9876543210',
            beneficiaryName: 'Owner',
            accountNumber: '1234567890',
            ifscCode: 'BADIFSC'
          },
          { requireFullBankForApi: true }
        ),
      SettlementDomainError
    );
    passed.push('razorpay-v2-routing-and-pii-scrubbing');
  }

  // 6. Route webhook raw-body HMAC verification
  {
    const secret = 'route_wh_secret_mock_xyz';
    const rawJson = Buffer.from('{"event":"transfer.processed","payload":{"transfer":{"entity":{"id":"trf_1"}}}}', 'utf8');
    const validSig = crypto.createHmac('sha256', secret).update(rawJson).digest('hex');

    assert.equal(
      verifyRazorpayWebhookSignature({ rawBody: rawJson, signatureHeader: validSig, webhookSecret: secret }).valid,
      true
    );
    const spacedJson = Buffer.from(
      JSON.stringify(JSON.parse(rawJson.toString('utf8')), null, 2),
      'utf8'
    );
    assert.equal(
      verifyRazorpayWebhookSignature({ rawBody: spacedJson, signatureHeader: validSig, webhookSecret: secret }).valid,
      false,
      'Re-serialized JSON bytes must fail raw-body HMAC check'
    );
    passed.push('route-webhook-raw-body-hmac');
  }

  // 7. Frontend Seller & Admin RBAC client guards
  {
    const staffStore = {
      id: '11111111-1111-4111-8111-111111111111',
      businessName: 'Kirana',
      category: 'GROCERY',
      role: 'STAFF' as const,
      isOpen: true,
      isVerified: true,
      onboardingStatus: 'APPROVED',
      permissions: []
    };
    const payoutBlocked = await fetchSellerPayoutOverview({ token: 'a.b.c', activeStore: staffStore });
    assert.equal(payoutBlocked.ok, false);
    assert.equal(payoutBlocked.forbidden, true);
    assert.equal(payoutBlocked.code, 'BILLING_OWNER_REQUIRED');

    const submitBlocked = await submitSellerRouteOnboardingApi({
      token: 'a.b.c',
      activeStore: staffStore,
      payload: {
        legalBusinessName: 'x',
        businessType: 'proprietorship',
        contactName: 'x',
        contactEmail: 'x@example.com',
        contactPhone: '9876543210',
        beneficiaryName: 'x',
        accountNumber: '12345678',
        ifscCode: 'HDFC0001234'
      }
    });
    assert.equal(submitBlocked.forbidden, true);

    const syncBlocked = await syncSellerRouteAccountApi({ token: 'a.b.c', activeStore: staffStore });
    assert.equal(syncBlocked.forbidden, true);

    const limitedAdmin = {
      id: '22222222-2222-4222-8222-222222222222',
      email: 'viewer@streetverse.test',
      fullName: 'Viewer',
      role: 'ADMIN' as const,
      permissions: ['KYC_QUEUE_READ' as const]
    };
    const transferBlocked = await executeAdminSettlementTransferApi({
      apiUrl: 'http://127.0.0.1:5000',
      token: 'a.b.c',
      admin: limitedAdmin,
      obligationId: '33333333-3333-4333-8333-333333333333'
    });
    assert.equal(transferBlocked.forbidden, true);
    assert.equal(transferBlocked.code, 'ADMIN_PERMISSION_REQUIRED');

    const reconcileBlocked = await reconcileAdminTransferApi({
      apiUrl: 'http://127.0.0.1:5000',
      token: 'a.b.c',
      admin: limitedAdmin,
      obligationId: '33333333-3333-4333-8333-333333333333'
    });
    assert.equal(reconcileBlocked.forbidden, true);

    const refundBlocked = await initiateAdminOrderRefundApi({
      apiUrl: 'http://127.0.0.1:5000',
      token: 'a.b.c',
      admin: limitedAdmin,
      orderId: '33333333-3333-4333-8333-333333333333',
      reason: 'Customer cancelled'
    });
    assert.equal(refundBlocked.forbidden, true);

    const linkBlocked = await linkAdminSellerPayoutAccountApi({
      apiUrl: 'http://127.0.0.1:5000',
      token: 'a.b.c',
      admin: limitedAdmin,
      storeId: '11111111-1111-4111-8111-111111111111',
      razorpayAccountId: 'acc_MockRoute01'
    });
    assert.equal(linkBlocked.forbidden, true);
    assert.equal(linkBlocked.code, 'ADMIN_PERMISSION_REQUIRED');

    const syncTransferBlocked = await syncAdminTransferSettlementApi({
      apiUrl: 'http://127.0.0.1:5000',
      token: 'a.b.c',
      admin: limitedAdmin,
      obligationId: '33333333-3333-4333-8333-333333333333'
    });
    assert.equal(syncTransferBlocked.forbidden, true);
    assert.equal(syncTransferBlocked.code, 'ADMIN_PERMISSION_REQUIRED');

    const unauthFinance = await fetchAdminFinanceOverview({
      apiUrl: 'http://127.0.0.1:5000',
      token: '',
      admin: null
    });
    assert.equal(unauthFinance.authExpired, true);
    passed.push('frontend-owner-and-admin-rbac-guards');
  }

  // 8. Migration 015 & schema.sql structural parity + official webhook contract + immutability check
  {
    const mig015 = fs.readFileSync(
      path.join(repoRoot, 'packages/database-schemas/merchant-db/migrations/015_marketplace_route_ledger.sql'),
      'utf8'
    );
    const schemaSql = fs.readFileSync(
      path.join(repoRoot, 'packages/database-schemas/merchant-db/schema.sql'),
      'utf8'
    );
    for (const token of [
      'seller_payout_accounts',
      'marketplace_settlement_obligations',
      'marketplace_transfer_attempts',
      'marketplace_refunds',
      'financial_ledger_entries',
      'route_webhook_events',
      'trg_financial_ledger_immutable',
      'uq_marketplace_transfer_one_active',
      'uq_route_webhook_env_event_id',
      'chk_marketplace_settlement_math',
      'legal_pan_last4',
      'onboarding_mode',
      'verification_source',
      'PENDING_DASHBOARD_CREATION',
      'provider_transfer_fees_minor',
      'recipient_settlement_status',
      'recipient_settlement_id',
      'TRANSFER_BANK_SETTLED'
    ]) {
      assert.ok(mig015.includes(token), `015 missing ${token}`);
      assert.ok(schemaSql.includes(token), `schema.sql missing ${token}`);
    }
    assert.ok(!/bank_account_number/i.test(mig015), 'Raw bank_account_number column must not exist in schema');

    const settlementSrc = fs.readFileSync(
      path.join(repoRoot, 'services/api-gateway/src/services/marketplaceSettlement.ts'),
      'utf8'
    );
    assert.ok(!settlementSrc.includes("'transfer.settled'"), 'Unsupported event transfer.settled must not be handled');
    for (const evt of ['transfer.processed', 'transfer.reversed', 'settlement.processed', 'refund.failed']) {
      assert.ok(settlementSrc.includes(`'${evt}'`), `Official Route event ${evt} missing`);
    }
    passed.push('migration-015-schema-parity-and-contract-events');
  }

  console.log(`ALL ${passed.length} PHASE 2.10 UNIT TEST GROUPS PASSED: ${passed.join(', ')}`);
}

run().catch((err) => {
  console.error('PHASE 2.10 UNIT TESTS FAILED:', err);
  process.exit(1);
});
