/**
 * Phase 2.1A Live PostgreSQL + Gateway Migration Integration & Catalogue Completeness Suite
 *
 * Uses disposable Docker containers on dynamic ports (never touches pre-existing
 * streetverse-customer-db, streetverse-merchant-db, or streetverse-redis).
 *
 * Covers:
 *  1. Fresh database installation (`schema.sql`) & schema/migration parity
 *  2. Upgrade from existing 001–006 schema to 007
 *  3. Normal migration invocation via `startGatewayServer` & `runMerchantMigrations` & CLI
 *  4. Repeated migration invocation & repeated application startup idempotency
 *  5. Required prerequisite validation (fail-closed)
 *  6. Atomic transaction rollback after deliberately induced migration failure
 *  7. Global & store-specific table constraints + historical ON DELETE RESTRICT preservation
 *  8. Exactly-one-source listing constraint & variant-source consistency
 *  9. Cross-store and cross-parent product/variant DB & API rejection
 * 10. Catalogue backend API completeness (retrieval, updates, soft archival, public store eligibility)
 */

import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import { AddressInfo } from 'net';
import net from 'net';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import jwt from 'jsonwebtoken';
import { createGatewayApp, startGatewayServer } from '../../services/api-gateway/src/app';
import { GatewayConfig } from '../../services/api-gateway/src/config/env';
import { createStrictPgPool, StrictPgPool } from '../../services/api-gateway/src/db/postgres';
import { runMerchantMigrations } from '../../services/api-gateway/src/db/migrations';
import { migrateAndBackfillSellerIdentities } from '../../services/api-gateway/src/db/migrations/s14aSellerIdentityMigration';
import { applyMoaMigration } from '../../services/api-gateway/src/db/migrations/moaOnboardingMigration';
import { applyMob1Migration } from '../../services/api-gateway/src/db/migrations/mob1AdminMigration';
import { applyMob2Migration } from '../../services/api-gateway/src/db/migrations/mob2ReviewMigration';
import { applyMob3Migration } from '../../services/api-gateway/src/db/migrations/mob3ComplianceMigration';
import { applyMob4Migration } from '../../services/api-gateway/src/db/migrations/mob4NotificationMigration';
import { applyGroceryCatalogueMigration } from '../../services/api-gateway/src/db/migrations/groceryCatalogueMigration';
import {
  ADMIN_ACCOUNT_PRINCIPAL_TYPE,
  SELLER_ACCOUNT_PRINCIPAL_TYPE
} from '../../services/api-gateway/src/middleware/authJwt';

const execFileAsync = promisify(execFile);
const RESERVED_PORTS = new Set([5432, 5433, 5434, 6379, 6380, 8000]);

interface TestResult {
  name: string;
  passed: boolean;
  durationMs: number;
  error?: string;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runDocker(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('docker', args, { timeout: 120000, encoding: 'utf8' });
}

async function waitForUntil(predicate: () => Promise<boolean>, timeoutMs: number, intervalMs: number, message: string) {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return;
    } catch (err) {
      lastErr = err;
    }
    await delay(intervalMs);
  }
  throw new Error(`${message}${lastErr instanceof Error ? ` (${lastErr.message})` : ''}`);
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
  throw new Error('Could not allocate isolated port.');
}

async function httpRequest(options: {
  port: number;
  method: 'GET' | 'POST' | 'PATCH';
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<{ statusCode: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        timeout: 8000,
        headers: {
          ...(payload
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload).toString() }
            : {}),
          ...(options.headers || {})
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json: any = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {
            json = null;
          }
          resolve({ statusCode: res.statusCode || 0, json });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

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
    is_open BOOLEAN DEFAULT false,
    rating NUMERIC(2, 1) DEFAULT 5.0,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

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
`;

async function main() {
  const results: TestResult[] = [];
  const containers: string[] = [];
  const pools: StrictPgPool[] = [];
  const cleanups: Array<() => Promise<unknown>> = [];
  const runId = crypto.randomBytes(4).toString('hex');
  const pgPass = `P21a_${runId}`;
  const redisPass = `P21aR_${runId}`;
  const tmpStorage = path.join(os.tmpdir(), `sv-p21a-storage-${runId}`);

  const runCase = async (name: string, fn: () => Promise<void>) => {
    const start = Date.now();
    try {
      await fn();
      results.push({ name, passed: true, durationMs: Date.now() - start });
      console.log(`PASS: ${name}`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.stack || err.message : String(err);
      results.push({ name, passed: false, durationMs: Date.now() - start, error: msg });
      console.error(`FAIL: ${name}\n${msg}`);
    }
  };

  try {
    const [freshPort, upgradePort, emptyPort, custPort, redisPort] = await Promise.all([
      getFreePort(),
      getFreePort(),
      getFreePort(),
      getFreePort(),
      getFreePort()
    ]);

    const freshContainer = `sv-p21a-fresh-${runId}`;
    const upgradeContainer = `sv-p21a-upg-${runId}`;
    const emptyContainer = `sv-p21a-empty-${runId}`;
    const custContainer = `sv-p21a-cust-${runId}`;
    const redisContainer = `sv-p21a-redis-${runId}`;
    containers.push(freshContainer, upgradeContainer, emptyContainer, custContainer, redisContainer);

    await Promise.all([
      runDocker([
        'run', '-d', '--name', freshContainer, '-p', `127.0.0.1:${freshPort}:5432`,
        '-e', 'POSTGRES_USER=postgres', '-e', `POSTGRES_PASSWORD=${pgPass}`, '-e', 'POSTGRES_DB=streetverse_merchant_db',
        'pgvector/pgvector:pg16'
      ]),
      runDocker([
        'run', '-d', '--name', upgradeContainer, '-p', `127.0.0.1:${upgradePort}:5432`,
        '-e', 'POSTGRES_USER=postgres', '-e', `POSTGRES_PASSWORD=${pgPass}`, '-e', 'POSTGRES_DB=streetverse_merchant_db',
        'pgvector/pgvector:pg16'
      ]),
      runDocker([
        'run', '-d', '--name', emptyContainer, '-p', `127.0.0.1:${emptyPort}:5432`,
        '-e', 'POSTGRES_USER=postgres', '-e', `POSTGRES_PASSWORD=${pgPass}`, '-e', 'POSTGRES_DB=streetverse_merchant_db',
        'postgres:16-alpine'
      ]),
      runDocker([
        'run', '-d', '--name', custContainer, '-p', `127.0.0.1:${custPort}:5432`,
        '-e', 'POSTGRES_USER=postgres', '-e', `POSTGRES_PASSWORD=${pgPass}`, '-e', 'POSTGRES_DB=streetverse_customer_db',
        'postgres:16-alpine'
      ]),
      runDocker([
        'run', '-d', '--name', redisContainer, '-p', `127.0.0.1:${redisPort}:6379`,
        'redis:7-alpine', 'redis-server', '--requirepass', redisPass
      ])
    ]);

    await waitForUntil(async () => {
      await Promise.all([
        runDocker(['exec', freshContainer, 'pg_isready', '-U', 'postgres', '-d', 'streetverse_merchant_db']),
        runDocker(['exec', upgradeContainer, 'pg_isready', '-U', 'postgres', '-d', 'streetverse_merchant_db']),
        runDocker(['exec', emptyContainer, 'pg_isready', '-U', 'postgres', '-d', 'streetverse_merchant_db']),
        runDocker(['exec', custContainer, 'pg_isready', '-U', 'postgres', '-d', 'streetverse_customer_db']),
        runDocker(['exec', redisContainer, 'redis-cli', '-a', redisPass, 'ping'])
      ]);
      return true;
    }, 60000, 500, 'Disposable test containers did not become ready');

    const freshUrl = `postgresql://postgres:${pgPass}@127.0.0.1:${freshPort}/streetverse_merchant_db`;
    const upgradeUrl = `postgresql://postgres:${pgPass}@127.0.0.1:${upgradePort}/streetverse_merchant_db`;
    const emptyUrl = `postgresql://postgres:${pgPass}@127.0.0.1:${emptyPort}/streetverse_merchant_db`;
    const custUrl = `postgresql://postgres:${pgPass}@127.0.0.1:${custPort}/streetverse_customer_db`;
    const redisUrl = `redis://:${redisPass}@127.0.0.1:${redisPort}`;

    const freshPool = createStrictPgPool(freshUrl, 'merchant');
    const upgradePool = createStrictPgPool(upgradeUrl, 'merchant');
    const emptyPool = createStrictPgPool(emptyUrl, 'merchant');
    const custPool = createStrictPgPool(custUrl, 'customer');
    pools.push(freshPool, upgradePool, emptyPool, custPool);

    await waitForUntil(
      async () =>
        (await freshPool.query('SELECT 1')).rows.length === 1 &&
        (await upgradePool.query('SELECT 1')).rows.length === 1 &&
        (await emptyPool.query('SELECT 1')).rows.length === 1 &&
        (await custPool.query('SELECT 1')).rows.length === 1,
      20000,
      300,
      'PostgreSQL pools connect'
    );

    const custSchemaSql = fs.readFileSync(path.resolve('packages/database-schemas/customer-db/schema.sql'), 'utf8');
    await custPool.query(custSchemaSql);

    // =========================================================================
    // CASE 1: Fresh schema.sql installation + schema/migration parity + rerun
    // =========================================================================
    await runCase('1. Fresh schema.sql install creates complete 007 schema and supports repeated migration runs', async () => {
      const freshSchemaSql = fs.readFileSync(path.resolve('packages/database-schemas/merchant-db/schema.sql'), 'utf8');
      await freshPool.query(freshSchemaSql);

      const tblRes = await freshPool.query(`
        SELECT to_regclass('public.catalogue_products') AS cp,
               to_regclass('public.catalogue_product_variants') AS cpv,
               to_regclass('public.store_specific_products') AS ssp,
               to_regclass('public.store_specific_product_variants') AS ssv,
               to_regclass('public.store_product_listings') AS spl,
               to_regclass('public.catalogue_admin_audit_events') AS caae
      `);
      const t = tblRes.rows[0];
      assert(t.cp && t.cpv && t.ssp && t.ssv && t.spl && t.caae, 'Fresh schema.sql must create all 6 catalogue tables');

      const constraintRes = await freshPool.query(`
        SELECT conname FROM pg_constraint
        WHERE conname IN (
          'chk_listing_one_product_source',
          'chk_listing_catalogue_variant_requires_product',
          'chk_listing_store_variant_requires_product',
          'fk_listing_catalogue_variant_parent',
          'fk_listing_store_product_owner',
          'fk_listing_store_variant_parent',
          'uq_catalogue_product_variants_id_product',
          'uq_store_specific_products_id_merchant',
          'uq_store_specific_variants_id_product'
        )
      `);
      assert(constraintRes.rows.length === 9, `Expected all 9 catalogue integrity constraints in fresh schema.sql, got ${constraintRes.rows.length}`);

      const run1 = await runMerchantMigrations(freshPool);
      const run2 = await runMerchantMigrations(freshPool);
      assert(run1.catalogue007.applied && run2.catalogue007.applied, 'runMerchantMigrations is idempotent on fresh DB');
    });

    // =========================================================================
    // CASE 2: Prerequisite validation & transaction rollback on failure
    // =========================================================================
    await runCase('2. Prerequisite checks fail closed and interrupted/failing 007 migration rolls back atomically', async () => {
      let emptyErr = false;
      try {
        await runMerchantMigrations(emptyPool);
      } catch (err: any) {
        emptyErr = /merchants/i.test(String(err?.message));
      }
      assert(emptyErr, 'Empty DB without base merchants table must reject migration explicitly');

      await emptyPool.query(`
        CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
        CREATE TABLE merchants (id UUID PRIMARY KEY DEFAULT uuid_generate_v4(), business_name TEXT NOT NULL);
      `);

      let missingPrereqErr = false;
      try {
        await applyGroceryCatalogueMigration(emptyPool);
      } catch (err: any) {
        missingPrereqErr = /seller_accounts.*admin_accounts/i.test(String(err?.message));
      }
      assert(missingPrereqErr, 'applyGroceryCatalogueMigration must fail when seller_accounts/admin_accounts are absent');
      const noPartial = await emptyPool.query(`SELECT to_regclass('public.catalogue_products') AS cp`);
      assert(noPartial.rows[0].cp === null, 'Failed prerequisite check must leave zero catalogue tables');

      // Now satisfy prerequisites on upgradePool up to 001..006
      await upgradePool.query(PRE_S14A_BASE_MERCHANT_SQL);
      const store1Id = '11111111-1111-4111-8111-111111111101';
      const store2Id = '11111111-1111-4111-8111-111111111102';
      await upgradePool.query(
        `INSERT INTO merchants (id, business_name, category, owner_phone, owner_email, password_hash, is_verified, upi_vpa, address, pincode, latitude, longitude, is_open)
         VALUES
           ($1, 'Approved Fresh Store', 'GROCERY', '+919855500001', 'ownerA@test.local', '$2a$10$abcdefghijklmnopqrstuvwx1234567890123456789012', false, 'a@ok', '1 MG Road', '411001', 18.52, 73.85, false),
           ($2, 'Legacy Unapproved Store', 'GROCERY', '+919855500002', 'ownerB@test.local', '$2a$10$abcdefghijklmnopqrstuvwx1234567890123456789012', true, 'b@ok', '2 FC Road', '411004', 18.53, 73.84, true)`,
        [store1Id, store2Id]
      );

      await migrateAndBackfillSellerIdentities(upgradePool);
      await applyMoaMigration(upgradePool);
      await applyMob1Migration(upgradePool);
      await applyMob2Migration(upgradePool);
      await applyMob3Migration(upgradePool);
      await applyMob4Migration(upgradePool);

      const before007 = await upgradePool.query(`
        SELECT to_regclass('public.catalogue_products') AS cp,
               to_regclass('public.store_specific_products') AS ssp
      `);
      assert(before007.rows[0].cp === null && before007.rows[0].ssp === null, '007 tables must not exist before 007 runs');

      // Induce failure halfway through 007 DDL inside the real migration runner
      let rollbackErr = false;
      try {
        await runMerchantMigrations(upgradePool, {
          catalogueMigrationSql: `
            CREATE TABLE IF NOT EXISTS catalogue_products (
              id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
              name VARCHAR(200) NOT NULL
            );
            DO $$ BEGIN RAISE EXCEPTION 'deliberate_mid_migration_abort'; END $$;
          `
        });
      } catch (err: any) {
        rollbackErr = /deliberate_mid_migration_abort/.test(String(err?.message));
      }
      assert(rollbackErr, 'Induced migration failure must propagate and never be swallowed');

      const afterRollback = await upgradePool.query(`
        SELECT to_regclass('public.catalogue_products') AS cp,
               to_regclass('public.store_product_listings') AS spl,
               to_regclass('public.store_specific_products') AS ssp
      `);
      assert(
        afterRollback.rows[0].cp === null && afterRollback.rows[0].spl === null && afterRollback.rows[0].ssp === null,
        'Rolled-back 007 migration must leave ZERO partially created catalogue tables'
      );
    });

    // =========================================================================
    // CASE 3: Real application startup (`startGatewayServer`) upgrades 001..006 -> 007
    //         and repeated startup succeeds idempotently
    // =========================================================================
    let liveGatewayPort = 0;
    const jwtSecret = `p21a-live-gateway-secret-${runId}-over-32-bytes!`;
    const gatewayConfig = (port: number): GatewayConfig => ({
      nodeEnv: 'test',
      port,
      allowedOrigins: ['http://127.0.0.1:3000'],
      jwtSecret,
      jwtIssuer: 'streetverse-api',
      jwtBuyerAudience: 'streetverse-buyer',
      jwtSellerAudience: 'streetverse-seller',
      jwtAdminAudience: 'streetverse-admin',
      jwtExpiresIn: '1h',
      jwtAdminExpiresIn: '8h',
      redisUrl,
      customerDbUrl: custUrl,
      merchantDbUrl: upgradeUrl,
      aiEngineUrl: 'http://127.0.0.1:59999',
      kycStorageDir: tmpStorage,
      notificationWorkerEnabled: false
    });

    await runCase('3. Concurrent startGatewayServer runs real migration sequence 001..007 safely and survives repeated startup', async () => {
      const [p1, p2] = await Promise.all([getFreePort(), getFreePort()]);
      const [s1, s2] = await Promise.all([
        startGatewayServer(gatewayConfig(p1)),
        startGatewayServer(gatewayConfig(p2))
      ]);
      await Promise.all([s1.shutdown(), s2.shutdown()]);

      const afterStart1 = await upgradePool.query(`
        SELECT to_regclass('public.catalogue_products') AS cp,
               to_regclass('public.store_specific_products') AS ssp,
               to_regclass('public.store_specific_product_variants') AS ssv,
               to_regclass('public.store_product_listings') AS spl
      `);
      assert(
        afterStart1.rows[0].cp && afterStart1.rows[0].ssp && afterStart1.rows[0].ssv && afterStart1.rows[0].spl,
        'Concurrent initial startup must apply migration 007 without race failures'
      );

      // Verify existing 001-006 rows preserved
      const merchCount = await upgradePool.query(`SELECT COUNT(*)::int AS cnt FROM merchants`);
      assert(merchCount.rows[0].cnt === 2, 'Pre-existing merchants preserved across upgrade');

      // Sequential repeated startup remains idempotent
      const p3 = await getFreePort();
      const s3 = await startGatewayServer(gatewayConfig(p3));
      await s3.shutdown();

      // Also test CLI provisionAdmin from unrelated cwd (os.tmpdir) resolves 007 SQL path properly
      const adminEmail = `catalogue.ops.${runId}@streetverse.ops`;
      const cliOut = await execFileAsync(
        process.execPath,
        [
          fs.existsSync(path.resolve('services/api-gateway/node_modules/tsx/dist/cli.mjs'))
            ? path.resolve('services/api-gateway/node_modules/tsx/dist/cli.mjs')
            : path.resolve('node_modules/tsx/dist/cli.mjs'),
          path.resolve('services/api-gateway/src/scripts/provisionAdmin.ts')
        ],
        {
          cwd: os.tmpdir(),
          env: {
            PATH: process.env.PATH || '',
            SystemRoot: process.env.SystemRoot || 'C:\\Windows',
            MERCHANT_DB_URL: upgradeUrl,
            ADMIN_BOOTSTRAP_EMAIL: adminEmail,
            ADMIN_BOOTSTRAP_NAME: 'Catalogue Ops Admin',
            ADMIN_BOOTSTRAP_PASSWORD: `StrongAdminPass_${runId}!9`
          },
          timeout: 30000,
          encoding: 'utf8'
        }
      );
      const parsedCli = JSON.parse(cliOut.stdout.trim());
      assert(parsedCli.success === true, 'provisionAdmin CLI succeeds with full migration sequence from tmpdir cwd');
    });

    // =========================================================================
    // CASE 4: Database constraint integrity checks (exactly-one-source, cross-store, variant-parent, RESTRICT)
    // =========================================================================
    await runCase('4. Database constraints reject invalid source, cross-store, and cross-parent references', async () => {
      const storesRes = await upgradePool.query(`SELECT id FROM merchants ORDER BY owner_phone ASC`);
      const store1Id = String(storesRes.rows[0].id);
      const store2Id = String(storesRes.rows[1].id);
      const sellersRes = await upgradePool.query(
        `SELECT seller_account_id, merchant_id FROM store_memberships WHERE role = 'OWNER'`
      );
      const seller1Id = String(sellersRes.rows.find((r) => String(r.merchant_id) === store1Id)!.seller_account_id);
      const seller2Id = String(sellersRes.rows.find((r) => String(r.merchant_id) === store2Id)!.seller_account_id);

      // Seed Global Product A + B, and Variants A1, B1
      const gA = (await upgradePool.query(
        `INSERT INTO catalogue_products (name, normalized_name, category) VALUES ('Global Tea', 'global tea', 'BEVERAGES') RETURNING id`
      )).rows[0].id;
      const gB = (await upgradePool.query(
        `INSERT INTO catalogue_products (name, normalized_name, category) VALUES ('Global Coffee', 'global coffee', 'BEVERAGES') RETURNING id`
      )).rows[0].id;
      const gvB = (await upgradePool.query(
        `INSERT INTO catalogue_product_variants (product_id, name, normalized_name) VALUES ($1, '200g Jar', '200g jar') RETURNING id`,
        [gB]
      )).rows[0].id;

      // Seed Store 1 Product + Variant and Store 2 Product + Variant
      const sp1 = (await upgradePool.query(
        `INSERT INTO store_specific_products (merchant_id, name, normalized_name, category, created_by_seller_account_id)
         VALUES ($1, 'Store1 Honey', 'store1 honey', 'GROCERY', $2) RETURNING id`,
        [store1Id, seller1Id]
      )).rows[0].id;
      const sp1b = (await upgradePool.query(
        `INSERT INTO store_specific_products (merchant_id, name, normalized_name, category, created_by_seller_account_id)
         VALUES ($1, 'Store1 Jam', 'store1 jam', 'GROCERY', $2) RETURNING id`,
        [store1Id, seller1Id]
      )).rows[0].id;
      const sv1b = (await upgradePool.query(
        `INSERT INTO store_specific_product_variants (store_product_id, name, normalized_name)
         VALUES ($1, '500g', '500g') RETURNING id`,
        [sp1b]
      )).rows[0].id;

      const sp2 = (await upgradePool.query(
        `INSERT INTO store_specific_products (merchant_id, name, normalized_name, category, created_by_seller_account_id)
         VALUES ($1, 'Store2 Spice', 'store2 spice', 'GROCERY', $2) RETURNING id`,
        [store2Id, seller2Id]
      )).rows[0].id;
      const sv2 = (await upgradePool.query(
        `INSERT INTO store_specific_product_variants (store_product_id, name, normalized_name)
         VALUES ($1, '100g', '100g') RETURNING id`,
        [sp2]
      )).rows[0].id;

      const expectPgCode = async (sql: string, values: any[], expectedCode: string, label: string) => {
        let actualCode = '';
        try {
          await upgradePool.query(sql, values);
        } catch (err: any) {
          actualCode = String(err?.code || '');
        }
        assert(actualCode === expectedCode, `${label}: expected PG SQLSTATE ${expectedCode}, got "${actualCode}"`);
      };

      // A) Neither source -> 23514
      await expectPgCode(
        `INSERT INTO store_product_listings (merchant_id, title, price, created_by_seller_account_id) VALUES ($1, 'No Src', 10, $2)`,
        [store1Id, seller1Id],
        '23514',
        'Listing with no product source rejected'
      );

      // B) Both sources -> 23514
      await expectPgCode(
        `INSERT INTO store_product_listings (merchant_id, catalogue_product_id, store_specific_product_id, title, price, created_by_seller_account_id)
         VALUES ($1, $2, $3, 'Two Src', 10, $4)`,
        [store1Id, gA, sp1, seller1Id],
        '23514',
        'Listing with both product sources rejected'
      );

      // C) Global product + store-specific variant -> 23514
      await expectPgCode(
        `INSERT INTO store_product_listings (merchant_id, catalogue_product_id, store_specific_variant_id, title, price, created_by_seller_account_id)
         VALUES ($1, $2, $3, 'Mix Global+StoreVar', 10, $4)`,
        [store1Id, gA, sv1b, seller1Id],
        '23514',
        'Global product + store-specific variant rejected'
      );

      // D) Store product + global variant -> 23514
      await expectPgCode(
        `INSERT INTO store_product_listings (merchant_id, store_specific_product_id, catalogue_variant_id, title, price, created_by_seller_account_id)
         VALUES ($1, $2, $3, 'Mix Store+GlobalVar', 10, $4)`,
        [store1Id, sp1, gvB, seller1Id],
        '23514',
        'Store product + global variant rejected'
      );

      // E) Global product gA + global variant gvB (wrong parent gB) -> 23503
      await expectPgCode(
        `INSERT INTO store_product_listings (merchant_id, catalogue_product_id, catalogue_variant_id, title, price, created_by_seller_account_id)
         VALUES ($1, $2, $3, 'Wrong Global Variant Parent', 10, $4)`,
        [store1Id, gA, gvB, seller1Id],
        '23503',
        'Global variant belonging to different product rejected'
      );

      // F) Cross-store store_specific_product_id (Store 1 referencing Store 2's sp2) -> 23503
      await expectPgCode(
        `INSERT INTO store_product_listings (merchant_id, store_specific_product_id, title, price, created_by_seller_account_id)
         VALUES ($1, $2, 'Stolen Store2 Product', 10, $3)`,
        [store1Id, sp2, seller1Id],
        '23503',
        'Cross-store store_specific_product reference rejected'
      );

      // G) Store 1 product sp1 + variant sv1b belonging to sp1b (wrong parent) -> 23503
      await expectPgCode(
        `INSERT INTO store_product_listings (merchant_id, store_specific_product_id, store_specific_variant_id, title, price, created_by_seller_account_id)
         VALUES ($1, $2, $3, 'Wrong Store Variant Parent', 10, $4)`,
        [store1Id, sp1, sv1b, seller1Id],
        '23503',
        'Store-specific variant belonging to different store product rejected'
      );

      // H) Cross-store variant (Store 1 referencing Store 2's sp2 + sv2) -> 23503
      await expectPgCode(
        `INSERT INTO store_product_listings (merchant_id, store_specific_product_id, store_specific_variant_id, title, price, created_by_seller_account_id)
         VALUES ($1, $2, $3, 'Stolen Store2 Variant', 10, $4)`,
        [store1Id, sp2, sv2, seller1Id],
        '23503',
        'Cross-store product + variant rejected'
      );

      // I) Historical preservation: ON DELETE RESTRICT blocks deleting referenced store product
      await expectPgCode(
        `DELETE FROM store_specific_products WHERE id = $1`,
        [sp1b],
        '23503',
        'ON DELETE RESTRICT blocks deleting referenced store_specific_product'
      );
    });

    // =========================================================================
    // CASE 5: Catalogue API completeness + Public store eligibility filtering
    // =========================================================================
    const gw = createGatewayApp(gatewayConfig(0));
    cleanups.push(() => gw.shutdown());
    await new Promise<void>((resolve) => {
      gw.server.listen(0, '127.0.0.1', () => resolve());
    });
    liveGatewayPort = (gw.server.address() as AddressInfo).port;

    await runCase('5. Catalogue APIs cover store product/variant retrieval, archival, listing lifecycle, and strict public store eligibility', async () => {
      const adminRow = (await upgradePool.query(`SELECT id, email FROM admin_accounts LIMIT 1`)).rows[0];
      const adminTok = jwt.sign(
        { sub: adminRow.id, role: 'ADMIN', principalType: ADMIN_ACCOUNT_PRINCIPAL_TYPE, email: adminRow.email },
        jwtSecret,
        { issuer: 'streetverse-api', audience: 'streetverse-admin', expiresIn: '1h' }
      );

      const storesRes = await upgradePool.query(`SELECT id FROM merchants ORDER BY owner_phone ASC`);
      const approvedStoreId = String(storesRes.rows[0].id);
      const legacyStoreId = String(storesRes.rows[1].id);
      const memberships = await upgradePool.query(`SELECT seller_account_id, merchant_id FROM store_memberships WHERE role = 'OWNER'`);
      const seller1Id = String(memberships.rows.find((r) => String(r.merchant_id) === approvedStoreId)!.seller_account_id);
      const seller2Id = String(memberships.rows.find((r) => String(r.merchant_id) === legacyStoreId)!.seller_account_id);
      const seller1Tok = jwt.sign(
        { sub: seller1Id, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE },
        jwtSecret,
        { issuer: 'streetverse-api', audience: 'streetverse-seller', expiresIn: '1h' }
      );
      const seller2Tok = jwt.sign(
        { sub: seller2Id, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE },
        jwtSecret,
        { issuer: 'streetverse-api', audience: 'streetverse-seller', expiresIn: '1h' }
      );

      // Mark store1 APPROVED and OPEN via authoritative onboarding profile (even with merchants.is_verified = false!)
      await upgradePool.query(`UPDATE store_onboarding_profiles SET status = 'APPROVED', approved_at = NOW() WHERE merchant_id = $1`, [approvedStoreId]);
      await upgradePool.query(`UPDATE merchants SET is_open = true, is_verified = false WHERE id = $1`, [approvedStoreId]);

      // Store2 has legacy merchants.is_verified = true AND merchants.is_open = true, BUT onboarding is NOT APPROVED (PENDING_SUBMISSION)
      await upgradePool.query(`UPDATE merchants SET is_open = true, is_verified = true WHERE id = $1`, [legacyStoreId]);

      // Create global product + variant and archive global variant
      const gProdRes = await httpRequest({
        port: liveGatewayPort,
        method: 'POST',
        path: '/api/v1/admin/catalogue/products',
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { name: 'Olive Oil', category: 'PANTRY', attributes: { unit: 'L', vegetarian: true } }
      });
      assert(gProdRes.statusCode === 201, 'Global product created');
      const gProdId = String(gProdRes.json.product.id);

      const gVarActive = await httpRequest({
        port: liveGatewayPort,
        method: 'POST',
        path: `/api/v1/admin/catalogue/products/${gProdId}/variants`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { name: '1 L Bottle', attributes: { unit: 'L', vegetarian: true } }
      });
      const gVarArch = await httpRequest({
        port: liveGatewayPort,
        method: 'POST',
        path: `/api/v1/admin/catalogue/products/${gProdId}/variants`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { name: '500 ml Bottle', attributes: { unit: 'ML', vegetarian: true } }
      });
      assert(gVarActive.statusCode === 201 && gVarArch.statusCode === 201, 'Global variants created');
      const gVarActiveId = String(gVarActive.json.variant.id);
      const gVarArchId = String(gVarArch.json.variant.id);

      // Archive second global variant
      const archGVar = await httpRequest({
        port: liveGatewayPort,
        method: 'PATCH',
        path: `/api/v1/admin/catalogue/products/${gProdId}/variants/${gVarArchId}`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { archive: true }
      });
      assert(archGVar.statusCode === 200 && archGVar.json.variant.status === 'ARCHIVED', 'Global variant archived');

      // Store 1 creates store-specific product + 2 variants, retrieves them, archives one variant
      const sProd = await httpRequest({
        port: liveGatewayPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${approvedStoreId}/catalogue/products`,
        headers: { Authorization: `Bearer ${seller1Tok}` },
        body: { name: 'House Paneer', category: 'DAIRY', attributes: { unit: 'G', vegetarian: true } }
      });
      assert(sProd.statusCode === 201, 'Store product created');
      const sProdId = String(sProd.json.product.id);

      const sVar1 = await httpRequest({
        port: liveGatewayPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${approvedStoreId}/catalogue/products/${sProdId}/variants`,
        headers: { Authorization: `Bearer ${seller1Tok}` },
        body: { name: '250g Block', attributes: { unit: 'G', vegetarian: true } }
      });
      const sVar2 = await httpRequest({
        port: liveGatewayPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${approvedStoreId}/catalogue/products/${sProdId}/variants`,
        headers: { Authorization: `Bearer ${seller1Tok}` },
        body: { name: '500g Block', attributes: { unit: 'G', vegetarian: true } }
      });
      assert(sVar1.statusCode === 201 && sVar2.statusCode === 201, 'Store variants created');
      const sVar1Id = String(sVar1.json.variant.id);
      const sVar2Id = String(sVar2.json.variant.id);

      // Single store product retrieval & store variant retrieval
      const getOneProd = await httpRequest({
        port: liveGatewayPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${approvedStoreId}/catalogue/products/${sProdId}`,
        headers: { Authorization: `Bearer ${seller1Tok}` }
      });
      assert(getOneProd.statusCode === 200 && Array.isArray(getOneProd.json.product.variants) && getOneProd.json.product.variants.length === 2, 'GET single store product returns product + variants');

      const getVars = await httpRequest({
        port: liveGatewayPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${approvedStoreId}/catalogue/products/${sProdId}/variants`,
        headers: { Authorization: `Bearer ${seller1Tok}` }
      });
      assert(getVars.statusCode === 200 && getVars.json.variants.length === 2, 'GET store product variants returns both variants');

      // Cross-store retrieval rejected cleanly
      const crossGetVars = await httpRequest({
        port: liveGatewayPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${legacyStoreId}/catalogue/products/${sProdId}/variants`,
        headers: { Authorization: `Bearer ${seller2Tok}` }
      });
      assert(crossGetVars.statusCode === 404, 'Cross-store product variant lookup must fail with 404');

      // Archive store variant sVar2
      const archSVar = await httpRequest({
        port: liveGatewayPort,
        method: 'PATCH',
        path: `/api/v1/seller/stores/${approvedStoreId}/catalogue/products/${sProdId}/variants/${sVar2Id}`,
        headers: { Authorization: `Bearer ${seller1Tok}` },
        body: { archive: true }
      });
      assert(archSVar.statusCode === 200 && archSVar.json.variant.status === 'ARCHIVED', 'Store variant soft-archived');

      // Create global & store-specific listings on Approved Store + one on Legacy Unapproved Store
      const badMixListing = await httpRequest({
        port: liveGatewayPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${approvedStoreId}/catalogue/listings`,
        headers: { Authorization: `Bearer ${seller1Tok}` },
        body: { catalogueProductId: gProdId, storeSpecificVariantId: sVar1Id, title: 'Bad Mix', price: 100 }
      });
      assert(badMixListing.statusCode === 400, 'Mixed global product + store variant rejected at API boundary');

      const lGlobal = await httpRequest({
        port: liveGatewayPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${approvedStoreId}/catalogue/listings`,
        headers: { Authorization: `Bearer ${seller1Tok}` },
        body: { catalogueProductId: gProdId, catalogueVariantId: gVarActiveId, title: 'Olive Oil 1L', price: 650 }
      });
      const lStore = await httpRequest({
        port: liveGatewayPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${approvedStoreId}/catalogue/listings`,
        headers: { Authorization: `Bearer ${seller1Tok}` },
        body: { storeSpecificProductId: sProdId, storeSpecificVariantId: sVar1Id, title: 'House Paneer 250g', price: 120 }
      });
      const lLegacyStore = await httpRequest({
        port: liveGatewayPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${legacyStoreId}/catalogue/listings`,
        headers: { Authorization: `Bearer ${seller2Tok}` },
        body: { catalogueProductId: gProdId, catalogueVariantId: gVarActiveId, title: 'Unapproved Olive Oil', price: 600 }
      });
      assert(lGlobal.statusCode === 201 && lStore.statusCode === 201 && lLegacyStore.statusCode === 201, 'All valid listings created');
      const lGlobalId = String(lGlobal.json.listing.id);
      const lStoreId = String(lStore.json.listing.id);

      // Seller retrieves store listings
      const sellerListings = await httpRequest({
        port: liveGatewayPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${approvedStoreId}/catalogue/listings`,
        headers: { Authorization: `Bearer ${seller1Tok}` }
      });
      assert(sellerListings.statusCode === 200 && sellerListings.json.listings.length === 2, 'Seller retrieves both active store listings');

      // Update listing title & price, then inspect public listings
      const patchListing = await httpRequest({
        port: liveGatewayPort,
        method: 'PATCH',
        path: `/api/v1/seller/stores/${approvedStoreId}/catalogue/listings/${lStoreId}`,
        headers: { Authorization: `Bearer ${seller1Tok}` },
        body: { title: 'Fresh House Paneer 250g', price: 135 }
      });
      assert(patchListing.statusCode === 200 && patchListing.json.listing.price === 135 && patchListing.json.listing.title === 'Fresh House Paneer 250g', 'Listing updated cleanly');

      // Public eligibility: Approved open store (with is_verified=false) MUST expose active listings!
      const pubApproved = await httpRequest({
        port: liveGatewayPort,
        method: 'GET',
        path: `/api/v1/catalogue/stores/${approvedStoreId}/listings`
      });
      assert(pubApproved.statusCode === 200 && pubApproved.json.listings.length === 2, `Approved open store must expose 2 public listings even with legacy is_verified=false, got ${pubApproved.json?.listings?.length}`);

      // Public eligibility: Legacy unapproved store (with is_verified=true, is_open=true, status=PENDING_SUBMISSION) MUST expose 0!
      const pubLegacy = await httpRequest({
        port: liveGatewayPort,
        method: 'GET',
        path: `/api/v1/catalogue/stores/${legacyStoreId}/listings`
      });
      assert(pubLegacy.statusCode === 200 && pubLegacy.json.listings.length === 0, 'Unapproved store with legacy is_verified=true must NOT expose public listings');

      // Archive store listing lGlobal -> public listings drop to 1
      const archListing = await httpRequest({
        port: liveGatewayPort,
        method: 'PATCH',
        path: `/api/v1/seller/stores/${approvedStoreId}/catalogue/listings/${lGlobalId}`,
        headers: { Authorization: `Bearer ${seller1Tok}` },
        body: { archive: true }
      });
      assert(archListing.statusCode === 200 && archListing.json.listing.status === 'ARCHIVED', 'Listing archived');

      const pubAfterArchive = await httpRequest({
        port: liveGatewayPort,
        method: 'GET',
        path: `/api/v1/catalogue/stores/${approvedStoreId}/listings`
      });
      assert(pubAfterArchive.statusCode === 200 && pubAfterArchive.json.listings.length === 1, 'Archived listing hidden publicly');

      // Archive store-specific product sProd -> remaining store listing also hidden publicly!
      const archSProd = await httpRequest({
        port: liveGatewayPort,
        method: 'PATCH',
        path: `/api/v1/seller/stores/${approvedStoreId}/catalogue/products/${sProdId}`,
        headers: { Authorization: `Bearer ${seller1Tok}` },
        body: { archive: true }
      });
      assert(archSProd.statusCode === 200 && archSProd.json.product.status === 'ARCHIVED', 'Store product soft-archived');

      const pubAfterProdArchive = await httpRequest({
        port: liveGatewayPort,
        method: 'GET',
        path: `/api/v1/catalogue/stores/${approvedStoreId}/listings`
      });
      assert(pubAfterProdArchive.statusCode === 200 && pubAfterProdArchive.json.listings.length === 0, 'Listings of archived store product hidden publicly');

      // Verify persistent DB history preserved (soft-archived rows still present)
      const histCount = await upgradePool.query(`SELECT COUNT(*)::int AS cnt FROM store_product_listings WHERE merchant_id = $1`, [approvedStoreId]);
      assert(histCount.rows[0].cnt === 2, 'Soft-archived listings preserved in historical DB records');
    });

    // =========================================================================
    // CASE 6: Admin global product PATCH category validation & merge collision rollback
    // =========================================================================
    await runCase('6. Admin global PATCH validates category/attributes and merge enforces collision rollback & audit history', async () => {
      const adminRow = (await upgradePool.query(`SELECT id, email FROM admin_accounts LIMIT 1`)).rows[0];
      const adminTok = jwt.sign(
        { sub: adminRow.id, role: 'ADMIN', principalType: ADMIN_ACCOUNT_PRINCIPAL_TYPE, email: adminRow.email },
        jwtSecret,
        { issuer: 'streetverse-api', audience: 'streetverse-admin', expiresIn: '1h' }
      );
      const storesRes = await upgradePool.query(`SELECT id FROM merchants ORDER BY owner_phone ASC`);
      const store1Id = String(storesRes.rows[0].id);
      const store2Id = String(storesRes.rows[1].id);
      const memberships = await upgradePool.query(`SELECT seller_account_id, merchant_id FROM store_memberships WHERE role = 'OWNER'`);
      const seller1Id = String(memberships.rows.find((r) => String(r.merchant_id) === store1Id)!.seller_account_id);
      const seller2Id = String(memberships.rows.find((r) => String(r.merchant_id) === store2Id)!.seller_account_id);
      const seller1Tok = jwt.sign(
        { sub: seller1Id, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE },
        jwtSecret,
        { issuer: 'streetverse-api', audience: 'streetverse-seller', expiresIn: '1h' }
      );
      const seller2Tok = jwt.sign(
        { sub: seller2Id, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE },
        jwtSecret,
        { issuer: 'streetverse-api', audience: 'streetverse-seller', expiresIn: '1h' }
      );

      // Create global product & verify Admin PATCH validates category, persisted attributes, and rejects null attributes
      const g1 = await httpRequest({
        port: liveGatewayPort,
        method: 'POST',
        path: '/api/v1/admin/catalogue/products',
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { name: 'Merge Source Flour', category: 'PANTRY', attributes: { unit: 'KG', vegetarian: true } }
      });
      const g2 = await httpRequest({
        port: liveGatewayPort,
        method: 'POST',
        path: '/api/v1/admin/catalogue/products',
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { name: 'Merge Target Flour', category: 'PANTRY', attributes: { unit: 'KG', vegetarian: true } }
      });
      assert(g1.statusCode === 201 && g2.statusCode === 201, 'Global merge products created');
      const sourceId = String(g1.json.product.id);
      const targetId = String(g2.json.product.id);

      const badAdminCategory = await httpRequest({
        port: liveGatewayPort,
        method: 'PATCH',
        path: `/api/v1/admin/catalogue/products/${sourceId}`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { category: 'ELECTRONICS' }
      });
      assert(badAdminCategory.statusCode === 400, 'Admin PATCH rejects unsupported grocery category');

      const badAdminNullAttrs = await httpRequest({
        port: liveGatewayPort,
        method: 'PATCH',
        path: `/api/v1/admin/catalogue/products/${sourceId}`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { attributes: null }
      });
      assert(badAdminNullAttrs.statusCode === 400, 'Admin PATCH rejects null attributes payload');

      const badAdminAttrs = await httpRequest({
        port: liveGatewayPort,
        method: 'PATCH',
        path: `/api/v1/admin/catalogue/products/${sourceId}`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { attributes: { unit: 'PCS' } }
      });
      assert(badAdminAttrs.statusCode === 400, 'Admin PATCH rejects PCS for PANTRY product');

      const validAdminPatch = await httpRequest({
        port: liveGatewayPort,
        method: 'PATCH',
        path: `/api/v1/admin/catalogue/products/${sourceId}`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { brand: 'HeritageMills', attributes: { vegetarian: true } }
      });
      assert(
        validAdminPatch.statusCode === 200 &&
          validAdminPatch.json.product.brand === 'HeritageMills' &&
          validAdminPatch.json.product.attributes.unit === 'KG',
        'Admin PATCH updates brand while preserving omitted unit attribute'
      );

      // Collision test: Store 1 lists BOTH sourceId and targetId -> merge must fail with 409 and roll back cleanly
      const l1 = await httpRequest({
        port: liveGatewayPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${store1Id}/catalogue/listings`,
        headers: { Authorization: `Bearer ${seller1Tok}` },
        body: { catalogueProductId: sourceId, title: 'Store1 Source Flour', price: 80 }
      });
      const l2 = await httpRequest({
        port: liveGatewayPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${store1Id}/catalogue/listings`,
        headers: { Authorization: `Bearer ${seller1Tok}` },
        body: { catalogueProductId: targetId, title: 'Store1 Target Flour', price: 85 }
      });
      assert(l1.statusCode === 201 && l2.statusCode === 201, 'Collision listings created');

      const mergeConflict = await httpRequest({
        port: liveGatewayPort,
        method: 'POST',
        path: `/api/v1/admin/catalogue/products/${sourceId}/merge/${targetId}`,
        headers: { Authorization: `Bearer ${adminTok}` }
      });
      assert(mergeConflict.statusCode === 409 && mergeConflict.json.code === 'MERGE_LISTING_CONFLICT', 'Merge collision returns 409');

      // Verify full rollback of collision
      const srcAfterConflict = await upgradePool.query(`SELECT status FROM catalogue_products WHERE id=$1`, [sourceId]);
      assert(srcAfterConflict.rows[0].status === 'ACTIVE', 'Source remains ACTIVE after collision rollback');
      const srcListingAfterConflict = await upgradePool.query(`SELECT catalogue_product_id FROM store_product_listings WHERE id=$1`, [l1.json.listing.id]);
      assert(String(srcListingAfterConflict.rows[0].catalogue_product_id) === sourceId, 'Listing unchanged after collision rollback');
      const auditCountBefore = await upgradePool.query(`SELECT COUNT(*)::int AS cnt FROM catalogue_admin_audit_events WHERE source_product_id=$1`, [sourceId]);
      assert(auditCountBefore.rows[0].cnt === 0, 'Zero merge audit rows written after rolled-back merge');

      // Archive store1's source listing so store2's non-colliding listing on sourceId merges cleanly
      await httpRequest({
        port: liveGatewayPort,
        method: 'PATCH',
        path: `/api/v1/seller/stores/${store1Id}/catalogue/listings/${l1.json.listing.id}`,
        headers: { Authorization: `Bearer ${seller1Tok}` },
        body: { archive: true }
      });
      const lStore2 = await httpRequest({
        port: liveGatewayPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${store2Id}/catalogue/listings`,
        headers: { Authorization: `Bearer ${seller2Tok}` },
        body: { catalogueProductId: sourceId, title: 'Store2 Source Flour', price: 78 }
      });
      assert(lStore2.statusCode === 201, 'Non-colliding Store 2 listing created');

      const mergeOk = await httpRequest({
        port: liveGatewayPort,
        method: 'POST',
        path: `/api/v1/admin/catalogue/products/${sourceId}/merge/${targetId}`,
        headers: { Authorization: `Bearer ${adminTok}` }
      });
      assert(mergeOk.statusCode === 200 && mergeOk.json.success === true, 'Non-colliding merge succeeds');

      const srcAfterMerge = await upgradePool.query(`SELECT status FROM catalogue_products WHERE id=$1`, [sourceId]);
      assert(srcAfterMerge.rows[0].status === 'MERGED', 'Source marked MERGED');
      const reassigned = await upgradePool.query(`SELECT catalogue_product_id FROM store_product_listings WHERE id=$1`, [lStore2.json.listing.id]);
      assert(String(reassigned.rows[0].catalogue_product_id) === targetId, 'Store 2 listing reassigned to targetId');
      const auditCountAfter = await upgradePool.query(`SELECT COUNT(*)::int AS cnt FROM catalogue_admin_audit_events WHERE source_product_id=$1 AND target_product_id=$2`, [sourceId, targetId]);
      assert(auditCountAfter.rows[0].cnt === 1, 'Merge audit row persisted');

      // Merging an already-MERGED product fails cleanly with 404
      const remerge = await httpRequest({
        port: liveGatewayPort,
        method: 'POST',
        path: `/api/v1/admin/catalogue/products/${sourceId}/merge/${targetId}`,
        headers: { Authorization: `Bearer ${adminTok}` }
      });
      assert(remerge.statusCode === 404, 'Already-merged product cannot be merged again');
    });
  } finally {
    for (const cleanup of cleanups) {
      await cleanup().catch(() => {});
    }
    for (const p of pools) {
      await p.end().catch(() => {});
    }
    await Promise.all(containers.map((c) => runDocker(['rm', '-f', c]).catch(() => {})));
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\nPhase 2.1A Migration & Catalogue Live Summary: ${passed} passed, ${failed} failed, 0 skipped (${results.length} total)`);
  if (failed > 0 || passed === 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
