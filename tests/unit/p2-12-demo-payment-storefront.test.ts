import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseGatewayConfig } from '../../services/api-gateway/src/config/env';
import {
  DEMO_PAYMENT_CONFIRMATION_STATEMENT,
  evaluateApprovalEligibility,
  evaluateDemoPaymentEligibility,
  FULFILMENT_STAGES,
  isDemoPaymentModeEnabled
} from '../../services/api-gateway/src/services/fulfilment';
import { evaluateOrderPaymentEligibility } from '../../services/api-gateway/src/services/orderPayments';
import {
  evaluateStorefrontActivationEligibility,
  NO_ELIGIBLE_LISTINGS_WARNING,
  parseStorefrontAvailabilityInput
} from '../../services/api-gateway/src/services/storefront';

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function testEnvProductionGuardAndDefaults() {
  const baseValidEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'development',
    JWT_SECRET: 'unit_test_very_strong_random_jwt_secret_key_for_phase_2_12_tests_only_123456'
  };

  // Defaults to false
  const cfgDefault = parseGatewayConfig(baseValidEnv);
  assert.equal(cfgDefault.demoManualPaymentApprovalEnabled, false);
  assert.equal(isDemoPaymentModeEnabled(cfgDefault), false);

  // Enabled in development/test works cleanly
  const cfgDevEnabled = parseGatewayConfig({
    ...baseValidEnv,
    DEMO_MANUAL_PAYMENT_APPROVAL_ENABLED: 'true'
  });
  assert.equal(cfgDevEnabled.demoManualPaymentApprovalEnabled, true);
  assert.equal(isDemoPaymentModeEnabled(cfgDevEnabled), true);

  // Strict production safety guard: MUST FAIL Gateway startup if enabled in NODE_ENV=production
  assert.throws(
    () =>
      parseGatewayConfig({
        NODE_ENV: 'production',
        JWT_SECRET: 'prod_very_strong_random_jwt_secret_key_for_phase_2_12_tests_only_123456',
        ALLOWED_ORIGINS: 'https://seller.streetverse.example',
        DEMO_MANUAL_PAYMENT_APPROVAL_ENABLED: 'true'
      }),
    /DEMO_MANUAL_PAYMENT_APPROVAL_ENABLED.*NODE_ENV=production/i
  );

  // Production with flag false starts normally and never permits demo payment mode
  const cfgProdSafe = parseGatewayConfig({
    NODE_ENV: 'production',
    JWT_SECRET: 'prod_very_strong_random_jwt_secret_key_for_phase_2_12_tests_only_123456',
    ALLOWED_ORIGINS: 'https://seller.streetverse.example',
    DEMO_MANUAL_PAYMENT_APPROVAL_ENABLED: 'false'
  });
  assert.equal(cfgProdSafe.demoManualPaymentApprovalEnabled, false);
  assert.equal(isDemoPaymentModeEnabled(cfgProdSafe), false);
}

function testDemoPaymentAndFulfilmentEligibility() {
  assert.ok((FULFILMENT_STAGES as readonly string[]).includes('DEMO_PAID_AWAITING_APPROVAL'));

  const validDemoInput = {
    nodeEnv: 'test',
    demoManualPaymentApprovalEnabled: true,
    orderStatus: 'ACCEPTED',
    paymentMethod: 'UPI',
    paymentStatus: 'PENDING',
    paymentExpiredAt: null,
    deliveryFeeStatus: 'CONFIGURED' as const,
    deliveryFeeMinor: 1900,
    subtotalMinor: 10000,
    totalMinor: 11900,
    fulfilmentApprovalStatus: 'NOT_APPLICABLE' as const,
    fulfilmentStage: 'AWAITING_PAYMENT' as const,
    lateCaptureReconciliationRequired: false,
    hasCapturedRazorpayAttempt: false,
    hasExistingDemoApproval: false,
    reservationStatus: 'RESERVED' as const,
    reservedUnits: 2,
    expectedUnits: 2
  };

  assert.equal(evaluateDemoPaymentEligibility(validDemoInput).eligible, true);
  assert.equal(
    evaluateDemoPaymentEligibility({ ...validDemoInput, nodeEnv: 'production' }).code,
    'DEMO_PAYMENT_DISABLED_IN_PRODUCTION'
  );
  assert.equal(
    evaluateDemoPaymentEligibility({ ...validDemoInput, demoManualPaymentApprovalEnabled: false }).code,
    'DEMO_PAYMENT_DISABLED'
  );
  assert.equal(
    evaluateDemoPaymentEligibility({ ...validDemoInput, hasExistingDemoApproval: true }).code,
    'DEMO_PAYMENT_ALREADY_APPROVED'
  );
  assert.equal(
    evaluateDemoPaymentEligibility({ ...validDemoInput, paymentStatus: 'COMPLETED' }).code,
    'REAL_PAYMENT_ALREADY_CAPTURED'
  );
  assert.equal(
    evaluateDemoPaymentEligibility({ ...validDemoInput, hasCapturedRazorpayAttempt: true }).code,
    'REAL_PAYMENT_ALREADY_CAPTURED'
  );
  assert.equal(
    evaluateDemoPaymentEligibility({ ...validDemoInput, orderStatus: 'PENDING', fulfilmentStage: 'PLACED' }).code,
    'ORDER_NOT_ACCEPTED'
  );
  assert.equal(
    evaluateDemoPaymentEligibility({ ...validDemoInput, orderStatus: 'EXPIRED', fulfilmentStage: 'EXPIRED' }).code,
    'ORDER_EXPIRED'
  );
  assert.equal(
    evaluateDemoPaymentEligibility({ ...validDemoInput, orderStatus: 'CANCELLED', fulfilmentStage: 'CANCELLED' }).code,
    'ORDER_CANCELLED'
  );
  assert.equal(
    evaluateDemoPaymentEligibility({ ...validDemoInput, paymentMethod: 'COD' }).code,
    'DEMO_PAYMENT_UPI_ONLY'
  );
  assert.equal(
    evaluateDemoPaymentEligibility({ ...validDemoInput, deliveryFeeStatus: 'UNCONFIGURED', deliveryFeeMinor: null }).code,
    'PAYMENT_TOTAL_UNFINALIZED'
  );
  assert.equal(
    evaluateDemoPaymentEligibility({ ...validDemoInput, reservationStatus: 'RELEASED', reservedUnits: 0 }).code,
    'INVENTORY_RESERVATION_INVALID'
  );

  // Fulfilment gate accepts Path B (demo approved + server allowed) while paymentStatus remains PENDING
  const pathBInput = {
    orderStatus: 'ACCEPTED',
    paymentStatus: 'PENDING',
    deliveryFeeStatus: 'CONFIGURED' as const,
    deliveryFeeMinor: 1900,
    fulfilmentApprovalStatus: 'PENDING_APPROVAL' as const,
    fulfilmentStage: 'DEMO_PAID_AWAITING_APPROVAL' as const,
    lateCaptureReconciliationRequired: false,
    razorpayPaymentId: null,
    capturedAttemptAmountMinor: null,
    paymentCurrency: 'INR',
    totalMinor: 11900,
    reservationStatus: 'RESERVED' as const,
    reservedUnits: 2,
    expectedUnits: 2,
    demoPaymentApproved: true,
    demoApprovalAllowedByServer: true
  };
  assert.equal(evaluateApprovalEligibility(pathBInput).eligible, true);
  assert.equal(
    evaluateApprovalEligibility({ ...pathBInput, demoApprovalAllowedByServer: false }).code,
    'DEMO_PAYMENT_DISABLED'
  );

  // Genuine online payment creation is blocked once Demo Payment Approval is recorded
  const buyerOnlineAfterDemo = evaluateOrderPaymentEligibility({
    paymentMethod: 'UPI',
    orderStatus: 'ACCEPTED',
    paymentStatus: 'PENDING',
    subtotalMinor: 10000,
    deliveryFeeMinor: 1900,
    deliveryFeeStatus: 'CONFIGURED',
    totalMinor: 11900,
    demoPaymentApproved: true
  });
  assert.equal(buyerOnlineAfterDemo.eligible, false);
  if (!buyerOnlineAfterDemo.eligible) {
    assert.equal(buyerOnlineAfterDemo.code, 'DEMO_PAYMENT_ALREADY_APPROVED');
  }
}

function testStorefrontEligibilityAndInputParsing() {
  assert.equal(
    evaluateStorefrontActivationEligibility({ kycStatus: 'APPROVED', isVerified: true }).canOpen,
    true
  );
  for (const blockedStatus of [
    'PENDING_SUBMISSION',
    'DRAFT',
    'SUBMITTED',
    'UNDER_REVIEW',
    'MORE_INFO_REQUIRED',
    'REJECTED',
    'REVERIFICATION_REQUIRED'
  ]) {
    const res = evaluateStorefrontActivationEligibility({ kycStatus: blockedStatus, isVerified: false });
    assert.equal(res.canOpen, false, `${blockedStatus} must block storefront opening`);
    assert.equal(res.code, 'STORE_KYC_APPROVAL_REQUIRED');
  }

  const suspRes = evaluateStorefrontActivationEligibility({ kycStatus: 'SUSPENDED', isVerified: true });
  assert.equal(suspRes.canOpen, false);
  assert.equal(suspRes.isSuspended, true);
  assert.equal(suspRes.code, 'STORE_SUSPENDED');

  assert.deepEqual(parseStorefrontAvailabilityInput({ action: 'open' }), {
    ok: true,
    targetOpen: true,
    reason: null
  });
  assert.deepEqual(parseStorefrontAvailabilityInput({ action: 'PAUSE', reason: 'Stocktake' }), {
    ok: true,
    targetOpen: false,
    reason: 'Stocktake'
  });
  assert.deepEqual(parseStorefrontAvailabilityInput({ isOpen: false }), {
    ok: true,
    targetOpen: false,
    reason: null
  });
  assert.equal(parseStorefrontAvailabilityInput({ action: 'OPEN', isOpen: false }).ok, false);
  assert.equal(parseStorefrontAvailabilityInput({ action: 'HACK' }).ok, false);
}

function testFrontendPhase212CopyAndWiring() {
  const envExample = readRepoFile('services/api-gateway/.env.example');
  assert.ok(envExample.includes('DEMO_MANUAL_PAYMENT_APPROVAL_ENABLED=false'));

  const reviewPanel = readRepoFile('apps/seller-web/src/components/admin/AdminOrderReviewPanel.tsx');
  assert.ok(reviewPanel.includes(DEMO_PAYMENT_CONFIRMATION_STATEMENT));
  assert.ok(reviewPanel.includes('Approve Demo Payment'));
  assert.ok(reviewPanel.includes('DEMO PAYMENT APPROVED — NO REAL TRANSACTION'));
  assert.ok(reviewPanel.includes('Actual Payment Status:'));

  const buyerShowcase = readRepoFile('apps/buyer-web/src/components/grocery/BuyerPaymentShowcase.tsx');
  assert.ok(buyerShowcase.includes('DEMO PAYMENT APPROVED — NO REAL TRANSACTION'));
  assert.ok(buyerShowcase.includes('order-payment-demo-approved-section'));

  const storefrontCard = readRepoFile('apps/seller-web/src/components/onboarding/SellerStorefrontControlCard.tsx');
  const storefrontUtil = readRepoFile('apps/seller-web/src/utils/sellerStorefront.ts');
  assert.ok(storefrontCard.includes('Storefront Availability'));
  assert.ok(storefrontCard.includes('Open Storefront'));
  assert.ok(storefrontCard.includes('Pause Storefront'));
  assert.ok(storefrontCard.includes('Storefront Active'));
  assert.ok(storefrontCard.includes('Storefront Not Active'));
  assert.ok(storefrontCard.includes('NO_ELIGIBLE_LISTINGS_WARNING'));
  assert.ok(storefrontUtil.includes(NO_ELIGIBLE_LISTINGS_WARNING));

  const schemaSql = readRepoFile('packages/database-schemas/merchant-db/schema.sql');
  assert.ok(schemaSql.includes('demo_order_payment_approvals'));
  assert.ok(schemaSql.includes('DEMO_PAID_AWAITING_APPROVAL'));
}

function run() {
  testEnvProductionGuardAndDefaults();
  testDemoPaymentAndFulfilmentEligibility();
  testStorefrontEligibilityAndInputParsing();
  testFrontendPhase212CopyAndWiring();
  console.log('ALL 4 PHASE 2.12 UNIT TEST GROUPS PASSED: env-guard, demo-payment-and-fulfilment, storefront-rbac-and-validation, frontend-phase212-copy');
}

run();
