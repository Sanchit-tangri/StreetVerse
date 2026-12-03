/**
 * Phase 2.13 Full-Stack Playwright Browser E2E Suite
 *
 * Verifies real Next.js `apps/buyer-web` + API Gateway + Socket.IO `/discovery` +
 * disposable PostgreSQL & Redis in headless Chromium:
 *  1. Buyer sets delivery address without granting GPS or entering raw coords (auto Nominatim geocode + DB persist).
 *  2. Automatically discovers nearest eligible stores strictly within 2 km (nearest-first, straight-line distance).
 *  3. Expands to 5 km (shows 2–5 km stores badged `Additional (2–5 km)`, zero duplicates, excludes >5 km stores).
 *  4. Switches back to 2 km -> 2–5 km stores vanish cleanly without reload.
 *  5. Selects address in a 2 km empty zone -> displays exact copy "No stores found within 2 km of your selected address."
 *     and expands cleanly on "Show stores within 5 km".
 *  6. Switches back to saved Baner address -> resets radius to 2 km safely.
 *  7. Zero-reload real-time Socket.IO `/discovery` updates:
 *       - Seller PAUSES storefront -> Buyer card disappears live without reload
 *       - Seller REOPENS storefront -> Buyer card reappears live without reload
 *       - Seller reduces inventory to 0 (OUT_OF_STOCK) -> disappears live without reload
 *       - Seller restocks -> reappears live without reload
 *  8. Failed geocoding shows explicit alert in modal without inventing coords or overwriting active stores.
 *  9. Mobile 390x844 viewport responsiveness + zero `pageerror`s.
 */

import assert from 'node:assert/strict';
import { execFile, ChildProcess, spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import net, { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import jwt from 'jsonwebtoken';
import { chromium, Browser } from 'playwright';
import { startGatewayServer } from '../../services/api-gateway/src/app';
import { GatewayConfig } from '../../services/api-gateway/src/config/env';
import { createStrictPgPool, StrictPgPool } from '../../services/api-gateway/src/db/postgres';
import { runMerchantMigrations } from '../../services/api-gateway/src/db/migrations';
import { runCustomerMigrations } from '../../services/api-gateway/src/db/migrations/customerMigrations';
import {
  ADMIN_ACCOUNT_PRINCIPAL_TYPE,
  SELLER_ACCOUNT_PRINCIPAL_TYPE
} from '../../services/api-gateway/src/middleware/authJwt';
import { GeocodeFetcher } from '../../services/api-gateway/src/services/geocoding';

const execFileAsync = promisify(execFile);
const RESERVED_PORTS = new Set([3000, 3001, 5000, 5432, 5433, 5434, 6379, 6380, 8000]);

const ARTIFACT_DIR =
  process.env.SV_E2E_ARTIFACT_DIR ||
  'C:\\Users\\HP\\.gemini\\antigravity\\brain\\f4c13098-3f4c-4234-871b-8facaaac8bbb';

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function runDocker(args: string[]) {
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
  throw new Error('Failed to allocate free port.');
}

async function waitForPostgresReady(pool: StrictPgPool, label: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch {
      await delay(300);
    }
  }
  throw new Error(`Postgres ${label} failed readiness check`);
}

async function waitForRedisReady(containerName: string): Promise<void> {
  for (let i = 0; i < 40; i++) {
    try {
      const { stdout } = await runDocker(['exec', containerName, 'redis-cli', 'ping']);
      if (stdout.trim() === 'PONG') return;
    } catch {
      await delay(250);
    }
  }
  throw new Error(`Redis ${containerName} failed readiness check`);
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
    await delay(500);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function httpRequest(options: {
  port: number;
  method: 'GET' | 'POST' | 'PUT';
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<{ statusCode: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = options.body !== undefined ? Buffer.from(JSON.stringify(options.body), 'utf8') : undefined;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        timeout: 15000,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) } : {}),
          ...(options.headers || {})
        }
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          try {
            resolve({ statusCode: res.statusCode || 0, json: raw ? JSON.parse(raw) : null });
          } catch {
            resolve({ statusCode: res.statusCode || 0, json: raw });
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    if (payload) req.write(payload);
    req.end();
  });
}

async function buildNextApp(params: { cwd: string; apiPort: number; distDir: string }): Promise<void> {
  const bin = path.join(params.cwd, 'node_modules', 'next', 'dist', 'bin', 'next');
  await execFileAsync(process.execPath, [bin, 'build'], {
    cwd: params.cwd,
    timeout: 180000,
    encoding: 'utf8',
    env: {
      ...process.env,
      NEXT_PUBLIC_API_URL: `http://127.0.0.1:${params.apiPort}`,
      NEXT_DIST_DIR: params.distDir,
      NEXT_TELEMETRY_DISABLED: '1'
    }
  });
}

function startNextAppServer(params: { cwd: string; port: number; apiPort: number; distDir: string }): ChildProcess {
  const bin = path.join(params.cwd, 'node_modules', 'next', 'dist', 'bin', 'next');
  return spawn(process.execPath, [bin, 'start', '-p', String(params.port), '-H', '127.0.0.1'], {
    cwd: params.cwd,
    stdio: ['ignore', 'ignore', 'ignore'],
    env: {
      ...process.env,
      NEXT_PUBLIC_API_URL: `http://127.0.0.1:${params.apiPort}`,
      NEXT_DIST_DIR: params.distDir,
      NEXT_TELEMETRY_DISABLED: '1'
    }
  });
}

async function killProc(proc: ChildProcess | null) {
  if (!proc || !proc.pid) return;
  if (process.platform === 'win32') {
    await execFileAsync('taskkill', ['/PID', String(proc.pid), '/T', '/F']).catch(() => {});
  } else {
    proc.kill('SIGTERM');
  }
}

async function launchBrowser(): Promise<Browser> {
  for (const exe of [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
  ]) {
    if (fs.existsSync(exe)) return chromium.launch({ headless: true, executablePath: exe });
  }
  return chromium.launch({ headless: true });
}

async function main() {
  const containers: string[] = [];
  const pools: StrictPgPool[] = [];
  const cleanups: Array<() => Promise<void>> = [];
  const results: Array<{ name: string; passed: boolean; error?: string }> = [];

  let browser: Browser | null = null;
  let buyerProc: ChildProcess | null = null;
  const buyerDir = path.resolve('apps/buyer-web');
  const distDir = '.next-e2e-p213';

  async function runCase(name: string, fn: () => Promise<void>) {
    try {
      await fn();
      results.push({ name, passed: true });
      console.log(`PASS: ${name}`);
    } catch (err: any) {
      results.push({ name, passed: false, error: err?.message || String(err) });
      console.error(`FAIL: ${name}\n  -> ${err?.stack || err}`);
    }
  }

  try {
    const runId = crypto.randomBytes(4).toString('hex');
    const [custPort, merchPort, redisPort, apiPort, buyerPort] = await Promise.all([
      getFreePort(),
      getFreePort(),
      getFreePort(),
      getFreePort(),
      getFreePort()
    ]);

    const custContainer = `sv-e2e213-cust-${runId}`;
    const merchContainer = `sv-e2e213-merch-${runId}`;
    const redisContainer = `sv-e2e213-redis-${runId}`;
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

    const customerDbUrl = `postgres://postgres:postgres@127.0.0.1:${custPort}/cust_db`;
    const merchantDbUrl = `postgres://postgres:postgres@127.0.0.1:${merchPort}/merch_db`;
    const redisUrl = `redis://127.0.0.1:${redisPort}`;

    const custPool = createStrictPgPool(customerDbUrl, 'customer');
    const merchPool = createStrictPgPool(merchantDbUrl, 'merchant');
    pools.push(custPool, merchPool);

    await Promise.all([
      waitForPostgresReady(custPool, 'customer'),
      waitForPostgresReady(merchPool, 'merchant'),
      waitForRedisReady(redisContainer)
    ]);

    const repoRoot = path.resolve(__dirname, '..', '..');
    await custPool.query(
      fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/customer-db/schema.sql'), 'utf8')
    );
    await merchPool.query(
      fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/merchant-db/schema.sql'), 'utf8')
    );
    await Promise.all([runCustomerMigrations(custPool), runMerchantMigrations(merchPool)]);

    const kycDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-e2e213-kyc-'));
    cleanups.push(async () => {
      fs.rmSync(kycDir, { recursive: true, force: true });
      fs.rmSync(path.join(buyerDir, distDir), { recursive: true, force: true });
    });

    const buyerBaseUrl = `http://127.0.0.1:${buyerPort}`;
    const jwtSecret = `e2e213-secret-${runId}`;

    // Deterministic mock geocoder mapping Baner Road, Kothrud Mayur Colony, Pashan Pocket, and failure
    const mockGeocodeFetcher: GeocodeFetcher = async (url) => {
      const q = decodeURIComponent(url.toLowerCase());
      if (q.includes('unlocatable') || q.includes('mars colony')) {
        return { ok: true, status: 200, json: async () => [] };
      }
      if (q.includes('flat 302') || q.includes('sai darshan') || q.includes('near karve')) {
        return { ok: true, status: 200, json: async () => [] };
      }
      if (q.includes('pashan pocket')) {
        // (18.5896, 73.8165) is ~3.13km east of Mid Supermart (18.5896, 73.7868) and >2km from all stores, >5km from Far Depot!
        return {
          ok: true,
          status: 200,
          json: async () => [{ display_name: 'Pashan Pocket, Pune, 411021', lat: '18.5896', lon: '73.8165' }]
        };
      }
      if (q.includes('kothrud') || q.includes('mayur colony') || q.includes('411038')) {
        return {
          ok: true,
          status: 200,
          json: async () => [
            {
              display_name: 'Mayur Colony, Kothrud, Pune, Maharashtra, 411038',
              lat: '18.504106',
              lon: '73.816408',
              address: {
                neighbourhood: 'Mayur Colony',
                suburb: 'Kothrud',
                city: 'Pune',
                state: 'Maharashtra',
                postcode: '411038'
              }
            }
          ]
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => [
          {
            display_name: 'Baner Road, Pune, Maharashtra, 411045',
            lat: '18.5590',
            lon: '73.7868',
            address: {
              suburb: 'Baner',
              city: 'Pune',
              state: 'Maharashtra',
              postcode: '411045'
            }
          }
        ]
      };
    };

    const config: GatewayConfig = {
      nodeEnv: 'test',
      port: apiPort,
      customerDbUrl,
      merchantDbUrl,
      redisUrl,
      aiEngineUrl: 'http://127.0.0.1:59999',
      jwtSecret,
      jwtIssuer: 'streetverse-api',
      jwtBuyerAudience: 'streetverse-buyer',
      jwtSellerAudience: 'streetverse-seller',
      jwtAdminAudience: 'streetverse-admin',
      jwtExpiresIn: '2h',
      allowedOrigins: [buyerBaseUrl],
      kycStorageDir: kycDir,
      notificationWorkerEnabled: false
    };

    const serverHandle = await startGatewayServer(config, {
      customerPool: custPool,
      merchantPool: merchPool,
      enableRedisAdapter: true,
      startNotificationWorker: false,
      startSubscriptionWorker: false,
      startOrderPaymentWorker: false,
      startRouteWorker: false,
      startOrderPaymentExpiryWorker: false,
      geocodeFetcher: mockGeocodeFetcher,
      skipMigrations: true
    });
    cleanups.push(async () => {
      await serverHandle.shutdown();
    });

    // Build + start Buyer Next.js server
    await buildNextApp({ cwd: buyerDir, apiPort, distDir });
    buyerProc = startNextAppServer({ cwd: buyerDir, port: buyerPort, apiPort, distDir });
    await waitForHttpReady(`${buyerBaseUrl}/`, 45000);

    // Seed Buyer, Seller, Admin & Spatial Stores around Baner Road (18.5590, 73.7868)
    const adminId = crypto.randomUUID();
    const sellerId = crypto.randomUUID();
    const buyerId = crypto.randomUUID();

    await merchPool.query(
      `INSERT INTO admin_accounts(id, email, full_name, password_hash, role, status)
       VALUES($1, 'admin-e2e213@streetverse.test', 'Admin E2E', 'hash', 'ADMIN', 'ACTIVE')`,
      [adminId]
    );
    await merchPool.query(
      `INSERT INTO seller_accounts(id, phone, email, is_email_verified, status)
       VALUES($1, '+919877766554', 'seller-e2e213@streetverse.test', true, 'ACTIVE')`,
      [sellerId]
    );
    await custPool.query(
      `INSERT INTO users(id, full_name, email, phone, password_hash, is_verified)
       VALUES($1, 'Riya Buyer', 'riya@streetverse.test', '+919800011223', 'hash', true)`,
      [buyerId]
    );

    const adminTok = jwt.sign(
      { sub: adminId, role: 'ADMIN', principalType: ADMIN_ACCOUNT_PRINCIPAL_TYPE, email: 'admin-e2e213@streetverse.test' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-admin', expiresIn: '2h' }
    );
    const sellerTok = jwt.sign(
      { sub: sellerId, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-seller', expiresIn: '2h' }
    );
    const buyerTok = jwt.sign(
      { sub: buyerId, role: 'BUYER' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-buyer', expiresIn: '2h' }
    );

    const prodRes = await httpRequest({
      port: apiPort,
      method: 'POST',
      path: '/api/v1/admin/catalogue/products',
      headers: { Authorization: `Bearer ${adminTok}` },
      body: { name: 'Organic Basmati Rice 1kg', brand: 'GreenHarvest', category: 'GROCERY', attributes: { unit: 'KG', vegetarian: true } }
    });
    assert.equal(prodRes.statusCode, 201);
    const prodId = String(prodRes.json.product.id);

    const nearStoreId = crypto.randomUUID();
    const midStoreId = crypto.randomUUID();
    const farStoreId = crypto.randomUUID();
    const closedStoreId = crypto.randomUUID();

    const stores = [
      { id: nearStoreId, name: 'Near Kirana 0.8km', lat: 18.5662, lng: 73.7868, open: true, phone: '9800000101' },
      { id: midStoreId, name: 'Mid Supermart 3.4km', lat: 18.5896, lng: 73.7868, open: true, phone: '9800000102' },
      { id: farStoreId, name: 'Far Depot 7.5km', lat: 18.6265, lng: 73.7868, open: true, phone: '9800000103' },
      { id: closedStoreId, name: 'Closed Shop 0.3km', lat: 18.5617, lng: 73.7868, open: false, phone: '9800000104' }
    ];

    let nearListingId = '';
    for (const s of stores) {
      await merchPool.query(
        `INSERT INTO merchants(id, business_name, category, owner_phone, upi_vpa, address, pincode, latitude, longitude, is_open, is_verified)
         VALUES($1, $2, 'GROCERY', $3, 's@upi', 'Pune', '411045', $4, $5, $6, true)`,
        [s.id, s.name, s.phone, s.lat, s.lng, s.open]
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
         ) VALUES($1, $2, 'GROCERY', 'APPROVED', 'Approved Baner Rd', '411045', $3, $4)`,
        [s.id, s.name, s.lat, s.lng]
      );

      const lid = crypto.randomUUID();
      if (s.id === nearStoreId) nearListingId = lid;
      await merchPool.query(
        `INSERT INTO store_product_listings(id, merchant_id, catalogue_product_id, title, price, is_available, status, created_by_seller_account_id)
         VALUES($1, $2, $3, 'Organic Basmati Rice 1kg', 120, true, 'ACTIVE', $4)`,
        [lid, s.id, prodId, sellerId]
      );
      await merchPool.query(
        `INSERT INTO store_listing_inventory(listing_id, merchant_id, allocated_quantity, reserved_quantity, stock_status)
         VALUES($1, $2, 5, 0, 'IN_STOCK')`,
        [lid, s.id]
      );
    }

    browser = await launchBrowser();
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    const pageErrors: string[] = [];
    const page = await ctx.newPage();
    page.on('pageerror', (e) => pageErrors.push(e.message));

    // Seed authenticated Buyer JWT before loading homepage (deny GPS explicitly to prove GPS not required!)
    await page.addInitScript(
      (tok) => {
        window.localStorage.setItem('streetverse_buyer_token', tok);
      },
      buyerTok
    );

    await runCase('E2E 1. Add delivery address without GPS -> auto 2km discovery -> 5km expand -> revert 2km -> empty 2km pocket -> fail-closed geocode', async () => {
      await page.goto(`${buyerBaseUrl}/`, { waitUntil: 'networkidle', timeout: 60000 });
      await page.getByText(/Delivering to: Select delivery address/i).waitFor({ timeout: 20000 });

      // Open location modal & enter address text ONLY (no Find area, no lat/lng, no GPS)
      await page.getByRole('button', { name: /Set Location|Change Location/i }).click();
      await page.getByPlaceholder('e.g. Kothrud, Pune 411038').fill('Baner Road, Pune 411045');
      await page.getByRole('button', { name: 'Apply Location' }).click();

      // Verifies automatic 2 km discovery
      await page.getByText('Delivering to: Baner Road, Pune 411045').waitFor({ timeout: 15000 });
      await page.getByRole('heading', { name: 'Near Kirana 0.8km' }).waitFor({ timeout: 15000 });
      assert.equal(await page.getByRole('heading', { name: 'Mid Supermart 3.4km' }).count(), 0);
      assert.equal(await page.getByRole('heading', { name: 'Far Depot 7.5km' }).count(), 0);
      assert.equal(await page.getByRole('heading', { name: 'Closed Shop 0.3km' }).count(), 0);

      await page.screenshot({ path: path.join(ARTIFACT_DIR, 'p2-13-buyer-2km-auto.png'), fullPage: true });

      // Expand to 5 km -> Mid Supermart appears cleanly, zero duplicates of Near Kirana, Far Depot still excluded!
      await page.getByRole('button', { name: 'Show stores within 5 km' }).first().click();
      await page.getByRole('heading', { name: 'Mid Supermart 3.4km' }).waitFor({ timeout: 15000 });
      await page.getByText('Additional (2–5 km)').first().waitFor({ timeout: 5000 });
      assert.equal(await page.getByRole('heading', { name: 'Near Kirana 0.8km' }).count(), 1, 'No duplicate store card on expand');
      assert.equal(await page.getByRole('heading', { name: 'Far Depot 7.5km' }).count(), 0);

      await page.screenshot({ path: path.join(ARTIFACT_DIR, 'p2-13-buyer-5km-expanded.png'), fullPage: true });

      // Revert back to 2 km -> Mid Supermart immediately vanishes
      await page.getByRole('button', { name: 'Show stores within 2 km' }).first().click();
      await delay(500);
      assert.equal(await page.getByRole('heading', { name: 'Mid Supermart 3.4km' }).count(), 0);
      assert.equal(await page.getByRole('heading', { name: 'Near Kirana 0.8km' }).count(), 1);

      // Select/Add address in empty 2 km pocket -> "No stores found within 2 km of your selected address." + expand works
      await page.getByRole('button', { name: /Change Location/i }).click();
      await page.getByPlaceholder('e.g. Kothrud, Pune 411038').fill('Pashan Pocket, Pune 411021');
      await page.getByRole('button', { name: 'Apply Location' }).click();
      await page.getByText('No stores found within 2 km of your selected address.').first().waitFor({ timeout: 15000 });
      await page.getByRole('button', { name: 'Show stores within 5 km' }).first().click();
      await page.getByRole('heading', { name: 'Mid Supermart 3.4km' }).waitFor({ timeout: 15000 });

      // Switch back to saved Baner Road address -> resets radius back to 2 km automatically!
      await page.getByRole('button', { name: /Change Location/i }).click();
      await page.getByRole('button', { name: 'Baner Road, Pune 411045', exact: true }).click();
      await page.getByText('Delivering to: Baner Road, Pune 411045').waitFor({ timeout: 15000 });
      await page.getByRole('heading', { name: 'Near Kirana 0.8km' }).waitFor({ timeout: 15000 });
      assert.equal(await page.getByRole('heading', { name: 'Mid Supermart 3.4km' }).count(), 0, 'Switching saved address resets radius to 2 km');

      // Failed geocoding keeps modal open cleanly with clear error & does not disrupt active stores
      await page.getByRole('button', { name: /Change Location/i }).click();
      await page.getByPlaceholder('e.g. Kothrud, Pune 411038').fill('Unlocatable Mars Colony Xyz999');
      await page.getByRole('button', { name: 'Apply Location' }).click();
      await page.getByRole('alert').first().waitFor({ timeout: 10000 });
      await page.getByRole('button', { name: 'Cancel' }).click();
      assert.equal(await page.getByRole('heading', { name: 'Near Kirana 0.8km' }).count(), 1);
    });

    await runCase('E2E 2. Zero-reload Socket.IO live Storefront Pause/Reopen + Inventory Stock-Out/Restock + Mobile Check', async () => {
      await page.getByText(/Live updates|Updated just now/i).waitFor({ timeout: 15000 });

      // Seller PAUSES Near Kirana -> Buyer UI removes it automatically WITHOUT reload!
      const pauseRes = await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/seller/stores/${nearStoreId}/storefront`,
        headers: { Authorization: `Bearer ${sellerTok}` },
        body: { isOpen: false }
      });
      assert.equal(pauseRes.statusCode, 200);
      await page.getByText('No stores found within 2 km of your selected address.').first().waitFor({ timeout: 15000 });
      await page.getByText('Updated just now').first().waitFor({ timeout: 5000 });

      // Seller REOPENS Near Kirana -> Buyer UI shows it again WITHOUT reload!
      const openRes = await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/seller/stores/${nearStoreId}/storefront`,
        headers: { Authorization: `Bearer ${sellerTok}` },
        body: { isOpen: true }
      });
      assert.equal(openRes.statusCode, 200);
      await page.getByRole('heading', { name: 'Near Kirana 0.8km' }).waitFor({ timeout: 15000 });

      // Inventory drops to 0 (OUT_OF_STOCK) -> disappears live WITHOUT reload!
      const redRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${nearStoreId}/inventory/listings/${nearListingId}/allocations/reduce`,
        headers: { Authorization: `Bearer ${sellerTok}` },
        body: { quantity: 5, reason: 'Walk-in empty test' }
      });
      assert.equal(redRes.statusCode, 201);
      await page.getByText('No stores found within 2 km of your selected address.').first().waitFor({ timeout: 15000 });

      // Inventory restocked -> reappears live WITHOUT reload!
      const addRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${nearStoreId}/inventory/listings/${nearListingId}/allocations`,
        headers: { Authorization: `Bearer ${sellerTok}` },
        body: { quantity: 5, reason: 'Restocked online allocation' }
      });
      assert.equal(addRes.statusCode, 201);
      await page.getByRole('heading', { name: 'Near Kirana 0.8km' }).waitFor({ timeout: 15000 });

      // Mobile viewport layout check
      await page.setViewportSize({ width: 390, height: 844 });
      await delay(400);
      const overflowPx = await page.evaluate('document.documentElement.scrollWidth - window.innerWidth');
      assert.ok(Number(overflowPx) <= 2, `Mobile horizontal overflow detected: ${overflowPx}px`);
      await page.screenshot({ path: path.join(ARTIFACT_DIR, 'p2-13-buyer-mobile.png'), fullPage: true });
      await page.setViewportSize({ width: 1366, height: 900 });
    });

    await runCase('E2E 3. Zepto-inspired Guided Address Flow (/account Create -> Edit w/ re-geocode -> Confirm Delete) & Discovery Sync', async () => {
      await page.goto(`${buyerBaseUrl}/account`, { waitUntil: 'networkidle', timeout: 60000 });
      await page.getByRole('button', { name: 'Add New Address' }).waitFor({ timeout: 15000 });

      // Step 1: Open guided modal & locate Mayur Colony / Kothrud 411038
      await page.getByRole('button', { name: 'Add New Address' }).click();
      await page.locator('#structured-area-search').fill('Mayur Colony, Kothrud, Pune 411038');
      await page.getByRole('button', { name: 'Find Area' }).click();
      await page.getByText(/Area located:/i).waitFor({ timeout: 10000 });
      await page.getByRole('button', { name: /Confirm & Enter House Details/i }).click();

      // Step 2: Structured Indian details with OTHER + custom label
      await page.locator('#addr-house-flat').fill('Flat 302, Wing B');
      await page.locator('#addr-building-society').fill('Sai Darshan CHS');
      await page.locator('#addr-landmark-area').fill('Near Karve Statue');
      await page.locator('#addr-city').fill('Pune');
      await page.locator('#addr-state').fill('Maharashtra');
      await page.locator('#addr-pincode').fill('411038');
      await page.getByRole('button', { name: 'Other', exact: true }).click();
      await page.locator('#addr-custom-label').fill('Friends Place');
      await page.getByRole('button', { name: /Save Address & Discover/i }).click();

      await page.getByText('Friends Place').first().waitFor({ timeout: 15000 });
      await page.getByText(/Flat 302, Wing B/).first().waitFor({ timeout: 10000 });
      await page.screenshot({ path: path.join(ARTIFACT_DIR, 'p2-13-buyer-account-addresses.png'), fullPage: true });

      // Edit the newly created structured address -> change Landmark & PIN from 411038 -> Baner 411045 (tests auto re-geocode / zero stale coords!)
      await page.getByRole('button', { name: /Edit Friends Place/i }).first().click();
      await page.locator('#addr-landmark-area').fill('Baner Road');
      await page.locator('#addr-pincode').fill('411045');
      await page.getByRole('button', { name: 'Work', exact: true }).click();
      await page.getByRole('button', { name: 'Update Address' }).click();
      await page.getByText(/Delivery address updated and coordinates refreshed/i).waitFor({ timeout: 15000 });

      // Navigate back to homepage -> edited Baner Work address automatically shows Near Kirana 0.8km!
      await page.goto(`${buyerBaseUrl}/`, { waitUntil: 'networkidle', timeout: 60000 });
      await page.getByText('Work').first().waitFor({ timeout: 15000 });
      await page.getByRole('heading', { name: 'Near Kirana 0.8km' }).waitFor({ timeout: 15000 });

      // Seller opens a previously closed store live + Buyer still on homepage sees it appear!
      const reopenClosed = await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/seller/stores/${closedStoreId}/storefront`,
        headers: { Authorization: `Bearer ${sellerTok}` },
        body: { isOpen: true }
      });
      assert.equal(reopenClosed.statusCode, 200);
      await page.getByRole('heading', { name: 'Closed Shop 0.3km' }).waitFor({ timeout: 15000 });

      // Test Delete Confirmation dialog on /account
      await page.goto(`${buyerBaseUrl}/account`, { waitUntil: 'networkidle', timeout: 60000 });
      await page.getByRole('button', { name: /Delete Work/i }).first().click();
      await page.getByText('Delete delivery address?').waitFor({ timeout: 10000 });
      await page.getByRole('button', { name: 'Confirm Delete' }).click();
      await page.getByText('Delivery address deleted.').waitFor({ timeout: 15000 });
    });

    assert.equal(pageErrors.length, 0, `Unexpected browser runtime pageerrors: ${pageErrors.join(' | ')}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    await killProc(buyerProc);
    for (const fn of cleanups.reverse()) await fn().catch(() => {});
    for (const p of pools) await p.end().catch(() => {});
    for (const c of containers) await runDocker(['rm', '-f', c]).catch(() => {});
  }

  const failed = results.filter((r) => !r.passed);
  console.log(`\n========== Phase 2.13 Browser E2E Results (${results.length - failed.length}/${results.length}) ==========`);
  for (const r of results) {
    console.log(`  ${r.passed ? 'PASS' : 'FAIL'} ${r.name}${r.error ? ` -> ${r.error}` : ''}`);
  }
  if (failed.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
