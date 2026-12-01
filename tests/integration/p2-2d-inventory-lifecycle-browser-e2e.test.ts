/**
 * Phase 2.2D Cross-Application Inventory Lifecycle End-to-End Suite:
 * Spins up isolated disposable PostgreSQL + Redis containers, live Express API Gateway,
 * and both `apps/seller-web` + `apps/buyer-web` pointed at the same disposable gateway.
 *
 * Scenarios:
 *  A. Initial state — both stores visible, all listings NOT_TRACKED; buyer sees "Availability not confirmed".
 *  B. Online allocation — Alpha var500 initialized + allocated; buyer sees "Available online".
 *  C. Store isolation — Beta listings remain NOT_TRACKED; Seller UI shows no Alpha data on store switch.
 *  D. Stock adjustments → OUT_OF_STOCK — walk-in consumption drains online allocation; buyer sees "Out of stock".
 *  E. Supplier receipt — receipt recorded (no auto-alloc), explicit allocation restores AVAILABLE.
 *  F. Reserved-stock protection — ALLOCATION_REDUCTION blocked when it would breach reserved_quantity.
 *  G. Variant isolation — Alpha var1L initialized independently; product detail page reflects per-variant status.
 *
 * Privacy: public responses must expose zero numeric inventory quantities or private merchant/inventory fields.
 * Authorization: unauthenticated → 401; buyer JWT → 403 on seller routes; Alpha seller → 403 on Beta store routes.
 * Cache/consistency: every mutation is immediately reflected in the next read (no stale data).
 *
 * Never modifies pre-existing development containers.
 */

import { ChildProcess, execFile, spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import net, { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import jwt from 'jsonwebtoken';
import { Browser, chromium } from 'playwright';
import { startGatewayServer } from '../../services/api-gateway/src/app';
import { GatewayConfig } from '../../services/api-gateway/src/config/env';
import { runMerchantMigrations } from '../../services/api-gateway/src/db/migrations';
import { createStrictPgPool, StrictPgPool } from '../../services/api-gateway/src/db/postgres';
import { SELLER_ACCOUNT_PRINCIPAL_TYPE } from '../../services/api-gateway/src/middleware/authJwt';

const execFileAsync = promisify(execFile);
const RESERVED_PORTS = new Set([3000, 3001, 5000, 5432, 5433, 5434, 6379, 6380, 8000]);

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

async function getFreePort(): Promise<number> {
  for (let i = 0; i < 30; i++) {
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

async function httpGetJson(
  url: string,
  headers: Record<string, string> = {}
): Promise<{ statusCode: number; json: any }> {
  return new Promise((resolve, reject) => {
    const urlParsed = new URL(url);
    const req = http.request(
      {
        hostname: urlParsed.hostname,
        port: Number(urlParsed.port),
        path: urlParsed.pathname + urlParsed.search,
        method: 'GET',
        headers
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ statusCode: res.statusCode || 0, json: JSON.parse(raw) });
          } catch {
            resolve({ statusCode: res.statusCode || 0, json: null });
          }
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

async function httpPostJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<{ statusCode: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const urlParsed = new URL(url);
    const opts: http.RequestOptions = {
      hostname: urlParsed.hostname,
      port: Number(urlParsed.port),
      path: urlParsed.pathname + urlParsed.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        ...headers
      }
    };
    const req = http.request(opts, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        try {
          resolve({ statusCode: res.statusCode || 0, json: JSON.parse(raw) });
        } catch {
          resolve({ statusCode: res.statusCode || 0, json: null });
        }
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function waitForHttpReady(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolve) => {
      const req = http.get(url, { timeout: 3000 }, (res) => {
        res.resume();
        resolve((res.statusCode || 0) >= 200 && (res.statusCode || 0) < 500);
      });
      req.on('error', () => resolve(false));
      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });
    });
    if (ok) return;
    await delay(800);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function startNextAppServer(params: { cwd: string; port: number; apiPort: number }): ChildProcess {
  const bin = path.join(params.cwd, 'node_modules', 'next', 'dist', 'bin', 'next');
  return spawn(process.execPath, [bin, 'dev', '-p', String(params.port), '-H', '127.0.0.1'], {
    cwd: params.cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NEXT_PUBLIC_API_URL: `http://127.0.0.1:${params.apiPort}`,
      NEXT_TELEMETRY_DISABLED: '1'
    }
  });
}

async function killProcessTree(proc: ChildProcess | null): Promise<void> {
  if (!proc || !proc.pid) return;
  if (process.platform === 'win32') {
    await execFileAsync('taskkill', ['/F', '/T', '/PID', String(proc.pid)]).catch(() => { });
  } else {
    proc.kill('SIGTERM');
  }
}

async function launchPlaywrightBrowser(): Promise<Browser> {
  try {
    return await chromium.launch({ headless: true });
  } catch (err: any) {
    if (String(err?.message || '').includes('Executable doesn')) {
      for (const channel of ['chrome', 'msedge'] as const) {
        try {
          return await chromium.launch({ headless: true, channel });
        } catch {
          // Try next installed browser channel
        }
      }
    }
    throw err;
  }
}

/** Private fields that must NEVER appear in public API responses */
const PRIVATE_FIELDS = [
  'allocated_quantity',
  'reserved_quantity',
  'available_quantity',
  'stock_quantity',
  'stock_status',
  'last_movement_at',
  'owner_phone',
  'upi_vpa',
  'password_hash'
];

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

  let browser: Browser | null = null;
  let sellerProc: ChildProcess | null = null;
  let buyerProc: ChildProcess | null = null;

  try {
    const runId = crypto.randomBytes(4).toString('hex');
    const [custPort, merchPort, redisPort, apiPort, sellerPort, buyerPort] = await Promise.all([
      getFreePort(),
      getFreePort(),
      getFreePort(),
      getFreePort(),
      getFreePort(),
      getFreePort()
    ]);

    const custContainer = `sv-22d-cust-${runId}`;
    const merchContainer = `sv-22d-merch-${runId}`;
    const redisContainer = `sv-22d-redis-${runId}`;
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

    const custPool = createStrictPgPool(
      `postgres://postgres:postgres@127.0.0.1:${custPort}/cust_db`,
      'customer'
    );
    const merchPool = createStrictPgPool(
      `postgres://postgres:postgres@127.0.0.1:${merchPort}/merch_db`,
      'merchant'
    );
    pools.push(custPool, merchPool);

    // Wait for containers to accept connections
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      try {
        await custPool.query('SELECT 1');
        await merchPool.query('SELECT 1');
        break;
      } catch {
        await delay(500);
      }
    }

    const repoRoot = path.resolve(__dirname, '..', '..');
    await custPool.query(
      fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/customer-db/schema.sql'), 'utf8')
    );
    await merchPool.query(
      fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/merchant-db/schema.sql'), 'utf8')
    );
    await runMerchantMigrations(merchPool);

    const kycDir = fs.mkdtempSync(path.join(os.tmpdir(), `sv-22d-kyc-${runId}-`));
    cleanups.push(async () => {
      fs.rmSync(kycDir, { recursive: true, force: true });
    });

    const sellerBaseUrl = `http://127.0.0.1:${sellerPort}`;
    const buyerBaseUrl = `http://127.0.0.1:${buyerPort}`;
    const apiBaseUrl = `http://127.0.0.1:${apiPort}`;
    const jwtSecret = 'phase-22d-e2e-jwt-secret-minimum-32-chars!!';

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
      allowedOrigins: [sellerBaseUrl, buyerBaseUrl],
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

    // =========================================================================
    // Seed Data
    // =========================================================================

    // Seller A — owns Alpha and Beta stores
    const sellerAId = crypto.randomUUID();
    // Seller B — owns Gamma store (for cross-store auth isolation checks)
    const sellerBId = crypto.randomUUID();

    await merchPool.query(
      `INSERT INTO seller_accounts(id, phone, email, password_hash, is_email_verified, status)
       VALUES
         ($1, '9800100001', 'seller-22d-a@streetverse.test', 'hash', true, 'ACTIVE'),
         ($2, '9800100002', 'seller-22d-b@streetverse.test', 'hash', true, 'ACTIVE')`,
      [sellerAId, sellerBId]
    );

    const storeAlphaId = crypto.randomUUID();
    const storeBetaId = crypto.randomUUID();
    const storeGammaId = crypto.randomUUID(); // owned by Seller B — for auth isolation
    const storeClosedId = crypto.randomUUID(); // is_open=false (should be excluded)
    const storeUnapprovedId = crypto.randomUUID(); // PENDING_SUBMISSION (should be excluded)

    for (const s of [
      { id: storeAlphaId, name: 'Alpha Fresh Grocers', phone: '9800200001', open: true, status: 'APPROVED', addr: 'MG Road', pin: '560001', lat: 12.9716, lng: 77.5946, ownerId: sellerAId },
      { id: storeBetaId, name: 'Beta Spice Corner', phone: '9800200002', open: true, status: 'APPROVED', addr: 'Indiranagar', pin: '560038', lat: 12.9784, lng: 77.6408, ownerId: sellerAId },
      { id: storeGammaId, name: 'Gamma Daily Mart', phone: '9800200003', open: true, status: 'APPROVED', addr: 'Koramangala', pin: '560034', lat: 12.9352, lng: 77.6245, ownerId: sellerBId },
      { id: storeClosedId, name: 'Night Market (Closed)', phone: '9800200004', open: false, status: 'APPROVED', addr: 'Whitefield', pin: '560066', lat: 12.9698, lng: 77.7500, ownerId: sellerAId },
      { id: storeUnapprovedId, name: 'New Shop (Pending)', phone: '9800200005', open: true, status: 'PENDING_SUBMISSION', addr: 'HSR Layout', pin: '560102', lat: 12.9116, lng: 77.6474, ownerId: sellerAId }
    ]) {
      await merchPool.query(
        `INSERT INTO merchants(id, business_name, category, owner_phone, upi_vpa, address, pincode, latitude, longitude, is_open, is_verified)
         VALUES($1, $2, 'GROCERY', $3, 's@upi', $4, $5, $6, $7, $8, true)`,
        [s.id, s.name, s.phone, s.addr, s.pin, s.lat, s.lng, s.open]
      );
      await merchPool.query(
        `INSERT INTO store_memberships(seller_account_id, merchant_id, role, status) VALUES($1, $2, 'OWNER', 'ACTIVE')`,
        [s.ownerId, s.id]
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
          s.status === 'APPROVED' ? s.pin : null,
          s.status === 'APPROVED' ? s.lat : null,
          s.status === 'APPROVED' ? s.lng : null
        ]
      );
    }

    // Global milk product + 2 variants
    const globalMilkId = crypto.randomUUID();
    const var500Id = crypto.randomUUID();
    const var1LId = crypto.randomUUID();

    await merchPool.query(
      `INSERT INTO catalogue_products(id, name, normalized_name, brand, category, attributes, status, created_by_type)
       VALUES($1, 'Nandini Whole Milk', 'nandini whole milk', 'Nandini', 'DAIRY', '{"unit":"ML"}'::jsonb, 'ACTIVE', 'ADMIN')`,
      [globalMilkId]
    );
    await merchPool.query(
      `INSERT INTO catalogue_product_variants(id, product_id, name, normalized_name, attributes, status)
       VALUES
         ($1, $3, '500 ml Pouch', '500 ml pouch', '{"volume":500}'::jsonb, 'ACTIVE'),
         ($2, $3, '1 L Packet', '1 l packet', '{"volume":1000}'::jsonb, 'ACTIVE')`,
      [var500Id, var1LId, globalMilkId]
    );

    // Store-specific product on Beta (same product category, should not cross-match global)
    const betaLocalSpId = crypto.randomUUID();
    await merchPool.query(
      `INSERT INTO store_specific_products(id, merchant_id, name, normalized_name, category, attributes, images, status, created_by_seller_account_id)
       VALUES($1, $2, 'Nandini Whole Milk', 'nandini whole milk', 'DAIRY', '{"unit":"ML"}'::jsonb, '[]'::jsonb, 'ACTIVE', $3)`,
      [betaLocalSpId, storeBetaId, sellerAId]
    );

    // Listings
    const alphaVar500ListingId = crypto.randomUUID();
    const alphaVar1LListingId = crypto.randomUUID();
    const betaVar500ListingId = crypto.randomUUID();
    const betaVar1LListingId = crypto.randomUUID();
    const betaLocalListingId = crypto.randomUUID(); // store-specific — must stay isolated
    const closedListingId = crypto.randomUUID();
    const unapprovedListingId = crypto.randomUUID();
    const gammaVar500ListingId = crypto.randomUUID();

    await merchPool.query(
      `INSERT INTO store_product_listings(
         id, merchant_id, catalogue_product_id, catalogue_variant_id,
         store_specific_product_id, title, price, is_available, status, created_by_seller_account_id
       )
       VALUES
         ($1, $2, $3, $4, NULL, 'Nandini Milk 500 ml (Alpha)', 28, true, 'ACTIVE', $5),
         ($6, $2, $3, $7, NULL, 'Nandini Milk 1 L (Alpha)', 54, true, 'ACTIVE', $5)`,
      [alphaVar500ListingId, storeAlphaId, globalMilkId, var500Id, sellerAId, alphaVar1LListingId, var1LId]
    );
    await merchPool.query(
      `INSERT INTO store_product_listings(
         id, merchant_id, catalogue_product_id, catalogue_variant_id,
         store_specific_product_id, title, price, is_available, status, created_by_seller_account_id
       )
       VALUES
         ($1, $2, $3, $4, NULL, 'Nandini Milk 500 ml (Beta)', 26, true, 'ACTIVE', $5),
         ($6, $2, $3, $7, NULL, 'Nandini Milk 1 L (Beta)', 50, true, 'ACTIVE', $5),
         ($8, $2, NULL, NULL, $9, 'Nandini Whole Milk Local (Beta)', 22, true, 'ACTIVE', $5)`,
      [betaVar500ListingId, storeBetaId, globalMilkId, var500Id, sellerAId, betaVar1LListingId, var1LId, betaLocalListingId, betaLocalSpId]
    );
    // Closed store + unapproved store listings (should be hidden from buyer)
    await merchPool.query(
      `INSERT INTO store_product_listings(
         id, merchant_id, catalogue_product_id, catalogue_variant_id,
         store_specific_product_id, title, price, is_available, status, created_by_seller_account_id
       )
       VALUES
         ($1, $2, $3, $4, NULL, 'Closed Store Milk 500 ml', 20, true, 'ACTIVE', $5),
         ($6, $7, $3, $4, NULL, 'Unapproved Store Milk 500 ml', 18, true, 'ACTIVE', $5)`,
      [closedListingId, storeClosedId, globalMilkId, var500Id, sellerAId, unapprovedListingId, storeUnapprovedId]
    );
    // Gamma store listing (Seller B)
    await merchPool.query(
      `INSERT INTO store_product_listings(
         id, merchant_id, catalogue_product_id, catalogue_variant_id,
         store_specific_product_id, title, price, is_available, status, created_by_seller_account_id
       )
       VALUES($1, $2, $3, $4, NULL, 'Nandini Milk 500 ml (Gamma)', 30, true, 'ACTIVE', $5)`,
      [gammaVar500ListingId, storeGammaId, globalMilkId, var500Id, sellerBId]
    );

    // =========================================================================
    // JWT tokens
    // =========================================================================

    function makeSellerJwt(sellerId: string): string {
      return jwt.sign(
        { sub: sellerId, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE, phone: '9800100001' },
        jwtSecret,
        { expiresIn: '1h', issuer: config.jwtIssuer, audience: config.jwtSellerAudience }
      );
    }

    function makeBuyerJwt(): string {
      const buyerId = crypto.randomUUID();
      return jwt.sign(
        { sub: buyerId, role: 'BUYER', principalType: 'BUYER_ACCOUNT' },
        jwtSecret,
        { expiresIn: '1h', issuer: config.jwtIssuer, audience: config.jwtBuyerAudience }
      );
    }

    const sellerAToken = makeSellerJwt(sellerAId);
    const sellerBToken = makeSellerJwt(sellerBId);
    const buyerToken = makeBuyerJwt();

    function sellerAuthHeaders(token: string): Record<string, string> {
      return { Authorization: `Bearer ${token}` };
    }

    // =========================================================================
    // A. Initial State — all listings NOT_TRACKED; closed/unapproved stores excluded
    // =========================================================================

    await runCase('A. Initial state: stores visible, all listings NOT_TRACKED, ineligible stores excluded', async () => {
      // Only Alpha, Beta, Gamma appear (3 open+approved stores)
      const storesRes = await httpGetJson(`${apiBaseUrl}/api/v1/catalogue/stores`);
      assert(storesRes.statusCode === 200, `GET /stores statusCode: ${storesRes.statusCode}`);
      const storeIds: string[] = storesRes.json.stores.map((s: any) => s.id);
      assert(storeIds.includes(storeAlphaId), 'Alpha store appears publicly');
      assert(storeIds.includes(storeBetaId), 'Beta store appears publicly');
      assert(!storeIds.includes(storeClosedId), 'Closed store excluded from public list');
      assert(!storeIds.includes(storeUnapprovedId), 'Unapproved store excluded from public list');

      // Alpha listings — both NOT_TRACKED initially
      const alphaRes = await httpGetJson(`${apiBaseUrl}/api/v1/catalogue/stores/${storeAlphaId}/listings?limit=50`);
      assert(alphaRes.statusCode === 200, 'Alpha storefront OK');
      const alphaListings: any[] = alphaRes.json.listings;
      assert(alphaListings.length === 2, `Alpha has 2 active listings, got ${alphaListings.length}`);
      for (const l of alphaListings) {
        assert(l.availability_status === 'NOT_TRACKED', `Listing ${l.id} should be NOT_TRACKED initially, got ${l.availability_status}`);
      }

      // Beta listings — all NOT_TRACKED
      const betaRes = await httpGetJson(`${apiBaseUrl}/api/v1/catalogue/stores/${storeBetaId}/listings?limit=50`);
      const betaListings: any[] = betaRes.json.listings;
      assert(betaListings.length === 3, `Beta has 3 active listings (2 global + 1 store-specific), got ${betaListings.length}`);
      for (const l of betaListings) {
        assert(l.availability_status === 'NOT_TRACKED', `Beta listing ${l.id} should be NOT_TRACKED, got ${l.availability_status}`);
      }

      // Privacy: no internal fields in public response
      const publicJson = JSON.stringify([storesRes.json, alphaRes.json, betaRes.json]);
      for (const f of PRIVATE_FIELDS) {
        assert(!publicJson.includes(`"${f}"`), `Public response leaked private field "${f}"`);
      }
    });

    // =========================================================================
    // B. Online Allocation — Alpha var500 initialized and allocated
    // =========================================================================

    await runCase('B. Online allocation: Alpha var500 initialized + allocated; buyer sees AVAILABLE', async () => {
      // Initialize
      const initRes = await httpPostJson(
        `${apiBaseUrl}/api/v1/seller/stores/${storeAlphaId}/inventory/listings/${alphaVar500ListingId}/initialize`,
        {},
        sellerAuthHeaders(sellerAToken)
      );
      assert(initRes.statusCode === 201 || initRes.statusCode === 200, `Initialize returned ${initRes.statusCode}`);
      assert(initRes.json.initialized === true || initRes.json.balance?.allocated_quantity === 0, 'Listing initialized');

      // Allocate +5 online units
      const allocRes = await httpPostJson(
        `${apiBaseUrl}/api/v1/seller/stores/${storeAlphaId}/inventory/listings/${alphaVar500ListingId}/allocations`,
        { quantity: 5, reason: 'Opening allocation E2E' },
        { ...sellerAuthHeaders(sellerAToken), 'Idempotency-Key': `22d-alloc-${runId}-1` }
      );
      assert(allocRes.statusCode === 201, `Allocate returned ${allocRes.statusCode}: ${JSON.stringify(allocRes.json)}`);
      assert(allocRes.json.balance?.allocated_quantity === 5, `Expected allocated=5 got ${allocRes.json.balance?.allocated_quantity}`);
      assert(allocRes.json.balance?.available_quantity === 5, `Expected available=5 got ${allocRes.json.balance?.available_quantity}`);

      // Immediately verify public listing reflects AVAILABLE (cache/consistency check)
      const alphaRes = await httpGetJson(`${apiBaseUrl}/api/v1/catalogue/stores/${storeAlphaId}/listings?limit=50`);
      const alpha500 = alphaRes.json.listings.find((l: any) => l.id === alphaVar500ListingId);
      assert(alpha500?.availability_status === 'AVAILABLE', `var500 should be AVAILABLE after alloc, got ${alpha500?.availability_status}`);
      const alpha1L = alphaRes.json.listings.find((l: any) => l.id === alphaVar1LListingId);
      assert(alpha1L?.availability_status === 'NOT_TRACKED', 'var1L should remain NOT_TRACKED');

      // Privacy: no numeric quantities in public response
      const pubJson = JSON.stringify(alphaRes.json);
      for (const f of PRIVATE_FIELDS) {
        assert(!pubJson.includes(`"${f}"`), `Leaked "${f}" after allocation`);
      }
    });

    // =========================================================================
    // C. Store Isolation — Beta remains NOT_TRACKED; Seller UI shows no Alpha data
    // =========================================================================

    await runCase('C. Store isolation: Beta listings unaffected; Alpha Seller cannot access Beta routes', async () => {
      // Beta listings still NOT_TRACKED
      const betaRes = await httpGetJson(`${apiBaseUrl}/api/v1/catalogue/stores/${storeBetaId}/listings?limit=50`);
      const betaListings: any[] = betaRes.json.listings;
      for (const l of betaListings) {
        assert(
          l.availability_status === 'NOT_TRACKED',
          `Beta listing ${l.title} should still be NOT_TRACKED after Alpha allocation, got ${l.availability_status}`
        );
      }

      // Seller A cannot read Gamma inventory summary (owned by Seller B) -> 403
      const alphaReadGammaSummary = await httpGetJson(
        `${apiBaseUrl}/api/v1/seller/stores/${storeGammaId}/inventory`,
        sellerAuthHeaders(sellerAToken)
      );
      assert(alphaReadGammaSummary.statusCode === 403, `Seller A must get 403 reading Gamma summary, got ${alphaReadGammaSummary.statusCode}`);

      // Seller A cannot initialize Gamma listing -> 403
      const alphaTryGamma = await httpPostJson(
        `${apiBaseUrl}/api/v1/seller/stores/${storeGammaId}/inventory/listings/${gammaVar500ListingId}/initialize`,
        {},
        sellerAuthHeaders(sellerAToken)
      );
      assert(alphaTryGamma.statusCode === 403, `Seller A must get 403 on Gamma store init, got ${alphaTryGamma.statusCode}`);

      // Seller B cannot read Alpha's inventory movements -> 403
      const bReadAlphaMoves = await httpGetJson(
        `${apiBaseUrl}/api/v1/seller/stores/${storeAlphaId}/inventory/movements`,
        sellerAuthHeaders(sellerBToken)
      );
      assert(bReadAlphaMoves.statusCode === 403, `Seller B must get 403 reading Alpha movements, got ${bReadAlphaMoves.statusCode}`);

      // Gamma store listing does NOT show any inventory state from Alpha
      const gammaRes = await httpGetJson(`${apiBaseUrl}/api/v1/catalogue/stores/${storeGammaId}/listings?limit=50`);
      const gammaListings: any[] = gammaRes.json.listings;
      assert(gammaListings.length >= 1, 'Gamma has at least 1 listing');
      for (const l of gammaListings) {
        assert(l.availability_status === 'NOT_TRACKED', `Gamma listing should be NOT_TRACKED (untouched), got ${l.availability_status}`);
      }
    });

    // =========================================================================
    // Authorization Checks
    // =========================================================================

    await runCase('Auth: 401 without token; 403 with buyer JWT on seller routes; Seller A 403 on Gamma', async () => {
      // No auth → 401
      const noAuthInit = await httpPostJson(
        `${apiBaseUrl}/api/v1/seller/stores/${storeAlphaId}/inventory/listings/${alphaVar1LListingId}/initialize`,
        {}
      );
      assert(noAuthInit.statusCode === 401, `No auth should give 401, got ${noAuthInit.statusCode}`);

      // Buyer JWT → 403 on seller route (buyer token has audience 'streetverse-buyer', not 'streetverse-seller')
      const buyerTrySeller = await httpPostJson(
        `${apiBaseUrl}/api/v1/seller/stores/${storeAlphaId}/inventory/listings/${alphaVar1LListingId}/initialize`,
        {},
        { Authorization: `Bearer ${buyerToken}` }
      );
      assert(
        buyerTrySeller.statusCode === 401 || buyerTrySeller.statusCode === 403,
        `Buyer JWT on seller route should be 401/403, got ${buyerTrySeller.statusCode}`
      );

      // Seller A with valid token on Gamma (Seller B's store) → 403
      const aOnGamma = await httpPostJson(
        `${apiBaseUrl}/api/v1/seller/stores/${storeGammaId}/inventory/listings/${gammaVar500ListingId}/initialize`,
        {},
        sellerAuthHeaders(sellerAToken)
      );
      assert(aOnGamma.statusCode === 403, `Seller A on Gamma should be 403, got ${aOnGamma.statusCode}`);

      // Seller B with valid token on Alpha → 403
      const bOnAlpha = await httpPostJson(
        `${apiBaseUrl}/api/v1/seller/stores/${storeAlphaId}/inventory/listings/${alphaVar500ListingId}/allocations`,
        { quantity: 1, reason: 'Auth test' },
        { ...sellerAuthHeaders(sellerBToken), 'Idempotency-Key': `22d-auth-${runId}-1` }
      );
      assert(bOnAlpha.statusCode === 403, `Seller B on Alpha should be 403, got ${bOnAlpha.statusCode}`);
    });

    // =========================================================================
    // D. Stock Adjustments → OUT_OF_STOCK
    // =========================================================================

    await runCase('D. Walk-in consumption drains online allocation; var500 becomes OUT_OF_STOCK', async () => {
      // Currently: var500 allocated=5, reserved=0, available=5

      // Walk-in consumption: -3 → allocated=2, available=2
      const wic1 = await httpPostJson(
        `${apiBaseUrl}/api/v1/seller/stores/${storeAlphaId}/inventory/listings/${alphaVar500ListingId}/walk-in-consumption`,
        { quantity: 3, reason: 'Morning walk-in sales' },
        { ...sellerAuthHeaders(sellerAToken), 'Idempotency-Key': `22d-wic1-${runId}` }
      );
      assert(wic1.statusCode === 201, `WIC returned ${wic1.statusCode}`);
      assert(wic1.json.balance?.allocated_quantity === 2, `After -3 WIC: allocated should be 2, got ${wic1.json.balance?.allocated_quantity}`);
      assert(wic1.json.balance?.available_quantity === 2, `After -3 WIC: available should be 2, got ${wic1.json.balance?.available_quantity}`);

      // Verify AVAILABLE still (available=2 > 0)
      const afterWic = await httpGetJson(`${apiBaseUrl}/api/v1/catalogue/stores/${storeAlphaId}/listings?limit=50`);
      const lAfterWic = afterWic.json.listings.find((l: any) => l.id === alphaVar500ListingId);
      assert(lAfterWic?.availability_status === 'AVAILABLE', `After WIC(-3) var500 should still be AVAILABLE, got ${lAfterWic?.availability_status}`);

      // Drain remaining -2 → allocated=0, available=0 → OUT_OF_STOCK
      const wic2 = await httpPostJson(
        `${apiBaseUrl}/api/v1/seller/stores/${storeAlphaId}/inventory/listings/${alphaVar500ListingId}/walk-in-consumption`,
        { quantity: 2, reason: 'Afternoon walk-in sales' },
        { ...sellerAuthHeaders(sellerAToken), 'Idempotency-Key': `22d-wic2-${runId}` }
      );
      assert(wic2.statusCode === 201, `WIC2 returned ${wic2.statusCode}`);
      assert(wic2.json.balance?.allocated_quantity === 0, `After -2 WIC: allocated should be 0, got ${wic2.json.balance?.allocated_quantity}`);
      assert(wic2.json.balance?.available_quantity === 0, `After -2 WIC: available should be 0, got ${wic2.json.balance?.available_quantity}`);

      // Public API immediately reflects OUT_OF_STOCK
      const drained = await httpGetJson(`${apiBaseUrl}/api/v1/catalogue/stores/${storeAlphaId}/listings?limit=50`);
      const drainedL = drained.json.listings.find((l: any) => l.id === alphaVar500ListingId);
      assert(drainedL?.availability_status === 'OUT_OF_STOCK', `var500 should be OUT_OF_STOCK after draining, got ${drainedL?.availability_status}`);
    });

    // =========================================================================
    // D2. Movements ledger verification via authenticated Seller API
    // =========================================================================

    await runCase('D2. Movements ledger contains ONLINE_ALLOCATION + WALK_IN_CONSUMPTION entries', async () => {
      const movRes = await httpGetJson(
        `${apiBaseUrl}/api/v1/seller/stores/${storeAlphaId}/inventory/movements?listingId=${alphaVar500ListingId}&limit=20`,
        sellerAuthHeaders(sellerAToken)
      );

      assert(movRes.statusCode === 200, `Movements GET returned ${movRes.statusCode}`);
      const movements: any[] = movRes.json.movements;
      const types: string[] = movements.map((m: any) => m.movement_type);
      assert(types.includes('ONLINE_ALLOCATION'), 'ONLINE_ALLOCATION movement recorded');
      assert(types.includes('WALK_IN_CONSUMPTION'), 'WALK_IN_CONSUMPTION movement recorded');
      // Verify no cross-store leakage: all movements belong to storeAlphaId
      for (const m of movements) {
        assert(m.merchant_id === storeAlphaId, `Movement merchant_id mismatch: ${m.merchant_id}`);
      }
    });

    // =========================================================================
    // E. Supplier Receipt — no auto-alloc; explicit allocation restores AVAILABLE
    // =========================================================================

    await runCase('E. Supplier receipt recorded (0 auto-alloc); explicit allocate restores AVAILABLE', async () => {
      // Create supplier receipt with 10 units for var500
      const rcptRes = await httpPostJson(
        `${apiBaseUrl}/api/v1/seller/stores/${storeAlphaId}/inventory/receipts`,
        {
          supplierName: 'Nandini Dairy Hub',
          receiptReference: `RCT-22D-${runId}`,
          receiptDate: '2026-11-27',
          items: [{ listingId: alphaVar500ListingId, receivedQuantity: 10, unitCostNote: '₹20/pack' }]
        },
        { ...sellerAuthHeaders(sellerAToken), 'Idempotency-Key': `22d-rcpt-${runId}` }
      );
      assert(rcptRes.statusCode === 201 || rcptRes.statusCode === 200, `Receipt create returned ${rcptRes.statusCode}: ${JSON.stringify(rcptRes.json)}`);
      const receiptId = rcptRes.json.receipt?.id;
      const receiptItemId = rcptRes.json.items?.[0]?.id ?? rcptRes.json.receipt?.items?.[0]?.id;
      assert(receiptId, 'Receipt ID returned');
      assert(receiptItemId, 'Receipt item ID returned');

      // Public listing STILL OUT_OF_STOCK (no auto-alloc)
      const afterRcpt = await httpGetJson(`${apiBaseUrl}/api/v1/catalogue/stores/${storeAlphaId}/listings?limit=50`);
      const afterRcptL = afterRcpt.json.listings.find((l: any) => l.id === alphaVar500ListingId);
      assert(afterRcptL?.availability_status === 'OUT_OF_STOCK', `After receipt (no auto-alloc) var500 should still be OUT_OF_STOCK, got ${afterRcptL?.availability_status}`);

      // Explicit allocate 5 from receipt item via allocations endpoint with supplierReceiptItemId
      const rcptAllocRes = await httpPostJson(
        `${apiBaseUrl}/api/v1/seller/stores/${storeAlphaId}/inventory/listings/${alphaVar500ListingId}/allocations`,
        { quantity: 5, reason: 'Allocating from receipt', supplierReceiptItemId: receiptItemId },
        { ...sellerAuthHeaders(sellerAToken), 'Idempotency-Key': `22d-rcpt-alloc-${runId}` }
      );
      assert(
        rcptAllocRes.statusCode === 201 || rcptAllocRes.statusCode === 200,
        `Receipt allocate returned ${rcptAllocRes.statusCode}: ${JSON.stringify(rcptAllocRes.json)}`
      );
      assert(rcptAllocRes.json.balance?.allocated_quantity === 5, `After receipt alloc: allocated=5, got ${rcptAllocRes.json.balance?.allocated_quantity}`);
      assert(rcptAllocRes.json.balance?.available_quantity === 5, `After receipt alloc: available=5, got ${rcptAllocRes.json.balance?.available_quantity}`);

      // Now AVAILABLE again
      const restored = await httpGetJson(`${apiBaseUrl}/api/v1/catalogue/stores/${storeAlphaId}/listings?limit=50`);
      const restoredL = restored.json.listings.find((l: any) => l.id === alphaVar500ListingId);
      assert(restoredL?.availability_status === 'AVAILABLE', `After receipt alloc, var500 should be AVAILABLE, got ${restoredL?.availability_status}`);

      // Movements should reference supplier_receipt_item_id
      const movRes2 = await httpGetJson(
        `${apiBaseUrl}/api/v1/seller/stores/${storeAlphaId}/inventory/movements?listingId=${alphaVar500ListingId}&limit=20`,
        sellerAuthHeaders(sellerAToken)
      );
      assert(movRes2.statusCode === 200, `Movements read returned ${movRes2.statusCode}`);
      const rcptMovements: any[] = movRes2.json.movements;
      const rcptLinked = rcptMovements.some((m: any) => m.supplier_receipt_item_id === receiptItemId);
      assert(rcptLinked, 'At least one movement should be linked to the supplier_receipt_item_id');
    });

    // =========================================================================
    // F. Reserved-Stock Protection
    // =========================================================================

    await runCase('F. ALLOCATION_REDUCTION blocked when it exceeds net available (reserved protection)', async () => {
      // Current state: allocated=5, reserved=0, available=5
      // Set reserved_quantity=4 directly in DB to simulate committed reservation
      await merchPool.query(
        `UPDATE store_listing_inventory SET reserved_quantity = 4 WHERE listing_id = $1 AND merchant_id = $2`,
        [alphaVar500ListingId, storeAlphaId]
      );
      // Now: allocated=5, reserved=4, available=1

      // Attempt ALLOCATION_REDUCTION by 3 (would make allocated=2 < reserved=4)
      const rejectRes = await httpPostJson(
        `${apiBaseUrl}/api/v1/seller/stores/${storeAlphaId}/inventory/listings/${alphaVar500ListingId}/allocations/reduce`,
        { quantity: 3, reason: 'Trying to reduce too much' },
        { ...sellerAuthHeaders(sellerAToken), 'Idempotency-Key': `22d-reject-${runId}` }
      );
      assert(
        rejectRes.statusCode === 409 || rejectRes.statusCode === 400 || rejectRes.statusCode === 422,
        `Reduction past reserved should be rejected (409/400/422), got ${rejectRes.statusCode}: ${JSON.stringify(rejectRes.json)}`
      );
      assert(
        rejectRes.json.code === 'EXCEEDS_RESERVED_STOCK' ||
        (rejectRes.json.error || '').toLowerCase().includes('reserved') ||
        (rejectRes.json.error || '').toLowerCase().includes('committed'),
        `Error should reference reserved stock, got: ${JSON.stringify(rejectRes.json)}`
      );

      // Balance unchanged — still AVAILABLE
      const checkRes = await httpGetJson(`${apiBaseUrl}/api/v1/catalogue/stores/${storeAlphaId}/listings?limit=50`);
      const checkL = checkRes.json.listings.find((l: any) => l.id === alphaVar500ListingId);
      assert(checkL?.availability_status === 'AVAILABLE', `After rejected reduction var500 should still be AVAILABLE, got ${checkL?.availability_status}`);

      // No new movement entry for the rejected operation
      const movBefore = await httpGetJson(
        `${apiBaseUrl}/api/v1/seller/stores/${storeAlphaId}/inventory/movements?listingId=${alphaVar500ListingId}&limit=20`,
        sellerAuthHeaders(sellerAToken)
      );
      const reductionMoves = movBefore.json.movements.filter(
        (m: any) => m.movement_type === 'ALLOCATION_REDUCTION' && Number(m.quantity_delta) === -3
      );
      assert(reductionMoves.length === 0, 'No ALLOCATION_REDUCTION movement should be recorded for the rejected operation');

      // Reset reserved_quantity to 0 for Scenario G
      await merchPool.query(
        `UPDATE store_listing_inventory SET reserved_quantity = 0 WHERE listing_id = $1 AND merchant_id = $2`,
        [alphaVar500ListingId, storeAlphaId]
      );
    });

    // =========================================================================
    // G. Variant Isolation
    // =========================================================================

    await runCase('G. Variant isolation: var1L initialized independently; var500 and var1L have independent status', async () => {
      // var1L still NOT_TRACKED; var500 is AVAILABLE (allocated=5, reserved=0)
      const beforeG = await httpGetJson(`${apiBaseUrl}/api/v1/catalogue/stores/${storeAlphaId}/listings?limit=50`);
      const var500Before = beforeG.json.listings.find((l: any) => l.id === alphaVar500ListingId);
      const var1LBefore = beforeG.json.listings.find((l: any) => l.id === alphaVar1LListingId);
      assert(var500Before?.availability_status === 'AVAILABLE', `var500 should be AVAILABLE before G, got ${var500Before?.availability_status}`);
      assert(var1LBefore?.availability_status === 'NOT_TRACKED', `var1L should be NOT_TRACKED before G init, got ${var1LBefore?.availability_status}`);

      // Initialize var1L
      const initVar1L = await httpPostJson(
        `${apiBaseUrl}/api/v1/seller/stores/${storeAlphaId}/inventory/listings/${alphaVar1LListingId}/initialize`,
        {},
        sellerAuthHeaders(sellerAToken)
      );
      assert(initVar1L.statusCode === 201 || initVar1L.statusCode === 200, `Init var1L returned ${initVar1L.statusCode}`);

      // Allocate +3 for var1L
      const alloc1L = await httpPostJson(
        `${apiBaseUrl}/api/v1/seller/stores/${storeAlphaId}/inventory/listings/${alphaVar1LListingId}/allocations`,
        { quantity: 3, reason: '1L opening allocation' },
        { ...sellerAuthHeaders(sellerAToken), 'Idempotency-Key': `22d-alloc-1l-${runId}` }
      );
      assert(alloc1L.statusCode === 201, `Alloc var1L returned ${alloc1L.statusCode}`);
      assert(alloc1L.json.balance?.available_quantity === 3, `var1L available should be 3, got ${alloc1L.json.balance?.available_quantity}`);

      // Drain var500 to OUT_OF_STOCK (walk-in consumption -5)
      const drainV500 = await httpPostJson(
        `${apiBaseUrl}/api/v1/seller/stores/${storeAlphaId}/inventory/listings/${alphaVar500ListingId}/walk-in-consumption`,
        { quantity: 5, reason: 'End of day drain for scenario G' },
        { ...sellerAuthHeaders(sellerAToken), 'Idempotency-Key': `22d-drainG-${runId}` }
      );
      assert(drainV500.statusCode === 201, `Drain var500 returned ${drainV500.statusCode}`);
      assert(drainV500.json.balance?.available_quantity === 0, `var500 available should be 0 after drain, got ${drainV500.json.balance?.available_quantity}`);

      // Verify independent status per listing
      const afterG = await httpGetJson(`${apiBaseUrl}/api/v1/catalogue/stores/${storeAlphaId}/listings?limit=50`);
      const var500After = afterG.json.listings.find((l: any) => l.id === alphaVar500ListingId);
      const var1LAfter = afterG.json.listings.find((l: any) => l.id === alphaVar1LListingId);
      assert(var500After?.availability_status === 'OUT_OF_STOCK', `var500 should be OUT_OF_STOCK, got ${var500After?.availability_status}`);
      assert(var1LAfter?.availability_status === 'AVAILABLE', `var1L should be AVAILABLE, got ${var1LAfter?.availability_status}`);

      // Beta listings still completely unaffected by all Alpha inventory operations
      const betaAfterG = await httpGetJson(`${apiBaseUrl}/api/v1/catalogue/stores/${storeBetaId}/listings?limit=50`);
      for (const l of betaAfterG.json.listings) {
        assert(l.availability_status === 'NOT_TRACKED', `Beta listing ${l.title} should still be NOT_TRACKED after all Alpha ops, got ${l.availability_status}`);
      }

      // Privacy check after all mutations
      const allPublic = JSON.stringify([afterG.json, betaAfterG.json]);
      for (const f of PRIVATE_FIELDS) {
        assert(!allPublic.includes(`"${f}"`), `Leaked private field "${f}" in final state`);
      }
    });

    // =========================================================================
    // Browser E2E — Seller Inventory + Buyer Storefront
    // =========================================================================

    // Start both Next.js dev servers
    console.log('Starting Seller Web and Buyer Web dev servers...');
    const sellerDir = path.join(repoRoot, 'apps/seller-web');
    const buyerDir = path.join(repoRoot, 'apps/buyer-web');
    sellerProc = startNextAppServer({ cwd: sellerDir, port: sellerPort, apiPort });
    buyerProc = startNextAppServer({ cwd: buyerDir, port: buyerPort, apiPort });

    await Promise.all([
      waitForHttpReady(`${sellerBaseUrl}/`, 90000),
      waitForHttpReady(`${buyerBaseUrl}/`, 90000)
    ]);
    browser = await launchPlaywrightBrowser();

    // Reset var500 to a fresh init state for browser scenarios
    // Current: var500 OUT_OF_STOCK (allocated=0 from drain), var1L AVAILABLE (allocated=3)
    // Re-seed: allocate 10 to var500 so buyer sees Available then we drain it in the browser
    await httpPostJson(
      `${apiBaseUrl}/api/v1/seller/stores/${storeAlphaId}/inventory/listings/${alphaVar500ListingId}/allocations`,
      { quantity: 10, reason: 'Browser E2E pre-seed' },
      { ...sellerAuthHeaders(sellerAToken), 'Idempotency-Key': `22d-browser-seed-${runId}` }
    );
    // Now var500 allocated=10, available=10 → AVAILABLE

    await runCase('Browser A. Buyer sees correct per-variant statuses on Alpha storefront and product detail page', async () => {
      const ctx = await browser!.newContext({ viewport: { width: 1280, height: 900 } });
      const page = await ctx.newPage();

      // Open Alpha storefront
      await page.goto(`${buyerBaseUrl}/stores/${storeAlphaId}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.getByText('Alpha Fresh Grocers').first().waitFor({ timeout: 25000 });
      await page.getByText('Available online').first().waitFor({ timeout: 15000 });

      const storefrontText = await page.locator('body').innerText();
      assert(storefrontText.includes('Available online'), 'Storefront shows "Available online" for var500');
      // var1L also AVAILABLE; store-local product still NOT_TRACKED (we didn't allocate the beta local listing here, only Alpha)

      // Product detail for the AVAILABLE var500 listing + cross-store comparison & local-product exclusion
      await page.goto(`${buyerBaseUrl}/stores/${storeAlphaId}/products/${alphaVar500ListingId}`, {
        waitUntil: 'domcontentloaded',
        timeout: 60000
      });
      await page.getByText('₹28').first().waitFor({ timeout: 20000 });
      await page.getByText('Beta Spice Corner').first().waitFor({ timeout: 15000 });
      const v500Body = await page.locator('body').innerText();
      assert(v500Body.includes('Available online'), 'Product detail shows "Available online" for var500');
      assert(v500Body.includes('₹26'), 'Cross-store comparison shows Beta var500 price ₹26');
      assert(v500Body.includes('Availability not confirmed'), 'Cross-store comparison shows Beta var500 NOT_TRACKED status');
      assert(!v500Body.includes('Nandini Whole Milk Local'), 'Store-specific product excluded from global product comparison');

      // Switch to 1 L variant — also AVAILABLE independently + comparison prices update
      await page.getByRole('button', { name: /1 L Packet/i }).click();
      await page.getByText('₹54').first().waitFor({ timeout: 10000 });
      await page.getByText('₹50').first().waitFor({ timeout: 10000 });
      const v1LBody = await page.locator('body').innerText();
      assert(v1LBody.includes('Available online'), 'Switching to 1 L Packet shows "Available online" for var1L');
      assert(v1LBody.includes('₹54'), 'var1L price is ₹54');
      assert(v1LBody.includes('₹50'), 'Beta 1 L comparison price updated to ₹50');

      // Mobile viewport check
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(300);
      const overflowPx = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert(overflowPx <= 2, `Buyer mobile overflow: ${overflowPx}px`);

      await ctx.close();
    });

    await runCase('Browser B. Seller Inventory Workspace: init, allocate, record walk-in, observe buyer OUT_OF_STOCK', async () => {
      // First drain var500 to OUT_OF_STOCK via API (Scenario G already did this, we re-seeded to AVAILABLE via browser-seed)
      // Now drain it via the Seller UI browser flow
      const ctx = await browser!.newContext({ viewport: { width: 1280, height: 900 } });
      await ctx.addInitScript(
        ({ tok, alphaId }) => {
          window.localStorage.setItem('streetverse_seller_token', tok);
          window.localStorage.setItem('streetverse_seller_selected_store_id', alphaId);
        },
        { tok: sellerAToken, alphaId: storeAlphaId }
      );

      const page = await ctx.newPage();
      await page.goto(`${sellerBaseUrl}/?tab=INVENTORY`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.getByText('Nandini Milk 500 ml (Alpha)').waitFor({ timeout: 30000 });

      // Both var500 and var1L are initialized; var500 is AVAILABLE (allocated=10)
      // Record walk-in consumption on var500 (-10 → OUT_OF_STOCK)
      const milkRow = page.locator('.divide-y > div', { hasText: 'Nandini Milk 500 ml (Alpha)' });
      await milkRow.getByRole('button', { name: 'Walk-in' }).click();
      const wicModal = page.getByRole('dialog');
      await wicModal.locator('#inv-action-qty').fill('10');
      await wicModal.getByRole('button', { name: /Walk-in Shop Consumption/i }).click();
      await page.getByText(/Online allocated: 0, Available: 0/i).waitFor({ timeout: 10000 });

      await ctx.close();

      // Now verify buyer sees OUT_OF_STOCK on var500
      const buyerCtx = await browser!.newContext({ viewport: { width: 1280, height: 900 } });
      const buyerPage = await buyerCtx.newPage();
      await buyerPage.goto(`${buyerBaseUrl}/stores/${storeAlphaId}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await buyerPage.getByText('Alpha Fresh Grocers').first().waitFor({ timeout: 20000 });
      await buyerPage.getByText('Out of stock').first().waitFor({ timeout: 15000 });

      const buyerStorefront = await buyerPage.locator('body').innerText();
      assert(buyerStorefront.includes('Out of stock'), 'Buyer sees "Out of stock" after Seller drains var500 via UI');
      assert(buyerStorefront.includes('Available online'), 'Buyer still sees "Available online" for var1L (independent)');

      await buyerCtx.close();
    });

    await runCase('Browser C. Store switching in Seller UI clears Alpha state; Beta shows separate inventory', async () => {
      const ctx = await browser!.newContext({ viewport: { width: 1280, height: 900 } });
      await ctx.addInitScript(
        ({ tok, alphaId }) => {
          window.localStorage.setItem('streetverse_seller_token', tok);
          window.localStorage.setItem('streetverse_seller_selected_store_id', alphaId);
        },
        { tok: sellerAToken, alphaId: storeAlphaId }
      );

      const page = await ctx.newPage();
      await page.goto(`${sellerBaseUrl}/?tab=INVENTORY`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.getByText('Nandini Milk 500 ml (Alpha)').waitFor({ timeout: 30000 });

      // Switch to Beta store and wait for Beta heading + Beta inventory row to finish loading
      await page.locator('#seller-store-selector').selectOption(storeBetaId);
      await page.getByRole('heading', { name: 'Beta Spice Corner', exact: true }).waitFor({ timeout: 15000 });
      await page.getByText('Nandini Milk 500 ml (Beta)').waitFor({ timeout: 15000 });

      const betaBody = await page.locator('body').innerText();
      assert(!betaBody.includes('Nandini Milk 500 ml (Alpha)'), 'Alpha listing cleared after store switch');
      assert(betaBody.includes('Nandini Milk 500 ml (Beta)'), 'Beta listing visible after switch');
      assert(betaBody.includes('0 / 3'), `Beta shows 0 / 3 initialized listings`);

      // Mobile viewport check
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(300);
      const overflowInfo = await page.evaluate(() => {
        const overflow = document.documentElement.scrollWidth - window.innerWidth;
        const culprits = overflow > 2
          ? Array.from(document.querySelectorAll('*'))
            .filter((el) => {
              const r = el.getBoundingClientRect();
              const inScrollX = el.closest('.overflow-x-auto');
              return r.right > window.innerWidth + 2 && (!inScrollX || inScrollX === el);
            })
            .sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right)
            .slice(0, 12)
            .map((el) => `${el.tagName}#${el.id || ''}.${String(el.className).slice(0, 70)} w=${Math.round(el.getBoundingClientRect().width)} sw=${el.scrollWidth} right=${Math.round(el.getBoundingClientRect().right)} text=${JSON.stringify((el.textContent || '').slice(0, 30))}`)
          : [];
        return { overflow, innerWidth: window.innerWidth, culprits };
      });
      assert(
        overflowInfo.overflow <= 2,
        `Seller mobile overflow on Beta: ${overflowInfo.overflow}px; culprits=${JSON.stringify(overflowInfo.culprits)}`
      );

      await ctx.close();
    });
  } finally {
    if (browser) await browser.close().catch(() => { });
    await killProcessTree(sellerProc);
    await killProcessTree(buyerProc);
    for (const c of cleanups.reverse()) {
      await c().catch(() => { });
    }
    for (const pool of pools) {
      await pool.end().catch(() => { });
    }
    for (const name of containers) {
      await runDocker(['rm', '-f', name]).catch(() => { });
    }
  }

  console.log('\nPhase 2.2D Inventory Lifecycle Cross-App E2E Summary:');
  for (const r of results) {
    console.log(`  ${r.passed ? 'PASS' : 'FAIL'} [${r.durationMs}ms] ${r.name}`);
    if (!r.passed) console.log(`       -> ${r.error}`);
  }
  const passedCount = results.filter((r) => r.passed).length;
  console.log(`\nTotal: ${passedCount}/${results.length} passed`);
  if (passedCount !== results.length) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal P2.2D E2E error:', err);
  process.exit(1);
});
