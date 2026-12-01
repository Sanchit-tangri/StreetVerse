import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEMO_CREDENTIALS,
  DEMO_STORES,
  DEMO_UUIDS,
  parseDemoCliFlags,
  validateDemoSetupPreconditions
} from '../../services/api-gateway/src/scripts/demoSetup';
import { validateAdminPasswordStrength } from '../../services/api-gateway/src/services/adminAuth';
import { evaluateOrderPaymentEligibility } from '../../services/api-gateway/src/services/orderPayments';
import { resolveNotificationTargetTab } from '../../apps/seller-web/src/components/onboarding/OwnerNotificationsWorkspace';

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function testDemoSetupPreconditionsAndFixtures() {
  // 1. Strict opt-in + production guard
  assert.throws(
    () => validateDemoSetupPreconditions({ nodeEnv: 'production', confirmDemo: true }),
    /NODE_ENV=production/i
  );
  assert.throws(
    () => validateDemoSetupPreconditions({ nodeEnv: 'PRODUCTION', confirmDemo: true }),
    /NODE_ENV=production/i
  );
  assert.throws(
    () => validateDemoSetupPreconditions({ nodeEnv: 'development', confirmDemo: false }),
    /--confirm-demo/i
  );
  assert.doesNotThrow(() =>
    validateDemoSetupPreconditions({ nodeEnv: 'development', confirmDemo: true })
  );
  assert.doesNotThrow(() =>
    validateDemoSetupPreconditions({ nodeEnv: 'test', confirmDemo: true })
  );

  // 2. CLI flag parser
  assert.deepEqual(parseDemoCliFlags([]), { confirmDemo: false, reset: false, reseed: false });
  assert.deepEqual(parseDemoCliFlags(['--confirm-demo']), {
    confirmDemo: true,
    reset: false,
    reseed: false
  });
  assert.deepEqual(parseDemoCliFlags(['--reset', '--confirm-demo']), {
    confirmDemo: true,
    reset: true,
    reseed: false
  });
  assert.deepEqual(parseDemoCliFlags(['--reset', '--reseed', '--confirm-demo']), {
    confirmDemo: true,
    reset: true,
    reseed: true
  });

  // 3. Deterministic demo credentials & Admin password policy compliance
  assert.equal(DEMO_CREDENTIALS.admin.email.endsWith('@demo.streetverse.local'), true);
  assert.equal(DEMO_CREDENTIALS.sellerOwner.email.endsWith('@demo.streetverse.local'), true);
  assert.equal(DEMO_CREDENTIALS.sellerStaff.email.endsWith('@demo.streetverse.local'), true);
  assert.equal(DEMO_CREDENTIALS.buyer.email.endsWith('@demo.streetverse.local'), true);
  assert.equal(validateAdminPasswordStrength(DEMO_CREDENTIALS.admin.password).ok, true);

  // 4. Distinct deterministic UUIDs across stores
  const storeIds = new Set([
    DEMO_STORES.freshBasket.id,
    DEMO_STORES.sunriseGrocers.id,
    DEMO_STORES.urbanMart.id
  ]);
  assert.equal(storeIds.size, 3);
  assert.equal(DEMO_STORES.freshBasket.id, DEMO_UUIDS.STORE_APPROVED_PRIMARY);
}

function testPaymentFeeGateAndStatusHonesty() {
  // Delivery fee UNCONFIGURED must always block UPI order payment initiation
  const unconfigured = evaluateOrderPaymentEligibility({
    paymentMethod: 'UPI',
    orderStatus: 'ACCEPTED',
    paymentStatus: 'PENDING',
    subtotalMinor: 11800,
    deliveryFeeMinor: null,
    deliveryFeeStatus: 'UNCONFIGURED',
    totalMinor: 11800
  });
  assert.equal(unconfigured.eligible, false);
  if (!unconfigured.eligible) {
    assert.equal(unconfigured.status, 409);
    assert.equal(unconfigured.code, 'PAYMENT_TOTAL_UNFINALIZED');
  }

  // COD orders cannot initiate online UPI payment
  const codAttempt = evaluateOrderPaymentEligibility({
    paymentMethod: 'COD',
    orderStatus: 'ACCEPTED',
    paymentStatus: 'PENDING',
    subtotalMinor: 11800,
    deliveryFeeMinor: 0,
    deliveryFeeStatus: 'CONFIGURED',
    totalMinor: 11800
  });
  assert.equal(codAttempt.eligible, false);

  // Configured + ACCEPTED + exact total sum succeeds eligibility check
  const configured = evaluateOrderPaymentEligibility({
    paymentMethod: 'UPI',
    orderStatus: 'ACCEPTED',
    paymentStatus: 'PENDING',
    subtotalMinor: 11800,
    deliveryFeeMinor: 0,
    deliveryFeeStatus: 'CONFIGURED',
    totalMinor: 11800
  });
  assert.equal(configured.eligible, true);
}

function testBuyerIntegrationAndPollingGuards() {
  // 1. Checkout UPI copy must reflect Phase 2.4B honestly and preserve fee-unconfigured honesty
  const checkoutSrc = readRepoFile('apps/buyer-web/src/pages/checkout.tsx');
  assert.equal(checkoutSrc.includes('Actual gateway payment is not implemented yet'), false);
  assert.equal(checkoutSrc.includes('UPI (Razorpay Checkout)'), true);
  assert.equal(checkoutSrc.includes('deliveryFeeStatus'), true);
  assert.equal(checkoutSrc.includes('ProductImageWithFallback'), true);

  // 2. Delivery card explicitly differentiates disabled simulation from preparing order
  const deliveryCardSrc = readRepoFile('apps/buyer-web/src/components/grocery/BuyerDeliveryCard.tsx');
  assert.equal(deliveryCardSrc.includes('simulationEnabled'), true);
  assert.equal(deliveryCardSrc.includes('Delivery simulation disabled'), true);

  // 3. Buyer order detail stops delivery polling when simulation disabled, preserves payment polling
  const orderDetailSrc = readRepoFile('apps/buyer-web/src/pages/orders/[orderId].tsx');
  assert.equal(orderDetailSrc.includes('deliverySimulationEnabled'), true);
  assert.equal(orderDetailSrc.includes('if (!buyerToken || !orderId || !deliverySimulationEnabled) return;'), true);
  assert.equal(orderDetailSrc.includes('ProductImageWithFallback'), true);

  // 4. Buyer storefront & product detail clear stale state across route switches + cart mutation guard
  const storefrontSrc = readRepoFile('apps/buyer-web/src/pages/stores/[storeId].tsx');
  assert.equal(storefrontSrc.includes("setAppliedSearch('')"), true);
  assert.equal(storefrontSrc.includes('setSwitchConflict(null)'), true);
  assert.equal(storefrontSrc.includes('ProductImageWithFallback'), true);

  const listingDetailSrc = readRepoFile('apps/buyer-web/src/pages/stores/[storeId]/products/[listingId].tsx');
  assert.equal(listingDetailSrc.includes('setSelectedGlobalVariantId(null)'), true);
  assert.equal(listingDetailSrc.includes('setSelectedQty(1)'), true);
  assert.equal(listingDetailSrc.includes('ProductImageWithFallback'), true);

  const cartSrc = readRepoFile('apps/buyer-web/src/pages/cart.tsx');
  assert.equal(cartSrc.includes('if (!buyerToken || clearing || busyListingId) return;'), true);
  assert.equal(cartSrc.includes('ProductImageWithFallback'), true);

  // 5. Mobile header notifications & location picker responsive contracts
  const shellSrc = readRepoFile('apps/buyer-web/src/components/grocery/BuyerMarketplaceShell.tsx');
  assert.equal(shellSrc.includes('fixed sm:absolute left-4 right-4'), true);

  const locBarSrc = readRepoFile('apps/buyer-web/src/components/grocery/BuyerLocationBar.tsx');
  assert.equal(locBarSrc.includes('flex-col sm:flex-row'), true);
  assert.equal(locBarSrc.includes("e.key === 'Enter' || e.key === ' '"), true);
}

function testSellerAndAdminHardeningContracts() {
  // 1. Seller workspaces clear stale state immediately + abort stale requests on store switch
  const sellerFiles = [
    'apps/seller-web/src/components/catalogue/SellerCatalogueWorkspace.tsx',
    'apps/seller-web/src/components/onboarding/SellerOnboardingWorkspace.tsx',
    'apps/seller-web/src/components/onboarding/SellerComplianceWorkspace.tsx',
    'apps/seller-web/src/components/onboarding/OwnerNotificationsWorkspace.tsx'
  ];
  for (const rel of sellerFiles) {
    const src = readRepoFile(rel);
    assert.equal(src.includes('AbortController'), true, `${rel} must use AbortController`);
    assert.equal(src.includes('activeStoreIdRef'), true, `${rel} must guard async updates with activeStoreIdRef`);
  }

  // 2. Seller Orders & Admin Deliveries stop polling when simulation is disabled
  const sellerOrdersSrc = readRepoFile('apps/seller-web/src/components/orders/SellerOrdersWorkspace.tsx');
  assert.equal(sellerOrdersSrc.includes('!deliverySimulationEnabled) return;'), true);

  const adminDeliveriesSrc = readRepoFile('apps/seller-web/src/components/admin/AdminDeliveriesTab.tsx');
  assert.equal(adminDeliveriesSrc.includes('if (!simulationEnabled) return;'), true);
  assert.equal(adminDeliveriesSrc.includes('w-full sm:w-56'), true);

  // 3. Horizontal tab bars on Seller & Admin portals prevent mobile button wrapping
  const sellerIndexSrc = readRepoFile('apps/seller-web/src/pages/index.tsx');
  assert.equal(sellerIndexSrc.includes('shrink-0 whitespace-nowrap'), true);

  const adminIndexSrc = readRepoFile('apps/seller-web/src/pages/admin/index.tsx');
  assert.equal(adminIndexSrc.includes('shrink-0 whitespace-nowrap'), true);

  // 4. Seller notification target tab resolver sanity
  assert.equal(resolveNotificationTargetTab('COMPLIANCE_WARNING'), 'COMPLIANCE');
  assert.equal(resolveNotificationTargetTab('SUBMISSION_APPROVED'), 'ONBOARDING');
  assert.equal(resolveNotificationTargetTab('ORDER_CREATED'), 'ORDERS');
  assert.equal(resolveNotificationTargetTab('SUBSCRIPTION_ACTIVATED'), 'BILLING');
}

function main() {
  testDemoSetupPreconditionsAndFixtures();
  testPaymentFeeGateAndStatusHonesty();
  testBuyerIntegrationAndPollingGuards();
  testSellerAndAdminHardeningContracts();
  console.log('PASSED: p2-5-integration-readiness unit tests');
}

main();
