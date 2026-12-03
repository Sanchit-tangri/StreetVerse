/**
 * Phase 2.12 Full-Stack Playwright Browser E2E + UI Screenshot Verification
 *
 * Verifies BOTH coordinated Phase 2.12 workstreams across real Next.js Buyer & Seller portals,
 * Express Gateway, disposable PostgreSQL + Redis, and headless Chromium (Desktop + Mobile 390x844):
 *
 *  Workstream A:
 *    Admin Demo Payment Approval (`DEMO_MANUAL`) -> separate Admin Fulfilment Approval ->
 *    Seller Packing & Mark Ready -> Simulated Admin Delivery -> Buyer Order Detail
 *    (`DEMO APPROVED` + `Actual Payment Status: PENDING` + timeline)
 *
 *  Workstream B:
 *    Amar General Store reproduction (`APPROVED`, `is_open = false`, header `"Storefront not yet active"`) ->
 *    Owner Storefront Availability (`Store Profile`) -> Open Storefront + Empty Listings warning ->
 *    header `"Open to shoppers"` -> Add Eligible Product + Stock -> Buyer Discovery visibility ->
 *    Owner Pause Storefront -> header `"Storefront not yet active"` + Buyer Discovery hides store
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

function createFakeRazorpayClient(opts: { keyId: string }): RazorpayClient {
  return {
    isConfigured: () => true,
    getPublicKeyId: () => opts.keyId,
    createOrder: async (params) => ({
      id: `order_p212e2e_${crypto.randomBytes(3).toString('hex')}`,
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
    fetchPayment: async () => null,
    createPaymentRefund: async (params) => ({
      id: `rfnd_p212e2e_${crypto.randomBytes(4).toString('hex')}`,
      entity: 'refund',
      amount: params.amountMinor ?? 0,
      currency: 'INR',
      payment_id: params.paymentId,
      status: 'processed',
      speed_processed: 'optimum',
      notes: {}
    })
  };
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

    const custC = `sv-p212-e2e-cust-${runId}`;
    const merchC = `sv-p212-e2e-merch-${runId}`;
    const redisC = `sv-p212-e2e-redis-${runId}`;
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

    const kycDir = fs.mkdtempSync(path.join(os.tmpdir(), `sv-p212-e2e-${runId}-`));
    cleanups.push(async () => fs.rmSync(kycDir, { recursive: true, force: true }));

    const jwtSecret = 'phase-212-browser-e2e-secret-32chars!';
    const rzpKeyId = 'rzp_test_p212e2e';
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
      razorpayKeySecret: 'rzp_secret_p212e2e_secret',
      notificationWorkerEnabled: false,
      subscriptionWorkerEnabled: false,
      subscriptionEnforcementEnabled: false,
      orderPaymentWorkerEnabled: false,
      routeWorkerEnabled: false,
      orderPaymentExpiryWorkerEnabled: false,
      orderPaymentExpiryMinutes: 15,
      orderPaymentReminderMinutes: 5,
      deliverySimulationEnabled: true,
      demoManualPaymentApprovalEnabled: true,
      capstoneDemoMode: true
    };

    const server = await startGatewayServer(config, {
      customerPool: custPool,
      merchantPool: merchPool,
      razorpayClient: createFakeRazorpayClient({ keyId: rzpKeyId }),
      enableRedisAdapter: false,
      startNotificationWorker: false,
      skipMigrations: true
    });
    cleanups.push(async () => server.shutdown());

    // Seed Buyer, Admin, Owners
    const buyerId = crypto.randomUUID();
    await custPool.query(
      `INSERT INTO users(id, phone, full_name, email, home_address, is_verified)
       VALUES($1, '+919900880001', 'Phase 2.12 Buyer', 'p212.buyer@sv.test', '14 FC Road, Pune 411004', true)`,
      [buyerId]
    );
    const buyerTok = jwt.sign(
      { sub: buyerId, role: 'BUYER', email: 'p212.buyer@sv.test', fullName: 'Phase 2.12 Buyer', phone: '+919900880001' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-buyer', expiresIn: '2h' }
    );

    const adminId = crypto.randomUUID();
    const orderOwnerId = crypto.randomUUID();
    const amarOwnerId = crypto.randomUUID();
    await merchPool.query(
      `INSERT INTO admin_accounts(id, email, full_name, password_hash, role, status)
       VALUES($1, $2, 'Ops Admin 2.12', 'hash', 'ADMIN', 'ACTIVE')`,
      [adminId, `p212.admin-${runId}@streetverse.test`]
    );
    await merchPool.query(
      `INSERT INTO seller_accounts(id, phone, email, is_email_verified, status)
       VALUES($1, '+919900880002', $2, true, 'ACTIVE'), ($3, '+919900880003', $4, true, 'ACTIVE')`,
      [orderOwnerId, `p212.owner-${runId}@sv.test`, amarOwnerId, `amar.owner-${runId}@sv.test`]
    );

    const adminTok = jwt.sign(
      { sub: adminId, role: 'ADMIN', principalType: ADMIN_ACCOUNT_PRINCIPAL_TYPE, email: `p212.admin-${runId}@streetverse.test` },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-admin', expiresIn: '2h' }
    );
    const orderOwnerTok = jwt.sign(
      { sub: orderOwnerId, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-seller', expiresIn: '2h' }
    );
    const amarOwnerTok = jwt.sign(
      { sub: amarOwnerId, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-seller', expiresIn: '2h' }
    );

    // Store 1 (Already Open) for Workstream A Demo Order Walkthrough
    const storeId = crypto.randomUUID();
    const amarStoreId = crypto.randomUUID();
    await merchPool.query(
      `INSERT INTO merchants(id, business_name, category, owner_phone, upi_vpa, address, pincode, latitude, longitude, is_open, is_verified)
       VALUES
         ($1, 'StreetVerse Demo Kirana', 'GROCERY', '+918400110001', 'svk@upi', '22 Law College Road, Pune', '411004', 18.515, 73.83, true, true),
         ($2, 'Amar General Store', 'GROCERY', '+918400110002', 'amar@upi', 'Market Yard, Pune', '411037', 18.490, 73.870, false, true)`,
      [storeId, amarStoreId]
    );
    await merchPool.query(
      `INSERT INTO store_onboarding_profiles(merchant_id, business_name, category, status, business_type_confirmed, fixed_premises_confirmed, address, pincode, latitude, longitude, approved_address, approved_pincode, approved_latitude, approved_longitude)
       VALUES
         ($1, 'StreetVerse Demo Kirana', 'GROCERY', 'APPROVED', true, true, '22 Law College Road, Pune', '411004', 18.515, 73.83, '22 Law College Road, Pune', '411004', 18.515, 73.83),
         ($2, 'Amar General Store', 'GROCERY', 'APPROVED', true, true, 'Market Yard, Pune', '411037', 18.490, 73.870, 'Market Yard, Pune', '411037', 18.490, 73.870)`,
      [storeId, amarStoreId]
    );
    await merchPool.query(
      `INSERT INTO store_memberships(seller_account_id, merchant_id, role, status) VALUES($1, $2, 'OWNER', 'ACTIVE'), ($3, $4, 'OWNER', 'ACTIVE')`,
      [orderOwnerId, storeId, amarOwnerId, amarStoreId]
    );

    const prodId = crypto.randomUUID();
    const listingId = crypto.randomUUID();
    await merchPool.query(
      `INSERT INTO catalogue_products(id, name, normalized_name, brand, category, attributes, status)
       VALUES($1, 'Farm Fresh Toor Dal 1kg', 'farm fresh toor dal 1kg', 'Desi', 'STAPLES', '{"unit":"kg"}'::jsonb, 'ACTIVE')`,
      [prodId]
    );
    await merchPool.query(
      `INSERT INTO store_product_listings(id, merchant_id, catalogue_product_id, title, price, is_available, status, created_by_seller_account_id)
       VALUES($1, $2, $3, 'Farm Fresh Toor Dal 1kg', 180, true, 'ACTIVE', $4)`,
      [listingId, storeId, prodId, orderOwnerId]
    );
    await merchPool.query(
      `INSERT INTO store_listing_inventory(listing_id, merchant_id, allocated_quantity, reserved_quantity, stock_status)
       VALUES($1, $2, 200, 0, 'IN_STOCK')`,
      [listingId, storeId]
    );

    // Configure delivery fees so Priority Delivery total is finalized
    assert.equal(
      (await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: '/api/v1/admin/fulfilment/delivery-pricing/PRIORITY_DELIVERY',
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { feeStatus: 'CONFIGURED', feeMinor: 4900, reason: 'Phase 2.12 E2E pricing' }
      })).statusCode,
      200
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
      { tok: orderOwnerTok, storeId }
    );

    const amarCtx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    await amarCtx.addInitScript(
      ({ tok, storeId: sid }) => {
        try {
          window.localStorage.setItem('streetverse_seller_token', tok);
          window.localStorage.setItem('streetverse_seller_selected_store_id', sid);
        } catch {}
      },
      { tok: amarOwnerTok, storeId: amarStoreId }
    );

    const adminCtx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    await adminCtx.addInitScript((tok) => {
      try {
        window.localStorage.setItem('streetverse_admin_token', tok);
      } catch {}
    }, adminTok);

    const buyerPage = await buyerCtx.newPage();
    const sellerPage = await sellerCtx.newPage();
    const amarPage = await amarCtx.newPage();
    const adminPage = await adminCtx.newPage();

    const pageErrors: string[] = [];
    for (const p of [buyerPage, sellerPage, amarPage, adminPage]) {
      p.on('pageerror', (err) => pageErrors.push(err.message));
    }

    // -------------------------------------------------------------------------
    // WORKSTREAM A E2E: Admin Demo Payment Approval -> Fulfilment -> Seller -> Delivery -> Buyer
    // -------------------------------------------------------------------------
    let demoOrderId = '';
    await runCase('E2E A: Full UI Demo Payment Approval -> Fulfilment Approval -> Packing -> Delivery -> Buyer Timeline', async () => {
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
          addressSnapshot: { line1: '14 FC Road, Pune', pincode: '411004' }
        }
      });
      assert.equal(placed.statusCode, 201);
      demoOrderId = placed.json.order.id;

      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${demoOrderId}/accept`,
        headers: { Authorization: `Bearer ${orderOwnerTok}` },
        body: {}
      });

      // 1. Admin opens Payment & Fulfilment Approval -> Section A -> Order Review -> Demo Payment Approval
      await adminPage.goto(`${sellerBaseUrl}/admin`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await adminPage.getByTestId('admin-fulfilment-approval-tab').click();
      await adminPage.getByTestId('admin-fulfilment-section-AWAITING_PAYMENT').click();
      await adminPage.getByTestId(`admin-review-order-${demoOrderId}`).waitFor({ timeout: 25000 });
      await adminPage.getByTestId(`admin-review-order-${demoOrderId}`).click();
      await adminPage.getByTestId('admin-demo-payment-panel').waitFor({ timeout: 20000 });
      await adminPage.getByTestId(`admin-demo-payment-open-btn-${demoOrderId}`).click();
      await adminPage.getByTestId('admin-demo-payment-confirmation-statement').waitFor({ timeout: 10000 });
      assert.ok(
        (await adminPage.getByTestId('admin-demo-payment-confirmation-statement').innerText()).includes(
          'This is a demonstration-only payment approval. No real payment has been received, and no money has been collected or transferred.'
        )
      );
      await adminPage.getByTestId(`admin-demo-payment-reason-${demoOrderId}`).fill('Capstone walkthrough demo payment approval');
      await adminPage.screenshot({
        path: path.join(ARTIFACT_DIR, 'p2-12-admin-demo-payment-confirm.png'),
        fullPage: true
      });
      await adminPage.getByTestId(`admin-demo-payment-confirm-${demoOrderId}`).click();

      // Verify separate statuses after demo payment approval
      await adminPage.getByTestId('review-demo-payment-evidence').waitFor({ timeout: 15000 });
      assert.equal((await adminPage.getByTestId('review-payment-status').innerText()).trim(), 'PENDING');
      assert.ok(
        (await adminPage.getByTestId('review-demo-payment-status').innerText()).includes(
          'DEMO PAYMENT APPROVED — NO REAL TRANSACTION'
        )
      );
      assert.equal((await adminPage.getByTestId('review-fulfilment-payment-approval-status').innerText()).trim(), 'PENDING_APPROVAL');

      // 2. Admin separately clicks Approve for Fulfilment
      await adminPage.getByTestId(`admin-approve-fulfilment-${demoOrderId}`).click();
      await adminPage.getByTestId('admin-approve-confirm-box').waitFor({ timeout: 10000 });
      await adminPage.getByTestId(`admin-confirm-approve-${demoOrderId}`).click();
      await adminPage.getByText(/verified & approved for store packing/i).first().waitFor({ timeout: 15000 });
      await adminPage.screenshot({
        path: path.join(ARTIFACT_DIR, 'p2-12-admin-demo-approved-fulfilment.png'),
        fullPage: true
      });

      // 3. Seller Portal shows DEMO APPROVED banner + unlocks Start Packing & Mark Ready
      await sellerPage.goto(`${sellerBaseUrl}/?tab=ORDERS`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await sellerPage.getByTestId(`seller-order-card-${demoOrderId}`).waitFor({ timeout: 45000 });
      await sellerPage
        .getByTestId(`seller-order-card-${demoOrderId}`)
        .getByRole('button', { name: /Inspect Details/i })
        .click();
      await sellerPage.getByTestId('seller-demo-payment-banner').waitFor({ timeout: 15000 });
      assert.equal(await sellerPage.getByTestId('seller-start-packing-btn').isDisabled(), false);
      await sellerPage.getByTestId('seller-start-packing-btn').click();
      await sellerPage.getByTestId('seller-mark-ready').waitFor({ timeout: 15000 });
      await sellerPage.screenshot({
        path: path.join(ARTIFACT_DIR, 'p2-12-seller-demo-packing.png'),
        fullPage: true
      });
      await Promise.all([
        sellerPage.waitForResponse(
          (res) => res.url().includes(`/orders/${demoOrderId}/ready-for-pickup`) && res.status() < 400,
          { timeout: 15000 }
        ),
        sellerPage.getByTestId('seller-mark-ready').click()
      ]);
      await sellerPage.getByText(/Demo reference/i).first().waitFor({ timeout: 15000 });

      // 4. Advance simulated delivery to DELIVERED via Admin Delivery Operations API & check Buyer page Desktop + Mobile!
      const delRow = (await merchPool.query(`SELECT id FROM delivery_simulations WHERE order_id = $1`, [demoOrderId])).rows[0];
      assert.ok(delRow?.id);
      for (const act of ['pickup', 'out-for-delivery', 'deliver']) {
        assert.equal(
          (await httpRequest({
            port: apiPort,
            method: 'POST',
            path: `/api/v1/admin/deliveries/${delRow.id}/${act}`,
            headers: { Authorization: `Bearer ${adminTok}` },
            body: {}
          })).statusCode,
          200
        );
      }

      await buyerPage.goto(`${buyerBaseUrl}/orders/${demoOrderId}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await buyerPage.getByTestId('buyer-demo-payment-badge').waitFor({ timeout: 20000 });
      await buyerPage.getByTestId('order-payment-demo-approved-section').waitFor({ timeout: 15000 });
      await buyerPage.getByTestId('buyer-delivery-card').waitFor({ timeout: 15000 });
      await buyerPage.getByText(/Delivered \(Demo\)/i).first().waitFor({ timeout: 15000 });
      await buyerPage.screenshot({
        path: path.join(ARTIFACT_DIR, 'p2-12-buyer-demo-order-desktop.png'),
        fullPage: true
      });

      await buyerPage.setViewportSize({ width: 390, height: 844 });
      await delay(300);
      const overflowPx = await buyerPage.evaluate('document.documentElement.scrollWidth - window.innerWidth');
      assert.ok(Number(overflowPx) <= 2, `Expected zero mobile horizontal overflow, got ${overflowPx}px`);
      await buyerPage.screenshot({
        path: path.join(ARTIFACT_DIR, 'p2-12-buyer-demo-order-mobile.png'),
        fullPage: true
      });
      await buyerPage.setViewportSize({ width: 1366, height: 900 });
    });

    // -------------------------------------------------------------------------
    // WORKSTREAM B E2E: Amar General Store Activation + Empty Warning + Buyer Discovery + Pause
    // -------------------------------------------------------------------------
    await runCase('E2E B: Amar General Store UI activation -> empty-listings warning -> add product -> Buyer discovery -> Pause', async () => {
      await amarPage.goto(`${sellerBaseUrl}/?tab=ONBOARDING`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await amarPage.getByTestId('seller-storefront-availability-card').waitFor({ timeout: 45000 });
      await amarPage.getByText('Storefront not yet active').first().waitFor({ timeout: 15000 });
      assert.equal((await amarPage.getByTestId('storefront-status-badge').innerText()).trim(), 'Storefront Not Active');
      await amarPage.screenshot({
        path: path.join(ARTIFACT_DIR, 'p2-12-seller-storefront-not-active.png'),
        fullPage: true
      });

      // Open Storefront -> confirmation modal -> confirm
      await amarPage.getByTestId('seller-open-storefront-btn').click();
      await amarPage.getByTestId('seller-storefront-confirm-modal').waitFor({ timeout: 10000 });
      await amarPage.getByTestId('seller-storefront-confirm-submit').click();

      await amarPage.getByTestId('seller-storefront-empty-listings-warning').waitFor({ timeout: 15000 });
      assert.ok(
        (await amarPage.getByTestId('seller-storefront-empty-listings-warning').innerText()).includes(
          'Your storefront is open, but customers may not find it until you add eligible products and inventory.'
        )
      );
      await amarPage.getByText('Open to shoppers').first().waitFor({ timeout: 15000 });
      await amarPage.screenshot({
        path: path.join(ARTIFACT_DIR, 'p2-12-seller-storefront-open-empty-warning.png'),
        fullPage: true
      });

      // Add eligible active listing + stock -> Buyer immediately discovers Amar General Store!
      const amarListingId = crypto.randomUUID();
      await merchPool.query(
        `INSERT INTO store_product_listings(id, merchant_id, catalogue_product_id, title, price, is_available, status, created_by_seller_account_id)
         VALUES($1, $2, $3, 'Amar Special Toor Dal 1kg', 175, true, 'ACTIVE', $4)`,
        [amarListingId, amarStoreId, prodId, amarOwnerId]
      );
      await merchPool.query(
        `INSERT INTO store_listing_inventory(listing_id, merchant_id, allocated_quantity, reserved_quantity, stock_status)
         VALUES($1, $2, 60, 0, 'IN_STOCK')`,
        [amarListingId, amarStoreId]
      );

      await buyerPage.goto(`${buyerBaseUrl}/?q=Amar`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await buyerPage.getByText('Amar General Store').first().waitFor({ timeout: 25000 });
      await buyerPage.screenshot({
        path: path.join(ARTIFACT_DIR, 'p2-12-buyer-discover-amar.png'),
        fullPage: true
      });

      // Owner pauses storefront -> top header syncs to "Storefront not yet active" & Buyer hides it
      await amarPage.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
      await amarPage.getByTestId('seller-pause-storefront-btn').waitFor({ timeout: 20000 });
      assert.equal(await amarPage.locator('[data-testid="seller-storefront-empty-listings-warning"]').count(), 0);
      await amarPage.getByTestId('seller-pause-storefront-btn').click();
      await amarPage.getByTestId('seller-storefront-confirm-submit').click();
      await amarPage.getByText('Storefront not yet active').first().waitFor({ timeout: 15000 });

      await buyerPage.goto(`${buyerBaseUrl}/?q=Amar`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await buyerPage.getByText(/No matching stores nearby|No stores found within/i).first().waitFor({ timeout: 25000 });
      assert.equal(await buyerPage.getByText('Amar General Store').count(), 0);
    });

    // -------------------------------------------------------------------------
    // WORKSTREAM C E2E: Demo Cash Collected (COD) -> Fulfilment -> Admin Initiate & Advance Delivery
    //                   + Global Catalogue HTTPS Image URL Create & Category Cleanup Verification
    // -------------------------------------------------------------------------
    await runCase('E2E C: Admin Demo Cash Collected -> Fulfilment -> Admin Delivery UI + Global Image URL & Category Cleanup', async () => {
      // 1. Admin opens New Global Product modal, verifies FRESH_PRODUCE/SNACKS are absent, and creates product with HTTPS image_url
      await adminPage.goto(`${sellerBaseUrl}/admin`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await adminPage.getByRole('button', { name: /Global Catalogue/i }).click();
      await adminPage.getByRole('button', { name: /New Global Product/i }).click();
      await adminPage.locator('#create-prod-category').waitFor({ timeout: 15000 });
      const categoryOptionValues = await adminPage.locator('#create-prod-category option').evaluateAll((opts) =>
        opts.map((o) => (o as HTMLOptionElement).value)
      );
      assert.equal(categoryOptionValues.includes('FRESH_PRODUCE'), false, 'FRESH_PRODUCE must not appear in Admin category dropdown');
      assert.equal(categoryOptionValues.includes('SNACKS'), false, 'SNACKS must not appear in Admin category dropdown');

      await adminPage.locator('#create-prod-name').fill('Amul Taaza Toned Milk');
      await adminPage.locator('#create-prod-category').selectOption('DAIRY');
      await adminPage.locator('#create-prod-unit').selectOption('ML');
      await adminPage.locator('#create-prod-quantity').fill('500');
      await adminPage.getByTestId('create-prod-image-url').fill('https://cdn.streetverse.example/global/amul-milk.jpg');
      await adminPage.getByRole('button', { name: 'Create Global Product' }).click();
      await adminPage.getByText('Amul Taaza Toned Milk').first().waitFor({ timeout: 15000 });
      await adminPage.screenshot({
        path: path.join(ARTIFACT_DIR, 'p2-14-admin-global-catalogue-image-url.png'),
        fullPage: true
      });

      // 2. Place a COD Priority Delivery order and Seller accepts it
      await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/stores/${storeId}/cart/items/${listingId}`,
        headers: { Authorization: `Bearer ${buyerTok}` },
        body: { quantity: 1 }
      });
      const codPlaced = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/stores/${storeId}/orders`,
        headers: { Authorization: `Bearer ${buyerTok}` },
        body: {
          paymentMethod: 'COD',
          fulfilmentOption: 'PRIORITY_DELIVERY',
          addressSnapshot: { line1: '21 Law College Rd, Pune', pincode: '411004' }
        }
      });
      assert.equal(codPlaced.statusCode, 201);
      const codOrderId = codPlaced.json.order.id as string;
      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${codOrderId}/accept`,
        headers: { Authorization: `Bearer ${orderOwnerTok}` },
        body: {}
      });

      // 3. Admin records Demo Cash Collected -> Approves Fulfilment -> Seller starts packing -> Admin initiates & delivers from Review Panel!
      await adminPage.getByTestId('admin-fulfilment-approval-tab').click();
      await adminPage.getByTestId('admin-demo-simulation-mode-badge').waitFor({ timeout: 15000 });
      await adminPage.getByTestId('admin-fulfilment-section-AWAITING_PAYMENT').click();
      await adminPage.getByTestId(`admin-review-order-${codOrderId}`).waitFor({ timeout: 25000 });
      await adminPage.getByTestId(`admin-review-order-${codOrderId}`).click();
      await adminPage.getByTestId(`admin-demo-cash-btn-${codOrderId}`).waitFor({ timeout: 15000 });
      await adminPage.getByTestId(`admin-demo-cash-btn-${codOrderId}`).click();
      await adminPage.getByTestId(`admin-demo-payment-reason-${codOrderId}`).fill('Demo cash collected for COD walkthrough');
      await adminPage.getByTestId(`admin-demo-payment-confirm-${codOrderId}`).click();
      await adminPage.getByTestId('review-demo-payment-evidence').waitFor({ timeout: 15000 });
      assert.equal((await adminPage.getByTestId('review-payment-status').innerText()).trim(), 'PENDING');

      // Approve fulfilment
      await adminPage.getByTestId(`admin-approve-fulfilment-${codOrderId}`).click();
      await adminPage.getByTestId(`admin-confirm-approve-${codOrderId}`).click();
      await adminPage.getByText(/verified & approved for store packing/i).first().waitFor({ timeout: 15000 });

      // Seller packs via API (simulating store owner clicking Start Packing) then Admin initiates & advances delivery via Admin UI
      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${codOrderId}/start-packing`,
        headers: { Authorization: `Bearer ${orderOwnerTok}` },
        body: {}
      });
      await adminPage.getByRole('button', { name: 'Refresh Order' }).click();
      await adminPage.getByTestId(`admin-initiate-delivery-${codOrderId}`).waitFor({ timeout: 15000 });
      await adminPage.getByTestId(`admin-initiate-delivery-${codOrderId}`).click();
      await adminPage.getByTestId(`admin-delivery-pickup-${codOrderId}`).waitFor({ timeout: 15000 });
      await adminPage.getByTestId(`admin-delivery-pickup-${codOrderId}`).click();
      await adminPage.getByTestId(`admin-delivery-ofd-${codOrderId}`).waitFor({ timeout: 15000 });
      await adminPage.getByTestId(`admin-delivery-ofd-${codOrderId}`).click();
      await adminPage.getByTestId(`admin-delivery-deliver-${codOrderId}`).waitFor({ timeout: 15000 });
      await adminPage.getByTestId(`admin-delivery-deliver-${codOrderId}`).click();
      await adminPage.getByText(/DELIVERED/i).first().waitFor({ timeout: 15000 });
      await adminPage.screenshot({
        path: path.join(ARTIFACT_DIR, 'p2-14-admin-demo-ops-delivered.png'),
        fullPage: true
      });

      // Buyer sees Demo Cash badge + DELIVERED + zero Salon/Turf copy on home page
      await buyerPage.goto(`${buyerBaseUrl}/orders/${codOrderId}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await buyerPage.getByTestId('order-payment-demo-approved-section').waitFor({ timeout: 20000 });
      await buyerPage.getByText(/DEMO CASH COLLECTED/i).first().waitFor({ timeout: 15000 });
      await buyerPage.getByText(/Delivered \(Demo\)/i).first().waitFor({ timeout: 15000 });

      await buyerPage.goto(`${buyerBaseUrl}/`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      const homeText = await buyerPage.locator('body').innerText();
      assert.equal(/Fresh Produce|Snacks|Salon|Book Slot|Turf/i.test(homeText), false, 'Home page must not contain deprecated categories/services');
    });

    assert.equal(pageErrors.length, 0, `Unexpected runtime pageerror(s): ${pageErrors.join(' | ')}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    await killProc(buyerProc);
    await killProc(sellerProc);
    for (const fn of cleanups.reverse()) await fn().catch(() => {});
    for (const p of pools) await p.end().catch(() => {});
    for (const c of containers) await runDocker(['rm', '-f', c]).catch(() => {});
  }

  const failed = results.filter((r) => !r.passed);
  console.log(`\n========== Phase 2.12 Browser E2E Results (${results.length - failed.length}/${results.length}) ==========`);
  for (const r of results) {
    console.log(`  ${r.passed ? 'PASS' : 'FAIL'} [${r.ms}ms] ${r.name}${r.error ? ` -> ${r.error}` : ''}`);
  }
  if (failed.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
