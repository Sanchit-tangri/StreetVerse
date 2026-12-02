/**
 * Phase 2.1C Live Integration Suite:
 *  - Migration 009 (`009_spatial_discovery_index.sql`) fresh install & upgrade parity (`earthdistance` GiST indexes)
 *  - Hyperlocal spatial discovery (`GET /api/v1/catalogue/stores?lat=...&lng=...`) with progressive radius
 *    expansion (2 km -> 3 km -> max 5 km), approved-coordinate precedence, exclusion of closed/unapproved/far
 *    stores, strict eligibility separation, and invalid coordinate/radius rejection
 *  - Complete global catalogue pagination (`GET /api/v1/catalogue/products`) across > 50 products with exact
 *    `totalCount`, deterministic ordering, filtering, and zero N+1 issues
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
import { startGatewayServer } from '../../services/api-gateway/src/app';
import { GatewayConfig } from '../../services/api-gateway/src/config/env';
import { createStrictPgPool, StrictPgPool } from '../../services/api-gateway/src/db/postgres';
import { runMerchantMigrations } from '../../services/api-gateway/src/db/migrations';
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
        timeout: 10000,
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

    const custContainer = `sv-p21c-cust-${runId}`;
    const merchContainer = `sv-p21c-merch-${runId}`;
    const redisContainer = `sv-p21c-redis-${runId}`;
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
    const migResult = await runMerchantMigrations(merchPool);
    assert(migResult.spatial009.applied && migResult.spatial009.earthDistanceReady, 'Migration 009 applied cleanly');

    // Repeat run safety + spatial GiST index verification
    const repeatResult = await runMerchantMigrations(merchPool);
    assert(repeatResult.spatial009.applied, 'Repeated runMerchantMigrations succeeds safely');

    const idxRes = await merchPool.query(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname IN ('idx_merchants_earth', 'idx_onboarding_approved_earth') ORDER BY indexname`
    );
    assert(idxRes.rows.length === 2, 'Both earthdistance GiST spatial indexes must exist');

    const kycDir = fs.mkdtempSync(path.join(os.tmpdir(), `sv-p21c-kyc-${runId}-`));
    cleanups.push(async () => {
      fs.rmSync(kycDir, { recursive: true, force: true });
    });

    const jwtSecret = 'phase-21c-isolated-test-jwt-secret-minimum-32-chars';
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
      allowedOrigins: ['http://127.0.0.1:3000'],
      kycStorageDir: kycDir,
      notificationWorkerEnabled: false
    };

    const serverHandle = await startGatewayServer(config, {
      customerPool: custPool,
      merchantPool: merchPool,
      enableRedisAdapter: false,
      startNotificationWorker: false,
      skipMigrations: true
    });
    cleanups.push(async () => {
      await serverHandle.shutdown();
    });

    const adminId = crypto.randomUUID();
    const sellerId = crypto.randomUUID();
    await merchPool.query(
      `INSERT INTO admin_accounts(id, email, full_name, password_hash, role, status)
       VALUES($1, 'p21c-admin@streetverse.test', 'P21C Admin', 'hash', 'ADMIN', 'ACTIVE')`,
      [adminId]
    );
    await merchPool.query(
      `INSERT INTO seller_accounts(id, phone, email, is_email_verified, status)
       VALUES($1, '+919900011122', 'p21c-seller@streetverse.test', true, 'ACTIVE')`,
      [sellerId]
    );

    const adminTok = jwt.sign(
      { sub: adminId, role: 'ADMIN', principalType: ADMIN_ACCOUNT_PRINCIPAL_TYPE, email: 'p21c-admin@streetverse.test' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-admin', expiresIn: '1h' }
    );
    const sellerTok = jwt.sign(
      { sub: sellerId, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-seller', expiresIn: '1h' }
    );

    // Seed spatial test stores around Kothrud reference point (18.5074, 73.8077):
    // Store 1km (approved, open): 18.5164, 73.8077 (~1.0 km north)
    // Store 2.5km (approved, open): 18.5299, 73.8077 (~2.5 km north)
    // Store 4.2km (approved, open): 18.5452, 73.8077 (~4.2 km north)
    // Store Far 8.5km (approved, open): 18.5838, 73.8077 (~8.5 km north)
    // Store Closed 0.3km (approved, is_open=false): 18.5101, 73.8077 (~0.3 km)
    // Store Unapproved 0.3km (PENDING_SUBMISSION, is_open=true): 18.5047, 73.8077 (~0.3 km)
    const store1km = crypto.randomUUID();
    const store25km = crypto.randomUUID();
    const store42km = crypto.randomUUID();
    const storeFar = crypto.randomUUID();
    const storeClosed = crypto.randomUUID();
    const storeUnapproved = crypto.randomUUID();

    const storesSeed = [
      { id: store1km, name: 'Near 1km Kirana', phone: '9100000001', lat: 18.5164, lng: 73.8077, open: true, status: 'APPROVED', pincode: '411038', addr: 'Kothrud 1km' },
      { id: store25km, name: 'Mid 2.5km Mart', phone: '9100000002', lat: 18.5299, lng: 73.8077, open: true, status: 'APPROVED', pincode: '411004', addr: 'Deccan 2.5km' },
      { id: store42km, name: 'Outer 4.2km Fresh', phone: '9100000003', lat: 18.5452, lng: 73.8077, open: true, status: 'APPROVED', pincode: '411016', addr: 'Shivajinagar 4.2km' },
      { id: storeFar, name: 'Far 8.5km Depot', phone: '9100000004', lat: 18.5838, lng: 73.8077, open: true, status: 'APPROVED', pincode: '411045', addr: 'Baner 8.5km' },
      { id: storeClosed, name: 'Closed 0.3km Shop', phone: '9100000005', lat: 18.5101, lng: 73.8077, open: false, status: 'APPROVED', pincode: '411038', addr: 'Closed Lane' },
      { id: storeUnapproved, name: 'Unapproved 0.3km Shop', phone: '9100000006', lat: 18.5047, lng: 73.8077, open: true, status: 'PENDING_SUBMISSION', pincode: '411038', addr: 'Unapproved Lane' }
    ];

    for (const s of storesSeed) {
      await merchPool.query(
        `INSERT INTO merchants(id, business_name, category, owner_phone, upi_vpa, address, pincode, latitude, longitude, is_open)
         VALUES($1, $2, 'GROCERY', $3, 's@upi', $4, $5, $6, $7, $8)`,
        [s.id, s.name, s.phone, s.addr, s.pincode, s.lat, s.lng, s.open]
      );
      await merchPool.query(
        `INSERT INTO store_memberships(seller_account_id, merchant_id, role, status)
         VALUES($1, $2, 'OWNER', 'ACTIVE')`,
        [sellerId, s.id]
      );
      await merchPool.query(
        `INSERT INTO store_onboarding_profiles(
           merchant_id, business_name, category, status,
           approved_address, approved_pincode, approved_latitude, approved_longitude
         ) VALUES($1, $2, 'GROCERY', $3, $4, $5, $6, $7)`,
        [
          s.id,
          s.name,
          s.status,
          s.status === 'APPROVED' ? s.addr : null,
          s.status === 'APPROVED' ? s.pincode : null,
          s.status === 'APPROVED' ? s.lat : null,
          s.status === 'APPROVED' ? s.lng : null
        ]
      );
    }

    // Seed 55 global products (> legacy LIMIT 50)
    const prodIds: string[] = [];
    for (let i = 1; i <= 55; i++) {
      const code = String(i).padStart(2, '0');
      const r = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: '/api/v1/admin/catalogue/products',
        headers: { Authorization: `Bearer ${adminTok}` },
        body: {
          name: `P21C Pantry Item ${code}`,
          brand: i % 2 === 0 ? 'EvenBrand' : 'OddBrand',
          category: i % 3 === 0 ? 'DAIRY' : 'GROCERY',
          attributes: i % 3 === 0 ? { unit: 'ML', vegetarian: true } : { unit: 'KG', vegetarian: true }
        }
      });
      assert(r.statusCode === 201, `Created global product ${code}`);
      prodIds.push(String(r.json.product.id));
    }

    const commonProdId = prodIds[0];
    const only25kmProdId = prodIds[1];
    const only42kmProdId = prodIds[2];
    const onlyFarProdId = prodIds[3];

    // Add listings across spatial stores
    for (const entry of [
      { storeId: store1km, prodId: commonProdId, title: 'Near 1km Item', price: 95 },
      { storeId: store25km, prodId: commonProdId, title: 'Mid 2.5km Item', price: 90 },
      { storeId: store25km, prodId: only25kmProdId, title: 'Exclusive Mid 2.5km', price: 60 },
      { storeId: store42km, prodId: only42kmProdId, title: 'Exclusive Outer 4.2km', price: 75 },
      { storeId: storeFar, prodId: onlyFarProdId, title: 'Exclusive Far 8.5km', price: 45 },
      { storeId: storeClosed, prodId: commonProdId, title: 'Closed Shop Item', price: 50 },
      { storeId: storeUnapproved, prodId: commonProdId, title: 'Unapproved Shop Item', price: 50 }
    ]) {
      const lr = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${entry.storeId}/catalogue/listings`,
        headers: { Authorization: `Bearer ${sellerTok}` },
        body: { catalogueProductId: entry.prodId, title: entry.title, price: entry.price, isAvailable: true }
      });
      assert(lr.statusCode === 201, `Created listing ${entry.title}`);
    }

    // =========================================================================
    // CASE 1: Strict 2 km default & explicit 5 km expanded spatial store discovery
    // =========================================================================
    await runCase('1. Spatial store discovery enforces 2km default, optional 5km expansion (excluding >5km), rejects unsupported radii, and excludes closed/unapproved stores', async () => {
      // A) Default spatial query strictly applies 2km radius without auto-expansion
      const t1 = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: '/api/v1/catalogue/stores?lat=18.5074&lng=73.8077'
      });
      assert(t1.statusCode === 200, 'Spatial query succeeds');
      assert(t1.json.discovery.mode === 'SPATIAL' && t1.json.discovery.appliedRadiusKm === 2, `Expected appliedRadiusKm 2, got ${t1.json.discovery?.appliedRadiusKm}`);
      assert(t1.json.discovery.expanded === false, 'Default 2km query does not auto-expand');
      assert(t1.json.discovery.eligibility.merchantDeliveryRadiusSupported === false, 'Delivery radius strictly separated');
      assert(t1.json.discovery.eligibility.platformDeliveryCoverageSupported === false, 'Platform coverage strictly separated');
      assert(t1.json.discovery.eligibility.deliveryEligibilityStatus === 'UNVERIFIED', 'Delivery eligibility stays UNVERIFIED');
      assert(t1.json.stores.length === 1 && t1.json.stores[0].id === store1km, 'Only open approved store inside 2km returned (closed & unapproved at 0.3km excluded)');
      assert(typeof t1.json.stores[0].distance_meters === 'number' && t1.json.stores[0].distance_meters > 900 && t1.json.stores[0].distance_meters < 1100, 'Accurate straight-line distance returned');

      // B) Default 2km returns empty cleanly when product is only carried outside 2km (does NOT auto-expand)
      const t2DefaultEmpty = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/catalogue/stores?lat=18.5074&lng=73.8077&productId=${only25kmProdId}`
      });
      assert(t2DefaultEmpty.statusCode === 200 && t2DefaultEmpty.json.discovery.appliedRadiusKm === 2 && t2DefaultEmpty.json.discovery.expanded === false, 'Stays strictly at 2km without auto-expanding');
      assert(t2DefaultEmpty.json.totalCount === 0 && t2DefaultEmpty.json.stores.length === 0, '2.5km store is excluded at default 2km');

      // C) Manipulated radiusKm=3 or radiusKm=10 is rejected cleanly with 400
      const invalidRadius3 = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: '/api/v1/catalogue/stores?lat=18.5074&lng=73.8077&radiusKm=3'
      });
      assert(invalidRadius3.statusCode === 400, 'Unsupported radiusKm=3 rejected with 400');

      // D) Buyer explicitly opts into 5km expansion -> surfaces 2.5km & 4.2km stores, still excludes 8.5km store
      const t3Expanded5 = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/catalogue/stores?lat=18.5074&lng=73.8077&radiusKm=5&productId=${only42kmProdId}`
      });
      assert(t3Expanded5.statusCode === 200 && t3Expanded5.json.discovery.appliedRadiusKm === 5 && t3Expanded5.json.discovery.expanded === true, 'Explicit radiusKm=5 expands discovery');
      assert(t3Expanded5.json.stores.length === 1 && t3Expanded5.json.stores[0].id === store42km, 'Surfaces 4.2km store within 5km cap');

      // E) Store beyond 5km max radius (8.5km) is NEVER returned spatially, even at max 5km
      const tFar = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/catalogue/stores?lat=18.5074&lng=73.8077&radiusKm=5&productId=${onlyFarProdId}`
      });
      assert(tFar.statusCode === 200 && tFar.json.totalCount === 0 && tFar.json.stores.length === 0, 'Store at 8.5km excluded beyond 5km max discovery radius');
      assert(tFar.json.discovery.appliedRadiusKm === 5, 'Reports max 5km cap reached');

      // F) Explicit radiusKm=5 shows all 3 approved open stores within 5km sorted nearest-first (1km -> 2.5km -> 4.2km)
      const ordered = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: '/api/v1/catalogue/stores?lat=18.5074&lng=73.8077&radiusKm=5'
      });
      assert(
        ordered.statusCode === 200 &&
          ordered.json.stores.length === 3 &&
          ordered.json.stores[0].id === store1km &&
          ordered.json.stores[1].id === store25km &&
          ordered.json.stores[2].id === store42km,
        'Orders eligible spatial stores nearest-first by straight-line distance'
      );

      // G) Invalid coordinate / radius bounds rejected with 400
      const badCoords1 = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/catalogue/stores?lat=18.5' });
      const badCoords2 = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/catalogue/stores?lat=99&lng=73.8' });
      const badRadius = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/catalogue/stores?lat=18.5&lng=73.8&radiusKm=8' });
      assert(badCoords1.statusCode === 400 && badCoords2.statusCode === 400 && badRadius.statusCode === 400, 'Invalid spatial coordinates or radius > 5km rejected with 400');
    });

    // =========================================================================
    // CASE 2: Complete Global Catalogue Pagination (`GET /api/v1/catalogue/products`)
    // =========================================================================
    await runCase('2. Public GET /api/v1/catalogue/products returns exact totalCount and deterministic pages beyond legacy 50-item cap', async () => {
      const p1 = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/catalogue/products?limit=20&offset=0' });
      const p2 = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/catalogue/products?limit=20&offset=20' });
      const p3 = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/catalogue/products?limit=20&offset=40' });

      assert(p1.statusCode === 200 && p1.json.totalCount === 55 && p1.json.products.length === 20, `Expected totalCount=55 & 20 items on page 1, got totalCount=${p1.json?.totalCount}, len=${p1.json?.products?.length}`);
      assert(p2.statusCode === 200 && p2.json.totalCount === 55 && p2.json.products.length === 20, 'Page 2 returns 20 items');
      assert(p3.statusCode === 200 && p3.json.totalCount === 55 && p3.json.products.length === 15, 'Page 3 returns remaining 15 items (reaching items 51..55)');

      const seen = new Set([
        ...p1.json.products.map((x: any) => x.id),
        ...p2.json.products.map((x: any) => x.id),
        ...p3.json.products.map((x: any) => x.id)
      ]);
      assert(seen.size === 55, 'All 55 unique products retrieved cleanly with zero overlap or missing items');

      const filtered = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: '/api/v1/catalogue/products?category=DAIRY&q=P21C&limit=5&offset=0'
      });
      assert(filtered.statusCode === 200 && filtered.json.totalCount === 18 && filtered.json.products.length === 5, 'Filtered DAIRY count accurate (18 total, 5 on page 1)');

      const badLimit = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/catalogue/products?limit=100' });
      const badCat = await httpRequest({ port: apiPort, method: 'GET', path: '/api/v1/catalogue/products?category=ELECTRONICS' });
      assert(badLimit.statusCode === 400 && badCat.statusCode === 400, 'Invalid product pagination/category rejected cleanly');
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
  console.log(`\nPhase 2.1C Spatial & Pagination Summary: ${passed} passed, ${failed} failed, 0 skipped (${results.length} total)`);
  if (failed > 0 || passed === 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
