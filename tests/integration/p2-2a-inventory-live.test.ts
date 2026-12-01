/**
 * Phase 2.2A Live PostgreSQL Integration & Concurrency Suite:
 * Covers all 18 required scenarios against isolated disposable Docker PostgreSQL + Redis
 * containers and live Express API Gateway:
 *   1. Inventory balance creation/initialization
 *   2. Independent balances for two stores selling the same global product
 *   3. Explicit online allocation
 *   4. Allocation reduction
 *   5. Walk-in consumption
 *   6. Damage/expiry adjustment
 *   7. Corrections with mandatory reasons
 *   8. Prevent negative allocated quantity (API + DB constraint)
 *   9. Prevent allocation below reserved quantity (API + DB constraint)
 *  10. Concurrent adjustments & row-level SELECT ... FOR UPDATE correctness
 *  11. Duplicate idempotency keys (safe replay & conflict rejection)
 *  12. Stock movement ledger immutability (UPDATE/DELETE trigger blocks mutation)
 *  13. Supplier receipt recording (auditable, zero auto-allocation)
 *  14. Receipt-linked online allocation & over-allocation protection
 *  15. Transaction rollback if balance update fails after ledger insert
 *  16. Archived listing rejection
 *  17. Cross-store access rejection & composite FK isolation
 *  18. Owner/Staff permission enforcement + paginated history + zero Buyer stock leak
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
import { startGatewayServer } from '../../services/api-gateway/src/app';
import { GatewayConfig } from '../../services/api-gateway/src/config/env';
import { createStrictPgPool, StrictPgPool } from '../../services/api-gateway/src/db/postgres';
import { runMerchantMigrations } from '../../services/api-gateway/src/db/migrations';
import {
  applyListingInventoryMutation,
  parseInventoryMutationInput
} from '../../services/api-gateway/src/services/inventory';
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

async function waitForUntil(
  predicate: () => Promise<boolean>,
  timeoutMs: number,
  intervalMs: number,
  message: string
) {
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
  for (let i = 0; i < 25; i++) {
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
  throw new Error('Could not allocate free port.');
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
        timeout: 12000,
        headers: {
          ...(payload
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload).toString() }
            : {}),
          ...(options.headers || {})
        }
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          let parsed: any = null;
          try {
            parsed = raw ? JSON.parse(raw) : null;
          } catch {
            parsed = raw;
          }
          resolve({ statusCode: res.statusCode || 0, json: parsed });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('HTTP request timed out')));
    if (payload) req.write(payload);
    req.end();
  });
}

async function main() {
  const results: TestResult[] = [];
  const containers: string[] = [];
  const pools: StrictPgPool[] = [];
  const cleanups: Array<() => Promise<void>> = [];

  async function runCase(name: string, fn: () => Promise<void>) {
    const started = Date.now();
    try {
      await fn();
      results.push({ name, passed: true, durationMs: Date.now() - started });
      console.log(`PASS: ${name}`);
    } catch (err: any) {
      results.push({
        name,
        passed: false,
        durationMs: Date.now() - started,
        error: err?.message || String(err)
      });
      console.error(`FAIL: ${name}\n  -> ${err?.stack || err}`);
    }
  }

  try {
    const runId = crypto.randomBytes(4).toString('hex');
    const [custPort, merchPort, redisPort, apiPort] = await Promise.all([
      getFreePort(),
      getFreePort(),
      getFreePort(),
      getFreePort()
    ]);

    const custContainer = `sv-p22a-cust-${runId}`;
    const merchContainer = `sv-p22a-merch-${runId}`;
    const redisContainer = `sv-p22a-redis-${runId}`;
    containers.push(custContainer, merchContainer, redisContainer);

    await Promise.all([
      runDocker([
        'run', '-d', '--name', custContainer,
        '-e', 'POSTGRES_USER=postgres', '-e', 'POSTGRES_PASSWORD=postgres', '-e', 'POSTGRES_DB=cust_db',
        '-p', `127.0.0.1:${custPort}:5432`, 'postgres:16-alpine'
      ]),
      runDocker([
        'run', '-d', '--name', merchContainer,
        '-e', 'POSTGRES_USER=postgres', '-e', 'POSTGRES_PASSWORD=postgres', '-e', 'POSTGRES_DB=merch_db',
        '-p', `127.0.0.1:${merchPort}:5432`, 'pgvector/pgvector:pg16'
      ]),
      runDocker([
        'run', '-d', '--name', redisContainer,
        '-p', `127.0.0.1:${redisPort}:6379`, 'redis:7-alpine'
      ])
    ]);

    const custPool = createStrictPgPool(`postgres://postgres:postgres@127.0.0.1:${custPort}/cust_db`, 'customer');
    const merchPool = createStrictPgPool(`postgres://postgres:postgres@127.0.0.1:${merchPort}/merch_db`, 'merchant');
    pools.push(custPool, merchPool);

    await waitForUntil(
      async () => {
        await custPool.query('SELECT 1');
        await merchPool.query('SELECT 1');
        return true;
      },
      30000,
      500,
      'Disposable PostgreSQL containers did not become ready in time'
    );

    const repoRoot = path.resolve(__dirname, '..', '..');
    const custSchemaSql = fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/customer-db/schema.sql'), 'utf8');
    const merchSchemaSql = fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/merchant-db/schema.sql'), 'utf8');
    await custPool.query(custSchemaSql);
    await merchPool.query(merchSchemaSql);

    // Run migrations cleanly twice to verify Migration 010 idempotency & schema parity
    const m1 = await runMerchantMigrations(merchPool);
    const m2 = await runMerchantMigrations(merchPool);
    assert(m1.inventory010.applied && m2.inventory010.applied, 'Migration 010 runs cleanly and idempotently');

    const kycDir = fs.mkdtempSync(path.join(os.tmpdir(), `sv-p22a-kyc-${runId}-`));
    cleanups.push(async () => {
      fs.rmSync(kycDir, { recursive: true, force: true });
    });

    const jwtSecret = 'phase-22a-isolated-inventory-test-secret-32chars';
    const config: GatewayConfig = {
      nodeEnv: 'test',
      port: apiPort,
      customerDbUrl: `postgres://postgres:postgres@127.0.0.1:${custPort}/cust_db`,
      merchantDbUrl: `postgres://postgres:postgres@127.0.0.1:${merchPort}/merch_db`,
      redisUrl: `redis://127.0.0.1:${redisPort}`,
      jwtSecret,
      jwtIssuer: 'streetverse-api',
      jwtBuyerAudience: 'streetverse-buyer',
      jwtSellerAudience: 'streetverse-seller',
      jwtAdminAudience: 'streetverse-admin',
      jwtExpiresIn: '1h',
      allowedOrigins: ['http://127.0.0.1:3001'],
      kycStorageDir: kycDir,
      notificationWorkerEnabled: false
    };

    const server = await startGatewayServer(config, {
      customerPool: custPool,
      merchantPool: merchPool,
      enableRedisAdapter: false,
      startNotificationWorker: false,
      skipMigrations: true
    });
    cleanups.push(async () => {
      await server.shutdown();
    });

    // Seed Admin, Sellers (Owner Alpha, Staff Alpha, Owner Beta, Suspended Seller), Buyer, Stores, Products & Listings
    const adminId = crypto.randomUUID();
    const ownerAlphaId = crypto.randomUUID();
    const staffAlphaId = crypto.randomUUID();
    const ownerBetaId = crypto.randomUUID();
    const suspendedSellerId = crypto.randomUUID();
    const buyerId = crypto.randomUUID();

    await merchPool.query(
      `INSERT INTO admin_accounts(id, email, full_name, password_hash, role, status)
       VALUES($1, 'inv-admin@streetverse.test', 'Inv Admin', 'hash', 'ADMIN', 'ACTIVE')`,
      [adminId]
    );

    for (const sa of [
      { id: ownerAlphaId, phone: '+919900110001', email: 'owner-alpha@streetverse.test', status: 'ACTIVE' },
      { id: staffAlphaId, phone: '+919900110002', email: 'staff-alpha@streetverse.test', status: 'ACTIVE' },
      { id: ownerBetaId, phone: '+919900110003', email: 'owner-beta@streetverse.test', status: 'ACTIVE' },
      { id: suspendedSellerId, phone: '+919900110004', email: 'suspended@streetverse.test', status: 'SUSPENDED' }
    ]) {
      await merchPool.query(
        `INSERT INTO seller_accounts(id, phone, email, is_email_verified, status) VALUES($1, $2, $3, true, $4)`,
        [sa.id, sa.phone, sa.email, sa.status]
      );
    }

    const storeAlpha = crypto.randomUUID();
    const storeBeta = crypto.randomUUID();
    for (const st of [
      { id: storeAlpha, name: 'Alpha Grocery', phone: '8000000001', addr: 'Kothrud', pin: '411038', owner: ownerAlphaId },
      { id: storeBeta, name: 'Beta Grocery', phone: '8000000002', addr: 'Baner', pin: '411045', owner: ownerBetaId }
    ]) {
      await merchPool.query(
        `INSERT INTO merchants(id, business_name, category, owner_phone, upi_vpa, address, pincode, latitude, longitude, is_open)
         VALUES($1, $2, 'GROCERY', $3, 's@upi', $4, $5, 18.5074, 73.8077, true)`,
        [st.id, st.name, st.phone, st.addr, st.pin]
      );
      await merchPool.query(
        `INSERT INTO store_onboarding_profiles(merchant_id, business_name, category, status, approved_address, approved_pincode, approved_latitude, approved_longitude)
         VALUES($1, $2, 'GROCERY', 'APPROVED', $3, $4, 18.5074, 73.8077)`,
        [st.id, st.name, st.addr, st.pin]
      );
      await merchPool.query(
        `INSERT INTO store_memberships(seller_account_id, merchant_id, role, status) VALUES($1, $2, 'OWNER', 'ACTIVE')`,
        [st.owner, st.id]
      );
    }

    // Add STAFF on Store Alpha + Suspended seller with stale membership row
    await merchPool.query(
      `INSERT INTO store_memberships(seller_account_id, merchant_id, role, status) VALUES($1, $2, 'STAFF', 'ACTIVE'), ($3, $2, 'STAFF', 'ACTIVE')`,
      [staffAlphaId, storeAlpha, suspendedSellerId]
    );

    const signSeller = (sub: string) =>
      jwt.sign({ sub, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE }, jwtSecret, {
        issuer: 'streetverse-api',
        audience: 'streetverse-seller',
        expiresIn: '1h'
      });
    const adminTok = jwt.sign(
      { sub: adminId, role: 'ADMIN', principalType: ADMIN_ACCOUNT_PRINCIPAL_TYPE, email: 'inv-admin@streetverse.test' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-admin', expiresIn: '1h' }
    );
    const ownerAlphaTok = signSeller(ownerAlphaId);
    const staffAlphaTok = signSeller(staffAlphaId);
    const ownerBetaTok = signSeller(ownerBetaId);
    const suspendedTok = signSeller(suspendedSellerId);
    const buyerTok = jwt.sign({ sub: buyerId, role: 'BUYER', principalType: 'BUYER' }, jwtSecret, {
      issuer: 'streetverse-api',
      audience: 'streetverse-buyer',
      expiresIn: '1h'
    });

    // Global product + variants, listed independently on Store Alpha and Store Beta + archived listing on Store Alpha
    const prodRes = await httpRequest({
      port: apiPort,
      method: 'POST',
      path: '/api/v1/admin/catalogue/products',
      headers: { Authorization: `Bearer ${adminTok}` },
      body: { name: 'Toor Dal Gold', brand: 'FarmPure', category: 'GROCERY', attributes: { unit: 'KG', vegetarian: true } }
    });
    assert(prodRes.statusCode === 201, 'Created global product');
    const globalProdId = String(prodRes.json.product.id);

    const alphaListingRes = await httpRequest({
      port: apiPort,
      method: 'POST',
      path: `/api/v1/seller/stores/${storeAlpha}/catalogue/listings`,
      headers: { Authorization: `Bearer ${ownerAlphaTok}` },
      body: { catalogueProductId: globalProdId, title: 'Alpha Toor Dal 1kg', price: 145 }
    });
    const alphaListing2Res = await httpRequest({
      port: apiPort,
      method: 'POST',
      path: `/api/v1/seller/stores/${storeAlpha}/catalogue/listings`,
      headers: { Authorization: `Bearer ${ownerAlphaTok}` },
      body: {
        storeSpecificProductId: (
          await httpRequest({
            port: apiPort,
            method: 'POST',
            path: `/api/v1/seller/stores/${storeAlpha}/catalogue/products`,
            headers: { Authorization: `Bearer ${ownerAlphaTok}` },
            body: { name: 'Alpha Archived Sugar', category: 'GROCERY', attributes: { unit: 'KG' } }
          })
        ).json.product.id,
        title: 'Alpha Archived Sugar 1kg',
        price: 55
      }
    });
    const betaListingRes = await httpRequest({
      port: apiPort,
      method: 'POST',
      path: `/api/v1/seller/stores/${storeBeta}/catalogue/listings`,
      headers: { Authorization: `Bearer ${ownerBetaTok}` },
      body: { catalogueProductId: globalProdId, title: 'Beta Toor Dal 1kg', price: 138 }
    });
    assert(alphaListingRes.statusCode === 201 && alphaListing2Res.statusCode === 201 && betaListingRes.statusCode === 201, 'Created listings across stores');

    const alphaListingId = String(alphaListingRes.json.listing.id);
    const alphaArchivedListingId = String(alphaListing2Res.json.listing.id);
    const betaListingId = String(betaListingRes.json.listing.id);

    // Archive alphaArchivedListingId
    await httpRequest({
      port: apiPort,
      method: 'PATCH',
      path: `/api/v1/seller/stores/${storeAlpha}/catalogue/listings/${alphaArchivedListingId}`,
      headers: { Authorization: `Bearer ${ownerAlphaTok}` },
      body: { archive: true }
    });

    // =========================================================================
    // CASE 1: Initialization & Independent balances across two stores for same global product
    // =========================================================================
    await runCase('1. Initializes listing inventory cleanly and isolates balances across two stores sharing a global product', async () => {
      const init1 = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory/listings/${alphaListingId}/initialize`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}` }
      });
      assert(init1.statusCode === 201 && init1.json.initialized === true && init1.json.balance.allocated_quantity === 0 && init1.json.balance.stock_status === 'OUT_OF_STOCK', 'Initial balance created at 0');

      const initAgain = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory/listings/${alphaListingId}/initialize`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}` }
      });
      assert(initAgain.statusCode === 200 && initAgain.json.initialized === false, 'Re-initialization is idempotent');

      // Allocate 20 units on Store Alpha and 7 units on Store Beta for the SAME global product
      const allocA = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory/listings/${alphaListingId}/allocations`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}`, 'Idempotency-Key': 'alpha-init-20' },
        body: { quantity: 20, notes: 'Opening online allocation' }
      });
      const allocB = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeBeta}/inventory/listings/${betaListingId}/allocations`,
        headers: { Authorization: `Bearer ${ownerBetaTok}`, 'Idempotency-Key': 'beta-init-7' },
        body: { quantity: 7 }
      });
      assert(allocA.statusCode === 201 && allocA.json.balance.allocated_quantity === 20 && allocA.json.balance.available_quantity === 20 && allocA.json.balance.stock_status === 'IN_STOCK', 'Alpha allocated 20');
      assert(allocB.statusCode === 201 && allocB.json.balance.allocated_quantity === 7 && allocB.json.balance.available_quantity === 7, 'Beta independently allocated 7');

      // Verify Alpha detail still reads 20 and Beta reads 7
      const readA = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory/listings/${alphaListingId}`,
        headers: { Authorization: `Bearer ${staffAlphaTok}` }
      });
      const readB = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeBeta}/inventory/listings/${betaListingId}`,
        headers: { Authorization: `Bearer ${ownerBetaTok}` }
      });
      assert(readA.statusCode === 200 && readA.json.inventory.allocated_quantity === 20, 'Alpha balance independent (20)');
      assert(readB.statusCode === 200 && readB.json.inventory.allocated_quantity === 7, 'Beta balance independent (7)');
    });

    // =========================================================================
    // CASE 2: Reductions, walk-in consumption, damage/expiry, mandatory-reason corrections
    // =========================================================================
    await runCase('2. Supports reduction, walk-in consumption, damage/expiry, and corrections requiring reasons', async () => {
      // Starting Alpha allocated: 20
      const red = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory/listings/${alphaListingId}/allocations/reduce`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}` },
        body: { quantity: 3, notes: 'Withdrawn back to shelf buffer' }
      });
      assert(red.statusCode === 201 && red.json.balance.allocated_quantity === 17, 'Reduction -> 17');

      const walkIn = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory/listings/${alphaListingId}/walk-in-consumption`,
        headers: { Authorization: `Bearer ${staffAlphaTok}` },
        body: { quantity: 4, notes: 'Counter walk-in sale' }
      });
      assert(walkIn.statusCode === 201 && walkIn.json.balance.allocated_quantity === 13 && walkIn.json.movement.movement_type === 'WALK_IN_CONSUMPTION', 'Walk-in by STAFF -> 13');

      const dmg = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory/listings/${alphaListingId}/damage-expiry`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}` },
        body: { quantity: 2, reason: 'Torn pouch' }
      });
      assert(dmg.statusCode === 201 && dmg.json.balance.allocated_quantity === 11, 'Damage/expiry -> 11');

      const badCorr = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory/listings/${alphaListingId}/corrections`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}` },
        body: { quantityDelta: 1 }
      });
      assert(badCorr.statusCode === 400 && badCorr.json.code === 'CORRECTION_REASON_REQUIRED', 'Correction without reason rejected');

      const goodCorr = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory/listings/${alphaListingId}/corrections`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}` },
        body: { quantityDelta: 4, reason: 'Physical shelf recount found 4 extra packs' }
      });
      assert(goodCorr.statusCode === 201 && goodCorr.json.balance.allocated_quantity === 15, 'Correction with reason -> 15');
    });

    // =========================================================================
    // CASE 3: Prevent negative allocation and reduction/walk-in below reserved quantity
    // =========================================================================
    await runCase('3. Prevents negative allocation and rejects reductions/walk-in below reserved quantity (API + DB CHECK)', async () => {
      // Negative test on Beta (currently 7)
      const negRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeBeta}/inventory/listings/${betaListingId}/allocations/reduce`,
        headers: { Authorization: `Bearer ${ownerBetaTok}` },
        body: { quantity: 8 }
      });
      assert(negRes.statusCode === 409 && negRes.json.code === 'NEGATIVE_ALLOCATED_QUANTITY', 'Cannot reduce Beta below 0');

      // Simulate active future transactional reservations of 5 units on Beta (currently allocated=7)
      await merchPool.query(
        `UPDATE store_listing_inventory SET reserved_quantity = 5 WHERE listing_id = $1`,
        [betaListingId]
      );

      const walkInViolation = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeBeta}/inventory/listings/${betaListingId}/walk-in-consumption`,
        headers: { Authorization: `Bearer ${ownerBetaTok}` },
        body: { quantity: 3 } // 7 - 3 = 4 < reserved 5
      });
      assert(
        walkInViolation.statusCode === 409 &&
          walkInViolation.json.code === 'EXCEEDS_RESERVED_STOCK' &&
          String(walkInViolation.json.error).includes('committed online orders'),
        'Walk-in consumption violating reserved quantity rejected clearly'
      );

      // Exact reduction down to reserved boundary (7 - 2 = 5 === reserved 5) transitions to RESERVED_ONLY (available=0)
      const exactBoundary = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeBeta}/inventory/listings/${betaListingId}/walk-in-consumption`,
        headers: { Authorization: `Bearer ${ownerBetaTok}` },
        body: { quantity: 2 }
      });
      assert(
        exactBoundary.statusCode === 201 &&
          exactBoundary.json.balance.allocated_quantity === 5 &&
          exactBoundary.json.balance.available_quantity === 0 &&
          exactBoundary.json.balance.stock_status === 'RESERVED_ONLY',
        'Exact reduction to reserved_quantity transitions cleanly to RESERVED_ONLY'
      );

      // Direct SQL breach blocked by DB check constraints (second line of defense)
      let dbErrCode = '';
      try {
        await merchPool.query(`UPDATE store_listing_inventory SET allocated_quantity = 4 WHERE listing_id = $1`, [betaListingId]);
      } catch (err: any) {
        dbErrCode = String(err?.code || '');
      }
      assert(dbErrCode === '23514', `Direct SQL breach of allocated < reserved blocked with 23514, got ${dbErrCode}`);
    });

    // =========================================================================
    // CASE 4: Concurrent adjustments & SELECT ... FOR UPDATE correctness
    // =========================================================================
    await runCase('4. Serializes concurrent allocations and reductions atomically without lost updates or overselling', async () => {
      // Alpha currently has 15. Launch 10 concurrent +2 allocations -> MUST reach exact 35 with version +10.
      const before = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory/listings/${alphaListingId}`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}` }
      });
      const startAlloc = Number(before.json.inventory.allocated_quantity);
      const startVer = Number(before.json.inventory.version);

      const allocPromises = Array.from({ length: 10 }, (_, idx) =>
        httpRequest({
          port: apiPort,
          method: 'POST',
          path: `/api/v1/seller/stores/${storeAlpha}/inventory/listings/${alphaListingId}/allocations`,
          headers: { Authorization: `Bearer ${ownerAlphaTok}`, 'Idempotency-Key': `conc-alloc-${idx}` },
          body: { quantity: 2 }
        })
      );
      const allocOutcomes = await Promise.all(allocPromises);
      assert(allocOutcomes.every((r) => r.statusCode === 201), 'All 10 concurrent allocations succeed');

      const mid = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory/listings/${alphaListingId}`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}` }
      });
      assert(
        mid.json.inventory.allocated_quantity === startAlloc + 20 &&
          mid.json.inventory.version === startVer + 10,
        `Expected allocated=${startAlloc + 20}, version=${startVer + 10}; got allocated=${mid.json.inventory.allocated_quantity}, version=${mid.json.inventory.version}`
      );

      // Now compete 6 concurrent walk-in reductions of 8 units each against balance 35:
      // At most 4 can succeed (4 * 8 = 32 -> remaining 3 >= 0), at least 2 must fail 409; balance never goes negative!
      const raceOutcomes = await Promise.all(
        Array.from({ length: 6 }, (_, idx) =>
          httpRequest({
            port: apiPort,
            method: 'POST',
            path: `/api/v1/seller/stores/${storeAlpha}/inventory/listings/${alphaListingId}/walk-in-consumption`,
            headers: { Authorization: `Bearer ${ownerAlphaTok}`, 'Idempotency-Key': `conc-walkin-${idx}` },
            body: { quantity: 8 }
          })
        )
      );
      const okCount = raceOutcomes.filter((r) => r.statusCode === 201).length;
      const conflictCount = raceOutcomes.filter((r) => r.statusCode === 409).length;
      assert(okCount === 4 && conflictCount === 2, `Expected 4 wins & 2 conflicts, got ok=${okCount}, conflict=${conflictCount}`);

      const afterRace = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory/listings/${alphaListingId}`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}` }
      });
      assert(afterRace.json.inventory.allocated_quantity === 3, `Expected exact remainder 3, got ${afterRace.json.inventory.allocated_quantity}`);
    });

    // =========================================================================
    // CASE 5: Idempotency keys, ledger immutability & rollback atomicity
    // =========================================================================
    await runCase('5. Enforces idempotency replay/conflict, blocks ledger UPDATE/DELETE, and rolls back failed transactions atomically', async () => {
      // Idempotent replay with same key & payload returns 200 without doubling quantity
      const first = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory/listings/${alphaListingId}/allocations`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}`, 'Idempotency-Key': 'idem-repeat-5' },
        body: { quantity: 5 }
      });
      const replay = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory/listings/${alphaListingId}/allocations`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}`, 'Idempotency-Key': 'idem-repeat-5' },
        body: { quantity: 5 }
      });
      assert(first.statusCode === 201 && replay.statusCode === 200 && replay.json.idempotentReplay === true, 'Idempotent replay returns 200 cleanly');
      assert(replay.json.balance.allocated_quantity === first.json.balance.allocated_quantity && replay.json.movement.id === first.json.movement.id, 'Replay does not double-apply or duplicate ledger row');

      // Reusing same idempotency key with different quantity fails 409
      const conflict = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory/listings/${alphaListingId}/allocations`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}`, 'Idempotency-Key': 'idem-repeat-5' },
        body: { quantity: 9 }
      });
      assert(conflict.statusCode === 409 && conflict.json.code === 'IDEMPOTENCY_KEY_CONFLICT', 'Mismatched payload re-using idempotency key rejected 409');

      // Ledger immutability check (UPDATE and DELETE blocked by trigger)
      const movId = String(first.json.movement.id);
      let updErr = '';
      let delErr = '';
      try {
        await merchPool.query(`UPDATE inventory_stock_movements SET quantity_delta = 999 WHERE id = $1`, [movId]);
      } catch (err: any) {
        updErr = String(err?.code || '');
      }
      try {
        await merchPool.query(`DELETE FROM inventory_stock_movements WHERE id = $1`, [movId]);
      } catch (err: any) {
        delErr = String(err?.code || '');
      }
      assert(updErr === '23514' && delErr === '23514', `Ledger trigger must block UPDATE (${updErr}) and DELETE (${delErr})`);

      // Transaction rollback proof if failure occurs after ledger insert
      const preRollRes = await merchPool.query(`SELECT allocated_quantity, version FROM store_listing_inventory WHERE listing_id = $1`, [alphaListingId]);
      const preMovCount = (await merchPool.query(`SELECT COUNT(*)::int AS cnt FROM inventory_stock_movements WHERE listing_id = $1`, [alphaListingId])).rows[0].cnt;

      let threw = false;
      try {
        await applyListingInventoryMutation(
          merchPool,
          {
            storeId: storeAlpha,
            listingId: alphaListingId,
            actorSellerAccountId: ownerAlphaId,
            input: parseInventoryMutationInput({
              forcedMovementType: 'ONLINE_ALLOCATION',
              body: { quantity: 50, idempotencyKey: 'rollback-test-key' }
            })
          },
          {
            afterLedgerInsertHook: async () => {
              throw new Error('Simulated balance update failure');
            }
          }
        );
      } catch {
        threw = true;
      }
      assert(threw, 'Hook threw simulated failure');

      const postRollRes = await merchPool.query(`SELECT allocated_quantity, version FROM store_listing_inventory WHERE listing_id = $1`, [alphaListingId]);
      const postMovCount = (await merchPool.query(`SELECT COUNT(*)::int AS cnt FROM inventory_stock_movements WHERE listing_id = $1`, [alphaListingId])).rows[0].cnt;
      assert(
        postRollRes.rows[0].allocated_quantity === preRollRes.rows[0].allocated_quantity &&
          postRollRes.rows[0].version === preRollRes.rows[0].version &&
          postMovCount === preMovCount,
        'Failed transaction rolled back both ledger movement and balance update cleanly'
      );
    });

    // =========================================================================
    // CASE 6: Supplier receipts + explicit receipt-linked online allocation (no auto-allocation)
    // =========================================================================
    await runCase('6. Records supplier receipts without auto-allocating, links explicit allocation, and blocks over-allocation', async () => {
      const preAlphaAlloc = (await merchPool.query(`SELECT allocated_quantity FROM store_listing_inventory WHERE listing_id = $1`, [alphaListingId])).rows[0].allocated_quantity;

      const recRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory/receipts`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}`, 'Idempotency-Key': 'rec-idem-1' },
        body: {
          supplierName: 'Deccan Agro Wholesalers',
          supplierContact: '9822001122',
          receiptReference: 'DAW-2026-0091',
          receiptDate: '2026-11-27',
          notes: '30kg sack batch delivered to shop',
          items: [{ listingId: alphaListingId, receivedQuantity: 30, unitCostNote: 'Rs 110/kg wholesale' }]
        }
      });
      assert(recRes.statusCode === 201 && recRes.json.items.length === 1 && recRes.json.items[0].allocated_online_quantity === 0, 'Supplier receipt recorded with 0 online auto-allocation');
      const receiptId = String(recRes.json.receipt.id);
      const receiptItemId = String(recRes.json.items[0].id);

      // Confirm recording receipt did NOT change online allocated_quantity
      const midAlphaAlloc = (await merchPool.query(`SELECT allocated_quantity FROM store_listing_inventory WHERE listing_id = $1`, [alphaListingId])).rows[0].allocated_quantity;
      assert(midAlphaAlloc === preAlphaAlloc, 'Recording supplier receipt does NOT auto-allocate to online stock');

      // Duplicate receipt reference rejected 409 without matching idempotency key
      const dupRef = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory/receipts`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}` },
        body: {
          supplierName: 'Deccan Agro Wholesalers',
          receiptReference: ' daw-2026-0091 ',
          receiptDate: '2026-11-27',
          items: [{ listingId: alphaListingId, receivedQuantity: 10 }]
        }
      });
      assert(dupRef.statusCode === 409 && dupRef.json.code === 'DUPLICATE_SUPPLIER_RECEIPT', 'Duplicate receipt reference rejected');

      // Explicit partial allocation (12 of 30) linked to receipt item
      const linkAlloc = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory/listings/${alphaListingId}/allocations`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}` },
        body: { quantity: 12, supplierReceiptItemId: receiptItemId, notes: 'Allocate 12 units from receipt DAW-2026-0091' }
      });
      assert(
        linkAlloc.statusCode === 201 &&
          linkAlloc.json.balance.allocated_quantity === preAlphaAlloc + 12 &&
          linkAlloc.json.movement.supplier_receipt_item_id === receiptItemId,
        'Online allocation references supplier_receipt_item_id cleanly'
      );

      // Attempting to allocate 19 more (12 + 19 = 31 > 30 received) fails 409 EXCEEDS_RECEIPT_QUANTITY
      const overAlloc = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory/listings/${alphaListingId}/allocations`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}` },
        body: { quantity: 19, supplierReceiptItemId: receiptItemId }
      });
      assert(overAlloc.statusCode === 409 && overAlloc.json.code === 'EXCEEDS_RECEIPT_QUANTITY', 'Cannot over-allocate beyond receipt item quantity');

      // Receipt detail reflects 12 allocated / 18 remaining
      const recDetail = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory/receipts/${receiptId}`,
        headers: { Authorization: `Bearer ${staffAlphaTok}` }
      });
      assert(
        recDetail.statusCode === 200 &&
          recDetail.json.items[0].allocated_online_quantity === 12 &&
          recDetail.json.items[0].remaining_unallocated_quantity === 18,
        'Receipt tracks remaining unallocated physical receipt quantity accurately'
      );
    });

    // =========================================================================
    // CASE 7: Archived rejection, cross-store isolation, RBAC & public stock privacy
    // =========================================================================
    await runCase('7. Rejects archived listings, cross-store access, Buyer/suspended callers, supports paginated reads, and hides stock publicly', async () => {
      // Archived listing rejection
      const archInit = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory/listings/${alphaArchivedListingId}/initialize`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}` }
      });
      const archAlloc = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory/listings/${alphaArchivedListingId}/allocations`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}` },
        body: { quantity: 5 }
      });
      assert(archInit.statusCode === 409 && archInit.json.code === 'ARCHIVED_LISTING_NOT_MUTABLE', 'Archived listing initialize blocked');
      assert(archAlloc.statusCode === 409 && archAlloc.json.code === 'ARCHIVED_LISTING_NOT_MUTABLE', 'Archived listing allocation blocked');

      // Cross-store isolation: Beta Owner cannot read or mutate Store Alpha inventory
      const crossRead = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory`,
        headers: { Authorization: `Bearer ${ownerBetaTok}` }
      });
      const crossWrite = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory/listings/${alphaListingId}/allocations`,
        headers: { Authorization: `Bearer ${ownerBetaTok}` },
        body: { quantity: 5 }
      });
      // Alpha Owner trying to access Beta listing under Alpha store URL -> 404
      const wrongListingStore = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory/listings/${betaListingId}/allocations`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}` },
        body: { quantity: 1 }
      });
      assert(crossRead.statusCode === 403 && crossWrite.statusCode === 403, 'Cross-store access rejected with 403');
      assert(wrongListingStore.statusCode === 404, 'Wrong store listing rejected cleanly');

      // Buyer JWT rejected 403, Suspended Seller rejected 403, unauth rejected 401
      const buyerAttempt = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory`,
        headers: { Authorization: `Bearer ${buyerTok}` }
      });
      const suspendedAttempt = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory`,
        headers: { Authorization: `Bearer ${suspendedTok}` }
      });
      const unauthAttempt = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory`
      });
      assert(buyerAttempt.statusCode === 403, 'Buyer rejected 403 on Seller inventory');
      assert(suspendedAttempt.statusCode === 403, 'Suspended seller rejected 403');
      assert(unauthAttempt.statusCode === 401, 'Unauthenticated caller rejected 401');

      // STAFF succeeds on inventory read/write (INVENTORY_READ/WRITE) while blocked from Owner-only onboarding
      const staffSummary = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory`,
        headers: { Authorization: `Bearer ${staffAlphaTok}` }
      });
      const staffOnboardingForbidden = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeAlpha}/onboarding`,
        headers: { Authorization: `Bearer ${staffAlphaTok}` }
      });
      assert(staffSummary.statusCode === 200 && staffSummary.json.summary.total_listings >= 1, 'STAFF reads inventory summary');
      assert(staffOnboardingForbidden.statusCode === 403, 'STAFF remains blocked from Owner-only onboarding');

      // Paginated movement history
      const movPage1 = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory/movements?limit=3&offset=0`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}` }
      });
      const movPage2 = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeAlpha}/inventory/movements?limit=3&offset=3`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}` }
      });
      assert(movPage1.statusCode === 200 && movPage1.json.totalCount >= 6 && movPage1.json.movements.length === 3, 'Movements page 1 bounded and counted');
      assert(movPage2.statusCode === 200 && movPage2.json.movements.length === 3 && movPage1.json.movements[0].id !== movPage2.json.movements[0].id, 'Movements pages do not overlap');

      // Public Buyer endpoints must NOT leak exact stock quantities
      const pubStores = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/catalogue/stores' });
      const pubListings = await httpRequest({ port: apiPort, method: 'GET', path: `/api/v1/catalogue/stores/${storeAlpha}/listings` });
      const rawPub = JSON.stringify({ s: pubStores.json, l: pubListings.json });
      for (const secretField of ['allocated_quantity', 'reserved_quantity', 'available_quantity', 'stock_quantity']) {
        assert(!rawPub.includes(secretField), `Public Buyer response must never contain "${secretField}"`);
      }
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
  console.log(`\nPhase 2.2A Inventory Live Summary: ${passed} passed, ${failed} failed, 0 skipped (${results.length} total)`);
  if (failed > 0 || passed === 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
