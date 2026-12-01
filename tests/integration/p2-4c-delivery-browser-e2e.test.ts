/**
 * Phase 2.4C — Simulated Third-Party Delivery Browser E2E
 *
 * Full-stack Playwright flow on disposable infrastructure:
 * Buyer checkout -> Seller accept -> Seller Ready for Pickup -> DEMO partner assigned
 * -> Buyer timeline -> Admin Delivery Operations pickup/out/delivered -> Buyer & Seller final state
 * -> exception + resolve + cancel + invalid transition + mobile layout.
 *
 * No external courier provider is contacted. This is an internal simulation only.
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

const execFileAsync = promisify(execFile);
const RESERVED_PORTS = new Set([3000, 3001, 5000, 5432, 5433, 5434, 6379, 6380, 8000]);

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
  method: 'GET' | 'POST' | 'PUT' | 'PATCH';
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
    const runId = crypto.randomBytes(4).toString('hex');
    const [custPort, merchPort, redisPort, apiPort, buyerPort, sellerPort] = await Promise.all([
      getFreePort(), getFreePort(), getFreePort(), getFreePort(), getFreePort(), getFreePort()
    ]);

    const custC = `sv-p24c-e2e-cust-${runId}`;
    const merchC = `sv-p24c-e2e-merch-${runId}`;
    const redisC = `sv-p24c-e2e-redis-${runId}`;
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
    await merchPool.query(fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/merchant-db/schema.sql'), 'utf8'));
    await runMerchantMigrations(merchPool);

    const kycDir = fs.mkdtempSync(path.join(os.tmpdir(), `sv-p24c-e2e-${runId}-`));
    cleanups.push(async () => fs.rmSync(kycDir, { recursive: true, force: true }));

    const jwtSecret = 'phase-24c-browser-e2e-secret-32chars!';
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
      notificationWorkerEnabled: false,
      deliverySimulationEnabled: true
    };

    const server = await startGatewayServer(config, {
      customerPool: custPool,
      merchantPool: merchPool,
      enableRedisAdapter: false,
      startNotificationWorker: false,
      skipMigrations: true
    });
    cleanups.push(async () => server.shutdown());

    // Seed buyer, seller, store, admin, product/listing/inventory
    const buyerId = crypto.randomUUID();
    await custPool.query(
      `INSERT INTO users(id, phone, full_name, email, home_address, is_verified)
       VALUES($1, '+919900660001', 'Delivery Browser Buyer', 'delivery.buyer@sv.test', '14 FC Road, Pune 411004', true)`,
      [buyerId]
    );
    const buyerTok = jwt.sign(
      { sub: buyerId, role: 'BUYER', email: 'delivery.buyer@sv.test', fullName: 'Delivery Browser Buyer', phone: '+919900660001' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-buyer', expiresIn: '2h' }
    );

    const adminId = crypto.randomUUID();
    const ownerId = crypto.randomUUID();
    await merchPool.query(
      `INSERT INTO admin_accounts(id, email, full_name, password_hash, role, status)
       VALUES($1, $2, 'Delivery Ops Admin', 'hash', 'ADMIN', 'ACTIVE')`,
      [adminId, `delivery.ops-${runId}@streetverse.test`]
    );
    await merchPool.query(
      `INSERT INTO seller_accounts(id, phone, email, is_email_verified, status)
       VALUES($1, '+919900660002', $2, true, 'ACTIVE')`,
      [ownerId, `delivery.owner-${runId}@sv.test`]
    );
    const adminTok = jwt.sign(
      { sub: adminId, role: 'ADMIN', principalType: ADMIN_ACCOUNT_PRINCIPAL_TYPE, email: `delivery.ops-${runId}@streetverse.test` },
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
       VALUES($1, 'Delivery E2E Mart', 'GROCERY', '8400000091', 's@upi', 'Kothrud', '411038', 18.5074, 73.8077, true, true)`,
      [storeId]
    );
    await merchPool.query(
      `INSERT INTO store_onboarding_profiles(merchant_id, business_name, category, status, approved_address, approved_pincode, approved_latitude, approved_longitude)
       VALUES($1, 'Delivery E2E Mart', 'GROCERY', 'APPROVED', 'Kothrud', '411038', 18.5074, 73.8077)`,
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
       VALUES($1, 'Delivery E2E Rice', 'delivery e2e rice', 'FarmFresh', 'PANTRY', '{"unit":"KG"}'::jsonb, 'ACTIVE')`,
      [prodId]
    );
    await merchPool.query(
      `INSERT INTO store_product_listings(id, merchant_id, catalogue_product_id, title, price, is_available, status, created_by_seller_account_id)
       VALUES($1, $2, $3, 'Delivery E2E Rice 1kg', 40, true, 'ACTIVE', $4)`,
      [listingId, storeId, prodId, ownerId]
    );
    await merchPool.query(
      `INSERT INTO store_listing_inventory(listing_id, merchant_id, allocated_quantity, reserved_quantity, stock_status)
       VALUES($1, $2, 1000, 0, 'IN_STOCK')`,
      [listingId, storeId]
    );

    buyerProc = startNextAppServer({ cwd: path.join(repoRoot, 'apps/buyer-web'), port: buyerPort, apiPort });
    sellerProc = startNextAppServer({ cwd: path.join(repoRoot, 'apps/seller-web'), port: sellerPort, apiPort });
    await Promise.all([
      waitForHttpReady(`${buyerBaseUrl}/`, 180000),
      waitForHttpReady(`${sellerBaseUrl}/`, 180000)
    ]);
    browser = await launchBrowser();

    const buyerCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await buyerCtx.addInitScript((tok) => {
      try {
        window.localStorage.setItem('streetverse_buyer_token', tok);
      } catch {
        /* noop */
      }
    }, buyerTok);
    const sellerCtx = await browser.newContext({ viewport: { width: 1320, height: 940 } });
    await sellerCtx.addInitScript(
      ({ tok, storeId: sid }) => {
        try {
          window.localStorage.setItem('streetverse_seller_token', tok);
          window.localStorage.setItem('streetverse_seller_selected_store_id', sid);
        } catch {
          /* noop */
        }
      },
      { tok: ownerTok, storeId }
    );
    const adminCtx = await browser.newContext({ viewport: { width: 1320, height: 940 } });
    await adminCtx.addInitScript((tok) => {
      try {
        window.localStorage.setItem('streetverse_admin_token', tok);
      } catch {
        /* noop */
      }
    }, adminTok);

    const buyerPage = await buyerCtx.newPage();
    const sellerPage = await sellerCtx.newPage();
    const adminPage = await adminCtx.newPage();
    const buyerAuth = { Authorization: `Bearer ${buyerTok}` };

    async function placeViaApi(): Promise<string> {
      const add = await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/stores/${storeId}/cart/items/${listingId}`,
        headers: buyerAuth,
        body: { quantity: 1 }
      });
      assert.equal(add.statusCode, 200, JSON.stringify(add.json));
      const placed = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/stores/${storeId}/orders`,
        headers: buyerAuth,
        body: { paymentMethod: 'COD', addressSnapshot: { line1: '14 FC Road', city: 'Pune', pincode: '411004' } }
      });
      assert.equal(placed.statusCode, 201, JSON.stringify(placed.json));
      return String(placed.json.order.id);
    }

    async function acceptViaApi(orderId: string) {
      const res = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${orderId}/accept`,
        headers: { Authorization: `Bearer ${ownerTok}` }
      });
      assert.equal(res.statusCode, 200, JSON.stringify(res.json));
    }

    async function readyViaApi(orderId: string): Promise<any> {
      const res = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${orderId}/ready-for-pickup`,
        headers: { Authorization: `Bearer ${ownerTok}` },
        body: {}
      });
      assert.equal(res.statusCode, 201, JSON.stringify(res.json));
      return res.json.delivery;
    }

    let mainOrderId = '';
    let mainRef = '';
    let mainDeliveryId = '';

    // ------------------------------------------------------------------
    // 1. Buyer checkout (real UI) -> Seller accept -> Ready for Pickup (real UI)
    // ------------------------------------------------------------------
    await runCase('1. Buyer checkout, Seller acceptance and Mark Ready for Pickup (real UI)', async () => {
      await buyerPage.goto(`${buyerBaseUrl}/stores/${storeId}/products/${listingId}`, {
        waitUntil: 'domcontentloaded',
        timeout: 120000
      });
      await buyerPage.getByText('Delivery E2E Rice 1kg').first().waitFor({ timeout: 30000 });
      await buyerPage.getByRole('button', { name: /Add to Cart/i }).click();
      await buyerPage.goto(`${buyerBaseUrl}/checkout`, { waitUntil: 'domcontentloaded', timeout: 120000 });
      await buyerPage.getByTestId('place-order-btn').waitFor({ timeout: 20000 });
      await buyerPage.getByTestId('place-order-btn').click();
      await buyerPage.waitForURL(/\/orders\/[0-9a-f-]+/i, { timeout: 30000 });
      mainOrderId = buyerPage.url().match(/\/orders\/([0-9a-f-]+)/i)?.[1] || '';
      assert.ok(mainOrderId, 'buyer placed order via checkout UI');

      await sellerPage.goto(`${sellerBaseUrl}/?tab=ORDERS`, { waitUntil: 'domcontentloaded', timeout: 120000 });
      await sellerPage.getByTestId(`seller-order-card-${mainOrderId}`).waitFor({ timeout: 30000 });
      await sellerPage
        .getByTestId(`seller-order-card-${mainOrderId}`)
        .getByRole('button', { name: /Inspect Details/i })
        .click();
      await sellerPage.getByTestId('seller-accept-order-btn').click();
      await sellerPage.getByRole('button', { name: 'Confirm Accept Order' }).click();
      await sellerPage.getByText(/accepted \(ACCEPTED\)/i).first().waitFor({ timeout: 20000 });

      await sellerPage.getByTestId('seller-mark-ready').waitFor({ timeout: 25000 });
      await sellerPage.getByTestId('seller-mark-ready').click();
      await sellerPage.getByText(/DEMO delivery SV-DEMO-\d{4,}/i).first().waitFor({ timeout: 20000 });

      const row = await merchPool.query(
        `SELECT d.* FROM delivery_simulations d WHERE d.order_id=$1`,
        [mainOrderId]
      );
      assert.equal(row.rows.length, 1, 'delivery persisted from Seller UI');
      mainRef = row.rows[0].partner_reference;
      mainDeliveryId = row.rows[0].id;
      assert.match(mainRef, /^SV-DEMO-\d{4,}$/);
      assert.equal(row.rows[0].status, 'PARTNER_ASSIGNED');

      const events = await merchPool.query(
        `SELECT new_status FROM delivery_simulation_events WHERE delivery_simulation_id=$1 ORDER BY event_sequence ASC`,
        [mainDeliveryId]
      );
      assert.deepEqual(events.rows.map((r: any) => r.new_status), ['READY_FOR_PICKUP', 'PARTNER_ASSIGNED']);

      await sellerPage.getByText(mainRef).first().waitFor({ timeout: 15000 });
      await sellerPage.getByText('Partner Assigned').first().waitFor({ timeout: 15000 });
    });

    // ------------------------------------------------------------------
    // 2. Buyer sees persisted DEMO delivery + timeline
    // ------------------------------------------------------------------
    await runCase('2. Buyer sees DEMO delivery card, partner reference and timeline', async () => {
      await buyerPage.goto(`${buyerBaseUrl}/orders/${mainOrderId}`, { waitUntil: 'domcontentloaded', timeout: 120000 });
      await buyerPage.getByTestId('buyer-delivery-card').waitFor({ timeout: 25000 });
      await buyerPage.getByTestId('delivery-demo-badge').waitFor();
      assert.ok((await buyerPage.getByTestId('delivery-demo-badge').innerText()).includes('DEMO SIMULATION'));
      await buyerPage.getByTestId('delivery-partner-reference').waitFor();
      assert.equal(await buyerPage.getByTestId('delivery-partner-reference').innerText(), mainRef);
      await buyerPage.getByText('StreetVerse Demo Logistics').first().waitFor();
      assert.ok((await buyerPage.getByTestId('delivery-status-label').innerText()).includes('Delivery Partner Assigned'));
      await buyerPage.getByTestId('delivery-step-READY_FOR_PICKUP').waitFor();
      assert.equal(
        await buyerPage.getByTestId('delivery-step-PARTNER_ASSIGNED').getAttribute('data-state'),
        'current'
      );
      assert.equal(
        await buyerPage.getByTestId('delivery-step-DELIVERED').getAttribute('data-state'),
        'pending'
      );
      const content = await buyerPage.locator('body').innerText();
      assert.ok(/simulated/i.test(content), 'simulation disclosure visible');
      const cardText = await buyerPage.getByTestId('buyer-delivery-card').innerText();
      assert.ok(!/\bGPS\b|live tracking|\bETA\b/i.test(cardText), 'no fabricated live tracking/ETA');
    });

    // ------------------------------------------------------------------
    // 3-5. Admin Delivery Operations: pickup, out for delivery, delivered
    // ------------------------------------------------------------------
    await runCase('3. Admin opens Delivery Operations and sees persisted summary/list/detail', async () => {
      await adminPage.goto(`${sellerBaseUrl}/admin?tab=DELIVERIES`, { waitUntil: 'domcontentloaded', timeout: 120000 });
      await adminPage.getByText('Delivery Operations').first().waitFor({ timeout: 30000 });
      await adminPage.getByTestId('delivery-summary-total').waitFor({ timeout: 20000 });
      await adminPage.getByTestId(`delivery-open-${mainRef}`).waitFor({ timeout: 25000 });
      await adminPage.getByTestId(`delivery-open-${mainRef}`).click();
      await adminPage.getByTestId('delivery-detail').waitFor();
      await adminPage.getByTestId('delivery-event-PARTNER_ASSIGNED').waitFor();
      const detailText = await adminPage.getByTestId('delivery-detail').innerText();
      assert.ok(detailText.includes(mainRef));
      assert.ok(/DEMO SIMULATION/i.test(detailText));
      assert.ok(detailText.includes('Delivery E2E Mart'));
      assert.ok(detailText.includes('Delivery Browser Buyer'));
    });

    await runCase('4. Admin simulates pickup then out for delivery', async () => {
      await adminPage.getByTestId('delivery-action-pickup').click();
      await adminPage.getByTestId('delivery-event-PICKED_UP').waitFor({ timeout: 15000 });
      await adminPage.getByTestId('delivery-action-out').click();
      await adminPage.getByTestId('delivery-event-OUT_FOR_DELIVERY').waitFor({ timeout: 15000 });

      const row = await merchPool.query(
        `SELECT status, picked_up_at, out_for_delivery_at FROM delivery_simulations WHERE id=$1`,
        [mainDeliveryId]
      );
      assert.equal(row.rows[0].status, 'OUT_FOR_DELIVERY');
      assert.ok(row.rows[0].picked_up_at);
      assert.ok(row.rows[0].out_for_delivery_at);

      // Buyer observes the persisted state after an explicit refresh (polling fallback also exists).
      await buyerPage.goto(`${buyerBaseUrl}/orders/${mainOrderId}`, { waitUntil: 'domcontentloaded', timeout: 120000 });
      await buyerPage.getByTestId('buyer-delivery-card').waitFor({ timeout: 20000 });
      await buyerPage.getByTestId('delivery-refresh').click();
      await buyerPage.getByText('Out for Delivery').first().waitFor({ timeout: 20000 });
      assert.equal(
        await buyerPage.getByTestId('delivery-step-OUT_FOR_DELIVERY').getAttribute('data-state'),
        'current'
      );

      // Seller sees the same state.
      await sellerPage.goto(`${sellerBaseUrl}/?tab=ORDERS`, { waitUntil: 'domcontentloaded', timeout: 120000 });
      await sellerPage.getByTestId(`seller-order-card-${mainOrderId}`).waitFor({ timeout: 25000 });
      await sellerPage
        .getByTestId(`seller-order-card-${mainOrderId}`)
        .getByRole('button', { name: /Inspect Details/i })
        .click();
      await sellerPage.getByTestId('seller-delivery-refresh').waitFor({ timeout: 20000 });
      await sellerPage.getByTestId('seller-delivery-refresh').click();
      await sellerPage.getByText('Out for Delivery').first().waitFor({ timeout: 20000 });
    });

    await runCase('5. Admin confirms delivery completion; Buyer and Seller see Delivered', async () => {
      await adminPage.getByTestId('delivery-action-deliver').click();
      await adminPage.getByTestId('delivery-confirm-action').click();
      await adminPage.getByTestId('delivery-event-DELIVERED').waitFor({ timeout: 15000 });

      const row = await merchPool.query(
        `SELECT status, delivered_at FROM delivery_simulations WHERE id=$1`,
        [mainDeliveryId]
      );
      assert.equal(row.rows[0].status, 'DELIVERED');
      assert.ok(row.rows[0].delivered_at);

      await buyerPage.goto(`${buyerBaseUrl}/orders/${mainOrderId}`, { waitUntil: 'domcontentloaded', timeout: 120000 });
      await buyerPage.getByTestId('buyer-delivery-card').waitFor({ timeout: 20000 });
      await buyerPage.getByTestId('delivery-refresh').click();
      await buyerPage.getByText('Delivered').first().waitFor({ timeout: 20000 });
      assert.equal(
        await buyerPage.getByTestId('delivery-step-DELIVERED').getAttribute('data-state'),
        'complete'
      );

      await sellerPage.goto(`${sellerBaseUrl}/?tab=ORDERS`, { waitUntil: 'domcontentloaded', timeout: 120000 });
      await sellerPage.getByTestId(`seller-order-card-${mainOrderId}`).waitFor({ timeout: 25000 });
      await sellerPage
        .getByTestId(`seller-order-card-${mainOrderId}`)
        .getByRole('button', { name: /Inspect Details/i })
        .click();
      await sellerPage.getByTestId('seller-delivery-refresh').waitFor({ timeout: 20000 });
      await sellerPage.getByTestId('seller-delivery-refresh').click();
      await sellerPage.getByText('Delivered').first().waitFor({ timeout: 20000 });

      const events = await merchPool.query(
        `SELECT new_status FROM delivery_simulation_events WHERE delivery_simulation_id=$1 ORDER BY event_sequence ASC`,
        [mainDeliveryId]
      );
      assert.deepEqual(events.rows.map((r: any) => r.new_status), [
        'READY_FOR_PICKUP',
        'PARTNER_ASSIGNED',
        'PICKED_UP',
        'OUT_FOR_DELIVERY',
        'DELIVERED'
      ]);

      // Delivery never changes order status or payment.
      const orderRow = await merchPool.query(
        `SELECT status, payment_status, total_minor FROM buyer_orders WHERE id=$1`,
        [mainOrderId]
      );
      assert.equal(orderRow.rows[0].status, 'ACCEPTED');
      assert.equal(orderRow.rows[0].payment_status, 'PENDING');
    });

    // ------------------------------------------------------------------
    // 6. Exception + resolve + cancel path in the Admin UI
    // ------------------------------------------------------------------
    let exceptionOrderId = '';
    let exceptionRef = '';
    let exceptionDeliveryId = '';
    await runCase('6. Admin records and resolves a delivery exception; Buyer sees exception details', async () => {
      exceptionOrderId = await placeViaApi();
      await acceptViaApi(exceptionOrderId);
      const delivery = await readyViaApi(exceptionOrderId);
      exceptionRef = delivery.partnerReference;
      exceptionDeliveryId = delivery.id;

      await adminPage.reload({ waitUntil: 'domcontentloaded', timeout: 120000 });
      await adminPage.getByTestId(`delivery-open-${exceptionRef}`).waitFor({ timeout: 30000 });
      await adminPage.getByTestId(`delivery-open-${exceptionRef}`).click();
      await adminPage.getByTestId('delivery-action-exception').click();
      await adminPage.getByTestId('delivery-exception-reason').fill('Demo rider could not reach the gate');
      await adminPage.getByTestId('delivery-confirm-action').click();
      await adminPage.getByTestId('delivery-event-DELIVERY_EXCEPTION').waitFor({ timeout: 15000 });

      const row = await merchPool.query(
        `SELECT status, exception_reason FROM delivery_simulations WHERE id=$1`,
        [exceptionDeliveryId]
      );
      assert.equal(row.rows[0].status, 'DELIVERY_EXCEPTION');
      assert.equal(row.rows[0].exception_reason, 'Demo rider could not reach the gate');

      await buyerPage.goto(`${buyerBaseUrl}/orders/${exceptionOrderId}`, {
        waitUntil: 'domcontentloaded',
        timeout: 120000
      });
      await buyerPage.getByTestId('buyer-delivery-card').waitFor({ timeout: 25000 });
      await buyerPage.getByText('Delivery exception recorded').first().waitFor({ timeout: 15000 });
      await buyerPage.getByText('Demo rider could not reach the gate').first().waitFor();
      assert.equal(
        await buyerPage.getByTestId('delivery-step-OUT_FOR_DELIVERY').getAttribute('data-state'),
        'pending'
      );

      // Invalid transition from exception (deliver) is rejected by the backend.
      const invalid = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/deliveries/${exceptionDeliveryId}/deliver`,
        headers: { Authorization: `Bearer ${adminTok}` }
      });
      assert.equal(invalid.statusCode, 409, JSON.stringify(invalid.json));
      assert.equal(invalid.json.code, 'INVALID_DELIVERY_TRANSITION');

      // Resolve then cancel through the Admin UI.
      await adminPage.getByTestId('delivery-action-resolve').click();
      await adminPage.getByTestId('delivery-confirm-action').click();
      await waitForUntil(async () => {
        const r = await merchPool.query(
          `SELECT status FROM delivery_simulations WHERE id=$1`,
          [exceptionDeliveryId]
        );
        return r.rows[0].status === 'PARTNER_ASSIGNED';
      }, 15000, 'Exception did not resolve');

      await adminPage.getByTestId('delivery-action-cancel').click();
      await adminPage.getByTestId('delivery-exception-reason').fill('Demo delivery cancelled by operations');
      await adminPage.getByTestId('delivery-confirm-action').click();
      await adminPage.getByTestId('delivery-event-CANCELLED').waitFor({ timeout: 15000 });

      const cancelled = await merchPool.query(
        `SELECT status, cancelled_at FROM delivery_simulations WHERE id=$1`,
        [exceptionDeliveryId]
      );
      assert.equal(cancelled.rows[0].status, 'CANCELLED');
      assert.ok(cancelled.rows[0].cancelled_at);

      await buyerPage.goto(`${buyerBaseUrl}/orders/${exceptionOrderId}`, {
        waitUntil: 'domcontentloaded',
        timeout: 120000
      });
      await buyerPage.getByTestId('buyer-delivery-card').waitFor({ timeout: 20000 });
      await buyerPage.getByTestId('delivery-refresh').click();
      await buyerPage.getByText('Delivery Cancelled').first().waitFor({ timeout: 20000 });

      // Delivery cancellation does not cancel/alter the underlying order or payment.
      const orderRow = await merchPool.query(
        `SELECT status, payment_status FROM buyer_orders WHERE id=$1`,
        [exceptionOrderId]
      );
      assert.equal(orderRow.rows[0].status, 'ACCEPTED');
      assert.equal(orderRow.rows[0].payment_status, 'PENDING');
    });

    // ------------------------------------------------------------------
    // 7. Unauthorized manipulation + terminal action disabled
    // ------------------------------------------------------------------
    await runCase('7. Unauthorized users cannot manipulate delivery state', async () => {
      const buyerAttempt = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/deliveries/${exceptionDeliveryId}/pickup`,
        headers: buyerAuth
      });
      assert.ok([401, 403].includes(buyerAttempt.statusCode));

      const sellerAttempt = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/deliveries/${mainDeliveryId}/pickup`,
        headers: { Authorization: `Bearer ${ownerTok}` }
      });
      assert.ok([401, 403].includes(sellerAttempt.statusCode));

      const otherBuyerId = crypto.randomUUID();
      const otherBuyerTok = jwt.sign(
        { sub: otherBuyerId, role: 'BUYER', email: 'other.delivery@sv.test', fullName: 'Other Buyer' },
        jwtSecret,
        { issuer: 'streetverse-api', audience: 'streetverse-buyer', expiresIn: '1h' }
      );
      const otherBuyerRead = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/orders/${mainOrderId}/delivery`,
        headers: { Authorization: `Bearer ${otherBuyerTok}` }
      });
      assert.equal(otherBuyerRead.statusCode, 404);

      // Delivered is terminal: the UI disables pickup and the API rejects it.
      await adminPage.reload({ waitUntil: 'domcontentloaded', timeout: 120000 });
      await adminPage.getByTestId(`delivery-open-${mainRef}`).waitFor({ timeout: 30000 });
      await adminPage.getByTestId(`delivery-open-${mainRef}`).click();
      await adminPage.getByTestId('delivery-action-pickup').waitFor();
      assert.equal(await adminPage.getByTestId('delivery-action-pickup').isDisabled(), true);

      const latePickup = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/deliveries/${mainDeliveryId}/pickup`,
        headers: { Authorization: `Bearer ${adminTok}` }
      });
      assert.equal(latePickup.statusCode, 409, 'terminal delivery cannot go back to pickup');
      assert.equal(latePickup.json.code, 'INVALID_DELIVERY_TRANSITION');
    });

    // ------------------------------------------------------------------
    // 8. Mobile layout at 390x844
    // ------------------------------------------------------------------
    await runCase('8. Buyer and Admin layouts are usable at 390x844 without horizontal overflow', async () => {
      await buyerPage.setViewportSize({ width: 390, height: 844 });
      await buyerPage.goto(`${buyerBaseUrl}/orders/${mainOrderId}`, { waitUntil: 'domcontentloaded', timeout: 120000 });
      await buyerPage.getByTestId('buyer-delivery-card').waitFor({ timeout: 25000 });
      const buyerOverflow = await buyerPage.evaluate('document.documentElement.scrollWidth - window.innerWidth');
      assert.ok(buyerOverflow <= 2, `buyer no horizontal overflow (got ${buyerOverflow}px)`);
      assert.equal(await buyerPage.getByTestId('delivery-timeline').isVisible(), true);

      await adminPage.setViewportSize({ width: 390, height: 844 });
      await adminPage.reload({ waitUntil: 'domcontentloaded', timeout: 120000 });
      await adminPage.getByTestId('delivery-summary-total').waitFor({ timeout: 30000 });
      const adminOverflow = await adminPage.evaluate('document.documentElement.scrollWidth - window.innerWidth');
      assert.ok(adminOverflow <= 2, `admin no horizontal overflow (got ${adminOverflow}px)`);
      await adminPage.getByTestId(`delivery-card-${mainRef}`).waitFor({ timeout: 20000 });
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

  console.log('\n========== Phase 2.4C Browser E2E Results ==========');
  let passed = 0;
  for (const r of results) {
    console.log(`  ${r.passed ? 'PASS' : 'FAIL'} [${r.ms}ms] ${r.name}${r.error ? ` | ${r.error}` : ''}`);
    if (r.passed) passed++;
  }
  console.log(`Total: ${passed}/${results.length} passed`);
  if (passed !== results.length) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal Phase 2.4C browser test error:', err);
  process.exit(1);
});
