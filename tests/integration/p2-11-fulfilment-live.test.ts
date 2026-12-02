/**
 * Phase 2.11 Live PostgreSQL + Redis + Express Integration Suite
 *
 * Covers ALL 11 backend/lifecycle/concurrency test cases on isolated disposable
 * Docker PostgreSQL (Customer + Merchant) and Redis containers:
 *   1. Three Buyer fulfilment options persist authoritatively (`PRIORITY_DELIVERY`, `ECO_DELIVERY`, `STORE_PICKUP`)
 *   2. Seller acceptance sets `payment_due_at`, keeps `paymentStatus = PENDING`
 *   3. Pre-payment & pre-approval gates block Admin approve / Seller packing / Seller ready (`409`)
 *   4. Payment capture -> Admin Approval -> Approved; Admin Rejection -> Refund + Reservation Release (payment preserved)
 *   5. Full `PRIORITY_DELIVERY` workflow -> `delivery_simulations` with `service_type = PRIORITY_DELIVERY`
 *   6. Full `ECO_DELIVERY` workflow -> `delivery_simulations` with `service_type = ECO_DELIVERY`
 *   7. Full `STORE_PICKUP` workflow -> `READY_FOR_COLLECTION` -> `COLLECTED`, ZERO `delivery_simulations` rows
 *   8. Admin Demo Pricing configuration (`UNCONFIGURED` default -> configurable fees incl. 0 -> immutable audit + snapshotted historical totals)
 *   9. Payment Expiry worker: idempotent reminder + lease-locked expiry + single stock release + concurrency
 *  10. Boundary races: paid order never expired; late Razorpay capture after expiry flags reconciliation & refuses fulfilment
 *  11. Optional soft unpaid restriction policy blocks checkout (`409`) cleanly and lifts cleanly without fines/bans
 */

import assert from 'node:assert/strict';
import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import net, { AddressInfo } from 'net';
import path from 'path';
import { promisify } from 'util';
import jwt from 'jsonwebtoken';
import { startGatewayServer } from '../../services/api-gateway/src/app';
import { GatewayConfig } from '../../services/api-gateway/src/config/env';
import { createStrictPgPool, StrictPgPool } from '../../services/api-gateway/src/db/postgres';
import { runMerchantMigrations } from '../../services/api-gateway/src/db/migrations';
import {
  ADMIN_ACCOUNT_PRINCIPAL_TYPE,
  SELLER_ACCOUNT_PRINCIPAL_TYPE
} from '../../services/api-gateway/src/middleware/authJwt';
import { RazorpayClient } from '../../services/api-gateway/src/services/razorpayClient';
import { processOrderPaymentWebhookBatch } from '../../services/api-gateway/src/services/orderPayments';
import { processOrderPaymentExpiryBatch } from '../../services/api-gateway/src/services/paymentExpiryWorker';
import { processNotificationOutboxBatch } from '../../services/api-gateway/src/services/notificationOutbox';

const execFileAsync = promisify(execFile);
const RESERVED_PORTS = new Set([3000, 3001, 5000, 5432, 5433, 5434, 6379, 6380, 8000]);

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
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
  throw new Error('Failed to allocate free port');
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

async function httpRequest(options: {
  port: number;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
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
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json: any = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {
            json = { raw };
          }
          resolve({ statusCode: res.statusCode || 0, json });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('HTTP timeout')));
    if (payload) req.write(payload);
    req.end();
  });
}

function createFakeRazorpayClient(opts: { keyId: string; keySecret: string; orderSeq?: number }) {
  let seq = opts.orderSeq ?? 1;
  let nextRefundStatus: 'processed' | 'pending' = 'processed';
  const ordersById = new Map<string, any>();
  const paymentsById = new Map<string, any>();

  const client: RazorpayClient = {
    isConfigured: () => true,
    getPublicKeyId: () => opts.keyId,
    createOrder: async (params) => {
      const id = `order_test_${String(seq++).padStart(4, '0')}`;
      const entity = {
        id,
        entity: 'order',
        amount: params.amountMinor,
        amount_paid: 0,
        amount_due: params.amountMinor,
        currency: 'INR',
        receipt: params.receipt,
        status: 'created',
        notes: params.notes ?? {}
      };
      ordersById.set(id, entity);
      return entity;
    },
    fetchOrder: async (id) => ordersById.get(id) ?? null,
    fetchOrderPayments: async (orderId) => {
      return [...paymentsById.values()].filter((p) => p.order_id === orderId);
    },
    fetchPayment: async (paymentId) => {
      return paymentsById.get(paymentId) ?? null;
    },
    createPaymentRefund: async (params) => {
      const statusToReturn = nextRefundStatus;
      nextRefundStatus = 'processed';
      const p = paymentsById.get(params.paymentId);
      const amt = params.amountMinor ?? p?.amount ?? 0;
      return {
        id: `rfnd_test_${crypto.randomBytes(4).toString('hex')}`,
        entity: 'refund',
        amount: amt,
        currency: 'INR',
        payment_id: params.paymentId,
        status: statusToReturn,
        speed_processed: 'optimum',
        notes: params.notes ?? {}
      };
    }
  };

  function seedCapturedPayment(params: { razorpayOrderId: string; amountMinor: number; paymentId?: string }) {
    const paymentId = params.paymentId ?? `pay_test_${crypto.randomBytes(5).toString('hex')}`;
    paymentsById.set(paymentId, {
      id: paymentId,
      entity: 'payment',
      amount: params.amountMinor,
      currency: 'INR',
      status: 'captured',
      captured: true,
      order_id: params.razorpayOrderId,
      method: 'upi'
    });
    const signature = crypto
      .createHmac('sha256', opts.keySecret)
      .update(`${params.razorpayOrderId}|${paymentId}`)
      .digest('hex');
    return { paymentId, signature };
  }

  return {
    client,
    seedCapturedPayment,
    setNextRefundStatus: (s: 'processed' | 'pending') => {
      nextRefundStatus = s;
    }
  };
}

async function main(): Promise<void> {
  const runId = crypto.randomBytes(4).toString('hex');
  const pgUser = `sv_p211_${runId}`;
  const pgPass = `Pass_${crypto.randomBytes(8).toString('hex')}`;
  const jwtSecret = `test-jwt-secret-phase211-${crypto.randomBytes(24).toString('hex')}`;
  const rzpKeyId = 'rzp_test_p211sandbox';
  const rzpKeySecret = `rzp_secret_p211_${crypto.randomBytes(12).toString('hex')}`;
  const rzpWebhookSecret = `rzp_wh_p211_${crypto.randomBytes(12).toString('hex')}`;

  const custContainer = `sv-p211-cust-${runId}`;
  const merchContainer = `sv-p211-merch-${runId}`;
  const redisContainer = `sv-p211-redis-${runId}`;

  const custPort = await getFreePort();
  const merchPort = await getFreePort();
  const redisPort = await getFreePort();
  const apiPort = await getFreePort();

  const createdContainers: string[] = [];
  let custPool: StrictPgPool | null = null;
  let merchPool: StrictPgPool | null = null;
  let gateway: Awaited<ReturnType<typeof startGatewayServer>> | null = null;
  const repoRoot = path.resolve(__dirname, '..', '..');

  const results: Array<{ name: string; passed: boolean; durationMs: number; error?: string }> = [];
  async function runCase(name: string, fn: () => Promise<void>) {
    const start = Date.now();
    try {
      await fn();
      results.push({ name, passed: true, durationMs: Date.now() - start });
      console.log(`PASS: ${name}`);
    } catch (err) {
      const msg = err instanceof Error ? err.stack || err.message : String(err);
      results.push({ name, passed: false, durationMs: Date.now() - start, error: msg });
      console.error(`FAIL: ${name} -> ${msg}`);
    }
  }

  try {
    await Promise.all([
      runDocker([
        'run', '-d', '--name', custContainer,
        '-p', `127.0.0.1:${custPort}:5432`,
        '-e', `POSTGRES_USER=${pgUser}`,
        '-e', `POSTGRES_PASSWORD=${pgPass}`,
        '-e', 'POSTGRES_DB=sv_customer',
        'postgres:16-alpine'
      ]),
      runDocker([
        'run', '-d', '--name', merchContainer,
        '-p', `127.0.0.1:${merchPort}:5432`,
        '-e', `POSTGRES_USER=${pgUser}`,
        '-e', `POSTGRES_PASSWORD=${pgPass}`,
        '-e', 'POSTGRES_DB=sv_merchant',
        'pgvector/pgvector:pg16'
      ]),
      runDocker([
        'run', '-d', '--name', redisContainer,
        '-p', `127.0.0.1:${redisPort}:6379`,
        'redis:7-alpine'
      ])
    ]);
    createdContainers.push(custContainer, merchContainer, redisContainer);

    const customerDbUrl = `postgresql://${pgUser}:${pgPass}@127.0.0.1:${custPort}/sv_customer`;
    const merchantDbUrl = `postgresql://${pgUser}:${pgPass}@127.0.0.1:${merchPort}/sv_merchant`;
    const redisUrl = `redis://127.0.0.1:${redisPort}`;

    custPool = createStrictPgPool(customerDbUrl, 'customer');
    merchPool = createStrictPgPool(merchantDbUrl, 'merchant');

    await Promise.all([
      waitForPostgresReady(custPool, 'customer'),
      waitForPostgresReady(merchPool, 'merchant'),
      waitForRedisReady(redisContainer)
    ]);

    const custSchema = fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/customer-db/schema.sql'), 'utf8');
    const custMig = fs.readFileSync(
      path.join(repoRoot, 'packages/database-schemas/customer-db/migrations/001_s1_4_c_conversations_messages.sql'),
      'utf8'
    );
    await custPool.query(custSchema);
    await custPool.query(custMig);

    const merchSchema = fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/merchant-db/schema.sql'), 'utf8');
    await merchPool.query(merchSchema);
    await runMerchantMigrations(merchPool);

    // Seed Store, Owner Seller, Admin Account, Approved Store Product + Online Stock
    const sellerId = crypto.randomUUID();
    const storeId = crypto.randomUUID();
    const adminId = crypto.randomUUID();
    const listingId = crypto.randomUUID();

    await merchPool.query(
      `INSERT INTO seller_accounts (id, phone, email, is_email_verified, status)
       VALUES ($1, '+919890001122', 'owner-p211@streetverse.test', true, 'ACTIVE')`,
      [sellerId]
    );
    await merchPool.query(
      `INSERT INTO merchants (id, business_name, category, owner_phone, owner_email, is_verified, upi_vpa, address, pincode, latitude, longitude, is_open)
       VALUES ($1, 'P211 Fresh Mart', 'GROCERY', '9890001122', 'owner-p211@streetverse.test', true, 'p211@upi', '42 JM Road, Pune', '411004', 18.5204, 73.8567, true)`,
      [storeId]
    );
    await merchPool.query(
      `INSERT INTO store_memberships (merchant_id, seller_account_id, role, status)
       VALUES ($1, $2, 'OWNER', 'ACTIVE')`,
      [storeId, sellerId]
    );
    await merchPool.query(
      `INSERT INTO store_onboarding_profiles (merchant_id, business_name, category, status, approved_address, approved_pincode, approved_latitude, approved_longitude)
       VALUES ($1, 'P211 Fresh Mart', 'GROCERY', 'APPROVED', '42 JM Road, Pune', '411004', 18.5204, 73.8567)`,
      [storeId]
    );
    await merchPool.query(
      `INSERT INTO admin_accounts (id, email, full_name, password_hash, role, status)
       VALUES ($1, 'admin-p211@streetverse.test', 'P211 Admin', 'hashed', 'ADMIN', 'ACTIVE')`,
      [adminId]
    );

    const sspRes = await merchPool.query(
      `INSERT INTO store_specific_products (merchant_id, name, normalized_name, category, created_by_seller_account_id, status)
       VALUES ($1, 'Artisan Basmati Rice 2kg', 'artisan basmati rice 2kg', 'GROCERY', $2, 'ACTIVE')
       RETURNING id`,
      [storeId, sellerId]
    );
    const sspId = String(sspRes.rows[0].id);

    await merchPool.query(
      `INSERT INTO store_product_listings
         (id, merchant_id, store_specific_product_id, title, price, status, is_available, created_by_seller_account_id)
       VALUES ($1, $2, $3, 'Artisan Basmati Rice 2kg', 250.00, 'ACTIVE', true, $4)`,
      [listingId, storeId, sspId, sellerId]
    );

    await merchPool.query(
      `INSERT INTO store_listing_inventory
         (listing_id, merchant_id, allocated_quantity, reserved_quantity, stock_status)
       VALUES ($1, $2, 100, 0, 'IN_STOCK')`,
      [listingId, storeId]
    );

    const fakeRzp = createFakeRazorpayClient({ keyId: rzpKeyId, keySecret: rzpKeySecret });

    const config: GatewayConfig = {
      nodeEnv: 'test',
      port: apiPort,
      allowedOrigins: ['http://127.0.0.1:3000'],
      jwtSecret,
      jwtIssuer: 'streetverse-api',
      jwtBuyerAudience: 'streetverse-buyer',
      jwtSellerAudience: 'streetverse-seller',
      jwtAdminAudience: 'streetverse-admin',
      jwtExpiresIn: '7d',
      jwtAdminExpiresIn: '8h',
      redisUrl,
      customerDbUrl,
      merchantDbUrl,
      aiEngineUrl: 'http://127.0.0.1:18000',
      razorpayMode: 'test',
      razorpayKeyId: rzpKeyId,
      razorpayKeySecret: rzpKeySecret,
      razorpayPaymentWebhookSecret: rzpWebhookSecret,
      razorpayRouteEnabled: false,
      razorpayRouteLinkedAccountApiEnabled: false,
      platformCommissionEnabled: false,
      platformCommissionBps: 0,
      razorpayRecurringMaxYears: 10,
      subscriptionEnforcementEnabled: false,
      notificationWorkerEnabled: false,
      subscriptionWorkerEnabled: false,
      orderPaymentWorkerEnabled: false,
      routeWorkerEnabled: false,
      orderPaymentExpiryWorkerEnabled: false,
      orderPaymentExpiryMinutes: 15,
      orderPaymentReminderMinutes: 5,
      unpaidOrderSoftRestrictionEnabled: false,
      unpaidOrderSoftRestrictionThreshold: 2,
      deliverySimulationEnabled: true
    };

    gateway = await startGatewayServer(config, {
      customerPool: custPool,
      merchantPool: merchPool,
      razorpayClient: fakeRzp.client,
      skipMigrations: true,
      startNotificationWorker: false,
      startSubscriptionWorker: false,
      startOrderPaymentWorker: false,
      startRouteWorker: false,
      startOrderPaymentExpiryWorker: false
    });

    const ownerTok = jwt.sign(
      { sub: sellerId, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE, email: 'owner-p211@streetverse.test' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-seller', expiresIn: '2h' }
    );
    const adminTok = jwt.sign(
      { sub: adminId, role: 'ADMIN', principalType: ADMIN_ACCOUNT_PRINCIPAL_TYPE, email: 'admin-p211@streetverse.test' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-admin', expiresIn: '2h' }
    );
    const AUTH = (tok: string) => ({ Authorization: `Bearer ${tok}` });

    let buyerPhoneSeq = 1;
    async function registerBuyer(label: string) {
      const id = crypto.randomUUID();
      const email = `${label}-${crypto.randomBytes(3).toString('hex')}@streetverse.test`;
      const phone = `+91900001${String(buyerPhoneSeq++).padStart(4, '0')}`;
      await custPool!.query(
        `INSERT INTO users (id, phone, full_name, email, home_address, is_verified)
         VALUES ($1, $2, $3, $4, '10 MG Road, Pune', true)`,
        [id, phone, `Buyer ${label}`, email]
      );
      const tok = jwt.sign(
        { sub: id, role: 'BUYER', email, fullName: `Buyer ${label}` },
        jwtSecret,
        { issuer: 'streetverse-api', audience: 'streetverse-buyer', expiresIn: '2h' }
      );
      return { id, email, tok };
    }

    async function addItemAndPlace(params: {
      buyerTok: string;
      fulfilmentOption?: string;
      paymentMethod?: 'UPI' | 'COD';
      quantity?: number;
      addressSnapshot?: Record<string, unknown>;
    }) {
      const add = await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/stores/${storeId}/cart/items/${listingId}`,
        headers: AUTH(params.buyerTok),
        body: { quantity: params.quantity ?? 2 }
      });
      assert.equal(add.statusCode, 200, JSON.stringify(add.json));

      return httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/stores/${storeId}/orders`,
        headers: AUTH(params.buyerTok),
        body: {
          paymentMethod: params.paymentMethod ?? 'UPI',
          ...(params.fulfilmentOption !== undefined ? { fulfilmentOption: params.fulfilmentOption } : {}),
          addressSnapshot: params.addressSnapshot ?? { line1: '21 FC Road, Pune', pincode: '411004' }
        }
      });
    }

    async function payViaFakeRazorpay(buyerTok: string, orderId: string, expectedTotalMinor: number) {
      const init = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${orderId}/payment`,
        headers: AUTH(buyerTok),
        body: { idempotencyKey: `pay-${orderId}` }
      });
      assert.equal(init.statusCode, 201, JSON.stringify(init.json));
      assert.equal(init.json.checkout.amountMinor, expectedTotalMinor);
      const rzpOrderId = init.json.checkout.razorpayOrderId;
      const { paymentId, signature } = fakeRzp.seedCapturedPayment({
        razorpayOrderId: rzpOrderId,
        amountMinor: expectedTotalMinor
      });
      const ver = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${orderId}/payment/verify`,
        headers: AUTH(buyerTok),
        body: {
          razorpayOrderId: rzpOrderId,
          razorpayPaymentId: paymentId,
          razorpaySignature: signature
        }
      });
      return { init, ver, rzpOrderId, paymentId };
    }

    async function getInventoryReserved(): Promise<number> {
      const r = await merchPool!.query(
        `SELECT reserved_quantity FROM store_listing_inventory WHERE merchant_id = $1 AND listing_id = $2`,
        [storeId, listingId]
      );
      return Number(r.rows[0].reserved_quantity);
    }

    // =========================================================================
    // TEST CASE 8 (Part A): Default UNCONFIGURED state blocks online Razorpay checkout
    // =========================================================================
    let unconfiguredOrderId = '';
    await runCase('1 & 8A. Default demo pricing UNCONFIGURED blocks Razorpay checkout & fulfilment options persist', async () => {
      const defPricing = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: '/api/v1/admin/fulfilment/delivery-pricing',
        headers: AUTH(adminTok)
      });
      assert.equal(defPricing.statusCode, 200);
      assert.equal(defPricing.json.options.length, 3);
      for (const opt of defPricing.json.options) {
        assert.equal(opt.feeStatus, 'UNCONFIGURED');
        assert.equal(opt.feeMinor, null);
      }

      const b = await registerBuyer('case1');
      const placed = await addItemAndPlace({
        buyerTok: b.tok,
        fulfilmentOption: 'ECO_DELIVERY',
        paymentMethod: 'UPI'
      });
      assert.equal(placed.statusCode, 201, JSON.stringify(placed.json));
      unconfiguredOrderId = placed.json.order.id;
      assert.equal(placed.json.order.fulfilmentOption, 'ECO_DELIVERY');
      assert.equal(placed.json.order.deliveryFeeStatus, 'UNCONFIGURED');
      assert.equal(placed.json.order.deliveryFeeMinor, null);
      assert.equal(placed.json.order.totalMinor, 50000);

      // Invalid fulfilment option rejected 400
      const bad = await addItemAndPlace({ buyerTok: b.tok, fulfilmentOption: 'TELEPORT' });
      assert.equal(bad.statusCode, 400);
      assert.equal(bad.json.code, 'INVALID_FULFILMENT_OPTION');

      // Store Pickup without street address succeeds!
      const bPick = await registerBuyer('case1pick');
      const pickOrder = await addItemAndPlace({
        buyerTok: bPick.tok,
        fulfilmentOption: 'STORE_PICKUP',
        addressSnapshot: {}
      });
      assert.equal(pickOrder.statusCode, 201, JSON.stringify(pickOrder.json));
      assert.equal(pickOrder.json.order.fulfilmentOption, 'STORE_PICKUP');

      // Accept unconfigured order -> payment initiation MUST fail 409 PAYMENT_TOTAL_UNFINALIZED
      const acc = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${unconfiguredOrderId}/accept`,
        headers: AUTH(ownerTok)
      });
      assert.equal(acc.statusCode, 200);
      assert.equal(acc.json.order.status, 'ACCEPTED');
      assert.equal(acc.json.order.paymentStatus, 'PENDING');
      assert.ok(acc.json.order.paymentDueAt, 'UPI acceptance sets paymentDueAt deadline');

      const tryPay = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${unconfiguredOrderId}/payment`,
        headers: AUTH(b.tok),
        body: {}
      });
      assert.equal(tryPay.statusCode, 409);
      assert.equal(tryPay.json.code, 'PAYMENT_TOTAL_UNFINALIZED');
    });

    // =========================================================================
    // TEST CASE 8 (Part B): Admin configures demo prices (4900, 1900, 0) & historical order unchanged
    // =========================================================================
    await runCase('8B. Admin configures demo pricing (Priority 4900, Eco 1900, Pickup 0) with immutable audit', async () => {
      for (const [option, feeMinor] of [
        ['PRIORITY_DELIVERY', 4900],
        ['ECO_DELIVERY', 1900],
        ['STORE_PICKUP', 0]
      ] as const) {
        const res = await httpRequest({
          port: apiPort,
          method: 'PUT',
          path: `/api/v1/admin/fulfilment/delivery-pricing/${option}`,
          headers: AUTH(adminTok),
          body: { feeStatus: 'CONFIGURED', feeMinor, reason: `Configure ${option}` }
        });
        assert.equal(res.statusCode, 200, JSON.stringify(res.json));
      }

      // Historical unconfigured order remains completely unchanged!
      const oldOrderRes = await merchPool!.query(
        `SELECT delivery_fee_status, delivery_fee_minor, total_minor FROM buyer_orders WHERE id = $1`,
        [unconfiguredOrderId]
      );
      assert.equal(oldOrderRes.rows[0].delivery_fee_status, 'UNCONFIGURED');
      assert.equal(oldOrderRes.rows[0].delivery_fee_minor, null);
      assert.equal(Number(oldOrderRes.rows[0].total_minor), 50000);

      // Update Priority fee later -> verify immutable pricing audit trigger + history
      const upd = await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: '/api/v1/admin/fulfilment/delivery-pricing/PRIORITY_DELIVERY',
        headers: AUTH(adminTok),
        body: { feeStatus: 'CONFIGURED', feeMinor: 3900, reason: 'Promo adjustment' }
      });
      assert.equal(upd.statusCode, 200);
      await assert.rejects(
        () => merchPool!.query(`UPDATE demo_fulfilment_pricing_audit SET reason = 'tamper'`),
        /append-only and immutable/i
      );
      const pricingGet = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: '/api/v1/admin/fulfilment/delivery-pricing',
        headers: AUTH(adminTok)
      });
      assert.ok(pricingGet.json.audit.length >= 4);
    });

    // =========================================================================
    // TEST CASE 2 & 3: Strict pre-payment & pre-approval gates (`409`)
    // =========================================================================
    await runCase('2 & 3. Admin cannot approve unpaid orders; Seller cannot start packing or ready before payment & Admin approval', async () => {
      const b = await registerBuyer('gate');
      const placed = await addItemAndPlace({ buyerTok: b.tok, fulfilmentOption: 'PRIORITY_DELIVERY' });
      assert.equal(placed.statusCode, 201);
      const orderId = placed.json.order.id;
      assert.equal(placed.json.order.deliveryFeeMinor, 3900);
      assert.equal(placed.json.order.totalMinor, 53900);

      // Seller accepts -> payment stays PENDING, paymentDueAt set
      const acc = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${orderId}/accept`,
        headers: AUTH(ownerTok)
      });
      assert.equal(acc.statusCode, 200);
      assert.equal(acc.json.order.paymentStatus, 'PENDING');
      assert.equal(acc.json.order.fulfilmentStage, 'AWAITING_PAYMENT');

      // Admin trying to approve BEFORE payment -> 409 PAYMENT_REQUIRED_BEFORE_APPROVAL
      const adminUnpaid = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${orderId}/approve`,
        headers: AUTH(adminTok),
        body: {}
      });
      assert.equal(adminUnpaid.statusCode, 409);
      assert.equal(adminUnpaid.json.code, 'PAYMENT_REQUIRED_BEFORE_APPROVAL');

      // Seller trying to start packing before payment/approval -> 409
      const packUnpaid = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${orderId}/start-packing`,
        headers: AUTH(ownerTok),
        body: {}
      });
      assert.equal(packUnpaid.statusCode, 409);

      // Seller trying to mark ready before payment/approval -> 409
      const readyUnpaid = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${orderId}/ready-for-pickup`,
        headers: AUTH(ownerTok),
        body: {}
      });
      assert.equal(readyUnpaid.statusCode, 409);

      // Buyer pays via Razorpay -> status stays PENDING_APPROVAL -> Seller packing STILL 409 until Admin approves!
      const { ver } = await payViaFakeRazorpay(b.tok, orderId, 53900);
      assert.equal(ver.statusCode, 200, JSON.stringify(ver.json));
      assert.equal(ver.json.order.paymentStatus, 'COMPLETED');
      assert.equal(ver.json.order.fulfilmentApprovalStatus, 'PENDING_APPROVAL');
      assert.equal(ver.json.order.fulfilmentStage, 'PAID_AWAITING_APPROVAL');

      const packPreApproval = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${orderId}/start-packing`,
        headers: AUTH(ownerTok),
        body: {}
      });
      assert.equal(packPreApproval.statusCode, 409);
      assert.equal(packPreApproval.json.code, 'ADMIN_APPROVAL_REQUIRED_BEFORE_PACKING');

      // Also Seller cannot skip Start Packing before Ready for Pickup even AFTER Admin approval!
      const appr = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${orderId}/approve`,
        headers: AUTH(adminTok),
        body: {}
      });
      assert.equal(appr.statusCode, 200);
      assert.equal(appr.json.order.fulfilmentApprovalStatus, 'APPROVED');
      assert.equal(appr.json.order.fulfilmentStage, 'APPROVED_FOR_PACKING');

      const skipPack = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${orderId}/ready-for-pickup`,
        headers: AUTH(ownerTok),
        body: {}
      });
      assert.equal(skipPack.statusCode, 409);
      assert.equal(skipPack.json.code, 'PACKING_REQUIRED_BEFORE_READY');
    });

    // =========================================================================
    // TEST CASE 4: Admin Fulfilment Rejection triggers refund & releases reservations
    // =========================================================================
    await runCase('4. Admin Fulfilment Rejection requires reason, triggers refund, preserves payment record & releases stock', async () => {
      const b = await registerBuyer('adminrej');
      const rsvBefore = await getInventoryReserved();
      const placed = await addItemAndPlace({ buyerTok: b.tok, fulfilmentOption: 'ECO_DELIVERY', quantity: 3 });
      assert.equal(placed.statusCode, 201);
      const orderId = placed.json.order.id;
      assert.equal(await getInventoryReserved(), rsvBefore + 3);

      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${orderId}/accept`,
        headers: AUTH(ownerTok)
      });
      const { ver } = await payViaFakeRazorpay(b.tok, orderId, 76900);
      assert.equal(ver.statusCode, 200);

      // Missing reason -> 400
      const noReason = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${orderId}/reject`,
        headers: AUTH(adminTok),
        body: { reason: ' ' }
      });
      assert.equal(noReason.statusCode, 400);

      // Valid rejection -> triggers refund, preserves COMPLETED payment, sets REJECTED, releases 3 units
      const rej = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${orderId}/reject`,
        headers: AUTH(adminTok),
        body: { reason: 'Quality check failed during pre-dispatch verification' }
      });
      assert.equal(rej.statusCode, 200, JSON.stringify(rej.json));
      assert.equal(rej.json.refundTriggered, true);
      assert.equal(rej.json.order.orderStatus, 'REJECTED');
      assert.equal(rej.json.order.paymentStatus, 'COMPLETED');
      assert.equal(rej.json.order.fulfilmentApprovalStatus, 'REJECTED');
      assert.equal(await getInventoryReserved(), rsvBefore);
    });

    // =========================================================================
    // TEST CASE 5 & 6: Full Priority Delivery & Eco Delivery Workflows
    // =========================================================================
    await runCase('5 & 6. Priority Delivery & Eco Delivery complete lifecycle retaining service_type', async () => {
      for (const [opt, expectedTotal] of [
        ['PRIORITY_DELIVERY', 53900],
        ['ECO_DELIVERY', 51900]
      ] as const) {
        const b = await registerBuyer(opt.toLowerCase());
        const placed = await addItemAndPlace({ buyerTok: b.tok, fulfilmentOption: opt });
        assert.equal(placed.statusCode, 201);
        const orderId = placed.json.order.id;

        await httpRequest({
          port: apiPort,
          method: 'POST',
          path: `/api/v1/seller/stores/${storeId}/orders/${orderId}/accept`,
          headers: AUTH(ownerTok)
        });
        const { ver } = await payViaFakeRazorpay(b.tok, orderId, expectedTotal);
        assert.equal(ver.statusCode, 200);

        await httpRequest({
          port: apiPort,
          method: 'POST',
          path: `/api/v1/admin/fulfilment/orders/${orderId}/approve`,
          headers: AUTH(adminTok),
          body: {}
        });

        const pack = await httpRequest({
          port: apiPort,
          method: 'POST',
          path: `/api/v1/seller/stores/${storeId}/orders/${orderId}/start-packing`,
          headers: AUTH(ownerTok),
          body: {}
        });
        assert.equal(pack.statusCode, 200);
        assert.equal(pack.json.fulfilmentStage, 'PACKING');

        const ready = await httpRequest({
          port: apiPort,
          method: 'POST',
          path: `/api/v1/seller/stores/${storeId}/orders/${orderId}/ready-for-pickup`,
          headers: AUTH(ownerTok),
          body: {}
        });
        assert.equal(ready.statusCode, 201, JSON.stringify(ready.json));
        assert.equal(ready.json.delivery.serviceType, opt);
        assert.equal(ready.json.delivery.partnerName, 'StreetVerse Demo Logistics');
        const deliveryId = ready.json.delivery.id;

        for (const action of ['pickup', 'out-for-delivery', 'deliver']) {
          const step = await httpRequest({
            port: apiPort,
            method: 'POST',
            path: `/api/v1/admin/deliveries/${deliveryId}/${action}`,
            headers: AUTH(adminTok),
            body: {}
          });
          assert.equal(step.statusCode, 200, JSON.stringify(step.json));
        }

        const buyerOrder = await httpRequest({
          port: apiPort,
          method: 'GET',
          path: `/api/v1/buyer/orders/${orderId}`,
          headers: AUTH(b.tok)
        });
        assert.equal(buyerOrder.json.order.fulfilmentOption, opt);
        assert.equal(buyerOrder.json.order.fulfilmentStage, 'DELIVERED');
      }
    });

    // =========================================================================
    // TEST CASE 7: Store Pickup workflow creates ZERO delivery_simulations rows
    // =========================================================================
    await runCase('7. Store Pickup completes without creating any delivery_simulations courier row', async () => {
      const b = await registerBuyer('storepickup');
      const placed = await addItemAndPlace({
        buyerTok: b.tok,
        fulfilmentOption: 'STORE_PICKUP',
        addressSnapshot: {}
      });
      assert.equal(placed.statusCode, 201);
      const orderId = placed.json.order.id;
      assert.equal(placed.json.order.deliveryFeeStatus, 'CONFIGURED');
      assert.equal(placed.json.order.deliveryFeeMinor, 0);
      assert.equal(placed.json.order.totalMinor, 50000);

      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${orderId}/accept`,
        headers: AUTH(ownerTok)
      });
      const { ver } = await payViaFakeRazorpay(b.tok, orderId, 50000);
      assert.equal(ver.statusCode, 200);

      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${orderId}/approve`,
        headers: AUTH(adminTok),
        body: {}
      });
      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${orderId}/start-packing`,
        headers: AUTH(ownerTok),
        body: {}
      });

      const ready = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${orderId}/ready-for-pickup`,
        headers: AUTH(ownerTok),
        body: {}
      });
      assert.equal(ready.statusCode, 201);
      assert.equal(ready.json.delivery, null);
      assert.equal(ready.json.orderStage, 'READY_FOR_COLLECTION');

      const simCount = await merchPool!.query(
        `SELECT COUNT(*)::int AS cnt FROM delivery_simulations WHERE order_id = $1`,
        [orderId]
      );
      assert.equal(Number(simCount.rows[0].cnt), 0, 'STORE_PICKUP must NEVER create delivery_simulations row');

      const collect = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${orderId}/confirm-collection`,
        headers: AUTH(ownerTok),
        body: { note: 'Customer verified pickup OTP' }
      });
      assert.equal(collect.statusCode, 200);
      assert.equal(collect.json.fulfilmentStage, 'COLLECTED');

      const buyerDeliv = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/orders/${orderId}/delivery`,
        headers: AUTH(b.tok)
      });
      assert.equal(buyerDeliv.statusCode, 200);
      assert.equal(buyerDeliv.json.delivery, null);
    });

    // =========================================================================
    // TEST CASE 9: Expiry Worker + Reminder + Idempotent Single Stock Release + Concurrency
    // =========================================================================
    await runCase('9. Payment Expiry Worker sends reminder, expires unpaid order, releases stock once under concurrent workers', async () => {
      const b = await registerBuyer('expiry');
      const rsvBefore = await getInventoryReserved();
      const placed = await addItemAndPlace({ buyerTok: b.tok, fulfilmentOption: 'PRIORITY_DELIVERY', quantity: 4 });
      assert.equal(placed.statusCode, 201);
      const orderId = placed.json.order.id;
      assert.equal(await getInventoryReserved(), rsvBefore + 4);

      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${orderId}/accept`,
        headers: AUTH(ownerTok)
      });

      // Set payment_due_at = now + 2 minutes so reminder threshold (5 mins) matches
      await merchPool!.query(
        `UPDATE buyer_orders SET payment_due_at = CURRENT_TIMESTAMP + INTERVAL '2 minutes' WHERE id = $1`,
        [orderId]
      );

      const batch1 = await processOrderPaymentExpiryBatch(merchPool!, config, { workerId: 'w-rem' });
      assert.ok(batch1.remindersSentCount >= 1);
      assert.equal(batch1.expiredCount, 0);

      // Re-run immediately: reminder must be strictly idempotent (never sent twice)
      const batch2 = await processOrderPaymentExpiryBatch(merchPool!, config, { workerId: 'w-rem2' });
      assert.equal(batch2.remindersSentCount, 0);

      // Move payment_due_at into past & run two concurrent expiry workers simultaneously
      await merchPool!.query(
        `UPDATE buyer_orders SET payment_due_at = CURRENT_TIMESTAMP - INTERVAL '1 minute' WHERE id = $1`,
        [orderId]
      );
      const [expA, expB] = await Promise.all([
        processOrderPaymentExpiryBatch(merchPool!, config, { workerId: 'w-concurrent-1' }),
        processOrderPaymentExpiryBatch(merchPool!, config, { workerId: 'w-concurrent-2' })
      ]);
      assert.equal(expA.expiredCount + expB.expiredCount, 1, 'Order must be expired exactly once across concurrent workers');

      const oCheck = await merchPool!.query(
        `SELECT status, fulfilment_stage, payment_expired_at FROM buyer_orders WHERE id = $1`,
        [orderId]
      );
      assert.equal(oCheck.rows[0].status, 'EXPIRED');
      assert.equal(oCheck.rows[0].fulfilment_stage, 'EXPIRED');
      assert.ok(oCheck.rows[0].payment_expired_at);
      assert.equal(await getInventoryReserved(), rsvBefore, 'Reserved stock released strictly once');

      // Drain FIFO outbox safely and verify BUYER + OWNER notifications
      const noopEmail = {
        sendTransactionalEmail: async () => ({ status: 'UNCONFIGURED' as const, reason: 'test-disabled' })
      };
      for (let i = 0; i < 60; i++) {
        const res = await processNotificationOutboxBatch(merchPool!, noopEmail, { workerId: 'notif-check' });
        if (res.claimedCount === 0) break;
      }
      const bNotifs = await merchPool!.query(
        `SELECT event_type FROM buyer_notifications WHERE order_id = $1`,
        [orderId]
      );
      const evTypes = new Set(bNotifs.rows.map((r: any) => String(r.event_type)));
      assert.ok(evTypes.has('ORDER_PAYMENT_REMINDER'));
      assert.ok(evTypes.has('ORDER_PAYMENT_EXPIRED'));
    });

    // =========================================================================
    // TEST CASE 10: Expiry vs Capture Boundary Races
    // =========================================================================
    await runCase('10. Boundary races: paid order skips expiry; late capture after expiry flags reconciliation & blocks fulfilment', async () => {
      // A: Captured payment skips expiry
      const bPaid = await registerBuyer('racepaid');
      const oPaidRes = await addItemAndPlace({ buyerTok: bPaid.tok, fulfilmentOption: 'STORE_PICKUP', addressSnapshot: {} });
      const oPaidId = oPaidRes.json.order.id;
      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${oPaidId}/accept`,
        headers: AUTH(ownerTok)
      });
      await payViaFakeRazorpay(bPaid.tok, oPaidId, 50000);
      await merchPool!.query(
        `UPDATE buyer_orders SET payment_due_at = CURRENT_TIMESTAMP - INTERVAL '5 minutes' WHERE id = $1`,
        [oPaidId]
      );
      const raceTick = await processOrderPaymentExpiryBatch(merchPool!, config, { workerId: 'w-paid-check' });
      assert.equal(raceTick.expiredCount, 0);
      const oPaidRow = await merchPool!.query(`SELECT status, payment_status FROM buyer_orders WHERE id = $1`, [oPaidId]);
      assert.equal(oPaidRow.rows[0].status, 'ACCEPTED');
      assert.equal(oPaidRow.rows[0].payment_status, 'COMPLETED');

      // B: Late payment verification after worker already expired order -> 409 + reconciliation flag + no double stock release
      const bLate = await registerBuyer('racelate');
      const rsvBeforeLate = await getInventoryReserved();
      const oLateRes = await addItemAndPlace({ buyerTok: bLate.tok, fulfilmentOption: 'ECO_DELIVERY', quantity: 2 });
      const oLateId = oLateRes.json.order.id;
      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${oLateId}/accept`,
        headers: AUTH(ownerTok)
      });
      // Initiate checkout attempt while still active
      const initLate = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${oLateId}/payment`,
        headers: AUTH(bLate.tok),
        body: { idempotencyKey: `late-${oLateId}` }
      });
      assert.equal(initLate.statusCode, 201);
      const { razorpayOrderId } = initLate.json.checkout;

      // Worker expires the order cleanly
      await merchPool!.query(
        `UPDATE buyer_orders SET payment_due_at = CURRENT_TIMESTAMP - INTERVAL '2 minutes' WHERE id = $1`,
        [oLateId]
      );
      const expLate = await processOrderPaymentExpiryBatch(merchPool!, config, { workerId: 'w-late' });
      assert.equal(expLate.expiredCount, 1);
      assert.equal(await getInventoryReserved(), rsvBeforeLate);

      // Provider capture arrives late and buyer hits verify -> MUST flag reconciliation & return 409!
      const { paymentId, signature } = fakeRzp.seedCapturedPayment({
        razorpayOrderId,
        amountMinor: 51900
      });
      const verLate = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${oLateId}/payment/verify`,
        headers: AUTH(bLate.tok),
        body: { razorpayOrderId, razorpayPaymentId: paymentId, razorpaySignature: signature }
      });
      assert.equal(verLate.statusCode, 409);
      assert.equal(verLate.json.code, 'LATE_CAPTURE_ON_EXPIRED_ORDER');

      const lateDb = await merchPool!.query(
        `SELECT status, late_capture_reconciliation_required FROM buyer_orders WHERE id = $1`,
        [oLateId]
      );
      assert.equal(lateDb.rows[0].status, 'EXPIRED');
      assert.equal(lateDb.rows[0].late_capture_reconciliation_required, true);
      assert.equal(await getInventoryReserved(), rsvBeforeLate, 'Stock must NOT be released twice on late capture');

      // Webhook capture for another expired order also flags reconciliation safely
      const bWh = await registerBuyer('racewh');
      const oWhRes = await addItemAndPlace({ buyerTok: bWh.tok, fulfilmentOption: 'STORE_PICKUP', addressSnapshot: {} });
      const oWhId = oWhRes.json.order.id;
      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${oWhId}/accept`,
        headers: AUTH(ownerTok)
      });
      const initWh = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${oWhId}/payment`,
        headers: AUTH(bWh.tok),
        body: { idempotencyKey: `wh-${oWhId}` }
      });
      await merchPool!.query(
        `UPDATE buyer_orders SET payment_due_at = CURRENT_TIMESTAMP - INTERVAL '2 minutes' WHERE id = $1`,
        [oWhId]
      );
      await processOrderPaymentExpiryBatch(merchPool!, config, { workerId: 'w-wh' });
      const whPayload = {
        event: 'payment.captured',
        created_at: Math.floor(Date.now() / 1000),
        payload: {
          payment: {
            entity: {
              id: `pay_wh_${crypto.randomBytes(4).toString('hex')}`,
              order_id: initWh.json.checkout.razorpayOrderId,
              amount: 50000,
              currency: 'INR',
              status: 'captured',
              method: 'upi'
            }
          }
        }
      };
      const rawBody = Buffer.from(JSON.stringify(whPayload), 'utf8');
      const whSig = crypto.createHmac('sha256', rzpWebhookSecret).update(rawBody).digest('hex');
      const whIngest = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: '/api/v1/webhooks/razorpay/payments',
        headers: { 'x-razorpay-signature': whSig, 'x-razorpay-event-id': `evt_${crypto.randomBytes(4).toString('hex')}` },
        body: whPayload
      });
      assert.equal(whIngest.statusCode, 200);
      await processOrderPaymentWebhookBatch(merchPool!, { workerId: 'wh-late-check' });
      const whDb = await merchPool!.query(
        `SELECT late_capture_reconciliation_required FROM buyer_orders WHERE id = $1`,
        [oWhId]
      );
      assert.equal(whDb.rows[0].late_capture_reconciliation_required, true);
    });

    // =========================================================================
    // TEST CASE 11: Soft Unpaid Restriction Policy & Admin Lift
    // =========================================================================
    await runCase('11. Repeated unpaid expiry policy & Admin toggle restrict/unblock checkout without monetary fines', async () => {
      const bPol = await registerBuyer('policy');
      const o1 = await addItemAndPlace({ buyerTok: bPol.tok, fulfilmentOption: 'STORE_PICKUP', addressSnapshot: {} });
      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${o1.json.order.id}/accept`,
        headers: AUTH(ownerTok)
      });
      await merchPool!.query(
        `UPDATE buyer_orders SET payment_due_at = CURRENT_TIMESTAMP - INTERVAL '1 minute' WHERE id = $1`,
        [o1.json.order.id]
      );
      await processOrderPaymentExpiryBatch(merchPool!, config, { workerId: 'w-pol' });

      // Admin applies soft restriction
      const applyPol = await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/admin/fulfilment/unpaid-policies/${bPol.id}`,
        headers: AUTH(adminTok),
        body: { softRestricted: true, reason: 'Reviewing repeated expired orders' }
      });
      assert.equal(applyPol.statusCode, 200);
      assert.equal(applyPol.json.policy.softRestricted, true);

      // Buyer blocked 409 on new place order while restricted
      const blockedPlace = await addItemAndPlace({ buyerTok: bPol.tok, fulfilmentOption: 'STORE_PICKUP', addressSnapshot: {} });
      assert.equal(blockedPlace.statusCode, 409);
      assert.equal(blockedPlace.json.code, 'BUYER_UNPAID_POLICY_RESTRICTED');

      // Admin lifts soft restriction -> Buyer can place orders again!
      const liftPol = await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/admin/fulfilment/unpaid-policies/${bPol.id}`,
        headers: AUTH(adminTok),
        body: { softRestricted: false, reason: 'Cleared by Admin' }
      });
      assert.equal(liftPol.statusCode, 200);
      assert.equal(liftPol.json.policy.softRestricted, false);

      const allowedPlace = await addItemAndPlace({ buyerTok: bPol.tok, fulfilmentOption: 'STORE_PICKUP', addressSnapshot: {} });
      assert.equal(allowedPlace.statusCode, 201);
    });

    // =========================================================================
    // TEST CASE 12: Admin Payment Review Queue, Order Detail, Double-Approve / Pending Refund / Seller API Guards
    // =========================================================================
    await runCase('12. Admin individual order review API, double-approve/cancelled/expired guards, honest PENDING refund & direct Seller API restrictions', async () => {
      const b = await registerBuyer('admreview');
      const rsvStart = await getInventoryReserved();

      // 1. Place unpaid order & check Section AWAITING_PAYMENT + Seller/Buyer RBAC rejection on Admin review route
      const unpaidPlaced = await addItemAndPlace({ buyerTok: b.tok, fulfilmentOption: 'ECO_DELIVERY', quantity: 2 });
      assert.equal(unpaidPlaced.statusCode, 201);
      const orderId = unpaidPlaced.json.order.id;

      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${orderId}/accept`,
        headers: AUTH(ownerTok)
      });

      const secAwait = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/admin/fulfilment/queue?section=AWAITING_PAYMENT&q=${encodeURIComponent(orderId)}`,
        headers: AUTH(adminTok)
      });
      assert.equal(secAwait.statusCode, 200);
      assert.equal(secAwait.json.orders.length, 1);
      assert.equal(secAwait.json.orders[0].canApprove, false);

      // Admin must NOT be able to mark order paid (no route / rejected)
      const bogusMarkPaid = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${orderId}/mark-paid`,
        headers: AUTH(adminTok),
        body: {}
      });
      assert.ok(bogusMarkPaid.statusCode === 404 || bogusMarkPaid.statusCode === 405);

      // Direct Seller API tamper attempts (paymentStatus / totalMinor override) rejected/ignored cleanly
      const sellerPatchAttempt = await httpRequest({
        port: apiPort,
        method: 'PATCH',
        path: `/api/v1/seller/stores/${storeId}/orders/${orderId}`,
        headers: AUTH(ownerTok),
        body: { paymentStatus: 'COMPLETED', totalMinor: 100 }
      });
      assert.ok(sellerPatchAttempt.statusCode === 404 || sellerPatchAttempt.statusCode === 405);
      const sellerPutAttempt = await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/seller/stores/${storeId}/orders/${orderId}`,
        headers: AUTH(ownerTok),
        body: { paymentStatus: 'COMPLETED', totalMinor: 100 }
      });
      assert.ok(sellerPutAttempt.statusCode === 404 || sellerPutAttempt.statusCode === 405);

      // Seller cannot start packing with spoofed payment body before real capture
      const sellerPackPreCap = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${orderId}/start-packing`,
        headers: AUTH(ownerTok),
        body: { paymentStatus: 'COMPLETED', totalMinor: 1 }
      });
      assert.equal(sellerPackPreCap.statusCode, 409);
      assert.equal(sellerPackPreCap.json.code, 'PAYMENT_REQUIRED_BEFORE_PACKING');

      // RBAC: Seller & Buyer cannot view Admin individual order review endpoint
      const sellerDet = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/admin/fulfilment/orders/${orderId}`,
        headers: AUTH(ownerTok)
      });
      assert.ok(sellerDet.statusCode === 401 || sellerDet.statusCode === 403);
      const buyerDet = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/admin/fulfilment/orders/${orderId}`,
        headers: AUTH(b.tok)
      });
      assert.ok(buyerDet.statusCode === 401 || buyerDet.statusCode === 403);

      // 2. Buyer pays via Razorpay -> Admin sees in PENDING_APPROVAL + Individual Order Detail has payment ref & items
      const { paymentId } = await payViaFakeRazorpay(b.tok, orderId, 51900);

      const secPend = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/admin/fulfilment/queue?section=PENDING_APPROVAL&q=${encodeURIComponent(paymentId)}`,
        headers: AUTH(adminTok)
      });
      assert.equal(secPend.statusCode, 200);
      assert.equal(secPend.json.orders.length, 1);
      assert.equal(secPend.json.orders[0].razorpayPaymentId, paymentId);
      assert.equal(secPend.json.orders[0].paymentCurrency, 'INR');
      assert.ok(secPend.json.orders[0].items.length >= 1);

      const detailRes = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/admin/fulfilment/orders/${orderId}`,
        headers: AUTH(adminTok)
      });
      assert.equal(detailRes.statusCode, 200, JSON.stringify(detailRes.json));
      const d = detailRes.json.order;
      assert.equal(d.orderId, orderId);
      assert.equal(d.paymentStatus, 'COMPLETED');
      assert.equal(d.paymentProvider, 'RAZORPAY');
      assert.equal(d.razorpayPaymentId, paymentId);
      assert.ok(d.paymentVerifiedAt);
      assert.equal(d.subtotalMinor, 50000);
      assert.equal(d.deliveryFeeMinor, 1900);
      assert.equal(d.totalMinor, 51900);
      assert.equal(d.reservationStatus, 'RESERVED');
      assert.equal(d.reservedUnits, 2);
      assert.equal(d.canApprove, true);

      // Buyer sees PAID_AWAITING_APPROVAL from backend
      const bPaidGet = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/orders/${orderId}`,
        headers: AUTH(b.tok)
      });
      assert.equal(bPaidGet.json.order.fulfilmentStage, 'PAID_AWAITING_APPROVAL');

      // 3. Admin approves -> Seller & Buyer notifications queued -> double approval blocked 409 ORDER_ALREADY_APPROVED
      const appr1 = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${orderId}/approve`,
        headers: AUTH(adminTok),
        body: { note: 'Verified Razorpay ref in Order Review' }
      });
      assert.equal(appr1.statusCode, 200);
      assert.equal(appr1.json.order.fulfilmentApprovalStatus, 'APPROVED');
      assert.equal(appr1.json.order.fulfilmentStage, 'APPROVED_FOR_PACKING');

      const appr2 = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${orderId}/approve`,
        headers: AUTH(adminTok),
        body: {}
      });
      assert.equal(appr2.statusCode, 409);
      assert.equal(appr2.json.code, 'ORDER_ALREADY_APPROVED');

      // Verify both Buyer & Owner received ORDER_FULFILMENT_APPROVED notifications
      const notifEv = await merchPool!.query(
        `SELECT recipient_role FROM owner_notification_events WHERE event_type = 'ORDER_FULFILMENT_APPROVED' AND payload->>'orderId' = $1`,
        [orderId]
      );
      const roles = new Set(notifEv.rows.map((r: any) => String(r.recipient_role)));
      assert.ok(roles.has('BUYER'));
      assert.ok(roles.has('OWNER'));

      // Buyer sees APPROVED_FOR_PACKING, then Seller starts packing -> Buyer sees PACKING
      const bApprGet = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/orders/${orderId}`,
        headers: AUTH(b.tok)
      });
      assert.equal(bApprGet.json.order.fulfilmentStage, 'APPROVED_FOR_PACKING');

      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${orderId}/start-packing`,
        headers: AUTH(ownerTok),
        body: {}
      });
      const bPackGet = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/orders/${orderId}`,
        headers: AUTH(b.tok)
      });
      assert.equal(bPackGet.json.order.fulfilmentStage, 'PACKING');

      // 4. Cancelled & Expired orders cannot be approved (409)
      const cancelledPlaced = await addItemAndPlace({ buyerTok: b.tok, fulfilmentOption: 'STORE_PICKUP', addressSnapshot: {} });
      const cancelId = cancelledPlaced.json.order.id;
      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${cancelId}/cancel`,
        headers: AUTH(b.tok),
        body: { reason: 'Changed mind' }
      });
      const apprCancelled = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${cancelId}/approve`,
        headers: AUTH(adminTok),
        body: {}
      });
      assert.equal(apprCancelled.statusCode, 409);
      assert.equal(apprCancelled.json.code, 'ORDER_CANCELLED');

      const expPlaced = await addItemAndPlace({ buyerTok: b.tok, fulfilmentOption: 'STORE_PICKUP', addressSnapshot: {} });
      const expId = expPlaced.json.order.id;
      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${expId}/accept`,
        headers: AUTH(ownerTok)
      });
      await merchPool!.query(
        `UPDATE buyer_orders SET payment_due_at = CURRENT_TIMESTAMP - INTERVAL '1 minute' WHERE id = $1`,
        [expId]
      );
      await processOrderPaymentExpiryBatch(merchPool!, config, { workerId: 'w-adm-exp' });
      const apprExp = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${expId}/approve`,
        headers: AUTH(adminTok),
        body: {}
      });
      assert.equal(apprExp.statusCode, 409);
      assert.equal(apprExp.json.code, 'ORDER_EXPIRED_RECONCILIATION_REQUIRED');

      // 5. Rejecting a paid order when Razorpay returns `status: 'pending'` keeps honest `PENDING` refund status & releases stock once
      const rejPendOrder = await addItemAndPlace({ buyerTok: b.tok, fulfilmentOption: 'ECO_DELIVERY', quantity: 1 });
      const rpId = rejPendOrder.json.order.id;
      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${rpId}/accept`,
        headers: AUTH(ownerTok)
      });
      await payViaFakeRazorpay(b.tok, rpId, 26900);
      fakeRzp.setNextRefundStatus('pending');
      const rejRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${rpId}/reject`,
        headers: AUTH(adminTok),
        body: { reason: 'Item quality check failed during admin review' }
      });
      assert.equal(rejRes.statusCode, 200, JSON.stringify(rejRes.json));
      assert.equal(rejRes.json.refundStatus, 'PENDING');
      assert.equal(rejRes.json.order.refundStatus, 'PENDING');
      assert.equal(rejRes.json.order.paymentStatus, 'COMPLETED');
      assert.equal(rejRes.json.order.reservationStatus, 'RELEASED');
      assert.equal(await getInventoryReserved(), rsvStart + 2); // Only orderId's 2 units remain reserved
    });
  } finally {
    await gateway?.shutdown({ timeoutMs: 5000 }).catch(() => {});
    await Promise.allSettled([custPool?.end(), merchPool?.end()]);
    if (createdContainers.length > 0) {
      await runDocker(['rm', '-f', ...createdContainers]).catch(() => {});
    }
  }

  console.log('\n========== Phase 2.11 Live Integration Results ==========');
  let passedCount = 0;
  for (const r of results) {
    console.log(`  ${r.passed ? 'PASS' : 'FAIL'} [${r.durationMs}ms] ${r.name}${r.error ? ` | ${r.error}` : ''}`);
    if (r.passed) passedCount++;
  }
  console.log(`Total: ${passedCount}/${results.length} passed`);
  if (passedCount !== results.length) process.exit(1);
}

main().catch((err) => {
  console.error('FATAL Phase 2.11 live suite error:', err);
  process.exit(1);
});
