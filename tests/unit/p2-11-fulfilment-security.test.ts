import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  evaluateApprovalEligibility,
  FULFILMENT_OPTIONS,
  FULFILMENT_OPTION_DEFINITIONS,
  FulfilmentDomainError,
  parseFulfilmentOption
} from '../../services/api-gateway/src/services/fulfilment';
import { parsePlaceOrderInput, validateAddressSnapshot } from '../../services/api-gateway/src/services/orders';
import { evaluateOrderPaymentEligibility } from '../../services/api-gateway/src/services/orderPayments';

const repoRoot = path.resolve(__dirname, '..', '..');

function run(): void {
  const passed: string[] = [];

  // 1. Fulfilment option validation & non-fabrication definitions
  {
    assert.deepEqual([...FULFILMENT_OPTIONS], ['PRIORITY_DELIVERY', 'ECO_DELIVERY', 'STORE_PICKUP']);
    assert.equal(FULFILMENT_OPTION_DEFINITIONS.length, 3);
    assert.equal(parseFulfilmentOption('priority_delivery'), 'PRIORITY_DELIVERY');
    assert.equal(parseFulfilmentOption('ECO_DELIVERY'), 'ECO_DELIVERY');
    assert.equal(parseFulfilmentOption('store_pickup'), 'STORE_PICKUP');
    assert.equal(parseFulfilmentOption(undefined, { allowUndefined: true }), 'PRIORITY_DELIVERY');

    for (const bad of ['', '   ', 'DRONE_DELIVERY', 'EXPRESS', 123, null]) {
      assert.throws(
        () => parseFulfilmentOption(bad),
        (err: unknown) => err instanceof FulfilmentDomainError && err.code === 'INVALID_FULFILMENT_OPTION' && err.status === 400
      );
    }
    passed.push('fulfilment-option-parsing');
  }

  // 2. Order placement input & pickup address semantics
  {
    const pickupOrder = parsePlaceOrderInput({
      body: {
        paymentMethod: 'UPI',
        fulfilmentOption: 'STORE_PICKUP',
        addressSnapshot: {}
      },
      buyerAuth: { sub: 'buyer-1', fullName: 'Test Buyer' }
    });
    assert.equal(pickupOrder.fulfilmentOption, 'STORE_PICKUP');
    assert.equal(pickupOrder.addressSnapshot.fulfillmentType, 'STORE_PICKUP');

    assert.throws(
      () =>
        parsePlaceOrderInput({
          body: {
            paymentMethod: 'UPI',
            fulfilmentOption: 'PRIORITY_DELIVERY',
            addressSnapshot: {}
          },
          buyerAuth: { sub: 'buyer-1' }
        }),
      /INVALID_ADDRESS|line1/i
    );

    assert.throws(
      () => validateAddressSnapshot({}),
      /INVALID_ADDRESS|line1/i
    );
    passed.push('place-order-fulfilment-and-address-rules');
  }

  // 3. Payment eligibility & deadline boundary
  {
    const futureIso = new Date(Date.now() + 10 * 60_000).toISOString();
    const pastIso = new Date(Date.now() - 10_000).toISOString();

    const freePickup = evaluateOrderPaymentEligibility({
      orderStatus: 'ACCEPTED',
      paymentMethod: 'UPI',
      paymentStatus: 'PENDING',
      deliveryFeeStatus: 'CONFIGURED',
      deliveryFeeMinor: 0,
      subtotalMinor: 15000,
      totalMinor: 15000,
      paymentDueAt: futureIso
    });
    assert.equal(freePickup.eligible, true);
    if (freePickup.eligible) {
      assert.equal(freePickup.amountMinor, 15000);
    }

    const expiredStatus = evaluateOrderPaymentEligibility({
      orderStatus: 'EXPIRED',
      paymentMethod: 'UPI',
      paymentStatus: 'PENDING',
      deliveryFeeStatus: 'CONFIGURED',
      deliveryFeeMinor: 1900,
      subtotalMinor: 15000,
      totalMinor: 16900
    });
    assert.equal(expiredStatus.eligible, false);
    if (!expiredStatus.eligible) assert.equal(expiredStatus.code, 'ORDER_NOT_PAYABLE');

    const pastDue = evaluateOrderPaymentEligibility({
      orderStatus: 'ACCEPTED',
      paymentMethod: 'UPI',
      paymentStatus: 'PENDING',
      deliveryFeeStatus: 'CONFIGURED',
      deliveryFeeMinor: 1900,
      subtotalMinor: 15000,
      totalMinor: 16900,
      paymentDueAt: pastIso
    });
    assert.equal(pastDue.eligible, false);
    if (!pastDue.eligible) assert.equal(pastDue.code, 'ORDER_PAYMENT_WINDOW_EXPIRED');

    const unconfigured = evaluateOrderPaymentEligibility({
      orderStatus: 'ACCEPTED',
      paymentMethod: 'UPI',
      paymentStatus: 'PENDING',
      deliveryFeeStatus: 'UNCONFIGURED',
      deliveryFeeMinor: null,
      subtotalMinor: 15000,
      totalMinor: 15000
    });
    assert.equal(unconfigured.eligible, false);
    if (!unconfigured.eligible) assert.equal(unconfigured.code, 'PAYMENT_TOTAL_UNFINALIZED');

    passed.push('payment-eligibility-and-expiry-window');
  }

  // 4. Migration 016 & schema.sql structural parity + zero hardcoded demo fees
  {
    const mig016 = fs.readFileSync(
      path.join(repoRoot, 'packages/database-schemas/merchant-db/migrations/016_phase211_fulfilment_control.sql'),
      'utf8'
    );
    const schemaSql = fs.readFileSync(
      path.join(repoRoot, 'packages/database-schemas/merchant-db/schema.sql'),
      'utf8'
    );

    for (const token of [
      'demo_fulfilment_pricing',
      'demo_fulfilment_pricing_audit',
      'order_fulfilment_audit',
      'buyer_unpaid_expiry_events',
      'buyer_unpaid_order_policies',
      'fulfilment_option',
      'fulfilment_approval_status',
      'fulfilment_stage',
      'payment_due_at',
      'trg_demo_fulfilment_pricing_audit_immutable',
      'trg_order_fulfilment_audit_immutable'
    ]) {
      assert.ok(mig016.includes(token), `016 migration missing ${token}`);
      assert.ok(schemaSql.includes(token), `schema.sql missing ${token}`);
    }

    assert.ok(
      mig016.includes("('PRIORITY_DELIVERY', 'UNCONFIGURED', NULL"),
      'PRIORITY_DELIVERY pricing seed must default to UNCONFIGURED/NULL'
    );
    assert.ok(
      mig016.includes("('ECO_DELIVERY', 'UNCONFIGURED', NULL"),
      'ECO_DELIVERY pricing seed must default to UNCONFIGURED/NULL'
    );
    assert.ok(
      mig016.includes("('STORE_PICKUP', 'UNCONFIGURED', NULL"),
      'STORE_PICKUP pricing seed must default to UNCONFIGURED/NULL'
    );
    passed.push('migration-016-and-unconfigured-pricing-defaults');
  }

  // 5. Buyer/Seller/Admin frontend integrity checks
  {
    const checkoutTsx = fs.readFileSync(path.join(repoRoot, 'apps/buyer-web/src/pages/checkout.tsx'), 'utf8');
    const orderDetailTsx = fs.readFileSync(path.join(repoRoot, 'apps/buyer-web/src/pages/orders/[orderId].tsx'), 'utf8');
    const sellerDelivTsx = fs.readFileSync(
      path.join(repoRoot, 'apps/seller-web/src/components/orders/SellerDeliverySection.tsx'),
      'utf8'
    );
    const adminFulfilmentTsx = fs.readFileSync(
      path.join(repoRoot, 'apps/seller-web/src/components/admin/AdminFulfilmentTab.tsx'),
      'utf8'
    );
    const adminReviewPanelTsx = fs.readFileSync(
      path.join(repoRoot, 'apps/seller-web/src/components/admin/AdminOrderReviewPanel.tsx'),
      'utf8'
    );
    const adminIndexTsx = fs.readFileSync(
      path.join(repoRoot, 'apps/seller-web/src/pages/admin/index.tsx'),
      'utf8'
    );
    const buyerCartOrdersTs = fs.readFileSync(
      path.join(repoRoot, 'apps/buyer-web/src/utils/buyerCartOrders.ts'),
      'utf8'
    );

    assert.ok(checkoutTsx.includes('PRIORITY_DELIVERY'));
    assert.ok(checkoutTsx.includes('ECO_DELIVERY'));
    assert.ok(checkoutTsx.includes('STORE_PICKUP'));
    assert.ok(checkoutTsx.includes('unpaid-policy-notice'));
    assert.ok(orderDetailTsx.includes('buyer-pickup-card'));
    assert.ok(orderDetailTsx.includes('buyer-fulfilment-stage-banner'));
    assert.ok(sellerDelivTsx.includes('seller-start-packing-btn'));
    assert.ok(sellerDelivTsx.includes('seller-confirm-collection-btn'));
    assert.ok(adminIndexTsx.includes('Payment & Fulfilment Approval'));
    assert.ok(adminFulfilmentTsx.includes('A. Awaiting Payment'));
    assert.ok(adminFulfilmentTsx.includes('B. Payment Verified — Awaiting Admin Approval'));
    assert.ok(adminFulfilmentTsx.includes('C. Approved for Fulfilment'));
    assert.ok(adminFulfilmentTsx.includes('D. Rejected Orders'));
    assert.ok(adminFulfilmentTsx.includes('Delivery Pricing (Demo Config)'));
    assert.ok(adminReviewPanelTsx.includes('Approve for Fulfilment'));
    assert.ok(adminReviewPanelTsx.includes('Confirm Approve for Fulfilment'));
    assert.ok(adminReviewPanelTsx.includes('Reject &amp; Refund'));
    assert.ok(buyerCartOrdersTs.includes('Payment Successful — Awaiting Admin Approval'));
    assert.ok(buyerCartOrdersTs.includes('Your order has been approved for preparation.'));
    assert.ok(buyerCartOrdersTs.includes('Your order is being packed.'));

    passed.push('frontend-phase211-controls');
  }

  // 6. Admin fulfilment approval eligibility rules (cannot approve unpaid/expired/cancelled/double/invalid reservation)
  {
    const baseValid = {
      orderStatus: 'ACCEPTED',
      paymentStatus: 'COMPLETED',
      deliveryFeeStatus: 'CONFIGURED' as const,
      deliveryFeeMinor: 1900,
      fulfilmentApprovalStatus: 'PENDING_APPROVAL' as const,
      fulfilmentStage: 'PAID_AWAITING_APPROVAL' as const,
      lateCaptureReconciliationRequired: false,
      razorpayPaymentId: 'pay_test_valid',
      capturedAttemptAmountMinor: 51900,
      paymentCurrency: 'INR',
      totalMinor: 51900,
      reservationStatus: 'RESERVED' as const,
      reservedUnits: 2,
      expectedUnits: 2
    };

    assert.equal(evaluateApprovalEligibility(baseValid).eligible, true);
    assert.equal(evaluateApprovalEligibility({ ...baseValid, paymentStatus: 'PENDING' }).code, 'PAYMENT_REQUIRED_BEFORE_APPROVAL');
    assert.equal(evaluateApprovalEligibility({ ...baseValid, deliveryFeeStatus: 'UNCONFIGURED', deliveryFeeMinor: null }).code, 'PAYMENT_TOTAL_UNFINALIZED');
    assert.equal(evaluateApprovalEligibility({ ...baseValid, orderStatus: 'EXPIRED', fulfilmentStage: 'EXPIRED' }).code, 'ORDER_EXPIRED_RECONCILIATION_REQUIRED');
    assert.equal(evaluateApprovalEligibility({ ...baseValid, orderStatus: 'CANCELLED' }).code, 'ORDER_CANCELLED');
    assert.equal(evaluateApprovalEligibility({ ...baseValid, fulfilmentApprovalStatus: 'APPROVED' }).code, 'ORDER_ALREADY_APPROVED');
    assert.equal(evaluateApprovalEligibility({ ...baseValid, fulfilmentApprovalStatus: 'REJECTED' }).code, 'ORDER_ALREADY_REJECTED');
    assert.equal(evaluateApprovalEligibility({ ...baseValid, reservationStatus: 'RELEASED', reservedUnits: 0 }).code, 'INVENTORY_RESERVATION_INVALID');
    assert.equal(evaluateApprovalEligibility({ ...baseValid, capturedAttemptAmountMinor: 50000 }).code, 'CAPTURED_AMOUNT_MISMATCH');

    passed.push('admin-approval-eligibility-guards');
  }

  console.log(`ALL ${passed.length} PHASE 2.11 UNIT TEST GROUPS PASSED: ${passed.join(', ')}`);
}

run();
