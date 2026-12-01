/**
 * Phase 2.4B Live PostgreSQL + Express Integration Suite:
 * Buyer UPI Order Payments via Razorpay Standard Checkout.
 *
 * Uses isolated disposable PostgreSQL (Customer + Merchant) + Redis containers and a
 * mocked RazorpayClient (deterministic provider HTTP boundary). Never touches live
 * Razorpay, real money, or existing development containers.
 *
 * No real Razorpay sandbox credentials are required or used by this suite.
 * A real sandbox payment is therefore NOT claimed as tested here.
 */

import assert from 'node:assert/strict';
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
import {
  RazorpayClient,
  RazorpayOrderEntity,
  RazorpayPaymentEntity,
  RazorpayPlanEntity,
  RazorpayProviderError,
  RazorpaySubscriptionEntity,
  resolveRazorpayCredentials,
  verifyRazorpayWebhookSignature
} from '../../services/api-gateway/src/services/razorpayClient';
import {
  createOrderPaymentAttempt,
  OrderPaymentDomainError,
  processOrderPaymentWebhookBatch
} from '../../services/api-gateway/src/services/orderPayments';
import { processNotificationOutboxBatch } from '../../services/api-gateway/src/services/notificationOutbox';
import {
  ADMIN_ACCOUNT_PRINCIPAL_TYPE,
  SELLER_ACCOUNT_PRINCIPAL_TYPE
} from '../../services/api-gateway/src/middleware/authJwt';

const execFileAsync = promisify(execFile);
const RESERVED_PORTS = new Set([5432, 5433, 5434, 6379, 6380, 8000]);

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runDocker(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('docker', args, { timeout: 120000, encoding: 'utf8' });
}

async function waitForUntil(predicate: () => Promise<boolean>, timeoutMs: number, message: string) {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return;
    } catch (err) {
      lastErr = err;
    }
    await delay(500);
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
  rawBody?: Buffer;
}): Promise<{ statusCode: number; json: any; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const payloadBuf =
      options.rawBody !== undefined
        ? options.rawBody
        : options.body !== undefined
          ? Buffer.from(JSON.stringify(options.body), 'utf8')
          : undefined;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        timeout: 15000,
        headers: {
          ...(payloadBuf
            ? { 'Content-Type': 'application/json', 'Content-Length': String(payloadBuf.length) }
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
          resolve({ statusCode: res.statusCode || 0, json: parsed, headers: res.headers });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('HTTP request timed out')));
    if (payloadBuf) req.write(payloadBuf);
    req.end();
  });
}

function signHmac(payload: Buffer | string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

/**
 * Deterministic mock of the Razorpay REST boundary. It models docs-supported order/payment
 * entities, receipt lookup (used for timeout reconciliation), and failure/timeout modes.
 */
class MockRazorpay implements RazorpayClient {
  mode: 'test' | 'live' = 'test';
  configured = true;
  createCalls = 0;
  fetchPaymentCalls = 0;
  private seq = 0;
  private paySeq = 0;
  createDelayMs = 0;
  nextCreate: 'normal' | 'timeout_after_store' | 'reject' = 'normal';
  orders = new Map<string, RazorpayOrderEntity>();
  payments = new Map<string, RazorpayPaymentEntity>();
  private receiptToOrders = new Map<string, string[]>();

  isConfigured(): boolean {
    return this.configured;
  }

  async createOrder(params: {
    amountMinor: number;
    currency: 'INR';
    receipt: string;
    notes?: Record<string, string>;
  }): Promise<RazorpayOrderEntity> {
    this.createCalls++;
    if (!this.configured) {
      throw new RazorpayProviderError('PROVIDER_NOT_CONFIGURED', 503, 'Razorpay not configured');
    }
    if (this.createDelayMs > 0) await delay(this.createDelayMs);

    const behavior = this.nextCreate;
    this.nextCreate = 'normal';
    if (behavior === 'reject') {
      throw new RazorpayProviderError('PROVIDER_BAD_REQUEST', 400, 'Mock provider rejected order');
    }

    const id = `order_mock_${++this.seq}`;
    const entity: RazorpayOrderEntity = {
      id,
      entity: 'order',
      amount: params.amountMinor,
      amount_paid: 0,
      amount_due: params.amountMinor,
      currency: params.currency,
      receipt: params.receipt,
      status: 'created',
      notes: params.notes
    };
    this.orders.set(id, entity);
    const existing = this.receiptToOrders.get(params.receipt) ?? [];
    existing.push(id);
    this.receiptToOrders.set(params.receipt, existing);

    if (behavior === 'timeout_after_store') {
      // Provider accepted and persisted the order, but the response never reached StreetVerse.
      throw new RazorpayProviderError('PROVIDER_TIMEOUT', 504, 'Mock provider response timeout');
    }
    return { ...entity };
  }

  async fetchOrder(orderId: string): Promise<RazorpayOrderEntity> {
    const order = this.orders.get(orderId);
    if (!order) throw new RazorpayProviderError('PROVIDER_NOT_FOUND', 404, 'Mock order not found');
    return { ...order };
  }

  async fetchPayment(paymentId: string): Promise<RazorpayPaymentEntity> {
    this.fetchPaymentCalls++;
    const payment = this.payments.get(paymentId);
    if (!payment) throw new RazorpayProviderError('PROVIDER_NOT_FOUND', 404, 'Mock payment not found');
    return { ...payment };
  }

  async findOrdersByReceipt(receipt: string): Promise<RazorpayOrderEntity[]> {
    const ids = this.receiptToOrders.get(receipt) ?? [];
    return ids.map((id) => ({ ...(this.orders.get(id) as RazorpayOrderEntity) }));
  }

  /** Test visibility into the provider-side receipt index. */
  receiptToOrdersForTest(receipt: string): string[] {
    return [...(this.receiptToOrders.get(receipt) ?? [])];
  }

  async fetchPlan(_planId: string): Promise<RazorpayPlanEntity> {
    throw new RazorpayProviderError('PROVIDER_NOT_FOUND', 404, 'Subscriptions are out of scope for 2.4B');
  }
  async createSubscription(): Promise<RazorpaySubscriptionEntity> {
    throw new RazorpayProviderError('PROVIDER_NOT_FOUND', 404, 'Subscriptions are out of scope for 2.4B');
  }
  async fetchSubscription(): Promise<RazorpaySubscriptionEntity> {
    throw new RazorpayProviderError('PROVIDER_NOT_FOUND', 404, 'Subscriptions are out of scope for 2.4B');
  }
  async cancelSubscription(): Promise<RazorpaySubscriptionEntity> {
    throw new RazorpayProviderError('PROVIDER_NOT_FOUND', 404, 'Subscriptions are out of scope for 2.4B');
  }

  addPayment(params: {
    orderId: string;
    amount: number;
    currency?: string;
    status?: 'captured' | 'authorized' | 'failed';
    captured?: boolean;
    errorCode?: string;
    errorDescription?: string;
  }): RazorpayPaymentEntity {
    const id = `pay_mock_${++this.paySeq}`;
    const status = params.status ?? 'captured';
    const payment: RazorpayPaymentEntity = {
      id,
      entity: 'payment',
      amount: params.amount,
      currency: params.currency ?? 'INR',
      status,
      order_id: params.orderId,
      method: 'upi',
      captured: params.captured ?? status === 'captured',
      error_code: params.errorCode ?? null,
      error_description: params.errorDescription ?? null,
      created_at: Math.floor(Date.now() / 1000)
    };
    this.payments.set(id, payment);
    return { ...payment };
  }

  addPaymentWithId(paymentId: string, params: {
    orderId: string;
    amount: number;
    currency?: string;
    status?: 'captured' | 'authorized' | 'failed';
  }): RazorpayPaymentEntity {
    const status = params.status ?? 'captured';
    const payment: RazorpayPaymentEntity = {
      id: paymentId,
      entity: 'payment',
      amount: params.amount,
      currency: params.currency ?? 'INR',
      status,
      order_id: params.orderId,
      method: 'upi',
      captured: status === 'captured',
      error_code: null,
      error_description: null,
      created_at: Math.floor(Date.now() / 1000)
    };
    this.payments.set(paymentId, payment);
    return { ...payment };
  }
}

async function main() {
  const results: Array<{ name: string; passed: boolean; durationMs: number; error?: string }> = [];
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
      results.push({ name, passed: false, durationMs: Date.now() - started, error: err?.message || String(err) });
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

    const custContainer = `sv-p24b-cust-${runId}`;
    const merchContainer = `sv-p24b-merch-${runId}`;
    const redisContainer = `sv-p24b-redis-${runId}`;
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
      runDocker(['run', '-d', '--name', redisContainer, '-p', `127.0.0.1:${redisPort}:6379`, 'redis:7-alpine'])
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
      'Disposable PostgreSQL containers did not become ready in time'
    );

    const repoRoot = path.resolve(__dirname, '..', '..');
    await custPool.query(fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/customer-db/schema.sql'), 'utf8'));
    await merchPool.query(fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/merchant-db/schema.sql'), 'utf8'));

    const m1 = await runMerchantMigrations(merchPool);
    const m2 = await runMerchantMigrations(merchPool);
    assert.deepEqual(m1.orderPayments013.tablesCreated.sort(), ['order_payment_attempts', 'order_payment_webhook_events']);
    assert.deepEqual(m2.orderPayments013.tablesCreated.sort(), ['order_payment_attempts', 'order_payment_webhook_events']);

    const kycDir = fs.mkdtempSync(path.join(os.tmpdir(), `sv-p24b-kyc-${runId}-`));
    cleanups.push(async () => fs.rmSync(kycDir, { recursive: true, force: true }));

    const jwtSecret = 'phase-24b-live-order-payments-test-secret-32ch!';
    const paymentWebhookSecret = 'whsec_p24b_payment_webhook_secret';
    const subscriptionWebhookSecret = 'whsec_p24b_subscription_webhook_secret';
    const keyId = 'rzp_test_p24bMockKey';
    const keySecret = 'rzp_test_p24bMockSecretValue';

    const config: GatewayConfig = {
      nodeEnv: 'test',
      port: apiPort,
      allowedOrigins: ['http://127.0.0.1:3001'],
      jwtSecret,
      jwtIssuer: 'streetverse-api',
      jwtBuyerAudience: 'streetverse-buyer',
      jwtSellerAudience: 'streetverse-seller',
      jwtAdminAudience: 'streetverse-admin',
      jwtExpiresIn: '1h',
      redisUrl: `redis://127.0.0.1:${redisPort}`,
      customerDbUrl: `postgres://postgres:postgres@127.0.0.1:${custPort}/cust_db`,
      merchantDbUrl: `postgres://postgres:postgres@127.0.0.1:${merchPort}/merch_db`,
      aiEngineUrl: 'http://127.0.0.1:9',
      kycStorageDir: kycDir,
      notificationWorkerEnabled: false,
      razorpayMode: 'test',
      razorpayKeyId: keyId,
      razorpayKeySecret: keySecret,
      razorpaySubscriptionWebhookSecret: subscriptionWebhookSecret,
      razorpayPaymentWebhookSecret: paymentWebhookSecret,
      subscriptionWorkerEnabled: false,
      orderPaymentWorkerEnabled: false,
      orderPaymentWorkerPollMs: 5000,
      orderPaymentWorkerBatchSize: 20,
      orderPaymentWorkerLeaseMs: 30000
    };

    const mock = new MockRazorpay();
    const server = await startGatewayServer(config, {
      customerPool: custPool,
      merchantPool: merchPool,
      razorpayClient: mock,
      enableRedisAdapter: false,
      startNotificationWorker: false,
      skipMigrations: true
    });
    cleanups.push(async () => {
      await server.shutdown();
    });

    // =====================================================================
    // Seed admin, sellers, buyers, one APPROVED/OPEN store, listing & stock
    // =====================================================================
    const adminId = crypto.randomUUID();
    const ownerId = crypto.randomUUID();
    const otherOwnerId = crypto.randomUUID();
    const staffId = crypto.randomUUID();

    await merchPool.query(
      `INSERT INTO admin_accounts(id, email, full_name, password_hash, role, status)
       VALUES($1, $2, 'Payment Admin', 'hash', 'ADMIN', 'ACTIVE')`,
      [adminId, `pay-admin-${runId}@streetverse.test`]
    );
    for (const [id, phone, email] of [
      [ownerId, '+919900330001', `owner-pay-${runId}@sv.test`],
      [otherOwnerId, '+919900330002', `owner-other-${runId}@sv.test`],
      [staffId, '+919900330003', `staff-pay-${runId}@sv.test`]
    ] as const) {
      await merchPool.query(
        `INSERT INTO seller_accounts(id, phone, email, is_email_verified, status)
         VALUES($1, $2, $3, true, 'ACTIVE')`,
        [id, phone, email]
      );
    }

    const storeId = crypto.randomUUID();
    const otherStoreId = crypto.randomUUID();
    for (const st of [
      { id: storeId, name: 'Payments Grocery', phone: '8110000001', addr: 'Kothrud', pin: '411038', owner: ownerId },
      { id: otherStoreId, name: 'Other Store', phone: '8110000002', addr: 'Baner', pin: '411045', owner: otherOwnerId }
    ]) {
      await merchPool.query(
        `INSERT INTO merchants(id, business_name, category, owner_phone, upi_vpa, address, pincode, latitude, longitude, is_open)
         VALUES($1, $2, 'GROCERY', $3, 'store@upi', $4, $5, 18.5074, 73.8077, true)`,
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
      [staffId, storeId]
    );

    const signSeller = (sub: string) =>
      jwt.sign({ sub, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE }, jwtSecret, {
        issuer: 'streetverse-api',
        audience: 'streetverse-seller',
        expiresIn: '1h'
      });
    const signBuyer = (sub: string, name: string) =>
      jwt.sign({ sub, role: 'BUYER', email: `${sub.slice(0, 8)}@buyer.test`, fullName: name }, jwtSecret, {
        issuer: 'streetverse-api',
        audience: 'streetverse-buyer',
        expiresIn: '1h'
      });
    const adminTok = jwt.sign(
      { sub: adminId, role: 'ADMIN', principalType: ADMIN_ACCOUNT_PRINCIPAL_TYPE, email: `pay-admin-${runId}@streetverse.test` },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-admin', expiresIn: '1h' }
    );
    const ownerTok = signSeller(ownerId);
    const otherOwnerTok = signSeller(otherOwnerId);

    const prodRes = await httpRequest({
      port: apiPort,
      method: 'POST',
      path: '/api/v1/admin/catalogue/products',
      headers: { Authorization: `Bearer ${adminTok}` },
      body: { name: 'Payment Test Rice', brand: 'FarmFresh', category: 'PANTRY', attributes: { unit: 'KG' } }
    });
    assert.equal(prodRes.statusCode, 201, `create product: ${JSON.stringify(prodRes.json)}`);

    const listingRes = await httpRequest({
      port: apiPort,
      method: 'POST',
      path: `/api/v1/seller/stores/${storeId}/catalogue/listings`,
      headers: { Authorization: `Bearer ${ownerTok}` },
      body: { catalogueProductId: String(prodRes.json.product.id), title: 'Payment Test Rice 1kg', price: 40 }
    });
    assert.equal(listingRes.statusCode, 201, `create listing: ${JSON.stringify(listingRes.json)}`);
    const listingId = String(listingRes.json.listing.id);

    const allocRes = await httpRequest({
      port: apiPort,
      method: 'POST',
      path: `/api/v1/seller/stores/${storeId}/inventory/listings/${listingId}/allocations`,
      headers: { Authorization: `Bearer ${ownerTok}`, 'Idempotency-Key': `p24b-init-${runId}` },
      body: { quantity: 500 }
    });
    assert.equal(allocRes.statusCode, 201, `allocate stock: ${JSON.stringify(allocRes.json)}`);

    const defaultAddress = { line1: '10 MG Road, Kothrud', city: 'Pune', pincode: '411038' };
    const SUBTOTAL_MINOR = 4000;
    const DELIVERY_FEE_MINOR = 2000;
    const TOTAL_MINOR = SUBTOTAL_MINOR + DELIVERY_FEE_MINOR;
    const AUTH = (tok: string) => ({ Authorization: `Bearer ${tok}` });

    let buyerSeq = 0;
    function newBuyer(label: string): { id: string; tok: string } {
      buyerSeq++;
      const id = crypto.randomUUID();
      return { id, tok: signBuyer(id, `${label} ${buyerSeq}`) };
    }

    async function placeOrderFor(
      buyerTok: string,
      options: { method?: 'UPI' | 'COD'; quantity?: number } = {}
    ): Promise<any> {
      const quantity = options.quantity ?? 1;
      const add = await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/stores/${storeId}/cart/items/${listingId}`,
        headers: AUTH(buyerTok),
        body: { quantity }
      });
      assert.equal(add.statusCode, 200, `cart add: ${JSON.stringify(add.json)}`);
      const placed = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/stores/${storeId}/orders`,
        headers: AUTH(buyerTok),
        body: { paymentMethod: options.method ?? 'UPI', addressSnapshot: defaultAddress }
      });
      assert.equal(placed.statusCode, 201, `place order: ${JSON.stringify(placed.json)}`);
      return placed.json.order;
    }

    async function acceptOrderFor(orderId: string): Promise<void> {
      const res = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${orderId}/accept`,
        headers: AUTH(ownerTok)
      });
      assert.equal(res.statusCode, 200, `accept order: ${JSON.stringify(res.json)}`);
    }

    async function configureDeliveryFee(orderId: string, feeMinor = DELIVERY_FEE_MINOR): Promise<void> {
      const res = await merchPool.query(
        `UPDATE buyer_orders
         SET delivery_fee_status = 'CONFIGURED',
             delivery_fee_minor = $2,
             total_minor = subtotal_minor + $2,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1
         RETURNING total_minor`,
        [orderId, feeMinor]
      );
      assert.equal(res.rows.length, 1, 'configured delivery fee on order');
    }

    async function preparePayableOrder(
      label: string,
      options: { method?: 'UPI' | 'COD'; accept?: boolean; fee?: number | null } = {}
    ): Promise<{ buyer: { id: string; tok: string }; order: any }> {
      const buyer = newBuyer(label);
      const order = await placeOrderFor(buyer.tok, { method: options.method ?? 'UPI' });
      if (options.accept !== false) await acceptOrderFor(order.id);
      if (options.fee !== null) await configureDeliveryFee(order.id, options.fee ?? DELIVERY_FEE_MINOR);
      return { buyer, order };
    }

    async function createPayment(orderId: string, buyerTok: string, idempotencyKey?: string) {
      return httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${orderId}/payment`,
        headers: {
          ...AUTH(buyerTok),
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {})
        },
        body: idempotencyKey ? { idempotencyKey } : {}
      });
    }

    async function verifyPayment(
      orderId: string,
      buyerTok: string,
      params: { razorpayOrderId: string; razorpayPaymentId: string; signature?: string }
    ) {
      const signature =
        params.signature ??
        signHmac(`${params.razorpayOrderId}|${params.razorpayPaymentId}`, keySecret);
      return httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${orderId}/payment/verify`,
        headers: AUTH(buyerTok),
        body: {
          razorpayOrderId: params.razorpayOrderId,
          razorpayPaymentId: params.razorpayPaymentId,
          razorpaySignature: signature
        }
      });
    }

    async function getPaymentStatus(orderId: string, buyerTok: string) {
      return httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/orders/${orderId}/payment`,
        headers: AUTH(buyerTok)
      });
    }

    async function latestAttempt(orderId: string): Promise<any | null> {
      const res = await merchPool.query(
        `SELECT * FROM order_payment_attempts WHERE order_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
        [orderId]
      );
      return res.rows[0] ?? null;
    }

    async function attemptCount(orderId: string): Promise<number> {
      const res = await merchPool.query(`SELECT COUNT(*)::int AS n FROM order_payment_attempts WHERE order_id = $1`, [orderId]);
      return Number(res.rows[0].n);
    }

    function paymentEvent(params: {
      event: 'payment.authorized' | 'payment.captured' | 'payment.failed' | 'order.paid' | string;
      orderId: string;
      paymentId?: string;
      amount?: number;
      currency?: string;
      status?: string;
      createdAt: number;
      errorCode?: string;
      errorDescription?: string;
    }): Record<string, unknown> {
      const paymentEntity = {
        id: params.paymentId ?? 'pay_mock_event',
        entity: 'payment',
        amount: params.amount ?? TOTAL_MINOR,
        currency: params.currency ?? 'INR',
        status: params.status ?? (params.event === 'payment.authorized' ? 'authorized' : 'captured'),
        order_id: params.orderId,
        method: 'upi',
        captured: (params.status ?? 'captured') === 'captured',
        error_code: params.errorCode ?? null,
        error_description: params.errorDescription ?? null
      };
      const payload: Record<string, unknown> = {
        entity: 'event',
        event: params.event,
        contains: params.event === 'order.paid' ? ['payment', 'order'] : ['payment'],
        payload: { payment: { entity: paymentEntity } },
        created_at: params.createdAt
      };
      if (params.event === 'order.paid') {
        (payload.payload as any).order = {
          entity: {
            id: params.orderId,
            entity: 'order',
            amount: params.amount ?? TOTAL_MINOR,
            amount_paid: params.amount ?? TOTAL_MINOR,
            currency: params.currency ?? 'INR',
            status: 'paid'
          }
        };
      }
      return payload;
    }

    async function postPaymentWebhook(params: {
      body: unknown;
      eventId?: string;
      secret?: string;
      signatureOverride?: string;
      omitEventId?: boolean;
      rawBodyOverride?: Buffer;
    }) {
      const raw = params.rawBodyOverride ?? Buffer.from(JSON.stringify(params.body), 'utf8');
      const signature = params.signatureOverride ?? signHmac(raw, params.secret ?? paymentWebhookSecret);
      return httpRequest({
        port: apiPort,
        method: 'POST',
        path: '/api/v1/webhooks/razorpay/payments',
        headers: {
          'Content-Type': 'application/json',
          'X-Razorpay-Signature': signature,
          ...(params.omitEventId ? {} : { 'X-Razorpay-Event-Id': params.eventId ?? `evt_${crypto.randomUUID()}` })
        },
        rawBody: raw
      });
    }

    async function drainPaymentWorker(rounds = 4): Promise<any> {
      const totals = {
        claimedCount: 0,
        processedCount: 0,
        ignoredUnknownCount: 0,
        retryingCount: 0,
        terminalFailedCount: 0,
        reconciliationExceptionCount: 0
      };
      for (let i = 0; i < rounds; i++) {
        const batch = await processOrderPaymentWebhookBatch(merchPool, {
          workerId: `p24b-worker-${runId}`,
          batchSize: 50,
          leaseDurationMs: 30000
        });
        for (const key of Object.keys(totals) as Array<keyof typeof totals>) {
          totals[key] += Number(batch[key] ?? 0);
        }
        if (batch.claimedCount === 0) break;
      }
      return totals;
    }

    async function deliverOutbox(): Promise<any> {
      const stubEmailService = {
        sendTransactionalEmail: async () => ({ sent: false as const, status: 'UNCONFIGURED' as const })
      };
      const totals = { claimedCount: 0, deliveredCount: 0, retryingCount: 0, terminalFailedCount: 0 };
      // The outbox preserves strict FIFO per (merchant, recipient_role) stream, so each claim
      // advances at most one event per stream. Drain enough rounds to reach this test's event.
      for (let i = 0; i < 200; i++) {
        const batch = await processNotificationOutboxBatch(merchPool, stubEmailService, {
          workerId: `p24b-outbox-${runId}`,
          batchSize: 50
        });
        totals.claimedCount += batch.claimedCount;
        totals.deliveredCount += batch.deliveredCount;
        totals.retryingCount += batch.retryingCount;
        totals.terminalFailedCount += batch.terminalFailedCount;
        if (batch.claimedCount === 0) break;
      }
      return totals;
    }

    // =====================================================================
    // 1. Migration 013 idempotency + schema guarantees
    // =====================================================================
    await runCase('1. Migration 013 applies idempotently with unique capture/idempotency guarantees', async () => {
      const table = await merchPool.query(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema='public' AND table_name IN ('order_payment_attempts','order_payment_webhook_events')`
      );
      assert.equal(table.rows.length, 2, 'both payment tables exist');

      const sigCol = await merchPool.query(
        `SELECT column_name FROM information_schema.columns
         WHERE table_name='order_payment_attempts' AND column_name IN ('checkout_signature_verified','checkout_signature_verified_at')`
      );
      assert.equal(sigCol.rows.length, 2, 'checkout signature verification audit columns exist');

      const idx = await merchPool.query(
        `SELECT indexname FROM pg_indexes
         WHERE tablename IN ('order_payment_attempts','order_payment_webhook_events')`
      );
      const names = new Set(idx.rows.map((r: any) => r.indexname));
      for (const required of [
        'uq_order_payment_attempt_rzp_order',
        'uq_order_payment_attempt_rzp_payment',
        'uq_order_payment_attempt_idempotency',
        'uq_order_payment_one_captured',
        'uq_order_payment_one_active_attempt',
        'uq_order_payment_webhook_env_event_id'
      ]) {
        assert.ok(names.has(required), `missing index ${required}`);
      }

      // Subscription inbox stays a distinct table.
      const subInbox = await merchPool.query(`SELECT to_regclass('public.razorpay_webhook_events') AS t`);
      assert.ok(subInbox.rows[0].t, 'subscription webhook inbox still exists');
    });

    // =====================================================================
    // 2. Payment blocked before seller acceptance
    // =====================================================================
    await runCase('2. Payment is blocked before Seller acceptance', async () => {
      const buyer = newBuyer('pre-accept');
      const order = await placeOrderFor(buyer.tok);
      await configureDeliveryFee(order.id);
      const before = mock.createCalls;
      const res = await createPayment(order.id, buyer.tok);
      assert.equal(res.statusCode, 409, JSON.stringify(res.json));
      assert.equal(res.json.code, 'PAYMENT_NOT_ALLOWED_BEFORE_ACCEPTANCE');
      assert.equal(mock.createCalls, before, 'provider order must not be created before acceptance');
      assert.equal(await attemptCount(order.id), 0, 'no payment attempt recorded');
    });

    // =====================================================================
    // 3. Delivery fee unconfigured blocks collection (PAYMENT_TOTAL_UNFINALIZED)
    // =====================================================================
    await runCase('3. Payment is blocked while delivery fee is UNCONFIGURED', async () => {
      const { buyer, order } = await preparePayableOrder('unfinalized', { fee: null });
      const before = mock.createCalls;
      const res = await createPayment(order.id, buyer.tok);
      assert.equal(res.statusCode, 409, JSON.stringify(res.json));
      assert.equal(res.json.code, 'PAYMENT_TOTAL_UNFINALIZED');
      assert.equal(mock.createCalls, before, 'no provider order for an unfinalized total');
      assert.equal(await attemptCount(order.id), 0, 'no attempt for unfinalized total');

      const status = await getPaymentStatus(order.id, buyer.tok);
      assert.equal(status.statusCode, 200);
      assert.equal(status.json.payment.canPay, false);
      assert.equal(status.json.payment.blockedCode, 'PAYMENT_TOTAL_UNFINALIZED');
      assert.equal(status.json.payment.payableAmountMinor, null);
      assert.equal(status.json.payment.deliveryFeeMinor, null, 'delivery fee is never defaulted to zero');
    });

    // =====================================================================
    // 4. COD payment initiation rejected
    // =====================================================================
    await runCase('4. COD orders reject online payment initiation', async () => {
      const { buyer, order } = await preparePayableOrder('cod', { method: 'COD' });
      const before = mock.createCalls;
      const res = await createPayment(order.id, buyer.tok);
      assert.equal(res.statusCode, 409, JSON.stringify(res.json));
      assert.equal(res.json.code, 'PAYMENT_METHOD_UNSUPPORTED');
      assert.equal(mock.createCalls, before);
      const orderRow = await merchPool.query(`SELECT payment_status, status FROM buyer_orders WHERE id=$1`, [order.id]);
      assert.equal(orderRow.rows[0].payment_status, 'PENDING', 'COD payment remains PENDING after acceptance');
      assert.equal(orderRow.rows[0].status, 'ACCEPTED');
    });

    // =====================================================================
    // 5. Buyer ownership isolation + seller cross-role rejection
    // =====================================================================
    await runCase('5. Buyer ownership isolation and Seller cross-role rejection', async () => {
      const owner = await preparePayableOrder('isolation-owner');
      const otherBuyer = newBuyer('isolation-other');

      const created = await createPayment(owner.order.id, owner.buyer.tok);
      assert.equal(created.statusCode, 201, JSON.stringify(created.json));

      const otherGet = await getPaymentStatus(owner.order.id, otherBuyer.tok);
      assert.equal(otherGet.statusCode, 404);
      assert.equal(otherGet.json.code, 'ORDER_NOT_FOUND');

      const otherCreate = await createPayment(owner.order.id, otherBuyer.tok);
      assert.equal(otherCreate.statusCode, 404);
      assert.equal(otherCreate.json.code, 'ORDER_NOT_FOUND');

      const otherVerify = await verifyPayment(owner.order.id, otherBuyer.tok, {
        razorpayOrderId: created.json.checkout.razorpayOrderId,
        razorpayPaymentId: 'pay_mock_isolation'
      });
      assert.equal(otherVerify.statusCode, 404);

      const sellerAttempt = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/orders/${owner.order.id}/payment`,
        headers: AUTH(ownerTok)
      });
      assert.ok([401, 403].includes(sellerAttempt.statusCode), `Seller JWT rejected on buyer payment route (got ${sellerAttempt.statusCode})`);

      const otherStoreAccept = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${otherStoreId}/orders/${owner.order.id}/accept`,
        headers: AUTH(otherOwnerTok)
      });
      assert.equal(otherStoreAccept.statusCode, 404, 'cross-store order access rejected');
    });

    // =====================================================================
    // 6. Eligible accepted UPI order creates exact server-side Razorpay order
    // =====================================================================
    await runCase('6. Eligible accepted UPI order creates exact server-side checkout', async () => {
      const { buyer, order } = await preparePayableOrder('eligible');
      const before = mock.createCalls;
      const res = await createPayment(order.id, buyer.tok);
      assert.equal(res.statusCode, 201, JSON.stringify(res.json));
      assert.equal(res.json.success, true);
      assert.equal(res.json.replay, false);
      assert.equal(mock.createCalls, before + 1);

      const checkout = res.json.checkout;
      assert.equal(checkout.amountMinor, TOTAL_MINOR, 'exact finalized payable total (paise)');
      assert.equal(checkout.currency, 'INR');
      assert.equal(checkout.keyId, keyId);
      assert.ok(checkout.razorpayOrderId.startsWith('order_mock_'));
      assert.ok(!JSON.stringify(res.json).includes(keySecret), 'key secret never returned to browser');

      const attempt = await latestAttempt(order.id);
      assert.equal(attempt.status, 'PENDING');
      assert.equal(attempt.provider_env, 'test');
      assert.equal(attempt.amount_minor, TOTAL_MINOR);
      assert.equal(attempt.currency, 'INR');
      assert.equal(attempt.razorpay_order_id, checkout.razorpayOrderId);
      assert.ok(attempt.local_reference, 'deterministic local receipt persisted');
      assert.equal(mock.orders.get(checkout.razorpayOrderId)?.receipt, attempt.local_reference);

      const status = await getPaymentStatus(order.id, buyer.tok);
      assert.equal(status.statusCode, 200);
      assert.equal(status.json.payment.canPay, true);
      assert.equal(status.json.payment.payableAmountMinor, TOTAL_MINOR);
      assert.equal(status.json.payment.resumeCheckout?.razorpayOrderId, checkout.razorpayOrderId);

      // Amount/total/currency/buyer never trusted from client: body cannot influence them.
      const spoof = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${order.id}/payment`,
        headers: AUTH(buyer.tok),
        body: { amountMinor: 1, totalMinor: 1, buyerId: crypto.randomUUID(), merchantId: crypto.randomUUID() }
      });
      assert.ok([200, 201].includes(spoof.statusCode), 'spoofed fields ignored and existing attempt replayed');
      assert.equal(spoof.json.checkout.amountMinor, TOTAL_MINOR);
      assert.equal(mock.createCalls, before + 1, 'no extra provider order for spoofed fields');
    });

    // =====================================================================
    // 7. Duplicate initiation replays one attempt / one provider order
    // =====================================================================
    await runCase('7. Duplicate payment initiation is idempotent', async () => {
      const { buyer, order } = await preparePayableOrder('duplicate');
      const key = `dup-${runId}`;
      const first = await createPayment(order.id, buyer.tok, key);
      assert.equal(first.statusCode, 201, JSON.stringify(first.json));
      const callsAfterFirst = mock.createCalls;

      const second = await createPayment(order.id, buyer.tok, key);
      assert.equal(second.statusCode, 200, JSON.stringify(second.json));
      assert.equal(second.json.replay, true);
      assert.equal(second.json.checkout.razorpayOrderId, first.json.checkout.razorpayOrderId);
      assert.equal(mock.createCalls, callsAfterFirst, 'no duplicate Razorpay order');
      assert.equal(await attemptCount(order.id), 1);
    });

    // =====================================================================
    // 8. Concurrent initiation: no duplicate provider order or attempt
    // =====================================================================
    await runCase('8. Concurrent payment initiation never creates duplicate attempts', async () => {
      const { buyer, order } = await preparePayableOrder('concurrent');
      const callsBefore = mock.createCalls;
      mock.createDelayMs = 250;
      try {
        const [a, b] = await Promise.all([
          createPayment(order.id, buyer.tok, `concurrent-a-${runId}`),
          createPayment(order.id, buyer.tok, `concurrent-b-${runId}`)
        ]);
        mock.createDelayMs = 0;

        const success = [a, b].filter((r) => r.statusCode === 201);
        const deferred = [a, b].filter((r) => r.statusCode === 409);
        assert.equal(success.length, 1, `exactly one create succeeds (a=${a.statusCode}, b=${b.statusCode})`);
        assert.equal(deferred.length, 1, 'the other is refused with a retryable conflict');
        assert.equal(deferred[0].json.code, 'PAYMENT_IN_PROGRESS');
        assert.equal(await attemptCount(order.id), 1, 'only one local attempt');
        assert.equal(mock.createCalls, callsBefore + 1, 'only one Razorpay order created');

        // Retry after preparation window resolves to the same provider order (replay).
        const retry = await createPayment(order.id, buyer.tok, `concurrent-a-${runId}`);
        assert.ok([200, 201].includes(retry.statusCode), `retry replays (got ${retry.statusCode}: ${JSON.stringify(retry.json)})`);
        assert.equal(retry.json.checkout.razorpayOrderId, success[0].json.checkout.razorpayOrderId);
        assert.equal(mock.createCalls, callsBefore + 1);
        assert.equal(await attemptCount(order.id), 1);
      } finally {
        mock.createDelayMs = 0;
      }
    });

    // =====================================================================
    // 9. Provider timeout then receipt reconciliation (no blind re-create)
    // =====================================================================
    await runCase('9. Provider timeout reconciles by receipt before retrying', async () => {
      const { buyer, order } = await preparePayableOrder('timeout');
      const key = `timeout-${runId}`;
      const callsBefore = mock.createCalls;
      mock.nextCreate = 'timeout_after_store';
      const timedOut = await createPayment(order.id, buyer.tok, key);
      assert.equal(timedOut.statusCode, 504, JSON.stringify(timedOut.json));
      assert.equal(timedOut.json.code, 'PAYMENT_PROVIDER_TIMEOUT');

      const afterTimeout = await latestAttempt(order.id);
      assert.equal(afterTimeout.status, 'RECONCILIATION_REQUIRED');
      assert.equal(afterTimeout.razorpay_order_id, null, 'ambiguous provider outcome was not guessed');
      assert.equal(mock.createCalls, callsBefore + 1);
      const receipt = afterTimeout.local_reference;
      assert.equal(mock.receiptToOrdersForTest(receipt).length, 1, 'provider did persist the first order');

      const retried = await createPayment(order.id, buyer.tok, key);
      assert.ok([200, 201].includes(retried.statusCode), `reconciliation retry (got ${retried.statusCode}: ${JSON.stringify(retried.json)})`);
      assert.equal(retried.json.reconciled, true);
      assert.equal(retried.json.resumed, true);
      assert.equal(mock.createCalls, callsBefore + 1, 'timeout retry must not create another Razorpay order');

      const reconciled = await latestAttempt(order.id);
      assert.equal(reconciled.status, 'PENDING');
      assert.equal(reconciled.razorpay_order_id, retried.json.checkout.razorpayOrderId);
      assert.equal(mock.orders.get(reconciled.razorpay_order_id)?.receipt, receipt);
      assert.equal(await attemptCount(order.id), 1);
    });

    // =====================================================================
    // 10. Test/live credential isolation
    // =====================================================================
    await runCase('10. Test/live Razorpay credential isolation is strict', async () => {
      assert.throws(
        () => resolveRazorpayCredentials({ razorpayMode: 'test', razorpayKeyId: 'rzp_live_ABC123', razorpayKeySecret: 's' }),
        (err: any) => err instanceof RazorpayProviderError && err.code === 'PROVIDER_ENVIRONMENT_MISMATCH'
      );
      assert.throws(
        () => resolveRazorpayCredentials({ razorpayMode: 'live', razorpayKeyId: 'rzp_test_ABC123', razorpayKeySecret: 's' }),
        (err: any) => err instanceof RazorpayProviderError && err.code === 'PROVIDER_ENVIRONMENT_MISMATCH'
      );

      const { buyer, order } = await preparePayableOrder('env-mismatch');
      const before = await attemptCount(order.id);
      await assert.rejects(
        () =>
          createOrderPaymentAttempt(
            merchPool,
            { razorpayMode: 'test', razorpayKeyId: 'rzp_live_ABC123', razorpayKeySecret: 's' },
            mock,
            { buyerId: buyer.id, orderId: order.id, idempotencyKey: null }
          ),
        (err: any) =>
          err instanceof OrderPaymentDomainError &&
          err.status === 503 &&
          err.code === 'PROVIDER_ENVIRONMENT_MISMATCH'
      );
      assert.equal(await attemptCount(order.id), before, 'no attempt persisted under mismatched env');
    });

    // =====================================================================
    // 11. Checkout signature verification valid/invalid
    // =====================================================================
    await runCase('11. Checkout signature is verified server-side before completion', async () => {
      const { buyer, order } = await preparePayableOrder('signature');
      const created = await createPayment(order.id, buyer.tok);
      assert.equal(created.statusCode, 201, JSON.stringify(created.json));
      const rzpOrderId = created.json.checkout.razorpayOrderId;
      const payment = mock.addPayment({ orderId: rzpOrderId, amount: TOTAL_MINOR });
      const fetchesBefore = mock.fetchPaymentCalls;

      const invalid = await verifyPayment(order.id, buyer.tok, {
        razorpayOrderId: rzpOrderId,
        razorpayPaymentId: payment.id,
        signature: 'a'.repeat(64)
      });
      assert.equal(invalid.statusCode, 400, JSON.stringify(invalid.json));
      assert.equal(invalid.json.code, 'INVALID_PAYMENT_SIGNATURE');
      assert.equal(mock.fetchPaymentCalls, fetchesBefore, 'provider not consulted for a forged signature');
      const forgedAttempt = await latestAttempt(order.id);
      assert.equal(forgedAttempt.status, 'PENDING');
      assert.equal(forgedAttempt.checkout_signature_verified, false, 'forged signature is never recorded as verified');
      assert.equal((await merchPool.query(`SELECT payment_status FROM buyer_orders WHERE id=$1`, [order.id])).rows[0].payment_status, 'PENDING');

      const valid = await verifyPayment(order.id, buyer.tok, {
        razorpayOrderId: rzpOrderId,
        razorpayPaymentId: payment.id
      });
      assert.equal(valid.statusCode, 200, JSON.stringify(valid.json));
      assert.equal(valid.json.order.paymentStatus, 'COMPLETED');
      assert.equal(valid.json.alreadyCompleted, false);
      const capturedAttempt = await latestAttempt(order.id);
      assert.equal(capturedAttempt.status, 'CAPTURED');
      assert.equal(capturedAttempt.checkout_signature_verified, true, 'verified signature is persisted');
      assert.ok(capturedAttempt.checkout_signature_verified_at, 'verification timestamp persisted');
    });

    // =====================================================================
    // 12. Client-supplied Razorpay order id cannot be trusted
    // =====================================================================
    await runCase('12. Client-supplied Razorpay order ID mismatch is rejected', async () => {
      const first = await preparePayableOrder('order-id-a');
      const second = await preparePayableOrder('order-id-b');
      const a = await createPayment(first.order.id, first.buyer.tok);
      const b = await createPayment(second.order.id, second.buyer.tok);
      assert.equal(a.statusCode, 201);
      assert.equal(b.statusCode, 201);

      // Use the other order's genuine provider order id against this order.
      const mismatch = await verifyPayment(first.order.id, first.buyer.tok, {
        razorpayOrderId: b.json.checkout.razorpayOrderId,
        razorpayPaymentId: 'pay_mock_mismatch'
      });
      assert.equal(mismatch.statusCode, 404, JSON.stringify(mismatch.json));
      assert.equal(mismatch.json.code, 'PAYMENT_ATTEMPT_NOT_FOUND');
      assert.equal((await latestAttempt(first.order.id)).status, 'PENDING');
      assert.equal((await latestAttempt(second.order.id)).status, 'PENDING');
    });

    // =====================================================================
    // 13. Wrong amount / currency is never accepted
    // =====================================================================
    await runCase('13. Wrong provider amount or currency never completes payment', async () => {
      const amountCase = await preparePayableOrder('wrong-amount');
      const created = await createPayment(amountCase.order.id, amountCase.buyer.tok);
      const wrongAmount = mock.addPayment({ orderId: created.json.checkout.razorpayOrderId, amount: TOTAL_MINOR - 1 });
      const amountRes = await verifyPayment(amountCase.order.id, amountCase.buyer.tok, {
        razorpayOrderId: created.json.checkout.razorpayOrderId,
        razorpayPaymentId: wrongAmount.id
      });
      assert.equal(amountRes.statusCode, 422, JSON.stringify(amountRes.json));
      assert.equal(amountRes.json.code, 'PAYMENT_PROVIDER_MISMATCH');
      assert.equal((await latestAttempt(amountCase.order.id)).status, 'RECONCILIATION_REQUIRED');
      let orderRow = await merchPool.query(`SELECT payment_status FROM buyer_orders WHERE id=$1`, [amountCase.order.id]);
      assert.equal(orderRow.rows[0].payment_status, 'PENDING');

      const currencyCase = await preparePayableOrder('wrong-currency');
      const created2 = await createPayment(currencyCase.order.id, currencyCase.buyer.tok);
      const wrongCurrency = mock.addPayment({
        orderId: created2.json.checkout.razorpayOrderId,
        amount: TOTAL_MINOR,
        currency: 'USD'
      });
      const currencyRes = await verifyPayment(currencyCase.order.id, currencyCase.buyer.tok, {
        razorpayOrderId: created2.json.checkout.razorpayOrderId,
        razorpayPaymentId: wrongCurrency.id
      });
      assert.equal(currencyRes.statusCode, 422, JSON.stringify(currencyRes.json));
      assert.equal(currencyRes.json.code, 'PAYMENT_PROVIDER_MISMATCH');
      orderRow = await merchPool.query(`SELECT payment_status FROM buyer_orders WHERE id=$1`, [currencyCase.order.id]);
      assert.equal(orderRow.rows[0].payment_status, 'PENDING');
    });

    // =====================================================================
    // 14. Authorized-but-not-captured is handled honestly
    // =====================================================================
    await runCase('14. Authorized payment is not treated as captured', async () => {
      const { buyer, order } = await preparePayableOrder('authorized');
      const created = await createPayment(order.id, buyer.tok);
      const rzpOrderId = created.json.checkout.razorpayOrderId;
      const authorized = mock.addPayment({ orderId: rzpOrderId, amount: TOTAL_MINOR, status: 'authorized' });

      const res = await verifyPayment(order.id, buyer.tok, {
        razorpayOrderId: rzpOrderId,
        razorpayPaymentId: authorized.id
      });
      assert.equal(res.statusCode, 409, JSON.stringify(res.json));
      assert.equal(res.json.code, 'PAYMENT_NOT_CAPTURED');
      const attempt = await latestAttempt(order.id);
      assert.equal(attempt.status, 'AUTHORIZED');
      assert.equal(attempt.captured_at, null);
      const orderRow = await merchPool.query(`SELECT payment_status, payment_captured_at FROM buyer_orders WHERE id=$1`, [order.id]);
      assert.equal(orderRow.rows[0].payment_status, 'PENDING');
      assert.equal(orderRow.rows[0].payment_captured_at, null);

      // Provider-confirmed captured webhook completes it.
      mock.payments.set(authorized.id, { ...authorized, status: 'captured', captured: true });
      const hook = await postPaymentWebhook({
        body: paymentEvent({
          event: 'payment.captured',
          orderId: rzpOrderId,
          paymentId: authorized.id,
          status: 'captured',
          createdAt: Math.floor(Date.now() / 1000)
        })
      });
      assert.equal(hook.statusCode, 200);
      await drainPaymentWorker();
      const finalAttempt = await latestAttempt(order.id);
      assert.equal(finalAttempt.status, 'CAPTURED');
      const finalOrder = await merchPool.query(`SELECT payment_status, payment_captured_at FROM buyer_orders WHERE id=$1`, [order.id]);
      assert.equal(finalOrder.rows[0].payment_status, 'COMPLETED');
      assert.ok(finalOrder.rows[0].payment_captured_at);
    });

    // =====================================================================
    // 15. Captured payment completion + persistence across refresh
    // =====================================================================
    await runCase('15. Captured payment completes order and persists after refresh', async () => {
      const { buyer, order } = await preparePayableOrder('capture');
      const created = await createPayment(order.id, buyer.tok);
      const payment = mock.addPayment({ orderId: created.json.checkout.razorpayOrderId, amount: TOTAL_MINOR });
      const res = await verifyPayment(order.id, buyer.tok, {
        razorpayOrderId: created.json.checkout.razorpayOrderId,
        razorpayPaymentId: payment.id
      });
      assert.equal(res.statusCode, 200, JSON.stringify(res.json));

      // Fresh authoritative reads simulate a browser refresh.
      const refreshedOrder = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/orders/${order.id}`,
        headers: AUTH(buyer.tok)
      });
      assert.equal(refreshedOrder.json.order.paymentStatus, 'COMPLETED');
      const refreshedPayment = await getPaymentStatus(order.id, buyer.tok);
      assert.equal(refreshedPayment.json.payment.paymentStatus, 'COMPLETED');
      assert.equal(refreshedPayment.json.payment.canPay, false, 'paid orders cannot pay again');
      assert.equal(refreshedPayment.json.payment.latestAttempt.status, 'CAPTURED');
      assert.equal(refreshedPayment.json.payment.resumeCheckout, null);

      const replayVerify = await verifyPayment(order.id, buyer.tok, {
        razorpayOrderId: created.json.checkout.razorpayOrderId,
        razorpayPaymentId: payment.id
      });
      assert.equal(replayVerify.statusCode, 200);
      assert.equal(replayVerify.json.alreadyCompleted, true);
    });

    // =====================================================================
    // 16. Webhook security: raw body, signature, event id, event secret isolation
    // =====================================================================
    await runCase('16. Payment webhook verifies raw body, signature, event id and secret', async () => {
      const { buyer, order } = await preparePayableOrder('webhook-security');
      const created = await createPayment(order.id, buyer.tok);
      const body = paymentEvent({
        event: 'payment.captured',
        orderId: created.json.checkout.razorpayOrderId,
        paymentId: 'pay_mock_whsec',
        createdAt: Math.floor(Date.now() / 1000)
      });
      mock.addPaymentWithId('pay_mock_whsec', { orderId: created.json.checkout.razorpayOrderId, amount: TOTAL_MINOR });

      const badSig = await postPaymentWebhook({ body, signatureOverride: 'f'.repeat(64) });
      assert.equal(badSig.statusCode, 400);
      assert.equal(badSig.json.code, 'INVALID_WEBHOOK_SIGNATURE');

      const missingSig = await postPaymentWebhook({ body, signatureOverride: '' });
      assert.equal(missingSig.statusCode, 400);

      // A genuine signature over different bytes must not validate a tampered payload.
      const original = Buffer.from(JSON.stringify(body), 'utf8');
      const tampered = Buffer.from(JSON.stringify({ ...body, event: 'payment.captured', injected: true }), 'utf8');
      const tamperedRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: '/api/v1/webhooks/razorpay/payments',
        headers: {
          'Content-Type': 'application/json',
          'X-Razorpay-Signature': signHmac(original, paymentWebhookSecret),
          'X-Razorpay-Event-Id': `evt_tamper_${runId}`
        },
        rawBody: tampered
      });
      assert.equal(tamperedRes.statusCode, 400);

      const missingEventId = await postPaymentWebhook({ body, omitEventId: true });
      assert.equal(missingEventId.statusCode, 400);
      assert.equal(missingEventId.json.code, 'MISSING_EVENT_ID');

      // Subscription webhook secret must never authorize a payment event.
      const wrongSecret = await postPaymentWebhook({ body, secret: subscriptionWebhookSecret });
      assert.equal(wrongSecret.statusCode, 400);
      assert.equal(wrongSecret.json.code, 'INVALID_WEBHOOK_SIGNATURE');

      const malformed = await postPaymentWebhook({
        body: null,
        rawBodyOverride: Buffer.from('{"event":', 'utf8')
      });
      assert.equal(malformed.statusCode, 400);

      const valid = await postPaymentWebhook({ body, eventId: `evt_valid_${runId}` });
      assert.equal(valid.statusCode, 200, JSON.stringify(valid.json));
      assert.equal(valid.json.code, 'WEBHOOK_ACCEPTED');

      const stored = await merchPool.query(
        `SELECT provider_env, signature_verified, processing_status FROM order_payment_webhook_events WHERE razorpay_event_id=$1`,
        [`evt_valid_${runId}`]
      );
      assert.equal(stored.rows.length, 1);
      assert.equal(stored.rows[0].provider_env, 'test');
      assert.equal(stored.rows[0].signature_verified, true);
    });

    // =====================================================================
    // 17. Duplicate webhook event delivery
    // =====================================================================
    await runCase('17. Duplicate webhook delivery is deduplicated', async () => {
      const { buyer, order } = await preparePayableOrder('duplicate-webhook');
      const created = await createPayment(order.id, buyer.tok);
      const payment = mock.addPayment({ orderId: created.json.checkout.razorpayOrderId, amount: TOTAL_MINOR });
      const eventId = `evt_dup_${runId}`;
      const body = paymentEvent({
        event: 'payment.captured',
        orderId: created.json.checkout.razorpayOrderId,
        paymentId: payment.id,
        createdAt: Math.floor(Date.now() / 1000)
      });

      const first = await postPaymentWebhook({ body, eventId });
      const second = await postPaymentWebhook({ body, eventId });
      assert.equal(first.statusCode, 200);
      assert.equal(second.statusCode, 200);
      assert.equal(second.json.duplicate, true);
      assert.equal(second.json.code, 'DUPLICATE_EVENT_ACKNOWLEDGED');

      const inbox = await merchPool.query(
        `SELECT COUNT(*)::int AS n FROM order_payment_webhook_events WHERE razorpay_event_id=$1`,
        [eventId]
      );
      assert.equal(Number(inbox.rows[0].n), 1, 'one durable inbox row per event id');

      await drainPaymentWorker();
      await drainPaymentWorker();
      const attempt = await latestAttempt(order.id);
      assert.equal(attempt.status, 'CAPTURED');
      const orderRow = await merchPool.query(`SELECT payment_status FROM buyer_orders WHERE id=$1`, [order.id]);
      assert.equal(orderRow.rows[0].payment_status, 'COMPLETED');
    });

    // =====================================================================
    // 18. Concurrent webhook delivery converges to one capture
    // =====================================================================
    await runCase('18. Concurrent webhook deliveries converge idempotently', async () => {
      const { buyer, order } = await preparePayableOrder('concurrent-webhook');
      const created = await createPayment(order.id, buyer.tok);
      const payment = mock.addPayment({ orderId: created.json.checkout.razorpayOrderId, amount: TOTAL_MINOR });
      const now = Math.floor(Date.now() / 1000);
      const posts = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          postPaymentWebhook({
            body: paymentEvent({
              event: 'payment.captured',
              orderId: created.json.checkout.razorpayOrderId,
              paymentId: payment.id,
              createdAt: now + i
            }),
            eventId: `evt_concurrent_${runId}_${i}`
          })
        )
      );
      assert.ok(posts.every((p) => p.statusCode === 200), 'all signed deliveries persisted');

      await drainPaymentWorker();
      const attempt = await latestAttempt(order.id);
      assert.equal(attempt.status, 'CAPTURED');
      assert.equal(attempt.razorpay_payment_id, payment.id);
      const captured = await merchPool.query(
        `SELECT COUNT(*)::int AS n FROM order_payment_attempts WHERE order_id=$1 AND status='CAPTURED'`,
        [order.id]
      );
      assert.equal(Number(captured.rows[0].n), 1, 'exactly one captured attempt');

      const outboxRows = await merchPool.query(
        `SELECT recipient_role, COUNT(*)::int AS n FROM owner_notification_events
         WHERE event_type='ORDER_PAYMENT_CAPTURED' AND payload->>'orderId'=$1
         GROUP BY recipient_role ORDER BY recipient_role`,
        [order.id]
      );
      assert.deepEqual(outboxRows.rows, [
        { recipient_role: 'BUYER', n: 1 },
        { recipient_role: 'OWNER', n: 1 }
      ], 'buyer and seller-owner capture notifications queued exactly once');
    });

    // =====================================================================
    // 19. Out-of-order events never regress CAPTURED -> FAILED/AUTHORIZED
    // =====================================================================
    await runCase('19. Out-of-order events never regress a captured payment', async () => {
      const { buyer, order } = await preparePayableOrder('out-of-order');
      const created = await createPayment(order.id, buyer.tok);
      const rzpOrderId = created.json.checkout.razorpayOrderId;
      const payment = mock.addPayment({ orderId: rzpOrderId, amount: TOTAL_MINOR });
      const base = Math.floor(Date.now() / 1000);

      const captured = await postPaymentWebhook({
        body: paymentEvent({
          event: 'payment.captured',
          orderId: rzpOrderId,
          paymentId: payment.id,
          createdAt: base + 100
        }),
        eventId: `evt_ooo_capture_${runId}`
      });
      assert.equal(captured.statusCode, 200);
      await drainPaymentWorker();
      assert.equal((await latestAttempt(order.id)).status, 'CAPTURED');

      // Older authorized + failed events arrive late.
      await postPaymentWebhook({
        body: paymentEvent({
          event: 'payment.authorized',
          orderId: rzpOrderId,
          paymentId: payment.id,
          status: 'authorized',
          createdAt: base + 50
        }),
        eventId: `evt_ooo_auth_${runId}`
      });
      await postPaymentWebhook({
        body: paymentEvent({
          event: 'payment.failed',
          orderId: rzpOrderId,
          paymentId: 'pay_mock_older_failed',
          status: 'failed',
          createdAt: base + 40,
          errorCode: 'BAD_REQUEST_ERROR',
          errorDescription: 'old failed intent'
        }),
        eventId: `evt_ooo_failed_${runId}`
      });
      await drainPaymentWorker();

      const attempt = await latestAttempt(order.id);
      assert.equal(attempt.status, 'CAPTURED', 'captured never regressed by older events');
      assert.equal(attempt.razorpay_payment_id, payment.id);
      const orderRow = await merchPool.query(`SELECT payment_status FROM buyer_orders WHERE id=$1`, [order.id]);
      assert.equal(orderRow.rows[0].payment_status, 'COMPLETED');
    });

    // =====================================================================
    // 20. Worker crash/retry and expired lease recovery
    // =====================================================================
    await runCase('20. Webhook worker crash/retry and expired lease recovery', async () => {
      const crashCase = await preparePayableOrder('worker-crash');
      const created = await createPayment(crashCase.order.id, crashCase.buyer.tok);
      const rzpOrderId = created.json.checkout.razorpayOrderId;
      const payment = mock.addPayment({ orderId: rzpOrderId, amount: TOTAL_MINOR });
      const ingest = await postPaymentWebhook({
        body: paymentEvent({
          event: 'payment.captured',
          orderId: rzpOrderId,
          paymentId: payment.id,
          createdAt: Math.floor(Date.now() / 1000)
        }),
        eventId: `evt_crash_${runId}`
      });
      assert.equal(ingest.statusCode, 200);

      const row = await merchPool.query(
        `SELECT id FROM order_payment_webhook_events WHERE razorpay_event_id=$1`,
        [`evt_crash_${runId}`]
      );
      const webhookId = String(row.rows[0].id);
      let injected = false;
      const crashBatch = await processOrderPaymentWebhookBatch(merchPool, {
        workerId: `p24b-crash-worker-${runId}`,
        batchSize: 50,
        injectFailureOnce: async (id) => {
          if (!injected && id === webhookId) {
            injected = true;
            throw new Error('simulated worker crash mid-processing');
          }
        }
      });
      assert.equal(crashBatch.retryingCount, 1, `crash -> RETRYING (${JSON.stringify(crashBatch)})`);
      const retryRow = await merchPool.query(
        `SELECT processing_status, last_error FROM order_payment_webhook_events WHERE id=$1`,
        [webhookId]
      );
      assert.equal(retryRow.rows[0].processing_status, 'RETRYING');
      assert.ok(String(retryRow.rows[0].last_error).includes('simulated worker crash'));
      assert.equal((await latestAttempt(crashCase.order.id)).status, 'PENDING', 'crash rolled back business effects');

      // Retry after backoff becomes due.
      await merchPool.query(
        `UPDATE order_payment_webhook_events SET next_attempt_at = CURRENT_TIMESTAMP WHERE id=$1`,
        [webhookId]
      );
      await drainPaymentWorker();
      const recovered = await merchPool.query(
        `SELECT processing_status FROM order_payment_webhook_events WHERE id=$1`,
        [webhookId]
      );
      assert.equal(recovered.rows[0].processing_status, 'PROCESSED');
      assert.equal((await latestAttempt(crashCase.order.id)).status, 'CAPTURED');

      // Expired worker lease is reclaimable by another worker.
      const leaseCase = await preparePayableOrder('worker-lease');
      const created2 = await createPayment(leaseCase.order.id, leaseCase.buyer.tok);
      const payment2 = mock.addPayment({ orderId: created2.json.checkout.razorpayOrderId, amount: TOTAL_MINOR });
      await postPaymentWebhook({
        body: paymentEvent({
          event: 'payment.captured',
          orderId: created2.json.checkout.razorpayOrderId,
          paymentId: payment2.id,
          createdAt: Math.floor(Date.now() / 1000)
        }),
        eventId: `evt_lease_${runId}`
      });
      await merchPool.query(
        `UPDATE order_payment_webhook_events
         SET processing_status='PROCESSING',
             locked_by='dead-worker',
             lease_expires_at=CURRENT_TIMESTAMP - INTERVAL '1 minute',
             processing_attempts=1
         WHERE razorpay_event_id=$1`,
        [`evt_lease_${runId}`]
      );
      const leaseBatch = await processOrderPaymentWebhookBatch(merchPool, {
        workerId: `p24b-lease-worker-${runId}`,
        batchSize: 50,
        leaseDurationMs: 30000
      });
      assert.ok(leaseBatch.claimedCount >= 1, 'expired lease reclaimed');
      const reclaimed = await merchPool.query(
        `SELECT processing_status, locked_by FROM order_payment_webhook_events WHERE razorpay_event_id=$1`,
        [`evt_lease_${runId}`]
      );
      assert.equal(reclaimed.rows[0].processing_status, 'PROCESSED');
      assert.equal(reclaimed.rows[0].locked_by, null);
      assert.equal((await latestAttempt(leaseCase.order.id)).status, 'CAPTURED');
    });

    // =====================================================================
    // 21. Attempt failure, retry, and no inventory release
    // =====================================================================
    await runCase('21. Failed attempt can be retried without releasing reservations', async () => {
      const { buyer, order } = await preparePayableOrder('retry');
      const first = await createPayment(order.id, buyer.tok, `retry-key-${runId}`);
      assert.equal(first.statusCode, 201, JSON.stringify(first.json));

      const beforeInv = await merchPool.query(
        `SELECT reserved_quantity, available_quantity FROM store_listing_inventory WHERE listing_id=$1`,
        [listingId]
      );
      const failure = await postPaymentWebhook({
        body: paymentEvent({
          event: 'payment.failed',
          orderId: first.json.checkout.razorpayOrderId,
          paymentId: 'pay_mock_failed_1',
          status: 'failed',
          createdAt: Math.floor(Date.now() / 1000),
          errorCode: 'BAD_REQUEST_ERROR',
          errorDescription: 'Insufficient funds'
        }),
        eventId: `evt_failed_${runId}`
      });
      assert.equal(failure.statusCode, 200);
      await drainPaymentWorker();

      const failedAttempt = await latestAttempt(order.id);
      assert.equal(failedAttempt.status, 'FAILED');
      assert.equal(failedAttempt.failure_code, 'BAD_REQUEST_ERROR');
      const orderRow = await merchPool.query(`SELECT status, payment_status FROM buyer_orders WHERE id=$1`, [order.id]);
      assert.equal(orderRow.rows[0].payment_status, 'PENDING', 'a failed attempt is not proof of order failure');
      assert.equal(orderRow.rows[0].status, 'ACCEPTED');

      const reservations = await merchPool.query(
        `SELECT status, reserved_qty FROM order_reservations WHERE order_id=$1`,
        [order.id]
      );
      assert.equal(reservations.rows.length, 1);
      assert.equal(reservations.rows[0].status, 'RESERVED', 'reservation NOT released on payment failure');
      const releaseEvents = await merchPool.query(
        `SELECT COUNT(*)::int AS n FROM reservation_events WHERE order_id=$1 AND event_type='ORDER_RELEASE'`,
        [order.id]
      );
      assert.equal(Number(releaseEvents.rows[0].n), 0, 'no inventory release event');
      const afterInv = await merchPool.query(
        `SELECT reserved_quantity, available_quantity FROM store_listing_inventory WHERE listing_id=$1`,
        [listingId]
      );
      assert.deepEqual(afterInv.rows[0], beforeInv.rows[0], 'inventory untouched by payment failure');

      // New attempt (new provider order) and successful capture.
      const second = await createPayment(order.id, buyer.tok, `retry-key-2-${runId}`);
      assert.equal(second.statusCode, 201, JSON.stringify(second.json));
      assert.notEqual(second.json.checkout.razorpayOrderId, first.json.checkout.razorpayOrderId);
      const attempts = await merchPool.query(
        `SELECT status, attempt_number, razorpay_order_id FROM order_payment_attempts WHERE order_id=$1 ORDER BY attempt_number`,
        [order.id]
      );
      assert.equal(attempts.rows.length, 2, 'history preserves all attempts');
      assert.equal(Number(attempts.rows[1].attempt_number), 2);

      const payment = mock.addPayment({ orderId: second.json.checkout.razorpayOrderId, amount: TOTAL_MINOR });
      const verified = await verifyPayment(order.id, buyer.tok, {
        razorpayOrderId: second.json.checkout.razorpayOrderId,
        razorpayPaymentId: payment.id
      });
      assert.equal(verified.statusCode, 200, JSON.stringify(verified.json));
      assert.equal(verified.json.order.paymentStatus, 'COMPLETED');

      // Delivering duplicate failure event later must not regress the capture or duplicate notifications.
      await postPaymentWebhook({
        body: paymentEvent({
          event: 'payment.failed',
          orderId: first.json.checkout.razorpayOrderId,
          paymentId: 'pay_mock_failed_1',
          status: 'failed',
          createdAt: Math.floor(Date.now() / 1000) + 10,
          errorCode: 'BAD_REQUEST_ERROR',
          errorDescription: 'Insufficient funds'
        }),
        eventId: `evt_failed_after_capture_${runId}`
      });
      await drainPaymentWorker();
      const capturedRow = await merchPool.query(
        `SELECT status FROM order_payment_attempts WHERE order_id=$1 AND status='CAPTURED'`,
        [order.id]
      );
      assert.equal(capturedRow.rows.length, 1);
      const stillCompleted = await merchPool.query(`SELECT payment_status FROM buyer_orders WHERE id=$1`, [order.id]);
      assert.equal(stillCompleted.rows[0].payment_status, 'COMPLETED');
    });

    // =====================================================================
    // 22. Duplicate capture reconciliation (same provider order + order level)
    // =====================================================================
    await runCase('22. Duplicate captures become reconciliation exceptions, not silent successes', async () => {
      const { buyer, order } = await preparePayableOrder('duplicate-capture');
      const first = await createPayment(order.id, buyer.tok, `dc-first-${runId}`);
      const rzpA = first.json.checkout.razorpayOrderId;

      // Fail attempt A so a second attempt (new provider order) becomes possible.
      await postPaymentWebhook({
        body: paymentEvent({
          event: 'payment.failed',
          orderId: rzpA,
          paymentId: 'pay_mock_dc_fail',
          status: 'failed',
          createdAt: Math.floor(Date.now() / 1000),
          errorCode: 'PAYMENT_DECLINED',
          errorDescription: 'declined'
        }),
        eventId: `evt_dc_fail_${runId}`
      });
      await drainPaymentWorker();
      assert.equal((await latestAttempt(order.id)).status, 'FAILED');

      const second = await createPayment(order.id, buyer.tok, `dc-second-${runId}`);
      assert.equal(second.statusCode, 201, JSON.stringify(second.json));
      const rzpB = second.json.checkout.razorpayOrderId;
      const payA = mock.addPaymentWithId('pay_mock_dc_a', { orderId: rzpA, amount: TOTAL_MINOR });
      const payB = mock.addPaymentWithId('pay_mock_dc_b', { orderId: rzpB, amount: TOTAL_MINOR });

      // Capture attempt A (was FAILED, now legitimately provider-captured).
      await postPaymentWebhook({
        body: paymentEvent({
          event: 'payment.captured',
          orderId: rzpA,
          paymentId: payA.id,
          createdAt: Math.floor(Date.now() / 1000) + 1
        }),
        eventId: `evt_dc_capture_a_${runId}`
      });
      await drainPaymentWorker();
      let captured = await merchPool.query(
        `SELECT razorpay_payment_id FROM order_payment_attempts WHERE order_id=$1 AND status='CAPTURED'`,
        [order.id]
      );
      assert.equal(captured.rows.length, 1);
      assert.equal(captured.rows[0].razorpay_payment_id, payA.id);

      // Duplicate capture for the same provider order with another payment id.
      const dupSameOrder = await postPaymentWebhook({
        body: paymentEvent({
          event: 'payment.captured',
          orderId: rzpA,
          paymentId: 'pay_mock_dc_a_dup',
          createdAt: Math.floor(Date.now() / 1000) + 2
        }),
        eventId: `evt_dc_capture_dup_${runId}`
      });
      assert.equal(dupSameOrder.statusCode, 200);

      // Capture for a second attempt after the order is already paid.
      const dupOtherAttempt = await postPaymentWebhook({
        body: paymentEvent({
          event: 'payment.captured',
          orderId: rzpB,
          paymentId: payB.id,
          createdAt: Math.floor(Date.now() / 1000) + 3
        }),
        eventId: `evt_dc_capture_b_${runId}`
      });
      assert.equal(dupOtherAttempt.statusCode, 200);
      const batch = await drainPaymentWorker();
      assert.ok(batch.reconciliationExceptionCount >= 1, `reconciliation exception recorded (${JSON.stringify(batch)})`);

      captured = await merchPool.query(
        `SELECT razorpay_payment_id FROM order_payment_attempts WHERE order_id=$1 AND status='CAPTURED'`,
        [order.id]
      );
      assert.equal(captured.rows.length, 1, 'never two captured payments for one order');
      assert.equal(captured.rows[0].razorpay_payment_id, payA.id);
      const recon = await merchPool.query(
        `SELECT status, failure_code FROM order_payment_attempts WHERE order_id=$1 AND razorpay_order_id=$2`,
        [order.id, rzpB]
      );
      assert.equal(recon.rows[0].status, 'RECONCILIATION_REQUIRED');
      assert.equal(recon.rows[0].failure_code, 'ORDER_ALREADY_CAPTURED_BY_ANOTHER_PAYMENT');
      const orderRow = await merchPool.query(`SELECT payment_status FROM buyer_orders WHERE id=$1`, [order.id]);
      assert.equal(orderRow.rows[0].payment_status, 'COMPLETED');
      const otherCaptured = await merchPool.query(
        `SELECT COUNT(*)::int AS n FROM order_payment_attempts WHERE order_id=$1 AND status='CAPTURED'`,
        [order.id]
      );
      assert.equal(Number(otherCaptured.rows[0].n), 1);
    });

    // =====================================================================
    // 23. Unknown / orphaned / malformed provider events are contained
    // =====================================================================
    await runCase('23. Unknown and orphaned events are contained without corrupting orders', async () => {
      const unknown = await postPaymentWebhook({
        body: paymentEvent({
          event: 'payment.unknown_future_event',
          orderId: 'order_does_not_exist',
          createdAt: Math.floor(Date.now() / 1000)
        }),
        eventId: `evt_unknown_${runId}`
      });
      assert.equal(unknown.statusCode, 200);
      const orphan = await postPaymentWebhook({
        body: paymentEvent({
          event: 'payment.captured',
          orderId: 'order_orphaned_not_local',
          paymentId: 'pay_mock_orphan',
          createdAt: Math.floor(Date.now() / 1000)
        }),
        eventId: `evt_orphan_${runId}`
      });
      assert.equal(orphan.statusCode, 200);
      const batch = await drainPaymentWorker();
      assert.ok(batch.ignoredUnknownCount >= 2, `unknown/orphaned events ignored (${JSON.stringify(batch)})`);

      const orphanRow = await merchPool.query(
        `SELECT processing_status FROM order_payment_webhook_events WHERE razorpay_event_id=$1`,
        [`evt_orphan_${runId}`]
      );
      assert.equal(orphanRow.rows[0].processing_status, 'IGNORED_UNKNOWN');
    });

    // =====================================================================
    // 24. Webhook amount mismatch becomes a reconciliation exception
    // =====================================================================
    await runCase('24. Webhook amount mismatch never completes the order', async () => {
      const { buyer, order } = await preparePayableOrder('webhook-amount');
      const created = await createPayment(order.id, buyer.tok);
      await postPaymentWebhook({
        body: paymentEvent({
          event: 'payment.captured',
          orderId: created.json.checkout.razorpayOrderId,
          paymentId: 'pay_mock_wh_amount',
          amount: TOTAL_MINOR - 500,
          createdAt: Math.floor(Date.now() / 1000)
        }),
        eventId: `evt_wh_amount_${runId}`
      });
      const batch = await drainPaymentWorker();
      assert.ok(batch.reconciliationExceptionCount >= 1);
      const attempt = await latestAttempt(order.id);
      assert.equal(attempt.status, 'RECONCILIATION_REQUIRED');
      assert.equal(attempt.failure_code, 'PROVIDER_AMOUNT_MISMATCH');
      const orderRow = await merchPool.query(`SELECT payment_status FROM buyer_orders WHERE id=$1`, [order.id]);
      assert.equal(orderRow.rows[0].payment_status, 'PENDING');
    });

    // =====================================================================
    // 25. Notification deduplication through the transactional outbox
    // =====================================================================
    await runCase('25. Capture notifications are delivered once per recipient', async () => {
      const { buyer, order } = await preparePayableOrder('notifications');
      const created = await createPayment(order.id, buyer.tok);
      const payment = mock.addPayment({ orderId: created.json.checkout.razorpayOrderId, amount: TOTAL_MINOR });
      const now = Math.floor(Date.now() / 1000);
      for (let i = 0; i < 3; i++) {
        await postPaymentWebhook({
          body: paymentEvent({
            event: 'payment.captured',
            orderId: created.json.checkout.razorpayOrderId,
            paymentId: payment.id,
            createdAt: now + i
          }),
          eventId: `evt_notif_${runId}_${i}`
        });
      }
      await drainPaymentWorker();
      const captureAttempt = await latestAttempt(order.id);
      assert.equal(captureAttempt.status, 'CAPTURED', 'notification case captured');
      await deliverOutbox();

      const buyerNotifs = await merchPool.query(
        `SELECT COUNT(*)::int AS n FROM buyer_notifications WHERE order_id=$1 AND event_type='ORDER_PAYMENT_CAPTURED'`,
        [order.id]
      );
      assert.equal(Number(buyerNotifs.rows[0].n), 1, 'exactly one buyer capture notification');

      const ownerNotifs = await merchPool.query(
        `SELECT COUNT(*)::int AS n, MIN(n.title) AS title, MIN(n.message) AS message
         FROM owner_notifications n
         JOIN owner_notification_events e ON e.id = n.outbox_event_id
         WHERE n.merchant_id=$1 AND n.event_type='ORDER_PAYMENT_CAPTURED' AND e.payload->>'orderId'=$2`,
        [storeId, order.id]
      );
      assert.equal(Number(ownerNotifs.rows[0].n), 1, 'exactly one seller-owner capture notification');
      assert.ok(
        /Payment Received/i.test(String(ownerNotifs.rows[0].title)) &&
          /prepare the order/i.test(String(ownerNotifs.rows[0].message)),
        `owner copy differs from buyer copy (title: ${String(ownerNotifs.rows[0].title)}, message: ${String(ownerNotifs.rows[0].message)})`
      );

      // Re-running workers never duplicates delivered notifications.
      await drainPaymentWorker();
      await deliverOutbox();
      const buyerNotifsAgain = await merchPool.query(
        `SELECT COUNT(*)::int AS n FROM buyer_notifications WHERE order_id=$1 AND event_type='ORDER_PAYMENT_CAPTURED'`,
        [order.id]
      );
      assert.equal(Number(buyerNotifsAgain.rows[0].n), 1);
    });

    // =====================================================================
    // 26. Missing provider credentials -> 503 PROVIDER_NOT_CONFIGURED
    // =====================================================================
    await runCase('26. Missing provider credentials return 503 PROVIDER_NOT_CONFIGURED', async () => {
      const { buyer, order } = await preparePayableOrder('missing-creds');
      const before = await attemptCount(order.id);
      await assert.rejects(
        () =>
          createOrderPaymentAttempt(
            merchPool,
            { razorpayMode: 'test', razorpayKeyId: undefined, razorpayKeySecret: undefined },
            mock,
            { buyerId: buyer.id, orderId: order.id, idempotencyKey: null }
          ),
        (err: any) =>
          err instanceof OrderPaymentDomainError &&
          err.status === 503 &&
          err.code === 'PROVIDER_NOT_CONFIGURED'
      );
      assert.equal(await attemptCount(order.id), before, 'no attempt persisted without credentials');

      // Payment status endpoint reflects the server config (this gateway has credentials) but
      // must still never leak the key secret or webhook secret.
      const status = await getPaymentStatus(order.id, buyer.tok);
      assert.equal(status.statusCode, 200);
      assert.equal(status.json.payment.providerConfigured, true);
      assert.equal(status.json.payment.razorpayKeyId, keyId);
      assert.ok(!JSON.stringify(status.json).includes(keySecret));
      assert.ok(!JSON.stringify(status.json).includes(paymentWebhookSecret));
    });

    // =====================================================================
    // 27. Subscription webhook isolation
    // =====================================================================
    await runCase('27. Subscription webhook inbox and payment inbox remain isolated', async () => {
      const { buyer, order } = await preparePayableOrder('sub-isolation');
      const created = await createPayment(order.id, buyer.tok);
      const payment = mock.addPayment({ orderId: created.json.checkout.razorpayOrderId, amount: TOTAL_MINOR });
      const eventId = `evt_isolation_${runId}`;
      const body = paymentEvent({
        event: 'payment.captured',
        orderId: created.json.checkout.razorpayOrderId,
        paymentId: payment.id,
        createdAt: Math.floor(Date.now() / 1000)
      });
      const raw = Buffer.from(JSON.stringify(body), 'utf8');

      // A payment payload delivered to the SUBSCRIPTION endpoint is stored only there.
      const toSubscriptions = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: '/api/v1/webhooks/razorpay/subscriptions',
        headers: {
          'Content-Type': 'application/json',
          'X-Razorpay-Signature': signHmac(raw, subscriptionWebhookSecret),
          'X-Razorpay-Event-Id': eventId
        },
        rawBody: raw
      });
      assert.equal(toSubscriptions.statusCode, 200, JSON.stringify(toSubscriptions.json));

      const subInbox = await merchPool.query(
        `SELECT COUNT(*)::int AS n FROM razorpay_webhook_events WHERE razorpay_event_id=$1`,
        [eventId]
      );
      assert.equal(Number(subInbox.rows[0].n), 1, 'subscription inbox stored its own event');
      const paymentInboxBefore = await merchPool.query(
        `SELECT COUNT(*)::int AS n FROM order_payment_webhook_events WHERE razorpay_event_id=$1`,
        [eventId]
      );
      assert.equal(Number(paymentInboxBefore.rows[0].n), 0, 'payment inbox untouched by subscription endpoint');

      // Payment worker ignores the subscription inbox entirely.
      const paymentBatch = await drainPaymentWorker();
      assert.equal(paymentBatch.claimedCount, 0);
      assert.equal((await latestAttempt(order.id)).status, 'PENDING');
      assert.equal(
        (await merchPool.query(`SELECT payment_status FROM buyer_orders WHERE id=$1`, [order.id])).rows[0].payment_status,
        'PENDING'
      );

      // The same event id delivered to the payment endpoint is accepted independently.
      const toPayments = await postPaymentWebhook({ body, eventId });
      assert.equal(toPayments.statusCode, 200, JSON.stringify(toPayments.json));
      assert.equal(toPayments.json.duplicate, false, 'dedupe is scoped to the payment inbox');
      await drainPaymentWorker();
      assert.equal((await latestAttempt(order.id)).status, 'CAPTURED');
      assert.equal(
        (await merchPool.query(`SELECT payment_status FROM buyer_orders WHERE id=$1`, [order.id])).rows[0].payment_status,
        'COMPLETED'
      );

      const subInboxAfter = await merchPool.query(
        `SELECT processing_status FROM razorpay_webhook_events WHERE razorpay_event_id=$1`,
        [eventId]
      );
      assert.notEqual(subInboxAfter.rows[0].processing_status, 'PROCESSED', 'payment worker never processes subscription inbox rows');
    });

    // =====================================================================
    // 28. Route-level rate limiting for payment creation
    // =====================================================================
    await runCase('28. Payment creation is rate limited', async () => {
      const { buyer, order } = await preparePayableOrder('rate-limit');
      let lastStatus = 0;
      let lastCode = '';
      for (let i = 0; i < 12; i++) {
        const res = await createPayment(order.id, buyer.tok, `rl-${runId}-${i}`);
        lastStatus = res.statusCode;
        lastCode = res.json?.code || '';
        if (res.statusCode === 429) break;
      }
      assert.equal(lastStatus, 429, `expected 429 after the window limit, got ${lastStatus}`);
      assert.equal(lastCode, 'PAYMENT_RATE_LIMITED');
      assert.equal(await attemptCount(order.id), 1, 'rate limiting never created extra attempts');
    });

    // =====================================================================
    // 29. Checkout verification and webhook capture race converge
    // =====================================================================
    await runCase('29. Checkout verification and webhook capture converge when racing', async () => {
      const { buyer, order } = await preparePayableOrder('verify-webhook-race');
      const created = await createPayment(order.id, buyer.tok);
      const payment = mock.addPayment({ orderId: created.json.checkout.razorpayOrderId, amount: TOTAL_MINOR });

      // Fire both paths concurrently: Checkout verification and a signed captured webhook.
      const verifyPromise = verifyPayment(order.id, buyer.tok, {
        razorpayOrderId: created.json.checkout.razorpayOrderId,
        razorpayPaymentId: payment.id
      });
      const hook = await postPaymentWebhook({
        body: paymentEvent({
          event: 'payment.captured',
          orderId: created.json.checkout.razorpayOrderId,
          paymentId: payment.id,
          createdAt: Math.floor(Date.now() / 1000)
        }),
        eventId: `evt_race_${runId}`
      });
      assert.equal(hook.statusCode, 200);
      const worker = await drainPaymentWorker();
      const verifyRes = await verifyPromise;
      assert.equal(verifyRes.statusCode, 200, `verification converges (got ${verifyRes.statusCode}: ${JSON.stringify(verifyRes.json)})`);

      const attempt = await latestAttempt(order.id);
      assert.equal(attempt.status, 'CAPTURED');
      assert.equal(attempt.razorpay_payment_id, payment.id);
      const capturedRows = await merchPool.query(
        `SELECT COUNT(*)::int AS n FROM order_payment_attempts WHERE order_id=$1 AND status='CAPTURED'`,
        [order.id]
      );
      assert.equal(Number(capturedRows.rows[0].n), 1, 'exactly one captured attempt');
      const orderRow = await merchPool.query(
        `SELECT payment_status, payment_captured_at FROM buyer_orders WHERE id=$1`,
        [order.id]
      );
      assert.equal(orderRow.rows[0].payment_status, 'COMPLETED');
      assert.ok(orderRow.rows[0].payment_captured_at);

      const outboxRows = await merchPool.query(
        `SELECT recipient_role, COUNT(*)::int AS n FROM owner_notification_events
         WHERE event_type='ORDER_PAYMENT_CAPTURED' AND payload->>'orderId'=$1
         GROUP BY recipient_role ORDER BY recipient_role`,
        [order.id]
      );
      assert.deepEqual(outboxRows.rows, [
        { recipient_role: 'BUYER', n: 1 },
        { recipient_role: 'OWNER', n: 1 }
      ], 'exactly one notification per recipient across both paths');
      const reservation = await merchPool.query(
        `SELECT status FROM order_reservations WHERE order_id=$1`,
        [order.id]
      );
      assert.equal(reservation.rows[0].status, 'RESERVED', 'capture does not release or consume reservations');
      assert.ok(worker.processedCount >= 0);
    });

    // =====================================================================
    // 30. payment.authorized never completes; order.paid completes after capture
    // =====================================================================
    await runCase('30. Webhook authorized stays pending; order.paid completes after capture', async () => {
      const { buyer, order } = await preparePayableOrder('authorized-webhook');
      const created = await createPayment(order.id, buyer.tok);
      const rzpOrderId = created.json.checkout.razorpayOrderId;
      const payment = mock.addPayment({ orderId: rzpOrderId, amount: TOTAL_MINOR, status: 'authorized' });
      const base = Math.floor(Date.now() / 1000);

      await postPaymentWebhook({
        body: paymentEvent({
          event: 'payment.authorized',
          orderId: rzpOrderId,
          paymentId: payment.id,
          status: 'authorized',
          createdAt: base
        }),
        eventId: `evt_authorized_${runId}`
      });
      await drainPaymentWorker();
      let attempt = await latestAttempt(order.id);
      assert.equal(attempt.status, 'AUTHORIZED', 'authorized event is not cash-in-hand');
      assert.equal(attempt.captured_at, null);
      let orderRow = await merchPool.query(`SELECT payment_status FROM buyer_orders WHERE id=$1`, [order.id]);
      assert.equal(orderRow.rows[0].payment_status, 'PENDING', 'authorized does not complete the order');

      await postPaymentWebhook({
        body: paymentEvent({
          event: 'order.paid',
          orderId: rzpOrderId,
          paymentId: payment.id,
          status: 'captured',
          createdAt: base + 5
        }),
        eventId: `evt_order_paid_${runId}`
      });
      await drainPaymentWorker();
      attempt = await latestAttempt(order.id);
      assert.equal(attempt.status, 'CAPTURED');
      assert.equal(attempt.razorpay_payment_id, payment.id);
      orderRow = await merchPool.query(`SELECT payment_status FROM buyer_orders WHERE id=$1`, [order.id]);
      assert.equal(orderRow.rows[0].payment_status, 'COMPLETED');
    });

    const subWebhookRaw = Buffer.from(JSON.stringify({ event: 'subscription.charged', payload: {} }), 'utf8');
    assert.equal(verifyRazorpayWebhookSignature({
      rawBody: subWebhookRaw,
      signatureHeader: signHmac(subWebhookRaw, subscriptionWebhookSecret),
      webhookSecret: subscriptionWebhookSecret
    }).valid, true);
    assert.equal(verifyRazorpayWebhookSignature({
      rawBody: subWebhookRaw,
      signatureHeader: signHmac(subWebhookRaw, subscriptionWebhookSecret),
      webhookSecret: paymentWebhookSecret
    }).valid, false, 'subscription signature does not verify with payment secret');
  } finally {
    for (let i = cleanups.length - 1; i >= 0; i--) {
      await cleanups[i]().catch((e) => console.error('Cleanup error:', e));
    }
    for (const pool of pools) {
      await pool.end().catch(() => {});
    }
    await Promise.all(containers.map((c) => runDocker(['rm', '-f', c]).catch(() => {})));
  }

  console.log('\n========== Phase 2.4B Order Payments Integration Results ==========');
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

  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal error in Phase 2.4B order payments suite:', err);
  process.exit(1);
});
