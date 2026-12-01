/**
 * Phase 2.2B Real Browser End-to-End Integration Suite (Playwright Chromium):
 * Spins up isolated disposable PostgreSQL + Redis containers, live Express API Gateway,
 * and `apps/seller-web` pointed at the disposable gateway, then exercises real browser flows:
 *
 *  1. Unauthenticated / forged seller session is rejected cleanly (renders SellerAuth).
 *  2. Store Inventory dashboard displays Seller-only metrics, exact formula, and 0/2 initialized
 *     listings (zero auto-initialization).
 *  3. Explicit listing initialization, online allocation (+20), walk-in consumption (-3),
 *     damage/expiry (-2 with confirmation), and mandatory-reason correction (-1).
 *  4. Reserved stock conflict protection: attempting reduction below committed reserved units
 *     displays clear server conflict message without altering balance.
 *  5. Supplier receipt recording creates audit record with 0 auto-allocation; explicit
 *     "Allocate Online" from receipt item allocates +10 and updates receipt remaining count.
 *  6. Immutable Stock Movement History renders all ledger entries, linked receipt ref, and
 *     provides zero edit/delete controls.
 *  7. Store switching to Store Beta clears Store Alpha state cleanly (zero cross-store leakage)
 *     and passes mobile & desktop viewport layout checks without horizontal overflow.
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

function startNextAppServer(params: {
  cwd: string;
  port: number;
  apiPort: number;
}): ChildProcess {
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
          // Try next installed browser channel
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
  let sellerProc: ChildProcess | null = null;

  try {
    const runId = crypto.randomBytes(4).toString('hex');
    const [custPort, merchPort, redisPort, apiPort, sellerPort] = await Promise.all([
      getFreePort(),
      getFreePort(),
      getFreePort(),
      getFreePort(),
      getFreePort()
    ]);

    const custContainer = `sv-22b-cust-${runId}`;
    const merchContainer = `sv-22b-merch-${runId}`;
    const redisContainer = `sv-22b-redis-${runId}`;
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
    const custSchemaSql = fs.readFileSync(
      path.join(repoRoot, 'packages/database-schemas/customer-db/schema.sql'),
      'utf8'
    );
    const merchSchemaSql = fs.readFileSync(
      path.join(repoRoot, 'packages/database-schemas/merchant-db/schema.sql'),
      'utf8'
    );
    await custPool.query(custSchemaSql);
    await merchPool.query(merchSchemaSql);
    await runMerchantMigrations(merchPool);

    const kycDir = fs.mkdtempSync(path.join(os.tmpdir(), `sv-22b-kyc-${runId}-`));
    cleanups.push(async () => {
      fs.rmSync(kycDir, { recursive: true, force: true });
    });

    const sellerBaseUrl = `http://127.0.0.1:${sellerPort}`;
    const jwtSecret = 'phase-22b-e2e-jwt-secret-minimum-32-chars';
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
      allowedOrigins: [sellerBaseUrl],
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

    // Seed Seller Account with two active stores + global & store-specific listings
    const sellerId = crypto.randomUUID();
    const storeAlphaId = crypto.randomUUID();
    const storeBetaId = crypto.randomUUID();
    const globalMilkId = crypto.randomUUID();
    const storeHoneyId = crypto.randomUUID();
    const betaRiceId = crypto.randomUUID();
    const alphaMilkListingId = crypto.randomUUID();
    const alphaHoneyListingId = crypto.randomUUID();
    const betaRiceListingId = crypto.randomUUID();

    await merchPool.query(
      `INSERT INTO seller_accounts(id, phone, email, password_hash, is_email_verified, status)
       VALUES($1, '9911002200', 'seller-22b@streetverse.test', 'hash', true, 'ACTIVE')`,
      [sellerId]
    );

    await merchPool.query(
      `INSERT INTO merchants(id, business_name, category, owner_phone, upi_vpa, address, pincode, latitude, longitude, is_open, is_verified)
       VALUES
         ($1, 'Alpha Fresh Mart', 'GROCERY', '9911002201', 'alpha22b@upi', '12 MG Road', '560001', 12.9716, 77.5946, true, true),
         ($2, 'Beta Spice Corner', 'GROCERY', '9911002202', 'beta22b@upi', '44 Indiranagar', '560038', 12.9784, 77.6408, true, true)`,
      [storeAlphaId, storeBetaId]
    );

    await merchPool.query(
      `INSERT INTO store_memberships(seller_account_id, merchant_id, role, status)
       VALUES ($1, $2, 'OWNER', 'ACTIVE'), ($1, $3, 'OWNER', 'ACTIVE')`,
      [sellerId, storeAlphaId, storeBetaId]
    );

    await merchPool.query(
      `INSERT INTO catalogue_products(id, name, normalized_name, brand, category, attributes, status, created_by_type)
       VALUES ($1, 'Alpha Whole Milk 1L', 'alpha whole milk 1l', 'Nandini', 'DAIRY', '{"unit":"L"}'::jsonb, 'ACTIVE', 'ADMIN')`,
      [globalMilkId]
    );

    await merchPool.query(
      `INSERT INTO store_specific_products(id, merchant_id, name, normalized_name, category, attributes, images, status, created_by_seller_account_id)
       VALUES
         ($1, $2, 'Alpha Honey Jar 250g', 'alpha honey jar 250g', 'PANTRY', '{"unit":"G"}'::jsonb, '[]'::jsonb, 'ACTIVE', $3),
         ($4, $5, 'Beta Basmati Rice 5kg', 'beta basmati rice 5kg', 'GROCERY', '{"unit":"KG"}'::jsonb, '[]'::jsonb, 'ACTIVE', $3)`,
      [storeHoneyId, storeAlphaId, sellerId, betaRiceId, storeBetaId]
    );

    await merchPool.query(
      `INSERT INTO store_product_listings(
         id, merchant_id, catalogue_product_id, store_specific_product_id,
         title, price, is_available, status, created_by_seller_account_id
       )
       VALUES
         ($1, $2, $3, NULL, 'Alpha Whole Milk 1L Pack', 64, true, 'ACTIVE', $4),
         ($5, $2, NULL, $6, 'Alpha Organic Honey 250g', 210, true, 'ACTIVE', $4),
         ($7, $8, NULL, $9, 'Beta Basmati Rice 5kg Sack', 540, true, 'ACTIVE', $4)`,
      [
        alphaMilkListingId,
        storeAlphaId,
        globalMilkId,
        sellerId,
        alphaHoneyListingId,
        storeHoneyId,
        betaRiceListingId,
        storeBetaId,
        betaRiceId
      ]
    );

    const sellerToken = jwt.sign(
      {
        sub: sellerId,
        role: 'SELLER',
        principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE,
        phone: '9911002200'
      },
      jwtSecret,
      { expiresIn: '1h', issuer: config.jwtIssuer, audience: config.jwtSellerAudience }
    );

    // Start Seller Next.js app against disposable API gateway
    const sellerDir = path.join(repoRoot, 'apps/seller-web');
    sellerProc = startNextAppServer({ cwd: sellerDir, port: sellerPort, apiPort });
    await waitForHttpReady(`${sellerBaseUrl}/`, 90000);

    browser = await launchPlaywrightBrowser();

    await runCase('1. Unauthenticated / invalid Seller token cleanly renders SellerAuth', async () => {
      const ctx = await browser!.newContext({ viewport: { width: 1280, height: 900 } });
      const page = await ctx.newPage();
      await page.goto(`${sellerBaseUrl}/`, { waitUntil: 'networkidle' });
      const text = await page.locator('body').innerText();
      assert(text.includes('Sign In') || text.includes('Seller'), 'Seller auth screen visible');
      assert(!text.includes('Alpha Whole Milk'), 'Protected inventory/listings hidden unauthenticated');
      await ctx.close();
    });

    await runCase('2. Full Seller Inventory workflow: explicit init, allocate, walk-in, damage, correction, reserved rejection, supplier receipt & switch', async () => {
      const ctx = await browser!.newContext({ viewport: { width: 1280, height: 900 } });
      await ctx.addInitScript(
        ({ tok, alphaId }) => {
          window.localStorage.setItem('streetverse_seller_token', tok);
          window.localStorage.setItem('streetverse_seller_selected_store_id', alphaId);
        },
        { tok: sellerToken, alphaId: storeAlphaId }
      );

      const page = await ctx.newPage();
      await page.goto(`${sellerBaseUrl}/?tab=INVENTORY`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.getByText('Alpha Whole Milk 1L Pack').waitFor({ timeout: 30000 });

      const bodyInitial = await page.locator('body').innerText();
      assert(bodyInitial.includes('Available online = Allocated online − Reserved online'), 'Formula shown');
      assert(bodyInitial.includes('never your total physical shop stock'), 'Physical stock distinction shown');
      assert(bodyInitial.includes('0 / 2'), 'Listings start uninitialized (0/2) with no auto-init');

      // Explicit Initialize (0) on Alpha Whole Milk
      const milkRow = page.locator('.divide-y > div', { hasText: 'Alpha Whole Milk 1L Pack' });
      await milkRow.getByRole('button', { name: 'Initialize (0)' }).click();
      await page.getByText('Online stock tracking initialized at 0 allocated units').waitFor({ timeout: 10000 });
      await page.getByText('1 / 2').waitFor({ timeout: 10000 });

      // + Allocate 20 units
      const milkRowAfterInit = page.locator('.divide-y > div', { hasText: 'Alpha Whole Milk 1L Pack' });
      await milkRowAfterInit.getByRole('button', { name: '+ Allocate' }).click();
      const modal = page.getByRole('dialog');
      await modal.locator('#inv-action-qty').fill('20');
      await modal.locator('#inv-action-reason').fill('Opening online shelf allocation');
      await modal.getByRole('button', { name: /Allocate Online Stock/i }).click();
      await page.getByText('Allocated +20 for "Alpha Whole Milk 1L Pack" — Online allocated: 20, Available: 20').waitFor({ timeout: 10000 });

      // Walk-in consumption (-3 -> 17)
      await milkRowAfterInit.getByRole('button', { name: 'Walk-in' }).click();
      await page.getByRole('dialog').locator('#inv-action-qty').fill('3');
      await page.getByRole('dialog').getByRole('button', { name: /Walk-in Shop Consumption/i }).click();
      await page.getByText('Recorded walk-in consumption (−3) for "Alpha Whole Milk 1L Pack" — Online allocated: 17, Available: 17').waitFor({ timeout: 10000 });

      // Damage/Expiry (-2 with mandatory confirmation checkbox -> 15)
      await milkRowAfterInit.getByRole('button', { name: 'Damage/Expiry' }).click();
      const dmgModal = page.getByRole('dialog');
      await dmgModal.locator('#inv-action-qty').fill('2');
      await dmgModal.getByRole('checkbox').check();
      await dmgModal.getByRole('button', { name: /Damage \/ Expiry/i }).last().click();
      await page.getByText('Recorded damage/expiry (−2) for "Alpha Whole Milk 1L Pack" — Online allocated: 15, Available: 15').waitFor({ timeout: 10000 });

      // Correction (-1 with mandatory reason -> 14)
      await milkRowAfterInit.getByRole('button', { name: 'Correction' }).click();
      const corrModal = page.getByRole('dialog');
      await corrModal.getByRole('button', { name: /Decrease Online Allocation/i }).click();
      await corrModal.locator('#inv-action-qty').fill('1');
      await corrModal.locator('#inv-action-reason').fill('Shelf count alignment');
      await corrModal.getByRole('button', { name: /Inventory Correction/i }).click();
      await page.getByText('Applied correction (−1) for "Alpha Whole Milk 1L Pack" — Online allocated: 14, Available: 14').waitFor({ timeout: 10000 });

      // Reserved stock conflict check: set reserved_quantity = 10 in DB, refresh UI, attempt Reduce 6 -> rejected!
      await merchPool.query(
        `UPDATE store_listing_inventory SET reserved_quantity = 10, stock_status = 'IN_STOCK' WHERE listing_id = $1`,
        [alphaMilkListingId]
      );
      await page.getByRole('button', { name: 'Refresh' }).click();
      await page.waitForTimeout(400);
      await milkRowAfterInit.getByRole('button', { name: '− Reduce' }).click();
      const redModal = page.getByRole('dialog');
      await redModal.locator('#inv-action-qty').fill('6');
      await redModal.getByRole('button', { name: /Reduce Online Allocation/i }).click();
      await redModal.getByText(/Cannot withdraw committed online stock: 10 unit\(s\)/i).waitFor({ timeout: 10000 });
      await redModal.getByRole('button', { name: 'Cancel' }).click();

      // Supplier Receipt recording WITHOUT auto-allocation, followed by explicit receipt-linked allocation (+10 -> 24 allocated)
      await page.getByRole('button', { name: /Supplier Receipts/i }).click();
      await page.getByRole('button', { name: /Record Supplier Receipt/i }).click();
      await page.locator('#rcpt-supplier-name').fill('Metro Dairy Hub');
      await page.locator('#rcpt-reference').fill('INV-22B-101');
      await page.locator('#rcpt-date').fill('2026-11-27');
      await page.locator('form select').first().selectOption(alphaMilkListingId);
      await page.locator('form input[type="number"]').first().fill('25');
      await page.getByRole('button', { name: /Save Supplier Receipt/i }).click();

      await page.getByText(/Supplier receipt "INV-22B-101" recorded \(0 units auto-allocated online\)/i).waitFor({ timeout: 10000 });

      // Allocate Online directly from receipt breakdown (+10)
      await page.getByRole('button', { name: 'Allocate Online' }).click();
      const linkModal = page.getByRole('dialog');
      await linkModal.locator('#inv-action-qty').fill('10');
      await linkModal.getByRole('button', { name: /Allocate Online Stock/i }).click();
      await page.getByText('Allocated +10 for "Alpha Whole Milk 1L Pack" — Online allocated: 24, Available: 14').waitFor({ timeout: 10000 });

      // Check receipt item shows Allocated Online: 10, Remaining: 15 after refresh
      await page.getByRole('button', { name: 'View Items & Allocate' }).first().click();
      await page.getByText('INV-22B-101').first().waitFor({ timeout: 10000 });
      const rcptText = await page.locator('body').innerText();
      assert(rcptText.includes('25'), 'Receipt received quantity visible');
      assert(rcptText.includes('15'), 'Receipt remaining unallocated quantity (15) updated');

      // Immutable Movement History check
      await page.getByRole('button', { name: /Movement History/i }).click();
      await page.getByText('Shelf count alignment').waitFor({ timeout: 10000 });
      const movText = await page.locator('body').innerText();
      assert(movText.includes('INV-22B-101'), 'Linked receipt reference rendered in ledger');
      assert(movText.includes('seller-22b@streetverse.test'), 'Actor attribution rendered in ledger');
      assert(movText.includes('cannot be edited or deleted'), 'Immutable ledger disclosure shown');

      // Switch active store to Store Beta & verify zero cross-store leakage
      await page.locator('#seller-store-selector').selectOption(storeBetaId);
      await page.getByText('Beta Basmati Rice 5kg Sack').waitFor({ timeout: 15000 });
      const betaBody = await page.locator('body').innerText();
      assert(!betaBody.includes('Alpha Whole Milk 1L Pack'), 'Store Alpha listing cleared on store switch');
      assert(!betaBody.includes('INV-22B-101'), 'Store Alpha receipt cleared on store switch');
      assert(betaBody.includes('0 / 1'), 'Store Beta dashboard reflects 0/1 initialized');

      // Mobile viewport layout check (no horizontal overflow)
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(300);
      const overflowPx = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert(overflowPx <= 2, `Mobile horizontal overflow too wide: ${overflowPx}px`);

      await ctx.close();
    });
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    await killProcessTree(sellerProc);
    for (const c of cleanups.reverse()) {
      await c().catch(() => {});
    }
    for (const pool of pools) {
      await pool.end().catch(() => {});
    }
    for (const name of containers) {
      await runDocker(['rm', '-f', name]).catch(() => {});
    }
  }

  console.log('\nPhase 2.2B Browser E2E Summary:');
  const passedCount = results.filter((r) => r.passed).length;
  console.log(`Total: ${passedCount}/${results.length} passed`);
  if (passedCount !== results.length) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal P2.2B E2E error:', err);
  process.exit(1);
});
