/**
 * Phase 2.4C — Simulated Third-Party Delivery (Live PostgreSQL + Express)
 *
 * Uses isolated disposable PostgreSQL (Customer + Merchant) and Redis containers.
 * No external courier provider is contacted. This suite verifies that delivery
 * simulation state, audit history, transitions, isolation and outbox notifications
 * are genuinely persisted in the database.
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
import {
  createStrictPgPool,
  StrictPgPool,
  withPgTransaction
} from '../../services/api-gateway/src/db/postgres';
import { runMerchantMigrations } from '../../services/api-gateway/src/db/migrations';
import {
  advanceDeliverySimulation,
  DeliveryDomainError,
  getBuyerOrderDelivery,
  markOrderReadyForPickup
} from '../../services/api-gateway/src/services/deliveries';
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
          ...(payload
            ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) }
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

    const custContainer = `sv-p24c-cust-${runId}`;
    const merchContainer = `sv-p24c-merch-${runId}`;
    const redisContainer = `sv-p24c-redis-${runId}`;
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
    assert.deepEqual(m1.deliverySimulations014.tablesCreated.sort(), ['delivery_simulation_events', 'delivery_simulations']);
    assert.deepEqual(m2.deliverySimulations014.tablesCreated.sort(), ['delivery_simulation_events', 'delivery_simulations']);
    assert.equal(m1.deliverySimulations014.sequenceReady, true);

    const kycDir = fs.mkdtempSync(path.join(os.tmpdir(), `sv-p24c-kyc-${runId}-`));
    cleanups.push(async () => fs.rmSync(kycDir, { recursive: true, force: true }));

    const jwtSecret = 'phase-24c-live-delivery-test-secret-32ch!';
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
      razorpayKeyId: 'rzp_test_p24c_delivery_gate',
      razorpayKeySecret: 'p24c_test_secret_not_real',
      razorpaySubscriptionWebhookSecret: 'whsec_p24c_subscription_not_real',
      razorpayPaymentWebhookSecret: 'whsec_p24c_payment_not_real',
      subscriptionWorkerEnabled: false,
      orderPaymentWorkerEnabled: false,
      deliverySimulationEnabled: true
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

    // ---------------------------------------------------------------
    // Seed admin, two sellers/stores, catalogue and stock
    // ---------------------------------------------------------------
    const adminId = crypto.randomUUID();
    const disabledAdminId = crypto.randomUUID();
    const ownerId = crypto.randomUUID();
    const staffId = crypto.randomUUID();
    const otherOwnerId = crypto.randomUUID();

    for (const [id, email, status] of [
      [adminId, `delivery-admin-${runId}@streetverse.test`, 'ACTIVE'],
      [disabledAdminId, `delivery-admin-disabled-${runId}@streetverse.test`, 'DISABLED']
    ] as const) {
      await merchPool.query(
        `INSERT INTO admin_accounts(id, email, full_name, password_hash, role, status)
         VALUES($1, $2, 'Delivery Admin', 'hash', 'ADMIN', $3)`,
        [id, email, status]
      );
    }
    for (const [id, phone, email] of [
      [ownerId, '+919900550001', `delivery-owner-${runId}@sv.test`],
      [staffId, '+919900550002', `delivery-staff-${runId}@sv.test`],
      [otherOwnerId, '+919900550003', `delivery-other-${runId}@sv.test`]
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
      { id: storeId, name: 'Delivery Demo Mart', phone: '8110000021', addr: 'Kothrud', pin: '411038', owner: ownerId },
      { id: otherStoreId, name: 'Other Delivery Store', phone: '8110000022', addr: 'Baner', pin: '411045', owner: otherOwnerId }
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
    const signAdmin = (sub: string) =>
      jwt.sign(
        { sub, role: 'ADMIN', principalType: ADMIN_ACCOUNT_PRINCIPAL_TYPE, email: `admin-${sub.slice(0, 6)}@sv.test` },
        jwtSecret,
        { issuer: 'streetverse-api', audience: 'streetverse-admin', expiresIn: '1h' }
      );

    const adminTok = signAdmin(adminId);
    const disabledAdminTok = signAdmin(disabledAdminId);
    const ownerTok = signSeller(ownerId);
    const staffTok = signSeller(staffId);
    const otherOwnerTok = signSeller(otherOwnerId);

    const prodRes = await httpRequest({
      port: apiPort,
      method: 'POST',
      path: '/api/v1/admin/catalogue/products',
      headers: { Authorization: `Bearer ${adminTok}` },
      body: { name: 'Delivery Test Rice', brand: 'FarmFresh', category: 'PANTRY', attributes: { unit: 'KG' } }
    });
    assert.equal(prodRes.statusCode, 201, JSON.stringify(prodRes.json));

    const listingRes = await httpRequest({
      port: apiPort,
      method: 'POST',
      path: `/api/v1/seller/stores/${storeId}/catalogue/listings`,
      headers: { Authorization: `Bearer ${ownerTok}` },
      body: { catalogueProductId: String(prodRes.json.product.id), title: 'Delivery Test Rice 1kg', price: 40 }
    });
    assert.equal(listingRes.statusCode, 201, JSON.stringify(listingRes.json));
    const listingId = String(listingRes.json.listing.id);

    const allocRes = await httpRequest({
      port: apiPort,
      method: 'POST',
      path: `/api/v1/seller/stores/${storeId}/inventory/listings/${listingId}/allocations`,
      headers: { Authorization: `Bearer ${ownerTok}`, 'Idempotency-Key': `p24c-init-${runId}` },
      body: { quantity: 1000 }
    });
    assert.equal(allocRes.statusCode, 201, JSON.stringify(allocRes.json));

    const defaultAddress = { line1: '10 MG Road, Kothrud', city: 'Pune', pincode: '411038' };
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
      assert.equal(add.statusCode, 200, JSON.stringify(add.json));
      const placed = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/stores/${storeId}/orders`,
        headers: AUTH(buyerTok),
        body: { paymentMethod: options.method ?? 'UPI', addressSnapshot: defaultAddress }
      });
      assert.equal(placed.statusCode, 201, JSON.stringify(placed.json));
      return placed.json.order;
    }

    async function acceptOrderFor(orderId: string): Promise<void> {
      const res = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${orderId}/accept`,
        headers: AUTH(ownerTok)
      });
      assert.equal(res.statusCode, 200, JSON.stringify(res.json));
    }

    async function newAcceptedOrder(label: string, method: 'UPI' | 'COD' = 'UPI') {
      const buyer = newBuyer(label);
      const order = await placeOrderFor(buyer.tok, { method });
      await acceptOrderFor(order.id);
      return { buyer, order };
    }

    async function markReady(orderId: string, token = ownerTok) {
      return httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${orderId}/ready-for-pickup`,
        headers: AUTH(token),
        body: {}
      });
    }

    async function adminAction(deliveryId: string, action: string, body: Record<string, unknown> = {}) {
      return httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/deliveries/${deliveryId}/${action}`,
        headers: AUTH(adminTok),
        body
      });
    }

    async function getDeliveryRow(deliveryId: string): Promise<any> {
      const res = await merchPool.query(`SELECT * FROM delivery_simulations WHERE id=$1`, [deliveryId]);
      return res.rows[0];
    }

    async function countEvents(deliveryId: string): Promise<number> {
      const res = await merchPool.query(
        `SELECT COUNT(*)::int AS n FROM delivery_simulation_events WHERE delivery_simulation_id=$1`,
        [deliveryId]
      );
      return Number(res.rows[0].n);
    }

    async function deliveryEventTypes(deliveryId: string): Promise<string[]> {
      const res = await merchPool.query(
        `SELECT new_status FROM delivery_simulation_events WHERE delivery_simulation_id=$1 ORDER BY event_sequence ASC`,
        [deliveryId]
      );
      return res.rows.map((r: any) => String(r.new_status));
    }

    // =====================================================================
    // 1. Migration + schema guarantees
    // =====================================================================
    await runCase('1. Migration 014 applies idempotently with required constraints', async () => {
      const tables = await merchPool.query(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema='public' AND table_name IN ('delivery_simulations','delivery_simulation_events')`
      );
      assert.equal(tables.rows.length, 2);

      const idx = await merchPool.query(
        `SELECT indexname FROM pg_indexes WHERE tablename IN ('delivery_simulations','delivery_simulation_events')`
      );
      const names = new Set(idx.rows.map((r: any) => r.indexname));
      for (const required of [
        'idx_delivery_simulations_status_updated',
        'idx_delivery_simulations_store_created',
        'idx_delivery_simulation_events_timeline'
      ]) {
        assert.ok(names.has(required), `missing index ${required}`);
      }

      const cons = await merchPool.query(
        `SELECT conname, contype FROM pg_constraint WHERE conrelid='delivery_simulations'::regclass`
      );
      const consMap = new Map(cons.rows.map((r: any) => [r.conname, r.contype]));
      assert.equal(consMap.get('uq_delivery_simulation_order'), 'u');
      assert.equal(consMap.get('uq_delivery_simulation_partner_reference'), 'u');
      assert.equal(consMap.get('fk_delivery_simulation_order_store'), 'f');
      assert.ok(consMap.has('chk_delivery_simulation_partner_reference'));

      // Outbox accepts the new event types.
      const constraint = await merchPool.query(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
         WHERE conrelid='owner_notification_events'::regclass AND conname='chk_owner_notification_event_type'`
      );
      assert.ok(String(constraint.rows[0].def).includes('DELIVERY_DELIVERED'));
      assert.ok(String(constraint.rows[0].def).includes('ORDER_PAYMENT_CAPTURED'));
    });

    // =====================================================================
    // 2. Seller ready creates persisted simulation + audit + notifications
    // =====================================================================
    let primaryDeliveryId = '';
    let primaryOrderId = '';
    await runCase('2. Mark Ready creates persisted simulation, partner reference and audit events', async () => {
      const { buyer, order } = await newAcceptedOrder('ready');
      primaryOrderId = order.id;
      const res = await markReady(order.id);
      assert.equal(res.statusCode, 201, JSON.stringify(res.json));
      assert.equal(res.json.created, true);
      const d = res.json.delivery;
      primaryDeliveryId = d.id;
      assert.equal(d.status, 'PARTNER_ASSIGNED');
      assert.equal(d.isSimulation, true);
      assert.equal(d.assignmentType, 'SIMULATED');
      assert.equal(d.partnerName, 'StreetVerse Demo Logistics');
      assert.match(d.partnerReference, /^SV-DEMO-\d{4,}$/);
      assert.equal(d.orderId, order.id);
      assert.equal(d.storeId, storeId);

      const events = await deliveryEventTypes(d.id);
      assert.deepEqual(events, ['READY_FOR_PICKUP', 'PARTNER_ASSIGNED']);

      const actors = await merchPool.query(
        `SELECT actor_type, previous_status, new_status FROM delivery_simulation_events
         WHERE delivery_simulation_id=$1 ORDER BY event_sequence ASC`,
        [d.id]
      );
      assert.equal(actors.rows[0].actor_type, 'SELLER');
      assert.equal(actors.rows[0].previous_status, null);
      assert.equal(actors.rows[1].actor_type, 'SYSTEM');

      // Buyer and Seller reads see the same persisted record.
      const buyerGet = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/orders/${order.id}/delivery`,
        headers: AUTH(buyer.tok)
      });
      assert.equal(buyerGet.statusCode, 200);
      assert.equal(buyerGet.json.delivery.partnerReference, d.partnerReference);
      assert.equal(buyerGet.json.delivery.events.length, 2);

      const sellerGet = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeId}/orders/${order.id}/delivery`,
        headers: AUTH(ownerTok)
      });
      assert.equal(sellerGet.statusCode, 200);
      assert.equal(sellerGet.json.delivery.status, 'PARTNER_ASSIGNED');

      // No payment/inventory mutation from delivery fulfilment.
      const orderRow = await merchPool.query(
        `SELECT status, payment_status, total_minor FROM buyer_orders WHERE id=$1`,
        [order.id]
      );
      assert.equal(orderRow.rows[0].status, 'ACCEPTED');
      assert.equal(orderRow.rows[0].payment_status, 'PENDING');

      // Partner-assigned notification queued for Buyer AND Seller Owner.
      const outbox = await merchPool.query(
        `SELECT recipient_role FROM owner_notification_events
         WHERE event_type='DELIVERY_PARTNER_ASSIGNED' AND payload->>'orderId'=$1
         ORDER BY recipient_role`,
        [order.id]
      );
      assert.deepEqual(outbox.rows.map((r: any) => r.recipient_role), ['BUYER', 'OWNER']);
    });

    // =====================================================================
    // 3. Duplicate ready is idempotent
    // =====================================================================
    await runCase('3. Duplicate Ready for Pickup is idempotent (one record, no duplicate events)', async () => {
      const eventsBefore = await countEvents(primaryDeliveryId);
      const res = await markReady(primaryOrderId);
      assert.equal(res.statusCode, 200, JSON.stringify(res.json));
      assert.equal(res.json.created, false);
      assert.equal(res.json.delivery.id, primaryDeliveryId);
      assert.equal(await countEvents(primaryDeliveryId), eventsBefore);
      const count = await merchPool.query(
        `SELECT COUNT(*)::int AS n FROM delivery_simulations WHERE order_id=$1`,
        [primaryOrderId]
      );
      assert.equal(Number(count.rows[0].n), 1);
    });

    // =====================================================================
    // 4. Pre-acceptance and terminal orders cannot create deliveries
    // =====================================================================
    await runCase('4. No delivery is created for pending, rejected or cancelled orders', async () => {
      const pendingBuyer = newBuyer('pending');
      const pendingOrder = await placeOrderFor(pendingBuyer.tok);
      const pendingReady = await markReady(pendingOrder.id);
      assert.equal(pendingReady.statusCode, 409, JSON.stringify(pendingReady.json));
      assert.equal(pendingReady.json.code, 'ORDER_NOT_ACCEPTED');
      assert.equal(
        (await merchPool.query(`SELECT COUNT(*)::int AS n FROM delivery_simulations WHERE order_id=$1`, [pendingOrder.id]))
          .rows[0].n,
        0
      );

      // Buyer cancels the pending order -> still no delivery.
      const cancel = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${pendingOrder.id}/cancel`,
        headers: AUTH(pendingBuyer.tok),
        body: { reason: 'Changed my mind' }
      });
      assert.equal(cancel.statusCode, 200, JSON.stringify(cancel.json));
      const cancelReady = await markReady(pendingOrder.id);
      assert.equal(cancelReady.statusCode, 409);

      const rejectBuyer = newBuyer('reject');
      const rejectOrder = await placeOrderFor(rejectBuyer.tok);
      const reject = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeId}/orders/${rejectOrder.id}/reject`,
        headers: AUTH(ownerTok),
        body: { reason: 'Out of stock for demo' }
      });
      assert.equal(reject.statusCode, 200, JSON.stringify(reject.json));
      const rejectReady = await markReady(rejectOrder.id);
      assert.equal(rejectReady.statusCode, 409);
      assert.equal(
        (await merchPool.query(`SELECT COUNT(*)::int AS n FROM delivery_simulations WHERE order_id=$1`, [rejectOrder.id]))
          .rows[0].n,
        0
      );
    });

    // =====================================================================
    // 5. Cross-store and ownership isolation
    // =====================================================================
    await runCase('5. Cross-store Seller, other Buyer and Admin isolation are enforced', async () => {
      const { buyer, order } = await newAcceptedOrder('isolation');
      const ready = await markReady(order.id);
      assert.equal(ready.statusCode, 201, JSON.stringify(ready.json));
      const deliveryId = ready.json.delivery.id;

      const otherStoreReady = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${otherStoreId}/orders/${order.id}/ready-for-pickup`,
        headers: AUTH(otherOwnerTok)
      });
      assert.equal(otherStoreReady.statusCode, 404, 'cross-store order access rejected');

      const staffReady = await markReady(order.id, staffTok);
      assert.equal(staffReady.statusCode, 200, 'STAFF with ORDER_MANAGE may operate, idempotent');

      const otherBuyer = newBuyer('isolation-other');
      const otherBuyerGet = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/orders/${order.id}/delivery`,
        headers: AUTH(otherBuyer.tok)
      });
      assert.equal(otherBuyerGet.statusCode, 404);
      assert.equal(otherBuyerGet.json.code, 'ORDER_NOT_FOUND');

      const sellerGet = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${otherStoreId}/orders/${order.id}/delivery`,
        headers: AUTH(otherOwnerTok)
      });
      assert.equal(sellerGet.statusCode, 404);

      const buyerAdmin = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: '/api/v1/admin/deliveries/summary',
        headers: AUTH(buyer.tok)
      });
      assert.ok([401, 403].includes(buyerAdmin.statusCode));

      const sellerAdmin = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: '/api/v1/admin/deliveries/summary',
        headers: AUTH(ownerTok)
      });
      assert.ok([401, 403].includes(sellerAdmin.statusCode));

      const noAuthAdmin = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: '/api/v1/admin/deliveries/summary'
      });
      assert.equal(noAuthAdmin.statusCode, 401);

      const disabledAdmin = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: '/api/v1/admin/deliveries/summary',
        headers: AUTH(disabledAdminTok)
      });
      assert.ok([401, 403].includes(disabledAdmin.statusCode), 'disabled admin rejected');

      // Seller has no endpoint to arbitrarily advance delivery status.
      const sellerAdvance = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/deliveries/${deliveryId}/deliver`,
        headers: AUTH(ownerTok)
      });
      assert.ok([401, 403].includes(sellerAdvance.statusCode));
    });

    // =====================================================================
    // 6. Valid admin transition chain + audit
    // =====================================================================
    await runCase('6. Pickup -> Out for Delivery -> Delivered persists timestamps and audit', async () => {
      const pickup = await adminAction(primaryDeliveryId, 'pickup');
      assert.equal(pickup.statusCode, 200, JSON.stringify(pickup.json));
      assert.equal(pickup.json.delivery.status, 'PICKED_UP');
      assert.equal(pickup.json.changed, true);
      assert.ok(pickup.json.delivery.pickedUpAt);

      const out = await adminAction(primaryDeliveryId, 'out-for-delivery');
      assert.equal(out.statusCode, 200, JSON.stringify(out.json));
      assert.equal(out.json.delivery.status, 'OUT_FOR_DELIVERY');
      assert.ok(out.json.delivery.outForDeliveryAt);

      const delivered = await adminAction(primaryDeliveryId, 'deliver');
      assert.equal(delivered.statusCode, 200, JSON.stringify(delivered.json));
      assert.equal(delivered.json.delivery.status, 'DELIVERED');
      assert.ok(delivered.json.delivery.deliveredAt);

      assert.deepEqual(await deliveryEventTypes(primaryDeliveryId), [
        'READY_FOR_PICKUP',
        'PARTNER_ASSIGNED',
        'PICKED_UP',
        'OUT_FOR_DELIVERY',
        'DELIVERED'
      ]);

      const actors = await merchPool.query(
        `SELECT actor_type, actor_reference FROM delivery_simulation_events
         WHERE delivery_simulation_id=$1 AND new_status IN ('PICKED_UP','OUT_FOR_DELIVERY','DELIVERED')
         ORDER BY event_sequence ASC`,
        [primaryDeliveryId]
      );
      assert.equal(actors.rows.length, 3);
      for (const row of actors.rows) {
        assert.equal(row.actor_type, 'ADMIN');
        assert.equal(String(row.actor_reference), adminId);
      }

      // Buyer/Seller see the final persisted status.
      const primaryBuyerId = String(
        (await merchPool.query(`SELECT buyer_id FROM buyer_orders WHERE id=$1`, [primaryOrderId])).rows[0].buyer_id
      );
      const primaryBuyerTok = signBuyer(primaryBuyerId, 'Primary Delivery Buyer');
      const buyerGet = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/orders/${primaryOrderId}/delivery`,
        headers: AUTH(primaryBuyerTok)
      });
      assert.equal(buyerGet.statusCode, 200);
      assert.equal(buyerGet.json.delivery.status, 'DELIVERED');

      const sellerGet = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeId}/orders/${primaryOrderId}/delivery`,
        headers: AUTH(ownerTok)
      });
      assert.equal(sellerGet.statusCode, 200);
      assert.equal(sellerGet.json.delivery.status, 'DELIVERED');

      // Order/payment untouched by delivery completion.
      const orderRow = await merchPool.query(
        `SELECT status, payment_status FROM buyer_orders WHERE id=$1`,
        [primaryOrderId]
      );
      assert.equal(orderRow.rows[0].status, 'ACCEPTED');
      assert.equal(orderRow.rows[0].payment_status, 'PENDING');
    });

    // =====================================================================
    // 7. Invalid jumps, duplicate transitions, terminal locks
    // =====================================================================
    await runCase('7. Invalid jumps are rejected and duplicate transitions are no-ops', async () => {
      const { order } = await newAcceptedOrder('invalid-jump');
      const ready = await markReady(order.id);
      const deliveryId = ready.json.delivery.id;

      const jumpToOut = await adminAction(deliveryId, 'out-for-delivery');
      assert.equal(jumpToOut.statusCode, 409, JSON.stringify(jumpToOut.json));
      assert.equal(jumpToOut.json.code, 'INVALID_DELIVERY_TRANSITION');
      assert.equal(jumpToOut.json.details.currentStatus, 'PARTNER_ASSIGNED');

      const jumpToDelivered = await adminAction(deliveryId, 'deliver');
      assert.equal(jumpToDelivered.statusCode, 409);

      const pickup = await adminAction(deliveryId, 'pickup');
      assert.equal(pickup.statusCode, 200);
      const eventsAfterPickup = await countEvents(deliveryId);

      const duplicatePickup = await adminAction(deliveryId, 'pickup');
      assert.equal(duplicatePickup.statusCode, 200, JSON.stringify(duplicatePickup.json));
      assert.equal(duplicatePickup.json.changed, false);
      assert.equal(await countEvents(deliveryId), eventsAfterPickup);

      const jumpFromPicked = await adminAction(deliveryId, 'deliver');
      assert.equal(jumpFromPicked.statusCode, 409);

      await adminAction(deliveryId, 'out-for-delivery');
      await adminAction(deliveryId, 'deliver');
      const duplicateDelivered = await adminAction(deliveryId, 'deliver');
      assert.equal(duplicateDelivered.statusCode, 200);
      assert.equal(duplicateDelivered.json.changed, false);

      const afterTerminal = await adminAction(deliveryId, 'pickup');
      assert.equal(afterTerminal.statusCode, 409);
    });

    // =====================================================================
    // 8. Exception flow + resolve + cancel
    // =====================================================================
    await runCase('8. Exception, resolve and cancel follow the state machine', async () => {
      const { buyer, order } = await newAcceptedOrder('exception');
      const ready = await markReady(order.id);
      const deliveryId = ready.json.delivery.id;

      await adminAction(deliveryId, 'pickup');
      await adminAction(deliveryId, 'out-for-delivery');

      const noReason = await adminAction(deliveryId, 'exception', { reason: '' });
      assert.equal(noReason.statusCode, 422, JSON.stringify(noReason.json));
      assert.equal(noReason.json.code, 'DELIVERY_REASON_REQUIRED');

      const exception = await adminAction(deliveryId, 'exception', { reason: 'Demo rider could not reach the gate' });
      assert.equal(exception.statusCode, 200, JSON.stringify(exception.json));
      assert.equal(exception.json.delivery.status, 'DELIVERY_EXCEPTION');
      assert.equal(exception.json.delivery.exceptionReason, 'Demo rider could not reach the gate');
      assert.ok(exception.json.delivery.exceptionAt);

      const duplicateException = await adminAction(deliveryId, 'exception', { reason: 'Duplicate demo exception' });
      assert.equal(duplicateException.statusCode, 200);
      assert.equal(duplicateException.json.changed, false, 'duplicate exception is idempotent');

      const buyerGet = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/orders/${order.id}/delivery`,
        headers: AUTH(buyer.tok)
      });
      assert.equal(buyerGet.statusCode, 200);
      assert.equal(buyerGet.json.delivery.status, 'DELIVERY_EXCEPTION');

      const resolved = await adminAction(deliveryId, 'resolve', { note: 'Demo issue resolved' });
      assert.equal(resolved.statusCode, 200, JSON.stringify(resolved.json));
      assert.equal(resolved.json.delivery.status, 'OUT_FOR_DELIVERY', 'resumes previous status');
      assert.ok(resolved.json.delivery.exceptionResolvedAt);

      await adminAction(deliveryId, 'deliver');
      const delivered = await getDeliveryRow(deliveryId);
      assert.equal(delivered.status, 'DELIVERED');

      // Cancellation path from an in-flight delivery.
      const cancelCase = await newAcceptedOrder('cancel-delivery');
      const cancelReady = await markReady(cancelCase.order.id);
      const cancelId = cancelReady.json.delivery.id;
      const noCancelReason = await adminAction(cancelId, 'cancel', { reason: 'x' });
      assert.equal(noCancelReason.statusCode, 422);
      const cancelled = await adminAction(cancelId, 'cancel', { reason: 'Demo operations cancelled this run' });
      assert.equal(cancelled.statusCode, 200, JSON.stringify(cancelled.json));
      assert.equal(cancelled.json.delivery.status, 'CANCELLED');
      assert.ok(cancelled.json.delivery.cancelledAt);

      const duplicateCancel = await adminAction(cancelId, 'cancel', { reason: 'Again' });
      assert.equal(duplicateCancel.statusCode, 200);
      assert.equal(duplicateCancel.json.changed, false);

      const afterCancel = await adminAction(cancelId, 'pickup');
      assert.equal(afterCancel.statusCode, 409);

      const sellerReadyAgain = await markReady(cancelCase.order.id);
      assert.equal(sellerReadyAgain.statusCode, 409);
      assert.equal(sellerReadyAgain.json.code, 'DELIVERY_CANCELLED');

      // Leave one delivery in the exception state so the Admin summary card is exercised.
      const openException = await newAcceptedOrder('exception-open');
      const openReady = await markReady(openException.order.id);
      const openExceptionRes = await adminAction(openReady.json.delivery.id, 'exception', {
        reason: 'Demo address access issue awaiting admin review'
      });
      assert.equal(openExceptionRes.statusCode, 200, JSON.stringify(openExceptionRes.json));
      assert.equal(openExceptionRes.json.delivery.status, 'DELIVERY_EXCEPTION');
    });

    // =====================================================================
    // 9. Concurrent ready / concurrent transitions
    // =====================================================================
    await runCase('9. Concurrent requests serialize to one delivery and one transition event', async () => {
      const buyer = newBuyer('concurrent');
      const order = await placeOrderFor(buyer.tok);
      await acceptOrderFor(order.id);

      const [r1, r2] = await Promise.all([markReady(order.id), markReady(order.id)]);
      assert.deepEqual([r1.statusCode, r2.statusCode].sort(), [200, 201]);
      const count = await merchPool.query(
        `SELECT COUNT(*)::int AS n FROM delivery_simulations WHERE order_id=$1`,
        [order.id]
      );
      assert.equal(Number(count.rows[0].n), 1);
      const deliveryId = r1.json.delivery.id;

      const [p1, p2] = await Promise.all([
        adminAction(deliveryId, 'pickup'),
        adminAction(deliveryId, 'pickup')
      ]);
      assert.deepEqual([p1.statusCode, p2.statusCode], [200, 200]);
      assert.equal([p1.json.changed, p2.json.changed].filter(Boolean).length, 1);
      const pickedEvents = await merchPool.query(
        `SELECT COUNT(*)::int AS n FROM delivery_simulation_events
         WHERE delivery_simulation_id=$1 AND new_status='PICKED_UP'`,
        [deliveryId]
      );
      assert.equal(Number(pickedEvents.rows[0].n), 1);
    });

    // =====================================================================
    // 10. Audit immutability & DB constraints
    // =====================================================================
    await runCase('10. Audit history is immutable and uniqueness/FK constraints hold', async () => {
      const eventRes = await merchPool.query(
        `SELECT id FROM delivery_simulation_events WHERE delivery_simulation_id=$1 LIMIT 1`,
        [primaryDeliveryId]
      );
      const eventId = eventRes.rows[0].id;
      await assert.rejects(
        () => merchPool.query(`UPDATE delivery_simulation_events SET reason='tampered' WHERE id=$1`, [eventId]),
        (err: any) => err.code === '23514'
      );
      await assert.rejects(
        () => merchPool.query(`DELETE FROM delivery_simulation_events WHERE id=$1`, [eventId]),
        (err: any) => err.code === '23514'
      );

      // One delivery per order.
      await assert.rejects(
        () =>
          merchPool.query(
            `INSERT INTO delivery_simulations (order_id, store_id, buyer_id, partner_reference)
             SELECT order_id, store_id, buyer_id, 'SV-DEMO-9999' FROM delivery_simulations WHERE id=$1`,
            [primaryDeliveryId]
          ),
        (err: any) => err.code === '23505'
      );

      // Composite order/store ownership FK.
      const otherOrder = (
        await merchPool.query(`SELECT id FROM buyer_orders WHERE id <> $1 LIMIT 1`, [primaryOrderId])
      ).rows[0];
      if (otherOrder) {
        await assert.rejects(
          () =>
            merchPool.query(
              `INSERT INTO delivery_simulations (order_id, store_id, buyer_id, partner_reference)
               VALUES ($1, $2, $3, 'SV-DEMO-8888')`,
              [otherOrder.id, otherStoreId, crypto.randomUUID()]
            ),
          (err: any) => err.code === '23503' || err.code === '23505'
        );
      }

      // Duplicate partner reference.
      const ref = (
        await merchPool.query(`SELECT partner_reference FROM delivery_simulations WHERE id=$1`, [primaryDeliveryId])
      ).rows[0].partner_reference;
      const another = await newAcceptedOrder('ref-unique');
      await assert.rejects(
        () =>
          merchPool.query(
            `INSERT INTO delivery_simulations (order_id, store_id, buyer_id, partner_reference)
             VALUES ($1, $2, $3, $4)`,
            [another.order.id, storeId, another.buyer.id, ref]
          ),
        (err: any) => err.code === '23505'
      );
    });

    // =====================================================================
    // 11. Transaction rollback
    // =====================================================================
    await runCase('11. Failed transactions roll back status and audit events', async () => {
      const { order } = await newAcceptedOrder('rollback');
      const ready = await markReady(order.id);
      const deliveryId = ready.json.delivery.id;
      const before = await getDeliveryRow(deliveryId);
      const eventsBefore = await countEvents(deliveryId);

      await assert.rejects(() =>
        withPgTransaction(merchPool, async (client) => {
          await client.query(
            `UPDATE delivery_simulations SET status='PICKED_UP', picked_up_at=CURRENT_TIMESTAMP WHERE id=$1`,
            [deliveryId]
          );
          await client.query(
            `INSERT INTO delivery_simulation_events
               (delivery_simulation_id, previous_status, new_status, actor_type, actor_reference)
             VALUES ($1, 'PARTNER_ASSIGNED', 'PICKED_UP', 'ADMIN', $2)`,
            [deliveryId, adminId]
          );
          throw new Error('simulated transaction failure');
        })
      );

      const after = await getDeliveryRow(deliveryId);
      assert.equal(after.status, before.status);
      assert.equal(after.picked_up_at, before.picked_up_at);
      assert.equal(await countEvents(deliveryId), eventsBefore);
    });

    // =====================================================================
    // 12. Admin summary/list/filter/search/pagination
    // =====================================================================
    await runCase('12. Admin summary, list, filters and detail return persisted data', async () => {
      const summaryRes = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: '/api/v1/admin/deliveries/summary',
        headers: AUTH(adminTok)
      });
      assert.equal(summaryRes.statusCode, 200, JSON.stringify(summaryRes.json));
      assert.equal(summaryRes.json.simulationEnabled, true);
      assert.ok(summaryRes.json.summary.totalDeliveries >= 5);
      assert.ok(summaryRes.json.summary.delivered >= 1);
      assert.ok(summaryRes.json.summary.deliveryExceptions >= 1);

      const listRes = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: '/api/v1/admin/deliveries?limit=5&offset=0',
        headers: AUTH(adminTok)
      });
      assert.equal(listRes.statusCode, 200);
      assert.equal(listRes.json.limit, 5);
      assert.ok(listRes.json.deliveries.length <= 5);
      assert.ok(listRes.json.total >= 5);

      const filterRes = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: '/api/v1/admin/deliveries?status=DELIVERED',
        headers: AUTH(adminTok)
      });
      assert.equal(filterRes.statusCode, 200);
      assert.ok(filterRes.json.deliveries.every((d: any) => d.status === 'DELIVERED'));

      const badFilter = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: '/api/v1/admin/deliveries?status=NOT_REAL',
        headers: AUTH(adminTok)
      });
      assert.equal(badFilter.statusCode, 400);

      const ref = (await getDeliveryRow(primaryDeliveryId)).partner_reference;
      const searchRes = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/admin/deliveries?q=${encodeURIComponent(ref)}`,
        headers: AUTH(adminTok)
      });
      assert.equal(searchRes.statusCode, 200);
      assert.equal(searchRes.json.deliveries.length, 1);
      assert.equal(searchRes.json.deliveries[0].id, primaryDeliveryId);
      assert.equal(searchRes.json.deliveries[0].buyerDisplayName.length > 0, true);
      assert.equal(searchRes.json.deliveries[0].storeName, 'Delivery Demo Mart');

      const detailRes = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/admin/deliveries/${primaryDeliveryId}`,
        headers: AUTH(adminTok)
      });
      assert.equal(detailRes.statusCode, 200);
      assert.equal(detailRes.json.delivery.events.length, 5);
      assert.equal(detailRes.json.delivery.events[0].newStatus, 'READY_FOR_PICKUP');
      assert.equal(detailRes.json.delivery.events[4].newStatus, 'DELIVERED');
    });

    // =====================================================================
    // 13. Notifications delivered once per event and recipient
    // =====================================================================
    await runCase('13. Delivery notifications are durable, deduplicated and role-aware', async () => {
      const stubEmailService = {
        sendTransactionalEmail: async () => ({ sent: false as const, status: 'UNCONFIGURED' as const })
      };
      for (let i = 0; i < 200; i++) {
        const batch = await processNotificationOutboxBatch(merchPool, stubEmailService, {
          workerId: `p24c-outbox-${runId}`,
          batchSize: 50
        });
        if (batch.claimedCount === 0) break;
      }

      const queued = await merchPool.query(
        `SELECT event_type, recipient_role, COUNT(*)::int AS n
         FROM owner_notification_events
         WHERE payload->>'orderId'=$1 AND event_type LIKE 'DELIVERY_%'
         GROUP BY event_type, recipient_role ORDER BY event_type, recipient_role`,
        [primaryOrderId]
      );
      const expectedTypes = [
        'DELIVERY_DELIVERED',
        'DELIVERY_OUT_FOR_DELIVERY',
        'DELIVERY_PARTNER_ASSIGNED',
        'DELIVERY_PICKED_UP'
      ];
      for (const type of expectedTypes) {
        for (const role of ['BUYER', 'OWNER']) {
          const row = queued.rows.find((r: any) => r.event_type === type && r.recipient_role === role);
          assert.ok(row && Number(row.n) === 1, `${type} ${role} queued exactly once`);
        }
      }

      const buyerNotifs = await merchPool.query(
        `SELECT COUNT(*)::int AS n FROM buyer_notifications
         WHERE order_id=$1 AND event_type LIKE 'DELIVERY_%'`,
        [primaryOrderId]
      );
      assert.equal(Number(buyerNotifs.rows[0].n), 4, 'buyer received four delivery notifications');

      const ownerNotifs = await merchPool.query(
        `SELECT COUNT(*)::int AS n FROM owner_notifications
         WHERE event_type LIKE 'DELIVERY_%' AND metadata IS NOT NULL`
      );
      assert.ok(Number(ownerNotifs.rows[0].n) >= 4, 'seller owner delivery notifications delivered');

      // Re-running workers never duplicates delivered notifications.
      for (let i = 0; i < 5; i++) {
        const batch = await processNotificationOutboxBatch(merchPool, stubEmailService, {
          workerId: `p24c-outbox-again-${runId}`,
          batchSize: 50
        });
        if (batch.claimedCount === 0) break;
      }
      const buyerNotifsAgain = await merchPool.query(
        `SELECT COUNT(*)::int AS n FROM buyer_notifications
         WHERE order_id=$1 AND event_type LIKE 'DELIVERY_%'`,
        [primaryOrderId]
      );
      assert.equal(Number(buyerNotifsAgain.rows[0].n), 4);

      const sample = await merchPool.query(
        `SELECT title, message FROM buyer_notifications
         WHERE order_id=$1 AND event_type='DELIVERY_DELIVERED' LIMIT 1`,
        [primaryOrderId]
      );
      assert.ok(/Demo Delivery/i.test(sample.rows[0].title));
      assert.ok(/SIMULATED/i.test(sample.rows[0].message));
    });

    // =====================================================================
    // 14. Reservations and payment gate preserved
    // =====================================================================
    await runCase('14. Delivery completion never releases reservations or bypasses payment gate', async () => {
      const reservation = await merchPool.query(
        `SELECT status FROM order_reservations WHERE order_id=$1`,
        [primaryOrderId]
      );
      assert.equal(reservation.rows[0].status, 'RESERVED');

      const releaseEvents = await merchPool.query(
        `SELECT COUNT(*)::int AS n FROM reservation_events WHERE order_id=$1 AND event_type='ORDER_RELEASE'`,
        [primaryOrderId]
      );
      assert.equal(Number(releaseEvents.rows[0].n), 0);

      const buyerRow = await merchPool.query(
        `SELECT buyer_id FROM buyer_orders WHERE id=$1`,
        [primaryOrderId]
      );
      const buyerId = String(buyerRow.rows[0].buyer_id);
      const buyerTok = signBuyer(buyerId, 'Delivery Buyer');
      const payment = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${primaryOrderId}/payment`,
        headers: AUTH(buyerTok),
        body: {}
      });
      assert.equal(payment.statusCode, 409, JSON.stringify(payment.json));
      assert.equal(payment.json.code, 'PAYMENT_TOTAL_UNFINALIZED', 'Phase 2.4B delivery-fee gate unchanged');
    });

    // =====================================================================
    // 15. Simulation disabled behavior
    // =====================================================================
    await runCase('15. Delivery simulation is disabled by default and refuses mutations', async () => {
      const disabledConfig = { ...config, deliverySimulationEnabled: false };
      await assert.rejects(
        () =>
          markOrderReadyForPickup(merchPool, disabledConfig, {
            storeId,
            orderId: primaryOrderId,
            actorSellerAccountId: ownerId
          }),
        (err: any) => err instanceof DeliveryDomainError && err.status === 503 && err.code === 'DELIVERY_SIMULATION_DISABLED'
      );
      await assert.rejects(
        () =>
          advanceDeliverySimulation(merchPool, disabledConfig, {
            deliveryId: primaryDeliveryId,
            action: 'PICKUP',
            actorAdminId: adminId
          }),
        (err: any) => err instanceof DeliveryDomainError && err.code === 'DELIVERY_SIMULATION_DISABLED'
      );

      const buyerRow = await merchPool.query(
        `SELECT buyer_id FROM buyer_orders WHERE id=$1`,
        [primaryOrderId]
      );
      const read = await getBuyerOrderDelivery(merchPool, disabledConfig, {
        buyerId: String(buyerRow.rows[0].buyer_id),
        orderId: primaryOrderId
      });
      assert.equal(read.simulationEnabled, false);
      assert.equal(read.delivery, null);
    });
  } finally {
    for (let i = cleanups.length - 1; i >= 0; i--) {
      await cleanups[i]().catch((e) => console.error('Cleanup error:', e));
    }
    for (const pool of pools) {
      await pool.end().catch(() => {});
    }
    await Promise.all(containers.map((c) => runDocker(['rm', '-f', c]).catch(() => {})));
  }

  console.log('\n========== Phase 2.4C Delivery Simulation Results ==========');
  let passed = 0;
  let failed = 0;
  for (const r of results) {
    console.log(`  ${r.passed ? 'PASS' : 'FAIL'} [${r.durationMs}ms] ${r.name}${r.error ? ` | ${r.error}` : ''}`);
    if (r.passed) passed++;
    else failed++;
  }
  console.log(`\n  Total: ${results.length} | Passed: ${passed} | Failed: ${failed}`);
  console.log('=============================================================\n');
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal error in Phase 2.4C delivery suite:', err);
  process.exit(1);
});
