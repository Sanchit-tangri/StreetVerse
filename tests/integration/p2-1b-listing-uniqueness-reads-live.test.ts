/**
 * Phase 2.1B Live PostgreSQL Integration Suite:
 *  - Migration 008 (`008_catalogue_listing_uniqueness.sql`) fresh install, upgrade from 001–007,
 *    conflict detection without destructive data edits, and repeated startup safety
 *  - Active store listing uniqueness (`NULLS NOT DISTINCT`) for global & store-specific products,
 *    variant isolation, archival relisting, and reactivation conflict rejection
 *  - Admin global catalogue read API (`GET /api/v1/admin/catalogue/products`)
 *  - Public eligible-store discovery API (`GET /api/v1/catalogue/stores`)
 *
 * Uses isolated disposable Docker containers on dynamic ports.
 * Never modifies pre-existing development containers.
 */

import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import net, { AddressInfo } from 'net';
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
  applyCatalogueListingUniquenessMigration,
  CatalogueListingDuplicateError
} from '../../services/api-gateway/src/db/migrations/catalogueListingUniquenessMigration';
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
  const pgPass = `P21b_${runId}`;
  const redisPass = `P21bR_${runId}`;
  const tmpStorage = path.join(os.tmpdir(), `sv-p21b-storage-${runId}`);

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
    const [freshPort, upgradePort, prereqPort, custPort, redisPort] = await Promise.all([
      getFreePort(),
      getFreePort(),
      getFreePort(),
      getFreePort(),
      getFreePort()
    ]);

    const freshContainer = `sv-p21b-fresh-${runId}`;
    const upgradeContainer = `sv-p21b-upg-${runId}`;
    const prereqContainer = `sv-p21b-pre-${runId}`;
    const custContainer = `sv-p21b-cust-${runId}`;
    const redisContainer = `sv-p21b-redis-${runId}`;
    containers.push(freshContainer, upgradeContainer, prereqContainer, custContainer, redisContainer);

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
        'run', '-d', '--name', prereqContainer, '-p', `127.0.0.1:${prereqPort}:5432`,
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
        runDocker(['exec', prereqContainer, 'pg_isready', '-U', 'postgres', '-d', 'streetverse_merchant_db']),
        runDocker(['exec', custContainer, 'pg_isready', '-U', 'postgres', '-d', 'streetverse_customer_db']),
        runDocker(['exec', redisContainer, 'redis-cli', '-a', redisPass, 'ping'])
      ]);
      return true;
    }, 60000, 500, 'Disposable containers did not become ready');

    const freshUrl = `postgresql://postgres:${pgPass}@127.0.0.1:${freshPort}/streetverse_merchant_db`;
    const upgradeUrl = `postgresql://postgres:${pgPass}@127.0.0.1:${upgradePort}/streetverse_merchant_db`;
    const prereqUrl = `postgresql://postgres:${pgPass}@127.0.0.1:${prereqPort}/streetverse_merchant_db`;
    const custUrl = `postgresql://postgres:${pgPass}@127.0.0.1:${custPort}/streetverse_customer_db`;
    const redisUrl = `redis://:${redisPass}@127.0.0.1:${redisPort}`;

    const freshPool = createStrictPgPool(freshUrl, 'merchant');
    const upgradePool = createStrictPgPool(upgradeUrl, 'merchant');
    const prereqPool = createStrictPgPool(prereqUrl, 'merchant');
    const custPool = createStrictPgPool(custUrl, 'customer');
    pools.push(freshPool, upgradePool, prereqPool, custPool);

    await waitForUntil(
      async () =>
        (await freshPool.query('SELECT 1')).rows.length === 1 &&
        (await upgradePool.query('SELECT 1')).rows.length === 1 &&
        (await prereqPool.query('SELECT 1')).rows.length === 1 &&
        (await custPool.query('SELECT 1')).rows.length === 1,
      20000,
      300,
      'Pools connect'
    );

    const custSchemaSql = fs.readFileSync(path.resolve('packages/database-schemas/customer-db/schema.sql'), 'utf8');
    await custPool.query(custSchemaSql);

    // =========================================================================
    // CASE 1: Migration 008 fresh install parity & prerequisite failure check
    // =========================================================================
    await runCase('1. Migration 008 matches fresh schema.sql (NULLS NOT DISTINCT) and checks prerequisites', async () => {
      const freshSchemaSql = fs.readFileSync(path.resolve('packages/database-schemas/merchant-db/schema.sql'), 'utf8');
      await freshPool.query(freshSchemaSql);

      const idxRes = await freshPool.query(`
        SELECT c.relname, ix.indnullsnotdistinct
        FROM pg_index ix
        JOIN pg_class c ON c.oid = ix.indexrelid
        WHERE c.relname IN ('uq_store_global_listing', 'uq_store_specific_listing')
        ORDER BY c.relname
      `);
      assert(idxRes.rows.length === 2, 'Fresh schema.sql must define both active listing unique indexes');
      assert(
        idxRes.rows.every((r) => r.indnullsnotdistinct === true),
        'Both uq_store_global_listing and uq_store_specific_listing must have indnullsnotdistinct=true'
      );

      const m1 = await runMerchantMigrations(freshPool);
      const m2 = await runMerchantMigrations(freshPool);
      assert(m1.catalogue008.applied && m2.catalogue008.applied, 'Repeated runMerchantMigrations with 008 succeeds');

      // Prerequisite validation when 007 tables are absent
      let prereqFailed = false;
      try {
        await applyCatalogueListingUniquenessMigration(prereqPool);
      } catch (err: any) {
        prereqFailed = /migration 007/i.test(String(err?.message));
      }
      assert(prereqFailed, 'Migration 008 must reject DBs missing migration 007 catalogue tables');
    });

    // =========================================================================
    // CASE 2: Existing 001–007 duplicate detection & clean upgrade to 008
    // =========================================================================
    const storeApproved1 = '22222222-2222-4222-8222-222222222201';
    const storeApproved2 = '22222222-2222-4222-8222-222222222202';
    const storeClosed = '22222222-2222-4222-8222-222222222203';
    const storeSuspended = '22222222-2222-4222-8222-222222222204';
    const storeLegacyUnapproved = '22222222-2222-4222-8222-222222222205';
    const storeEmpty = '22222222-2222-4222-8222-222222222206';
    const adminId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';

    await runCase('2. Upgrade 001–007 -> 008 detects existing duplicates safely without mutating data, then upgrades cleanly once resolved', async () => {
      await upgradePool.query(PRE_S14A_BASE_MERCHANT_SQL);
      await upgradePool.query(
        `INSERT INTO merchants (id, business_name, category, owner_phone, owner_email, password_hash, is_verified, upi_vpa, address, pincode, latitude, longitude, is_open, rating)
         VALUES
           ($1, 'Alpha Fresh Market', 'GROCERY', '+919866600001', 'alpha@store.test', '$2a$10$abcdefghijklmnopqrstuvwx1234567890123456789012', false, 'alpha@ok', '10 Koregaon Park, Pune', '411001', 18.5362, 73.8939, true, 4.9),
           ($2, 'Beta Kirana Corner', 'GROCERY', '+919866600002', 'beta@store.test', '$2a$10$abcdefghijklmnopqrstuvwx1234567890123456789012', false, 'beta@ok', '20 Viman Nagar, Pune', '411014', 18.5679, 73.9143, true, 4.6),
           ($3, 'Closed Approved Shop', 'GROCERY', '+919866600003', 'closed@store.test', '$2a$10$abcdefghijklmnopqrstuvwx1234567890123456789012', false, 'closed@ok', '30 Baner, Pune', '411045', 18.5590, 73.7868, false, 4.5),
           ($4, 'Suspended Shop', 'GROCERY', '+919866600004', 'susp@store.test', '$2a$10$abcdefghijklmnopqrstuvwx1234567890123456789012', false, 'susp@ok', '40 Wakad, Pune', '411057', 18.5987, 73.7610, false, 4.4),
           ($5, 'Legacy Unapproved Shop', 'GROCERY', '+919866600005', 'legacy@store.test', '$2a$10$abcdefghijklmnopqrstuvwx1234567890123456789012', true, 'leg@ok', '50 Aundh, Pune', '411007', 18.5580, 73.8075, true, 4.7),
           ($6, 'Empty Approved Open Shop', 'GROCERY', '+919866600006', 'empty@store.test', '$2a$10$abcdefghijklmnopqrstuvwx1234567890123456789012', false, 'emp@ok', '60 Kothrud, Pune', '411038', 18.5074, 73.8077, true, 4.8)`,
        [storeApproved1, storeApproved2, storeClosed, storeSuspended, storeLegacyUnapproved, storeEmpty]
      );

      await migrateAndBackfillSellerIdentities(upgradePool);
      await applyMoaMigration(upgradePool);
      await applyMob1Migration(upgradePool);
      await applyMob2Migration(upgradePool);
      await applyMob3Migration(upgradePool);
      await applyMob4Migration(upgradePool);
      await applyGroceryCatalogueMigration(upgradePool);

      const seller1Id = String(
        (await upgradePool.query(`SELECT seller_account_id FROM store_memberships WHERE merchant_id=$1`, [storeApproved1])).rows[0].seller_account_id
      );

      // Under 007 (before 008), simulate legacy duplicate active NULL-variant global & store-specific listings
      const tempGlobalId = (
        await upgradePool.query(
          `INSERT INTO catalogue_products (name, normalized_name, category) VALUES ('Pre008 Conflict Dal', 'pre008 conflict dal', 'PANTRY') RETURNING id`
        )
      ).rows[0].id;
      const tempStoreProdId = (
        await upgradePool.query(
          `INSERT INTO store_specific_products (merchant_id, name, normalized_name, category, created_by_seller_account_id)
           VALUES ($1, 'Pre008 Store Spice', 'pre008 store spice', 'PANTRY', $2) RETURNING id`,
          [storeApproved1, seller1Id]
        )
      ).rows[0].id;

      const dupG1 = (
        await upgradePool.query(
          `INSERT INTO store_product_listings (merchant_id, catalogue_product_id, title, price, created_by_seller_account_id)
           VALUES ($1, $2, 'Dup Global 1', 100, $3) RETURNING id`,
          [storeApproved1, tempGlobalId, seller1Id]
        )
      ).rows[0].id;
      const dupG2 = (
        await upgradePool.query(
          `INSERT INTO store_product_listings (merchant_id, catalogue_product_id, title, price, created_by_seller_account_id)
           VALUES ($1, $2, 'Dup Global 2', 110, $3) RETURNING id`,
          [storeApproved1, tempGlobalId, seller1Id]
        )
      ).rows[0].id;
      const dupS1 = (
        await upgradePool.query(
          `INSERT INTO store_product_listings (merchant_id, store_specific_product_id, title, price, created_by_seller_account_id)
           VALUES ($1, $2, 'Dup Store 1', 50, $3) RETURNING id`,
          [storeApproved1, tempStoreProdId, seller1Id]
        )
      ).rows[0].id;
      const dupS2 = (
        await upgradePool.query(
          `INSERT INTO store_product_listings (merchant_id, store_specific_product_id, title, price, created_by_seller_account_id)
           VALUES ($1, $2, 'Dup Store 2', 55, $3) RETURNING id`,
          [storeApproved1, tempStoreProdId, seller1Id]
        )
      ).rows[0].id;

      // Attempt migration 008 via normal runner -> must fail explicitly with CatalogueListingDuplicateError and NOT delete rows!
      let caught: unknown;
      try {
        await runMerchantMigrations(upgradePool);
      } catch (err) {
        caught = err;
      }
      assert(caught instanceof CatalogueListingDuplicateError, 'Migration 008 must raise CatalogueListingDuplicateError on duplicate rows');
      assert(caught.conflicts.length === 2, `Expected 2 conflict groups (1 global + 1 store-specific), got ${caught.conflicts.length}`);

      // Verify existing data untouched (0 silent deletes/merges)
      const remaining = await upgradePool.query(
        `SELECT COUNT(*)::int AS cnt FROM store_product_listings WHERE id IN ($1,$2,$3,$4) AND status='ACTIVE'`,
        [dupG1, dupG2, dupS1, dupS2]
      );
      assert(remaining.rows[0].cnt === 4, 'Failed migration 008 must never silently delete or merge conflicting rows');

      // Resolve conflicts explicitly by archiving the extra rows, then verify normal startup runs 008 cleanly
      await upgradePool.query(`UPDATE store_product_listings SET status = 'ARCHIVED' WHERE id IN ($1, $2)`, [dupG2, dupS2]);

      const jwtSecret = `p21b-secret-${runId}-more-than-32-bytes!`;
      const p1 = await getFreePort();
      const s1 = await startGatewayServer({
        nodeEnv: 'test',
        port: p1,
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
      await s1.shutdown();

      // Clean up temporary test listings/products so later cases have clean data
      await upgradePool.query(`UPDATE store_product_listings SET status = 'ARCHIVED' WHERE id IN ($1, $2)`, [dupG1, dupS1]);
      await upgradePool.query(`UPDATE catalogue_products SET status = 'ARCHIVED' WHERE id = $1`, [tempGlobalId]);
      await upgradePool.query(`UPDATE store_specific_products SET status = 'ARCHIVED' WHERE id = $1`, [tempStoreProdId]);

      const idxAfter = await upgradePool.query(`
        SELECT c.relname, ix.indnullsnotdistinct
        FROM pg_index ix
        JOIN pg_class c ON c.oid = ix.indexrelid
        WHERE c.relname IN ('uq_store_global_listing', 'uq_store_specific_listing')
        ORDER BY c.relname
      `);
      assert(idxAfter.rows.length === 2 && idxAfter.rows.every((r) => r.indnullsnotdistinct === true), 'Migration 008 upgraded both indexes cleanly');
    });

    // Seed Admin + onboarding states & start live gateway for API tests
    await upgradePool.query(
      `INSERT INTO admin_accounts (id, email, full_name, password_hash, role, status)
       VALUES ($1, 'p21b.admin@streetverse.ops', 'P21B Admin', 'not-a-login-hash', 'ADMIN', 'ACTIVE')`,
      [adminId]
    );

    // Configure authoritative onboarding statuses & open flags (MO-A closes legacy stores on migration):
    await upgradePool.query(
      `UPDATE store_onboarding_profiles sop
       SET status = 'APPROVED',
           approved_address = m.address,
           approved_pincode = m.pincode,
           approved_latitude = m.latitude,
           approved_longitude = m.longitude,
           approved_at = NOW()
       FROM merchants m
       WHERE m.id = sop.merchant_id
         AND sop.merchant_id IN ($1, $2, $3, $4)`,
      [storeApproved1, storeApproved2, storeClosed, storeEmpty]
    );
    await upgradePool.query(
      `UPDATE store_onboarding_profiles SET status = 'SUSPENDED' WHERE merchant_id = $1`,
      [storeSuspended]
    );
    await upgradePool.query(
      `UPDATE merchants SET is_open = true WHERE id IN ($1, $2, $3, $4)`,
      [storeApproved1, storeApproved2, storeEmpty, storeLegacyUnapproved]
    );

    const jwtSecret = `p21b-live-api-secret-${runId}-over-32-bytes!`;
    const cfg: GatewayConfig = {
      nodeEnv: 'test',
      port: 0,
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
    };
    const gw = createGatewayApp(cfg);
    cleanups.push(() => gw.shutdown());
    await new Promise<void>((resolve) => {
      gw.server.listen(0, '127.0.0.1', () => resolve());
    });
    const apiPort = (gw.server.address() as AddressInfo).port;

    const adminTok = jwt.sign(
      { sub: adminId, role: 'ADMIN', principalType: ADMIN_ACCOUNT_PRINCIPAL_TYPE, email: 'p21b.admin@streetverse.ops' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-admin', expiresIn: '1h' }
    );
    const getSellerTok = async (storeId: string) => {
      const r = await upgradePool.query(`SELECT seller_account_id FROM store_memberships WHERE merchant_id=$1`, [storeId]);
      return jwt.sign(
        { sub: String(r.rows[0].seller_account_id), role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE },
        jwtSecret,
        { issuer: 'streetverse-api', audience: 'streetverse-seller', expiresIn: '1h' }
      );
    };
    const seller1Tok = await getSellerTok(storeApproved1);
    const seller2Tok = await getSellerTok(storeApproved2);
    const sellerClosedTok = await getSellerTok(storeClosed);
    const sellerLegacyTok = await getSellerTok(storeLegacyUnapproved);
    const buyerTok = jwt.sign(
      { sub: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb9', role: 'BUYER' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-buyer', expiresIn: '1h' }
    );

    // =========================================================================
    // CASE 3: Duplicate active listing rejection, variants, archive & reactivation
    // =========================================================================
    let globalPantryId = '';
    let globalDairyId = '';
    let globalBeverageId = '';
    let globalArchivedId = '';
    let globalMergeSrcId = '';
    let globalMergeTgtId = '';
    let globalDairyVar1Id = '';
    let globalDairyVar2Id = '';
    let globalDairyVarArchId = '';

    await runCase('3. Listing uniqueness blocks NULL-variant duplicates, allows distinct variants, supports archive relist, and blocks reactivation conflicts', async () => {
      const mkGlobal = async (body: Record<string, unknown>) => {
        const res = await httpRequest({
          port: apiPort,
          method: 'POST',
          path: '/api/v1/admin/catalogue/products',
          headers: { Authorization: `Bearer ${adminTok}` },
          body
        });
        assert(res.statusCode === 201, `Create global product failed: ${JSON.stringify(res.json)}`);
        return String(res.json.product.id);
      };

      globalPantryId = await mkGlobal({ name: 'Arhar Toor Dal', brand: 'FarmPure', category: 'PANTRY', barcode: 'BC-DAL-01', attributes: { unit: 'KG', vegetarian: true } });
      globalDairyId = await mkGlobal({ name: 'Organic Cow Milk', brand: 'DairyFresh', category: 'DAIRY', barcode: 'BC-MILK-01', attributes: { unit: 'L', vegetarian: true } });
      globalBeverageId = await mkGlobal({ name: '100% Alphonso Juice', brand: 'SunSip', category: 'BEVERAGES', barcode: 'BC-JUICE-01', attributes: { unit: 'ML', flavour: 'Mango' } });
      globalArchivedId = await mkGlobal({ name: 'Retired Soda', brand: 'OldPop', category: 'BEVERAGES', barcode: 'BC-OLD-01', attributes: { unit: 'ML', flavour: 'Cola' } });
      globalMergeSrcId = await mkGlobal({ name: 'Duplicate Sugar Brand A', brand: 'SweetA', category: 'PANTRY', attributes: { unit: 'KG', vegetarian: true } });
      globalMergeTgtId = await mkGlobal({ name: 'Canonical Sugar', brand: 'SweetCo', category: 'PANTRY', attributes: { unit: 'KG', vegetarian: true } });

      // Create global variants on Dairy
      const v1 = await httpRequest({
        port: apiPort, method: 'POST', path: `/api/v1/admin/catalogue/products/${globalDairyId}/variants`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { name: '500 ml Pouch', attributes: { unit: 'ML', vegetarian: true } }
      });
      const v2 = await httpRequest({
        port: apiPort, method: 'POST', path: `/api/v1/admin/catalogue/products/${globalDairyId}/variants`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { name: '1 Litre Carton', attributes: { unit: 'L', vegetarian: true } }
      });
      const vArch = await httpRequest({
        port: apiPort, method: 'POST', path: `/api/v1/admin/catalogue/products/${globalDairyId}/variants`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { name: '2 Litre Discontinued', attributes: { unit: 'L', vegetarian: true } }
      });
      assert(v1.statusCode === 201 && v2.statusCode === 201 && vArch.statusCode === 201, 'Global variants created');
      globalDairyVar1Id = String(v1.json.variant.id);
      globalDairyVar2Id = String(v2.json.variant.id);
      globalDairyVarArchId = String(vArch.json.variant.id);

      // A) Duplicate active global NULL-variant listing rejected (409)
      const gNull1 = await httpRequest({
        port: apiPort, method: 'POST', path: `/api/v1/seller/stores/${storeApproved1}/catalogue/listings`,
        headers: { Authorization: `Bearer ${seller1Tok}` },
        body: { catalogueProductId: globalPantryId, title: 'Toor Dal 1kg', price: 140 }
      });
      assert(gNull1.statusCode === 201, 'First variant-less global listing created');

      const gNull2 = await httpRequest({
        port: apiPort, method: 'POST', path: `/api/v1/seller/stores/${storeApproved1}/catalogue/listings`,
        headers: { Authorization: `Bearer ${seller1Tok}` },
        body: { catalogueProductId: globalPantryId, title: 'Toor Dal Duplicate', price: 145 }
      });
      assert(gNull2.statusCode === 409 && gNull2.json.code === 'DUPLICATE_STORE_LISTING', 'Duplicate active variant-less global listing must return 409');

      // B) Distinct global variants + NULL variant on same product allowed, duplicate variant rejected
      const gVar1 = await httpRequest({
        port: apiPort, method: 'POST', path: `/api/v1/seller/stores/${storeApproved1}/catalogue/listings`,
        headers: { Authorization: `Bearer ${seller1Tok}` },
        body: { catalogueProductId: globalDairyId, catalogueVariantId: globalDairyVar1Id, title: 'Cow Milk 500ml', price: 34 }
      });
      const gVar2 = await httpRequest({
        port: apiPort, method: 'POST', path: `/api/v1/seller/stores/${storeApproved1}/catalogue/listings`,
        headers: { Authorization: `Bearer ${seller1Tok}` },
        body: { catalogueProductId: globalDairyId, catalogueVariantId: globalDairyVar2Id, title: 'Cow Milk 1L', price: 66 }
      });
      const gVarDup = await httpRequest({
        port: apiPort, method: 'POST', path: `/api/v1/seller/stores/${storeApproved1}/catalogue/listings`,
        headers: { Authorization: `Bearer ${seller1Tok}` },
        body: { catalogueProductId: globalDairyId, catalogueVariantId: globalDairyVar1Id, title: 'Cow Milk 500ml Copy', price: 35 }
      });
      assert(gVar1.statusCode === 201 && gVar2.statusCode === 201, 'Different global variants can have distinct active listings');
      assert(gVarDup.statusCode === 409 && gVarDup.json.code === 'DUPLICATE_STORE_LISTING', 'Duplicate active global variant listing rejected');

      // C) Store-specific product NULL-variant duplicate rejection + distinct variant + archive/relist/reactivation block
      const spRes = await httpRequest({
        port: apiPort, method: 'POST', path: `/api/v1/seller/stores/${storeApproved2}/catalogue/products`,
        headers: { Authorization: `Bearer ${seller2Tok}` },
        body: { name: 'Beta Homemade Besan Ladoo', category: 'GROCERY', attributes: { unit: 'G', vegetarian: true } }
      });
      assert(spRes.statusCode === 201, 'Store-specific product created');
      const spId = String(spRes.json.product.id);

      const sv1 = await httpRequest({
        port: apiPort, method: 'POST', path: `/api/v1/seller/stores/${storeApproved2}/catalogue/products/${spId}/variants`,
        headers: { Authorization: `Bearer ${seller2Tok}` },
        body: { name: '250g Box', attributes: { unit: 'G', vegetarian: true } }
      });
      const sv2 = await httpRequest({
        port: apiPort, method: 'POST', path: `/api/v1/seller/stores/${storeApproved2}/catalogue/products/${spId}/variants`,
        headers: { Authorization: `Bearer ${seller2Tok}` },
        body: { name: '500g Box', attributes: { unit: 'G', vegetarian: true } }
      });
      assert(sv1.statusCode === 201 && sv2.statusCode === 201, 'Store-specific variants created');

      const sNull1 = await httpRequest({
        port: apiPort, method: 'POST', path: `/api/v1/seller/stores/${storeApproved2}/catalogue/listings`,
        headers: { Authorization: `Bearer ${seller2Tok}` },
        body: { storeSpecificProductId: spId, title: 'Besan Ladoo Loose', price: 180 }
      });
      const sNullDup = await httpRequest({
        port: apiPort, method: 'POST', path: `/api/v1/seller/stores/${storeApproved2}/catalogue/listings`,
        headers: { Authorization: `Bearer ${seller2Tok}` },
        body: { storeSpecificProductId: spId, title: 'Besan Ladoo Loose Duplicate', price: 190 }
      });
      const sVar1 = await httpRequest({
        port: apiPort, method: 'POST', path: `/api/v1/seller/stores/${storeApproved2}/catalogue/listings`,
        headers: { Authorization: `Bearer ${seller2Tok}` },
        body: { storeSpecificProductId: spId, storeSpecificVariantId: sv1.json.variant.id, title: 'Besan Ladoo 250g', price: 110 }
      });
      const sVar2 = await httpRequest({
        port: apiPort, method: 'POST', path: `/api/v1/seller/stores/${storeApproved2}/catalogue/listings`,
        headers: { Authorization: `Bearer ${seller2Tok}` },
        body: { storeSpecificProductId: spId, storeSpecificVariantId: sv2.json.variant.id, title: 'Besan Ladoo 500g', price: 210 }
      });
      assert(sNull1.statusCode === 201, 'First store-specific NULL-variant listing created');
      assert(sNullDup.statusCode === 409 && sNullDup.json.code === 'DUPLICATE_STORE_LISTING', 'Duplicate store-specific NULL-variant listing rejected');
      assert(sVar1.statusCode === 201 && sVar2.statusCode === 201, 'Different store-specific variants allowed as distinct listings');

      // D) Archive gNull1, relist same product+NULL variant, then verify DB blocks reactivating old archived row
      const gNull1Id = String(gNull1.json.listing.id);
      const archRes = await httpRequest({
        port: apiPort, method: 'PATCH', path: `/api/v1/seller/stores/${storeApproved1}/catalogue/listings/${gNull1Id}`,
        headers: { Authorization: `Bearer ${seller1Tok}` },
        body: { archive: true }
      });
      assert(archRes.statusCode === 200 && archRes.json.listing.status === 'ARCHIVED', 'Listing archived');

      const relist = await httpRequest({
        port: apiPort, method: 'POST', path: `/api/v1/seller/stores/${storeApproved1}/catalogue/listings`,
        headers: { Authorization: `Bearer ${seller1Tok}` },
        body: { catalogueProductId: globalPantryId, title: 'Toor Dal Relisted', price: 150 }
      });
      assert(relist.statusCode === 201, 'Archived listing allows clean relisting of same product');

      let reactivateErrCode = '';
      try {
        await upgradePool.query(`UPDATE store_product_listings SET status = 'ACTIVE' WHERE id = $1`, [gNull1Id]);
      } catch (err: any) {
        reactivateErrCode = String(err?.code || '');
      }
      assert(reactivateErrCode === '23505', `Reactivating archived duplicate must fail with 23505, got "${reactivateErrCode}"`);
    });

    // =========================================================================
    // CASE 4: Admin global catalogue read API (`GET /api/v1/admin/catalogue/products`)
    // =========================================================================
    await runCase('4. Admin GET /api/v1/admin/catalogue/products filters ACTIVE/ARCHIVED/MERGED, validates filters, paginates, and rejects unauth', async () => {
      // Archive globalArchivedId, archive one variant on Dairy, and merge globalMergeSrcId -> globalMergeTgtId
      await httpRequest({
        port: apiPort, method: 'PATCH', path: `/api/v1/admin/catalogue/products/${globalArchivedId}`,
        headers: { Authorization: `Bearer ${adminTok}` }, body: { archive: true }
      });
      await httpRequest({
        port: apiPort, method: 'PATCH', path: `/api/v1/admin/catalogue/products/${globalDairyId}/variants/${globalDairyVarArchId}`,
        headers: { Authorization: `Bearer ${adminTok}` }, body: { archive: true }
      });
      const mergeRes = await httpRequest({
        port: apiPort, method: 'POST', path: `/api/v1/admin/catalogue/products/${globalMergeSrcId}/merge/${globalMergeTgtId}`,
        headers: { Authorization: `Bearer ${adminTok}` }
      });
      assert(mergeRes.statusCode === 200, 'Admin merge completed');

      // Unauthorized rejections
      const noTok = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/admin/catalogue/products' });
      const sellerOnAdmin = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/admin/catalogue/products', headers: { Authorization: `Bearer ${seller1Tok}` } });
      const buyerOnAdmin = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/admin/catalogue/products', headers: { Authorization: `Bearer ${buyerTok}` } });
      assert(noTok.statusCode === 401 && sellerOnAdmin.statusCode === 401 && buyerOnAdmin.statusCode === 401, 'Non-admin access rejected cleanly');

      // Invalid filter rejections
      const badStatus = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/admin/catalogue/products?status=DELETED', headers: { Authorization: `Bearer ${adminTok}` } });
      const badCategory = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/admin/catalogue/products?category=ELECTRONICS', headers: { Authorization: `Bearer ${adminTok}` } });
      const badLimit = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/admin/catalogue/products?limit=250', headers: { Authorization: `Bearer ${adminTok}` } });
      const badOffset = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/admin/catalogue/products?offset=-5', headers: { Authorization: `Bearer ${adminTok}` } });
      assert(badStatus.statusCode === 400 && badCategory.statusCode === 400 && badLimit.statusCode === 400 && badOffset.statusCode === 400, 'Invalid admin filters rejected with 400');

      // Filter by ARCHIVED and MERGED (excluded publicly, visible to Admin!)
      const archivedRes = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/admin/catalogue/products?status=ARCHIVED', headers: { Authorization: `Bearer ${adminTok}` } });
      assert(archivedRes.statusCode === 200 && archivedRes.json.products.some((p: any) => p.id === globalArchivedId), 'Admin sees ARCHIVED product');

      const mergedRes = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/admin/catalogue/products?status=MERGED', headers: { Authorization: `Bearer ${adminTok}` } });
      assert(mergedRes.statusCode === 200 && mergedRes.json.products.some((p: any) => p.id === globalMergeSrcId), 'Admin sees MERGED product');

      // Inspect variant counts on Organic Cow Milk (3 total, 2 active)
      const dairySearch = await httpRequest({
        port: apiPort, method: 'GET', path: '/api/v1/admin/catalogue/products?status=ACTIVE&category=DAIRY&q=BC-MILK-01',
        headers: { Authorization: `Bearer ${adminTok}` }
      });
      assert(dairySearch.statusCode === 200 && dairySearch.json.products.length === 1, 'Search by barcode & category finds Dairy product');
      assert(dairySearch.json.products[0].variant_count === 3 && dairySearch.json.products[0].active_variant_count === 2, 'Admin sees total and active variant counts');

      // Special LIKE characters (% / _) escaped cleanly rather than matching all rows
      const wildcardSearch = await httpRequest({
        port: apiPort, method: 'GET', path: '/api/v1/admin/catalogue/products?q=%25',
        headers: { Authorization: `Bearer ${adminTok}` }
      });
      assert(wildcardSearch.statusCode === 200 && wildcardSearch.json.products.length === 1 && wildcardSearch.json.products[0].id === globalBeverageId, 'Escaped % matches only "100% Alphonso Juice"');

      // Pagination & accurate totalCount even on page beyond end
      const page1 = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/admin/catalogue/products?status=ACTIVE&limit=2&offset=0', headers: { Authorization: `Bearer ${adminTok}` } });
      const page2 = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/admin/catalogue/products?status=ACTIVE&limit=2&offset=2', headers: { Authorization: `Bearer ${adminTok}` } });
      const pageEmpty = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/admin/catalogue/products?status=ACTIVE&limit=2&offset=100', headers: { Authorization: `Bearer ${adminTok}` } });
      assert(page1.json.totalCount >= 4 && page1.json.products.length === 2 && page2.json.products.length === 2, 'Pagination slices results consistently');
      assert(page1.json.products[0].id !== page2.json.products[0].id, 'Pages do not overlap');
      assert(pageEmpty.json.totalCount === page1.json.totalCount && pageEmpty.json.products.length === 0, 'Empty trailing page preserves totalCount');
    });

    // =========================================================================
    // CASE 5: Public eligible-store discovery API (`GET /api/v1/catalogue/stores`)
    // =========================================================================
    await runCase('5. Public GET /api/v1/catalogue/stores enforces approval+open+active listings, filters cleanly, and hides private/stock data', async () => {
      // Seed ineligible listings on closed, legacy-unapproved, and archived-product/variant cases:
      await httpRequest({
        port: apiPort, method: 'POST', path: `/api/v1/seller/stores/${storeClosed}/catalogue/listings`,
        headers: { Authorization: `Bearer ${sellerClosedTok}` },
        body: { catalogueProductId: globalPantryId, title: 'Closed Shop Dal', price: 120 }
      });
      await httpRequest({
        port: apiPort, method: 'POST', path: `/api/v1/seller/stores/${storeLegacyUnapproved}/catalogue/listings`,
        headers: { Authorization: `Bearer ${sellerLegacyTok}` },
        body: { catalogueProductId: globalPantryId, title: 'Legacy Unapproved Dal', price: 115 }
      });

      // Verify invalid filters rejected
      const badCat = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/catalogue/stores?category=ELECTRONICS' });
      const badProd = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/catalogue/stores?productId=not-a-uuid' });
      const badLim = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/catalogue/stores?limit=100' });
      assert(badCat.statusCode === 400 && badProd.statusCode === 400 && badLim.statusCode === 400, 'Invalid public store discovery filters return 400');

      // Unfiltered: ONLY storeApproved1 (Alpha) & storeApproved2 (Beta) should appear!
      // Excluded: storeClosed (closed), storeSuspended (suspended+closed), storeLegacyUnapproved (not APPROVED despite is_verified=true), storeEmpty (no active listings).
      const allStores = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/catalogue/stores' });
      assert(allStores.statusCode === 200 && allStores.json.totalCount === 2, `Expected 2 eligible stores, got ${allStores.json?.totalCount}`);
      const ids = allStores.json.stores.map((s: any) => s.id);
      assert(ids.includes(storeApproved1) && ids.includes(storeApproved2), 'Eligible approved+open stores with active listings returned');
      assert(!ids.includes(storeClosed) && !ids.includes(storeSuspended) && !ids.includes(storeLegacyUnapproved) && !ids.includes(storeEmpty), 'Ineligible/empty stores strictly excluded');

      // Audit zero private/stock fields on returned store payloads
      for (const s of allStores.json.stores) {
        for (const forbidden of ['owner_phone', 'owner_email', 'password_hash', 'upi_vpa', 'stock_quantity', 'inventory_items', 'is_verified']) {
          assert(!(forbidden in s), `Public store response must never contain "${forbidden}"`);
        }
        assert(typeof s.active_listing_count === 'number' && s.active_listing_count >= 1, 'Includes active listing count summary');
        assert(Array.isArray(s.sample_listings) && s.sample_listings.length >= 1, 'Includes sample listings summary');
      }

      // Category filter: GROCERY -> only storeApproved2 (Besan Ladoo)
      const snacksStores = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/catalogue/stores?category=GROCERY' });
      assert(snacksStores.statusCode === 200 && snacksStores.json.stores.length === 1 && snacksStores.json.stores[0].id === storeApproved2, 'Category filter matches store with GROCERY listing');

      // ProductId filter: globalDairyId -> only storeApproved1
      const dairyStores = await httpRequest({ port: apiPort, method: 'GET', path: `/api/v1/catalogue/stores?productId=${globalDairyId}` });
      assert(dairyStores.statusCode === 200 && dairyStores.json.stores.length === 1 && dairyStores.json.stores[0].id === storeApproved1, 'Product filter finds store carrying globalDairyId');

      // Search filter: q=Viman matches Beta Kirana Corner address
      const searchStores = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/catalogue/stores?q=Viman' });
      assert(searchStores.statusCode === 200 && searchStores.json.stores.length === 1 && searchStores.json.stores[0].id === storeApproved2, 'Search filter matches store approved address');

      // Pagination check
      const p1 = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/catalogue/stores?limit=1&offset=0' });
      const p2 = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/catalogue/stores?limit=1&offset=1' });
      assert(p1.json.totalCount === 2 && p1.json.stores.length === 1 && p2.json.stores.length === 1 && p1.json.stores[0].id !== p2.json.stores[0].id, 'Store discovery pagination returns non-overlapping pages');

      // If Alpha's listings point ONLY to archived product/variant, Alpha drops out cleanly:
      await upgradePool.query(
        `UPDATE store_product_listings SET is_available = false WHERE merchant_id = $1`,
        [storeApproved1]
      );
      const afterUnavailable = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/catalogue/stores' });
      assert(afterUnavailable.json.totalCount === 1 && afterUnavailable.json.stores[0].id === storeApproved2, 'Store with no available active listings is excluded');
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
  console.log(`\nPhase 2.1B Live Summary: ${passed} passed, ${failed} failed, 0 skipped (${results.length} total)`);
  if (failed > 0 || passed === 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
