/**
 * Phase 2.2C Live PostgreSQL + Playwright Buyer Availability Integration Suite:
 * Covers all API & UI verification requirements against isolated disposable containers:
 *
 *  1. NOT_TRACKED when no store_listing_inventory balance exists.
 *  2. AVAILABLE when active + is_available=true + available_quantity > 0.
 *  3. OUT_OF_STOCK when active + is_available=true + available_quantity = 0 (allocated=reserved).
 *  4. LISTING_UNAVAILABLE when active listing has is_available=false (while archived stays hidden).
 *  5. Variant-level independent availability within the same store (500ml AVAILABLE vs 1L OUT_OF_STOCK).
 *  6. Cross-store comparison matches exact global product+variant with independent prices & availability.
 *  7. Store-specific product with similar name is excluded from global product matching/comparison.
 *  8. Closed and unapproved stores remain excluded even if inventory records exist.
 *  9. Public responses expose zero numeric inventory quantities or private merchant/inventory fields.
 * 10-12. Real headless browser check of Storefront, Product Details + Variant switching, Comparison panel, & Mobile layout.
 */

import { ChildProcess, execFile, spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import net, { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { Browser, chromium } from 'playwright';
import { startGatewayServer } from '../../services/api-gateway/src/app';
import { GatewayConfig } from '../../services/api-gateway/src/config/env';
import { runMerchantMigrations } from '../../services/api-gateway/src/db/migrations';
import { createStrictPgPool, StrictPgPool } from '../../services/api-gateway/src/db/postgres';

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

async function httpGetJson(url: string): Promise<{ statusCode: number; json: any }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve({ statusCode: res.statusCode || 0, json: JSON.parse(raw) });
      });
    });
    req.on('error', reject);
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
    await execFileAsync('taskkill', ['/F', '/T', '/PID', String(proc.pid)]).catch(() => {});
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
          // Try next installed channel
        }
      }
    }
    throw err;
  }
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

  let browser: Browser | null = null;
  let buyerProc: ChildProcess | null = null;

  try {
    const runId = crypto.randomBytes(4).toString('hex');
    const [custPort, merchPort, redisPort, apiPort, buyerPort] = await Promise.all([
      getFreePort(),
      getFreePort(),
      getFreePort(),
      getFreePort(),
      getFreePort()
    ]);

    const custContainer = `sv-22c-cust-${runId}`;
    const merchContainer = `sv-22c-merch-${runId}`;
    const redisContainer = `sv-22c-redis-${runId}`;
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

    const kycDir = fs.mkdtempSync(path.join(os.tmpdir(), `sv-22c-kyc-${runId}-`));
    cleanups.push(async () => {
      fs.rmSync(kycDir, { recursive: true, force: true });
    });

    const buyerBaseUrl = `http://127.0.0.1:${buyerPort}`;
    const config: GatewayConfig = {
      nodeEnv: 'test',
      port: apiPort,
      customerDbUrl: `postgres://postgres:postgres@127.0.0.1:${custPort}/cust_db`,
      merchantDbUrl: `postgres://postgres:postgres@127.0.0.1:${merchPort}/merch_db`,
      redisUrl: `redis://127.0.0.1:${redisPort}`,
      jwtSecret: 'phase-22c-buyer-availability-secret-32c',
      jwtIssuer: 'streetverse-api',
      jwtBuyerAudience: 'streetverse-buyer',
      jwtSellerAudience: 'streetverse-seller',
      jwtAdminAudience: 'streetverse-admin',
      jwtExpiresIn: '1h',
      allowedOrigins: [buyerBaseUrl],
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

    // Seed Seller, Stores (Alpha Open+Approved, Beta Open+Approved, Closed Approved, Pending Open)
    const sellerId = crypto.randomUUID();
    await merchPool.query(
      `INSERT INTO seller_accounts(id, phone, email, password_hash, is_email_verified, status)
       VALUES($1, '9911002299', 'seller-22c@streetverse.test', 'hash', true, 'ACTIVE')`,
      [sellerId]
    );

    const storeAlphaId = crypto.randomUUID();
    const storeBetaId = crypto.randomUUID();
    const storeClosedId = crypto.randomUUID();
    const storeUnapprovedId = crypto.randomUUID();

    for (const s of [
      { id: storeAlphaId, name: 'Alpha Kirana Hub', phone: '9000100101', open: true, status: 'APPROVED', addr: 'Paud Road', pin: '411038', lat: 18.515, lng: 73.81 },
      { id: storeBetaId, name: 'Beta Grocers', phone: '9000100102', open: true, status: 'APPROVED', addr: 'Deccan Gymkhana', pin: '411004', lat: 18.516, lng: 73.82 },
      { id: storeClosedId, name: 'Closed Night Store', phone: '9000100103', open: false, status: 'APPROVED', addr: 'Baner', pin: '411045', lat: 18.55, lng: 73.78 },
      { id: storeUnapprovedId, name: 'Pending KYC Shop', phone: '9000100104', open: true, status: 'PENDING_SUBMISSION', addr: 'Wakad', pin: '411057', lat: 18.59, lng: 73.76 }
    ]) {
      await merchPool.query(
        `INSERT INTO merchants(id, business_name, category, owner_phone, upi_vpa, address, pincode, latitude, longitude, is_open, is_verified)
         VALUES($1, $2, 'GROCERY', $3, 's@upi', $4, $5, $6, $7, $8, true)`,
        [s.id, s.name, s.phone, s.addr, s.pin, s.lat, s.lng, s.open]
      );
      await merchPool.query(
        `INSERT INTO store_memberships(seller_account_id, merchant_id, role, status) VALUES($1, $2, 'OWNER', 'ACTIVE')`,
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
          s.status === 'APPROVED' ? s.pin : null,
          s.status === 'APPROVED' ? s.lat : null,
          s.status === 'APPROVED' ? s.lng : null
        ]
      );
    }

    // Seed Global Milk Product + 2 variants (500 ml Bottle, 1 L Bottle)
    const globalMilkId = crypto.randomUUID();
    const var500Id = crypto.randomUUID();
    const var1LId = crypto.randomUUID();
    await merchPool.query(
      `INSERT INTO catalogue_products(id, name, normalized_name, brand, category, attributes, status)
       VALUES($1, 'Sahyadri A2 Milk', 'sahyadri a2 milk', 'Sahyadri', 'DAIRY', '{"unit":"ML"}'::jsonb, 'ACTIVE')`,
      [globalMilkId]
    );
    await merchPool.query(
      `INSERT INTO catalogue_product_variants(id, product_id, name, normalized_name, attributes, status)
       VALUES
         ($1, $3, '500 ml Bottle', '500 ml bottle', '{"unit":"ML"}'::jsonb, 'ACTIVE'),
         ($2, $3, '1 L Bottle', '1 l bottle', '{"unit":"L"}'::jsonb, 'ACTIVE')`,
      [var500Id, var1LId, globalMilkId]
    );

    // Seed store-specific product on Beta with intentionally similar name ("Sahyadri A2 Milk Local")
    const betaLocalSpId = crypto.randomUUID();
    const alphaHoneySpId = crypto.randomUUID();
    await merchPool.query(
      `INSERT INTO store_specific_products(id, merchant_id, name, normalized_name, category, attributes, status, created_by_seller_account_id)
       VALUES
         ($1, $2, 'Sahyadri A2 Milk', 'sahyadri a2 milk', 'DAIRY', '{"unit":"ML"}'::jsonb, 'ACTIVE', $3),
         ($4, $5, 'Alpha Forest Honey', 'alpha forest honey', 'PANTRY', '{"unit":"G"}'::jsonb, 'ACTIVE', $3)`,
      [betaLocalSpId, storeBetaId, sellerId, alphaHoneySpId, storeAlphaId]
    );

    // Listings on Alpha:
    //  1) alphaMilk500 -> AVAILABLE (allocated=12, reserved=4 => available=8)
    //  2) alphaMilk1L -> OUT_OF_STOCK (allocated=5, reserved=5 => available=0)
    //  3) alphaHoney -> NOT_TRACKED (no store_listing_inventory row)
    //  4) alphaPaused -> LISTING_UNAVAILABLE (store-specific product OR variant unavail: global 1L is already used, use store-specific inactive)
    const alphaSpPausedId = crypto.randomUUID();
    await merchPool.query(
      `INSERT INTO store_specific_products(id, merchant_id, name, normalized_name, category, attributes, status, created_by_seller_account_id)
       VALUES($1, $2, 'Alpha Paused Paneer', 'alpha paused paneer', 'DAIRY', '{"unit":"G"}'::jsonb, 'ACTIVE', $3)`,
      [alphaSpPausedId, storeAlphaId, sellerId]
    );

    const alpha500Id = crypto.randomUUID();
    const alpha1LId = crypto.randomUUID();
    const alphaHoneyListingId = crypto.randomUUID();
    const alphaPausedListingId = crypto.randomUUID();
    const alphaArchivedListingId = crypto.randomUUID();
    const beta1LId = crypto.randomUUID();
    const beta500Id = crypto.randomUUID();
    const betaLocalMilkId = crypto.randomUUID();
    const closedListingId = crypto.randomUUID();
    const pendingListingId = crypto.randomUUID();

    await merchPool.query(
      `INSERT INTO store_product_listings(
         id, merchant_id, catalogue_product_id, catalogue_variant_id,
         store_specific_product_id, title, price, is_available, status, created_by_seller_account_id
       )
       VALUES
         ($1, $2, $3, $4, NULL, 'Sahyadri A2 Milk 500 ml', 38, true, 'ACTIVE', $11),
         ($5, $2, $3, $6, NULL, 'Sahyadri A2 Milk 1 L', 74, true, 'ACTIVE', $11),
         ($7, $2, NULL, NULL, $8, 'Alpha Forest Honey 500g', 280, true, 'ACTIVE', $11),
         ($9, $2, NULL, NULL, $10, 'Alpha Fresh Paneer 200g', 95, false, 'ACTIVE', $11),
         ($12, $2, $3, NULL, NULL, 'Archived Milk Listing', 35, false, 'ARCHIVED', $11)`,
      [
        alpha500Id, storeAlphaId, globalMilkId, var500Id,
        alpha1LId, var1LId,
        alphaHoneyListingId, alphaHoneySpId,
        alphaPausedListingId, alphaSpPausedId,
        sellerId, alphaArchivedListingId
      ]
    );

    await merchPool.query(
      `INSERT INTO store_product_listings(
         id, merchant_id, catalogue_product_id, catalogue_variant_id,
         store_specific_product_id, title, price, is_available, status, created_by_seller_account_id
       )
       VALUES
         ($1, $2, $3, $4, NULL, 'Beta Sahyadri A2 Milk 1 L', 69, true, 'ACTIVE', $9),
         ($5, $2, $3, $6, NULL, 'Beta Sahyadri A2 Milk 500 ml', 36, true, 'ACTIVE', $9),
         ($7, $2, NULL, NULL, $8, 'Beta Local Farm A2 Milk 1 L', 55, true, 'ACTIVE', $9),
         ($10, $11, $3, $4, NULL, 'Closed Shop Milk 1 L', 60, true, 'ACTIVE', $9),
         ($12, $13, $3, $4, NULL, 'Pending Shop Milk 1 L', 58, true, 'ACTIVE', $9)`,
      [
        beta1LId, storeBetaId, globalMilkId, var1LId,
        beta500Id, var500Id,
        betaLocalMilkId, betaLocalSpId,
        sellerId,
        closedListingId, storeClosedId,
        pendingListingId, storeUnapprovedId
      ]
    );

    // Seed authoritative store_listing_inventory records (leave alphaHoneyListingId & beta500Id uninitialized => NOT_TRACKED)
    await merchPool.query(
      `INSERT INTO store_listing_inventory(listing_id, merchant_id, allocated_quantity, reserved_quantity, stock_status)
       VALUES
         ($1, $2, 12, 4, 'IN_STOCK'),
         ($3, $2, 5, 5, 'RESERVED_ONLY'),
         ($4, $2, 10, 0, 'IN_STOCK'),
         ($5, $6, 15, 2, 'IN_STOCK'),
         ($7, $8, 20, 0, 'IN_STOCK'),
         ($9, $10, 20, 0, 'IN_STOCK')`,
      [
        alpha500Id, storeAlphaId,
        alpha1LId,
        alphaPausedListingId,
        beta1LId, storeBetaId,
        closedListingId, storeClosedId,
        pendingListingId, storeUnapprovedId
      ]
    );

    await runCase('1-9. Public API derives buyer-safe availability, protects private stock quantities, excludes ineligible stores & respects variant/product identity', async () => {
      const storesRes = await httpGetJson(`http://127.0.0.1:${apiPort}/api/v1/catalogue/stores`);
      assert(storesRes.statusCode === 200 && storesRes.json.totalCount === 2, 'Only Alpha and Beta appear publicly (closed & pending excluded)');

      const storeIds = storesRes.json.stores.map((s: any) => s.id);
      assert(storeIds.includes(storeAlphaId) && storeIds.includes(storeBetaId), 'Approved open stores included');
      assert(!storeIds.includes(storeClosedId) && !storeIds.includes(storeUnapprovedId), 'Closed & unapproved stores excluded despite inventory');

      const alphaSummary = storesRes.json.stores.find((s: any) => s.id === storeAlphaId);
      const betaSummary = storesRes.json.stores.find((s: any) => s.id === storeBetaId);
      assert(alphaSummary.available_listing_count === 1, `Expected Alpha available_listing_count=1, got ${alphaSummary.available_listing_count}`);
      assert(betaSummary.available_listing_count === 1, `Expected Beta available_listing_count=1 (betaLocal has no inv), got ${betaSummary.available_listing_count}`);

      // Product filter for globalMilkId must NOT match store-specific betaLocalMilkId
      const byProd = await httpGetJson(`http://127.0.0.1:${apiPort}/api/v1/catalogue/stores?productId=${globalMilkId}`);
      const betaFiltered = byProd.json.stores.find((s: any) => s.id === storeBetaId);
      assert(
        betaFiltered.sample_listings.every((l: any) => l.catalogue_product_id === globalMilkId),
        'productId filter strictly isolates global product listings from same-named store-specific listings'
      );

      // Alpha storefront listings checks all 4 statuses: AVAILABLE, OUT_OF_STOCK, NOT_TRACKED, LISTING_UNAVAILABLE (archived stays hidden)
      const alphaListingsRes = await httpGetJson(
        `http://127.0.0.1:${apiPort}/api/v1/catalogue/stores/${storeAlphaId}/listings?limit=50`
      );
      assert(alphaListingsRes.statusCode === 200 && alphaListingsRes.json.listings.length === 4, 'Archived listing stays excluded');
      const byId = new Map<string, any>(alphaListingsRes.json.listings.map((l: any) => [l.id, l]));
      assert(byId.get(alpha500Id)?.availability_status === 'AVAILABLE', '500 ml returns AVAILABLE');
      assert(byId.get(alpha1LId)?.availability_status === 'OUT_OF_STOCK', '1 L with allocated==reserved returns OUT_OF_STOCK');
      assert(byId.get(alphaHoneyListingId)?.availability_status === 'NOT_TRACKED', 'Uninitialized listing returns NOT_TRACKED');
      assert(byId.get(alphaPausedListingId)?.availability_status === 'LISTING_UNAVAILABLE', 'is_available=false returns LISTING_UNAVAILABLE');

      // Closed & unapproved storefront endpoints still hide listings
      const closedRes = await httpGetJson(`http://127.0.0.1:${apiPort}/api/v1/catalogue/stores/${storeClosedId}/listings`);
      const pendingRes = await httpGetJson(`http://127.0.0.1:${apiPort}/api/v1/catalogue/stores/${storeUnapprovedId}/listings`);
      assert(closedRes.json.listings.length === 0 && closedRes.json.store.unavailable_reason === 'STORE_CLOSED', 'Closed store exposes 0 listings');
      assert(pendingRes.json.listings.length === 0 && pendingRes.json.store.unavailable_reason === 'NOT_APPROVED', 'Pending store exposes 0 listings');

      // Zero numeric quantities or private fields in ANY public response
      const globalProductsRes = await httpGetJson(`http://127.0.0.1:${apiPort}/api/v1/catalogue/products`);
      const globalDetailRes = await httpGetJson(`http://127.0.0.1:${apiPort}/api/v1/catalogue/products/${globalMilkId}`);
      const betaListingsRes = await httpGetJson(`http://127.0.0.1:${apiPort}/api/v1/catalogue/stores/${storeBetaId}/listings`);
      const serialized = JSON.stringify([storesRes.json, alphaListingsRes.json, betaListingsRes.json, globalProductsRes.json, globalDetailRes.json]);
      for (const secretField of [
        'allocated_quantity',
        'reserved_quantity',
        'available_quantity',
        'stock_quantity',
        'stock_status',
        'last_movement_at',
        'owner_phone',
        'upi_vpa'
      ]) {
        assert(!serialized.includes(secretField), `Public response leaked forbidden field "${secretField}"`);
      }
    });

    // Start Buyer Web Next.js dev server pointed at disposable API gateway
    buyerProc = startNextAppServer({
      cwd: path.join(repoRoot, 'apps/buyer-web'),
      port: buyerPort,
      apiPort
    });
    await waitForHttpReady(`${buyerBaseUrl}/`, 90000);
    browser = await launchPlaywrightBrowser();

    await runCase('10-12. Buyer Web renders Storefront statuses, variant-switched availability, cross-store comparison & mobile responsiveness', async () => {
      const ctx = await browser!.newContext({ viewport: { width: 1280, height: 900 } });
      const page = await ctx.newPage();

      // Storefront view on Alpha Kirana Hub
      await page.goto(`${buyerBaseUrl}/stores/${storeAlphaId}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.getByText('Alpha Kirana Hub').first().waitFor({ timeout: 25000 });
      await page.getByText('Available online').first().waitFor({ timeout: 10000 });

      const storefrontText = await page.locator('body').innerText();
      assert(storefrontText.includes('Available online'), 'Storefront displays Available online');
      assert(storefrontText.includes('Out of stock'), 'Storefront displays Out of stock');
      assert(storefrontText.includes('Availability not confirmed'), 'Storefront displays Availability not confirmed');
      assert(storefrontText.includes('Listing unavailable'), 'Storefront displays Listing unavailable');

      // Product detail view on 500 ml -> Available online -> Switch to 1 L -> Out of stock + Cross-store Beta Available online
      await page.goto(`${buyerBaseUrl}/stores/${storeAlphaId}/products/${alpha500Id}`, {
        waitUntil: 'domcontentloaded',
        timeout: 60000
      });
      await page.getByText('Informational Snapshot Only').waitFor({ timeout: 20000 });
      const milk500Body = await page.locator('body').innerText();
      assert(milk500Body.includes('₹38'), 'Alpha 500 ml price shown');
      assert(milk500Body.includes('Available online'), 'Alpha 500 ml shows Available online');

      // Switch variant to 1 L Bottle on the exact same page -> Alpha updates to ₹74 & Out of stock, Beta compares at ₹69 & Available online!
      await page.getByRole('button', { name: /1 L Bottle/i }).click();
      await page.getByText('₹74').first().waitFor({ timeout: 10000 });
      await page.getByText('Beta Grocers').first().waitFor({ timeout: 10000 });
      const milk1LBody = await page.locator('body').innerText();
      assert(milk1LBody.includes('Out of stock'), 'Switching variant to 1 L updates availability independently to Out of stock');
      assert(milk1LBody.includes('₹69'), 'Beta Grocers 1 L price shown in cross-store comparison');
      assert(milk1LBody.includes('Available online'), 'Beta Grocers 1 L availability shown independently as Available online');
      assert(!milk1LBody.includes('Beta Local Farm A2 Milk'), 'Same-named store-specific product excluded from global variant comparison');

      // Mobile layout check (no horizontal overflow)
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(300);
      const overflowPx = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert(overflowPx <= 2, `Buyer mobile viewport overflow: ${overflowPx}px`);

      await ctx.close();
    });
  } finally {
    if (browser) await browser.close().catch(() => {});
    await killProcessTree(buyerProc);
    for (const c of cleanups.reverse()) await c().catch(() => {});
    for (const p of pools) await p.end().catch(() => {});
    for (const name of containers) await runDocker(['rm', '-f', name]).catch(() => {});
  }

  console.log('\nPhase 2.2C Live + Browser Summary:');
  const passedCount = results.filter((r) => r.passed).length;
  console.log(`Total: ${passedCount}/${results.length} passed`);
  if (passedCount !== results.length) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal P2.2C error:', err);
  process.exit(1);
});
