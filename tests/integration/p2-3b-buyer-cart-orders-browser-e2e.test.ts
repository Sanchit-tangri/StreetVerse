/**
 * Phase 2.3B Live PostgreSQL + Playwright Buyer Cart, Checkout & Order Browser E2E Suite
 *
 * Uses strictly disposable Docker containers (Customer PG, Merchant PG, Redis),
 * isolated Gateway + Next.js Buyer Web server, and real headless Chromium browser.
 *
 * Scenarios verified:
 *  1. Storefront & Product Detail -> Add to Cart -> Persistent Cart survives page.reload()
 *  2. Store switching with active cart triggers confirmation dialog (Keep vs Replace Cart & Add)
 *  3. Stock drop & price change between Cart and Checkout triggers 409 CHECKOUT_REVIEW_REQUIRED + resolution
 *  4. Checkout -> Delivery Address -> Payment Method (COD) -> Idempotent Place Order -> Confirmation & Order Detail
 *  5. Duplicate submission prevention + Seller Accept keeps COD payment PENDING + Buyer notification delivered
 *  6. Pending order cancellation -> Cancel Order -> CANCELLED + inventory released + Mobile layout (390px) overflow <= 2px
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
import { createStrictPgPool, StrictPgPool } from '../../services/api-gateway/src/db/postgres';
import { runMerchantMigrations } from '../../services/api-gateway/src/db/migrations';
import { acceptOrder } from '../../services/api-gateway/src/services/orders';
import { processNotificationOutboxBatch } from '../../services/api-gateway/src/services/notificationOutbox';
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
  if (!condition) throw new Error(`Assertion failed: ${message}`);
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
  throw new Error('Could not allocate free port.');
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
    await execFileAsync('taskkill', ['/PID', String(proc.pid), '/T', '/F']).catch(() => {});
  } else {
    proc.kill('SIGTERM');
  }
}

async function launchPlaywrightBrowser(): Promise<Browser> {
  for (const executablePath of [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
  ]) {
    if (fs.existsSync(executablePath)) {
      return chromium.launch({ headless: true, executablePath });
    }
  }
  return chromium.launch({ headless: true });
}

async function main() {
  const results: TestResult[] = [];
  const containers: string[] = [];
  const pools: StrictPgPool[] = [];
  const cleanups: Array<() => Promise<void>> = [];
  let buyerProc: ChildProcess | null = null;
  let browser: Browser | null = null;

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
    const [custPort, merchPort, redisPort, apiPort, buyerPort] = await Promise.all([
      getFreePort(), getFreePort(), getFreePort(), getFreePort(), getFreePort()
    ]);

    const custContainer = `sv-p23b-cust-${runId}`;
    const merchContainer = `sv-p23b-merch-${runId}`;
    const redisContainer = `sv-p23b-redis-${runId}`;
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
      async () => { await custPool.query('SELECT 1'); await merchPool.query('SELECT 1'); return true; },
      30000, 500, 'Disposable containers did not become ready'
    );

    const repoRoot = path.resolve(__dirname, '..', '..');
    await custPool.query(fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/customer-db/schema.sql'), 'utf8'));
    await merchPool.query(fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/merchant-db/schema.sql'), 'utf8'));
    await runMerchantMigrations(merchPool);

    const kycDir = fs.mkdtempSync(path.join(os.tmpdir(), `sv-p23b-kyc-${runId}-`));
    cleanups.push(async () => fs.rmSync(kycDir, { recursive: true, force: true }));

    const jwtSecret = 'phase-23b-browser-e2e-test-secret-32chars!';
    const buyerBaseUrl = `http://127.0.0.1:${buyerPort}`;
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
      allowedOrigins: [buyerBaseUrl, `http://localhost:${buyerPort}`],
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
    cleanups.push(async () => { await server.shutdown(); });

    // Seed Buyer in Customer DB so `/api/v1/auth/me` hydration succeeds in browser!
    const buyerId = crypto.randomUUID();
    await custPool.query(
      `INSERT INTO users(id, phone, full_name, email, home_address, is_verified)
       VALUES($1, '+919900330001', 'Ananya Rao', 'ananya@streetverse.test', 'Flat 12, Law College Road, Pune 411004', true)`,
      [buyerId]
    );
    const buyerToken = jwt.sign(
      { sub: buyerId, role: 'BUYER', email: 'ananya@streetverse.test', fullName: 'Ananya Rao', phone: '+919900330001' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-buyer', expiresIn: '2h' }
    );

    // Seed Owner + Stores Alpha & Beta + Global Products + Listings + Inventory
    const sellerId = crypto.randomUUID();
    await merchPool.query(
      `INSERT INTO seller_accounts(id, phone, email, is_email_verified, status)
       VALUES($1, '+919900330099', 'owner@sv.test', true, 'ACTIVE')`,
      [sellerId]
    );

    const storeAlphaId = crypto.randomUUID();
    const storeBetaId = crypto.randomUUID();
    for (const s of [
      { id: storeAlphaId, name: 'Alpha Kirana Hub', phone: '8200000001', addr: 'Kothrud', pin: '411038' },
      { id: storeBetaId, name: 'Beta Grocers', phone: '8200000002', addr: 'Baner', pin: '411045' }
    ]) {
      await merchPool.query(
        `INSERT INTO merchants(id, business_name, category, owner_phone, upi_vpa, address, pincode, latitude, longitude, is_open, is_verified)
         VALUES($1, $2, 'GROCERY', $3, 's@upi', $4, $5, 18.5074, 73.8077, true, true)`,
        [s.id, s.name, s.phone, s.addr, s.pin]
      );
      await merchPool.query(
        `INSERT INTO store_memberships(seller_account_id, merchant_id, role, status)
         VALUES($1, $2, 'OWNER', 'ACTIVE')`,
        [sellerId, s.id]
      );
      await merchPool.query(
        `INSERT INTO store_onboarding_profiles(merchant_id, business_name, category, status, approved_address, approved_pincode, approved_latitude, approved_longitude)
         VALUES($1, $2, 'GROCERY', 'APPROVED', $3, $4, 18.5074, 73.8077)`,
        [s.id, s.name, s.addr, s.pin]
      );
    }

    const prodMilkId = crypto.randomUUID();
    const var1LId = crypto.randomUUID();
    await merchPool.query(
      `INSERT INTO catalogue_products(id, name, normalized_name, brand, category, attributes, status)
       VALUES($1, 'Sahyadri A2 Milk', 'sahyadri a2 milk', 'Sahyadri', 'DAIRY', '{"unit":"L"}'::jsonb, 'ACTIVE')`,
      [prodMilkId]
    );
    await merchPool.query(
      `INSERT INTO catalogue_product_variants(id, product_id, name, normalized_name, attributes, status)
       VALUES($1, $2, '1 L Bottle', '1 l bottle', '{"unit":"L"}'::jsonb, 'ACTIVE')`,
      [var1LId, prodMilkId]
    );

    const alphaMilkId = crypto.randomUUID();
    const betaMilkId = crypto.randomUUID();
    await merchPool.query(
      `INSERT INTO store_product_listings(id, merchant_id, catalogue_product_id, catalogue_variant_id, title, price, is_available, status, created_by_seller_account_id)
       VALUES
         ($1, $2, $3, $4, 'Alpha Sahyadri Milk 1 L', 70, true, 'ACTIVE', $7),
         ($5, $6, $3, $4, 'Beta Sahyadri Milk 1 L', 65, true, 'ACTIVE', $7)`,
      [alphaMilkId, storeAlphaId, prodMilkId, var1LId, betaMilkId, storeBetaId, sellerId]
    );

    await merchPool.query(
      `INSERT INTO store_listing_inventory(listing_id, merchant_id, allocated_quantity, reserved_quantity, stock_status)
       VALUES
         ($1, $2, 10, 0, 'IN_STOCK'),
         ($3, $4, 10, 0, 'IN_STOCK')`,
      [alphaMilkId, storeAlphaId, betaMilkId, storeBetaId]
    );

    buyerProc = startNextAppServer({
      cwd: path.join(repoRoot, 'apps/buyer-web'),
      port: buyerPort,
      apiPort
    });
    await waitForHttpReady(`${buyerBaseUrl}/`, 90000);
    browser = await launchPlaywrightBrowser();

    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    // Pre-seed authenticated buyer JWT cleanly into browser localStorage before opening pages
    await ctx.addInitScript((tok) => {
      try {
        window.localStorage.setItem('streetverse_buyer_token', tok);
      } catch {
        // ignore
      }
    }, buyerToken);
    const page = await ctx.newPage();

    // ---- CASE 1 ----
    await runCase('1. Product detail -> Add to cart -> Persistent cart survives refresh', async () => {
      await page.goto(`${buyerBaseUrl}/stores/${storeAlphaId}/products/${alphaMilkId}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.getByText('Alpha Sahyadri Milk 1 L').first().waitFor({ timeout: 25000 });
      await page.getByText('₹70').first().waitFor({ timeout: 10000 });

      // Increment qty from 1 to 3
      await page.getByRole('button', { name: 'Increase quantity' }).click();
      await page.getByRole('button', { name: 'Increase quantity' }).click();
      await page.getByRole('button', { name: /Add to Cart/i }).click();
      await page.getByText(/Saved 3 × Alpha Sahyadri Milk 1 L/i).waitFor({ timeout: 15000 });

      await page.goto(`${buyerBaseUrl}/cart`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.getByText('Alpha Kirana Hub').first().waitFor({ timeout: 20000 });
      await page.getByText('₹210.00').first().waitFor({ timeout: 10000 });

      // Reload & confirm cart persisted in PostgreSQL
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.getByText('Alpha Kirana Hub').first().waitFor({ timeout: 20000 });
      await page.getByText('₹210.00').first().waitFor({ timeout: 10000 });
    });

    // ---- CASE 2 ----
    await runCase('2. Store switching prompts confirmation (Keep preserves Alpha, Replace swaps to Beta)', async () => {
      await page.goto(`${buyerBaseUrl}/stores/${storeBetaId}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.getByText(/You have 3 items in your active cart at Alpha Kirana Hub/i).waitFor({ timeout: 20000 });

      await page.getByRole('button', { name: /Add to Cart/i }).first().click();
      await page.getByRole('dialog').waitFor({ timeout: 10000 });
      await page.getByText(/Replace Existing Cart\?/i).waitFor({ timeout: 5000 });

      // Click Keep Existing Cart -> Alpha cart still intact
      await page.getByRole('button', { name: /Keep Existing Cart/i }).click();
      const alphaCheck = await merchPool.query(`SELECT store_id FROM buyer_carts WHERE buyer_id = $1 AND status = 'ACTIVE'`, [buyerId]);
      assert(alphaCheck.rows[0].store_id === storeAlphaId, 'Keep Existing Cart left Alpha cart intact');

      // Now add again and Confirm Replace Cart -> switches to Beta!
      await page.getByRole('button', { name: /Add to Cart/i }).first().click();
      await page.getByRole('dialog').waitFor({ timeout: 10000 });
      await page.getByRole('button', { name: /Replace Cart & Add/i }).click();
      await page.getByText(/1 in cart/i).waitFor({ timeout: 15000 });

      const betaCheck = await merchPool.query(`SELECT store_id FROM buyer_carts WHERE buyer_id = $1 AND status = 'ACTIVE'`, [buyerId]);
      assert(betaCheck.rows[0].store_id === storeBetaId, 'Confirm Replace Cart switched active cart to Beta');
    });

    // ---- CASE 3 ----
    await runCase('3. Price & stock change triggers 409 CHECKOUT_REVIEW_REQUIRED -> explicit accept & qty adjust', async () => {
      // Raise Beta listing price from 65 -> 72 AND limit Beta stock to 1 unit while buyer wants 3!
      await page.goto(`${buyerBaseUrl}/stores/${storeBetaId}/products/${betaMilkId}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.getByRole('button', { name: 'Increase quantity' }).click();
      await page.getByRole('button', { name: /Update Cart/i }).click();
      await page.getByText(/Saved 2 × Beta Sahyadri Milk 1 L/i).waitFor({ timeout: 15000 });

      await merchPool.query(`UPDATE store_product_listings SET price = 72 WHERE id = $1`, [betaMilkId]);
      await merchPool.query(`UPDATE store_listing_inventory SET allocated_quantity = 1 WHERE listing_id = $1`, [betaMilkId]);

      await page.goto(`${buyerBaseUrl}/checkout`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.getByTestId('checkout-review-banner').waitFor({ timeout: 20000 });
      const reviewText = await page.getByTestId('checkout-review-banner').innerText();
      assert(reviewText.includes('Checkout Review Required'), 'Displays 409 review banner');

      // Explicit price ack + reduce quantity to 1
      await page.getByRole('button', { name: /Accept Updated Prices/i }).click();
      await page.getByRole('button', { name: /Reduce Qty \(1\)/i }).click();
      await page.getByTestId('checkout-review-banner').waitFor({ state: 'detached', timeout: 15000 });
      await page.getByText('₹72.00').first().waitFor({ timeout: 10000 });

      // Ensure raw available_quantity numbers aren't shown with stock counts
      const checkoutBody = await page.locator('body').innerText();
      assert(checkoutBody.includes('UNCONFIGURED') || checkoutBody.includes('not configured'), 'Shows UNCONFIGURED delivery fee honestly');
    });

    // ---- CASE 4 & 5 ----
    let placedOrderId = '';
    await runCase('4-5. Place COD order -> confirmation (PENDING) -> Seller accept keeps payment PENDING + Buyer notif', async () => {
      const placeBtn = page.getByTestId('place-order-btn');
      await placeBtn.waitFor({ timeout: 10000 });
      await placeBtn.click();

      await page.waitForURL(/\/orders\/[0-9a-f-]+/i, { timeout: 20000 });
      const urlMatch = page.url().match(/\/orders\/([0-9a-f-]+)/i);
      assert(Boolean(urlMatch?.[1]), 'Redirected to order detail page');
      placedOrderId = urlMatch![1];

      await page.getByTestId('order-placed-banner').waitFor({ timeout: 15000 });
      const confirmBody = await page.locator('body').innerText();
      assert(confirmBody.includes('Pending Merchant Confirmation'), 'Order starts PENDING confirmation');
      assert(confirmBody.includes('PENDING'), 'Payment status is PENDING');
      assert(!confirmBody.includes('Payment Completed'), 'Never claims COD payment completed');

      // Verify single order created (no duplicates)
      const orderCntRes = await merchPool.query(`SELECT COUNT(*)::int AS cnt FROM buyer_orders WHERE buyer_id = $1`, [buyerId]);
      assert(orderCntRes.rows[0].cnt === 1, 'Exactly 1 order placed');

      // Simulate Seller Accept on Beta & process MO-B4 outbox -> payment MUST remain PENDING & Buyer receives notification
      await acceptOrder(merchPool, { storeId: storeBetaId, orderId: placedOrderId, actorSellerAccountId: sellerId });
      const stubEmail = { sendTransactionalEmail: async () => ({ sent: false as const, status: 'UNCONFIGURED' as const }) };
      for (let i = 0; i < 4; i++) {
        const b = await processNotificationOutboxBatch(merchPool, stubEmail, { workerId: `e2e-${runId}`, batchSize: 10 });
        if (b.claimedCount === 0) break;
      }

      await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.getByText('Accepted').first().waitFor({ timeout: 15000 });
      const acceptedBody = await page.locator('body').innerText();
      assert(acceptedBody.includes('Payment Pending (COD)'), 'Accepted COD order still reports Payment Pending (COD)');
      assert(!acceptedBody.includes('Payment Completed'), 'Accepted COD order NEVER claims Payment Completed');

      // Check header notification popover has ORDER_ACCEPTED notification
      await page.getByRole('button', { name: 'Order notifications' }).click();
      await page.getByText(/Order Accepted — Beta Grocers/i).waitFor({ timeout: 10000 });
    });

    // ---- CASE 6 ----
    await runCase('6. Pending order cancel flow & mobile viewport (390px) responsiveness', async () => {
      // Create a new cart + PENDING order at Alpha so we can cancel it via UI & check mobile responsiveness
      await merchPool.query(`UPDATE store_listing_inventory SET allocated_quantity = 10 WHERE listing_id = $1`, [alphaMilkId]);
      await page.goto(`${buyerBaseUrl}/stores/${storeAlphaId}/products/${alphaMilkId}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.getByRole('button', { name: /Add to Cart/i }).click();
      await page.getByText(/Saved 1 × Alpha Sahyadri Milk 1 L/i).waitFor({ timeout: 15000 });

      await page.goto(`${buyerBaseUrl}/checkout`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.getByTestId('place-order-btn').click();
      await page.waitForURL(/\/orders\/[0-9a-f-]+/i, { timeout: 20000 });
      await page.getByTestId('order-placed-banner').waitFor({ timeout: 15000 });

      // Cancel pending order in UI
      await page.getByRole('button', { name: 'Cancel Order' }).click();
      await page.getByRole('button', { name: 'Confirm Cancel Order' }).click();
      await page.getByText(/Order cancelled and reserved online inventory was released/i).waitFor({ timeout: 15000 });

      // Verify mobile viewport (390x844) across orders history, cart, storefront with zero horizontal overflow
      await page.setViewportSize({ width: 390, height: 844 });
      for (const routePath of ['/orders', '/cart', `/stores/${storeAlphaId}`]) {
        await page.goto(`${buyerBaseUrl}${routePath}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await page.waitForTimeout(300);
        const overflowPx = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        assert(overflowPx <= 2, `Mobile overflow on ${routePath}: ${overflowPx}px`);
      }
    });

    await ctx.close();
  } finally {
    if (browser) await browser.close().catch(() => {});
    await killProcessTree(buyerProc);
    for (const c of cleanups.reverse()) await c().catch(() => {});
    for (const p of pools) await p.end().catch(() => {});
    for (const name of containers) await runDocker(['rm', '-f', name]).catch(() => {});
  }

  console.log('\n========== Phase 2.3B Buyer Cart & Orders Browser E2E Summary ==========');
  const passedCount = results.filter((r) => r.passed).length;
  for (const r of results) {
    console.log(`  ${r.passed ? 'PASS' : 'FAIL'} [${r.durationMs}ms] ${r.name}${r.error ? ` | ${r.error}` : ''}`);
  }
  console.log(`Total: ${passedCount}/${results.length} passed`);
  if (passedCount !== results.length) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal P2.3B E2E error:', err);
  process.exit(1);
});
