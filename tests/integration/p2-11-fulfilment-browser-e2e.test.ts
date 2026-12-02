/**
 * Phase 2.11 Full-Stack Playwright Browser E2E + UI Screenshot Verification
 *
 * Exercises the complete Phase 2.11 workflow across real Next.js Buyer & Seller apps,
 * Express Gateway, mocked Razorpay Test client, disposable PostgreSQL + Redis,
 * and headless Chromium (Desktop + Mobile 390x844), saving PNG screenshots to the
 * conversation artifact directory.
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
import {
  ADMIN_ACCOUNT_PRINCIPAL_TYPE,
  SELLER_ACCOUNT_PRINCIPAL_TYPE
} from '../../services/api-gateway/src/middleware/authJwt';
import { RazorpayClient } from '../../services/api-gateway/src/services/razorpayClient';
import { processOrderPaymentExpiryBatch } from '../../services/api-gateway/src/services/paymentExpiryWorker';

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
  throw new Error('Could not allocate free port.');
}

async function waitForUntil(predicate: () => Promise<boolean>, timeoutMs: number, message: string) {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return;
    } catch (e) {
      last = e;
    }
    await delay(500);
  }
  throw new Error(`${message}${last instanceof Error ? ` (${last.message})` : ''}`);
}

async function waitForHttpReady(url: string, timeoutMs: number) {
  await waitForUntil(
    async () =>
      new Promise<boolean>((resolve) => {
        const req = http.get(url, { timeout: 3000 }, (res) => {
          res.resume();
          resolve((res.statusCode || 0) >= 200 && (res.statusCode || 0) < 500);
        });
        req.on('error', () => resolve(false));
        req.on('timeout', () => {
          req.destroy();
          resolve(false);
        });
      }),
    timeoutMs,
    `Timed out waiting for ${url}`
  );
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

function createFakeRazorpayClient(opts: { keyId: string; keySecret: string }) {
  let seq = 1;
  const paymentsById = new Map<string, any>();

  const client: RazorpayClient = {
    isConfigured: () => true,
    getPublicKeyId: () => opts.keyId,
    createOrder: async (params) => ({
      id: `order_e2e_${String(seq++).padStart(4, '0')}`,
      entity: 'order',
      amount: params.amountMinor,
      amount_paid: 0,
      amount_due: params.amountMinor,
      currency: 'INR',
      receipt: params.receipt,
      status: 'created',
      notes: params.notes ?? {}
    }),
    fetchOrder: async () => null,
    fetchOrderPayments: async () => [],
    fetchPayment: async (id) => paymentsById.get(id) ?? null,
    createPaymentRefund: async (params) => ({
      id: `rfnd_e2e_${crypto.randomBytes(4).toString('hex')}`,
      entity: 'refund',
      amount: params.amountMinor ?? 0,
      currency: 'INR',
      payment_id: params.paymentId,
      status: 'processed',
      speed_processed: 'optimum',
      notes: {}
    })
  };

  function seedCaptured(razorpayOrderId: string, amountMinor: number) {
    const paymentId = `pay_e2e_${crypto.randomBytes(5).toString('hex')}`;
    paymentsById.set(paymentId, {
      id: paymentId,
      entity: 'payment',
      amount: amountMinor,
      currency: 'INR',
      status: 'captured',
      captured: true,
      order_id: razorpayOrderId,
      method: 'upi'
    });
    const signature = crypto
      .createHmac('sha256', opts.keySecret)
      .update(`${razorpayOrderId}|${paymentId}`)
      .digest('hex');
    return { paymentId, signature };
  }

  return { client, seedCaptured };
}

async function main() {
  const results: Array<{ name: string; passed: boolean; ms: number; error?: string }> = [];
  const containers: string[] = [];
  const pools: StrictPgPool[] = [];
  const cleanups: Array<() => Promise<void>> = [];
  let buyerProc: ChildProcess | null = null;
  let sellerProc: ChildProcess | null = null;
  let browser: Browser | null = null;

  async function runCase(name: string, fn: () => Promise<void>) {
    const t = Date.now();
    try {
      await fn();
      results.push({ name, passed: true, ms: Date.now() - t });
      console.log(`PASS: ${name}`);
    } catch (e: any) {
      results.push({ name, passed: false, ms: Date.now() - t, error: e?.message || String(e) });
      console.error(`FAIL: ${name}\n  -> ${e?.stack || e}`);
    }
  }

  try {
    fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
    const runId = crypto.randomBytes(4).toString('hex');
    const [custPort, merchPort, redisPort, apiPort, buyerPort, sellerPort] = await Promise.all([
      getFreePort(), getFreePort(), getFreePort(), getFreePort(), getFreePort(), getFreePort()
    ]);

    const custC = `sv-p211-e2e-cust-${runId}`;
    const merchC = `sv-p211-e2e-merch-${runId}`;
    const redisC = `sv-p211-e2e-redis-${runId}`;
    containers.push(custC, merchC, redisC);

    await Promise.all([
      runDocker(['run', '-d', '--name', custC, '-e', 'POSTGRES_USER=postgres', '-e', 'POSTGRES_PASSWORD=postgres', '-e', 'POSTGRES_DB=cust_db', '-p', `127.0.0.1:${custPort}:5432`, 'postgres:16-alpine']),
      runDocker(['run', '-d', '--name', merchC, '-e', 'POSTGRES_USER=postgres', '-e', 'POSTGRES_PASSWORD=postgres', '-e', 'POSTGRES_DB=merch_db', '-p', `127.0.0.1:${merchPort}:5432`, 'pgvector/pgvector:pg16']),
      runDocker(['run', '-d', '--name', redisC, '-p', `127.0.0.1:${redisPort}:6379`, 'redis:7-alpine'])
    ]);

    const custPool = createStrictPgPool(`postgres://postgres:postgres@127.0.0.1:${custPort}/cust_db`, 'customer');
    const merchPool = createStrictPgPool(`postgres://postgres:postgres@127.0.0.1:${merchPort}/merch_db`, 'merchant');
    pools.push(custPool, merchPool);

    await waitForUntil(async () => {
      await custPool.query('SELECT 1');
      await merchPool.query('SELECT 1');
      return true;
    }, 30000, 'DB containers not ready');

    const repoRoot = path.resolve(__dirname, '..', '..');
    await custPool.query(fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/customer-db/schema.sql'), 'utf8'));
    await custPool.query(
      fs.readFileSync(
        path.join(repoRoot, 'packages/database-schemas/customer-db/migrations/001_s1_4_c_conversations_messages.sql'),
        'utf8'
      )
    );
    await merchPool.query(fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/merchant-db/schema.sql'), 'utf8'));
    await runMerchantMigrations(merchPool);

    const kycDir = fs.mkdtempSync(path.join(os.tmpdir(), `sv-p211-e2e-${runId}-`));
    cleanups.push(async () => fs.rmSync(kycDir, { recursive: true, force: true }));

    const jwtSecret = 'phase-211-browser-e2e-secret-32chars!';
    const rzpKeyId = 'rzp_test_p211e2e';
    const rzpKeySecret = 'rzp_secret_p211e2e_secret';
    const fakeRzp = createFakeRazorpayClient({ keyId: rzpKeyId, keySecret: rzpKeySecret });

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
      allowedOrigins: [buyerBaseUrl, sellerBaseUrl],
      kycStorageDir: kycDir,
      razorpayMode: 'test',
      razorpayKeyId: rzpKeyId,
      razorpayKeySecret: rzpKeySecret,
      notificationWorkerEnabled: false,
      subscriptionWorkerEnabled: false,
      orderPaymentWorkerEnabled: false,
      routeWorkerEnabled: false,
      orderPaymentExpiryWorkerEnabled: false,
      orderPaymentExpiryMinutes: 15,
      orderPaymentReminderMinutes: 5,
      deliverySimulationEnabled: true
    };

    const server = await startGatewayServer(config, {
      customerPool: custPool,
      merchantPool: merchPool,
      razorpayClient: fakeRzp.client,
      enableRedisAdapter: false,
      startNotificationWorker: false,
      skipMigrations: true
    });
    cleanups.push(async () => server.shutdown());

    const buyerId = crypto.randomUUID();
    await custPool.query(
      `INSERT INTO users(id, phone, full_name, email, home_address, is_verified)
       VALUES($1, '+919900770001', 'Phase 2.11 Buyer', 'p211.buyer@sv.test', '14 FC Road, Pune 411004', true)`,
      [buyerId]
    );
    const buyerTok = jwt.sign(
      { sub: buyerId, role: 'BUYER', email: 'p211.buyer@sv.test', fullName: 'Phase 2.11 Buyer', phone: '+919900770001' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-buyer', expiresIn: '2h' }
    );

    const adminId = crypto.randomUUID();
    const ownerId = crypto.randomUUID();
    await merchPool.query(
      `INSERT INTO admin_accounts(id, email, full_name, password_hash, role, status)
       VALUES($1, $2, 'Fulfilment Ops Admin', 'hash', 'ADMIN', 'ACTIVE')`,
      [adminId, `p211.admin-${runId}@streetverse.test`]
    );
    await merchPool.query(
      `INSERT INTO seller_accounts(id, phone, email, is_email_verified, status)
       VALUES($1, '+919900770002', $2, true, 'ACTIVE')`,
      [ownerId, `p211.owner-${runId}@sv.test`]
    );
    const adminTok = jwt.sign(
      { sub: adminId, role: 'ADMIN', principalType: ADMIN_ACCOUNT_PRINCIPAL_TYPE, email: `p211.admin-${runId}@streetverse.test` },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-admin', expiresIn: '2h' }
    );
    const ownerTok = jwt.sign(
      { sub: ownerId, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-seller', expiresIn: '2h' }
    );

    const storeId = crypto.randomUUID();
    await merchPool.query(
      `INSERT INTO merchants(id, business_name, category, owner_phone, upi_vpa, address, pincode, latitude, longitude, is_open, is_verified)
       VALUES($1, 'StreetVerse Kirana Hub', 'GROCERY', '8400000099', 'sv@upi', '22 Law College Road, Pune', '411004', 18.515, 73.83, true, true)`,
      [storeId]
    );
    await merchPool.query(
      `INSERT INTO store_onboarding_profiles(merchant_id, business_name, category, status, approved_address, approved_pincode, approved_latitude, approved_longitude)
       VALUES($1, 'StreetVerse Kirana Hub', 'GROCERY', 'APPROVED', '22 Law College Road, Pune', '411004', 18.515, 73.83)`,
      [storeId]
    );
    await merchPool.query(
      `INSERT INTO store_memberships(seller_account_id, merchant_id, role, status)
       VALUES($1, $2, 'OWNER', 'ACTIVE')`,
      [ownerId, storeId]
    );

    const prodId = crypto.randomUUID();
    const listingId = crypto.randomUUID();
    await merchPool.query(
      `INSERT INTO catalogue_products(id, name, normalized_name, brand, category, attributes, status)
       VALUES($1, 'Organic Cold-Pressed Oil 1L', 'organic cold pressed oil 1l', 'Gramin', 'PANTRY', '{"unit":"L"}'::jsonb, 'ACTIVE')`,
      [prodId]
    );
    await merchPool.query(
      `INSERT INTO store_product_listings(id, merchant_id, catalogue_product_id, title, price, is_available, status, created_by_seller_account_id)
       VALUES($1, $2, $3, 'Organic Cold-Pressed Oil 1L', 290, true, 'ACTIVE', $4)`,
      [listingId, storeId, prodId, ownerId]
    );
    await merchPool.query(
      `INSERT INTO store_listing_inventory(listing_id, merchant_id, allocated_quantity, reserved_quantity, stock_status)
       VALUES($1, $2, 500, 0, 'IN_STOCK')`,
      [listingId, storeId]
    );

    const buyerAppDir = path.join(repoRoot, 'apps/buyer-web');
    const sellerAppDir = path.join(repoRoot, 'apps/seller-web');
    const e2eDistDir = `.next-e2e-${runId}`;
    cleanups.push(async () => {
      fs.rmSync(path.join(buyerAppDir, e2eDistDir), { recursive: true, force: true });
      fs.rmSync(path.join(sellerAppDir, e2eDistDir), { recursive: true, force: true });
    });
    await Promise.all([
      buildNextApp({ cwd: buyerAppDir, apiPort, distDir: e2eDistDir }),
      buildNextApp({ cwd: sellerAppDir, apiPort, distDir: e2eDistDir })
    ]);
    buyerProc = startNextAppServer({ cwd: buyerAppDir, port: buyerPort, apiPort, distDir: e2eDistDir });
    sellerProc = startNextAppServer({ cwd: sellerAppDir, port: sellerPort, apiPort, distDir: e2eDistDir });
    await Promise.all([
      waitForHttpReady(`${buyerBaseUrl}/`, 60000),
      waitForHttpReady(`${sellerBaseUrl}/`, 60000)
    ]);
    browser = await launchBrowser();

    const buyerCtx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    await buyerCtx.addInitScript((tok) => {
      try {
        window.localStorage.setItem('streetverse_buyer_token', tok);
      } catch {}
    }, buyerTok);
    const sellerCtx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    await sellerCtx.addInitScript(
      ({ tok, storeId: sid }) => {
        try {
          window.localStorage.setItem('streetverse_seller_token', tok);
          window.localStorage.setItem('streetverse_seller_selected_store_id', sid);
        } catch {}
      },
      { tok: ownerTok, storeId }
    );
    const adminCtx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    await adminCtx.addInitScript((tok) => {
      try {
        window.localStorage.setItem('streetverse_admin_token', tok);
      } catch {}
    }, adminTok);

    const buyerPage = await buyerCtx.newPage();
    const sellerPage = await sellerCtx.newPage();
    const adminPage = await adminCtx.newPage();

    const consoleErrors: string[] = [];
    for (const p of [buyerPage, sellerPage, adminPage]) {
      p.on('pageerror', (err) => consoleErrors.push(err.message));
    }

    // ------------------------------------------------------------------------
    // Case A: Admin configures Demo Delivery Pricing via Admin UI
    // ------------------------------------------------------------------------
    await runCase('E2E 1: Admin configures Demo Delivery Pricing via real UI & captures screenshot', async () => {
      await adminPage.goto(`${sellerBaseUrl}/admin?tab=DELIVERY_PRICING`, {
        waitUntil: 'domcontentloaded',
        timeout: 60000
      });
      await adminPage.getByTestId('admin-pricing-input-PRIORITY_DELIVERY').waitFor({ timeout: 60000 });
      await adminPage.getByTestId('admin-pricing-input-PRIORITY_DELIVERY').fill('49.00');
      await adminPage.getByTestId('admin-pricing-save-PRIORITY_DELIVERY').click();
      await adminPage.getByText(/₹49\.00/).first().waitFor({ timeout: 15000 });

      await adminPage.getByTestId('admin-pricing-input-ECO_DELIVERY').fill('19.00');
      await adminPage.getByTestId('admin-pricing-save-ECO_DELIVERY').click();
      await adminPage.getByText(/₹19\.00/).first().waitFor({ timeout: 15000 });

      await adminPage.getByTestId('admin-pricing-input-STORE_PICKUP').fill('0.00');
      await adminPage.getByTestId('admin-pricing-save-STORE_PICKUP').click();
      await adminPage.getByText(/₹0\.00/).first().waitFor({ timeout: 15000 });

      await adminPage.screenshot({
        path: path.join(ARTIFACT_DIR, 'p2-11-admin-demo-pricing.png'),
        fullPage: true
      });
    });

    // ------------------------------------------------------------------------
    // Case B (Test Case 12): Responsive Buyer Checkout (Desktop + 390px Mobile)
    // ------------------------------------------------------------------------
    let pickupOrderId = '';
    await runCase('E2E 2 (Test Case 12): Buyer Checkout 3 fulfilment cards (Desktop + 390px Mobile) & Store Pickup order placement', async () => {
      const add = await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/stores/${storeId}/cart/items/${listingId}`,
        headers: { Authorization: `Bearer ${buyerTok}` },
        body: { quantity: 1 }
      });
      assert.equal(add.statusCode, 200);

      await buyerPage.goto(`${buyerBaseUrl}/checkout`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await buyerPage.getByTestId('fulfilment-option-PRIORITY_DELIVERY').waitFor({ timeout: 60000 });
      await buyerPage.getByTestId('fulfilment-option-ECO_DELIVERY').waitFor({ timeout: 10000 });
      await buyerPage.getByTestId('fulfilment-option-STORE_PICKUP').waitFor({ timeout: 10000 });
      await buyerPage.getByTestId('unpaid-policy-notice').waitFor({ timeout: 10000 });

      // Switch Eco -> Desktop screenshot of Priority/Eco/Store cards
      await buyerPage.getByTestId('fulfilment-option-ECO_DELIVERY').click();
      await buyerPage.getByText(/₹309(\.00)?/).first().waitFor({ timeout: 10000 });
      await buyerPage.screenshot({
        path: path.join(ARTIFACT_DIR, 'p2-11-buyer-checkout-desktop.png'),
        fullPage: true
      });

      // Mobile viewport check (390x844) + zero horizontal overflow
      await buyerPage.setViewportSize({ width: 390, height: 844 });
      await delay(300);
      const mobileOverflow = await buyerPage.evaluate('document.documentElement.scrollWidth - window.innerWidth');
      assert.ok(Number(mobileOverflow) <= 2, `Expected zero mobile overflow on checkout, got ${mobileOverflow}px`);
      await buyerPage.screenshot({
        path: path.join(ARTIFACT_DIR, 'p2-11-buyer-checkout-mobile.png'),
        fullPage: true
      });

      // Restore desktop, choose STORE_PICKUP, and place order!
      await buyerPage.setViewportSize({ width: 1366, height: 900 });
      await buyerPage.getByTestId('fulfilment-option-STORE_PICKUP').click();
      await buyerPage.getByTestId('checkout-pickup-notice').waitFor({ timeout: 10000 });
      await buyerPage.getByTestId('place-order-btn').click();
      await buyerPage.waitForURL(/\/orders\/[0-9a-f-]+/i, { timeout: 30000 });
      pickupOrderId = buyerPage.url().match(/\/orders\/([0-9a-f-]+)/i)?.[1] || '';
      assert.ok(pickupOrderId, 'Order ID captured from Buyer redirect URL');
    });

    // ------------------------------------------------------------------------
    // Case C: Seller Accept -> Locked Packing Gate -> Paid -> Admin Approval -> Pickup Complete
    // ------------------------------------------------------------------------
    await runCase('E2E 3: Full gated Store Pickup lifecycle across Seller & Admin UI + screenshots', async () => {
      await sellerPage.goto(`${sellerBaseUrl}/?tab=ORDERS`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await sellerPage.getByTestId(`seller-order-card-${pickupOrderId}`).waitFor({ timeout: 60000 });
      await sellerPage
        .getByTestId(`seller-order-card-${pickupOrderId}`)
        .getByRole('button', { name: /Inspect Details/i })
        .click();
      await sellerPage.getByTestId('seller-accept-order-btn').click();
      await sellerPage.getByRole('button', { name: 'Confirm Accept Order' }).click();

      // Packing MUST be disabled before Payment + Admin Approval!
      await sellerPage.getByTestId('seller-fulfilment-locked-notice').waitFor({ timeout: 20000 });
      assert.equal(await sellerPage.getByTestId('seller-start-packing-btn').isDisabled(), true);
      assert.equal(await sellerPage.getByTestId('seller-mark-ready').isDisabled(), true);
      await sellerPage.screenshot({
        path: path.join(ARTIFACT_DIR, 'p2-11-seller-orders-gated.png'),
        fullPage: true
      });

      // Admin visits Payment & Fulfilment Approval -> Section A (Awaiting Payment), opens Order Review, verifies Approve is DISABLED
      await adminPage.goto(`${sellerBaseUrl}/admin`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await adminPage.getByTestId('admin-fulfilment-approval-tab').click();
      await adminPage.getByTestId('admin-fulfilment-section-AWAITING_PAYMENT').click();
      await adminPage.getByTestId(`admin-review-order-${pickupOrderId}`).waitFor({ timeout: 25000 });
      await adminPage.getByTestId(`admin-review-order-${pickupOrderId}`).click();
      await adminPage.getByTestId('admin-order-review-panel').waitFor({ timeout: 20000 });
      assert.equal(await adminPage.getByTestId(`admin-approve-fulfilment-${pickupOrderId}`).isDisabled(), true);
      await adminPage.getByTestId('admin-approve-blocked-reason').waitFor({ timeout: 10000 });
      await adminPage.getByTestId('admin-review-back-btn').click();

      // Buyer sees Payment Due banner on Order Detail
      await buyerPage.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
      await buyerPage.getByTestId('buyer-payment-due-banner').waitFor({ timeout: 20000 });

      // Simulate Razorpay Test Checkout completion + signature verification
      const init = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${pickupOrderId}/payment`,
        headers: { Authorization: `Bearer ${buyerTok}` },
        body: { idempotencyKey: `e2e-pay-${pickupOrderId}` }
      });
      assert.equal(init.statusCode, 201);
      const { paymentId, signature } = fakeRzp.seedCaptured(init.json.checkout.razorpayOrderId, 29000);
      const ver = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${pickupOrderId}/payment/verify`,
        headers: { Authorization: `Bearer ${buyerTok}` },
        body: {
          razorpayOrderId: init.json.checkout.razorpayOrderId,
          razorpayPaymentId: paymentId,
          razorpaySignature: signature
        }
      });
      assert.equal(ver.statusCode, 200);

      // Buyer reloads Order Detail -> sees exact verified-payment message
      await buyerPage.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
      await buyerPage.getByTestId('buyer-fulfilment-stage-banner').waitFor({ timeout: 20000 });
      assert.ok(
        (await buyerPage.getByTestId('buyer-fulfilment-stage-banner').innerText()).includes(
          'Payment Successful — Awaiting Admin Approval'
        )
      );

      // Admin switches to Section B (Payment Verified), captures 4-section queue view, opens Individual Order Review, verifies all fields & confirms Approval!
      await adminPage.getByTestId('admin-fulfilment-section-PENDING_APPROVAL').click();
      await adminPage.getByTestId(`admin-fulfilment-card-${pickupOrderId}`).waitFor({ timeout: 25000 });
      await adminPage.screenshot({
        path: path.join(ARTIFACT_DIR, 'p2-11-admin-payment-approval-sections.png'),
        fullPage: true
      });
      await adminPage.getByTestId(`admin-review-order-${pickupOrderId}`).click();
      await adminPage.getByTestId('admin-order-review-panel').waitFor({ timeout: 20000 });
      assert.equal(await adminPage.getByTestId('review-razorpay-payment-id').innerText(), paymentId);
      assert.equal(await adminPage.getByTestId('review-payment-status').innerText(), 'COMPLETED');
      assert.equal(await adminPage.getByTestId(`admin-approve-fulfilment-${pickupOrderId}`).isDisabled(), false);
      await adminPage.screenshot({
        path: path.join(ARTIFACT_DIR, 'p2-11-admin-fulfilment-approval.png'),
        fullPage: true
      });
      await adminPage.getByTestId(`admin-approve-fulfilment-${pickupOrderId}`).click();
      await adminPage.getByTestId('admin-approve-confirm-box').waitFor({ timeout: 10000 });
      await adminPage.getByTestId(`admin-confirm-approve-${pickupOrderId}`).click();
      await adminPage.getByText(/verified & approved for store packing/i).first().waitFor({ timeout: 15000 });
      assert.equal(await adminPage.getByTestId(`admin-approve-fulfilment-${pickupOrderId}`).isDisabled(), true);

      // Buyer reloads -> sees "Your order has been approved for preparation."
      await buyerPage.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
      await buyerPage.getByTestId('buyer-fulfilment-stage-banner').waitFor({ timeout: 20000 });
      assert.ok(
        (await buyerPage.getByTestId('buyer-fulfilment-stage-banner').innerText()).includes(
          'Your order has been approved for preparation.'
        )
      );

      // Seller refreshes -> Start Packing -> Buyer sees "Your order is being packed." -> Ready & Confirm Collection
      await sellerPage.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
      await sellerPage.getByTestId(`seller-order-card-${pickupOrderId}`).waitFor({ timeout: 60000 });
      await sellerPage
        .getByTestId(`seller-order-card-${pickupOrderId}`)
        .getByRole('button', { name: /Inspect Details/i })
        .click();
      await sellerPage.getByTestId('seller-start-packing-btn').waitFor({ timeout: 15000 });
      assert.equal(await sellerPage.getByTestId('seller-start-packing-btn').isDisabled(), false);
      await sellerPage.getByTestId('seller-start-packing-btn').click();
      await sellerPage.getByTestId('seller-mark-ready').waitFor({ timeout: 15000 });

      await buyerPage.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
      await buyerPage.getByTestId('buyer-fulfilment-stage-banner').waitFor({ timeout: 20000 });
      assert.ok(
        (await buyerPage.getByTestId('buyer-fulfilment-stage-banner').innerText()).includes(
          'Your order is being packed.'
        )
      );

      await sellerPage.getByTestId('seller-mark-ready').click();
      await sellerPage.getByTestId('seller-pickup-ready-panel').waitFor({ timeout: 15000 });
      await sellerPage.getByTestId('seller-confirm-collection-btn').click();
      await sellerPage.getByTestId('seller-pickup-collected-panel').waitFor({ timeout: 15000 });

      // Buyer sees Store Pickup Collection card showing Collected at Store (ZERO courier card)
      await buyerPage.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
      await buyerPage.getByTestId('buyer-pickup-card').waitFor({ timeout: 20000 });
      assert.equal(await buyerPage.locator('[data-testid="buyer-delivery-card"]').count(), 0);
      await buyerPage.getByText(/Collected at Store/i).first().waitFor({ timeout: 15000 });
      await buyerPage.screenshot({
        path: path.join(ARTIFACT_DIR, 'p2-11-buyer-pickup-detail.png'),
        fullPage: true
      });
    });

    // ------------------------------------------------------------------------
    // Case D: Trigger unpaid expiry & verify Admin Unpaid/Expired view + screenshot
    // ------------------------------------------------------------------------
    await runCase('E2E 4: Admin Unpaid & Expired Orders tab displays expired order & captures screenshot', async () => {
      await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/stores/${storeId}/cart/items/${listingId}`,
        headers: { Authorization: `Bearer ${buyerTok}` },
        body: { quantity: 1 }
      });
      const placed = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/stores/${storeId}/orders`,
        headers: { Authorization: `Bearer ${buyerTok}` },
        body: {
          paymentMethod: 'UPI',
          fulfilmentOption: 'PRIORITY_DELIVERY',
          addressSnapshot: { line1: '21 FC Road, Pune', pincode: '411004' }
        }
      });
      assert.equal(placed.statusCode, 201);
      const expId = placed.json.order.id;
      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${expId}/accept`,
        headers: { Authorization: `Bearer ${ownerTok}` }
      });
      await merchPool.query(
        `UPDATE buyer_orders SET payment_due_at = CURRENT_TIMESTAMP - INTERVAL '1 minute' WHERE id = $1`,
        [expId]
      );
      await processOrderPaymentExpiryBatch(merchPool, config, { workerId: 'e2e-expiry' });

      await adminPage.goto(`${sellerBaseUrl}/admin?tab=UNPAID_EXPIRED`, {
        waitUntil: 'domcontentloaded',
        timeout: 60000
      });
      await adminPage.getByText(/Expired Unpaid Orders & Stock Releases/i).first().waitFor({ timeout: 20000 });
      await adminPage.getByText(new RegExp(`#${expId.slice(0, 8)}`)).first().waitFor({ timeout: 15000 });
      await adminPage.screenshot({
        path: path.join(ARTIFACT_DIR, 'p2-11-admin-unpaid-expired.png'),
        fullPage: true
      });

      assert.equal(consoleErrors.length, 0, `Unexpected browser uncaught page errors: ${consoleErrors.join('; ')}`);
    });

    await buyerCtx.close();
    await sellerCtx.close();
    await adminCtx.close();
  } finally {
    if (browser) await browser.close().catch(() => {});
    await killProc(buyerProc);
    await killProc(sellerProc);
    for (let i = cleanups.length - 1; i >= 0; i--) {
      await cleanups[i]().catch((e) => console.error('cleanup', e));
    }
    for (const pool of pools) await pool.end().catch(() => {});
    await Promise.all(containers.map((c) => runDocker(['rm', '-f', c]).catch(() => {})));
  }

  console.log('\n========== Phase 2.11 Browser E2E Results ==========');
  let passed = 0;
  for (const r of results) {
    console.log(`  ${r.passed ? 'PASS' : 'FAIL'} [${r.ms}ms] ${r.name}${r.error ? ` | ${r.error}` : ''}`);
    if (r.passed) passed++;
  }
  console.log(`Total: ${passed}/${results.length} passed`);
  if (passed !== results.length) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal Phase 2.11 browser E2E error:', err);
  process.exit(1);
});
