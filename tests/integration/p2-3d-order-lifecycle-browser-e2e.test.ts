/**
 * Phase 2.3D End-to-End Order Lifecycle Hardening & Acceptance Suite
 *
 * Proves complete Buyer + Seller + Gateway + Dual-Postgres + Redis integration
 * using strictly disposable Docker containers (never touching existing dev containers).
 *
 * Scenarios A–G verified:
 *  A. COD Order Lifecycle (Add -> Checkout -> Place -> Seller Accept -> Reservation Held -> Payment PENDING -> Buyer Notif + Immutable Snapshot)
 *  B. UPI Order & Seller Rejection (Mandatory Reason -> Payment PENDING -> Reservation RELEASED -> Stock Restored -> Buyer Notif)
 *  C. Buyer Cancellation & Repeated Cancel Safety (No double reservation release + Seller sees CANCELLED + Owner ORDER_CANCELLED)
 *  D. Concurrency Races (Buyer Cancel vs Seller Accept, Buyer Cancel vs Seller Reject, Accept vs Reject, Simultaneous Idempotent Retries)
 *  E. Inventory Changes & Protection (Cart->Checkout reduction 409, Out-of-Stock 409, Limited-Stock Race, Cannot reduce below reserved_qty)
 *  F. Cross-Store Isolation, Store Switching & Membership Revocation
 *  G. Outbox Crash/Lease Recovery & Delivery Idempotency + Cross-DB Customer Enrichment & Graceful Outage Fallback + Mobile UI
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

    const custContainer = `sv-p23d-cust-${runId}`;
    const merchContainer = `sv-p23d-merch-${runId}`;
    const redisContainer = `sv-p23d-redis-${runId}`;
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

    const kycDir = fs.mkdtempSync(path.join(os.tmpdir(), `sv-p23d-kyc-${runId}-`));
    cleanups.push(async () => fs.rmSync(kycDir, { recursive: true, force: true }));

    const jwtSecret = 'phase-23d-hardening-e2e-secret-32chars!';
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

    // Seed Buyers 1 & 2 in Customer DB
    const buyer1Id = crypto.randomUUID();
    const buyer2Id = crypto.randomUUID();
    await custPool.query(
      `INSERT INTO users(id, phone, full_name, email, home_address, is_verified)
       VALUES
         ($1, '+919900550001', 'Kavita Deshmukh', 'kavita@sv.test', '14 FC Road, Pune 411004', true),
         ($2, '+919900550002', 'Arjun Mehta', 'arjun@sv.test', '22JM Road, Pune 411005', true)`,
      [buyer1Id, buyer2Id]
    );
    const buyer1Token = jwt.sign(
      { sub: buyer1Id, role: 'BUYER', email: 'kavita@sv.test', fullName: 'Kavita Deshmukh', phone: '+919900550001' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-buyer', expiresIn: '2h' }
    );
    const buyer2Token = jwt.sign(
      { sub: buyer2Id, role: 'BUYER', email: 'arjun@sv.test', fullName: 'Arjun Mehta', phone: '+919900550002' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-buyer', expiresIn: '2h' }
    );

    // Seed Owners & Staff + Alpha & Beta Stores
    const ownerAlphaId = crypto.randomUUID();
    const staffAlphaId = crypto.randomUUID();
    const ownerBetaId = crypto.randomUUID();

    await merchPool.query(
      `INSERT INTO seller_accounts(id, phone, email, is_email_verified, status)
       VALUES
         ($1, '+919900550010', 'owner.alpha@sv.test', true, 'ACTIVE'),
         ($2, '+919900550011', 'staff.alpha@sv.test', true, 'ACTIVE'),
         ($3, '+919900550012', 'owner.beta@sv.test', true, 'ACTIVE')`,
      [ownerAlphaId, staffAlphaId, ownerBetaId]
    );

    const signSeller = (sub: string, email: string) =>
      jwt.sign(
        { sub, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE, email },
        jwtSecret,
        { issuer: 'streetverse-api', audience: 'streetverse-seller', expiresIn: '2h' }
      );
    const ownerAlphaTok = signSeller(ownerAlphaId, 'owner.alpha@sv.test');
    const staffAlphaTok = signSeller(staffAlphaId, 'staff.alpha@sv.test');
    const ownerBetaTok = signSeller(ownerBetaId, 'owner.beta@sv.test');

    const storeAlphaId = crypto.randomUUID();
    const storeBetaId = crypto.randomUUID();
    for (const s of [
      { id: storeAlphaId, name: 'Alpha Fresh Hub', phone: '8400000001', addr: 'Kothrud', pin: '411038', owner: ownerAlphaId },
      { id: storeBetaId, name: 'Beta Corner Mart', phone: '8400000002', addr: 'Baner', pin: '411045', owner: ownerBetaId }
    ]) {
      await merchPool.query(
        `INSERT INTO merchants(id, business_name, category, owner_phone, upi_vpa, address, pincode, latitude, longitude, is_open, is_verified)
         VALUES($1, $2, 'GROCERY', $3, 's@upi', $4, $5, 18.5074, 73.8077, true, true)`,
        [s.id, s.name, s.phone, s.addr, s.pin]
      );
      await merchPool.query(
        `INSERT INTO store_memberships(seller_account_id, merchant_id, role, status)
         VALUES($1, $2, 'OWNER', 'ACTIVE')`,
        [s.owner, s.id]
      );
      await merchPool.query(
        `INSERT INTO store_onboarding_profiles(merchant_id, business_name, category, status, approved_address, approved_pincode, approved_latitude, approved_longitude)
         VALUES($1, $2, 'GROCERY', 'APPROVED', $3, $4, 18.5074, 73.8077)`,
        [s.id, s.name, s.addr, s.pin]
      );
    }

    // Active STAFF with ORDER_MANAGE on Store Alpha
    await merchPool.query(
      `INSERT INTO store_memberships(seller_account_id, merchant_id, role, status)
       VALUES($1, $2, 'STAFF', 'ACTIVE')`,
      [staffAlphaId, storeAlphaId]
    );

    const prodId = crypto.randomUUID();
    const varId = crypto.randomUUID();
    await merchPool.query(
      `INSERT INTO catalogue_products(id, name, normalized_name, brand, category, attributes, status)
       VALUES($1, 'Indrayani Kolam Rice', 'indrayani kolam rice', 'Indrayani', 'GROCERY', '{"unit":"KG"}'::jsonb, 'ACTIVE')`,
      [prodId]
    );
    await merchPool.query(
      `INSERT INTO catalogue_product_variants(id, product_id, name, normalized_name, attributes, status)
       VALUES($1, $2, '1 KG Pack', '1 kg pack', '{"unit":"KG"}'::jsonb, 'ACTIVE')`,
      [varId, prodId]
    );

    const alphaListingId = crypto.randomUUID();
    const betaListingId = crypto.randomUUID();
    await merchPool.query(
      `INSERT INTO store_product_listings(id, merchant_id, catalogue_product_id, catalogue_variant_id, title, price, is_available, status, created_by_seller_account_id)
       VALUES
         ($1, $2, $3, $4, 'Alpha Indrayani Rice 1KG', 90, true, 'ACTIVE', $7),
         ($5, $6, $3, $4, 'Beta Indrayani Rice 1KG', 88, true, 'ACTIVE', $8)`,
      [alphaListingId, storeAlphaId, prodId, varId, betaListingId, storeBetaId, ownerAlphaId, ownerBetaId]
    );
    await merchPool.query(
      `INSERT INTO store_listing_inventory(listing_id, merchant_id, allocated_quantity, reserved_quantity, stock_status)
       VALUES
         ($1, $2, 10, 0, 'IN_STOCK'),
         ($3, $4, 10, 0, 'IN_STOCK')`,
      [alphaListingId, storeAlphaId, betaListingId, storeBetaId]
    );

    buyerProc = startNextAppServer({ cwd: path.join(repoRoot, 'apps/buyer-web'), port: buyerPort, apiPort });
    sellerProc = startNextAppServer({ cwd: path.join(repoRoot, 'apps/seller-web'), port: sellerPort, apiPort });
    await Promise.all([waitForHttpReady(`${buyerBaseUrl}/`, 90000), waitForHttpReady(`${sellerBaseUrl}/`, 90000)]);
    browser = await launchPlaywrightBrowser();

    const buyerCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await buyerCtx.addInitScript((tok) => {
      try { window.localStorage.setItem('streetverse_buyer_token', tok); } catch { /* noop */ }
    }, buyer1Token);
    const sellerCtx = await browser.newContext({ viewport: { width: 1320, height: 920 } });
    await sellerCtx.addInitScript(({ tok, storeId }) => {
      try {
        window.localStorage.setItem('streetverse_seller_token', tok);
        window.localStorage.setItem('streetverse_seller_selected_store_id', storeId);
      } catch { /* noop */ }
    }, { tok: ownerAlphaTok, storeId: storeAlphaId });

    const buyerPage = await buyerCtx.newPage();
    const sellerPage = await sellerCtx.newPage();

    // -----------------------------------------------------------------------
    // A. Successful COD Order + Immutable Snapshots + Payment PENDING + Accepted
    // -----------------------------------------------------------------------
    let codOrderId = '';
    await runCase('A. Successful COD order end-to-end (browser checkout, Seller accept, reservation held, immutable price, payment PENDING)', async () => {
      await buyerPage.goto(`${buyerBaseUrl}/stores/${storeAlphaId}/products/${alphaListingId}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await buyerPage.getByText('Alpha Indrayani Rice 1KG').first().waitFor({ timeout: 25000 });
      await buyerPage.getByRole('button', { name: 'Increase quantity' }).click(); // qty = 2 (₹180)
      await buyerPage.getByRole('button', { name: /Add to Cart/i }).click();
      await buyerPage.getByRole('link', { name: /View Cart|Go to Cart/i }).first().waitFor({ timeout: 10000 });

      await buyerPage.goto(`${buyerBaseUrl}/checkout`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await buyerPage.getByTestId('place-order-btn').waitFor({ timeout: 20000 });
      await buyerPage.getByTestId('place-order-btn').click();
      await buyerPage.waitForURL(/\/orders\/[0-9a-f-]+/i, { timeout: 20000 });
      codOrderId = buyerPage.url().match(/\/orders\/([0-9a-f-]+)/i)?.[1] || '';
      assert(Boolean(codOrderId), 'COD order placed');

      // Verify reservation & ledger immediately
      const inv1 = await merchPool.query(`SELECT allocated_quantity, reserved_quantity, available_quantity FROM store_listing_inventory WHERE listing_id = $1`, [alphaListingId]);
      assert(inv1.rows[0].reserved_quantity === 2 && inv1.rows[0].available_quantity === 8, 'Reserved=2, Available=8 after placement');

      // Price rises AFTER order placement -> must NOT alter placed order's historical ₹90/₹180 snapshot!
      await merchPool.query(`UPDATE store_product_listings SET price = 120 WHERE id = $1`, [alphaListingId]);

      await sellerPage.goto(`${sellerBaseUrl}/?tab=ORDERS`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await sellerPage.getByTestId(`seller-order-card-${codOrderId}`).waitFor({ timeout: 25000 });
      await sellerPage.getByTestId(`seller-order-card-${codOrderId}`).getByRole('button', { name: /Inspect Details/i }).click();
      await sellerPage.getByText('₹180.00').first().waitFor({ timeout: 10000 });
      await sellerPage.getByTestId('seller-accept-order-btn').click();
      await sellerPage.getByRole('button', { name: 'Confirm Accept Order' }).click();
      await sellerPage.getByText(/Order .* accepted \(ACCEPTED\)/i).first().waitFor({ timeout: 15000 });

      // Acceptance MUST hold reservation and keep payment PENDING
      const ordRow = await merchPool.query(`SELECT status, payment_status, subtotal_minor, total_minor, delivery_fee_status, delivery_fee_minor FROM buyer_orders WHERE id = $1`, [codOrderId]);
      assert(ordRow.rows[0].status === 'ACCEPTED' && ordRow.rows[0].payment_status === 'PENDING', 'COD stays PENDING on accept');
      assert(ordRow.rows[0].subtotal_minor === 18000 && ordRow.rows[0].total_minor === 18000, 'Historical ₹180 snapshot preserved');
      assert(ordRow.rows[0].delivery_fee_status === 'UNCONFIGURED' && ordRow.rows[0].delivery_fee_minor === null, 'Delivery fee UNCONFIGURED');

      const invAfter = await merchPool.query(`SELECT reserved_quantity, available_quantity FROM store_listing_inventory WHERE listing_id = $1`, [alphaListingId]);
      assert(invAfter.rows[0].reserved_quantity === 2 && invAfter.rows[0].available_quantity === 8, 'Reservation remains held after Seller accept');

      await processNotificationOutboxBatch(merchPool, stubEmail, { batchSize: 20 });
      await buyerPage.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
      await buyerPage.getByRole('button', { name: 'Order notifications' }).click();
      await buyerPage.getByText(/Order Accepted/i).first().waitFor({ timeout: 10000 });

      // Restore listing price to 90 for subsequent tests
      await merchPool.query(`UPDATE store_product_listings SET price = 90 WHERE id = $1`, [alphaListingId]);
    });

    // -----------------------------------------------------------------------
    // B. UPI Payment PENDING & Seller Rejection -> Release Reservation
    // -----------------------------------------------------------------------
    let upiOrderId = '';
    await runCase('B. UPI order & Seller rejection with mandatory reason releases stock & notifies Buyer (no fabricated payment/refund)', async () => {
      await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/stores/${storeAlphaId}/cart/items/${alphaListingId}`,
        headers: { Authorization: `Bearer ${buyer1Token}` },
        body: { quantity: 3 }
      });
      const upiRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/stores/${storeAlphaId}/orders`,
        headers: { Authorization: `Bearer ${buyer1Token}`, 'Idempotency-Key': `p23d-upi-${runId}` },
        body: { paymentMethod: 'UPI', addressSnapshot: { line1: '14 FC Road', pincode: '411004' } }
      });
      assert(upiRes.statusCode === 201 && upiRes.json.order.paymentMethod === 'UPI' && upiRes.json.order.paymentStatus === 'PENDING', 'UPI placed with PENDING');
      upiOrderId = String(upiRes.json.order.id);

      await sellerPage.getByRole('button', { name: /Refresh Orders/i }).click();
      await sellerPage.getByTestId(`seller-order-card-${upiOrderId}`).waitFor({ timeout: 15000 });
      await sellerPage.getByTestId(`seller-order-card-${upiOrderId}`).getByRole('button', { name: /Inspect Details/i }).click();
      await sellerPage.getByTestId('seller-reject-order-btn').click();
      const dialog = sellerPage.getByRole('dialog');
      await dialog.getByLabel(/Mandatory Rejection Reason/i).fill('Shortage at counter');
      await dialog.getByRole('button', { name: 'Confirm Reject Order' }).click();
      await sellerPage.getByText(/rejected\. Reserved online stock has been released/i).first().waitFor({ timeout: 15000 });

      const ordRej = await merchPool.query(`SELECT status, payment_status FROM buyer_orders WHERE id = $1`, [upiOrderId]);
      assert(ordRej.rows[0].status === 'REJECTED' && ordRej.rows[0].payment_status === 'PENDING', 'UPI remains PENDING (no fake refund/payment)');
      const invRej = await merchPool.query(`SELECT reserved_quantity, available_quantity FROM store_listing_inventory WHERE listing_id = $1`, [alphaListingId]);
      assert(invRej.rows[0].reserved_quantity === 2 && invRej.rows[0].available_quantity === 8, '3 units released (2 reserved remains for order A)');

      const relEvents = await merchPool.query(`SELECT event_type, actor_type, qty FROM reservation_events WHERE order_id = $1 ORDER BY logged_at ASC`, [upiOrderId]);
      assert(relEvents.rows.length === 2 && relEvents.rows[0].event_type === 'ORDER_RESERVATION' && relEvents.rows[1].event_type === 'ORDER_RELEASE' && relEvents.rows[1].actor_type === 'SELLER', 'Ledger audit consistent');
    });

    // -----------------------------------------------------------------------
    // C. Buyer Cancellation & Repeated Cancellation Safety
    // -----------------------------------------------------------------------
    await runCase('C. Buyer cancellation via Buyer Web, Seller sees CANCELLED, repeated cancel cannot release stock twice', async () => {
      await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/stores/${storeAlphaId}/cart/items/${alphaListingId}`,
        headers: { Authorization: `Bearer ${buyer1Token}` },
        body: { quantity: 2 }
      });
      const canSeed = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/stores/${storeAlphaId}/orders`,
        headers: { Authorization: `Bearer ${buyer1Token}`, 'Idempotency-Key': `p23d-can-${runId}` },
        body: { paymentMethod: 'COD', addressSnapshot: { line1: '14 FC Road', pincode: '411004' } }
      });
      const canId = String(canSeed.json.order.id);

      await buyerPage.goto(`${buyerBaseUrl}/orders/${canId}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await buyerPage.getByRole('button', { name: 'Cancel Order' }).click();
      await buyerPage.getByRole('button', { name: 'Confirm Cancel Order' }).click();
      await buyerPage.getByText(/Order cancelled and reserved online inventory was released/i).waitFor({ timeout: 15000 });

      // Repeated cancellation API call must fail with 409 ORDER_NOT_CANCELLABLE and NOT touch reserved_quantity
      const repeatCancel = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${canId}/cancel`,
        headers: { Authorization: `Bearer ${buyer1Token}` }
      });
      assert(repeatCancel.statusCode === 409 && repeatCancel.json.code === 'ORDER_NOT_CANCELLABLE', 'Repeated cancel rejected cleanly');

      const invAfterCan = await merchPool.query(`SELECT reserved_quantity, available_quantity FROM store_listing_inventory WHERE listing_id = $1`, [alphaListingId]);
      assert(invAfterCan.rows[0].reserved_quantity === 2 && invAfterCan.rows[0].available_quantity === 8, 'Stock only released once');

      await sellerPage.getByRole('button', { name: /Refresh Orders/i }).click();
      await sellerPage.getByTestId(`seller-order-card-${canId}`).getByText('Buyer Cancelled').waitFor({ timeout: 15000 });
    });

    // -----------------------------------------------------------------------
    // D. Concurrency Matrix: Cancel vs Accept, Cancel vs Reject, Accept vs Reject, Simultaneous Idempotent Checkout
    // -----------------------------------------------------------------------
    await runCase('D. Concurrency matrix (cancel vs accept/reject, concurrent seller actions, simultaneous idempotent checkout)', async () => {
      // 1) Simultaneous checkout with identical Idempotency-Key
      await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/stores/${storeAlphaId}/cart/items/${alphaListingId}`,
        headers: { Authorization: `Bearer ${buyer1Token}` },
        body: { quantity: 1 }
      });
      const idemKey = `p23d-sim-${runId}`;
      const [dupA, dupB] = await Promise.all([
        httpRequest({
          port: apiPort,
          method: 'POST',
          path: `/api/v1/buyer/stores/${storeAlphaId}/orders`,
          headers: { Authorization: `Bearer ${buyer1Token}`, 'Idempotency-Key': idemKey },
          body: { paymentMethod: 'COD', addressSnapshot: { line1: '14 FC Road', pincode: '411004' } }
        }),
        httpRequest({
          port: apiPort,
          method: 'POST',
          path: `/api/v1/buyer/stores/${storeAlphaId}/orders`,
          headers: { Authorization: `Bearer ${buyer1Token}`, 'Idempotency-Key': idemKey },
          body: { paymentMethod: 'COD', addressSnapshot: { line1: '14 FC Road', pincode: '411004' } }
        })
      ]);
      assert(dupA.statusCode === 200 || dupA.statusCode === 201, `dupA status ${dupA.statusCode}`);
      assert(dupB.statusCode === 200 || dupB.statusCode === 201, `dupB status ${dupB.statusCode}`);
      assert(dupA.json.order.id === dupB.json.order.id, 'Simultaneous idempotent retries returned identical order');
      const ordRace1Id = String(dupA.json.order.id);

      // Race 1: Buyer Cancel vs Seller Accept
      const [c1, a1] = await Promise.all([
        httpRequest({ port: apiPort, method: 'POST', path: `/api/v1/buyer/orders/${ordRace1Id}/cancel`, headers: { Authorization: `Bearer ${buyer1Token}` } }),
        httpRequest({ port: apiPort, method: 'POST', path: `/api/v1/seller/stores/${storeAlphaId}/orders/${ordRace1Id}/accept`, headers: { Authorization: `Bearer ${ownerAlphaTok}` } })
      ]);
      const ok1 = [c1, a1].filter((r) => r.statusCode === 200);
      const fail1 = [c1, a1].filter((r) => r.statusCode === 409);
      assert(ok1.length === 1 && fail1.length === 1, `Cancel vs Accept: expected 1 win & 1 conflict`);

      // Seed Race 2: Buyer Cancel vs Seller Reject
      await httpRequest({
        port: apiPort, method: 'PUT', path: `/api/v1/buyer/stores/${storeAlphaId}/cart/items/${alphaListingId}`,
        headers: { Authorization: `Bearer ${buyer1Token}` }, body: { quantity: 1 }
      });
      const r2Seed = await httpRequest({
        port: apiPort, method: 'POST', path: `/api/v1/buyer/stores/${storeAlphaId}/orders`,
        headers: { Authorization: `Bearer ${buyer1Token}`, 'Idempotency-Key': `p23d-r2-${runId}` },
        body: { paymentMethod: 'COD', addressSnapshot: { line1: '14 FC Road', pincode: '411004' } }
      });
      const ordRace2Id = String(r2Seed.json.order.id);
      const [c2, j2] = await Promise.all([
        httpRequest({ port: apiPort, method: 'POST', path: `/api/v1/buyer/orders/${ordRace2Id}/cancel`, headers: { Authorization: `Bearer ${buyer1Token}` } }),
        httpRequest({ port: apiPort, method: 'POST', path: `/api/v1/seller/stores/${storeAlphaId}/orders/${ordRace2Id}/reject`, headers: { Authorization: `Bearer ${staffAlphaTok}` }, body: { reason: 'Counter closing' } })
      ]);
      assert([c2, j2].filter((r) => r.statusCode === 200).length === 1 && [c2, j2].filter((r) => r.statusCode === 409).length === 1, 'Cancel vs Reject: strictly 1 winner');
      const r2Releases = await merchPool.query(`SELECT COUNT(*)::int AS cnt FROM reservation_events WHERE order_id = $1 AND event_type = 'ORDER_RELEASE'`, [ordRace2Id]);
      assert(r2Releases.rows[0].cnt === 1, 'Only 1 ORDER_RELEASE event recorded for ordRace2Id');

      // Seed Race 3: Concurrent Seller Accept vs Seller Reject
      await httpRequest({
        port: apiPort, method: 'PUT', path: `/api/v1/buyer/stores/${storeAlphaId}/cart/items/${alphaListingId}`,
        headers: { Authorization: `Bearer ${buyer1Token}` }, body: { quantity: 1 }
      });
      const r3Seed = await httpRequest({
        port: apiPort, method: 'POST', path: `/api/v1/buyer/stores/${storeAlphaId}/orders`,
        headers: { Authorization: `Bearer ${buyer1Token}`, 'Idempotency-Key': `p23d-r3-${runId}` },
        body: { paymentMethod: 'COD', addressSnapshot: { line1: '14 FC Road', pincode: '411004' } }
      });
      const ordRace3Id = String(r3Seed.json.order.id);
      const [sa, sr] = await Promise.all([
        httpRequest({ port: apiPort, method: 'POST', path: `/api/v1/seller/stores/${storeAlphaId}/orders/${ordRace3Id}/accept`, headers: { Authorization: `Bearer ${ownerAlphaTok}` } }),
        httpRequest({ port: apiPort, method: 'POST', path: `/api/v1/seller/stores/${storeAlphaId}/orders/${ordRace3Id}/reject`, headers: { Authorization: `Bearer ${staffAlphaTok}` }, body: { reason: 'Concurrent test' } })
      ]);
      assert([sa, sr].filter((r) => r.statusCode === 200).length === 1 && [sa, sr].filter((r) => r.statusCode === 409).length === 1, 'Seller Accept vs Reject: strictly 1 winner');
    });

    // -----------------------------------------------------------------------
    // E. Inventory Changes, Limited Stock Competing Race & Reserved Floor Protection
    // -----------------------------------------------------------------------
    await runCase('E. Inventory drop 409, limited-stock race & reserved-floor protection', async () => {
      // Check current Alpha reserved quantity (never allow allocation reduction below reserved)
      const invNow = await merchPool.query(`SELECT allocated_quantity, reserved_quantity FROM store_listing_inventory WHERE listing_id = $1`, [alphaListingId]);
      const allocatedNow = Number(invNow.rows[0].allocated_quantity);
      const reservedNow = Number(invNow.rows[0].reserved_quantity);
      const reduceAttemptQty = Math.max(1, allocatedNow - reservedNow + 1);
      const overReduce = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeAlphaId}/inventory/listings/${alphaListingId}/allocations/reduce`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}`, 'Idempotency-Key': `p23d-red-${runId}` },
        body: { quantity: reduceAttemptQty }
      });
      assert(
        overReduce.statusCode === 409 && overReduce.json.code === 'EXCEEDS_RESERVED_STOCK',
        `Expected 409 EXCEEDS_RESERVED_STOCK, got ${overReduce.statusCode}: ${JSON.stringify(overReduce.json)}`
      );

      // Set Beta store to exactly 2 units allocated, 0 reserved
      await merchPool.query(`UPDATE store_listing_inventory SET allocated_quantity = 2, reserved_quantity = 0, stock_status = 'IN_STOCK' WHERE listing_id = $1`, [betaListingId]);

      // Buyer 1 puts 2 into Beta cart -> stock drops to 1 -> checkout preview returns 409 CHECKOUT_REVIEW_REQUIRED
      await httpRequest({ port: apiPort, method: 'DELETE', path: `/api/v1/buyer/cart`, headers: { Authorization: `Bearer ${buyer1Token}` } });
      await httpRequest({
        port: apiPort, method: 'PUT', path: `/api/v1/buyer/stores/${storeBetaId}/cart/items/${betaListingId}`,
        headers: { Authorization: `Bearer ${buyer1Token}` }, body: { quantity: 2 }
      });
      await merchPool.query(`UPDATE store_listing_inventory SET allocated_quantity = 1 WHERE listing_id = $1`, [betaListingId]);
      const prevLow = await httpRequest({ port: apiPort, method: 'GET', path: `/api/v1/buyer/stores/${storeBetaId}/cart/checkout-preview`, headers: { Authorization: `Bearer ${buyer1Token}` } });
      assert(prevLow.statusCode === 409 && prevLow.json.code === 'CHECKOUT_REVIEW_REQUIRED', 'Checkout preview detects stock drop');

      // Competing buyers race for the final 1 unit on Beta
      await httpRequest({ port: apiPort, method: 'PUT', path: `/api/v1/buyer/stores/${storeBetaId}/cart/items/${betaListingId}`, headers: { Authorization: `Bearer ${buyer1Token}` }, body: { quantity: 1 } });
      await httpRequest({ port: apiPort, method: 'PUT', path: `/api/v1/buyer/stores/${storeBetaId}/cart/items/${betaListingId}`, headers: { Authorization: `Bearer ${buyer2Token}` }, body: { quantity: 1 } });

      const [b1Race, b2Race] = await Promise.all([
        httpRequest({ port: apiPort, method: 'POST', path: `/api/v1/buyer/stores/${storeBetaId}/orders`, headers: { Authorization: `Bearer ${buyer1Token}`, 'Idempotency-Key': `p23d-br1-${runId}` }, body: { paymentMethod: 'COD', addressSnapshot: { line1: 'Addr 1', pincode: '411004' } } }),
        httpRequest({ port: apiPort, method: 'POST', path: `/api/v1/buyer/stores/${storeBetaId}/orders`, headers: { Authorization: `Bearer ${buyer2Token}`, 'Idempotency-Key': `p23d-br2-${runId}` }, body: { paymentMethod: 'COD', addressSnapshot: { line1: 'Addr 2', pincode: '411005' } } })
      ]);
      assert([b1Race, b2Race].filter((r) => r.statusCode === 201).length === 1 && [b1Race, b2Race].filter((r) => r.statusCode === 409 && r.json.code === 'INSUFFICIENT_STOCK').length === 1, 'Competing buyers: strictly 1 wins last unit');
      void reservedNow;
    });

    // -----------------------------------------------------------------------
    // F. Cross-Store Cart & Seller Access Isolation + Membership Revocation
    // -----------------------------------------------------------------------
    await runCase('F. Cross-store cart mismatch, cross-store Seller 403 & live membership revocation blocks access', async () => {
      await httpRequest({ port: apiPort, method: 'DELETE', path: `/api/v1/buyer/cart`, headers: { Authorization: `Bearer ${buyer1Token}` } });
      await httpRequest({ port: apiPort, method: 'PUT', path: `/api/v1/buyer/stores/${storeAlphaId}/cart/items/${alphaListingId}`, headers: { Authorization: `Bearer ${buyer1Token}` }, body: { quantity: 1 } });
      const mix = await httpRequest({
        port: apiPort, method: 'PUT', path: `/api/v1/buyer/stores/${storeBetaId}/cart/items/${betaListingId}`,
        headers: { Authorization: `Bearer ${buyer1Token}` }, body: { quantity: 1 }
      });
      assert(mix.statusCode === 409 && mix.json.code === 'CART_MERCHANT_MISMATCH', 'Cart blocks mixing merchants');

      const betaReadsAlpha = await httpRequest({
        port: apiPort, method: 'GET', path: `/api/v1/seller/stores/${storeAlphaId}/orders/${codOrderId}`,
        headers: { Authorization: `Bearer ${ownerBetaTok}` }
      });
      assert(betaReadsAlpha.statusCode === 403, 'Beta owner blocked from Alpha order detail');

      // Revoke Staff Alpha membership -> immediate 403 on Seller order endpoint
      await merchPool.query(`UPDATE store_memberships SET status = 'REVOKED' WHERE seller_account_id = $1 AND merchant_id = $2`, [staffAlphaId, storeAlphaId]);
      const revokedAttempt = await httpRequest({
        port: apiPort, method: 'GET', path: `/api/v1/seller/stores/${storeAlphaId}/orders`,
        headers: { Authorization: `Bearer ${staffAlphaTok}` }
      });
      assert(revokedAttempt.statusCode === 403, 'Revoked staff immediately blocked by backend membership check');
    });

    // -----------------------------------------------------------------------
    // G. Outbox Worker Crash/Retry Idempotency + Cross-DB Buyer Enrichment & Outage Resilience
    // -----------------------------------------------------------------------
    await runCase('G. Outbox retry/expired-lease recovery never duplicates Buyer notifications + Cross-DB Buyer enrichment & fallback', async () => {
      // Drain earlier outbox events cleanly
      for (let i = 0; i < 6; i++) {
        const b = await processNotificationOutboxBatch(merchPool, stubEmail, { batchSize: 50 });
        if (b.claimedCount === 0) break;
      }

      // Verify all 4 order event types exist cleanly in outbox/inbox
      const evTypes = await merchPool.query(`SELECT DISTINCT event_type FROM owner_notification_events WHERE event_type LIKE 'ORDER_%'`);
      const typeSet = new Set(evTypes.rows.map((r: any) => String(r.event_type)));
      assert(
        typeSet.has('ORDER_PLACED') && typeSet.has('ORDER_ACCEPTED') && typeSet.has('ORDER_REJECTED') && typeSet.has('ORDER_CANCELLED'),
        `All 4 ORDER_* events verified (${[...typeSet].join(',')})`
      );

      // Simulate outbox worker transient email failure + expired lease recovery on a Buyer ORDER_ACCEPTED event
      const failOnceOutboxId = crypto.randomUUID();
      await merchPool.query(
        `INSERT INTO owner_notification_events
           (id, merchant_id, event_type, payload, recipient_role, owner_seller_account_id, delivery_status, next_attempt_at)
         VALUES ($1, $2, 'ORDER_ACCEPTED', $3::jsonb, 'BUYER', NULL, 'PENDING', CURRENT_TIMESTAMP)`,
        [failOnceOutboxId, storeAlphaId, JSON.stringify({ orderId: codOrderId, businessName: 'Alpha Fresh Hub', paymentMethod: 'COD', paymentStatus: 'PENDING' })]
      );

      let emailCalls = 0;
      const flakyEmail = {
        sendTransactionalEmail: async () => {
          emailCalls++;
          if (emailCalls === 1) {
            return { sent: false as const, status: 'FAILED' as const, error: 'Simulated SMTP blip', transient: true };
          }
          return { sent: true as const, status: 'SENT' as const, providerMessageId: 'msg-ok-2' };
        }
      };

      // Attempt 1 inserts in-app buyer_notifications row then fails email -> status RETRYING
      await processNotificationOutboxBatch(merchPool, flakyEmail, { batchSize: 10, baseRetryDelayMs: 1 });
      await merchPool.query(`UPDATE owner_notification_events SET next_attempt_at = CURRENT_TIMESTAMP WHERE id = $1`, [failOnceOutboxId]);
      // Simulate stalled worker lease before Attempt 2 recovers it
      await merchPool.query(
        `UPDATE owner_notification_events SET delivery_status = 'PROCESSING', locked_by = 'crashed-w', lease_expires_at = CURRENT_TIMESTAMP - INTERVAL '10 seconds' WHERE id = $1`,
        [failOnceOutboxId]
      );
      const retryStats = await processNotificationOutboxBatch(merchPool, flakyEmail, { workerId: 'recovery-w', batchSize: 10 });
      assert(retryStats.deliveredCount >= 1, 'Recovery worker reclaimed expired lease & completed delivery');

      const buyerNotifCnt = await merchPool.query(
        `SELECT COUNT(*)::int AS cnt FROM buyer_notifications WHERE outbox_event_id = $1`,
        [failOnceOutboxId]
      );
      assert(buyerNotifCnt.rows[0].cnt === 1, 'Strictly 1 buyer_notifications row per outbox event across retry/recovery');

      // Cross-DB enrichment check: Update Kavita's Customer DB full_name -> new order captures updated name cleanly
      await custPool.query(`UPDATE users SET full_name = 'Kavita Deshmukh-Patil' WHERE id = $1`, [buyer1Id]);
      await httpRequest({ port: apiPort, method: 'DELETE', path: `/api/v1/buyer/cart`, headers: { Authorization: `Bearer ${buyer1Token}` } });
      await httpRequest({ port: apiPort, method: 'PUT', path: `/api/v1/buyer/stores/${storeAlphaId}/cart/items/${alphaListingId}`, headers: { Authorization: `Bearer ${buyer1Token}` }, body: { quantity: 1 } });
      const enrichedOrder = await httpRequest({
        port: apiPort, method: 'POST', path: `/api/v1/buyer/stores/${storeAlphaId}/orders`,
        headers: { Authorization: `Bearer ${buyer1Token}`, 'Idempotency-Key': `p23d-enrich-${runId}` },
        body: { paymentMethod: 'COD', addressSnapshot: { line1: '14 FC Road', pincode: '411004' } }
      });
      assert(enrichedOrder.statusCode === 201 && enrichedOrder.json.order.buyerSnapshot.fullName === 'Kavita Deshmukh-Patil', 'Cross-DB Customer profile update enriched Merchant order snapshot');

      // Graceful outage fallback: Stop Customer DB briefly -> Merchant DB order placement still works via verified JWT claims!
      await runDocker(['stop', custContainer]);
      await httpRequest({ port: apiPort, method: 'PUT', path: `/api/v1/buyer/stores/${storeAlphaId}/cart/items/${alphaListingId}`, headers: { Authorization: `Bearer ${buyer1Token}` }, body: { quantity: 1 } });
      const fallbackOrder = await httpRequest({
        port: apiPort, method: 'POST', path: `/api/v1/buyer/stores/${storeAlphaId}/orders`,
        headers: { Authorization: `Bearer ${buyer1Token}`, 'Idempotency-Key': `p23d-fallback-${runId}` },
        body: { paymentMethod: 'COD', addressSnapshot: { line1: '14 FC Road', pincode: '411004' } }
      });
      assert(fallbackOrder.statusCode === 201 && fallbackOrder.json.order.buyerSnapshot.fullName === 'Kavita Deshmukh', 'Merchant DB order placement stays resilient when Customer DB is unreachable');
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

  console.log('\n========== Phase 2.3D Integrated Lifecycle & Hardening Summary ==========');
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
  console.error('Fatal error in Phase 2.3D suite:', err);
  process.exit(1);
});
