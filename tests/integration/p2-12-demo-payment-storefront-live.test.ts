/**
 * Phase 2.12 Live PostgreSQL + Redis + Express Integration Suite
 *
 * Covers ALL 21 Demo Payment Approval cases + ALL 13 Storefront Activation & Discovery cases
 * (including simulated Amar General Store Owner activation) on disposable Docker PostgreSQL
 * and Redis containers on ephemeral dynamic ports (never touches dev DBs or `.env`).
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
import { applyPhase212bKycVerifiedMigration } from '../../services/api-gateway/src/db/migrations/phase212bKycVerifiedMigration';
import {
  ADMIN_ACCOUNT_PRINCIPAL_TYPE,
  SELLER_ACCOUNT_PRINCIPAL_TYPE
} from '../../services/api-gateway/src/middleware/authJwt';
import { RazorpayClient } from '../../services/api-gateway/src/services/razorpayClient';
import { processOrderPaymentExpiryBatch } from '../../services/api-gateway/src/services/paymentExpiryWorker';
import { processNotificationOutboxBatch } from '../../services/api-gateway/src/services/notificationOutbox';
import { approveOrderForFulfilment } from '../../services/api-gateway/src/services/fulfilment';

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

function createFakeRazorpayClient(opts: { keyId: string; keySecret: string }) {
  let seq = 1;
  const paymentsById = new Map<string, any>();

  const client: RazorpayClient = {
    isConfigured: () => true,
    getPublicKeyId: () => opts.keyId,
    createOrder: async (params) => ({
      id: `order_p212_${String(seq++).padStart(4, '0')}`,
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
    fetchPayment: async (paymentId) => paymentsById.get(paymentId) ?? null,
    createPaymentRefund: async (params) => ({
      id: `rfnd_p212_${crypto.randomBytes(4).toString('hex')}`,
      entity: 'refund',
      amount: params.amountMinor ?? 0,
      currency: 'INR',
      payment_id: params.paymentId,
      status: 'processed',
      speed_processed: 'optimum',
      notes: {}
    })
  };

  function seedCapturedPayment(razorpayOrderId: string, amountMinor: number) {
    const paymentId = `pay_p212_${crypto.randomBytes(5).toString('hex')}`;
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

  return { client, seedCapturedPayment };
}

async function run(): Promise<void> {
  const results: Array<{ name: string; passed: boolean; ms: number; error?: string }> = [];
  const containers: string[] = [];
  const pools: StrictPgPool[] = [];
  const cleanups: Array<() => Promise<void>> = [];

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
    const [custPort, merchPort, redisPort, apiEnabledPort, apiDisabledPort, apiCapstonePort] = await Promise.all([
      getFreePort(), getFreePort(), getFreePort(), getFreePort(), getFreePort(), getFreePort()
    ]);

    const custC = `sv-p212-cust-${runId}`;
    const merchC = `sv-p212-merch-${runId}`;
    const redisC = `sv-p212-redis-${runId}`;
    containers.push(custC, merchC, redisC);

    await Promise.all([
      runDocker(['run', '-d', '--name', custC, '-e', 'POSTGRES_USER=postgres', '-e', 'POSTGRES_PASSWORD=postgres', '-e', 'POSTGRES_DB=cust_db', '-p', `127.0.0.1:${custPort}:5432`, 'postgres:16-alpine']),
      runDocker(['run', '-d', '--name', merchC, '-e', 'POSTGRES_USER=postgres', '-e', 'POSTGRES_PASSWORD=postgres', '-e', 'POSTGRES_DB=merch_db', '-p', `127.0.0.1:${merchPort}:5432`, 'pgvector/pgvector:pg16']),
      runDocker(['run', '-d', '--name', redisC, '-p', `127.0.0.1:${redisPort}:6379`, 'redis:7-alpine'])
    ]);

    const custPool = createStrictPgPool(`postgres://postgres:postgres@127.0.0.1:${custPort}/cust_db`, 'customer');
    const merchPool = createStrictPgPool(`postgres://postgres:postgres@127.0.0.1:${merchPort}/merch_db`, 'merchant');
    pools.push(custPool, merchPool);

    await Promise.all([
      waitForPostgresReady(custPool, 'customer'),
      waitForPostgresReady(merchPool, 'merchant'),
      waitForRedisReady(redisC)
    ]);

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

    const jwtSecret = 'phase-212-integration-secret-32chars!';
    const rzpKeyId = 'rzp_test_p212live';
    const rzpKeySecret = 'rzp_secret_p212live_secret';
    const fakeRzp = createFakeRazorpayClient({ keyId: rzpKeyId, keySecret: rzpKeySecret });

    const baseConfig: GatewayConfig = {
      nodeEnv: 'test',
      port: apiEnabledPort,
      customerDbUrl: `postgres://postgres:postgres@127.0.0.1:${custPort}/cust_db`,
      merchantDbUrl: `postgres://postgres:postgres@127.0.0.1:${merchPort}/merch_db`,
      redisUrl: `redis://127.0.0.1:${redisPort}`,
      jwtSecret,
      jwtIssuer: 'streetverse-api',
      jwtBuyerAudience: 'streetverse-buyer',
      jwtSellerAudience: 'streetverse-seller',
      jwtAdminAudience: 'streetverse-admin',
      jwtExpiresIn: '2h',
      allowedOrigins: ['http://localhost:3000', 'http://localhost:3001'],
      kycStorageDir: path.join(repoRoot, 'services/api-gateway/data/kyc-documents'),
      razorpayMode: 'test',
      razorpayKeyId: rzpKeyId,
      razorpayKeySecret: rzpKeySecret,
      notificationWorkerEnabled: false,
      subscriptionWorkerEnabled: false,
      subscriptionEnforcementEnabled: false,
      orderPaymentWorkerEnabled: false,
      routeWorkerEnabled: false,
      orderPaymentExpiryWorkerEnabled: false,
      orderPaymentExpiryMinutes: 15,
      orderPaymentReminderMinutes: 5,
      deliverySimulationEnabled: true,
      demoManualPaymentApprovalEnabled: true
    };

    const enabledServer = await startGatewayServer(baseConfig, {
      customerPool: custPool,
      merchantPool: merchPool,
      razorpayClient: fakeRzp.client,
      enableRedisAdapter: false,
      startNotificationWorker: false,
      skipMigrations: true
    });
    cleanups.push(async () => enabledServer.shutdown());

    const disabledServer = await startGatewayServer(
      { ...baseConfig, port: apiDisabledPort, demoManualPaymentApprovalEnabled: false },
      {
        customerPool: custPool,
        merchantPool: merchPool,
        razorpayClient: fakeRzp.client,
        enableRedisAdapter: false,
        startNotificationWorker: false,
        skipMigrations: true
      }
    );
    cleanups.push(async () => disabledServer.shutdown());

    const capstoneServer = await startGatewayServer(
      {
        ...baseConfig,
        nodeEnv: 'production',
        port: apiCapstonePort,
        allowedOrigins: ['https://seller.streetverse.example', 'https://buyer.streetverse.example'],
        capstoneDemoMode: true,
        demoManualPaymentApprovalEnabled: false,
        deliverySimulationEnabled: true,
        razorpayMode: 'test',
        razorpayRouteEnabled: false,
        platformCommissionEnabled: false
      },
      {
        customerPool: custPool,
        merchantPool: merchPool,
        razorpayClient: fakeRzp.client,
        enableRedisAdapter: false,
        startNotificationWorker: false,
        skipMigrations: true
      }
    );
    cleanups.push(async () => capstoneServer.shutdown());

    // Seed actors & stores
    const buyerId = crypto.randomUUID();
    await custPool.query(
      `INSERT INTO users(id, phone, full_name, email, home_address, is_verified)
       VALUES($1, '+919911220001', 'Asha Buyer', 'asha.p212@sv.test', '10 MG Road, Pune', true)`,
      [buyerId]
    );
    const buyerTok = jwt.sign(
      { sub: buyerId, role: 'BUYER', email: 'asha.p212@sv.test', fullName: 'Asha Buyer', phone: '+919911220001' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-buyer', expiresIn: '2h' }
    );

    const adminId = crypto.randomUUID();
    await merchPool.query(
      `INSERT INTO admin_accounts(id, email, full_name, password_hash, role, status)
       VALUES($1, 'admin.p212@sv.test', 'Admin Ops', 'hash', 'ADMIN', 'ACTIVE')`,
      [adminId]
    );
    const adminTok = jwt.sign(
      { sub: adminId, role: 'ADMIN', principalType: ADMIN_ACCOUNT_PRINCIPAL_TYPE, email: 'admin.p212@sv.test' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-admin', expiresIn: '2h' }
    );

    const ownerId = crypto.randomUUID();
    const staffId = crypto.randomUUID();
    const amarOwnerId = crypto.randomUUID();
    const otherOwnerId = crypto.randomUUID();
    for (const [id, phone, email] of [
      [ownerId, '+919911220002', 'owner.p212@sv.test'],
      [staffId, '+919911220003', 'staff.p212@sv.test'],
      [amarOwnerId, '+919911220004', 'amar.owner@sv.test'],
      [otherOwnerId, '+919911220005', 'other.owner@sv.test']
    ]) {
      await merchPool.query(
        `INSERT INTO seller_accounts(id, phone, email, is_email_verified, status) VALUES($1, $2, $3, true, 'ACTIVE')`,
        [id, phone, email]
      );
    }

    const signSeller = (sub: string) =>
      jwt.sign({ sub, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE }, jwtSecret, {
        issuer: 'streetverse-api',
        audience: 'streetverse-seller',
        expiresIn: '2h'
      });

    const ownerTok = signSeller(ownerId);
    const staffTok = signSeller(staffId);
    const amarOwnerTok = signSeller(amarOwnerId);
    const otherOwnerTok = signSeller(otherOwnerId);

    // Primary open merchant for Part A orders
    const storeId = crypto.randomUUID();
    await merchPool.query(
      `INSERT INTO merchants(id, business_name, category, owner_phone, upi_vpa, address, pincode, latitude, longitude, is_open, is_verified)
       VALUES($1, 'Demo Basket Market', 'GROCERY', '+918800110001', 'dbm@upi', '22 FC Road, Pune', '411004', 18.52, 73.84, true, true)`,
      [storeId]
    );
    await merchPool.query(
      `INSERT INTO store_onboarding_profiles(merchant_id, business_name, category, status, approved_address, approved_pincode, approved_latitude, approved_longitude)
       VALUES($1, 'Demo Basket Market', 'GROCERY', 'APPROVED', '22 FC Road, Pune', '411004', 18.52, 73.84)`,
      [storeId]
    );
    await merchPool.query(`INSERT INTO store_memberships(seller_account_id, merchant_id, role, status) VALUES($1, $2, 'OWNER', 'ACTIVE')`, [ownerId, storeId]);
    await merchPool.query(`INSERT INTO store_memberships(seller_account_id, merchant_id, role, status) VALUES($1, $2, 'STAFF', 'ACTIVE')`, [staffId, storeId]);

    const prodId = crypto.randomUUID();
    const listingId = crypto.randomUUID();
    await merchPool.query(
      `INSERT INTO catalogue_products(id, name, normalized_name, brand, category, attributes, status)
       VALUES($1, 'Organic Rice 5kg', 'organic rice 5kg', 'Shakti', 'STAPLES', '{"unit":"kg"}'::jsonb, 'ACTIVE')`,
      [prodId]
    );
    await merchPool.query(
      `INSERT INTO store_product_listings(id, merchant_id, catalogue_product_id, title, price, is_available, status, created_by_seller_account_id)
       VALUES($1, $2, $3, 'Organic Rice 5kg', 350, true, 'ACTIVE', $4)`,
      [listingId, storeId, prodId, ownerId]
    );
    await merchPool.query(
      `INSERT INTO store_listing_inventory(listing_id, merchant_id, allocated_quantity, reserved_quantity, stock_status)
       VALUES($1, $2, 100, 0, 'IN_STOCK')`,
      [listingId, storeId]
    );

    // Helper: configure demo pricing for PRIORITY=4900, ECO=1900, STORE_PICKUP=0
    for (const [opt, fee] of [
      ['PRIORITY_DELIVERY', 4900],
      ['ECO_DELIVERY', 1900],
      ['STORE_PICKUP', 0]
    ] as const) {
      const pr = await httpRequest({
        port: apiEnabledPort,
        method: 'PUT',
        path: `/api/v1/admin/fulfilment/delivery-pricing/${opt}`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { feeStatus: 'CONFIGURED', feeMinor: fee, reason: 'Phase 2.12 integration fee setup' }
      });
      assert.equal(pr.statusCode, 200);
    }

    async function createAcceptedUpiOrder(opts: {
      fulfilmentOption?: 'PRIORITY_DELIVERY' | 'ECO_DELIVERY' | 'STORE_PICKUP';
      paymentMethod?: 'UPI' | 'COD';
      skipAccept?: boolean;
      targetStoreId?: string;
      targetListingId?: string;
      targetOwnerTok?: string;
    } = {}): Promise<string> {
      const sid = opts.targetStoreId ?? storeId;
      const lid = opts.targetListingId ?? listingId;
      const sTok = opts.targetOwnerTok ?? ownerTok;
      await httpRequest({
        port: apiEnabledPort,
        method: 'PUT',
        path: `/api/v1/buyer/stores/${sid}/cart/items/${lid}`,
        headers: { Authorization: `Bearer ${buyerTok}` },
        body: { quantity: 1 }
      });
      const placed = await httpRequest({
        port: apiEnabledPort,
        method: 'POST',
        path: `/api/v1/buyer/stores/${sid}/orders`,
        headers: { Authorization: `Bearer ${buyerTok}` },
        body: {
          paymentMethod: opts.paymentMethod ?? 'UPI',
          fulfilmentOption: opts.fulfilmentOption ?? 'PRIORITY_DELIVERY',
          addressSnapshot: { line1: '10 MG Road', city: 'Pune', pincode: '411001' }
        }
      });
      assert.equal(placed.statusCode, 201, `Place order failed: ${JSON.stringify(placed.json)}`);
      const orderId = placed.json.order.id as string;
      if (!opts.skipAccept) {
        const acc = await httpRequest({
          port: apiEnabledPort,
          method: 'POST',
          path: `/api/v1/seller/stores/${sid}/orders/${orderId}/accept`,
          headers: { Authorization: `Bearer ${sTok}` },
          body: {}
        });
        assert.equal(acc.statusCode, 200);
      }
      return orderId;
    }

    // =========================================================================
    // PART A: DEMO PAYMENT APPROVAL (Cases A1..A9)
    // =========================================================================

    let demoOrderPriorityId = '';

    await runCase('Part A1: Server flag & Admin auth enforcement (disabled rejects 403, frontend override ignored, non-admin denied)', async () => {
      demoOrderPriorityId = await createAcceptedUpiOrder({ fulfilmentOption: 'PRIORITY_DELIVERY' });

      // Disabled server blocks even with bogus body overrides
      const dis = await httpRequest({
        port: apiDisabledPort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${demoOrderPriorityId}/demo-payment-approve`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { reason: 'Valid reason length', demoManualPaymentApprovalEnabled: true, forceDemo: true }
      });
      assert.equal(dis.statusCode, 403);
      assert.equal(dis.json.code, 'DEMO_PAYMENT_DISABLED');

      // Non-admin JWT rejected (Buyer & Seller)
      const byBuyer = await httpRequest({
        port: apiEnabledPort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${demoOrderPriorityId}/demo-payment-approve`,
        headers: { Authorization: `Bearer ${buyerTok}` },
        body: { reason: 'Buyer attempt' }
      });
      assert.ok([401, 403].includes(byBuyer.statusCode));

      const bySeller = await httpRequest({
        port: apiEnabledPort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${demoOrderPriorityId}/demo-payment-approve`,
        headers: { Authorization: `Bearer ${ownerTok}` },
        body: { reason: 'Seller attempt' }
      });
      assert.ok([401, 403].includes(bySeller.statusCode));

      // Missing/short reason rejected 400
      const noReason = await httpRequest({
        port: apiEnabledPort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${demoOrderPriorityId}/demo-payment-approve`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { reason: 'no' }
      });
      assert.equal(noReason.statusCode, 400);
      assert.equal(noReason.json.code, 'DEMO_APPROVAL_REASON_REQUIRED');
    });

    await runCase('Part A2: Rejects ineligible orders (PENDING acceptance, COD, UNCONFIGURED fee, EXPIRED, CANCELLED)', async () => {
      const pendingOrd = await createAcceptedUpiOrder({ skipAccept: true });
      const resPending = await httpRequest({
        port: apiEnabledPort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${pendingOrd}/demo-payment-approve`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { reason: 'Should fail on pending acceptance' }
      });
      assert.equal(resPending.statusCode, 409);
      assert.equal(resPending.json.code, 'ORDER_NOT_ACCEPTED');

      // Cancel pending order cleanly to free stock
      await httpRequest({
        port: apiEnabledPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${pendingOrd}/cancel`,
        headers: { Authorization: `Bearer ${buyerTok}` },
        body: { reason: 'Cleanup' }
      });

      const codOrd = await createAcceptedUpiOrder({ paymentMethod: 'COD' });
      const resCod = await httpRequest({
        port: apiEnabledPort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${codOrd}/demo-payment-approve`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { reason: 'Should fail on COD' }
      });
      assert.equal(resCod.statusCode, 409);
      assert.equal(resCod.json.code, 'DEMO_PAYMENT_UPI_ONLY');

      // Temporarily reset ECO fee to UNCONFIGURED and place an order
      await httpRequest({
        port: apiEnabledPort,
        method: 'PUT',
        path: '/api/v1/admin/fulfilment/delivery-pricing/ECO_DELIVERY',
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { feeStatus: 'UNCONFIGURED', feeMinor: null, reason: 'Check unconfigured gate' }
      });
      const unconfOrd = await createAcceptedUpiOrder({ fulfilmentOption: 'ECO_DELIVERY' });
      const resUnconf = await httpRequest({
        port: apiEnabledPort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${unconfOrd}/demo-payment-approve`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { reason: 'Should fail unfinalized' }
      });
      assert.equal(resUnconf.statusCode, 409);
      assert.equal(resUnconf.json.code, 'PAYMENT_TOTAL_UNFINALIZED');

      // Restore ECO fee
      await httpRequest({
        port: apiEnabledPort,
        method: 'PUT',
        path: '/api/v1/admin/fulfilment/delivery-pricing/ECO_DELIVERY',
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { feeStatus: 'CONFIGURED', feeMinor: 1900, reason: 'Restore ECO fee' }
      });
    });

    await runCase('Part A3: Concurrent Demo Payment Approval creates exactly 1 immutable record & leaves payment_status PENDING with ZERO financial ledger/settlement rows', async () => {
      const [r1, r2] = await Promise.all([
        httpRequest({
          port: apiEnabledPort,
          method: 'POST',
          path: `/api/v1/admin/fulfilment/orders/${demoOrderPriorityId}/demo-payment-approve`,
          headers: { Authorization: `Bearer ${adminTok}` },
          body: { reason: 'Concurrent demo approve 1' }
        }),
        httpRequest({
          port: apiEnabledPort,
          method: 'POST',
          path: `/api/v1/admin/fulfilment/orders/${demoOrderPriorityId}/demo-payment-approve`,
          headers: { Authorization: `Bearer ${adminTok}` },
          body: { reason: 'Concurrent demo approve 2' }
        })
      ]);
      const statuses = [r1.statusCode, r2.statusCode].sort();
      assert.deepEqual(statuses, [200, 409]);

      const dpaRes = await merchPool.query(`SELECT * FROM demo_order_payment_approvals WHERE order_id = $1`, [demoOrderPriorityId]);
      assert.equal(dpaRes.rows.length, 1);
      assert.equal(dpaRes.rows[0].approval_mode, 'DEMO_MANUAL');
      assert.equal(dpaRes.rows[0].is_demo, true);
      assert.equal(dpaRes.rows[0].previous_payment_status, 'PENDING');

      // Immutability trigger blocks UPDATE/DELETE
      await assert.rejects(
        () => merchPool.query(`UPDATE demo_order_payment_approvals SET reason = 'tampered' WHERE order_id = $1`, [demoOrderPriorityId]),
        /immutable/i
      );
      await assert.rejects(
        () => merchPool.query(`DELETE FROM demo_order_payment_approvals WHERE order_id = $1`, [demoOrderPriorityId]),
        /immutable/i
      );

      // Zero fake payments / settlements / ledger / transfers
      const ordRow = (await merchPool.query(`SELECT payment_status, fulfilment_approval_status, fulfilment_stage FROM buyer_orders WHERE id = $1`, [demoOrderPriorityId])).rows[0];
      assert.equal(ordRow.payment_status, 'PENDING');
      assert.equal(ordRow.fulfilment_approval_status, 'PENDING_APPROVAL');
      assert.equal(ordRow.fulfilment_stage, 'DEMO_PAID_AWAITING_APPROVAL');

      for (const tbl of [
        'order_payment_attempts',
        'marketplace_settlement_obligations',
        'marketplace_transfer_attempts',
        'financial_ledger_entries'
      ]) {
        const cnt = await merchPool.query(`SELECT COUNT(*)::int AS c FROM ${tbl} WHERE order_id = $1`, [demoOrderPriorityId]);
        assert.equal(cnt.rows[0].c, 0, `${tbl} must remain completely empty for demo-approved order`);
      }

      // Admin queue sections A & B reflect movement cleanly + unpaid-expired excludes demo order
      const secA = await httpRequest({
        port: apiEnabledPort,
        method: 'GET',
        path: '/api/v1/admin/fulfilment/queue?section=AWAITING_PAYMENT',
        headers: { Authorization: `Bearer ${adminTok}` }
      });
      assert.ok(!secA.json.orders.some((x: any) => x.orderId === demoOrderPriorityId));

      const secB = await httpRequest({
        port: apiEnabledPort,
        method: 'GET',
        path: '/api/v1/admin/fulfilment/queue?section=PENDING_APPROVAL',
        headers: { Authorization: `Bearer ${adminTok}` }
      });
      const bItem = secB.json.orders.find((x: any) => x.orderId === demoOrderPriorityId);
      assert.ok(bItem);
      assert.equal(bItem.isDemoPaymentApproved, true);
      assert.equal(bItem.paymentStatus, 'PENDING');
      assert.equal(bItem.canApprove, true);
    });

    await runCase('Part A4: Blocks Buyer online Razorpay checkout & Seller packing before Admin Fulfilment Approval', async () => {
      const pStatus = await httpRequest({
        port: apiEnabledPort,
        method: 'GET',
        path: `/api/v1/buyer/orders/${demoOrderPriorityId}/payment`,
        headers: { Authorization: `Bearer ${buyerTok}` }
      });
      assert.equal(pStatus.statusCode, 200);
      assert.equal(pStatus.json.payment.canPay, false);
      assert.equal(pStatus.json.payment.blockedCode, 'DEMO_PAYMENT_ALREADY_APPROVED');
      assert.equal(pStatus.json.payment.isDemoPaymentApproved, true);

      const pCreate = await httpRequest({
        port: apiEnabledPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${demoOrderPriorityId}/payment`,
        headers: { Authorization: `Bearer ${buyerTok}` },
        body: {}
      });
      assert.equal(pCreate.statusCode, 409);
      assert.equal(pCreate.json.code, 'DEMO_PAYMENT_ALREADY_APPROVED');

      const packEarly = await httpRequest({
        port: apiEnabledPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${demoOrderPriorityId}/start-packing`,
        headers: { Authorization: `Bearer ${ownerTok}` },
        body: {}
      });
      assert.equal(packEarly.statusCode, 409);
      assert.equal(packEarly.json.code, 'ADMIN_APPROVAL_REQUIRED_BEFORE_PACKING');
    });

    await runCase('Part A5: Expiry worker skips demo-approved orders past deadline while still expiring ordinary unpaid UPI orders', async () => {
      const unpaidOrdId = await createAcceptedUpiOrder({ fulfilmentOption: 'ECO_DELIVERY' });
      // Backdate payment_due_at on both orders past expiry window
      await merchPool.query(
        `UPDATE buyer_orders SET payment_due_at = CURRENT_TIMESTAMP - interval '5 minutes' WHERE id = ANY($1::uuid[])`,
        [[demoOrderPriorityId, unpaidOrdId]]
      );

      const batch = await processOrderPaymentExpiryBatch(merchPool, baseConfig, {
        workerId: 'p212-expiry',
        batchSize: 20,
        leaseDurationMs: 15000
      });
      assert.ok(batch.expiredCount >= 1);

      const demoAfter = (await merchPool.query(`SELECT status, payment_status, fulfilment_stage FROM buyer_orders WHERE id = $1`, [demoOrderPriorityId])).rows[0];
      assert.equal(demoAfter.status, 'ACCEPTED');
      assert.equal(demoAfter.payment_status, 'PENDING');
      assert.equal(demoAfter.fulfilment_stage, 'DEMO_PAID_AWAITING_APPROVAL');

      const expEvent = await merchPool.query(`SELECT 1 FROM buyer_unpaid_expiry_events WHERE order_id = $1`, [demoOrderPriorityId]);
      assert.equal(expEvent.rows.length, 0);

      const unpaidAfter = (await merchPool.query(`SELECT status, fulfilment_stage FROM buyer_orders WHERE id = $1`, [unpaidOrdId])).rows[0];
      assert.equal(unpaidAfter.status, 'EXPIRED');
      assert.equal(unpaidAfter.fulfilment_stage, 'EXPIRED');

      // Cannot demo-approve the newly expired order
      const demoOnExp = await httpRequest({
        port: apiEnabledPort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${unpaidOrdId}/demo-payment-approve`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { reason: 'Should fail on EXPIRED' }
      });
      assert.equal(demoOnExp.statusCode, 409);
      assert.equal(demoOnExp.json.code, 'ORDER_EXPIRED');
    });

    await runCase('Part A6: Fail-closed fulfilment approval when demo mode disabled vs full end-to-end fulfilment when enabled (PRIORITY & STORE_PICKUP)', async () => {
      // Disabled server / config refuses approving fulfilment of a demo-approved order
      await assert.rejects(
        () =>
          approveOrderForFulfilment(
            merchPool,
            { orderId: demoOrderPriorityId, adminId },
            { nodeEnv: 'production', demoManualPaymentApprovalEnabled: false }
          ),
        /disabled|production/i
      );

      // Admin approves fulfilment on enabled gateway
      const appRes = await httpRequest({
        port: apiEnabledPort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${demoOrderPriorityId}/approve`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { note: 'Demo walkthrough fulfilment cleared' }
      });
      assert.equal(appRes.statusCode, 200);
      assert.equal(appRes.json.order.fulfilmentApprovalStatus, 'APPROVED');
      assert.equal(appRes.json.order.fulfilmentStage, 'APPROVED_FOR_PACKING');
      assert.equal(appRes.json.order.paymentStatus, 'PENDING');

      // Seller packs & marks ready -> creates simulated delivery -> Admin completes delivery
      const packRes = await httpRequest({
        port: apiEnabledPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${demoOrderPriorityId}/start-packing`,
        headers: { Authorization: `Bearer ${ownerTok}` },
        body: {}
      });
      assert.equal(packRes.statusCode, 200);

      const readyRes = await httpRequest({
        port: apiEnabledPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${demoOrderPriorityId}/ready-for-pickup`,
        headers: { Authorization: `Bearer ${ownerTok}` },
        body: {}
      });
      assert.ok([200, 201].includes(readyRes.statusCode));
      const deliveryId = readyRes.json.delivery.id as string;

      for (const act of ['pickup', 'out-for-delivery', 'deliver']) {
        const adv = await httpRequest({
          port: apiEnabledPort,
          method: 'POST',
          path: `/api/v1/admin/deliveries/${deliveryId}/${act}`,
          headers: { Authorization: `Bearer ${adminTok}` },
          body: {}
        });
        assert.equal(adv.statusCode, 200);
      }

      // Buyer & Seller order responses show isDemoPaymentApproved=true & paymentStatus='PENDING'
      const buyerGet = await httpRequest({
        port: apiEnabledPort,
        method: 'GET',
        path: `/api/v1/buyer/orders/${demoOrderPriorityId}`,
        headers: { Authorization: `Bearer ${buyerTok}` }
      });
      assert.equal(buyerGet.statusCode, 200);
      assert.equal(buyerGet.json.order.paymentStatus, 'PENDING');
      assert.equal(buyerGet.json.order.isDemoPaymentApproved, true);
      assert.equal(buyerGet.json.order.fulfilmentStage, 'DELIVERED');

      // STORE_PICKUP demo flow: zero delivery_simulations rows
      const pickupOrdId = await createAcceptedUpiOrder({ fulfilmentOption: 'STORE_PICKUP' });
      const pickupDemo = await httpRequest({
        port: apiEnabledPort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${pickupOrdId}/demo-payment-approve`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { reason: 'Store pickup demo approval' }
      });
      assert.equal(pickupDemo.statusCode, 200);
      assert.equal(
        (await httpRequest({
          port: apiEnabledPort,
          method: 'POST',
          path: `/api/v1/admin/fulfilment/orders/${pickupOrdId}/approve`,
          headers: { Authorization: `Bearer ${adminTok}` },
          body: {}
        })).statusCode,
        200
      );
      assert.equal(
        (await httpRequest({
          port: apiEnabledPort,
          method: 'POST',
          path: `/api/v1/seller/stores/${storeId}/orders/${pickupOrdId}/start-packing`,
          headers: { Authorization: `Bearer ${ownerTok}` },
          body: {}
        })).statusCode,
        200
      );
      assert.ok(
        [200, 201].includes(
          (await httpRequest({
            port: apiEnabledPort,
            method: 'POST',
            path: `/api/v1/seller/stores/${storeId}/orders/${pickupOrdId}/ready-for-pickup`,
            headers: { Authorization: `Bearer ${ownerTok}` },
            body: {}
          })).statusCode
        )
      );
      assert.equal(
        (await httpRequest({
          port: apiEnabledPort,
          method: 'POST',
          path: `/api/v1/seller/stores/${storeId}/orders/${pickupOrdId}/confirm-collection`,
          headers: { Authorization: `Bearer ${ownerTok}` },
          body: { note: 'Counter handover complete' }
        })).statusCode,
        200
      );
      const dsCnt = await merchPool.query(`SELECT COUNT(*)::int AS c FROM delivery_simulations WHERE order_id = $1`, [pickupOrdId]);
      assert.equal(dsCnt.rows[0].c, 0);
    });

    await runCase('Part A7: Admin rejection of demo-approved order releases reservations with ZERO Razorpay refund & notifies cleanly', async () => {
      const rejOrdId = await createAcceptedUpiOrder({ fulfilmentOption: 'PRIORITY_DELIVERY' });
      const beforeInv = Number((await merchPool.query(`SELECT available_quantity FROM store_listing_inventory WHERE listing_id = $1`, [listingId])).rows[0].available_quantity);

      assert.equal(
        (await httpRequest({
          port: apiEnabledPort,
          method: 'POST',
          path: `/api/v1/admin/fulfilment/orders/${rejOrdId}/demo-payment-approve`,
          headers: { Authorization: `Bearer ${adminTok}` },
          body: { reason: 'Demo rejection test' }
        })).statusCode,
        200
      );

      const rejRes = await httpRequest({
        port: apiEnabledPort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${rejOrdId}/reject`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { reason: 'Demo rejection verification check' }
      });
      assert.equal(rejRes.statusCode, 200);
      assert.equal(rejRes.json.refundTriggered, false);
      assert.equal(rejRes.json.refundId, null);
      assert.equal(rejRes.json.order.paymentStatus, 'PENDING');
      assert.equal(rejRes.json.order.fulfilmentApprovalStatus, 'REJECTED');

      const afterInv = Number((await merchPool.query(`SELECT available_quantity FROM store_listing_inventory WHERE listing_id = $1`, [listingId])).rows[0].available_quantity);
      assert.equal(afterInv, beforeInv + 1);

      const rfCnt = await merchPool.query(`SELECT COUNT(*)::int AS c FROM marketplace_refunds WHERE order_id = $1`, [rejOrdId]);
      assert.equal(rfCnt.rows[0].c, 0);

      // Process outbox notifications cleanly (DEMO_PAYMENT_APPROVED + ORDER_FULFILMENT_REJECTED)
      const noopEmail = {
        sendTransactionalEmail: async () => ({ status: 'UNCONFIGURED' as const, reason: 'test-disabled' })
      };
      for (let i = 0; i < 40; i++) {
        const outRes = await processNotificationOutboxBatch(merchPool, noopEmail, { workerId: 'p212-notif' });
        if (outRes.claimedCount === 0) break;
      }
      const notifs = await merchPool.query(
        `SELECT event_type, delivery_status FROM owner_notification_events WHERE payload->>'orderId' = $1`,
        [rejOrdId]
      );
      assert.ok(notifs.rows.some((r: any) => r.event_type === 'DEMO_PAYMENT_APPROVED'));
      assert.ok(notifs.rows.some((r: any) => r.event_type === 'ORDER_FULFILMENT_REJECTED'));
    });

    await runCase('Part A8: Control check — genuine Razorpay payment capture cannot be demo-approved and real flow remains intact', async () => {
      const realOrdId = await createAcceptedUpiOrder({ fulfilmentOption: 'ECO_DELIVERY' });
      const createPay = await httpRequest({
        port: apiEnabledPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${realOrdId}/payment`,
        headers: { Authorization: `Bearer ${buyerTok}` },
        body: {}
      });
      assert.ok([200, 201].includes(createPay.statusCode));
      const { razorpayOrderId, amountMinor } = createPay.json.checkout;
      const seeded = fakeRzp.seedCapturedPayment(razorpayOrderId, amountMinor);

      const verifyRes = await httpRequest({
        port: apiEnabledPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${realOrdId}/payment/verify`,
        headers: { Authorization: `Bearer ${buyerTok}` },
        body: { razorpayOrderId, razorpayPaymentId: seeded.paymentId, razorpaySignature: seeded.signature }
      });
      assert.equal(verifyRes.statusCode, 200);

      const demoOnReal = await httpRequest({
        port: apiEnabledPort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${realOrdId}/demo-payment-approve`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { reason: 'Should reject already captured order' }
      });
      assert.equal(demoOnReal.statusCode, 409);
      assert.equal(demoOnReal.json.code, 'REAL_PAYMENT_ALREADY_CAPTURED');

      // Real order approves normally via Path A
      const realApprove = await httpRequest({
        port: apiEnabledPort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${realOrdId}/approve`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { note: 'Real capture verified' }
      });
      assert.equal(realApprove.statusCode, 200);
      assert.equal(realApprove.json.order.paymentStatus, 'COMPLETED');
    });

    // =========================================================================
    // PART B: STOREFRONT ACTIVATION & AMAR GENERAL STORE SIMULATION (Cases B1..B5)
    // =========================================================================

    const amarStoreId = crypto.randomUUID();
    const pendingStoreId = crypto.randomUUID();
    const suspendedStoreId = crypto.randomUUID();

    await runCase('Part B1: Reproduction of Amar General Store — KYC APPROVED keeps is_open=false and hides store from Buyer discovery', async () => {
      await merchPool.query(
        `INSERT INTO merchants(id, business_name, category, owner_phone, upi_vpa, address, pincode, latitude, longitude, is_open, is_verified)
         VALUES
           ($1, 'Amar General Store', 'GROCERY', '+918800220001', 'amar@upi', 'Market Yard, Pune', '411037', 18.490, 73.870, false, true),
           ($2, 'Pending New Mart', 'GROCERY', '+918800220002', 'pend@upi', 'Kothrud, Pune', '411038', 18.507, 73.807, false, false),
           ($3, 'Suspended Mini Store', 'GROCERY', '+918800220003', 'susp@upi', 'Wakad, Pune', '411057', 18.598, 73.760, false, true)`,
        [amarStoreId, pendingStoreId, suspendedStoreId]
      );
      await merchPool.query(
        `INSERT INTO store_onboarding_profiles(merchant_id, business_name, category, status, approved_address, approved_pincode, approved_latitude, approved_longitude)
         VALUES
           ($1, 'Amar General Store', 'GROCERY', 'APPROVED', 'Market Yard, Pune', '411037', 18.490, 73.870),
           ($2, 'Pending New Mart', 'GROCERY', 'DRAFT', NULL, NULL, NULL, NULL),
           ($3, 'Suspended Mini Store', 'GROCERY', 'SUSPENDED', 'Wakad, Pune', '411057', 18.598, 73.760)`,
        [amarStoreId, pendingStoreId, suspendedStoreId]
      );
      for (const sid of [amarStoreId, pendingStoreId, suspendedStoreId]) {
        await merchPool.query(`INSERT INTO store_memberships(seller_account_id, merchant_id, role, status) VALUES($1, $2, 'OWNER', 'ACTIVE')`, [amarOwnerId, sid]);
      }

      // Reproduces exact production symptom: Storefront not active, invisible to Buyer search & direct storefront
      const storesRes = await httpRequest({ port: apiEnabledPort, method: 'GET', path: '/api/v1/catalogue/stores?q=Amar' });
      assert.equal(storesRes.statusCode, 200);
      assert.equal(storesRes.json.stores.length, 0);

      const directClosed = await httpRequest({ port: apiEnabledPort, method: 'GET', path: `/api/v1/catalogue/stores/${amarStoreId}/listings` });
      assert.equal(directClosed.json.store.is_open, false);
      assert.equal(directClosed.json.store.unavailable_reason, 'STORE_CLOSED');
    });

    await runCase('Part B2: Storefront RBAC & Compliance guards (STAFF 403, cross-store Owner 403, DRAFT 409, SUSPENDED 409)', async () => {
      // STAFF member denied 403 on open store
      const staffRes = await httpRequest({
        port: apiEnabledPort,
        method: 'PUT',
        path: `/api/v1/seller/stores/${storeId}/storefront`,
        headers: { Authorization: `Bearer ${staffTok}` },
        body: { action: 'PAUSE' }
      });
      assert.equal(staffRes.statusCode, 403);

      // Cross-store Owner denied 403
      const crossRes = await httpRequest({
        port: apiEnabledPort,
        method: 'PUT',
        path: `/api/v1/seller/stores/${amarStoreId}/storefront`,
        headers: { Authorization: `Bearer ${otherOwnerTok}` },
        body: { action: 'OPEN' }
      });
      assert.equal(crossRes.statusCode, 403);

      // Pending DRAFT store cannot open
      const draftOpen = await httpRequest({
        port: apiEnabledPort,
        method: 'PUT',
        path: `/api/v1/seller/stores/${pendingStoreId}/storefront`,
        headers: { Authorization: `Bearer ${amarOwnerTok}` },
        body: { action: 'OPEN' }
      });
      assert.equal(draftOpen.statusCode, 409);
      assert.equal(draftOpen.json.code, 'STORE_KYC_APPROVAL_REQUIRED');

      // SUSPENDED store cannot open via API or direct SQL
      const suspOpen = await httpRequest({
        port: apiEnabledPort,
        method: 'PUT',
        path: `/api/v1/seller/stores/${suspendedStoreId}/storefront`,
        headers: { Authorization: `Bearer ${amarOwnerTok}` },
        body: { action: 'OPEN' }
      });
      assert.equal(suspOpen.statusCode, 409);
      assert.equal(suspOpen.json.code, 'STORE_SUSPENDED');
      await assert.rejects(
        () => merchPool.query(`UPDATE merchants SET is_open = true WHERE id = $1`, [suspendedStoreId]),
        /Suspended store/i
      );
    });

    const amarListingId = crypto.randomUUID();

    await runCase('Part B3: Owner opens Amar General Store without listings (warns honestly) -> adds listing + stock -> immediately discoverable in Buyer APIs', async () => {
      // 1. Open before adding products -> succeeds, emits empty listings warning
      const openEmpty = await httpRequest({
        port: apiEnabledPort,
        method: 'PUT',
        path: `/api/v1/seller/stores/${amarStoreId}/storefront`,
        headers: { Authorization: `Bearer ${amarOwnerTok}` },
        body: { action: 'OPEN' }
      });
      assert.equal(openEmpty.statusCode, 200);
      assert.equal(openEmpty.json.storefront.isOpen, true);
      assert.equal(openEmpty.json.storefront.activeListingsCount, 0);
      assert.match(openEmpty.json.storefront.noListingsWarning, /until you add eligible products and inventory/i);
      assert.equal(openEmpty.json.storefront.discoverableInBuyerCatalogue, false);

      // Idempotent re-open succeeds with changed=false
      const reopen = await httpRequest({
        port: apiEnabledPort,
        method: 'PUT',
        path: `/api/v1/seller/stores/${amarStoreId}/storefront`,
        headers: { Authorization: `Bearer ${amarOwnerTok}` },
        body: { action: 'OPEN' }
      });
      assert.equal(reopen.statusCode, 200);
      assert.equal(reopen.json.changed, false);

      // 2. Add eligible active listing + online inventory
      await merchPool.query(
        `INSERT INTO store_product_listings(id, merchant_id, catalogue_product_id, title, price, is_available, status, created_by_seller_account_id)
         VALUES($1, $2, $3, 'Amar Rice Special', 320, true, 'ACTIVE', $4)`,
        [amarListingId, amarStoreId, prodId, amarOwnerId]
      );
      await merchPool.query(
        `INSERT INTO store_listing_inventory(listing_id, merchant_id, allocated_quantity, reserved_quantity, stock_status)
         VALUES($1, $2, 25, 0, 'IN_STOCK')`,
        [amarListingId, amarStoreId]
      );

      const sfStatus = await httpRequest({
        port: apiEnabledPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${amarStoreId}/storefront`,
        headers: { Authorization: `Bearer ${amarOwnerTok}` }
      });
      assert.equal(sfStatus.statusCode, 200);
      assert.equal(sfStatus.json.storefront.noListingsWarning, null);
      assert.equal(sfStatus.json.storefront.discoverableInBuyerCatalogue, true);

      // 3. Verify Buyer Discovery returns Amar General Store!
      const buyerBrowse = await httpRequest({ port: apiEnabledPort, method: 'GET', path: '/api/v1/catalogue/stores?q=Amar' });
      assert.equal(buyerBrowse.statusCode, 200);
      assert.equal(buyerBrowse.json.stores.length, 1);
      assert.equal(buyerBrowse.json.stores[0].business_name, 'Amar General Store');
      assert.equal(buyerBrowse.json.stores[0].is_open, true);

      const buyerStorePage = await httpRequest({ port: apiEnabledPort, method: 'GET', path: `/api/v1/catalogue/stores/${amarStoreId}/listings` });
      assert.equal(buyerStorePage.json.store.is_open, true);
      assert.equal(buyerStorePage.json.listings.length, 1);
    });

    await runCase('Part B4: Pausing Amar General Store hides from Buyers while preserving existing accepted orders & recording audit events', async () => {
      const existingAmarOrd = await createAcceptedUpiOrder({
        targetStoreId: amarStoreId,
        targetListingId: amarListingId,
        targetOwnerTok: amarOwnerTok
      });

      const pauseRes = await httpRequest({
        port: apiEnabledPort,
        method: 'PUT',
        path: `/api/v1/seller/stores/${amarStoreId}/storefront`,
        headers: { Authorization: `Bearer ${amarOwnerTok}` },
        body: { action: 'PAUSE', reason: 'Evening closing' }
      });
      assert.equal(pauseRes.statusCode, 200);
      assert.equal(pauseRes.json.storefront.isOpen, false);
      assert.equal(pauseRes.json.changed, true);

      // Buyer search hides paused store immediately
      const searchAfterPause = await httpRequest({ port: apiEnabledPort, method: 'GET', path: '/api/v1/catalogue/stores?q=Amar' });
      assert.equal(searchAfterPause.json.stores.length, 0);

      // Existing accepted order remains completely intact & approvable for demo!
      const ordCheck = (await merchPool.query(`SELECT status, payment_status FROM buyer_orders WHERE id = $1`, [existingAmarOrd])).rows[0];
      assert.equal(ordCheck.status, 'ACCEPTED');

      const demoPausedOrd = await httpRequest({
        port: apiEnabledPort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${existingAmarOrd}/demo-payment-approve`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { reason: 'Continue fulfilling order received prior to pause' }
      });
      assert.equal(demoPausedOrd.statusCode, 200);

      const auditRows = await merchPool.query(
        `SELECT event_type FROM store_onboarding_audit_events WHERE merchant_id = $1 AND event_type IN ('STOREFRONT_OPENED', 'STOREFRONT_PAUSED') ORDER BY created_at ASC`,
        [amarStoreId]
      );
      assert.deepEqual(
        auditRows.rows.map((r: any) => r.event_type),
        ['STOREFRONT_OPENED', 'STOREFRONT_PAUSED']
      );
    });

    await runCase('Part B5: Admin KYC approval sets merchants.is_verified=true (is_open stays false), unlocks Storefront OPEN/PAUSE, and migration 018 backfills legacy approved stores', async () => {
      const poonaStoreId = crypto.randomUUID();
      const poonaOwnerId = crypto.randomUUID();
      const poonaSubId = crypto.randomUUID();
      const poonaOwnerTok = signSeller(poonaOwnerId);

      await merchPool.query(
        `INSERT INTO seller_accounts(id, phone, email, is_email_verified, status)
         VALUES ($1, '+919822334455', 'poona-owner@test.local', true, 'ACTIVE')`,
        [poonaOwnerId]
      );
      await merchPool.query(
        `INSERT INTO merchants(id, business_name, category, owner_phone, upi_vpa, address, pincode, latitude, longitude, is_open, is_verified)
         VALUES ($1, 'Poona General Stores', 'GROCERY', '+919822334455', 'poona@upi', '10 Laxmi Road, Pune', '411030', 18.5167, 73.8562, false, false)`,
        [poonaStoreId]
      );
      await merchPool.query(
        `INSERT INTO store_memberships(merchant_id, seller_account_id, role, status)
         VALUES ($1, $2, 'OWNER', 'ACTIVE')`,
        [poonaStoreId, poonaOwnerId]
      );
      await merchPool.query(
        `INSERT INTO store_onboarding_profiles(
           merchant_id, business_name, category, business_type, business_type_confirmed, fixed_premises_confirmed,
           premises_ownership_type, address, pincode, latitude, longitude, gps_captured_at, status
         ) VALUES ($1, 'Poona General Stores', 'GROCERY', 'FIXED_SHOP', true, true, 'OWNED', '10 Laxmi Road, Pune', '411030', 18.5167, 73.8562, NOW(), 'UNDER_REVIEW')`,
        [poonaStoreId]
      );
      await merchPool.query(
        `INSERT INTO store_kyc_submissions(
           id, merchant_id, submission_version, submitted_by_seller_account_id, status,
           business_name_snapshot, category_snapshot, address_snapshot, pincode_snapshot,
           latitude_snapshot, longitude_snapshot, business_type_snapshot,
           fixed_premises_confirmed_snapshot,
           submitted_requirements_version, requirements_snapshot, seller_contact_snapshot
         ) VALUES (
           $1, $2, 1, $3, 'DRAFT',
           'Poona General Stores', 'GROCERY', '10 Laxmi Road, Pune', '411030',
           18.5167, 73.8562, 'FIXED_SHOP', true,
           1,
           '[{"requirementKey":"STOREFRONT_PHOTO_1","isMandatory":true},{"requirementKey":"STOREFRONT_PHOTO_2","isMandatory":true},{"requirementKey":"PREMISES_PROOF","isMandatory":true}]'::jsonb,
           '{"isEmailVerified":true,"email":"poona-owner@test.local"}'::jsonb
         )`,
        [poonaSubId, poonaStoreId, poonaOwnerId]
      );
      await merchPool.query(
        `UPDATE store_onboarding_profiles SET current_submission_id = $1 WHERE merchant_id = $2`,
        [poonaSubId, poonaStoreId]
      );
      for (const docSpec of [
        { key: 'STOREFRONT_PHOTO_1', type: 'STOREFRONT_PHOTO', photo: true, prem: false, mime: 'image/jpeg' },
        { key: 'STOREFRONT_PHOTO_2', type: 'STOREFRONT_PHOTO', photo: true, prem: false, mime: 'image/png' },
        { key: 'PREMISES_PROOF', type: 'PREMISES_PROOF', photo: false, prem: true, mime: 'application/pdf' }
      ]) {
        await merchPool.query(
          `INSERT INTO kyc_documents(
             submission_id, merchant_id, requirement_key, document_type,
             original_filename_sanitized, storage_key, mime_type, file_size_bytes,
             sha256_checksum, uploaded_by_seller_account_id, is_storefront_photo, is_premises_proof
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, 1024, $8, $9, $10, $11)`,
          [
            poonaSubId, poonaStoreId, docSpec.key, docSpec.type,
            `${docSpec.key.toLowerCase()}.dat`, `${crypto.randomBytes(16).toString('hex')}.dat`,
            docSpec.mime, crypto.randomBytes(32).toString('hex'), poonaOwnerId, docSpec.photo, docSpec.prem
          ]
        );
      }
      await merchPool.query(
        `UPDATE store_kyc_submissions SET status = 'UNDER_REVIEW', submitted_at = NOW() WHERE id = $1`,
        [poonaSubId]
      );

      // Admin approves submission -> merchants.is_verified must become true while is_open remains false
      const approveRes = await httpRequest({
        port: apiEnabledPort,
        method: 'POST',
        path: `/api/v1/admin/onboarding/submissions/${poonaSubId}/approve`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: {
          reviewNotes: 'Physical shop and documents verified.',
          checklist: {
            sellerIdentityReviewed: true,
            businessNameAndCategoryConfirmed: true,
            fixedPhysicalShopConfirmed: true,
            gpsLocationChecked: true,
            storefrontPhotosInspected: true,
            premisesEvidenceChecked: true,
            categoryDocumentsChecked: true,
            informationConsistent: true,
            noUnresolvedDiscrepancy: true,
            confirmedRequirementKeys: ['STOREFRONT_PHOTO_1', 'STOREFRONT_PHOTO_2', 'PREMISES_PROOF']
          }
        }
      });
      assert.equal(approveRes.statusCode, 200, JSON.stringify(approveRes.json));

      const poonaRow = (await merchPool.query(`SELECT is_verified, is_open FROM merchants WHERE id = $1`, [poonaStoreId])).rows[0];
      assert.equal(poonaRow.is_verified, true);
      assert.equal(poonaRow.is_open, false);

      const getStorefront = await httpRequest({
        port: apiEnabledPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${poonaStoreId}/storefront`,
        headers: { Authorization: `Bearer ${poonaOwnerTok}` }
      });
      assert.equal(getStorefront.statusCode, 200);
      assert.equal(getStorefront.json.storefront.kycStatus, 'APPROVED');
      assert.equal(getStorefront.json.storefront.isVerified, true);
      assert.equal(getStorefront.json.storefront.canOpen, true);
      assert.equal(getStorefront.json.storefront.isOpen, false);

      // Owner can open and close (pause) storefront freely
      const openRes = await httpRequest({
        port: apiEnabledPort,
        method: 'PUT',
        path: `/api/v1/seller/stores/${poonaStoreId}/storefront`,
        headers: { Authorization: `Bearer ${poonaOwnerTok}` },
        body: { action: 'OPEN' }
      });
      assert.equal(openRes.statusCode, 200);
      assert.equal(openRes.json.storefront.isOpen, true);

      const closeRes = await httpRequest({
        port: apiEnabledPort,
        method: 'PUT',
        path: `/api/v1/seller/stores/${poonaStoreId}/storefront`,
        headers: { Authorization: `Bearer ${poonaOwnerTok}` },
        body: { action: 'PAUSE' }
      });
      assert.equal(closeRes.statusCode, 200);
      assert.equal(closeRes.json.storefront.isOpen, false);

      // Also verify migration 018 backfills legacy APPROVED stores with is_verified=false without opening them
      await merchPool.query(`UPDATE merchants SET is_verified = false, is_open = false WHERE id = $1`, [poonaStoreId]);
      const mig018 = await applyPhase212bKycVerifiedMigration(merchPool);
      assert.equal(mig018.applied, true);
      assert.equal(mig018.backfilledMerchantsCount >= 1, true);

      const backfilledRow = (await merchPool.query(`SELECT is_verified, is_open FROM merchants WHERE id = $1`, [poonaStoreId])).rows[0];
      assert.equal(backfilledRow.is_verified, true);
      assert.equal(backfilledRow.is_open, false);
    });

    // =========================================================================
    // PART C: CAPSTONE_DEMO_MODE END-TO-END OPS, QUEUE FILTERS & GLOBAL IMAGE URL
    // =========================================================================
    await runCase('Part C1: CAPSTONE_DEMO_MODE=true runs Demo Cash Collected on COD -> Reverse -> Re-confirm -> Fulfilment -> Admin Delivery -> Delivered with zero financial mutation', async () => {
      const codOrderId = await createAcceptedUpiOrder({ paymentMethod: 'COD', fulfilmentOption: 'ECO_DELIVERY' });

      // Admin records Demo Cash Collected on accepted COD order via capstoneServer (NODE_ENV=production + CAPSTONE_DEMO_MODE=true)
      const cashRes = await httpRequest({
        port: apiCapstonePort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${codOrderId}/demo-payment-cash`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { reason: 'Demo cash collected during capstone jury walkthrough', amountMinor: 36900 }
      });
      assert.equal(cashRes.statusCode, 200, JSON.stringify(cashRes.json));
      assert.equal(cashRes.json.demoPaymentMethod, 'DEMO_CASH');
      assert.equal(cashRes.json.isDemo, true);

      // Verify immutable ledger + zero real money records
      const dbOrder1 = (await merchPool.query(`SELECT payment_status, fulfilment_stage FROM buyer_orders WHERE id = $1`, [codOrderId])).rows[0];
      assert.equal(dbOrder1.payment_status, 'PENDING');
      assert.equal(dbOrder1.fulfilment_stage, 'DEMO_PAID_AWAITING_APPROVAL');
      assert.equal(Number((await merchPool.query(`SELECT COUNT(*) AS c FROM order_payment_attempts WHERE order_id = $1`, [codOrderId])).rows[0].c), 0);
      assert.equal(Number((await merchPool.query(`SELECT COUNT(*) AS c FROM marketplace_settlement_obligations WHERE order_id = $1`, [codOrderId])).rows[0].c), 0);
      assert.equal(Number((await merchPool.query(`SELECT COUNT(*) AS c FROM marketplace_refunds WHERE order_id = $1`, [codOrderId])).rows[0].c), 0);

      // Immutability trigger blocks UPDATE/DELETE on demo_order_payment_events
      await assert.rejects(
        () => merchPool.query(`UPDATE demo_order_payment_events SET reason = 'tampered' WHERE order_id = $1`, [codOrderId]),
        /append-only/i
      );

      // Reverse Demo Payment -> resets demo approval cleanly & restores AWAITING_PAYMENT
      const revRes = await httpRequest({
        port: apiCapstonePort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${codOrderId}/demo-payment-reverse`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { reason: 'Testing auditable demo cash reversal' }
      });
      assert.equal(revRes.statusCode, 200);
      assert.equal(revRes.json.order.isDemoPaymentApproved, false);
      assert.equal(revRes.json.order.effectiveDemoPaymentStatus, 'DEMO_PAYMENT_REVERSED');
      assert.equal(revRes.json.order.fulfilmentStage, 'AWAITING_PAYMENT');

      // Re-record Demo Cash Collected -> Admin Fulfilment Approve -> Seller Pack -> Admin Initiate Delivery -> Advance to DELIVERED
      const cash2Res = await httpRequest({
        port: apiCapstonePort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${codOrderId}/demo-payment-cash`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { reason: 'Re-confirmed demo cash received' }
      });
      assert.equal(cash2Res.statusCode, 200);
      assert.equal(cash2Res.json.order.effectiveDemoPaymentStatus, 'DEMO_CASH_COLLECTED');

      const appRes = await httpRequest({
        port: apiCapstonePort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${codOrderId}/approve`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { note: 'Capstone demo cash approved' }
      });
      assert.equal(appRes.statusCode, 200);

      const packRes = await httpRequest({
        port: apiCapstonePort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${codOrderId}/start-packing`,
        headers: { Authorization: `Bearer ${ownerTok}` },
        body: {}
      });
      assert.equal(packRes.statusCode, 200);

      // Admin initiates demo delivery directly
      const initDelRes = await httpRequest({
        port: apiCapstonePort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${codOrderId}/initiate-delivery`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { reason: 'Admin starting capstone demo delivery' }
      });
      assert.equal(initDelRes.statusCode, 201, JSON.stringify(initDelRes.json));
      const delId = String(initDelRes.json.delivery.id);
      assert.equal(initDelRes.json.delivery.status, 'PARTNER_ASSIGNED');

      for (const act of ['pickup', 'out-for-delivery', 'deliver'] as const) {
        const adv = await httpRequest({
          port: apiCapstonePort,
          method: 'POST',
          path: `/api/v1/admin/deliveries/${delId}/${act}`,
          headers: { Authorization: `Bearer ${adminTok}` },
          body: { reason: `Capstone step ${act}` }
        });
        assert.equal(adv.statusCode, 200, JSON.stringify(adv.json));
      }

      const buyerView = await httpRequest({
        port: apiCapstonePort,
        method: 'GET',
        path: `/api/v1/buyer/orders/${codOrderId}`,
        headers: { Authorization: `Bearer ${buyerTok}` }
      });
      assert.equal(buyerView.statusCode, 200);
      assert.equal(buyerView.json.order.fulfilmentStage, 'DELIVERED');
      assert.equal(buyerView.json.order.effectiveDemoPaymentMethod, 'DEMO_CASH');
      assert.equal(buyerView.json.order.paymentStatus, 'PENDING');
    });

    await runCase('Part C2: CAPSTONE_DEMO_MODE Demo UPI + Store Pickup counter collection + Reject Demo Payment + Admin Cancel Order', async () => {
      const pickupOrderId = await createAcceptedUpiOrder({ paymentMethod: 'UPI', fulfilmentOption: 'STORE_PICKUP' });
      const upiRes = await httpRequest({
        port: apiCapstonePort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${pickupOrderId}/demo-payment-upi`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { reason: 'Demo UPI screenshot verified by Admin' }
      });
      assert.equal(upiRes.statusCode, 200);
      assert.equal(upiRes.json.demoPaymentMethod, 'DEMO_UPI');

      const appPickup = await httpRequest({
        port: apiCapstonePort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${pickupOrderId}/approve`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: {}
      });
      assert.equal(appPickup.statusCode, 200);

      const packPickup = await httpRequest({
        port: apiCapstonePort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${pickupOrderId}/start-packing`,
        headers: { Authorization: `Bearer ${ownerTok}` },
        body: {}
      });
      assert.equal(packPickup.statusCode, 200);

      const readyPickup = await httpRequest({
        port: apiCapstonePort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${pickupOrderId}/pickup-ready`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { note: 'Counter B ready' }
      });
      assert.equal(readyPickup.statusCode, 200);
      assert.equal(readyPickup.json.order.fulfilmentStage, 'READY_FOR_COLLECTION');

      const collectedRes = await httpRequest({
        port: apiCapstonePort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${pickupOrderId}/confirm-collection`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { note: 'Customer collected at counter' }
      });
      assert.equal(collectedRes.statusCode, 200);
      assert.equal(collectedRes.json.order.fulfilmentStage, 'COLLECTED');
      assert.equal(Number((await merchPool.query(`SELECT COUNT(*) AS c FROM delivery_simulations WHERE order_id = $1`, [pickupOrderId])).rows[0].c), 0);

      // Reject Demo Payment rejects the order & releases stock; Admin Cancel Order works on active orders
      const rejOrdId = await createAcceptedUpiOrder({ paymentMethod: 'UPI', fulfilmentOption: 'PRIORITY_DELIVERY' });
      const rejDemoPay = await httpRequest({
        port: apiCapstonePort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${rejOrdId}/demo-payment-reject`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { reason: 'Invalid demo UPI reference' }
      });
      assert.equal(rejDemoPay.statusCode, 200);
      assert.equal(rejDemoPay.json.order.effectiveDemoPaymentStatus, 'DEMO_PAYMENT_REJECTED');
      assert.equal(rejDemoPay.json.order.orderStatus, 'REJECTED');
      assert.equal(rejDemoPay.json.order.reservationStatus, 'RELEASED');

      const cancelOrdId = await createAcceptedUpiOrder({ paymentMethod: 'UPI', fulfilmentOption: 'PRIORITY_DELIVERY' });
      const cancelRes = await httpRequest({
        port: apiCapstonePort,
        method: 'POST',
        path: `/api/v1/admin/fulfilment/orders/${cancelOrdId}/cancel`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { reason: 'Customer aborted order during demo' }
      });
      assert.equal(cancelRes.statusCode, 200);
      assert.equal(cancelRes.json.order.orderStatus, 'CANCELLED');
      assert.equal(cancelRes.json.order.reservationStatus, 'RELEASED');
    });

    await runCase('Part C3: Admin Queue filters (ALL, DEMO_CASH, storeId, summary counts, detail ledger)', async () => {
      const qRes = await httpRequest({
        port: apiCapstonePort,
        method: 'GET',
        path: `/api/v1/admin/fulfilment/queue?section=ALL&paymentMethod=DEMO_CASH&storeId=${encodeURIComponent(storeId)}`,
        headers: { Authorization: `Bearer ${adminTok}` }
      });
      assert.equal(qRes.statusCode, 200);
      assert.ok(qRes.json.orders.length >= 1);
      assert.ok(qRes.json.orders.every((o: any) => o.effectiveDemoPaymentMethod === 'DEMO_CASH'));
      assert.ok(qRes.json.summary.demoCashCollectedCount >= 1);
      assert.ok(qRes.json.summary.demoUpiConfirmedCount >= 1);
      assert.ok(Array.isArray(qRes.json.storesList) && qRes.json.storesList.length >= 1);
    });

    await runCase('Part C4: Admin Global Catalogue HTTPS image_url create/patch/fallback & FRESH_PRODUCE/SNACKS rejection', async () => {
      // Deprecated categories and http:// URL rejected with 400
      for (const badCat of ['FRESH_PRODUCE', 'SNACKS']) {
        const res = await httpRequest({
          port: apiCapstonePort,
          method: 'POST',
          path: '/api/v1/admin/catalogue/products',
          headers: { Authorization: `Bearer ${adminTok}` },
          body: { name: 'Bad Category Item', category: badCat, attributes: { unit: 'PCS' } }
        });
        assert.equal(res.statusCode, 400);
      }

      const httpImgRes = await httpRequest({
        port: apiCapstonePort,
        method: 'POST',
        path: '/api/v1/admin/catalogue/products',
        headers: { Authorization: `Bearer ${adminTok}` },
        body: {
          name: 'Insecure Image Milk',
          category: 'DAIRY',
          attributes: { unit: 'ML', quantity: 500 },
          imageUrl: 'http://cdn.streetverse.example/insecure.jpg'
        }
      });
      assert.equal(httpImgRes.statusCode, 400);

      // Valid HTTPS imageUrl persisted and inherited as fallback for empty merchant listing images
      const httpsUrl = 'https://cdn.streetverse.example/global/amul-milk-500.jpg';
      const customMerchantUrl = 'https://cdn.streetverse.example/store/custom-milk.jpg';
      const gRes = await httpRequest({
        port: apiCapstonePort,
        method: 'POST',
        path: '/api/v1/admin/catalogue/products',
        headers: { Authorization: `Bearer ${adminTok}` },
        body: {
          name: 'Amul Taaza Toned Milk',
          brand: 'Amul',
          category: 'DAIRY',
          attributes: { unit: 'ML', quantity: 500, vegetarian: true },
          imageUrl: httpsUrl
        }
      });
      assert.equal(gRes.statusCode, 201, JSON.stringify(gRes.json));
      assert.equal(gRes.json.product.image_url, httpsUrl);
      const gProdId = String(gRes.json.product.id);

      const v1 = await httpRequest({
        port: apiCapstonePort,
        method: 'POST',
        path: `/api/v1/admin/catalogue/products/${gProdId}/variants`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { name: '500 ml Pouch', attributes: { unit: 'ML', quantity: 500 } }
      });
      const v2 = await httpRequest({
        port: apiCapstonePort,
        method: 'POST',
        path: `/api/v1/admin/catalogue/products/${gProdId}/variants`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { name: '1 L Tetra', attributes: { unit: 'L', quantity: 1 } }
      });
      assert.equal(v1.statusCode, 201);
      assert.equal(v2.statusCode, 201);

      const lFallback = await httpRequest({
        port: apiCapstonePort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/catalogue/listings`,
        headers: { Authorization: `Bearer ${ownerTok}` },
        body: { catalogueProductId: gProdId, catalogueVariantId: v1.json.variant.id, title: 'Amul Taaza 500ml', price: 27, images: [] }
      });
      const lCustom = await httpRequest({
        port: apiCapstonePort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/catalogue/listings`,
        headers: { Authorization: `Bearer ${ownerTok}` },
        body: {
          catalogueProductId: gProdId,
          catalogueVariantId: v2.json.variant.id,
          title: 'Amul Taaza 1L',
          price: 54,
          images: [customMerchantUrl]
        }
      });
      assert.equal(lFallback.statusCode, 201);
      assert.equal(lCustom.statusCode, 201);
      assert.equal(lFallback.json.listing.global_image_url, httpsUrl);
      assert.deepEqual(lFallback.json.listing.images, []);
      assert.deepEqual(lFallback.json.listing.product_images, [httpsUrl]);
      assert.deepEqual(lCustom.json.listing.images, [customMerchantUrl]);

      // Public store listings expose fallback via product_images / global_image_url without overwriting custom price or merchant images
      const pubListings = await httpRequest({
        port: apiCapstonePort,
        method: 'GET',
        path: `/api/v1/catalogue/stores/${storeId}/listings?q=Amul`
      });
      assert.equal(pubListings.statusCode, 200);
      const pubFallback = pubListings.json.listings.find((x: any) => x.id === lFallback.json.listing.id);
      const pubCustom = pubListings.json.listings.find((x: any) => x.id === lCustom.json.listing.id);
      assert.deepEqual(pubFallback.images, []);
      assert.deepEqual(pubFallback.product_images, [httpsUrl]);
      assert.equal(pubFallback.global_image_url, httpsUrl);
      assert.equal(pubFallback.price, 27);
      assert.deepEqual(pubCustom.images, [customMerchantUrl]);
      assert.equal(pubCustom.price, 54);

      // Clearing global image_url via PATCH removes fallback on listing 1 without touching custom image on listing 2
      const patchClear = await httpRequest({
        port: apiCapstonePort,
        method: 'PATCH',
        path: `/api/v1/admin/catalogue/products/${gProdId}`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { imageUrl: null }
      });
      assert.equal(patchClear.statusCode, 200);
      assert.equal(patchClear.json.product.image_url, null);

      const pubAfter = await httpRequest({
        port: apiCapstonePort,
        method: 'GET',
        path: `/api/v1/catalogue/stores/${storeId}/listings?q=Amul`
      });
      const afterFallback = pubAfter.json.listings.find((x: any) => x.id === lFallback.json.listing.id);
      const afterCustom = pubAfter.json.listings.find((x: any) => x.id === lCustom.json.listing.id);
      assert.deepEqual(afterFallback.product_images, []);
      assert.equal(afterFallback.global_image_url, null);
      assert.deepEqual(afterCustom.images, [customMerchantUrl]);
    });
  } finally {
    for (const fn of cleanups.reverse()) await fn().catch(() => {});
    for (const p of pools) await p.end().catch(() => {});
    for (const c of containers) await runDocker(['rm', '-f', c]).catch(() => {});
  }

  const failed = results.filter((r) => !r.passed);
  console.log(`\n========== Phase 2.12 Live Integration Results (${results.length - failed.length}/${results.length}) ==========`);
  for (const r of results) {
    console.log(`  ${r.passed ? 'PASS' : 'FAIL'} [${r.ms}ms] ${r.name}${r.error ? ` -> ${r.error}` : ''}`);
  }
  if (failed.length > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
