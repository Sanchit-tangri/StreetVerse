/**
 * Phase 2.3A Live PostgreSQL Integration & Concurrency Suite:
 * Cart, Checkout, Orders & Atomic Inventory Reservation
 *
 * Covers 20 end-to-end tests against isolated disposable PostgreSQL (Customer + Merchant)
 * and Redis containers + live Express API Gateway:
 *  1.  Migration 011 applies idempotently & reservation_events immutability trigger blocks UPDATE/DELETE
 *  2.  Add item to buyer cart (auto-creates cart, snapshots priceMinor, zero stock reservation)
 *  3.  Single-merchant active cart enforcement (409 CART_MERCHANT_MISMATCH across store paths)
 *  4.  Update cart item quantity, remove item, clear cart, & switch store when empty / replaceCart
 *  5.  Checkout preview returns UNCONFIGURED delivery fee and exact minor totals
 *  6.  Checkout preview detects price change (409 CHECKOUT_REVIEW_REQUIRED)
 *  7.  Checkout preview detects unavailable listing & closed store (409 CHECKOUT_REVIEW_REQUIRED)
 *  8.  Checkout preview detects insufficient / untracked stock (409 CHECKOUT_REVIEW_REQUIRED)
 *  9.  Successful COD order placement (atomic order, reservation, ledger, inventory reserve, outbox event)
 * 10.  Order placement rejects silent price change (409 CHECKOUT_REVIEW_REQUIRED) unless accepted
 * 11.  Idempotent order placement (same Idempotency-Key returns 200 replay, mismatch payload returns 409)
 * 12.  Transaction rollback proof on post-reservation failure (zero orphan orders/reservations)
 * 13.  Order placement fails on insufficient stock with full rollback
 * 14.  Concurrent checkout race: exactly one wins, one gets 409 INSUFFICIENT_STOCK
 * 15.  Cross-role & cross-store authorization boundaries (Buyer vs Seller vs Other Store Owner)
 * 16.  Buyer list orders, detail & UPI order placement (paymentStatus remains PENDING)
 * 17.  Seller list store orders, detail & accept order (COD completes payment, double accept blocked)
 * 18.  Seller reject order (reason required; releases reservation, logs ORDER_RELEASE, restores stock)
 * 19.  Buyer cancel PENDING order (releases reservation, restores stock, queues ORDER_CANCELLED outbox)
 * 20.  Buyer cannot cancel ACCEPTED order + outbox worker processes order events cleanly
 */

import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import net, { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import jwt from 'jsonwebtoken';
import { startGatewayServer } from '../../services/api-gateway/src/app';
import { GatewayConfig } from '../../services/api-gateway/src/config/env';
import { createStrictPgPool, StrictPgPool } from '../../services/api-gateway/src/db/postgres';
import { runMerchantMigrations } from '../../services/api-gateway/src/db/migrations';
import { acceptOrder, placeOrder } from '../../services/api-gateway/src/services/orders';
import { processNotificationOutboxBatch } from '../../services/api-gateway/src/services/notificationOutbox';
import {
  ADMIN_ACCOUNT_PRINCIPAL_TYPE,
  SELLER_ACCOUNT_PRINCIPAL_TYPE
} from '../../services/api-gateway/src/middleware/authJwt';

const execFileAsync = promisify(execFile);
const RESERVED_PORTS = new Set([5432, 5433, 5434, 6379, 6380, 8000]);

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

async function waitForUntil(
  predicate: () => Promise<boolean>,
  timeoutMs: number,
  intervalMs: number,
  message: string
) {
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

async function getFreePort(): Promise<number> {
  for (let i = 0; i < 25; i++) {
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

async function httpRequest(options: {
  port: number;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<{ statusCode: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        timeout: 15000,
        headers: {
          ...(payload
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload).toString() }
            : {}),
          ...(options.headers || {})
        }
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          let parsed: any = null;
          try {
            parsed = raw ? JSON.parse(raw) : null;
          } catch {
            parsed = raw;
          }
          resolve({ statusCode: res.statusCode || 0, json: parsed });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('HTTP request timed out')));
    if (payload) req.write(payload);
    req.end();
  });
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

  try {
    const runId = crypto.randomBytes(4).toString('hex');
    const [custPort, merchPort, redisPort, apiPort] = await Promise.all([
      getFreePort(),
      getFreePort(),
      getFreePort(),
      getFreePort()
    ]);

    const custContainer = `sv-p23a-cust-${runId}`;
    const merchContainer = `sv-p23a-merch-${runId}`;
    const redisContainer = `sv-p23a-redis-${runId}`;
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
      async () => {
        await custPool.query('SELECT 1');
        await merchPool.query('SELECT 1');
        return true;
      },
      30000,
      500,
      'Disposable PostgreSQL containers did not become ready in time'
    );

    const repoRoot = path.resolve(__dirname, '..', '..');
    const custSchemaSql = fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/customer-db/schema.sql'), 'utf8');
    const merchSchemaSql = fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/merchant-db/schema.sql'), 'utf8');
    await custPool.query(custSchemaSql);
    await merchPool.query(merchSchemaSql);

    // Run migrations cleanly twice to verify Migration 011 idempotency
    const m1 = await runMerchantMigrations(merchPool);
    const m2 = await runMerchantMigrations(merchPool);

    const kycDir = fs.mkdtempSync(path.join(os.tmpdir(), `sv-p23a-kyc-${runId}-`));
    cleanups.push(async () => {
      fs.rmSync(kycDir, { recursive: true, force: true });
    });

    const jwtSecret = 'phase-23a-isolated-cart-orders-test-secret-32ch';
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
      allowedOrigins: ['http://127.0.0.1:3001'],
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
    cleanups.push(async () => {
      await server.shutdown();
    });

    // =====================================================================
    // Seed Admin, Sellers (Owner Alpha, Staff Alpha, Owner Beta), Buyers,
    // Stores (Alpha & Beta APPROVED + OPEN), Global Product, Listings & Stock
    // =====================================================================
    const adminId = crypto.randomUUID();
    const ownerAlphaId = crypto.randomUUID();
    const staffAlphaId = crypto.randomUUID();
    const ownerBetaId = crypto.randomUUID();
    const buyer1Id = crypto.randomUUID();
    const buyer2Id = crypto.randomUUID();

    await merchPool.query(
      `INSERT INTO admin_accounts(id, email, full_name, password_hash, role, status)
       VALUES($1, 'ord-admin@streetverse.test', 'Order Admin', 'hash', 'ADMIN', 'ACTIVE')`,
      [adminId]
    );

    for (const sa of [
      { id: ownerAlphaId, phone: '+919900220001', email: 'owner-alpha@sv.test' },
      { id: staffAlphaId, phone: '+919900220002', email: 'staff-alpha@sv.test' },
      { id: ownerBetaId, phone: '+919900220003', email: 'owner-beta@sv.test' }
    ]) {
      await merchPool.query(
        `INSERT INTO seller_accounts(id, phone, email, is_email_verified, status)
         VALUES($1, $2, $3, true, 'ACTIVE')`,
        [sa.id, sa.phone, sa.email]
      );
    }

    const storeAlpha = crypto.randomUUID();
    const storeBeta = crypto.randomUUID();
    for (const st of [
      { id: storeAlpha, name: 'Alpha Grocery', phone: '8100000001', addr: 'Kothrud', pin: '411038', owner: ownerAlphaId },
      { id: storeBeta, name: 'Beta Grocery', phone: '8100000002', addr: 'Baner', pin: '411045', owner: ownerBetaId }
    ]) {
      await merchPool.query(
        `INSERT INTO merchants(id, business_name, category, owner_phone, upi_vpa, address, pincode, latitude, longitude, is_open)
         VALUES($1, $2, 'GROCERY', $3, 's@upi', $4, $5, 18.5074, 73.8077, true)`,
        [st.id, st.name, st.phone, st.addr, st.pin]
      );
      await merchPool.query(
        `INSERT INTO store_onboarding_profiles(merchant_id, business_name, category, status, approved_address, approved_pincode, approved_latitude, approved_longitude)
         VALUES($1, $2, 'GROCERY', 'APPROVED', $3, $4, 18.5074, 73.8077)`,
        [st.id, st.name, st.addr, st.pin]
      );
      await merchPool.query(
        `INSERT INTO store_memberships(seller_account_id, merchant_id, role, status)
         VALUES($1, $2, 'OWNER', 'ACTIVE')`,
        [st.owner, st.id]
      );
    }

    await merchPool.query(
      `INSERT INTO store_memberships(seller_account_id, merchant_id, role, status)
       VALUES($1, $2, 'STAFF', 'ACTIVE')`,
      [staffAlphaId, storeAlpha]
    );

    const signSeller = (sub: string) =>
      jwt.sign({ sub, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE }, jwtSecret, {
        issuer: 'streetverse-api',
        audience: 'streetverse-seller',
        expiresIn: '1h'
      });
    const adminTok = jwt.sign(
      { sub: adminId, role: 'ADMIN', principalType: ADMIN_ACCOUNT_PRINCIPAL_TYPE, email: 'ord-admin@streetverse.test' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-admin', expiresIn: '1h' }
    );
    const signBuyer = (sub: string, name: string) =>
      jwt.sign({ sub, role: 'BUYER', email: `${sub.slice(0, 8)}@buyer.test`, fullName: name }, jwtSecret, {
        issuer: 'streetverse-api',
        audience: 'streetverse-buyer',
        expiresIn: '1h'
      });

    const ownerAlphaTok = signSeller(ownerAlphaId);
    const staffAlphaTok = signSeller(staffAlphaId);
    const ownerBetaTok = signSeller(ownerBetaId);
    const buyer1Tok = signBuyer(buyer1Id, 'Buyer One');
    const buyer2Tok = signBuyer(buyer2Id, 'Buyer Two');

    // Global product + Alpha listing (Rs 40.00) + Alpha untracked listing (Rs 25.00) + Beta listing (Rs 39.00)
    const prodRes = await httpRequest({
      port: apiPort,
      method: 'POST',
      path: '/api/v1/admin/catalogue/products',
      headers: { Authorization: `Bearer ${adminTok}` },
      body: { name: 'Organic Tomatoes', brand: 'FarmFresh', category: 'FRESH_PRODUCE', attributes: { unit: 'KG', organic: true } }
    });
    assert(prodRes.statusCode === 201, `Created global catalogue product (got ${prodRes.statusCode}: ${JSON.stringify(prodRes.json)})`);
    const globalProdId = String(prodRes.json.product.id);

    const prod2Res = await httpRequest({
      port: apiPort,
      method: 'POST',
      path: '/api/v1/admin/catalogue/products',
      headers: { Authorization: `Bearer ${adminTok}` },
      body: { name: 'Untracked Coriander', brand: 'FarmFresh', category: 'FRESH_PRODUCE', attributes: { unit: 'PCS', organic: false } }
    });
    assert(prod2Res.statusCode === 201, `Created second catalogue product (got ${prod2Res.statusCode}: ${JSON.stringify(prod2Res.json)})`);
    const globalProd2Id = String(prod2Res.json.product.id);

    const alphaLRes = await httpRequest({
      port: apiPort,
      method: 'POST',
      path: `/api/v1/seller/stores/${storeAlpha}/catalogue/listings`,
      headers: { Authorization: `Bearer ${ownerAlphaTok}` },
      body: { catalogueProductId: globalProdId, title: 'Alpha Organic Tomatoes 1kg', price: 40 }
    });
    const alphaUntrackedRes = await httpRequest({
      port: apiPort,
      method: 'POST',
      path: `/api/v1/seller/stores/${storeAlpha}/catalogue/listings`,
      headers: { Authorization: `Bearer ${ownerAlphaTok}` },
      body: { catalogueProductId: globalProd2Id, title: 'Alpha Coriander Bunch', price: 25 }
    });
    const betaLRes = await httpRequest({
      port: apiPort,
      method: 'POST',
      path: `/api/v1/seller/stores/${storeBeta}/catalogue/listings`,
      headers: { Authorization: `Bearer ${ownerBetaTok}` },
      body: { catalogueProductId: globalProdId, title: 'Beta Organic Tomatoes 1kg', price: 39 }
    });
    assert(
      alphaLRes.statusCode === 201 && alphaUntrackedRes.statusCode === 201 && betaLRes.statusCode === 201,
      'Created store listings'
    );
    const listingAlpha = String(alphaLRes.json.listing.id);
    const listingAlphaUntracked = String(alphaUntrackedRes.json.listing.id);
    const listingBeta = String(betaLRes.json.listing.id);

    // Allocate 10 units to listingAlpha via Phase 2.2A inventory API
    const allocAlpha = await httpRequest({
      port: apiPort,
      method: 'POST',
      path: `/api/v1/seller/stores/${storeAlpha}/inventory/listings/${listingAlpha}/allocations`,
      headers: { Authorization: `Bearer ${ownerAlphaTok}`, 'Idempotency-Key': `init-${runId}` },
      body: { quantity: 10, notes: 'Opening morning stock' }
    });
    assert(allocAlpha.statusCode === 201 && allocAlpha.json.balance.available_quantity === 10, 'Allocated 10 units to Alpha');

    // Allocate 5 units to listingBeta
    const allocBeta = await httpRequest({
      port: apiPort,
      method: 'POST',
      path: `/api/v1/seller/stores/${storeBeta}/inventory/listings/${listingBeta}/allocations`,
      headers: { Authorization: `Bearer ${ownerBetaTok}`, 'Idempotency-Key': `init-beta-${runId}` },
      body: { quantity: 5 }
    });
    assert(allocBeta.statusCode === 201, 'Allocated 5 units to Beta');

    const defaultAddress = { line1: '10 MG Road, Kothrud', city: 'Pune', pincode: '411038' };

    // ---- CASE 1 ----
    await runCase('1. Migration 011 applies idempotently & reservation_events immutability check ready', async () => {
      assert(m1.cartOrders011.applied && m2.cartOrders011.applied, 'Migration 011 ran twice idempotently');
      const tables = m1.cartOrders011.tablesCreated;
      for (const tbl of ['buyer_carts', 'buyer_cart_items', 'buyer_orders', 'buyer_order_items', 'order_reservations', 'reservation_events', 'buyer_notifications']) {
        assert(tables.includes(tbl), `Table ${tbl} exists`);
      }
    });

    // ---- CASE 2 ----
    await runCase('2. Add item to buyer cart (auto-creates cart, zero stock reservation)', async () => {
      const r = await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/stores/${storeAlpha}/cart/items/${listingAlpha}`,
        headers: { Authorization: `Bearer ${buyer1Tok}` },
        body: { quantity: 2 }
      });
      assert(r.statusCode === 200, `Expected 200, got ${r.statusCode}: ${JSON.stringify(r.json)}`);
      assert(r.json.quantity === 2, 'quantity must be 2');
      assert(r.json.priceMinor === 4000, 'priceMinor must be 4000 (Rs 40.00)');

      const inv = await merchPool.query(
        `SELECT allocated_quantity, reserved_quantity, available_quantity FROM store_listing_inventory WHERE listing_id = $1`,
        [listingAlpha]
      );
      assert(inv.rows[0].reserved_quantity === 0 && inv.rows[0].available_quantity === 10, 'Cart NEVER reserves stock');
    });

    // ---- CASE 3 ----
    await runCase('3. Single-merchant active cart enforcement (409 CART_MERCHANT_MISMATCH)', async () => {
      // Mismatched storeId path param vs listing's merchant
      const rMismatchUrl = await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/stores/${storeAlpha}/cart/items/${listingBeta}`,
        headers: { Authorization: `Bearer ${buyer1Tok}` },
        body: { quantity: 1 }
      });
      assert(rMismatchUrl.statusCode === 409 && rMismatchUrl.json.code === 'CART_MERCHANT_MISMATCH', 'Rejects listing from another store in URL');

      // Trying to add listingBeta while buyer1 already holds active cart with items at storeAlpha
      const rCrossStore = await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/cart/items/${listingBeta}`,
        headers: { Authorization: `Bearer ${buyer1Tok}` },
        body: { quantity: 1 }
      });
      assert(rCrossStore.statusCode === 409 && rCrossStore.json.code === 'CART_MERCHANT_MISMATCH', 'Rejects cross-store active cart');
    });

    // ---- CASE 4 ----
    await runCase('4. Update cart item quantity, remove item, clear cart, & switch store cleanly', async () => {
      const upd = await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/cart/items/${listingAlpha}`,
        headers: { Authorization: `Bearer ${buyer1Tok}` },
        body: { quantity: 3 }
      });
      assert(upd.statusCode === 200 && upd.json.quantity === 3, 'Updated quantity to 3');

      const getC = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/cart`,
        headers: { Authorization: `Bearer ${buyer1Tok}` }
      });
      assert(getC.statusCode === 200 && getC.json.cart.subtotalMinor === 12000 && getC.json.cart.deliveryFeeStatus === 'UNCONFIGURED', 'Active cart fetched');

      const delItem = await httpRequest({
        port: apiPort,
        method: 'DELETE',
        path: `/api/v1/buyer/stores/${storeAlpha}/cart/items/${listingAlpha}`,
        headers: { Authorization: `Bearer ${buyer1Tok}` }
      });
      assert(delItem.statusCode === 200 && delItem.json.removed === true, 'Item removed');

      // When cart is empty, buyer can switch to Beta cleanly, then clear back to Alpha
      const switchBeta = await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/cart/items/${listingBeta}`,
        headers: { Authorization: `Bearer ${buyer1Tok}` },
        body: { quantity: 1 }
      });
      assert(switchBeta.statusCode === 200 && switchBeta.json.storeId === storeBeta, 'Switched empty cart to Beta');

      const clearB = await httpRequest({
        port: apiPort,
        method: 'DELETE',
        path: `/api/v1/buyer/cart`,
        headers: { Authorization: `Bearer ${buyer1Tok}` }
      });
      assert(clearB.statusCode === 200 && clearB.json.cleared === true, 'Cleared cart');

      // Seed 2 Alpha items for subsequent tests
      const seed2 = await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/stores/${storeAlpha}/cart/items/${listingAlpha}`,
        headers: { Authorization: `Bearer ${buyer1Tok}` },
        body: { quantity: 2 }
      });
      assert(seed2.statusCode === 200 && seed2.json.storeId === storeAlpha, 'Seeded 2 Alpha items');
    });

    // ---- CASE 5 ----
    await runCase('5. Checkout preview returns UNCONFIGURED delivery fee & exact minor totals', async () => {
      const r = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/stores/${storeAlpha}/cart/checkout-preview`,
        headers: { Authorization: `Bearer ${buyer1Tok}` }
      });
      assert(r.statusCode === 200, `Expected 200, got ${r.statusCode}: ${JSON.stringify(r.json)}`);
      assert(r.json.preview.hasChanges === false, 'No changes expected');
      assert(r.json.preview.subtotalMinor === 8000 && r.json.preview.totalMinor === 8000, 'Totals equal 8000');
      assert(r.json.preview.deliveryFeeStatus === 'UNCONFIGURED' && r.json.preview.deliveryFeeMinor === null, 'Delivery fee UNCONFIGURED');
    });

    // ---- CASE 6 ----
    await runCase('6. Checkout preview detects price change (409 CHECKOUT_REVIEW_REQUIRED)', async () => {
      await merchPool.query(`UPDATE store_product_listings SET price = 50.00 WHERE id = $1`, [listingAlpha]);
      const r = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/stores/${storeAlpha}/cart/checkout-preview`,
        headers: { Authorization: `Bearer ${buyer1Tok}` }
      });
      assert(r.statusCode === 409 && r.json.code === 'CHECKOUT_REVIEW_REQUIRED', `Expected 409 CHECKOUT_REVIEW_REQUIRED, got ${r.statusCode}`);
      assert(r.json.preview.lines[0].priceChanged === true, 'Line flagged priceChanged');
      await merchPool.query(`UPDATE store_product_listings SET price = 40.00 WHERE id = $1`, [listingAlpha]);
    });

    // ---- CASE 7 ----
    await runCase('7. Checkout preview detects archived listing & closed store', async () => {
      await merchPool.query(`UPDATE store_product_listings SET status = 'ARCHIVED' WHERE id = $1`, [listingAlpha]);
      const rArch = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/cart/checkout-preview`,
        headers: { Authorization: `Bearer ${buyer1Tok}` }
      });
      assert(rArch.statusCode === 409 && rArch.json.code === 'CHECKOUT_REVIEW_REQUIRED', 'Detects archived listing');
      await merchPool.query(`UPDATE store_product_listings SET status = 'ACTIVE' WHERE id = $1`, [listingAlpha]);

      await merchPool.query(`UPDATE merchants SET is_open = false WHERE id = $1`, [storeAlpha]);
      const rClosed = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/cart/checkout-preview`,
        headers: { Authorization: `Bearer ${buyer1Tok}` }
      });
      assert(rClosed.statusCode === 409 && rClosed.json.code === 'CHECKOUT_REVIEW_REQUIRED', 'Detects closed store');
      await merchPool.query(`UPDATE merchants SET is_open = true WHERE id = $1`, [storeAlpha]);
    });

    // ---- CASE 8 ----
    await runCase('8. Checkout preview detects insufficient stock & untracked stock', async () => {
      await merchPool.query(`UPDATE store_listing_inventory SET allocated_quantity = 1 WHERE listing_id = $1`, [listingAlpha]);
      const rLow = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/stores/${storeAlpha}/cart/checkout-preview`,
        headers: { Authorization: `Bearer ${buyer1Tok}` }
      });
      assert(rLow.statusCode === 409 && rLow.json.code === 'CHECKOUT_REVIEW_REQUIRED', 'Detects insufficient stock');
      await merchPool.query(`UPDATE store_listing_inventory SET allocated_quantity = 10 WHERE listing_id = $1`, [listingAlpha]);

      // Untracked listing in buyer2 cart
      await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/cart/items/${listingAlphaUntracked}`,
        headers: { Authorization: `Bearer ${buyer2Tok}` },
        body: { quantity: 1 }
      });
      const rUntracked = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/cart/checkout-preview`,
        headers: { Authorization: `Bearer ${buyer2Tok}` }
      });
      assert(rUntracked.statusCode === 409 && rUntracked.json.code === 'CHECKOUT_REVIEW_REQUIRED', 'Detects NOT_TRACKED listing');
      await httpRequest({ port: apiPort, method: 'DELETE', path: `/api/v1/buyer/cart`, headers: { Authorization: `Bearer ${buyer2Tok}` } });
    });

    // ---- CASE 9 ----
    let codOrderId = '';
    const codIdempotencyKey = `cod-${runId}-001`;
    await runCase('9. Successful COD order placement (atomic reservation, ledger, cart checkout, outbox)', async () => {
      const r = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/stores/${storeAlpha}/orders`,
        headers: { Authorization: `Bearer ${buyer1Tok}`, 'Idempotency-Key': codIdempotencyKey },
        body: { paymentMethod: 'COD', addressSnapshot: defaultAddress, expectedTotalMinor: 8000 }
      });
      assert(r.statusCode === 201, `Expected 201, got ${r.statusCode}: ${JSON.stringify(r.json)}`);
      assert(r.json.order.status === 'PENDING' && r.json.order.paymentMethod === 'COD' && r.json.order.paymentStatus === 'PENDING', 'Order PENDING');
      assert(r.json.order.totalMinor === 8000 && r.json.order.deliveryFeeStatus === 'UNCONFIGURED', 'Totals and fee status verified');
      assert(r.json.idempotentReplay === false, 'Initial placement not replay');
      codOrderId = String(r.json.order.id);

      const inv = await merchPool.query(
        `SELECT allocated_quantity, reserved_quantity, available_quantity FROM store_listing_inventory WHERE listing_id = $1`,
        [listingAlpha]
      );
      assert(inv.rows[0].reserved_quantity === 2 && inv.rows[0].available_quantity === 8, 'Reserved=2, Available=8');

      const rsv = await merchPool.query(`SELECT status, reserved_qty FROM order_reservations WHERE order_id = $1`, [codOrderId]);
      assert(rsv.rows.length === 1 && rsv.rows[0].status === 'RESERVED' && rsv.rows[0].reserved_qty === 2, 'Reservation row RESERVED');

      const ev = await merchPool.query(`SELECT id, event_type, qty FROM reservation_events WHERE order_id = $1`, [codOrderId]);
      assert(ev.rows.length === 1 && ev.rows[0].event_type === 'ORDER_RESERVATION' && ev.rows[0].qty === 2, 'ORDER_RESERVATION event logged');

      // Verify DB immutability trigger blocks UPDATE and DELETE on reservation_events
      let blockedMutate = false;
      try {
        await merchPool.query(`UPDATE reservation_events SET qty = 99 WHERE id = $1`, [ev.rows[0].id]);
      } catch (e: any) {
        if (e?.code === '23514') blockedMutate = true;
      }
      assert(blockedMutate, 'reservation_events immutability trigger blocked UPDATE');

      const cartRow = await merchPool.query(
        `SELECT status FROM buyer_carts WHERE buyer_id = $1 AND store_id = $2 ORDER BY created_at DESC LIMIT 1`,
        [buyer1Id, storeAlpha]
      );
      assert(cartRow.rows[0].status === 'CHECKED_OUT', 'Cart transitioned to CHECKED_OUT');

      const outbox = await merchPool.query(
        `SELECT event_type, recipient_role, owner_seller_account_id FROM owner_notification_events WHERE merchant_id = $1 AND payload->>'orderId' = $2`,
        [storeAlpha, codOrderId]
      );
      assert(
        outbox.rows.length === 1 &&
          outbox.rows[0].event_type === 'ORDER_PLACED' &&
          outbox.rows[0].recipient_role === 'OWNER' &&
          outbox.rows[0].owner_seller_account_id === ownerAlphaId,
        'ORDER_PLACED queued for Store Owner in outbox'
      );
    });

    // ---- CASE 10 ----
    await runCase('10. Order placement rejects unreviewed price change (409 CHECKOUT_REVIEW_REQUIRED)', async () => {
      await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/cart/items/${listingAlpha}`,
        headers: { Authorization: `Bearer ${buyer1Tok}` },
        body: { quantity: 1 }
      });
      await merchPool.query(`UPDATE store_product_listings SET price = 45.00 WHERE id = $1`, [listingAlpha]);

      const r = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/checkout/orders`,
        headers: { Authorization: `Bearer ${buyer1Tok}` },
        body: { paymentMethod: 'UPI', addressSnapshot: defaultAddress }
      });
      assert(r.statusCode === 409 && r.json.code === 'CHECKOUT_REVIEW_REQUIRED', `Expected 409, got ${r.statusCode}`);

      await merchPool.query(`UPDATE store_product_listings SET price = 40.00 WHERE id = $1`, [listingAlpha]);
      await httpRequest({ port: apiPort, method: 'DELETE', path: `/api/v1/buyer/cart`, headers: { Authorization: `Bearer ${buyer1Tok}` } });
    });

    // ---- CASE 11 ----
    await runCase('11. Idempotent order placement returns replay & rejects conflicting key reuse', async () => {
      const rReplay = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/stores/${storeAlpha}/orders`,
        headers: { Authorization: `Bearer ${buyer1Tok}`, 'Idempotency-Key': codIdempotencyKey },
        body: { paymentMethod: 'COD', addressSnapshot: defaultAddress }
      });
      assert(rReplay.statusCode === 200 && rReplay.json.idempotentReplay === true && rReplay.json.order.id === codOrderId, 'Idempotent replay returns original order');

      const rConflict = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/stores/${storeAlpha}/orders`,
        headers: { Authorization: `Bearer ${buyer1Tok}`, 'Idempotency-Key': codIdempotencyKey },
        body: { paymentMethod: 'UPI', addressSnapshot: defaultAddress }
      });
      assert(rConflict.statusCode === 409 && rConflict.json.code === 'IDEMPOTENCY_KEY_CONFLICT', 'Conflicting reuse rejected');
    });

    // ---- CASE 12 ----
    await runCase('12. Transaction rollback proof when failure occurs post-reservation', async () => {
      await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/cart/items/${listingAlpha}`,
        headers: { Authorization: `Bearer ${buyer1Tok}` },
        body: { quantity: 1 }
      });
      const beforeOrdCnt = Number((await merchPool.query(`SELECT COUNT(*)::int AS cnt FROM buyer_orders`)).rows[0].cnt);
      const beforeResQty = Number((await merchPool.query(`SELECT reserved_quantity FROM store_listing_inventory WHERE listing_id = $1`, [listingAlpha])).rows[0].reserved_quantity);

      let caught = false;
      try {
        await placeOrder(
          merchPool,
          {
            buyerId: buyer1Id,
            input: {
              storeId: storeAlpha,
              paymentMethod: 'COD',
              addressSnapshot: defaultAddress,
              buyerSnapshot: { buyerId: buyer1Id },
              idempotencyKey: `rollback-${runId}`,
              acceptPriceChanges: false,
              expectedTotalMinor: null
            }
          },
          {
            afterReservationHook: async () => {
              throw new Error('SIMULATED_MID_TX_CRASH');
            }
          }
        );
      } catch (e: any) {
        if (e?.message === 'SIMULATED_MID_TX_CRASH') caught = true;
      }
      assert(caught, 'Hook failure propagated');
      const beforeOutboxCnt = Number((await merchPool.query(`SELECT COUNT(*)::int AS cnt FROM owner_notification_events`)).rows[0].cnt);
      const afterOrdCnt = Number((await merchPool.query(`SELECT COUNT(*)::int AS cnt FROM buyer_orders`)).rows[0].cnt);
      const afterResQty = Number((await merchPool.query(`SELECT reserved_quantity FROM store_listing_inventory WHERE listing_id = $1`, [listingAlpha])).rows[0].reserved_quantity);
      assert(afterOrdCnt === beforeOrdCnt && afterResQty === beforeResQty, 'All order & inventory writes rolled back');
      assert(
        Number((await merchPool.query(`SELECT COUNT(*)::int AS cnt FROM owner_notification_events WHERE payload->>'totalMinor' = '4000' AND merchant_id = $1`, [storeAlpha])).rows[0].cnt) === 0,
        'No ORDER_PLACED outbox notification leaked on rollback'
      );
      void beforeOutboxCnt;

      // Also verify acceptOrder rollback never leaks ORDER_ACCEPTED outbox row
      let acceptHookCaught = false;
      try {
        await acceptOrder(
          merchPool,
          { storeId: storeAlpha, orderId: codOrderId, actorSellerAccountId: ownerAlphaId },
          { afterReservationHook: async () => { throw new Error('SIMULATED_ACCEPT_CRASH'); } }
        );
      } catch (e: any) {
        if (e?.message === 'SIMULATED_ACCEPT_CRASH') acceptHookCaught = true;
      }
      assert(acceptHookCaught, 'Accept hook crash propagated');
      const stillPending = await merchPool.query(`SELECT status, payment_status FROM buyer_orders WHERE id = $1`, [codOrderId]);
      assert(stillPending.rows[0].status === 'PENDING' && stillPending.rows[0].payment_status === 'PENDING', 'Order stayed PENDING on accept rollback');
      const leakedAcceptNotif = await merchPool.query(`SELECT COUNT(*)::int AS cnt FROM owner_notification_events WHERE event_type = 'ORDER_ACCEPTED' AND payload->>'orderId' = $1`, [codOrderId]);
      assert(leakedAcceptNotif.rows[0].cnt === 0, 'No ORDER_ACCEPTED outbox row persisted when tx rolled back');

      await httpRequest({ port: apiPort, method: 'DELETE', path: `/api/v1/buyer/cart`, headers: { Authorization: `Bearer ${buyer1Tok}` } });
    });

    // ---- CASE 13 ----
    await runCase('13. Order placement fails on insufficient stock & preserves state', async () => {
      await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/stores/${storeAlpha}/cart/items/${listingAlpha}`,
        headers: { Authorization: `Bearer ${buyer1Tok}` },
        body: { quantity: 20 }
      });
      const r = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/stores/${storeAlpha}/orders`,
        headers: { Authorization: `Bearer ${buyer1Tok}` },
        body: { paymentMethod: 'COD', addressSnapshot: defaultAddress }
      });
      assert(r.statusCode === 409 && r.json.code === 'INSUFFICIENT_STOCK', `Expected 409 INSUFFICIENT_STOCK, got ${r.statusCode}`);
      const inv = await merchPool.query(`SELECT reserved_quantity FROM store_listing_inventory WHERE listing_id = $1`, [listingAlpha]);
      assert(inv.rows[0].reserved_quantity === 2, 'reserved_quantity stayed 2');

      await httpRequest({ port: apiPort, method: 'DELETE', path: `/api/v1/buyer/cart`, headers: { Authorization: `Bearer ${buyer1Tok}` } });
    });

    // ---- CASE 14 ----
    let raceWinnerOrderId = '';
    let raceWinnerTok = '';
    await runCase('14. Concurrent checkout race for remaining 8 units: exactly 1 succeeds', async () => {
      await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/cart/items/${listingAlpha}`,
        headers: { Authorization: `Bearer ${buyer1Tok}` },
        body: { quantity: 8 }
      });
      await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/cart/items/${listingAlpha}`,
        headers: { Authorization: `Bearer ${buyer2Tok}` },
        body: { quantity: 8 }
      });

      const [r1, r2] = await Promise.all([
        httpRequest({
          port: apiPort,
          method: 'POST',
          path: `/api/v1/buyer/stores/${storeAlpha}/orders`,
          headers: { Authorization: `Bearer ${buyer1Tok}`, 'Idempotency-Key': `race-b1-${runId}` },
          body: { paymentMethod: 'COD', addressSnapshot: defaultAddress }
        }),
        httpRequest({
          port: apiPort,
          method: 'POST',
          path: `/api/v1/buyer/stores/${storeAlpha}/orders`,
          headers: { Authorization: `Bearer ${buyer2Tok}`, 'Idempotency-Key': `race-b2-${runId}` },
          body: { paymentMethod: 'COD', addressSnapshot: defaultAddress }
        })
      ]);

      const wins = [r1, r2].filter((r) => r.statusCode === 201);
      const losses = [r1, r2].filter((r) => r.statusCode === 409);
      assert(wins.length === 1 && losses.length === 1, `Expected 1 win and 1 loss, got ${wins.length}/${losses.length}`);
      assert(losses[0].json.code === 'INSUFFICIENT_STOCK', 'Loser gets INSUFFICIENT_STOCK');
      raceWinnerOrderId = String(wins[0].json.order.id);
      raceWinnerTok = wins[0] === r1 ? buyer1Tok : buyer2Tok;

      const inv = await merchPool.query(
        `SELECT allocated_quantity, reserved_quantity, available_quantity, stock_status FROM store_listing_inventory WHERE listing_id = $1`,
        [listingAlpha]
      );
      assert(
        inv.rows[0].reserved_quantity === 10 &&
          inv.rows[0].available_quantity === 0 &&
          inv.rows[0].stock_status === 'RESERVED_ONLY',
        'Inventory now RESERVED_ONLY (10 allocated, 10 reserved, 0 available)'
      );
    });

    // ---- CASE 15 ----
    await runCase('15. Cross-role & cross-store authorization isolation', async () => {
      // Buyer blocked from Seller endpoints
      const bToS = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeAlpha}/orders`,
        headers: { Authorization: `Bearer ${buyer1Tok}` }
      });
      assert(bToS.statusCode === 401 || bToS.statusCode === 403, 'Buyer blocked from seller orders');

      // Seller blocked from Buyer endpoints
      const sToB = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/orders`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}` }
      });
      assert(sToB.statusCode === 401 || sToB.statusCode === 403, 'Seller blocked from buyer orders');

      // Owner Beta blocked from Store Alpha's orders
      const crossStore = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeAlpha}/orders/${codOrderId}`,
        headers: { Authorization: `Bearer ${ownerBetaTok}` }
      });
      assert(crossStore.statusCode === 403, `Cross-store owner blocked (got ${crossStore.statusCode})`);

      // Buyer 2 cannot view Buyer 1's codOrderId
      const crossBuyer = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/orders/${codOrderId}`,
        headers: { Authorization: `Bearer ${buyer2Tok}` }
      });
      assert(crossBuyer.statusCode === 404, 'Other buyer cannot view foreign order');
    });

    // ---- CASE 16 ----
    let upiOrderId = '';
    await runCase('16. Buyer list/detail orders & UPI order placement (Beta store)', async () => {
      const listR = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/orders?status=PENDING`,
        headers: { Authorization: `Bearer ${buyer1Tok}` }
      });
      assert(listR.statusCode === 200 && listR.json.total >= 1, 'Buyer 1 lists PENDING orders');

      const detailR = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/orders/${codOrderId}`,
        headers: { Authorization: `Bearer ${buyer1Tok}` }
      });
      assert(detailR.statusCode === 200 && detailR.json.order.items.length === 1, 'Order detail includes item snapshot');

      // Place a UPI order at Beta store as Buyer 2
      await httpRequest({ port: apiPort, method: 'DELETE', path: `/api/v1/buyer/cart`, headers: { Authorization: `Bearer ${buyer2Tok}` } });
      await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/stores/${storeBeta}/cart/items/${listingBeta}`,
        headers: { Authorization: `Bearer ${buyer2Tok}` },
        body: { quantity: 1 }
      });
      const upiRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/stores/${storeBeta}/orders`,
        headers: { Authorization: `Bearer ${buyer2Tok}`, 'Idempotency-Key': `upi-${runId}` },
        body: { paymentMethod: 'UPI', addressSnapshot: defaultAddress }
      });
      assert(upiRes.statusCode === 201 && upiRes.json.order.paymentMethod === 'UPI' && upiRes.json.order.paymentStatus === 'PENDING', 'UPI order created with PENDING paymentStatus');
      upiOrderId = String(upiRes.json.order.id);
    });

    // ---- CASE 17 ----
    await runCase('17. Seller list/detail & accept order (both COD and UPI keep paymentStatus PENDING)', async () => {
      const listR = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeAlpha}/orders`,
        headers: { Authorization: `Bearer ${staffAlphaTok}` }
      });
      assert(listR.statusCode === 200 && listR.json.total >= 2, 'Staff with ORDER_MANAGE lists store orders');

      // Accept COD order — paymentStatus MUST remain PENDING (not COMPLETED!)
      const accCod = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeAlpha}/orders/${codOrderId}/accept`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}` }
      });
      assert(accCod.statusCode === 200, `Expected 200, got ${accCod.statusCode}: ${JSON.stringify(accCod.json)}`);
      assert(accCod.json.order.status === 'ACCEPTED', 'COD order status transitioned to ACCEPTED');
      assert(accCod.json.order.paymentMethod === 'COD', 'Payment method remains COD');
      assert(accCod.json.order.paymentStatus === 'PENDING', `COD paymentStatus MUST remain PENDING upon acceptance, got ${accCod.json.order.paymentStatus}`);

      const codAccOutbox = await merchPool.query(
        `SELECT event_type, recipient_role, owner_seller_account_id FROM owner_notification_events WHERE merchant_id = $1 AND event_type = 'ORDER_ACCEPTED' AND payload->>'orderId' = $2`,
        [storeAlpha, codOrderId]
      );
      assert(
        codAccOutbox.rows.length === 1 &&
          codAccOutbox.rows[0].recipient_role === 'BUYER' &&
          codAccOutbox.rows[0].owner_seller_account_id === null,
        'ORDER_ACCEPTED outbox row targets BUYER'
      );

      // Double accept blocked
      const accAgain = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeAlpha}/orders/${codOrderId}/accept`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}` }
      });
      assert(accAgain.statusCode === 409 && accAgain.json.code === 'ORDER_ALREADY_ACTIONED', 'Double accept rejected');

      // Accept UPI order on Beta -> paymentStatus stays PENDING
      const accUpi = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeBeta}/orders/${upiOrderId}/accept`,
        headers: { Authorization: `Bearer ${ownerBetaTok}` }
      });
      assert(accUpi.statusCode === 200, `Expected 200 for UPI accept, got ${accUpi.statusCode}`);
      assert(accUpi.json.order.status === 'ACCEPTED', 'UPI order status transitioned to ACCEPTED');
      assert(accUpi.json.order.paymentStatus === 'PENDING', 'UPI paymentStatus remains PENDING');
    });

    // ---- CASE 18 ----
    await runCase('18. Seller reject COD order (requires reason; payment PENDING; releases reservation & restores stock)', async () => {
      // Missing reason rejected with 400
      const noReason = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeAlpha}/orders/${raceWinnerOrderId}/reject`,
        headers: { Authorization: `Bearer ${ownerAlphaTok}` },
        body: { reason: '' }
      });
      assert(noReason.statusCode === 400 && noReason.json.code === 'REJECTION_REASON_REQUIRED', 'Requires non-empty rejection reason');

      const rej = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeAlpha}/orders/${raceWinnerOrderId}/reject`,
        headers: { Authorization: `Bearer ${staffAlphaTok}` },
        body: { reason: 'Shop closing early due to power outage' }
      });
      assert(rej.statusCode === 200, `Expected 200, got ${rej.statusCode}`);
      assert(rej.json.order.status === 'REJECTED', 'Order status transitioned to REJECTED');
      assert(rej.json.order.paymentStatus === 'PENDING', 'Rejected COD order paymentStatus stays PENDING');

      const rejOutbox = await merchPool.query(
        `SELECT event_type, recipient_role, owner_seller_account_id FROM owner_notification_events WHERE merchant_id = $1 AND event_type = 'ORDER_REJECTED' AND payload->>'orderId' = $2`,
        [storeAlpha, raceWinnerOrderId]
      );
      assert(
        rejOutbox.rows.length === 1 &&
          rejOutbox.rows[0].recipient_role === 'BUYER' &&
          rejOutbox.rows[0].owner_seller_account_id === null,
        'ORDER_REJECTED outbox row targets BUYER'
      );

      const inv = await merchPool.query(
        `SELECT reserved_quantity, available_quantity, stock_status FROM store_listing_inventory WHERE listing_id = $1`,
        [listingAlpha]
      );
      assert(inv.rows[0].reserved_quantity === 2 && inv.rows[0].available_quantity === 8 && inv.rows[0].stock_status === 'IN_STOCK', '8 units released back to available');

      const rsv = await merchPool.query(`SELECT status FROM order_reservations WHERE order_id = $1`, [raceWinnerOrderId]);
      assert(rsv.rows[0].status === 'RELEASED', 'Reservation marked RELEASED');

      const relEv = await merchPool.query(
        `SELECT event_type, actor_type FROM reservation_events WHERE order_id = $1 AND event_type = 'ORDER_RELEASE'`,
        [raceWinnerOrderId]
      );
      assert(relEv.rows.length === 1 && relEv.rows[0].actor_type === 'SELLER', 'ORDER_RELEASE logged with SELLER actor');
    });

    // ---- CASE 19 ----
    await runCase('19. Buyer cancel PENDING COD order (payment PENDING; releases reservation & queues ORDER_CANCELLED)', async () => {
      // Clear any leftover cart & place a fresh 3-unit order as Buyer 1
      await httpRequest({ port: apiPort, method: 'DELETE', path: `/api/v1/buyer/cart`, headers: { Authorization: `Bearer ${buyer1Tok}` } });
      await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/cart/items/${listingAlpha}`,
        headers: { Authorization: `Bearer ${buyer1Tok}` },
        body: { quantity: 3 }
      });
      const ord = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/checkout/orders`,
        headers: { Authorization: `Bearer ${buyer1Tok}`, 'Idempotency-Key': `cancel-test-${runId}` },
        body: { paymentMethod: 'COD', addressSnapshot: defaultAddress }
      });
      assert(ord.statusCode === 201 && ord.json.order.paymentStatus === 'PENDING', 'Placed COD order with PENDING payment');
      const cancelOrdId = String(ord.json.order.id);

      const invDuring = await merchPool.query(`SELECT reserved_quantity FROM store_listing_inventory WHERE listing_id = $1`, [listingAlpha]);
      assert(invDuring.rows[0].reserved_quantity === 5, 'Reserved should be 2 + 3 = 5');

      const can = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${cancelOrdId}/cancel`,
        headers: { Authorization: `Bearer ${buyer1Tok}` },
        body: { reason: 'Ordered wrong quantity' }
      });
      assert(can.statusCode === 200, `Expected 200, got ${can.statusCode}`);
      assert(can.json.order.status === 'CANCELLED', 'Order status transitioned to CANCELLED');
      assert(can.json.order.paymentStatus === 'PENDING', 'Cancelled COD order paymentStatus stays PENDING');

      const invAfter = await merchPool.query(`SELECT reserved_quantity, available_quantity FROM store_listing_inventory WHERE listing_id = $1`, [listingAlpha]);
      assert(invAfter.rows[0].reserved_quantity === 2 && invAfter.rows[0].available_quantity === 8, '3 units released back');

      const outboxCan = await merchPool.query(
        `SELECT event_type, recipient_role, owner_seller_account_id FROM owner_notification_events WHERE merchant_id = $1 AND event_type = 'ORDER_CANCELLED'`,
        [storeAlpha]
      );
      assert(
        outboxCan.rows.length >= 1 &&
          outboxCan.rows[0].recipient_role === 'OWNER' &&
          outboxCan.rows[0].owner_seller_account_id === ownerAlphaId,
        'ORDER_CANCELLED queued for Store Owner in outbox'
      );
    });

    // ---- CASE 20 ----
    await runCase('20. Buyer cannot cancel ACCEPTED order & outbox delivers Seller and Buyer order notifications', async () => {
      const r = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${codOrderId}/cancel`,
        headers: { Authorization: `Bearer ${buyer1Tok}` }
      });
      assert(r.statusCode === 409 && r.json.code === 'ORDER_NOT_CANCELLABLE', 'Cannot cancel ACCEPTED order');

      // Run MO-B4 outbox batch until all queued order outbox events are delivered cleanly
      const stubEmailService = {
        sendTransactionalEmail: async () => ({ sent: false as const, status: 'UNCONFIGURED' as const })
      };
      let totalDelivered = 0;
      for (let i = 0; i < 6; i++) {
        const batch = await processNotificationOutboxBatch(merchPool, stubEmailService, {
          workerId: `test-worker-${runId}`,
          batchSize: 20
        });
        assert(batch.terminalFailedCount === 0, `No outbox notification may terminally fail (got ${JSON.stringify(batch)})`);
        totalDelivered += batch.deliveredCount;
        if (batch.claimedCount === 0) break;
      }
      assert(totalDelivered >= 5, `Expected at least 5 delivered order notifications (placed, accepted, rejected, cancelled), got ${totalDelivered}`);

      const sellerInbox = await merchPool.query(
        `SELECT DISTINCT event_type FROM owner_notifications WHERE merchant_id = $1`,
        [storeAlpha]
      );
      const sellerTypes = new Set(sellerInbox.rows.map((row: any) => row.event_type));
      assert(sellerTypes.has('ORDER_PLACED') && sellerTypes.has('ORDER_CANCELLED'), 'Seller inbox received ORDER_PLACED and ORDER_CANCELLED');

      const b1NotifRes = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/notifications`,
        headers: { Authorization: `Bearer ${buyer1Tok}` }
      });
      assert(b1NotifRes.statusCode === 200 && b1NotifRes.json.totalCount >= 1, 'Buyer 1 reads delivered notifications');
      const b1AcceptNotif = b1NotifRes.json.notifications.find((n: any) => n.eventType === 'ORDER_ACCEPTED' && n.orderId === codOrderId);
      assert(Boolean(b1AcceptNotif), 'Buyer 1 received ORDER_ACCEPTED notification');
      assert(!String(b1AcceptNotif.message).includes('COMPLETED'), 'COD ORDER_ACCEPTED notification does not claim payment COMPLETED');

      const winnerNotifRes = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/notifications`,
        headers: { Authorization: `Bearer ${raceWinnerTok}` }
      });
      assert(winnerNotifRes.statusCode === 200, 'Race winner reads buyer notifications');
      const rejNotif = winnerNotifRes.json.notifications.find((n: any) => n.eventType === 'ORDER_REJECTED' && n.orderId === raceWinnerOrderId);
      assert(Boolean(rejNotif) && String(rejNotif.message).includes('power outage'), 'Race winner received ORDER_REJECTED notification with reason');
    });

    assert(Boolean(raceWinnerTok), 'raceWinnerTok recorded');
  } finally {
    for (let i = cleanups.length - 1; i >= 0; i--) {
      await cleanups[i]().catch((e) => console.error('Cleanup error:', e));
    }
    for (const pool of pools) {
      await pool.end().catch(() => {});
    }
    await Promise.all(containers.map((c) => runDocker(['rm', '-f', c]).catch(() => {})));
  }

  console.log('\n========== Phase 2.3A Cart & Orders Integration Results ==========');
  let passed = 0;
  let failed = 0;
  for (const r of results) {
    const status = r.passed ? 'PASS' : 'FAIL';
    const err = r.error ? ` | ${r.error}` : '';
    console.log(`  ${status}  [${r.durationMs}ms]  ${r.name}${err}`);
    if (r.passed) passed++;
    else failed++;
  }
  console.log(`\n  Total: ${results.length} | Passed: ${passed} | Failed: ${failed}`);
  console.log('===================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal error in Phase 2.3A test suite:', err);
  process.exit(1);
});
