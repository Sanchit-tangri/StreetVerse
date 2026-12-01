/**
 * Phase 2.3C Live PostgreSQL + Playwright Seller Order Management Browser E2E Suite
 *
 * Uses strictly disposable Docker containers (Customer PG, Merchant PG, Redis),
 * isolated Gateway + real Next.js Seller Web + real Next.js Buyer Web servers,
 * and headless Chromium browser.
 *
 * Scenarios verified:
 *  1. Buyer places COD order -> Seller sees ORDER_PLACED + Owner inbox ORDER_PLACED -> Seller accepts
 *     -> Reservation remains RESERVED, COD payment stays PENDING, Buyer sees ORDER_ACCEPTED notification.
 *  2. Buyer places 2nd COD order -> Empty rejection reason blocked -> Seller rejects with reason
 *     -> Status REJECTED (MERCHANT_REJECTED), reservation RELEASED, online stock restored, Buyer sees ORDER_REJECTED notification.
 *  3. Concurrent Buyer cancellation + Seller accept -> 409 conflict handled gracefully with server refresh & no inconsistent state.
 *  4. Cross-store isolation, store switching (Alpha <-> Beta clears stale orders), and unauthorized Staff ORDER_MANAGE guard.
 *  5. Mobile viewport responsiveness (390x844) on Seller Store Orders list & detail panel (scrollWidth <= innerWidth + 2).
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

async function httpRequest(params: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<{ statusCode: number; json: any }> {
  const rawBody = params.body !== undefined ? JSON.stringify(params.body) : undefined;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: params.port,
        path: params.path,
        method: params.method,
        headers: {
          ...(rawBody ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(rawBody).toString() } : {}),
          ...(params.headers || {})
        }
      },
      (res) => {
        let chunks = '';
        res.on('data', (d) => (chunks += d));
        res.on('end', () => {
          let parsed: any = null;
          try {
            parsed = chunks ? JSON.parse(chunks) : null;
          } catch {
            parsed = { raw: chunks };
          }
          resolve({ statusCode: res.statusCode || 0, json: parsed });
        });
      }
    );
    req.on('error', reject);
    if (rawBody) req.write(rawBody);
    req.end();
  });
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
  let sellerProc: ChildProcess | null = null;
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
    const [custPort, merchPort, redisPort, apiPort, buyerPort, sellerPort] = await Promise.all([
      getFreePort(), getFreePort(), getFreePort(), getFreePort(), getFreePort(), getFreePort()
    ]);

    const custContainer = `sv-p23c-cust-${runId}`;
    const merchContainer = `sv-p23c-merch-${runId}`;
    const redisContainer = `sv-p23c-redis-${runId}`;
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

    const kycDir = fs.mkdtempSync(path.join(os.tmpdir(), `sv-p23c-kyc-${runId}-`));
    cleanups.push(async () => fs.rmSync(kycDir, { recursive: true, force: true }));

    const jwtSecret = 'phase-23c-browser-e2e-test-secret-32chars!';
    const buyerBaseUrl = `http://127.0.0.1:${buyerPort}`;
    const sellerBaseUrl = `http://127.0.0.1:${sellerPort}`;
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
      jwtExpiresIn: '2h',
      allowedOrigins: [buyerBaseUrl, sellerBaseUrl, `http://localhost:${buyerPort}`, `http://localhost:${sellerPort}`],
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

    const stubEmail = { sendTransactionalEmail: async () => ({ sent: false as const, status: 'UNCONFIGURED' as const }) };

    // Seed Buyer
    const buyerId = crypto.randomUUID();
    await custPool.query(
      `INSERT INTO users(id, phone, full_name, email, home_address, is_verified)
       VALUES($1, '+919900440001', 'Rohan Kulkarni', 'rohan@streetverse.test', 'Flat 8B, Bhandarkar Road, Pune 411004', true)`,
      [buyerId]
    );
    const buyerToken = jwt.sign(
      { sub: buyerId, role: 'BUYER', email: 'rohan@streetverse.test', fullName: 'Rohan Kulkarni', phone: '+919900440001' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-buyer', expiresIn: '2h' }
    );

    // Seed Multi-Store Owner + Active Staff (has ORDER_MANAGE) + Suspended Staff + Isolated Beta Owner
    const ownerAlphaId = crypto.randomUUID();
    const activeStaffId = crypto.randomUUID();
    const suspendedStaffId = crypto.randomUUID();
    const isolatedBetaOwnerId = crypto.randomUUID();

    await merchPool.query(
      `INSERT INTO seller_accounts(id, phone, email, is_email_verified, status)
       VALUES
         ($1, '+919900440010', 'alpha.owner@sv.test', true, 'ACTIVE'),
         ($2, '+919900440011', 'staff.alpha@sv.test', true, 'ACTIVE'),
         ($3, '+919900440012', 'beta.only@sv.test', true, 'ACTIVE'),
         ($4, '+919900440013', 'staff.suspended@sv.test', true, 'ACTIVE')`,
      [ownerAlphaId, activeStaffId, isolatedBetaOwnerId, suspendedStaffId]
    );

    const ownerAlphaToken = jwt.sign(
      { sub: ownerAlphaId, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE, email: 'alpha.owner@sv.test', phone: '+919900440010' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-seller', expiresIn: '2h' }
    );
    const activeStaffToken = jwt.sign(
      { sub: activeStaffId, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE, email: 'staff.alpha@sv.test', phone: '+919900440011' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-seller', expiresIn: '2h' }
    );
    const suspendedStaffToken = jwt.sign(
      { sub: suspendedStaffId, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE, email: 'staff.suspended@sv.test', phone: '+919900440013' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-seller', expiresIn: '2h' }
    );
    const isolatedBetaToken = jwt.sign(
      { sub: isolatedBetaOwnerId, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE, email: 'beta.only@sv.test', phone: '+919900440012' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-seller', expiresIn: '2h' }
    );

    const storeAlphaId = crypto.randomUUID();
    const storeBetaId = crypto.randomUUID();
    for (const s of [
      { id: storeAlphaId, name: 'Alpha Kirana Hub', phone: '8300000001', addr: 'Kothrud', pin: '411038', ownerId: ownerAlphaId },
      { id: storeBetaId, name: 'Beta Grocers', phone: '8300000002', addr: 'Baner', pin: '411045', ownerId: ownerAlphaId }
    ]) {
      await merchPool.query(
        `INSERT INTO merchants(id, business_name, category, owner_phone, upi_vpa, address, pincode, latitude, longitude, is_open, is_verified)
         VALUES($1, $2, 'GROCERY', $3, 'store@upi', $4, $5, 18.5074, 73.8077, true, true)`,
        [s.id, s.name, s.phone, s.addr, s.pin]
      );
      await merchPool.query(
        `INSERT INTO store_memberships(seller_account_id, merchant_id, role, status)
         VALUES($1, $2, 'OWNER', 'ACTIVE')`,
        [s.ownerId, s.id]
      );
      await merchPool.query(
        `INSERT INTO store_onboarding_profiles(merchant_id, business_name, category, status, approved_address, approved_pincode, approved_latitude, approved_longitude)
         VALUES($1, $2, 'GROCERY', 'APPROVED', $3, $4, 18.5074, 73.8077)`,
        [s.id, s.name, s.addr, s.pin]
      );
    }

    // Add active STAFF (authorized with ORDER_MANAGE for Alpha) and suspended STAFF
    await merchPool.query(
      `INSERT INTO store_memberships(seller_account_id, merchant_id, role, status)
       VALUES
         ($1, $3, 'STAFF', 'ACTIVE'),
         ($2, $3, 'STAFF', 'SUSPENDED')`,
      [activeStaffId, suspendedStaffId, storeAlphaId]
    );
    // Add isolated Beta Owner to Store Beta only
    await merchPool.query(
      `INSERT INTO store_memberships(seller_account_id, merchant_id, role, status)
       VALUES($1, $2, 'OWNER', 'ACTIVE')`,
      [isolatedBetaOwnerId, storeBetaId]
    );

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
      [alphaMilkId, storeAlphaId, prodMilkId, var1LId, betaMilkId, storeBetaId, ownerAlphaId]
    );
    await merchPool.query(
      `INSERT INTO store_listing_inventory(listing_id, merchant_id, allocated_quantity, reserved_quantity, stock_status)
       VALUES
         ($1, $2, 12, 0, 'IN_STOCK'),
         ($3, $4, 10, 0, 'IN_STOCK')`,
      [alphaMilkId, storeAlphaId, betaMilkId, storeBetaId]
    );

    buyerProc = startNextAppServer({ cwd: path.join(repoRoot, 'apps/buyer-web'), port: buyerPort, apiPort });
    sellerProc = startNextAppServer({ cwd: path.join(repoRoot, 'apps/seller-web'), port: sellerPort, apiPort });
    await Promise.all([waitForHttpReady(`${buyerBaseUrl}/`, 90000), waitForHttpReady(`${sellerBaseUrl}/`, 90000)]);

    browser = await launchPlaywrightBrowser();

    const buyerCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await buyerCtx.addInitScript((tok) => {
      try { window.localStorage.setItem('streetverse_buyer_token', tok); } catch { /* noop */ }
    }, buyerToken);

    const sellerCtx = await browser.newContext({ viewport: { width: 1320, height: 920 } });
    await sellerCtx.addInitScript(({ tok, storeId }) => {
      try {
        window.localStorage.setItem('streetverse_seller_token', tok);
        window.localStorage.setItem('streetverse_seller_selected_store_id', storeId);
      } catch { /* noop */ }
    }, { tok: ownerAlphaToken, storeId: storeAlphaId });

    const buyerPage = await buyerCtx.newPage();
    const sellerPage = await sellerCtx.newPage();

    let order1Id = '';
    let order2Id = '';
    let order3Id = '';

    // -----------------------------------------------------------------------
    // Case 1: Buyer places order -> Seller sees in Store Orders -> Seller accepts
    // -> Reservation remains RESERVED, COD payment PENDING, Buyer gets ORDER_ACCEPTED notif
    // -----------------------------------------------------------------------
    await runCase('1. Buyer places COD order -> Seller inspects & accepts -> reservation HELD & Buyer notified', async () => {
      await buyerPage.goto(`${buyerBaseUrl}/stores/${storeAlphaId}/products/${alphaMilkId}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await buyerPage.getByText('Alpha Sahyadri Milk 1 L').first().waitFor({ timeout: 25000 });
      await buyerPage.getByRole('button', { name: 'Increase quantity' }).click(); // qty = 2 (₹140)
      await buyerPage.getByRole('button', { name: /Add to Cart/i }).click();
      await buyerPage.getByRole('link', { name: /View Cart|Go to Cart/i }).first().waitFor({ timeout: 10000 });

      await buyerPage.goto(`${buyerBaseUrl}/checkout`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await buyerPage.getByTestId('place-order-btn').waitFor({ timeout: 20000 });
      await buyerPage.getByTestId('place-order-btn').click();
      await buyerPage.waitForURL(/\/orders\/[0-9a-f-]+/i, { timeout: 20000 });
      const m1 = buyerPage.url().match(/\/orders\/([0-9a-f-]+)/i);
      order1Id = m1?.[1] || '';
      assert(Boolean(order1Id), 'Captured order1Id from URL');

      // Deliver ORDER_PLACED outbox notification for Owner inbox
      await processNotificationOutboxBatch(merchPool, stubEmail, { batchSize: 20 });

      // Seller opens Notification Center & uses "Open Orders" deep link
      await sellerPage.goto(`${sellerBaseUrl}/?tab=NOTIFICATIONS`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await sellerPage.getByText('New Order Received').first().waitFor({ timeout: 20000 });
      await sellerPage.getByRole('button', { name: 'Open Orders' }).first().click();

      await sellerPage.getByText('Store Order Management').first().waitFor({ timeout: 15000 });
      await sellerPage.getByTestId(`seller-order-card-${order1Id}`).waitFor({ timeout: 15000 });
      await sellerPage.getByTestId(`seller-order-card-${order1Id}`).getByRole('button', { name: /Inspect Details/i }).click();

      await sellerPage.getByText('Flat 8B, Bhandarkar Road, Pune 411004').first().waitFor({ timeout: 10000 });
      await sellerPage.getByText('UNCONFIGURED (Not calculated in platform)').first().waitFor({ timeout: 10000 });
      await sellerPage.getByText(/Online Stock Reserved/i).first().waitFor({ timeout: 10000 });

      // Verify private Buyer email is NOT shown in Seller detail panel
      const sellerBodyBefore = await sellerPage.locator('body').innerText();
      assert(!sellerBodyBefore.includes('rohan@streetverse.test'), 'Seller detail must not expose buyer private email');

      // Seller accepts order via modal confirmation
      await sellerPage.getByTestId('seller-accept-order-btn').click();
      await sellerPage.getByRole('dialog').waitFor({ timeout: 8000 });
      await sellerPage.getByRole('button', { name: 'Confirm Accept Order' }).click();
      await sellerPage.getByText(/Order .* accepted \(ACCEPTED\)/i).first().waitFor({ timeout: 15000 });

      const acceptDb = await merchPool.query(
        `SELECT status, payment_status FROM buyer_orders WHERE id = $1`,
        [order1Id]
      );
      assert(acceptDb.rows[0].status === 'ACCEPTED' && acceptDb.rows[0].payment_status === 'PENDING', 'Order ACCEPTED with PENDING payment');

      const invAfterAcc = await merchPool.query(
        `SELECT reserved_quantity, available_quantity FROM store_listing_inventory WHERE listing_id = $1`,
        [alphaMilkId]
      );
      assert(invAfterAcc.rows[0].reserved_quantity === 2 && invAfterAcc.rows[0].available_quantity === 10, 'Acceptance keeps 2 units reserved');

      const rsvAcc = await merchPool.query(`SELECT status FROM order_reservations WHERE order_id = $1`, [order1Id]);
      assert(rsvAcc.rows[0].status === 'RESERVED', 'order_reservations stays RESERVED after accept');

      // Deliver ORDER_ACCEPTED notification to Buyer & verify in Buyer Web
      await processNotificationOutboxBatch(merchPool, stubEmail, { batchSize: 20 });
      await buyerPage.goto(`${buyerBaseUrl}/orders/${order1Id}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await buyerPage.getByRole('button', { name: 'Order notifications' }).click();
      await buyerPage.getByText('Order Accepted').first().waitFor({ timeout: 10000 });
    });

    // -----------------------------------------------------------------------
    // Case 2: Seller rejects order with mandatory reason -> reservation RELEASED
    // -----------------------------------------------------------------------
    await runCase('2. Seller rejects order with reason -> empty reason blocked, reservation RELEASED & Buyer notified', async () => {
      // Seed Order 2 quickly via API
      await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/stores/${storeAlphaId}/cart/items/${alphaMilkId}`,
        headers: { Authorization: `Bearer ${buyerToken}` },
        body: { quantity: 3 }
      });
      const o2Res = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/stores/${storeAlphaId}/orders`,
        headers: { Authorization: `Bearer ${buyerToken}`, 'Idempotency-Key': `p23c-o2-${runId}` },
        body: {
          paymentMethod: 'COD',
          addressSnapshot: { recipientName: 'Rohan Kulkarni', line1: 'Flat 8B, Bhandarkar Road', pincode: '411004' }
        }
      });
      assert(o2Res.statusCode === 201, `Order 2 creation failed: ${JSON.stringify(o2Res.json)}`);
      order2Id = String(o2Res.json.order.id);

      await sellerPage.getByRole('button', { name: /Refresh Orders/i }).click();
      await sellerPage.getByTestId(`seller-order-card-${order2Id}`).waitFor({ timeout: 15000 });
      await sellerPage.getByTestId(`seller-order-card-${order2Id}`).getByRole('button', { name: /Inspect Details/i }).click();

      await sellerPage.getByTestId('seller-reject-order-btn').click();
      const dialog = sellerPage.getByRole('dialog');
      await dialog.waitFor({ timeout: 8000 });

      // Missing rejection reason must show inline error and NOT submit
      await dialog.getByRole('button', { name: 'Confirm Reject Order' }).click();
      await dialog.getByText(/at least 3 characters/i).waitFor({ timeout: 5000 });

      await dialog.getByLabel(/Mandatory Rejection Reason/i).fill('Shop closing early today');
      await dialog.getByRole('button', { name: 'Confirm Reject Order' }).click();
      await sellerPage.getByText(/rejected\. Reserved online stock has been released/i).first().waitFor({ timeout: 15000 });
      await sellerPage.getByText(/Reservation Released/i).first().waitFor({ timeout: 10000 });

      const invAfterRej = await merchPool.query(
        `SELECT reserved_quantity, available_quantity FROM store_listing_inventory WHERE listing_id = $1`,
        [alphaMilkId]
      );
      assert(invAfterRej.rows[0].reserved_quantity === 2 && invAfterRej.rows[0].available_quantity === 10, 'Order 2 (3 units) released cleanly');

      const rsvRej = await merchPool.query(`SELECT status FROM order_reservations WHERE order_id = $1`, [order2Id]);
      assert(rsvRej.rows[0].status === 'RELEASED', 'order_reservations transitioned to RELEASED');

      await processNotificationOutboxBatch(merchPool, stubEmail, { batchSize: 20 });
      await buyerPage.goto(`${buyerBaseUrl}/orders/${order2Id}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await buyerPage.getByText('Shop closing early today').first().waitFor({ timeout: 15000 });
    });

    // -----------------------------------------------------------------------
    // Case 3: Concurrent Buyer cancellation and Seller accept conflict
    // -----------------------------------------------------------------------
    await runCase('3. Concurrent Buyer cancel & Seller accept conflict handled consistently', async () => {
      await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/stores/${storeAlphaId}/cart/items/${alphaMilkId}`,
        headers: { Authorization: `Bearer ${buyerToken}` },
        body: { quantity: 1 }
      });
      const o3Res = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/stores/${storeAlphaId}/orders`,
        headers: { Authorization: `Bearer ${buyerToken}`, 'Idempotency-Key': `p23c-o3-${runId}` },
        body: {
          paymentMethod: 'COD',
          addressSnapshot: { recipientName: 'Rohan Kulkarni', line1: 'Flat 8B, Bhandarkar Road', pincode: '411004' }
        }
      });
      order3Id = String(o3Res.json.order.id);

      await sellerPage.getByRole('button', { name: /Refresh Orders/i }).click();
      await sellerPage.getByTestId(`seller-order-card-${order3Id}`).waitFor({ timeout: 15000 });
      await sellerPage.getByTestId(`seller-order-card-${order3Id}`).getByRole('button', { name: /Inspect Details/i }).click();
      await sellerPage.getByTestId('seller-accept-order-btn').click();
      await sellerPage.getByRole('dialog').waitFor({ timeout: 8000 });

      // Before Seller clicks Confirm Accept, Buyer cancels concurrently!
      const canRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${order3Id}/cancel`,
        headers: { Authorization: `Bearer ${buyerToken}` },
        body: { reason: 'Changed mind' }
      });
      assert(canRes.statusCode === 200 && canRes.json.order.status === 'CANCELLED', 'Buyer cancelled order 3 concurrently');

      // Now Seller confirms Accept -> gets 409 ORDER_ALREADY_ACTIONED & UI refreshes cleanly to CANCELLED
      await sellerPage.getByRole('button', { name: 'Confirm Accept Order' }).click();
      await sellerPage.getByText(/already.*CANCELLED/i).first().waitFor({ timeout: 15000 });
      await sellerPage.getByText('BUYER_CANCELLED').first().waitFor({ timeout: 15000 });
    });

    // -----------------------------------------------------------------------
    // Case 4: Store switching, status filter/search, & RBAC cross-store isolation
    // -----------------------------------------------------------------------
    await runCase('4. Store switching clears Alpha orders + Unauthorized Staff/Store blocked', async () => {
      // Seed an order at Beta Store so Beta isn't empty
      await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/stores/${storeBetaId}/cart/items/${betaMilkId}`,
        headers: { Authorization: `Bearer ${buyerToken}` },
        body: { quantity: 1 }
      });
      const betaOrdRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/stores/${storeBetaId}/orders`,
        headers: { Authorization: `Bearer ${buyerToken}`, 'Idempotency-Key': `p23c-beta-${runId}` },
        body: {
          paymentMethod: 'UPI',
          addressSnapshot: { recipientName: 'Beta Customer', line1: '20 Baner High Street', pincode: '411045' }
        }
      });
      assert(betaOrdRes.statusCode === 201, 'Beta UPI order seeded');
      const betaOrdId = String(betaOrdRes.json.order.id);

      // Search & Filter on Alpha before switching
      await sellerPage.getByLabel(/Search orders by order ID/i).fill(order2Id.slice(0, 8));
      await sellerPage.getByRole('button', { name: 'Search', exact: true }).click();
      await sellerPage.getByTestId(`seller-order-card-${order2Id}`).waitFor({ timeout: 10000 });
      assert((await sellerPage.getByTestId(`seller-order-card-${order1Id}`).count()) === 0, 'Search filters out order1');
      await sellerPage.getByRole('button', { name: 'Clear' }).click();

      // Switch active store to Beta Grocers
      await sellerPage.getByLabel('Select Authorized Store').selectOption(storeBetaId);
      await sellerPage.getByTestId(`seller-order-card-${betaOrdId}`).waitFor({ timeout: 15000 });
      assert((await sellerPage.getByTestId(`seller-order-card-${order1Id}`).count()) === 0, 'Alpha order 1 cleared after store switch to Beta');
      assert((await sellerPage.getByTestId(`seller-order-card-${order2Id}`).count()) === 0, 'Alpha order 2 cleared after store switch to Beta');

      // Backend RBAC cross-store & suspended staff checks
      const crossStoreAttempt = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeAlphaId}/orders`,
        headers: { Authorization: `Bearer ${isolatedBetaToken}` }
      });
      assert(crossStoreAttempt.statusCode === 403, `Beta owner blocked from Alpha orders (got ${crossStoreAttempt.statusCode})`);

      const suspendedStaffAttempt = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeAlphaId}/orders`,
        headers: { Authorization: `Bearer ${suspendedStaffToken}` }
      });
      assert(suspendedStaffAttempt.statusCode === 403, `Suspended staff blocked on API (got ${suspendedStaffAttempt.statusCode})`);

      // Verify Authorized Active Staff (ORDER_MANAGE) CAN open Store Alpha orders in Seller Web
      const staffCtx = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
      await staffCtx.addInitScript(({ tok, storeId }) => {
        try {
          window.localStorage.setItem('streetverse_seller_token', tok);
          window.localStorage.setItem('streetverse_seller_selected_store_id', storeId);
        } catch { /* noop */ }
      }, { tok: activeStaffToken, storeId: storeAlphaId });
      const staffPage = await staffCtx.newPage();
      await staffPage.goto(`${sellerBaseUrl}/?tab=ORDERS`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await staffPage.getByTestId(`seller-order-card-${order1Id}`).waitFor({ timeout: 20000 });
      await staffCtx.close();

      // Verify Suspended Staff cannot access Store Alpha (sees No Authorized Stores Assigned)
      const suspCtx = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
      await suspCtx.addInitScript((tok) => {
        try { window.localStorage.setItem('streetverse_seller_token', tok); } catch { /* noop */ }
      }, suspendedStaffToken);
      const suspPage = await suspCtx.newPage();
      await suspPage.goto(`${sellerBaseUrl}/?tab=ORDERS`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await suspPage.getByText('No Authorized Stores Assigned').first().waitFor({ timeout: 20000 });
      await suspCtx.close();
    });

    // -----------------------------------------------------------------------
    // Case 5: Mobile viewport 390x844 check on Seller Orders List & Detail
    // -----------------------------------------------------------------------
    await runCase('5. Mobile Seller Order Workspace fits 390x844 without horizontal overflow', async () => {
      await sellerPage.setViewportSize({ width: 390, height: 844 });
      await sellerPage.waitForTimeout(300);
      const listOverflow = await sellerPage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert(listOverflow <= 2, `Seller Orders list mobile overflow: ${listOverflow}px`);

      await sellerPage.getByRole('button', { name: /Inspect Details/i }).first().click();
      await sellerPage.getByText('Beta Sahyadri Milk 1 L').first().waitFor({ timeout: 10000 });
      await sellerPage.waitForTimeout(200);
      const detailOverflow = await sellerPage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert(detailOverflow <= 2, `Seller Order detail mobile overflow: ${detailOverflow}px`);
    });

    await buyerCtx.close();
    await sellerCtx.close();
  } finally {
    if (browser) await browser.close().catch(() => {});
    await killProcessTree(buyerProc);
    await killProcessTree(sellerProc);
    for (const c of cleanups.reverse()) await c().catch(() => {});
    for (const p of pools) await p.end().catch(() => {});
    await Promise.all(containers.map((name) => runDocker(['rm', '-f', name]).catch(() => {})));
  }

  console.log('\n========== Phase 2.3C Seller Orders Browser E2E Summary ==========');
  let passed = 0;
  for (const r of results) {
    console.log(`  ${r.passed ? 'PASS' : 'FAIL'} [${r.durationMs}ms] ${r.name}${r.error ? ` | ${r.error}` : ''}`);
    if (r.passed) passed++;
  }
  console.log(`Total: ${passed}/${results.length} passed\n`);
  if (passed !== results.length) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal error in Phase 2.3C Browser E2E suite:', err);
  process.exit(1);
});
