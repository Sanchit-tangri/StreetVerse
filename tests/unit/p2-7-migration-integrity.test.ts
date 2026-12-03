/**
 * Phase 2.7 Unit Tests: Authoritative Notification Constraint & SQL Migration Parity
 *
 * Pure static/file checks (no database or network required):
 *  1. `notificationConstraints.ts` authoritative lists cover all 32 approved event types,
 *     3 recipient roles, and 8 delivery statuses without gaps or duplicates.
 *  2. `notificationOutbox.ts` explicitly handles every authoritative event type.
 *  3. `merchant-db/schema.sql`, `014_delivery_simulations.sql`, and migrations `005`/`006`/
 *     `011`/`012`/`013` follow monotonic superset semantics (no blind constraint narrowing)
 *     and share canonical constraint names (`uq_delivery_simulation_partner_reference`,
 *     `uq_delivery_simulation_order`, `chk_owner_notification_event_type`, etc.).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  OWNER_NOTIFICATION_DELIVERY_STATUSES,
  OWNER_NOTIFICATION_EVENT_TYPES,
  OWNER_NOTIFICATION_RECIPIENT_ROLES
} from '../../services/api-gateway/src/db/migrations/notificationConstraints';
import { renderOwnerNotificationContent } from '../../services/api-gateway/src/services/notificationOutbox';

const repoRoot = path.resolve(__dirname, '..', '..');

function run(): void {
  const passed: string[] = [];

  // 1. Authoritative lists uniqueness and expected counts
  {
    assert.equal(new Set(OWNER_NOTIFICATION_EVENT_TYPES).size, OWNER_NOTIFICATION_EVENT_TYPES.length);
    assert.equal(OWNER_NOTIFICATION_EVENT_TYPES.length, 43);
    for (const delEv of [
      'DELIVERY_READY_FOR_PICKUP',
      'DELIVERY_PARTNER_ASSIGNED',
      'DELIVERY_PICKED_UP',
      'DELIVERY_OUT_FOR_DELIVERY',
      'DELIVERY_DELIVERED',
      'DELIVERY_EXCEPTION',
      'DELIVERY_EXCEPTION_RESOLVED',
      'DELIVERY_CANCELLED'
    ]) {
      assert.ok(
        (OWNER_NOTIFICATION_EVENT_TYPES as readonly string[]).includes(delEv),
        `Missing delivery event ${delEv}`
      );
    }
    assert.deepEqual([...OWNER_NOTIFICATION_RECIPIENT_ROLES], ['OWNER', 'ADMIN', 'BUYER']);
    assert.equal(OWNER_NOTIFICATION_DELIVERY_STATUSES.length, 8);
    passed.push('authoritative-notification-registry');
  }

  // 2. Notification outbox renderer explicitly handles every OWNER/BUYER notification event type
  {
    const adminInboundOnly = new Set([
      'COMPLIANCE_WARNING_RESPONSE_SUBMITTED',
      'COMPLIANCE_SUSPENSION_RESPONSE_SUBMITTED'
    ]);
    for (const eventType of OWNER_NOTIFICATION_EVENT_TYPES) {
      if (adminInboundOnly.has(eventType)) continue;
      const rendered = renderOwnerNotificationContent({
        id: '00000000-0000-4000-8000-000000000001',
        merchantId: '00000000-0000-4000-8000-000000000002',
        storeBusinessName: 'Demo Kirana',
        submissionId: null,
        submissionVersion: 1,
        warningId: null,
        ownerSellerAccountId: '00000000-0000-4000-8000-000000000003',
        recipientRole: eventType.startsWith('ORDER_') || eventType.startsWith('DELIVERY_') || eventType.startsWith('PICKUP_') ? 'BUYER' : 'OWNER',
        eventType,
        payload: {
          businessName: 'Demo Kirana',
          orderId: '11111111-1111-4111-8111-111111111111',
          partnerReference: 'SV-DEMO-0001',
          planName: 'Starter Monthly',
          priceMinor: 29900
        },
        deliveryAttempts: 1,
        maxAttempts: 5,
        inAppStatus: 'PENDING',
        emailStatus: 'PENDING'
      });
      assert.ok(
        !rendered.title.startsWith('Store Notification —'),
        `${eventType} unexpectedly fell through to generic fallback title: ${rendered.title}`
      );
    }
    passed.push('outbox-renderer-covers-owner-and-buyer-events');
  }

  // 3. Monotonic SQL migration guarantees and schema.sql parity
  {
    const schemaSql = fs.readFileSync(
      path.join(repoRoot, 'packages/database-schemas/merchant-db/schema.sql'),
      'utf8'
    );
    assert.ok(
      schemaSql.includes('synchronised with migrations up to 014'),
      'schema.sql header comment must declare sync through migration 014'
    );
    for (const ev of OWNER_NOTIFICATION_EVENT_TYPES) {
      assert.ok(schemaSql.includes(`'${ev}'`), `schema.sql must contain ${ev}`);
    }
    assert.ok(schemaSql.includes('uq_delivery_simulation_partner_reference'));
    assert.ok(schemaSql.includes('uq_delivery_simulation_order'));

    const mig014Sql = fs.readFileSync(
      path.join(repoRoot, 'packages/database-schemas/merchant-db/migrations/014_delivery_simulations.sql'),
      'utf8'
    );
    assert.ok(mig014Sql.includes('uq_delivery_simulation_partner_reference'));
    assert.ok(mig014Sql.includes('uq_delivery_simulation_order'));
    assert.ok(
      !/ALTER TABLE owner_notification_events\s+DROP CONSTRAINT IF EXISTS chk_owner_notification_event_type;/i.test(
        mig014Sql
      ),
      '014 must use monotonic union DO block instead of unconditional DROP+ADD'
    );

    for (const file of [
      '005_mo_b3_store_compliance_enforcement.sql',
      '006_mo_b4_reliable_notifications_and_audit.sql',
      '011_cart_and_orders.sql',
      '012_merchant_subscriptions.sql',
      '013_order_payments.sql',
      '014_delivery_simulations.sql',
      '016_phase211_fulfilment_control.sql',
      '017_phase212_demo_payment_approval.sql',
      '019_admin_demo_ops_and_global_catalogue_images.sql'
    ]) {
      const sql = fs.readFileSync(
        path.join(repoRoot, 'packages/database-schemas/merchant-db/migrations', file),
        'utf8'
      );
      assert.ok(
        sql.includes('regexp_matches(pg_get_constraintdef'),
        `${file} must parse existing allowed literals monotonically before replacing constraints`
      );
    }
    passed.push('monotonic-sql-and-schema-parity');
  }

  // 4. Customer schema parity with Customer migration 001
  {
    const custSchema = fs.readFileSync(
      path.join(repoRoot, 'packages/database-schemas/customer-db/schema.sql'),
      'utf8'
    );
    const custMig001 = fs.readFileSync(
      path.join(repoRoot, 'packages/database-schemas/customer-db/migrations/001_s1_4_c_conversations_messages.sql'),
      'utf8'
    );
    const custMig002 = fs.readFileSync(
      path.join(repoRoot, 'packages/database-schemas/customer-db/migrations/002_buyer_addresses.sql'),
      'utf8'
    );
    const custMig003 = fs.readFileSync(
      path.join(repoRoot, 'packages/database-schemas/customer-db/migrations/003_structured_buyer_addresses.sql'),
      'utf8'
    );
    for (const token of [
      'conversations',
      'conversation_participants',
      'messages',
      'idx_conversations_one_open_per_pair',
      'fk_messages_participant',
      'idx_messages_client_idempotency'
    ]) {
      assert.ok(custMig001.includes(token), `customer migration 001 missing ${token}`);
      assert.ok(custSchema.includes(token), `customer schema.sql missing ${token}`);
    }
    for (const token of [
      'buyer_addresses',
      'idx_buyer_addresses_user_lookup',
      'idx_buyer_addresses_one_default'
    ]) {
      assert.ok(custMig002.includes(token), `customer migration 002 missing ${token}`);
      assert.ok(custSchema.includes(token), `customer schema.sql missing ${token}`);
    }
    for (const token of [
      'house_flat_floor',
      'building_society',
      'landmark_area',
      'locality',
      'formatted_address',
      'address_type',
      'custom_label',
      'chk_buyer_addresses_type'
    ]) {
      assert.ok(custMig003.includes(token), `customer migration 003 missing ${token}`);
      assert.ok(custSchema.includes(token), `customer schema.sql missing ${token}`);
    }
    passed.push('customer-schema-migration-parity');
  }

  console.log(`ALL ${passed.length} PHASE 2.7 UNIT TEST GROUPS PASSED: ${passed.join(', ')}`);
}

run();
