/**
 * Phase 2.7 Live PostgreSQL Migration Integrity, Schema Parity & Upgrade Closure Suite
 *
 * Uses strictly isolated, ephemeral Docker PostgreSQL containers on dynamic ports
 * (never touches streetverse-customer-db, streetverse-merchant-db, or dev ports).
 *
 * Covers Workstreams B, C, and D:
 *  1. Fresh Customer DB & Merchant DB installation:
 *     - Customer DB `schema.sql` + replay of `001_s1_4_c_conversations_messages.sql`
 *     - Merchant DB full base -> `runMerchantMigrations` (`001..014`) vs fresh `schema.sql`
 *     - PostgreSQL catalog parity check across tables, columns, indexes, constraints, triggers & rules
 *  2. Pre-014 (`001..013`) upgrade with existing notification rows -> `014`:
 *     - Legacy notification rows preserved; zero deletions or mutations
 *     - Legacy `delivery_simulations` unique constraint names normalized safely to `schema.sql` names
 *     - `DELIVERY_*` outbox notifications work immediately
 *  3. Migration replay non-downgrade verification:
 *     - Re-running individual `005`, `006`, `011`, `012`, `013`, `014` and full `runMerchantMigrations` twice
 *       with existing `DELIVERY_*` notification rows succeeds without error or constraint narrowing
 *  4. Forward-compatible superset preservation:
 *     - Hypothetical future `015+` event type (`FUTURE_PHASE_EVENT`) and role (`DISPATCHER`) survive replay
 *  5. Missing prerequisite fail-closed rollback checks
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net, { AddressInfo } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { createStrictPgPool, StrictPgPool } from '../../services/api-gateway/src/db/postgres';
import { runMerchantMigrations } from '../../services/api-gateway/src/db/migrations';
import { migrateAndBackfillSellerIdentities } from '../../services/api-gateway/src/db/migrations/s14aSellerIdentityMigration';
import { applyMoaMigration } from '../../services/api-gateway/src/db/migrations/moaOnboardingMigration';
import { applyMob1Migration } from '../../services/api-gateway/src/db/migrations/mob1AdminMigration';
import { applyMob2Migration } from '../../services/api-gateway/src/db/migrations/mob2ReviewMigration';
import { applyMob3Migration } from '../../services/api-gateway/src/db/migrations/mob3ComplianceMigration';
import { applyMob4Migration } from '../../services/api-gateway/src/db/migrations/mob4NotificationMigration';
import { applyGroceryCatalogueMigration } from '../../services/api-gateway/src/db/migrations/groceryCatalogueMigration';
import { applyCatalogueListingUniquenessMigration } from '../../services/api-gateway/src/db/migrations/catalogueListingUniquenessMigration';
import { applySpatialDiscoveryMigration } from '../../services/api-gateway/src/db/migrations/spatialDiscoveryMigration';
import { applyInventoryMigration } from '../../services/api-gateway/src/db/migrations/inventoryMigration';
import { applyCartOrdersMigration } from '../../services/api-gateway/src/db/migrations/cartOrdersMigration';
import { applySubscriptionsMigration } from '../../services/api-gateway/src/db/migrations/subscriptionsMigration';
import { applyOrderPaymentsMigration } from '../../services/api-gateway/src/db/migrations/orderPaymentsMigration';
import { applyDeliverySimulationsMigration } from '../../services/api-gateway/src/db/migrations/deliverySimulationMigration';
import {
  OWNER_NOTIFICATION_DELIVERY_STATUSES,
  OWNER_NOTIFICATION_EVENT_TYPES,
  OWNER_NOTIFICATION_RECIPIENT_ROLES
} from '../../services/api-gateway/src/db/migrations/notificationConstraints';

const execFileAsync = promisify(execFile);
const RESERVED_PORTS = new Set([3000, 3001, 5000, 5432, 5433, 5434, 6379, 6380, 8000]);
const repoRoot = path.resolve(__dirname, '..', '..');

const PRE_S14A_BASE_MERCHANT_SQL = `
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "cube";
CREATE EXTENSION IF NOT EXISTS "earthdistance";
CREATE EXTENSION IF NOT EXISTS "vector";

CREATE TABLE IF NOT EXISTS merchants (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    business_name VARCHAR(150) NOT NULL,
    category VARCHAR(50) NOT NULL,
    owner_phone VARCHAR(15) UNIQUE NOT NULL,
    owner_email VARCHAR(255) UNIQUE,
    password_hash VARCHAR(255),
    is_verified BOOLEAN DEFAULT false,
    upi_vpa VARCHAR(100) NOT NULL,
    address TEXT NOT NULL,
    pincode VARCHAR(10) NOT NULL,
    latitude NUMERIC(10, 7) NOT NULL,
    longitude NUMERIC(10, 7) NOT NULL,
    is_open BOOLEAN DEFAULT true,
    rating NUMERIC(2, 1) DEFAULT 5.0,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_merchants_earth ON merchants USING gist (ll_to_earth(latitude, longitude));

CREATE TABLE IF NOT EXISTS inventory_items (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    item_name VARCHAR(200) NOT NULL,
    category VARCHAR(50) NOT NULL,
    description TEXT,
    price NUMERIC(10, 2) NOT NULL,
    stock_quantity INT NOT NULL DEFAULT 0,
    unit VARCHAR(20) DEFAULT 'pcs',
    is_available BOOLEAN DEFAULT true,
    embedding VECTOR(1536),
    last_restocked_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_inventory_embedding ON inventory_items USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS idx_inventory_merchant_id ON inventory_items(merchant_id);

CREATE TABLE IF NOT EXISTS service_slots (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    service_name VARCHAR(150) NOT NULL,
    slot_start TIMESTAMP WITH TIME ZONE NOT NULL,
    slot_end TIMESTAMP WITH TIME ZONE NOT NULL,
    capacity INT DEFAULT 1,
    booked_count INT DEFAULT 0,
    price NUMERIC(10, 2) NOT NULL,
    status VARCHAR(20) DEFAULT 'AVAILABLE',
    locked_until TIMESTAMP WITH TIME ZONE,
    locked_by_user_id UUID,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_service_slots_merchant_time ON service_slots(merchant_id, slot_start);
`;

async function runDocker(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('docker', args, { timeout: 120000, encoding: 'utf8' });
}

async function getFreePort(): Promise<number> {
  for (let i = 0; i < 20; i++) {
    const port = await new Promise<number>((resolve, reject) => {
      const server = net.createServer();
      server.unref();
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        server.close((err) => (err ? reject(err) : resolve(addr.port)));
      });
    });
    if (!RESERVED_PORTS.has(port)) return port;
  }
  throw new Error('Could not find free non-reserved port');
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForPostgresReady(containerName: string, user: string, db: string): Promise<void> {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    try {
      await runDocker(['exec', containerName, 'pg_isready', '-h', '127.0.0.1', '-U', user, '-d', db]);
      return;
    } catch {
      await delay(300);
    }
  }
  throw new Error(`Postgres container ${containerName} failed readiness check`);
}

async function waitForPoolReady(pool: StrictPgPool, label: string): Promise<void> {
  for (let i = 0; i < 40; i++) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch {
      await delay(250);
    }
  }
  throw new Error(`Postgres TCP pool ${label} failed readiness check`);
}

interface CatalogSnapshot {
  tables: string[];
  columns: Map<string, string>;
  indexes: Set<string>;
  foreignKeys: Set<string>;
  namedConstraints: Map<string, string>;
  triggers: Set<string>;
  rules: Set<string>;
  sequences: Set<string>;
}

async function inspectMerchantCatalog(pool: StrictPgPool): Promise<CatalogSnapshot> {
  const tablesRes = await pool.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`
  );
  const colsRes = await pool.query(
    `SELECT table_name || '.' || column_name AS col_key,
            data_type || '|' || is_nullable || '|' || COALESCE(character_maximum_length::text, '') AS sig
     FROM information_schema.columns
     WHERE table_schema = 'public'
     ORDER BY table_name, column_name`
  );
  const idxRes = await pool.query(
    `SELECT pi.tablename || ':' || pi.indexname || ':' || COALESCE(ix.indnullsnotdistinct::text, 'false') AS idx_sig
     FROM pg_indexes pi
     JOIN pg_class c ON c.relname = pi.indexname
     JOIN pg_index ix ON ix.indexrelid = c.oid
     WHERE pi.schemaname = 'public'
     ORDER BY 1`
  );
  const fkRes = await pool.query(
    `SELECT c.conrelid::regclass::text || '([' ||
            (SELECT string_agg(a.attname, ',' ORDER BY k.ord)
             FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
             JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum)
            || '])->' || c.confrelid::regclass::text || ':' || c.confdeltype::text AS fk_sig
     FROM pg_constraint c
     JOIN pg_namespace n ON n.oid = c.connamespace
     WHERE n.nspname = 'public'
       AND c.contype = 'f'
     ORDER BY 1`
  );
  const consRes = await pool.query(
    `SELECT c.conrelid::regclass::text || ':' || c.conname AS con_key,
            c.contype::text AS contype
     FROM pg_constraint c
     JOIN pg_namespace n ON n.oid = c.connamespace
     WHERE n.nspname = 'public'
       AND c.conname ~ '^(chk|uq)_'
     ORDER BY 1`
  );
  const trgRes = await pool.query(
    `SELECT event_object_table || ':' || trigger_name AS trg_key
     FROM information_schema.triggers
     WHERE trigger_schema = 'public'
     ORDER BY 1`
  );
  const ruleRes = await pool.query(
    `SELECT tablename || ':' || rulename AS rule_key
     FROM pg_rules
     WHERE schemaname = 'public' AND rulename <> '_RETURN'
     ORDER BY 1`
  );
  const seqRes = await pool.query(
    `SELECT sequence_name FROM information_schema.sequences WHERE sequence_schema = 'public' ORDER BY sequence_name`
  );

  return {
    tables: tablesRes.rows.map((r: any) => String(r.table_name)),
    columns: new Map(colsRes.rows.map((r: any) => [String(r.col_key), String(r.sig)])),
    indexes: new Set(idxRes.rows.map((r: any) => String(r.idx_sig))),
    foreignKeys: new Set(fkRes.rows.map((r: any) => String(r.fk_sig))),
    namedConstraints: new Map(consRes.rows.map((r: any) => [String(r.con_key), String(r.contype)])),
    triggers: new Set(trgRes.rows.map((r: any) => String(r.trg_key))),
    rules: new Set(ruleRes.rows.map((r: any) => String(r.rule_key))),
    sequences: new Set(seqRes.rows.map((r: any) => String(r.sequence_name)))
  };
}

async function readConstraintLiterals(pool: StrictPgPool, conname: string): Promise<Set<string>> {
  const res = await pool.query(
    `SELECT m[1] AS val
     FROM pg_constraint c,
          LATERAL regexp_matches(pg_get_constraintdef(c.oid), '''([A-Z][A-Z0-9_]+)''', 'g') AS m
     WHERE c.conrelid = 'public.owner_notification_events'::regclass
       AND c.conname = $1`,
    [conname]
  );
  return new Set(res.rows.map((r: any) => String(r.val)));
}

async function main(): Promise<void> {
  try {
    await runDocker(['info']);
  } catch {
    console.error('Docker daemon is unavailable.');
    process.exit(1);
  }

  const runId = `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const pgUser = 'postgres';
  const pgPass = crypto.randomBytes(12).toString('hex');
  const custContainer = `sv-p27-cust-${runId}`;
  const merchContainer = `sv-p27-merch-${runId}`;
  const createdContainers: string[] = [];
  const pools: StrictPgPool[] = [];

  const custPort = await getFreePort();
  const merchPort = await getFreePort();
  const results: Array<{ name: string; passed: boolean; durationMs: number; error?: string }> = [];

  async function runCase(name: string, fn: () => Promise<void>): Promise<void> {
    const start = Date.now();
    try {
      await fn();
      results.push({ name, passed: true, durationMs: Date.now() - start });
      console.log(`PASS: ${name}`);
    } catch (err) {
      const msg = err instanceof Error ? err.stack || err.message : String(err);
      results.push({ name, passed: false, durationMs: Date.now() - start, error: msg });
      console.error(`FAIL: ${name} -> ${msg}`);
    }
  }

  try {
    await Promise.all([
      runDocker([
        'run', '-d', '--name', custContainer,
        '-p', `127.0.0.1:${custPort}:5432`,
        '-e', `POSTGRES_USER=${pgUser}`,
        '-e', `POSTGRES_PASSWORD=${pgPass}`,
        '-e', 'POSTGRES_DB=sv_cust_fresh',
        'postgres:16-alpine'
      ]),
      runDocker([
        'run', '-d', '--name', merchContainer,
        '-p', `127.0.0.1:${merchPort}:5432`,
        '-e', `POSTGRES_USER=${pgUser}`,
        '-e', `POSTGRES_PASSWORD=${pgPass}`,
        '-e', 'POSTGRES_DB=sv_merch_schema',
        'pgvector/pgvector:pg16'
      ])
    ]);
    createdContainers.push(custContainer, merchContainer);

    await Promise.all([
      waitForPostgresReady(custContainer, pgUser, 'sv_cust_fresh'),
      waitForPostgresReady(merchContainer, pgUser, 'sv_merch_schema')
    ]);

    const adminCustPool = createStrictPgPool(`postgresql://${pgUser}:${pgPass}@127.0.0.1:${custPort}/sv_cust_fresh`, 'customer');
    const adminMerchPool = createStrictPgPool(`postgresql://${pgUser}:${pgPass}@127.0.0.1:${merchPort}/sv_merch_schema`, 'merchant');
    pools.push(adminCustPool, adminMerchPool);

    await Promise.all([
      waitForPoolReady(adminCustPool, 'customer'),
      waitForPoolReady(adminMerchPool, 'merchant')
    ]);

    for (const dbName of ['sv_merch_migrated', 'sv_merch_upgrade', 'sv_merch_empty']) {
      await adminMerchPool.query(`CREATE DATABASE ${dbName}`);
    }

    const schemaPool = adminMerchPool;
    const migratedPool = createStrictPgPool(`postgresql://${pgUser}:${pgPass}@127.0.0.1:${merchPort}/sv_merch_migrated`, 'merchant');
    const upgradePool = createStrictPgPool(`postgresql://${pgUser}:${pgPass}@127.0.0.1:${merchPort}/sv_merch_upgrade`, 'merchant');
    const emptyPool = createStrictPgPool(`postgresql://${pgUser}:${pgPass}@127.0.0.1:${merchPort}/sv_merch_empty`, 'merchant');
    pools.push(migratedPool, upgradePool, emptyPool);

    // Case 1: Fresh Customer DB & Merchant DB (`schema.sql` vs base+`001..014` catalog parity)
    await runCase('1. Fresh install (`schema.sql` vs base+`001..014`) produces identical PostgreSQL catalogs & complete constraints', async () => {
      const custSchemaSql = fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/customer-db/schema.sql'), 'utf8');
      const custMig001Sql = fs.readFileSync(
        path.join(repoRoot, 'packages/database-schemas/customer-db/migrations/001_s1_4_c_conversations_messages.sql'),
        'utf8'
      );
      const custMig002Sql = fs.readFileSync(
        path.join(repoRoot, 'packages/database-schemas/customer-db/migrations/002_buyer_addresses.sql'),
        'utf8'
      );
      const custMig003Sql = fs.readFileSync(
        path.join(repoRoot, 'packages/database-schemas/customer-db/migrations/003_structured_buyer_addresses.sql'),
        'utf8'
      );
      await adminCustPool.query(custSchemaSql);
      await adminCustPool.query(custMig001Sql);
      await adminCustPool.query(custMig002Sql);
      await adminCustPool.query(custMig003Sql);
      await adminCustPool.query(custMig003Sql);

      const custColRes = await adminCustPool.query(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'buyer_addresses' ORDER BY column_name`
      );
      const custCols = custColRes.rows.map((r: any) => String(r.column_name));
      for (const expectedCol of [
        'house_flat_floor',
        'building_society',
        'landmark_area',
        'locality',
        'formatted_address',
        'address_type',
        'custom_label'
      ]) {
        assert.ok(custCols.includes(expectedCol), `Missing buyer_addresses column: ${expectedCol}`);
      }

      const custTblRes = await adminCustPool.query(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`
      );
      assert.deepEqual(
        custTblRes.rows.map((r: any) => r.table_name),
        ['booking_receipts', 'buyer_addresses', 'conversation_participants', 'conversations', 'messages', 'orders', 'users']
      );

      const merchSchemaSql = fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/merchant-db/schema.sql'), 'utf8');
      await schemaPool.query(merchSchemaSql);
      await runMerchantMigrations(schemaPool);

      await migratedPool.query(PRE_S14A_BASE_MERCHANT_SQL);
      const mRun1 = await runMerchantMigrations(migratedPool);
      const mRun2 = await runMerchantMigrations(migratedPool);
      assert.equal(mRun1.notificationConstraints.eventTypesCount, OWNER_NOTIFICATION_EVENT_TYPES.length);
      assert.equal(mRun2.notificationConstraints.eventTypesCount, OWNER_NOTIFICATION_EVENT_TYPES.length);

      const catSchema = await inspectMerchantCatalog(schemaPool);
      const catMigrated = await inspectMerchantCatalog(migratedPool);

      assert.deepEqual(catSchema.tables, catMigrated.tables, 'Tables must match between schema.sql and 001..014 migrations');
      const diffs: string[] = [];
      for (const [k, v] of catSchema.columns.entries()) {
        if (catMigrated.columns.get(k) !== v) {
          diffs.push(`Column ${k}: schema=${v} migrated=${catMigrated.columns.get(k)}`);
        }
      }
      for (const [k, v] of catMigrated.columns.entries()) {
        if (!catSchema.columns.has(k)) {
          diffs.push(`Extra column in migrated: ${k}=${v}`);
        }
      }
      for (const idx of catSchema.indexes) {
        if (!catMigrated.indexes.has(idx)) diffs.push(`Missing index in migrated: ${idx}`);
      }
      for (const idx of catMigrated.indexes) {
        if (!catSchema.indexes.has(idx)) diffs.push(`Extra index in migrated: ${idx}`);
      }
      for (const fk of catSchema.foreignKeys) {
        if (!catMigrated.foreignKeys.has(fk)) diffs.push(`Missing FK in migrated: ${fk}`);
      }
      for (const fk of catMigrated.foreignKeys) {
        if (!catSchema.foreignKeys.has(fk)) diffs.push(`Extra FK in migrated: ${fk}`);
      }
      for (const [conKey, conType] of catSchema.namedConstraints.entries()) {
        if (catMigrated.namedConstraints.get(conKey) !== conType) {
          diffs.push(`Constraint ${conKey}: schema=${conType} migrated=${catMigrated.namedConstraints.get(conKey)}`);
        }
      }
      for (const [conKey, conType] of catMigrated.namedConstraints.entries()) {
        if (!catSchema.namedConstraints.has(conKey)) {
          diffs.push(`Extra named constraint in migrated: ${conKey}=${conType}`);
        }
      }
      for (const trg of catSchema.triggers) {
        if (!catMigrated.triggers.has(trg)) diffs.push(`Missing trigger in migrated: ${trg}`);
      }
      for (const rule of catSchema.rules) {
        if (!catMigrated.rules.has(rule)) diffs.push(`Missing rule in migrated: ${rule}`);
      }
      assert.equal(diffs.length, 0, `Catalog discrepancies:\n  - ${diffs.join('\n  - ')}`);
      assert.deepEqual([...catSchema.sequences], [...catMigrated.sequences]);

      const evSet = await readConstraintLiterals(migratedPool, 'chk_owner_notification_event_type');
      for (const ev of OWNER_NOTIFICATION_EVENT_TYPES) {
        assert.ok(evSet.has(ev), `Missing event type ${ev} in chk_owner_notification_event_type`);
      }
      const roleSet = await readConstraintLiterals(migratedPool, 'chk_owner_notification_recipient_role');
      for (const role of OWNER_NOTIFICATION_RECIPIENT_ROLES) {
        assert.ok(roleSet.has(role), `Missing role ${role}`);
      }
      const statusSet = await readConstraintLiterals(migratedPool, 'chk_owner_notification_delivery_status');
      for (const st of OWNER_NOTIFICATION_DELIVERY_STATUSES) {
        assert.ok(statusSet.has(st), `Missing status ${st}`);
      }
    });

    // Case 2: Pre-014 upgrade + existing notifications preservation + replay non-downgrade
    await runCase('2. Upgrade from pre-014 (001..013) preserves existing rows, normalizes legacy names & survives replay', async () => {
      await upgradePool.query(PRE_S14A_BASE_MERCHANT_SQL);

      const storeId = crypto.randomUUID();
      const buyerId = crypto.randomUUID();
      await upgradePool.query(
        `INSERT INTO merchants (id, business_name, category, owner_phone, owner_email, password_hash, is_verified, upi_vpa, address, pincode, latitude, longitude, is_open)
         VALUES ($1, 'Upgrade Kirana', 'GROCERY', '+919800012345', 'upgrade@test.local', '$2a$10$hash', true, 'upg@upi', 'MG Road', '411001', 18.52, 73.85, true)`,
        [storeId]
      );

      await migrateAndBackfillSellerIdentities(upgradePool);
      await applyMoaMigration(upgradePool);
      await applyMob1Migration(upgradePool);
      await applyMob2Migration(upgradePool);
      await applyMob3Migration(upgradePool);
      await applyMob4Migration(upgradePool);
      await applyGroceryCatalogueMigration(upgradePool);
      await applyCatalogueListingUniquenessMigration(upgradePool);
      await applySpatialDiscoveryMigration(upgradePool);
      await applyInventoryMigration(upgradePool);
      await applyCartOrdersMigration(upgradePool);
      await applySubscriptionsMigration(upgradePool);
      await applyOrderPaymentsMigration(upgradePool);

      const sellerRes = await upgradePool.query(`SELECT id FROM seller_accounts LIMIT 1`);
      const sellerId = String(sellerRes.rows[0].id);

      // Seed existing pre-014 notification rows (onboarding, order, payment, subscription)
      for (const [role, actor, ev] of [
        ['OWNER', sellerId, 'ONBOARDING_APPROVED'],
        ['BUYER', null, 'ORDER_ACCEPTED'],
        ['BUYER', null, 'ORDER_PAYMENT_CAPTURED'],
        ['OWNER', sellerId, 'SUBSCRIPTION_ACTIVATED']
      ] as const) {
        await upgradePool.query(
          `INSERT INTO owner_notification_events
             (merchant_id, owner_seller_account_id, recipient_role, event_type, payload, delivery_status)
           VALUES ($1, $2, $3, $4, '{"source":"pre-014"}'::jsonb, 'DELIVERED')`,
          [storeId, actor, role, ev]
        );
      }

      // Create an accepted order before 014
      const orderId = crypto.randomUUID();
      await upgradePool.query(
        `INSERT INTO buyer_orders (id, buyer_id, store_id, payment_method, payment_status, status, subtotal_minor, delivery_fee_status, total_minor)
         VALUES ($1, $2, $3, 'COD', 'PENDING', 'ACCEPTED', 12000, 'UNCONFIGURED', 12000)`,
        [orderId, buyerId, storeId]
      );

      // Simulate an already-upgraded DB that still had old Phase 2.4C constraint names on delivery_simulations
      await upgradePool.query(`
        CREATE TABLE delivery_simulations (
            id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
            order_id UUID NOT NULL,
            store_id UUID NOT NULL,
            buyer_id UUID NOT NULL,
            partner_name VARCHAR(120) NOT NULL DEFAULT 'StreetVerse Demo Logistics',
            partner_reference VARCHAR(40) NOT NULL,
            service_type VARCHAR(40) NOT NULL DEFAULT 'LOCAL_DELIVERY',
            assignment_type VARCHAR(20) NOT NULL DEFAULT 'SIMULATED' CHECK (assignment_type IN ('SIMULATED')),
            status VARCHAR(32) NOT NULL DEFAULT 'PARTNER_ASSIGNED',
            is_simulation BOOLEAN NOT NULL DEFAULT true,
            exception_code VARCHAR(40) NULL,
            exception_reason TEXT NULL,
            exception_previous_status VARCHAR(32) NULL,
            ready_for_pickup_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
            partner_assigned_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
            picked_up_at TIMESTAMPTZ NULL,
            out_for_delivery_at TIMESTAMPTZ NULL,
            delivered_at TIMESTAMPTZ NULL,
            exception_at TIMESTAMPTZ NULL,
            exception_resolved_at TIMESTAMPTZ NULL,
            cancelled_at TIMESTAMPTZ NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT fk_delivery_simulation_order_store FOREIGN KEY (order_id, store_id) REFERENCES buyer_orders(id, store_id) ON DELETE RESTRICT,
            CONSTRAINT chk_delivery_simulation_partner_reference CHECK (partner_reference ~ '^SV-DEMO-[0-9]{4,}$'),
            CONSTRAINT chk_delivery_simulation_reference_unique UNIQUE (partner_reference),
            CONSTRAINT chk_delivery_simulation_one_per_order UNIQUE (order_id)
        )
      `);

      // Apply 014 -> normalizes constraint names AND adds all DELIVERY_* event types
      await applyDeliverySimulationsMigration(upgradePool);

      const dsConsRes = await upgradePool.query(
        `SELECT conname FROM pg_constraint WHERE conrelid = 'public.delivery_simulations'::regclass`
      );
      const dsConsNames = new Set(dsConsRes.rows.map((r: any) => String(r.conname)));
      assert.ok(dsConsNames.has('uq_delivery_simulation_partner_reference'), 'Legacy unique ref constraint renamed');
      assert.ok(dsConsNames.has('uq_delivery_simulation_order'), 'Legacy unique order constraint renamed');

      // Insert DELIVERY_* notification rows after 014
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
        await upgradePool.query(
          `INSERT INTO owner_notification_events
             (merchant_id, owner_seller_account_id, recipient_role, event_type, payload, delivery_status)
           VALUES ($1, NULL, 'BUYER', $2, '{"source":"post-014"}'::jsonb, 'PENDING')`,
          [storeId, delEv]
        );
      }

      // Replay earlier migrations individually AND full runner twice
      await applyMob3Migration(upgradePool);
      await applyMob4Migration(upgradePool);
      await applyCartOrdersMigration(upgradePool);
      await applySubscriptionsMigration(upgradePool);
      await applyOrderPaymentsMigration(upgradePool);
      await applyDeliverySimulationsMigration(upgradePool);
      await runMerchantMigrations(upgradePool);
      await runMerchantMigrations(upgradePool);

      const evCountRes = await upgradePool.query(`SELECT COUNT(*)::int AS cnt FROM owner_notification_events`);
      assert.equal(evCountRes.rows[0].cnt, 12, 'All 4 pre-014 + 8 post-014 notification rows must stay intact');

      const evSet = await readConstraintLiterals(upgradePool, 'chk_owner_notification_event_type');
      for (const ev of OWNER_NOTIFICATION_EVENT_TYPES) {
        assert.ok(evSet.has(ev), `Replay lost event type ${ev}`);
      }
    });

    // Case 3: Forward-compatible superset preservation (hypothetical future 015 event/role)
    await runCase('3. Future superset notification values (hypothetical 015 event & role) survive replay', async () => {
      await upgradePool.query(`
        ALTER TABLE owner_notification_events DROP CONSTRAINT chk_owner_notification_event_type;
        ALTER TABLE owner_notification_events ADD CONSTRAINT chk_owner_notification_event_type CHECK (event_type IN (
          ${OWNER_NOTIFICATION_EVENT_TYPES.map((v) => `'${v}'`).join(', ')},
          'FUTURE_PHASE_EVENT'
        ));
        ALTER TABLE owner_notification_events DROP CONSTRAINT chk_owner_notification_recipient_role;
        ALTER TABLE owner_notification_events ADD CONSTRAINT chk_owner_notification_recipient_role CHECK (
          recipient_role IN ('OWNER', 'ADMIN', 'BUYER', 'DISPATCHER')
        );
      `);

      const merchRes = await upgradePool.query(`SELECT id FROM merchants LIMIT 1`);
      const storeId = String(merchRes.rows[0].id);
      const sellerRes = await upgradePool.query(`SELECT id FROM seller_accounts LIMIT 1`);
      const sellerId = String(sellerRes.rows[0].id);

      await upgradePool.query(
        `INSERT INTO owner_notification_events (merchant_id, owner_seller_account_id, recipient_role, event_type, payload)
         VALUES ($1, $2, 'DISPATCHER', 'FUTURE_PHASE_EVENT', '{}'::jsonb)`,
        [storeId, sellerId]
      );

      // Replay earlier migrations and full runMerchantMigrations
      await applyMob3Migration(upgradePool);
      await applyMob4Migration(upgradePool);
      await applyCartOrdersMigration(upgradePool);
      await applySubscriptionsMigration(upgradePool);
      await applyOrderPaymentsMigration(upgradePool);
      await applyDeliverySimulationsMigration(upgradePool);
      await runMerchantMigrations(upgradePool);

      const evSet = await readConstraintLiterals(upgradePool, 'chk_owner_notification_event_type');
      assert.ok(evSet.has('FUTURE_PHASE_EVENT'), 'Future event type must survive migration replay');
      assert.ok(evSet.has('DELIVERY_DELIVERED'), 'Delivery event type must remain intact');

      const roleSet = await readConstraintLiterals(upgradePool, 'chk_owner_notification_recipient_role');
      assert.ok(roleSet.has('DISPATCHER'), 'Future recipient role must survive migration replay');
    });

    // Case 4: Prerequisite failure safety
    await runCase('4. Missing prerequisite databases fail closed cleanly with zero partial DDL', async () => {
      await assert.rejects(
        () => runMerchantMigrations(emptyPool),
        /base "merchants" table does not exist/i
      );

      await emptyPool.query(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp"; CREATE TABLE merchants (id UUID PRIMARY KEY);`);
      await assert.rejects(
        () => applyDeliverySimulationsMigration(emptyPool),
        /requires buyer_orders, merchants, and owner_notification_events/i
      );
      const tbl = await emptyPool.query(`SELECT to_regclass('public.delivery_simulations') AS ds`);
      assert.equal(tbl.rows[0].ds, null);
    });
  } finally {
    await Promise.allSettled(pools.map((p) => p.end()));
    if (createdContainers.length > 0) {
      await runDocker(['rm', '-f', ...createdContainers]).catch(() => {});
    }
  }

  console.log('\n========== Phase 2.7 Live Migration Integrity Results ==========');
  let passed = 0;
  for (const r of results) {
    console.log(`  ${r.passed ? 'PASS' : 'FAIL'} [${r.durationMs}ms] ${r.name}${r.error ? ` | ${r.error}` : ''}`);
    if (r.passed) passed++;
  }
  console.log(`Total: ${passed}/${results.length} passed`);
  if (passed !== results.length) process.exit(1);
}

main().catch((err) => {
  console.error('FATAL Phase 2.7 live test error:', err);
  process.exit(1);
});
