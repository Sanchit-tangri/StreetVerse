/**
 * Phase 2.4A Live PostgreSQL + Redis + Express Integration Suite:
 * Merchant Subscription Billing (Razorpay Subscriptions)
 *
 * Uses isolated disposable PostgreSQL (Customer + Merchant) + Redis containers
 * and mocked RazorpayClient HTTP boundary (never touches live Razorpay or dev containers).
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
  RazorpayPlanEntity,
  RazorpayProviderError,
  RazorpaySubscriptionEntity
} from '../../services/api-gateway/src/services/razorpayClient';
import {
  isStoreSubscriptionEntitlementActive,
  processRazorpayWebhookBatch
} from '../../services/api-gateway/src/services/subscriptions';
import { processNotificationOutboxBatch } from '../../services/api-gateway/src/services/notificationOutbox';
import {
  ADMIN_ACCOUNT_PRINCIPAL_TYPE,
  BUYER_ACCOUNT_PRINCIPAL_TYPE,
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

function signWebhook(rawBody: Buffer, secret: string): string {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

async function main() {
  const containers: string[] = [];
  const pools: StrictPgPool[] = [];
  const cleanups: Array<() => Promise<void>> = [];
  let failures = 0;

  async function runCase(name: string, fn: () => Promise<void>) {
    try {
      await fn();
      console.log(`PASS: ${name}`);
    } catch (err: any) {
      failures++;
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

    const custContainer = `sv-p24a-cust-${runId}`;
    const merchContainer = `sv-p24a-merch-${runId}`;
    const redisContainer = `sv-p24a-redis-${runId}`;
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
      500,
      'Disposable PostgreSQL containers did not become ready in time'
    );

    const repoRoot = path.resolve(__dirname, '..', '..');
    await custPool.query(fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/customer-db/schema.sql'), 'utf8'));
    await merchPool.query(fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/merchant-db/schema.sql'), 'utf8'));

    // Test Migration 012 idempotent double execution
    const m1 = await runMerchantMigrations(merchPool);
    const m2 = await runMerchantMigrations(merchPool);
    assert.equal(m1.subscriptions012.tablesCreated.length, 5);
    assert.equal(m2.subscriptions012.tablesCreated.length, 5);

    const kycDir = fs.mkdtempSync(path.join(os.tmpdir(), `sv-p24a-kyc-${runId}-`));
    cleanups.push(async () => fs.rmSync(kycDir, { recursive: true, force: true }));

    // Mutable mock Razorpay provider state
    let mockConfigured = true;
    let mockSubCounter = 0;
    let mockMode: 'test' | 'live' = 'test';
    let nextCreateBehavior: 'normal' | 'unexpected_active' | 'timeout' = 'normal';
    const providerPlans = new Map<string, RazorpayPlanEntity>([
      [
        'plan_SvMonthly01',
        {
          id: 'plan_SvMonthly01',
          entity: 'plan',
          interval: 1,
          period: 'monthly',
          item: { name: 'Merchant Starter', amount: 49900, currency: 'INR' }
        }
      ],
      [
        'plan_SvYearly01',
        {
          id: 'plan_SvYearly01',
          entity: 'plan',
          interval: 1,
          period: 'yearly',
          item: { name: 'Merchant Yearly', amount: 499900, currency: 'INR' }
        }
      ],
      [
        'plan_SvDraft01',
        {
          id: 'plan_SvDraft01',
          entity: 'plan',
          interval: 1,
          period: 'monthly',
          item: { name: 'Draft Plan', amount: 29900, currency: 'INR' }
        }
      ]
    ]);
    const providerSubs = new Map<string, RazorpaySubscriptionEntity>();

    const mockRazorpayClient: RazorpayClient = {
      get mode() {
        return mockMode;
      },
      isConfigured() {
        return mockConfigured;
      },
      async fetchPlan(planId: string) {
        if (!mockConfigured) throw new RazorpayProviderError('PROVIDER_NOT_CONFIGURED', 503, 'Not configured');
        const p = providerPlans.get(planId);
        if (!p) throw new RazorpayProviderError('PROVIDER_NOT_FOUND', 404, `Plan ${planId} not found`);
        return p;
      },
      async createSubscription(params) {
        if (!mockConfigured) throw new RazorpayProviderError('PROVIDER_NOT_CONFIGURED', 503, 'Not configured');
        assert.equal(params.customerNotify, false, 'Must pass customer_notify=false to Razorpay');
        assert.ok(params.totalCount >= 1, 'Must pass explicit total_count >= 1');

        if (nextCreateBehavior === 'timeout') {
          nextCreateBehavior = 'normal';
          throw new RazorpayProviderError('PROVIDER_TIMEOUT', 504, 'Mock provider timeout');
        }

        const id = `sub_mock_${++mockSubCounter}`;
        const status = nextCreateBehavior === 'unexpected_active' ? 'active' : 'created';
        nextCreateBehavior = 'normal';

        const entity: RazorpaySubscriptionEntity = {
          id,
          entity: 'subscription',
          plan_id: params.planId,
          status,
          current_start: null,
          current_end: null,
          ended_at: null,
          quantity: 1,
          charge_at: Math.floor(Date.now() / 1000) + 86400,
          start_at: null,
          end_at: null,
          paid_count: 0,
          total_count: params.totalCount,
          short_url: `https://rzp.io/i/${id}`
        };
        providerSubs.set(id, entity);
        return entity;
      },
      async fetchSubscription(subscriptionId: string) {
        const s = providerSubs.get(subscriptionId);
        if (!s) throw new RazorpayProviderError('PROVIDER_NOT_FOUND', 404, 'Not found');
        return s;
      },
      async cancelSubscription(subscriptionId: string, params) {
        const s = providerSubs.get(subscriptionId);
        if (!s) throw new RazorpayProviderError('PROVIDER_NOT_FOUND', 404, 'Not found');
        const next: RazorpaySubscriptionEntity = {
          ...s,
          status: params.cancelAtCycleEnd ? s.status : 'cancelled',
          ended_at: params.cancelAtCycleEnd ? null : Math.floor(Date.now() / 1000)
        };
        providerSubs.set(subscriptionId, next);
        return next;
      },
      async createOrder(): Promise<any> {
        throw new RazorpayProviderError('PROVIDER_BAD_REQUEST', 400, 'Not used in P2.4A test');
      },
      async fetchOrder(): Promise<any> {
        throw new RazorpayProviderError('PROVIDER_NOT_FOUND', 404, 'Not used in P2.4A test');
      },
      async fetchPayment(paymentId: string): Promise<any> {
        return {
          id: paymentId,
          entity: 'payment',
          amount: 499900,
          currency: 'INR',
          status: 'captured',
          order_id: null,
          invoice_id: `inv_sub_${paymentId}`,
          captured: true
        };
      },
      async findOrdersByReceipt(): Promise<any[]> {
        return [];
      }
    };

    const jwtSecret = 'phase-24a-live-subscription-test-secret-32ch!';
    const webhookSecret = 'whsec_live_integration_test_secret';
    const config: GatewayConfig = {
      nodeEnv: 'test',
      port: apiPort,
      customerDbUrl: `postgres://postgres:postgres@127.0.0.1:${custPort}/cust_db`,
      merchantDbUrl: `postgres://postgres:postgres@127.0.0.1:${merchPort}/merch_db`,
      redisUrl: `redis://127.0.0.1:${redisPort}`,
      aiEngineUrl: 'http://127.0.0.1:8000',
      jwtSecret,
      jwtIssuer: 'streetverse-api',
      jwtBuyerAudience: 'streetverse-buyer',
      jwtSellerAudience: 'streetverse-seller',
      jwtAdminAudience: 'streetverse-admin',
      jwtExpiresIn: '1h',
      allowedOrigins: ['http://127.0.0.1:3001'],
      kycStorageDir: kycDir,
      notificationWorkerEnabled: false,
      razorpayMode: 'test',
      razorpayKeyId: 'rzp_test_integration_key',
      razorpayKeySecret: 'rzp_test_integration_secret',
      razorpaySubscriptionWebhookSecret: webhookSecret,
      razorpayRecurringMaxYears: 10,
      subscriptionEnforcementEnabled: false,
      subscriptionWorkerEnabled: false
    };

    const server = await startGatewayServer(config, {
      customerPool: custPool,
      merchantPool: merchPool,
      enableRedisAdapter: false,
      startNotificationWorker: false,
      startSubscriptionWorker: false,
      skipMigrations: true,
      razorpayClient: mockRazorpayClient
    });
    cleanups.push(async () => server.shutdown());

    // Seed Admin, Sellers, Stores, Buyer
    const adminId = crypto.randomUUID();
    const ownerA = crypto.randomUUID();
    const staffA = crypto.randomUUID();
    const ownerB = crypto.randomUUID();
    const buyerId = crypto.randomUUID();

    await merchPool.query(
      `INSERT INTO admin_accounts(id, email, full_name, password_hash, role, status)
       VALUES ($1, 'super@sv.test', 'Platform Admin', 'hash', 'ADMIN', 'ACTIVE')`,
      [adminId]
    );
    await merchPool.query(
      `INSERT INTO seller_accounts(id, phone, email, is_email_verified, status)
       VALUES ($1, '+919900010001', 'ownera@sv.test', true, 'ACTIVE'),
              ($2, '+919900010002', 'staffa@sv.test', true, 'ACTIVE'),
              ($3, '+919900010003', 'ownerb@sv.test', true, 'ACTIVE')`,
      [ownerA, staffA, ownerB]
    );

    const storeA = crypto.randomUUID();
    const storeB = crypto.randomUUID();
    await merchPool.query(
      `INSERT INTO merchants(id, business_name, category, owner_phone, upi_vpa, address, pincode, latitude, longitude, is_open)
       VALUES ($1, 'Alpha Mart', 'GROCERY', '9000010001', 'alpha@upi', 'Lane 1', '411001', 18.5074, 73.8077, true),
              ($2, 'Beta Mart', 'GROCERY', '9000010002', 'beta@upi', 'Lane 2', '411002', 18.5174, 73.8177, false)`,
      [storeA, storeB]
    );
    await merchPool.query(
      `INSERT INTO store_memberships(merchant_id, seller_account_id, role, status)
       VALUES ($1, $3, 'OWNER', 'ACTIVE'),
              ($1, $4, 'STAFF', 'ACTIVE'),
              ($2, $5, 'OWNER', 'ACTIVE')`,
      [storeA, storeB, ownerA, staffA, ownerB]
    );

    const signAdmin = (sub: string, role: string) =>
      jwt.sign({ sub, principalType: ADMIN_ACCOUNT_PRINCIPAL_TYPE, role, email: 'a@sv.test' }, jwtSecret, {
        issuer: config.jwtIssuer,
        audience: config.jwtAdminAudience,
        expiresIn: '1h'
      });
    const signSeller = (sub: string) =>
      jwt.sign({ sub, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE, email: 's@sv.test' }, jwtSecret, {
        issuer: config.jwtIssuer,
        audience: config.jwtSellerAudience,
        expiresIn: '1h'
      });
    const signBuyer = (sub: string) =>
      jwt.sign({ sub, role: 'BUYER', principalType: BUYER_ACCOUNT_PRINCIPAL_TYPE, email: 'b@sv.test' }, jwtSecret, {
        issuer: config.jwtIssuer,
        audience: config.jwtBuyerAudience,
        expiresIn: '1h'
      });

    const superAdminJwt = signAdmin(adminId, 'ADMIN');
    const ownerAJwt = signSeller(ownerA);
    const staffAJwt = signSeller(staffA);
    const ownerBJwt = signSeller(ownerB);
    const buyerJwt = signBuyer(buyerId);

    let monthlyPlanId = '';
    let yearlyPlanId = '';
    let draftPlanId = '';

    await runCase('1. Zero pre-seeded plans + DB pricing immutability trigger', async () => {
      const res = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: '/api/v1/admin/subscription-plans',
        headers: { Authorization: `Bearer ${superAdminJwt}` }
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json.plans.length, 0);
      assert.equal(res.json.subscriptionEnforcementEnabled, false);
    });

    await runCase('2. Admin RBAC: Seller/Buyer cannot create plans (401/403); ADMIN verifies & creates plan', async () => {
      for (const nonAdminJwt of [ownerAJwt, buyerJwt]) {
        const denied = await httpRequest({
          port: apiPort,
          method: 'POST',
          path: '/api/v1/admin/subscription-plans',
          headers: { Authorization: `Bearer ${nonAdminJwt}` },
          body: {
            planCode: 'STARTER_M',
            displayName: 'Starter Monthly',
            billingPeriod: 'MONTHLY',
            intervalCount: 1,
            priceMinor: 49900,
            razorpayPlanId: 'plan_SvMonthly01',
            activate: true
          }
        });
        assert.ok(denied.statusCode === 401 || denied.statusCode === 403, `Expected 401/403, got ${denied.statusCode}`);
      }

      const mismatch = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: '/api/v1/admin/subscription-plans',
        headers: { Authorization: `Bearer ${superAdminJwt}` },
        body: {
          planCode: 'STARTER_M',
          displayName: 'Starter Monthly',
          billingPeriod: 'MONTHLY',
          intervalCount: 1,
          priceMinor: 99900, // does not match Razorpay's 49900
          razorpayPlanId: 'plan_SvMonthly01',
          activate: true
        }
      });
      assert.equal(mismatch.statusCode, 422);
      assert.equal(mismatch.json.code, 'PROVIDER_PLAN_MISMATCH');

      const created = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: '/api/v1/admin/subscription-plans',
        headers: { Authorization: `Bearer ${superAdminJwt}` },
        body: {
          planCode: 'STARTER_M',
          displayName: 'Starter Monthly',
          billingPeriod: 'MONTHLY',
          intervalCount: 1,
          priceMinor: 49900,
          razorpayPlanId: 'plan_SvMonthly01',
          activate: true
        }
      });
      assert.equal(created.statusCode, 201);
      assert.equal(created.json.plan.status, 'ACTIVE');
      assert.ok(created.json.plan.providerVerifiedAt);
      monthlyPlanId = created.json.plan.id;

      // Verify pricing immutability trigger blocks direct SQL price tampering on verified plan
      let triggerThrew = false;
      try {
        await merchPool.query(`UPDATE merchant_subscription_plans SET price_minor = 100 WHERE id = $1`, [monthlyPlanId]);
      } catch (err: any) {
        triggerThrew = String(err.message).includes('immutable');
      }
      assert.ok(triggerThrew, 'Verified plan price modification must be blocked by DB trigger');

      // Create draft + yearly plans
      const draftRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: '/api/v1/admin/subscription-plans',
        headers: { Authorization: `Bearer ${superAdminJwt}` },
        body: {
          planCode: 'DRAFT_M',
          displayName: 'Draft Monthly',
          billingPeriod: 'MONTHLY',
          intervalCount: 1,
          priceMinor: 29900,
          razorpayPlanId: 'plan_SvDraft01',
          activate: false
        }
      });
      assert.equal(draftRes.statusCode, 201);
      assert.equal(draftRes.json.plan.status, 'DRAFT');
      draftPlanId = draftRes.json.plan.id;

      const yearlyRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: '/api/v1/admin/subscription-plans',
        headers: { Authorization: `Bearer ${superAdminJwt}` },
        body: {
          planCode: 'PRO_Y',
          displayName: 'Pro Yearly',
          billingPeriod: 'YEARLY',
          intervalCount: 1,
          priceMinor: 499900,
          razorpayPlanId: 'plan_SvYearly01',
          activate: true
        }
      });
      assert.equal(yearlyRes.statusCode, 201);
      yearlyPlanId = yearlyRes.json.plan.id;
    });

    await runCase('3. Activate DRAFT plan then Archive plan without deleting historical rows', async () => {
      const actRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/subscription-plans/${draftPlanId}/activate`,
        headers: { Authorization: `Bearer ${superAdminJwt}` },
        body: {}
      });
      assert.equal(actRes.statusCode, 200);
      assert.equal(actRes.json.plan.status, 'ACTIVE');

      const arcRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/subscription-plans/${draftPlanId}/archive`,
        headers: { Authorization: `Bearer ${superAdminJwt}` },
        body: {}
      });
      assert.equal(arcRes.statusCode, 200);
      assert.equal(arcRes.json.plan.status, 'ARCHIVED');

      // Cannot re-activate archived plan
      const reactivateDenied = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/subscription-plans/${draftPlanId}/activate`,
        headers: { Authorization: `Bearer ${superAdminJwt}` },
        body: {}
      });
      assert.equal(reactivateDenied.statusCode, 409);
      assert.equal(reactivateDenied.json.code, 'PLAN_ARCHIVED');
    });

    await runCase('4. Staff, Buyer, and Cross-Store Owners blocked from Store Alpha billing (403)', async () => {
      for (const jwtToken of [staffAJwt, ownerBJwt, buyerJwt]) {
        const res = await httpRequest({
          port: apiPort,
          method: 'GET',
          path: `/api/v1/seller/stores/${storeA}/billing`,
          headers: { Authorization: `Bearer ${jwtToken}` }
        });
        assert.equal(res.statusCode, 403, `Expected 403 for unauthorized actor`);
      }
      const staffPost = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeA}/billing/subscriptions`,
        headers: { Authorization: `Bearer ${staffAJwt}` },
        body: { planId: monthlyPlanId }
      });
      assert.equal(staffPost.statusCode, 403);
    });

    await runCase('5. Missing provider credentials returns 503 PROVIDER_NOT_CONFIGURED (never fakes ACTIVE)', async () => {
      mockConfigured = false;
      const res = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeB}/billing/subscriptions`,
        headers: { Authorization: `Bearer ${ownerBJwt}` },
        body: { planId: monthlyPlanId }
      });
      mockConfigured = true;
      assert.equal(res.statusCode, 503);
      assert.equal(res.json.code, 'PROVIDER_NOT_CONFIGURED');
    });

    await runCase('6. Provider timeout compensating update marks CREATION_FAILED and frees store retry slot', async () => {
      nextCreateBehavior = 'timeout';
      const failed = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeB}/billing/subscriptions`,
        headers: { Authorization: `Bearer ${ownerBJwt}` },
        body: { planId: monthlyPlanId }
      });
      assert.equal(failed.statusCode, 504);

      const ov = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeB}/billing`,
        headers: { Authorization: `Bearer ${ownerBJwt}` }
      });
      assert.equal(ov.statusCode, 200);
      assert.equal(ov.json.currentSubscription, null);
      assert.equal(ov.json.history[0].localStatus, 'CREATION_FAILED');
    });

    let storeASubId = '';
    let storeARzpSubId = '';

    await runCase('7. Subscription creation stores shortUrl, idempotency replay, and 409 single-subscription guard', async () => {
      // Even if provider returns unexpected active, creation MUST NOT mark ACTIVE before webhook!
      nextCreateBehavior = 'unexpected_active';
      const idemKey = `sub-init-${crypto.randomUUID()}`;

      const create1 = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeA}/billing/subscriptions`,
        headers: { Authorization: `Bearer ${ownerAJwt}`, 'Idempotency-Key': idemKey },
        body: { planId: monthlyPlanId }
      });
      assert.equal(create1.statusCode, 201);
      assert.equal(create1.json.subscription.localStatus, 'AWAITING_AUTHORISATION');
      assert.equal(create1.json.subscription.hasActiveEntitlement, false);
      assert.ok(create1.json.subscription.shortUrl.startsWith('https://rzp.io/i/'));
      storeASubId = create1.json.subscription.id;
      storeARzpSubId = create1.json.subscription.razorpaySubscriptionId;

      // Same idempotency key + same plan replays 200
      const replay = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeA}/billing/subscriptions`,
        headers: { Authorization: `Bearer ${ownerAJwt}`, 'Idempotency-Key': idemKey },
        body: { planId: monthlyPlanId }
      });
      assert.equal(replay.statusCode, 200);
      assert.equal(replay.json.idempotentReplay, true);
      assert.equal(replay.json.subscription.id, storeASubId);

      // Same idempotency key + different plan -> 409 conflict
      const conflictKey = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeA}/billing/subscriptions`,
        headers: { Authorization: `Bearer ${ownerAJwt}`, 'Idempotency-Key': idemKey },
        body: { planId: yearlyPlanId }
      });
      assert.equal(conflictKey.statusCode, 409);
      assert.equal(conflictKey.json.code, 'IDEMPOTENCY_KEY_CONFLICT');

      // Different request without key while AWAITING_AUTHORISATION -> 409 single current subscription guard
      const secondSub = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeA}/billing/subscriptions`,
        headers: { Authorization: `Bearer ${ownerAJwt}` },
        body: { planId: yearlyPlanId }
      });
      assert.equal(secondSub.statusCode, 409);
      assert.equal(secondSub.json.code, 'SUBSCRIPTION_ALREADY_EXISTS');
    });

    await runCase('8. Webhook lifecycle: authenticated -> activated -> charged (duplicate invoice idempotent) -> pending -> halted -> recovery', async () => {
      const sendEv = async (eventId: string, bodyObj: any) => {
        const raw = Buffer.from(JSON.stringify(bodyObj), 'utf8');
        const res = await httpRequest({
          port: apiPort,
          method: 'POST',
          path: '/api/v1/webhooks/razorpay/subscriptions',
          headers: {
            'x-razorpay-signature': signWebhook(raw, webhookSecret),
            'x-razorpay-event-id': eventId
          },
          rawBody: raw
        });
        assert.equal(res.statusCode, 200);
        return res;
      };

      const processBatchDbg = async () => {
        const res = await processRazorpayWebhookBatch(merchPool, { razorpayClient: mockRazorpayClient });
        assert.ok(res.processedCount >= 1, `Expected processedCount >= 1, got ${JSON.stringify(res)}`);
        return res;
      };
      const baseTime = Math.floor(Date.now() / 1000);
      // A) authenticated
      await sendEv('evt_auth_1', {
        event: 'subscription.authenticated',
        created_at: baseTime + 1,
        payload: { subscription: { entity: { id: storeARzpSubId, status: 'authenticated' } } }
      });
      await processBatchDbg();

      let ov = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeA}/billing`,
        headers: { Authorization: `Bearer ${ownerAJwt}` }
      });
      assert.equal(ov.json.currentSubscription.localStatus, 'AUTHORISED_PENDING_ACTIVATION');
      assert.equal(ov.json.hasActiveEntitlement, false);

      // B) activated -> ACTIVE + entitlement active
      await sendEv('evt_act_1', {
        event: 'subscription.activated',
        created_at: baseTime + 2,
        payload: {
          subscription: {
            entity: {
              id: storeARzpSubId,
              status: 'active',
              current_start: baseTime + 2,
              current_end: baseTime + 2592000,
              charge_at: baseTime + 2592000,
              paid_count: 1
            }
          }
        }
      });
      await processBatchDbg();

      ov = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeA}/billing`,
        headers: { Authorization: `Bearer ${ownerAJwt}` }
      });
      assert.equal(ov.json.currentSubscription.localStatus, 'ACTIVE');
      assert.equal(ov.json.hasActiveEntitlement, true);

      // Verify feature-flag helper responds accurately
      const flagOn = await isStoreSubscriptionEntitlementActive(
        merchPool,
        { subscriptionEnforcementEnabled: true, razorpayMode: 'test' },
        storeA
      );
      assert.equal(flagOn.entitled, true);

      // C) charged twice with different event IDs for same payment_id -> only 1 invoice row
      for (const eid of ['evt_chg_1', 'evt_chg_2_same_pay']) {
        await sendEv(eid, {
          event: 'subscription.charged',
          created_at: baseTime + 3,
          payload: {
            subscription: {
              entity: {
                id: storeARzpSubId,
                status: 'active',
                current_start: baseTime + 2,
                current_end: baseTime + 2592000,
                paid_count: 1
              }
            },
            payment: { entity: { id: 'pay_unique_001', amount: 49900 } },
            invoice: { entity: { id: 'inv_unique_001', subscription_id: storeARzpSubId, amount: 49900 } }
          }
        });
      }
      await processBatchDbg();

      const invCount = await merchPool.query(
        `SELECT COUNT(*)::int AS c FROM subscription_invoices WHERE merchant_id = $1 AND status = 'CHARGED'`,
        [storeA]
      );
      assert.equal(invCount.rows[0].c, 1);

      // D) pending -> halted -> recovery charged
      await sendEv('evt_pend_1', {
        event: 'subscription.pending',
        created_at: baseTime + 4,
        payload: {
          subscription: { entity: { id: storeARzpSubId, status: 'pending' } },
          payment: { entity: { id: 'pay_fail_001', amount: 49900 } }
        }
      });
      await processBatchDbg();
      ov = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeA}/billing`,
        headers: { Authorization: `Bearer ${ownerAJwt}` }
      });
      assert.equal(ov.json.currentSubscription.localStatus, 'PAYMENT_ATTENTION_REQUIRED');
      assert.equal(ov.json.hasActiveEntitlement, false);

      await sendEv('evt_halt_1', {
        event: 'subscription.halted',
        created_at: baseTime + 5,
        payload: { subscription: { entity: { id: storeARzpSubId, status: 'halted' } } }
      });
      await processBatchDbg();
      ov = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeA}/billing`,
        headers: { Authorization: `Bearer ${ownerAJwt}` }
      });
      assert.equal(ov.json.currentSubscription.localStatus, 'HALTED');

      // Recovery on subsequent charged event
      await sendEv('evt_recover_1', {
        event: 'subscription.charged',
        created_at: baseTime + 6,
        payload: {
          subscription: { entity: { id: storeARzpSubId, status: 'active', paid_count: 2 } },
          payment: { entity: { id: 'pay_unique_002', amount: 49900 } }
        }
      });
      await processBatchDbg();
      ov = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeA}/billing`,
        headers: { Authorization: `Bearer ${ownerAJwt}` }
      });
      assert.equal(ov.json.currentSubscription.localStatus, 'ACTIVE');
      assert.equal(ov.json.hasActiveEntitlement, true);
    });

    await runCase('9. Worker failure retry, expired lease crash recovery, and notification outbox drain', async () => {
      const raw = Buffer.from(
        JSON.stringify({
          event: 'subscription.charged',
          created_at: Math.floor(Date.now() / 1000) + 10,
          payload: {
            subscription: { entity: { id: storeARzpSubId, status: 'active', paid_count: 3 } },
            payment: { entity: { id: 'pay_unique_003', amount: 49900 } }
          }
        }),
        'utf8'
      );
      const whRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: '/api/v1/webhooks/razorpay/subscriptions',
        headers: {
          'x-razorpay-signature': signWebhook(raw, webhookSecret),
          'x-razorpay-event-id': 'evt_crash_recovery_1'
        },
        rawBody: raw
      });
      assert.equal(whRes.statusCode, 200);

      let injected = false;
      const failBatch = await processRazorpayWebhookBatch(merchPool, {
        injectFailureOnce: async () => {
          if (!injected) {
            injected = true;
            throw new Error('Simulated worker crash mid-batch');
          }
        }
      });
      assert.equal(failBatch.retryingCount, 1);

      // Simulate expired PROCESSING lease directly to prove crash recovery reclaims it
      await merchPool.query(
        `UPDATE razorpay_webhook_events
         SET processing_status = 'PROCESSING',
             locked_by = 'dead-worker-1',
             lease_expires_at = CURRENT_TIMESTAMP - INTERVAL '10 seconds'
         WHERE razorpay_event_id = 'evt_crash_recovery_1'`
      );

      const recovered = await processRazorpayWebhookBatch(merchPool, { razorpayClient: mockRazorpayClient });
      assert.equal(recovered.processedCount, 1);

      // Drain notification outbox for storeA (FIFO ordering per merchant_id processes 1 per batch)
      const outboxBefore = await merchPool.query(
        `SELECT COUNT(*)::int AS c FROM owner_notification_events WHERE merchant_id = $1`,
        [storeA]
      );
      assert.ok(outboxBefore.rows[0].c >= 5, 'Subscription lifecycle events must enqueue owner notifications');
      const stubEmailService = {
        sendTransactionalEmail: async () => ({
          status: 'SENT' as const,
          provider: 'stub',
          messageId: 'mock-msg-id'
        })
      };
      let totalDelivered = 0;
      for (let i = 0; i < 15; i++) {
        const drained = await processNotificationOutboxBatch(merchPool, stubEmailService as any, { batchSize: 50 });
        assert.equal(drained.terminalFailedCount, 0);
        totalDelivered += drained.deliveredCount;
        if (drained.claimedCount === 0) break;
      }
      assert.ok(totalDelivered >= 5, `Expected >= 5 delivered notifications, got ${totalDelivered}`);
    });

    await runCase('10. Cancel at cycle end vs immediate cancellation & archived plan preservation', async () => {
      // Cancel at cycle end keeps ACTIVE entitlement until cycle end
      const endCycle = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeA}/billing/subscriptions/${storeASubId}/cancel`,
        headers: { Authorization: `Bearer ${ownerAJwt}` },
        body: { cancelAtCycleEnd: true }
      });
      assert.equal(endCycle.statusCode, 200);
      assert.equal(endCycle.json.subscription.localStatus, 'ACTIVE');
      assert.equal(endCycle.json.subscription.cancelAtCycleEnd, true);

      // Immediate cancel transitions to CANCELLED and frees slot
      const immediate = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeA}/billing/subscriptions/${storeASubId}/cancel`,
        headers: { Authorization: `Bearer ${ownerAJwt}` },
        body: { cancelAtCycleEnd: false }
      });
      assert.equal(immediate.statusCode, 200);
      assert.equal(immediate.json.subscription.localStatus, 'CANCELLED');
      assert.equal(immediate.json.subscription.hasActiveEntitlement, false);

      // Archive monthly plan while historical subscription still exists -> preserved!
      const arc = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/subscription-plans/${monthlyPlanId}/archive`,
        headers: { Authorization: `Bearer ${superAdminJwt}` },
        body: {}
      });
      assert.equal(arc.statusCode, 200);

      const histCheck = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeA}/billing`,
        headers: { Authorization: `Bearer ${ownerAJwt}` }
      });
      assert.equal(histCheck.statusCode, 200);
      assert.equal(histCheck.json.history.length, 1);
      assert.equal(histCheck.json.history[0].planCodeSnapshot, 'STARTER_M');

      // Store A can now subscribe to yearly plan after cancellation
      const reSub = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeA}/billing/subscriptions`,
        headers: { Authorization: `Bearer ${ownerAJwt}` },
        body: { planId: yearlyPlanId }
      });
      assert.equal(reSub.statusCode, 201);

      // Overview exposes public razorpayKeyId & keeps razorpayRouteEnabled false
      const ovCheckout = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeA}/billing`,
        headers: { Authorization: `Bearer ${ownerAJwt}` }
      });
      assert.equal(ovCheckout.statusCode, 200);
      assert.equal(ovCheckout.json.razorpayKeyId, 'rzp_test_integration_key');
      assert.equal(ovCheckout.json.razorpayRouteEnabled, false);
      assert.equal(ovCheckout.json.subscriptionEnforcementEnabled, false);

      const reLocalId = reSub.json.subscription.id;
      const reRzpId = reSub.json.subscription.razorpaySubscriptionId;

      // Bad signature is rejected cleanly and NEVER activates subscription
      const badSigRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeA}/billing/subscriptions/${reLocalId}/verify`,
        headers: { Authorization: `Bearer ${ownerAJwt}` },
        body: {
          razorpaySubscriptionId: reRzpId,
          razorpayPaymentId: 'pay_sub_test01',
          razorpaySignature: '0'.repeat(64)
        }
      });
      assert.equal(badSigRes.statusCode, 400);
      assert.equal(badSigRes.json.code, 'INVALID_CHECKOUT_SIGNATURE');

      // Mismatched subscription ID is rejected cleanly
      const validSig = crypto
        .createHmac('sha256', String(config.razorpayKeySecret))
        .update(`${reRzpId}|pay_sub_test01`)
        .digest('hex');
      const mismatchRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeA}/billing/subscriptions/${reLocalId}/verify`,
        headers: { Authorization: `Bearer ${ownerAJwt}` },
        body: {
          razorpaySubscriptionId: 'sub_wrong_999',
          razorpayPaymentId: 'pay_sub_test01',
          razorpaySignature: validSig
        }
      });
      assert.equal(mismatchRes.statusCode, 400);
      assert.equal(mismatchRes.json.code, 'SUBSCRIPTION_MISMATCH');

      // Authoritative fetch returning authenticated keeps AUTHORISED_PENDING_ACTIVATION (never fakes ACTIVE)
      providerSubs.set(reRzpId, {
        ...providerSubs.get(reRzpId)!,
        status: 'authenticated'
      });
      const authOnlyRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeA}/billing/subscriptions/${reLocalId}/verify`,
        headers: { Authorization: `Bearer ${ownerAJwt}` },
        body: {
          razorpaySubscriptionId: reRzpId,
          razorpayPaymentId: 'pay_sub_test01',
          razorpaySignature: validSig
        }
      });
      assert.equal(authOnlyRes.statusCode, 200);
      assert.equal(authOnlyRes.json.subscription.localStatus, 'AUTHORISED_PENDING_ACTIVATION');
      assert.equal(authOnlyRes.json.subscription.hasActiveEntitlement, false);

      // Authoritative fetch returning active promotes to ACTIVE, records idempotent invoice, persists on refresh
      const nowSec = Math.floor(Date.now() / 1000);
      providerSubs.set(reRzpId, {
        ...providerSubs.get(reRzpId)!,
        status: 'active',
        paid_count: 1,
        current_start: nowSec,
        current_end: nowSec + 365 * 86400,
        charge_at: nowSec + 365 * 86400
      });
      const activeRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeA}/billing/subscriptions/${reLocalId}/verify`,
        headers: { Authorization: `Bearer ${ownerAJwt}` },
        body: {
          razorpaySubscriptionId: reRzpId,
          razorpayPaymentId: 'pay_sub_test01',
          razorpaySignature: validSig
        }
      });
      assert.equal(activeRes.statusCode, 200);
      assert.equal(activeRes.json.subscription.localStatus, 'ACTIVE');
      assert.equal(activeRes.json.subscription.hasActiveEntitlement, true);

      const refreshCheck = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeA}/billing`,
        headers: { Authorization: `Bearer ${ownerAJwt}` }
      });
      assert.equal(refreshCheck.statusCode, 200);
      assert.equal(refreshCheck.json.currentSubscription.localStatus, 'ACTIVE');
      assert.equal(refreshCheck.json.hasActiveEntitlement, true);
      assert.ok(refreshCheck.json.invoices.some((inv: any) => inv.razorpayPaymentId === 'pay_sub_test01'));
    });

    await runCase('11. Billing rate limit returns 429 BILLING_RATE_LIMITED with Retry-After via Redis', async () => {
      // Store B currently has only CREATION_FAILED; hit create 11 times with invalid planId?
      // Rate limiter runs BEFORE body validation on POST /billing/subscriptions for Store B!
      let hit429 = false;
      for (let i = 0; i < 12; i++) {
        const res = await httpRequest({
          port: apiPort,
          method: 'POST',
          path: `/api/v1/seller/stores/${storeB}/billing/subscriptions`,
          headers: { Authorization: `Bearer ${ownerBJwt}` },
          body: { planId: 'not-a-uuid' }
        });
        if (res.statusCode === 429) {
          hit429 = true;
          assert.equal(res.json.code, 'BILLING_RATE_LIMITED');
          assert.ok(res.headers['retry-after']);
          break;
        }
      }
      assert.ok(hit429, 'Excessive subscription mutation calls must trigger 429 BILLING_RATE_LIMITED');
    });
  } finally {
    for (const cleanup of cleanups.reverse()) {
      await cleanup().catch(() => {});
    }
    for (const pool of pools) {
      await pool.end().catch(() => {});
    }
    for (const c of containers) {
      await runDocker(['rm', '-f', c]).catch(() => {});
    }
  }

  if (failures > 0) {
    console.error(`\nPhase 2.4A live subscription suite failed (${failures} failure(s)).`);
    process.exit(1);
  }
  console.log('\nALL 11 PHASE 2.4A LIVE SUBSCRIPTION INTEGRATION CASES PASSED.');
}

main().catch((err) => {
  console.error('LIVE SUITE FATAL ERROR:', err);
  process.exit(1);
});
