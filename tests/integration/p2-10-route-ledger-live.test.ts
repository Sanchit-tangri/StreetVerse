/**
 * Phase 2.10 Live PostgreSQL + Express Integration Suite:
 * End-to-End Flow A (Subscriptions) + Flow B (Buyer Payments) + Workstream C
 * (Razorpay Route Linked Accounts, Marketplace Ledger, Idempotent Settlements,
 *  Timeout Reconciliation, Pre/Post-Transfer Refunds & Reversals, Route Webhooks,
 *  and Multi-Tenant / RBAC Isolation).
 *
 * Uses strictly isolated, ephemeral Docker PostgreSQL & Redis containers on dynamic
 * free ports and deterministic mocked Razorpay HTTP client boundaries.
 * Never touches live Razorpay, real money, or existing dev containers.
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net, { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import jwt from 'jsonwebtoken';
import { startGatewayServer } from '../../services/api-gateway/src/app';
import { GatewayConfig } from '../../services/api-gateway/src/config/env';
import { createStrictPgPool, StrictPgPool } from '../../services/api-gateway/src/db/postgres';
import { runMerchantMigrations } from '../../services/api-gateway/src/db/migrations';
import {
  RazorpayClient,
  RazorpayLinkedAccountEntity,
  RazorpayOrderEntity,
  RazorpayPaymentEntity,
  RazorpayPlanEntity,
  RazorpayProviderError,
  RazorpayRefundEntity,
  RazorpayRouteProductEntity,
  RazorpayStakeholderEntity,
  RazorpaySubscriptionEntity,
  RazorpayTransferEntity,
  RazorpayTransferReversalEntity,
  resolveRazorpayCredentials
} from '../../services/api-gateway/src/services/razorpayClient';
import { processRouteWebhookBatch } from '../../services/api-gateway/src/services/marketplaceSettlement';
import {
  ADMIN_ACCOUNT_PRINCIPAL_TYPE,
  SELLER_ACCOUNT_PRINCIPAL_TYPE
} from '../../services/api-gateway/src/middleware/authJwt';

const execFileAsync = promisify(execFile);
const RESERVED_PORTS = new Set([3000, 3001, 5000, 5432, 5433, 5434, 6379, 6380, 8000]);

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

async function httpRequest(options: {
  port: number;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
  rawBody?: Buffer;
}): Promise<{ statusCode: number; json: any }> {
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
          ...(payloadBuf ? { 'Content-Type': 'application/json', 'Content-Length': String(payloadBuf.length) } : {}),
          ...(options.headers || {})
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: any = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = { rawText: text };
          }
          resolve({ statusCode: res.statusCode ?? 0, json });
        });
      }
    );
    req.on('error', reject);
    if (payloadBuf) req.write(payloadBuf);
    req.end();
  });
}

function signCheckoutHmac(orderId: string, paymentId: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');
}

function signWebhookHmac(rawBody: Buffer, secret: string): string {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

class MockRouteRazorpayClient implements RazorpayClient {
  readonly mode: 'test' | 'live' = 'test';
  private orderSeq = 0;
  private paySeq = 0;
  private transferSeq = 0;
  private refundSeq = 0;
  private reversalSeq = 0;
  private acctSeq = 0;

  public orders = new Map<string, RazorpayOrderEntity>();
  public payments = new Map<string, RazorpayPaymentEntity>();
  public accounts = new Map<string, RazorpayLinkedAccountEntity>();
  public products = new Map<string, RazorpayRouteProductEntity>();
  public paymentTransfers = new Map<string, RazorpayTransferEntity[]>();
  public transfersById = new Map<string, RazorpayTransferEntity>();

  public transferCallsCount = 0;
  public linkedAccountApiCreateCalls = 0;
  public lastCreateLinkedAccountParams: Record<string, unknown> | null = null;
  public simulateTimeoutThenSucceedTransfer = false;
  public simulateNextTransferStatus: 'created' | 'pending' | 'processed' = 'processed';
  public forceInsufficientReversalBalance = false;

  constructor(private readonly keyId: string, private readonly keySecret: string) {}

  isConfigured(): boolean {
    try {
      resolveRazorpayCredentials({
        razorpayMode: this.mode,
        razorpayKeyId: this.keyId,
        razorpayKeySecret: this.keySecret
      });
      return true;
    } catch {
      return false;
    }
  }

  async fetchPlan(planId: string): Promise<RazorpayPlanEntity> {
    return {
      id: planId,
      entity: 'plan',
      interval: 1,
      period: 'monthly',
      item: { name: 'Starter', amount: 29900, currency: 'INR' }
    };
  }
  async createSubscription(): Promise<RazorpaySubscriptionEntity> {
    throw new RazorpayProviderError('PROVIDER_NOT_FOUND', 404, 'Not exercised here');
  }
  async fetchSubscription(): Promise<RazorpaySubscriptionEntity> {
    throw new RazorpayProviderError('PROVIDER_NOT_FOUND', 404, 'Not exercised here');
  }
  async cancelSubscription(): Promise<RazorpaySubscriptionEntity> {
    throw new RazorpayProviderError('PROVIDER_NOT_FOUND', 404, 'Not exercised here');
  }

  async createOrder(params: {
    amountMinor: number;
    currency: 'INR';
    receipt: string;
    notes?: Record<string, string>;
  }): Promise<RazorpayOrderEntity> {
    const id = `order_mock_${++this.orderSeq}`;
    const ord: RazorpayOrderEntity = {
      id,
      entity: 'order',
      amount: params.amountMinor,
      amount_paid: 0,
      amount_due: params.amountMinor,
      currency: params.currency,
      receipt: params.receipt,
      status: 'created',
      notes: params.notes || {}
    };
    this.orders.set(id, ord);
    return { ...ord };
  }

  async fetchOrder(orderId: string): Promise<RazorpayOrderEntity> {
    const o = this.orders.get(orderId);
    if (!o) throw new RazorpayProviderError('PROVIDER_NOT_FOUND', 404, 'Order missing');
    return { ...o };
  }

  async fetchPayment(paymentId: string): Promise<RazorpayPaymentEntity> {
    const p = this.payments.get(paymentId);
    if (!p) throw new RazorpayProviderError('PROVIDER_NOT_FOUND', 404, 'Payment missing');
    return { ...p };
  }

  async findOrdersByReceipt(receipt: string): Promise<RazorpayOrderEntity[]> {
    return [...this.orders.values()].filter((o) => o.receipt === receipt);
  }

  seedCapturedPayment(orderId: string, amountMinor: number): RazorpayPaymentEntity {
    const id = `pay_mock_${++this.paySeq}`;
    const p: RazorpayPaymentEntity = {
      id,
      entity: 'payment',
      amount: amountMinor,
      currency: 'INR',
      status: 'captured',
      order_id: orderId,
      method: 'upi',
      captured: true
    };
    this.payments.set(id, p);
    return { ...p };
  }

  async createLinkedAccount(params: {
    email: string;
    phone: string;
    legalBusinessName: string;
    businessType: string;
    contactName: string;
    referenceId: string;
    profile?: Record<string, unknown>;
    legalInfo?: { pan?: string; gst?: string };
    notes?: Record<string, string>;
  }): Promise<RazorpayLinkedAccountEntity> {
    this.linkedAccountApiCreateCalls++;
    this.lastCreateLinkedAccountParams = params as unknown as Record<string, unknown>;
    const id = `acc_mock_${++this.acctSeq}`;
    const entity: RazorpayLinkedAccountEntity = {
      id,
      type: 'route',
      status: 'created',
      email: params.email,
      phone: params.phone,
      legal_business_name: params.legalBusinessName,
      business_type: params.businessType,
      reference_id: params.referenceId
    };
    this.accounts.set(id, entity);
    return { ...entity };
  }

  async fetchLinkedAccount(accountId: string): Promise<RazorpayLinkedAccountEntity> {
    const acc = this.accounts.get(accountId);
    if (!acc) throw new RazorpayProviderError('PROVIDER_NOT_FOUND', 404, 'Linked account not found');
    return { ...acc };
  }

  async createStakeholder(accountId: string, params: { name: string; email: string }): Promise<RazorpayStakeholderEntity> {
    return {
      id: `sth_${accountId}`,
      entity: 'stakeholder',
      name: params.name,
      email: params.email
    };
  }

  async requestRouteProduct(accountId: string): Promise<RazorpayRouteProductEntity> {
    const prodId = `prd_${accountId}`;
    const prod: RazorpayRouteProductEntity = {
      id: prodId,
      product_name: 'route',
      activation_status: 'requested'
    };
    this.products.set(prodId, prod);
    return { ...prod };
  }

  async fetchRouteProduct(_accountId: string, productId: string): Promise<RazorpayRouteProductEntity> {
    const p = this.products.get(productId);
    if (!p) throw new RazorpayProviderError('PROVIDER_NOT_FOUND', 404, 'Route product missing');
    return { ...p };
  }

  async updateRouteProduct(_accountId: string, productId: string): Promise<RazorpayRouteProductEntity> {
    const prod: RazorpayRouteProductEntity = {
      id: productId,
      product_name: 'route',
      activation_status: 'under_review'
    };
    this.products.set(productId, prod);
    return { ...prod };
  }

  async createPaymentTransfer(
    paymentId: string,
    params: { transfers: Array<{ account: string; amount: number; currency: 'INR'; notes?: Record<string, string> }> }
  ): Promise<{ entity: string; count: number; items: RazorpayTransferEntity[] }> {
    this.transferCallsCount++;
    const req = params.transfers[0];
    const nextStatus = this.simulateNextTransferStatus;
    this.simulateNextTransferStatus = 'processed';
    const trf: RazorpayTransferEntity = {
      id: `trf_mock_${++this.transferSeq}`,
      entity: 'transfer',
      status: nextStatus,
      source: paymentId,
      recipient: req.account,
      amount: req.amount,
      currency: 'INR',
      fees: 295,
      tax: 53,
      settlement_status: 'pending',
      notes: req.notes
    };
    const arr = this.paymentTransfers.get(paymentId) ?? [];
    arr.push(trf);
    this.paymentTransfers.set(paymentId, arr);
    this.transfersById.set(trf.id, trf);

    if (this.simulateTimeoutThenSucceedTransfer) {
      this.simulateTimeoutThenSucceedTransfer = false;
      throw new RazorpayProviderError('PROVIDER_TIMEOUT', 504, 'Simulated transfer network timeout after server creation');
    }

    return { entity: 'collection', count: 1, items: [{ ...trf }] };
  }

  async fetchPaymentTransfers(paymentId: string): Promise<RazorpayTransferEntity[]> {
    return (this.paymentTransfers.get(paymentId) ?? []).map((t) => ({ ...t }));
  }

  async fetchTransfer(
    transferId: string,
    _options?: { expandRecipientSettlement?: boolean }
  ): Promise<RazorpayTransferEntity> {
    const trf = this.transfersById.get(transferId);
    if (!trf) throw new RazorpayProviderError('PROVIDER_NOT_FOUND', 404, 'Transfer missing');
    return { ...trf };
  }

  async createTransferReversal(
    transferId: string,
    params: { amount: number; notes?: Record<string, string> }
  ): Promise<RazorpayTransferReversalEntity> {
    if (this.forceInsufficientReversalBalance) {
      throw new RazorpayProviderError(
        'PROVIDER_BAD_REQUEST',
        400,
        'Insufficient linked account balance for transfer reversal.'
      );
    }
    return {
      id: `trfrv_mock_${++this.reversalSeq}`,
      entity: 'reversal',
      transfer_id: transferId,
      amount: params.amount,
      currency: 'INR',
      status: 'processed',
      notes: params.notes
    };
  }

  async createPaymentRefund(
    paymentId: string,
    params: { amount?: number; notes?: Record<string, string> }
  ): Promise<RazorpayRefundEntity> {
    const payment = this.payments.get(paymentId);
    const amt = params.amount ?? payment?.amount ?? 0;
    return {
      id: `rfnd_mock_${++this.refundSeq}`,
      entity: 'refund',
      payment_id: paymentId,
      amount: amt,
      currency: 'INR',
      status: 'processed',
      notes: params.notes
    };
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
      console.error(`FAIL: ${name}:`, err);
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

    const custContainer = `sv-p210-cust-${runId}`;
    const merchContainer = `sv-p210-merch-${runId}`;
    const redisContainer = `sv-p210-redis-${runId}`;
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
      'Disposable Postgres containers failed readiness check'
    );

    const repoRoot = path.resolve(__dirname, '..', '..');
    await custPool.query(fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/customer-db/schema.sql'), 'utf8'));
    await merchPool.query(fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/merchant-db/schema.sql'), 'utf8'));
    const migRes = await runMerchantMigrations(merchPool);
    assert.equal(migRes.routeLedger015.immutabilityTriggerReady, true);

    const kycDir = fs.mkdtempSync(path.join(os.tmpdir(), `sv-p210-kyc-${runId}-`));
    cleanups.push(async () => fs.rmSync(kycDir, { recursive: true, force: true }));

    const jwtSecret = 'phase-210-live-route-ledger-secret-32chars!!';
    const routeWebhookSecret = 'whsec_p210_route_secret';
    const keyId = 'rzp_test_p210KeyId';
    const keySecret = 'rzp_test_p210KeySecretValue';

    const mockClient = new MockRouteRazorpayClient(keyId, keySecret);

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
      razorpaySubscriptionWebhookSecret: 'whsec_p210_sub',
      razorpayPaymentWebhookSecret: 'whsec_p210_pay',
      razorpayRouteWebhookSecret: routeWebhookSecret,
      razorpayRouteEnabled: false, // Initially disabled to verify fail-closed
      razorpayRouteLinkedAccountApiEnabled: false, // Default Dashboard-assisted Linked Account creation
      platformCommissionEnabled: false,
      platformCommissionBps: 0,
      subscriptionWorkerEnabled: false,
      orderPaymentWorkerEnabled: false,
      routeWorkerEnabled: false,
      deliverySimulationEnabled: false
    };

    const server = await startGatewayServer(config, {
      customerPool: custPool,
      merchantPool: merchPool,
      razorpayClient: mockClient,
      enableRedisAdapter: false,
      startNotificationWorker: false,
      startSubscriptionWorker: false,
      startOrderPaymentWorker: false,
      startRouteWorker: false,
      skipMigrations: true
    });
    cleanups.push(async () => {
      await server.shutdown({ timeoutMs: 3000 });
    });

    // Seed Buyer, Seller A (Owner + Staff), Seller B (Owner), Stores, Admin
    const buyerId = crypto.randomUUID();
    const sellerAOwnerId = crypto.randomUUID();
    const sellerAStaffId = crypto.randomUUID();
    const sellerBOwnerId = crypto.randomUUID();
    const storeAId = crypto.randomUUID();
    const storeBId = crypto.randomUUID();
    const adminId = crypto.randomUUID();

    await custPool.query(
      `INSERT INTO users (id, full_name, email, phone, is_verified)
       VALUES ($1, 'Test Buyer', 'buyer.p210@example.com', '9800000001', true)`,
      [buyerId]
    );
    await merchPool.query(
      `INSERT INTO seller_accounts (id, email, phone, is_email_verified, status)
       VALUES ($1, 'owner.a@example.com', '9800000011', true, 'ACTIVE'),
              ($2, 'staff.a@example.com', '9800000012', true, 'ACTIVE'),
              ($3, 'owner.b@example.com', '9800000013', true, 'ACTIVE')`,
      [sellerAOwnerId, sellerAStaffId, sellerBOwnerId]
    );
    await merchPool.query(
      `INSERT INTO merchants (id, business_name, category, owner_phone, is_verified, upi_vpa, address, pincode, latitude, longitude, is_open)
       VALUES ($1, 'Kirana Store A', 'GROCERY', '9800000011', true, 'a@upi', 'Lane 1', '411001', 18.52, 73.85, true),
              ($2, 'Kirana Store B', 'GROCERY', '9800000013', true, 'b@upi', 'Lane 2', '411001', 18.52, 73.85, true)`,
      [storeAId, storeBId]
    );
    await merchPool.query(
      `INSERT INTO store_memberships (merchant_id, seller_account_id, role, status)
       VALUES ($1, $2, 'OWNER', 'ACTIVE'),
              ($1, $3, 'STAFF', 'ACTIVE'),
              ($4, $5, 'OWNER', 'ACTIVE')`,
      [storeAId, sellerAOwnerId, sellerAStaffId, storeBId, sellerBOwnerId]
    );
    await merchPool.query(
      `INSERT INTO admin_accounts (id, email, full_name, password_hash, role, status)
       VALUES ($1, 'admin.p210@example.com', 'Finance Admin', 'hash', 'ADMIN', 'ACTIVE')`,
      [adminId]
    );

    const buyerToken = jwt.sign({ sub: buyerId, role: 'BUYER' }, jwtSecret, {
      issuer: config.jwtIssuer,
      audience: config.jwtBuyerAudience,
      expiresIn: '1h'
    });
    const ownerAToken = jwt.sign(
      { sub: sellerAOwnerId, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE },
      jwtSecret,
      { issuer: config.jwtIssuer, audience: config.jwtSellerAudience, expiresIn: '1h' }
    );
    const staffAToken = jwt.sign(
      { sub: sellerAStaffId, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE },
      jwtSecret,
      { issuer: config.jwtIssuer, audience: config.jwtSellerAudience, expiresIn: '1h' }
    );
    const ownerBToken = jwt.sign(
      { sub: sellerBOwnerId, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE },
      jwtSecret,
      { issuer: config.jwtIssuer, audience: config.jwtSellerAudience, expiresIn: '1h' }
    );
    const adminToken = jwt.sign(
      { sub: adminId, principalType: ADMIN_ACCOUNT_PRINCIPAL_TYPE, role: 'ADMIN' },
      jwtSecret,
      { issuer: config.jwtIssuer, audience: config.jwtAdminAudience!, expiresIn: '1h' }
    );

    const authHeader = (tok: string) => ({ Authorization: `Bearer ${tok}` });

    async function seedAcceptedUpiOrder(opts: {
      storeId: string;
      totalMinor: number;
      deliveryFeeConfigured: boolean;
    }): Promise<string> {
      const orderId = crypto.randomUUID();
      await merchPool.query(
        `INSERT INTO buyer_orders
           (id, buyer_id, store_id, buyer_snapshot, address_snapshot, payment_method, payment_status, status,
            subtotal_minor, delivery_fee_status, delivery_fee_minor, total_minor)
         VALUES ($1, $2, $3, '{}'::jsonb, '{}'::jsonb, 'UPI', 'PENDING', 'ACCEPTED',
                 $4, $5, $6, $4)`,
        [
          orderId,
          buyerId,
          opts.storeId,
          opts.totalMinor,
          opts.deliveryFeeConfigured ? 'CONFIGURED' : 'UNCONFIGURED',
          opts.deliveryFeeConfigured ? 0 : null
        ]
      );
      return orderId;
    }

    let capturedOrderId1 = '';
    let obligationId1 = '';
    let capturedOrderId2 = '';
    let obligationId2 = '';

    // 1. Fail-closed UNCONFIGURED delivery fee + Route flag off + Capture ledger recording
    await runCase('1. Capture creates ledger obligation (commission=0 UNCONFIGURED) while UNCONFIGURED fee stays blocked', async () => {
      const unfinalizedOrderId = await seedAcceptedUpiOrder({
        storeId: storeAId,
        totalMinor: 15000,
        deliveryFeeConfigured: false
      });
      const blockedPay = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${unfinalizedOrderId}/payment`,
        headers: authHeader(buyerToken),
        body: { idempotencyKey: 'idem-unfinalized-1' }
      });
      assert.equal(blockedPay.statusCode, 409);
      assert.equal(blockedPay.json.code, 'PAYMENT_TOTAL_UNFINALIZED');

      // Now finalized order
      capturedOrderId1 = await seedAcceptedUpiOrder({
        storeId: storeAId,
        totalMinor: 25000,
        deliveryFeeConfigured: true
      });
      const createRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${capturedOrderId1}/payment`,
        headers: authHeader(buyerToken),
        body: { idempotencyKey: 'idem-capture-ord1' }
      });
      assert.equal(createRes.statusCode, 201);
      const rzpOrderId = createRes.json.checkout.razorpayOrderId;
      const rzpPay = mockClient.seedCapturedPayment(rzpOrderId, 25000);
      const sig = signCheckoutHmac(rzpOrderId, rzpPay.id, keySecret);

      const verifyRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${capturedOrderId1}/payment/verify`,
        headers: authHeader(buyerToken),
        body: { razorpayOrderId: rzpOrderId, razorpayPaymentId: rzpPay.id, razorpaySignature: sig }
      });
      assert.equal(verifyRes.statusCode, 200, `verifyRes=${JSON.stringify(verifyRes.json)}`);

      const oblRes = await merchPool.query(
        `SELECT * FROM marketplace_settlement_obligations WHERE order_id = $1`,
        [capturedOrderId1]
      );
      assert.equal(oblRes.rows.length, 1);
      obligationId1 = String(oblRes.rows[0].id);
      assert.equal(Number(oblRes.rows[0].gross_amount_minor), 25000);
      assert.equal(Number(oblRes.rows[0].platform_commission_minor), 0);
      assert.equal(oblRes.rows[0].commission_status, 'UNCONFIGURED');
      assert.equal(Number(oblRes.rows[0].seller_payable_minor), 25000);
      assert.equal(oblRes.rows[0].settlement_status, 'PENDING_ELIGIBILITY');

      // Ledger append-only trigger check
      const ledRes = await merchPool.query(
        `SELECT id, entry_type FROM financial_ledger_entries WHERE obligation_id = $1 ORDER BY created_at ASC`,
        [obligationId1]
      );
      assert.equal(ledRes.rows.length, 2);
      assert.equal(ledRes.rows[0].entry_type, 'PAYMENT_CAPTURED');
      assert.equal(ledRes.rows[1].entry_type, 'SELLER_PAYABLE_RECORDED');

      await assert.rejects(
        () => merchPool.query(`UPDATE financial_ledger_entries SET amount_minor = 999 WHERE id = $1`, [ledRes.rows[0].id]),
        /append-only/
      );
      await assert.rejects(
        () => merchPool.query(`DELETE FROM financial_ledger_entries WHERE id = $1`, [ledRes.rows[0].id]),
        /append-only/
      );

      // Route disabled rejects onboarding and transfer cleanly
      const onbDisabled = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeAId}/billing/payouts/onboarding`,
        headers: authHeader(ownerAToken),
        body: {
          legalBusinessName: 'Kirana Store A',
          businessType: 'proprietorship',
          contactName: 'Owner A',
          contactEmail: 'owner.a@example.com',
          contactPhone: '9800000011',
          beneficiaryName: 'Owner A',
          accountNumber: '1122334455667890',
          ifscCode: 'HDFC0001234'
        }
      });
      assert.equal(onbDisabled.statusCode, 503);
      assert.equal(onbDisabled.json.code, 'ROUTE_NOT_ENABLED');

      const trfDisabled = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/finance/obligations/${obligationId1}/transfer`,
        headers: authHeader(adminToken),
        body: {}
      });
      assert.equal(trfDisabled.statusCode, 503);
      assert.equal(trfDisabled.json.code, 'ROUTE_NOT_ENABLED');
    });

    // Enable Route flag dynamically for Route onboarding, webhook activation, transfer & refund suites
    config.razorpayRouteEnabled = true;

    // 2. Dashboard-assisted Onboarding + StreetVerse KYC vs Route activation decoupling + Admin link + Webhook Activation
    await runCase('2. Dashboard-assisted Route onboarding avoids unenabled /v2/accounts API & separates KYC from Route activation', async () => {
      // Verified store without Route activation STILL blocked from transfer
      const trfNoAcct = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/finance/obligations/${obligationId1}/transfer`,
        headers: authHeader(adminToken),
        body: {}
      });
      assert.equal(trfNoAcct.statusCode, 409);
      assert.equal(trfNoAcct.json.code, 'LINKED_ACCOUNT_NOT_CONFIGURED');

      const onbRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeAId}/billing/payouts/onboarding`,
        headers: authHeader(ownerAToken),
        body: {
          legalBusinessName: 'Kirana Store A Pvt',
          businessType: 'proprietorship',
          contactName: 'Owner A',
          contactEmail: 'owner.a@example.com',
          contactPhone: '9800000011',
          beneficiaryName: 'Owner A',
          bankAccountLast4Hint: '7890',
          bankIfscPrefixHint: 'HDFC',
          pan: 'ABCDE1234F'
        }
      });
      assert.equal(onbRes.statusCode, 200);
      assert.equal(onbRes.json.payoutAccount.onboardingMode, 'DASHBOARD_MANUAL');
      assert.equal(onbRes.json.payoutAccount.onboardingStatus, 'PENDING_DASHBOARD_CREATION');
      assert.equal(onbRes.json.payoutAccount.activationStatus, 'INACTIVE');
      assert.equal(onbRes.json.payoutAccount.razorpayAccountId, null);
      assert.equal(onbRes.json.payoutAccount.bankAccountLast4, '7890');
      assert.equal(onbRes.json.payoutAccount.bankIfscPrefix, 'HDFC••••');
      assert.equal(onbRes.json.payoutAccount.legalPanLast4, '234F');
      assert.equal(
        mockClient.linkedAccountApiCreateCalls,
        0,
        'Default Dashboard-assisted mode must NOT call POST /v2/accounts'
      );

      // Verify raw PAN is nowhere in DB row JSON summary
      const rawCheck = await merchPool.query(
        `SELECT provider_payload_summary::text AS txt FROM seller_payout_accounts WHERE merchant_id = $1`,
        [storeAId]
      );
      assert.ok(!rawCheck.rows[0].txt.includes('ABCDE1234F'));

      // Transfer STILL blocked while waiting for Razorpay Dashboard creation
      const trfAwaitDash = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/finance/obligations/${obligationId1}/transfer`,
        headers: authHeader(adminToken),
        body: {}
      });
      assert.equal(trfAwaitDash.statusCode, 409);
      assert.equal(trfAwaitDash.json.code, 'LINKED_ACCOUNT_NOT_CONFIGURED');

      // Admin creates acc_DashStoreA01 in Razorpay Dashboard & links it via Admin endpoint
      const rzpAccountId = 'acc_DashStoreA01';
      const rzpProductId = 'prd_DashStoreA01';
      mockClient.accounts.set(rzpAccountId, {
        id: rzpAccountId,
        type: 'route',
        status: 'created',
        legal_business_name: 'Kirana Store A Pvt'
      });
      mockClient.products.set(rzpProductId, {
        id: rzpProductId,
        product_name: 'route',
        activation_status: 'under_review'
      });

      const linkRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/finance/stores/${storeAId}/payout-account/link`,
        headers: authHeader(adminToken),
        body: {
          razorpayAccountId: rzpAccountId,
          razorpayProductId: rzpProductId,
          dashboardConfirmedActivated: false
        }
      });
      assert.equal(linkRes.statusCode, 200);
      assert.equal(linkRes.json.payoutAccount.razorpayAccountId, rzpAccountId);
      assert.equal(linkRes.json.payoutAccount.verificationSource, 'RAZORPAY_API');
      assert.equal(linkRes.json.payoutAccount.onboardingStatus, 'UNDER_REVIEW');
      assert.equal(linkRes.json.payoutAccount.activationStatus, 'PENDING_KYC');

      // Transfer STILL blocked while UNDER_REVIEW / PENDING_KYC
      const trfPending = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/finance/obligations/${obligationId1}/transfer`,
        headers: authHeader(adminToken),
        body: {}
      });
      assert.equal(trfPending.statusCode, 409);
      assert.equal(trfPending.json.code, 'LINKED_ACCOUNT_NOT_ACTIVATED');

      // Bad signature fails Route webhook cleanly
      const badHook = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: '/api/v1/webhooks/razorpay/route',
        headers: { 'x-razorpay-signature': '0'.repeat(64) },
        body: { event: 'product.route.activated' }
      });
      assert.equal(badHook.statusCode, 400);

      // Signed Route webhook activates Linked Account -> worker upgrades obligation to ELIGIBLE
      const hookPayload = {
        id: 'evt_route_act_1',
        event: 'product.route.activated',
        payload: {
          account: { entity: { id: rzpAccountId, status: 'activated' } },
          product: { entity: { id: rzpProductId, account_id: rzpAccountId, activation_status: 'activated' } }
        }
      };
      const rawBuf = Buffer.from(JSON.stringify(hookPayload), 'utf8');
      const validSig = signWebhookHmac(rawBuf, routeWebhookSecret);

      const hook1 = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: '/api/v1/webhooks/razorpay/route',
        headers: { 'x-razorpay-signature': validSig, 'x-razorpay-event-id': 'evt_route_act_1' },
        rawBody: rawBuf
      });
      assert.equal(hook1.statusCode, 200);
      assert.equal(hook1.json.deduplicated, false);

      // Replay deduplication
      const hook2 = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: '/api/v1/webhooks/razorpay/route',
        headers: { 'x-razorpay-signature': validSig, 'x-razorpay-event-id': 'evt_route_act_1' },
        rawBody: rawBuf
      });
      assert.equal(hook2.statusCode, 200);
      assert.equal(hook2.json.deduplicated, true);

      const batchStats = await processRouteWebhookBatch(merchPool);
      assert.equal(batchStats.processedCount, 1);

      const oblAfter = await merchPool.query(
        `SELECT settlement_status FROM marketplace_settlement_obligations WHERE id = $1`,
        [obligationId1]
      );
      assert.equal(oblAfter.rows[0].settlement_status, 'ELIGIBLE');
    });

    // 3. Timeout during transfer -> RECONCILIATION_REQUIRED -> Reconcile without duplicate transfer
    await runCase('3. Transfer timeout flags RECONCILIATION_REQUIRED and reconciles without creating duplicate provider transfer', async () => {
      mockClient.simulateTimeoutThenSucceedTransfer = true;

      const timedOutTrf = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/finance/obligations/${obligationId1}/transfer`,
        headers: authHeader(adminToken),
        body: { idempotencyKey: 'idem-trf-ord1-timeout' }
      });
      assert.equal(timedOutTrf.statusCode, 201);
      assert.equal(timedOutTrf.json.reconciliationRequired, true);
      assert.equal(timedOutTrf.json.obligation.settlementStatus, 'RECONCILIATION_REQUIRED');

      // Blind retry while RECONCILIATION_REQUIRED is refused cleanly (never double-transfers!)
      const retryBlocked = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/finance/obligations/${obligationId1}/transfer`,
        headers: authHeader(adminToken),
        body: { idempotencyKey: 'idem-trf-ord1-different-key' }
      });
      assert.equal(retryBlocked.statusCode, 409);
      assert.equal(retryBlocked.json.code, 'SETTLEMENT_IN_PROGRESS_OR_RECONCILIATION');

      // Reconcile resolves pre-existing transfer on provider cleanly (transferCallsCount stays 1!)
      const recRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/finance/obligations/${obligationId1}/reconcile`,
        headers: authHeader(adminToken),
        body: {}
      });
      assert.equal(recRes.statusCode, 200);
      assert.equal(recRes.json.reconciled, true);
      assert.equal(recRes.json.resolvedStatus, 'TRANSFERRED');
      assert.ok(recRes.json.razorpayTransferId);
      assert.equal(mockClient.transferCallsCount, 1);
    });

    // 4. Refunds & Reversals (Post-transfer insufficient balance vs Clawback, and Pre-transfer refund)
    await runCase('4. Post-transfer refund checks insufficient balance, handles reversal/clawback, and surfaces to Buyer UI API', async () => {
      // Simulate seller linked account having insufficient balance
      mockClient.forceInsufficientReversalBalance = true;
      const failRev = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/finance/orders/${capturedOrderId1}/refund`,
        headers: authHeader(adminToken),
        body: { reason: 'Damaged items', idempotencyKey: 'idem-ref-fail-1' }
      });
      assert.equal(failRev.statusCode, 409);
      assert.equal(failRev.json.code, 'INSUFFICIENT_SELLER_BALANCE_FOR_REVERSAL');

      // Now recover balance and execute full post-transfer refund + reversal cleanly
      mockClient.forceInsufficientReversalBalance = false;
      const okRef = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/finance/orders/${capturedOrderId1}/refund`,
        headers: authHeader(adminToken),
        body: { reason: 'Full refund approved', idempotencyKey: 'idem-ref-ok-1' }
      });
      assert.equal(okRef.statusCode, 201);
      assert.equal(okRef.json.refund.refundStatus, 'PROCESSED');
      assert.equal(okRef.json.refund.reversalStatus, 'PROCESSED');
      assert.equal(okRef.json.obligation.settlementStatus, 'REFUNDED_AND_REVERSED');
      assert.equal(okRef.json.obligation.refundedAmountMinor, 25000);
      assert.equal(okRef.json.obligation.reversedAmountMinor, 25000);

      // Buyer payment status endpoint shows refundSummary
      const buyerPayRes = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/orders/${capturedOrderId1}/payment`,
        headers: authHeader(buyerToken)
      });
      assert.equal(buyerPayRes.statusCode, 200);
      assert.equal(buyerPayRes.json.payment.refundSummary.totalRefundedMinor, 25000);
      assert.equal(buyerPayRes.json.payment.refundSummary.refunds.length, 1);

      // Pre-transfer refund flow on Order 2
      capturedOrderId2 = await seedAcceptedUpiOrder({
        storeId: storeAId,
        totalMinor: 12000,
        deliveryFeeConfigured: true
      });
      const c2 = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${capturedOrderId2}/payment`,
        headers: authHeader(buyerToken),
        body: { idempotencyKey: 'idem-cap-ord2' }
      });
      const p2 = mockClient.seedCapturedPayment(c2.json.checkout.razorpayOrderId, 12000);
      const s2 = signCheckoutHmac(c2.json.checkout.razorpayOrderId, p2.id, keySecret);
      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${capturedOrderId2}/payment/verify`,
        headers: authHeader(buyerToken),
        body: { razorpayOrderId: c2.json.checkout.razorpayOrderId, razorpayPaymentId: p2.id, razorpaySignature: s2 }
      });

      const preRef = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/finance/orders/${capturedOrderId2}/refund`,
        headers: authHeader(adminToken),
        body: { reason: 'Cancelled before payout', idempotencyKey: 'idem-preref-ord2' }
      });
      assert.equal(preRef.statusCode, 201);
      assert.equal(preRef.json.refund.reversalRequired, false);
      assert.equal(preRef.json.refund.reversalStatus, 'NOT_REQUIRED');
      assert.equal(preRef.json.obligation.settlementStatus, 'REFUNDED_BEFORE_TRANSFER');
      obligationId2 = preRef.json.obligation.id;
      assert.ok(obligationId2);
    });

    // 5. Cross-tenant & RBAC Isolation
    await runCase('5. Cross-store isolation & STAFF/Buyer RBAC enforcement across Payout & Admin Finance routes', async () => {
      const staffBlocked = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeAId}/billing/payouts`,
        headers: authHeader(staffAToken)
      });
      assert.equal(staffBlocked.statusCode, 403);

      const storeBBlocked = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeAId}/billing/payouts`,
        headers: authHeader(ownerBToken)
      });
      assert.equal(storeBBlocked.statusCode, 403);

      const ownerAllowed = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${storeAId}/billing/payouts`,
        headers: authHeader(ownerAToken)
      });
      assert.equal(ownerAllowed.statusCode, 200);
      assert.equal(ownerAllowed.json.summary.capturedOrdersCount, 2);

      const buyerFinanceBlocked = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: '/api/v1/admin/finance/overview',
        headers: authHeader(buyerToken)
      });
      assert.ok(buyerFinanceBlocked.statusCode === 401 || buyerFinanceBlocked.statusCode === 403);

      const adminOverview = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: '/api/v1/admin/finance/overview',
        headers: authHeader(adminToken)
      });
      assert.equal(adminOverview.statusCode, 200);
      assert.equal(adminOverview.json.paymentsAndSettlementSummary.capturedOrdersCount, 2);
      assert.equal(adminOverview.json.paymentsAndSettlementSummary.grossCapturedMinor, 37000);
      assert.equal(adminOverview.json.paymentsAndSettlementSummary.refundedMinor, 37000);
    });

    // 6. Contract Parity: v2 API Toggle + Async Transfer ('created' -> TRANSFER_PENDING -> sync-transfer) + settlement.processed + transfer.reversed + refund.failed
    await runCase('6. Route v2 onboarding toggle, async transfer lifecycle, settlement.processed & webhook rollbacks', async () => {
      config.razorpayRouteLinkedAccountApiEnabled = true;

      const onbBRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${storeBId}/billing/payouts/onboarding`,
        headers: authHeader(ownerBToken),
        body: {
          legalBusinessName: 'Kirana Store B Pvt',
          businessType: 'proprietorship',
          contactName: 'Owner B',
          contactEmail: 'owner.b@example.com',
          contactPhone: '9800000013',
          beneficiaryName: 'Owner B',
          accountNumber: '9988776655443322',
          ifscCode: 'ICIC0001234',
          pan: 'XYZAB9876C',
          profileCategory: 'ecommerce',
          profileSubcategory: 'grocery',
          registeredAddress: {
            street1: '45 Market St',
            city: 'Pune',
            state: 'MH',
            postalCode: '411001'
          }
        }
      });
      assert.equal(onbBRes.statusCode, 200);
      assert.equal(onbBRes.json.payoutAccount.onboardingMode, 'ROUTE_V2_API');
      assert.equal(onbBRes.json.payoutAccount.verificationSource, 'RAZORPAY_API');
      assert.equal(mockClient.linkedAccountApiCreateCalls, 1);
      assert.ok((mockClient.lastCreateLinkedAccountParams as any)?.profile?.addresses?.registered);
      assert.equal((mockClient.lastCreateLinkedAccountParams as any)?.legalInfo?.pan, 'XYZAB9876C');

      const rawCheckB = await merchPool.query(
        `SELECT provider_payload_summary::text AS txt FROM seller_payout_accounts WHERE merchant_id = $1`,
        [storeBId]
      );
      assert.ok(!rawCheckB.rows[0].txt.includes('9988776655443322'));
      assert.ok(!rawCheckB.rows[0].txt.includes('XYZAB9876C'));

      const accBId = onbBRes.json.payoutAccount.razorpayAccountId;
      const prdBId = onbBRes.json.payoutAccount.razorpayProductId;

      const actBPayload = {
        id: 'evt_route_act_storeB',
        event: 'product.route.activated',
        payload: {
          account: { entity: { id: accBId, status: 'activated' } },
          product: { entity: { id: prdBId, account_id: accBId, activation_status: 'activated' } }
        }
      };
      const actBRaw = Buffer.from(JSON.stringify(actBPayload), 'utf8');
      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: '/api/v1/webhooks/razorpay/route',
        headers: { 'x-razorpay-signature': signWebhookHmac(actBRaw, routeWebhookSecret), 'x-razorpay-event-id': 'evt_route_act_storeB' },
        rawBody: actBRaw
      });
      await processRouteWebhookBatch(merchPool);

      // Order 3 on Store B: async 'created' transfer stays TRANSFER_PENDING until synced
      const order3Id = await seedAcceptedUpiOrder({
        storeId: storeBId,
        totalMinor: 35000,
        deliveryFeeConfigured: true
      });
      const c3 = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${order3Id}/payment`,
        headers: authHeader(buyerToken),
        body: { idempotencyKey: 'idem-cap-ord3' }
      });
      const p3 = mockClient.seedCapturedPayment(c3.json.checkout.razorpayOrderId, 35000);
      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${order3Id}/payment/verify`,
        headers: authHeader(buyerToken),
        body: {
          razorpayOrderId: c3.json.checkout.razorpayOrderId,
          razorpayPaymentId: p3.id,
          razorpaySignature: signCheckoutHmac(c3.json.checkout.razorpayOrderId, p3.id, keySecret)
        }
      });

      const obl3Res = await merchPool.query(
        `SELECT id FROM marketplace_settlement_obligations WHERE order_id = $1`,
        [order3Id]
      );
      const obligationId3 = String(obl3Res.rows[0].id);

      mockClient.simulateNextTransferStatus = 'created';
      const asyncTrf = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/finance/obligations/${obligationId3}/transfer`,
        headers: authHeader(adminToken),
        body: { idempotencyKey: 'idem-async-trf-3' }
      });
      assert.equal(asyncTrf.statusCode, 201);
      assert.equal(asyncTrf.json.obligation.settlementStatus, 'TRANSFER_PENDING');
      const rzpTrf3Id = String(asyncTrf.json.razorpayTransferId);
      assert.ok(rzpTrf3Id.startsWith('trf_mock_'));

      // Duplicate transfer while TRANSFER_PENDING is refused
      const dupAsync = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/finance/obligations/${obligationId3}/transfer`,
        headers: authHeader(adminToken),
        body: { idempotencyKey: 'idem-async-trf-3-dup' }
      });
      assert.equal(dupAsync.statusCode, 409);
      assert.equal(dupAsync.json.code, 'SETTLEMENT_IN_PROGRESS_OR_RECONCILIATION');

      // Advance transfer on provider to processed (bank settlement still pending) & sync via Admin endpoint
      mockClient.transfersById.set(rzpTrf3Id, {
        ...mockClient.transfersById.get(rzpTrf3Id)!,
        status: 'processed',
        fees: 410,
        tax: 74,
        settlement_status: 'pending',
        recipient_settlement_id: 'setl_bank_ord3'
      });

      const syncRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/finance/obligations/${obligationId3}/sync-transfer`,
        headers: authHeader(adminToken),
        body: {}
      });
      assert.equal(syncRes.statusCode, 200, `syncRes=${JSON.stringify(syncRes.json)}`);
      assert.equal(syncRes.json.obligation.settlementStatus, 'TRANSFERRED');
      assert.equal(syncRes.json.obligation.recipientSettlementStatus, 'PENDING');
      assert.equal(syncRes.json.obligation.recipientSettlementId, 'setl_bank_ord3');
      assert.equal(syncRes.json.obligation.providerTransferFeesMinor, 410);
      assert.equal(syncRes.json.obligation.providerTransferTaxMinor, 74);

      // Unsupported legacy transfer.settled webhook is ignored safely
      const bogusHookRaw = Buffer.from(
        JSON.stringify({ id: 'evt_bogus_1', event: 'transfer.settled', payload: { transfer: { entity: { id: rzpTrf3Id } } } }),
        'utf8'
      );
      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: '/api/v1/webhooks/razorpay/route',
        headers: { 'x-razorpay-signature': signWebhookHmac(bogusHookRaw, routeWebhookSecret), 'x-razorpay-event-id': 'evt_bogus_1' },
        rawBody: bogusHookRaw
      });
      const bogusStats = await processRouteWebhookBatch(merchPool);
      assert.equal(bogusStats.ignoredUnknownCount, 1);

      // Official settlement.processed webhook promotes recipient_settlement_status to SETTLED
      const settleRaw = Buffer.from(
        JSON.stringify({
          id: 'evt_setl_proc_3',
          event: 'settlement.processed',
          payload: { settlement: { entity: { id: 'setl_bank_ord3', status: 'processed', amount: 35000 } } }
        }),
        'utf8'
      );
      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: '/api/v1/webhooks/razorpay/route',
        headers: { 'x-razorpay-signature': signWebhookHmac(settleRaw, routeWebhookSecret), 'x-razorpay-event-id': 'evt_setl_proc_3' },
        rawBody: settleRaw
      });
      const setlStats = await processRouteWebhookBatch(merchPool);
      assert.equal(setlStats.processedCount, 1);

      const afterSettle = await merchPool.query(
        `SELECT recipient_settlement_status FROM marketplace_settlement_obligations WHERE id = $1`,
        [obligationId3]
      );
      assert.equal(afterSettle.rows[0].recipient_settlement_status, 'SETTLED');

      // Official transfer.reversed webhook updates reversed_amount_minor & writes TRANSFER_REVERSED ledger entry
      const revRaw = Buffer.from(
        JSON.stringify({
          id: 'evt_trf_rev_3',
          event: 'transfer.reversed',
          payload: { transfer: { entity: { id: rzpTrf3Id, amount_reversed: 35000 } } }
        }),
        'utf8'
      );
      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: '/api/v1/webhooks/razorpay/route',
        headers: { 'x-razorpay-signature': signWebhookHmac(revRaw, routeWebhookSecret), 'x-razorpay-event-id': 'evt_trf_rev_3' },
        rawBody: revRaw
      });
      const revStats = await processRouteWebhookBatch(merchPool);
      assert.equal(revStats.processedCount, 1);

      const afterRev = await merchPool.query(
        `SELECT reversed_amount_minor FROM marketplace_settlement_obligations WHERE id = $1`,
        [obligationId3]
      );
      assert.equal(Number(afterRev.rows[0].reversed_amount_minor), 35000);

      // Order 4 on Store B: pre-transfer refund followed by refund.failed webhook restores obligation balance
      const order4Id = await seedAcceptedUpiOrder({
        storeId: storeBId,
        totalMinor: 10000,
        deliveryFeeConfigured: true
      });
      const c4 = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${order4Id}/payment`,
        headers: authHeader(buyerToken),
        body: { idempotencyKey: 'idem-cap-ord4' }
      });
      const p4 = mockClient.seedCapturedPayment(c4.json.checkout.razorpayOrderId, 10000);
      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${order4Id}/payment/verify`,
        headers: authHeader(buyerToken),
        body: {
          razorpayOrderId: c4.json.checkout.razorpayOrderId,
          razorpayPaymentId: p4.id,
          razorpaySignature: signCheckoutHmac(c4.json.checkout.razorpayOrderId, p4.id, keySecret)
        }
      });

      const ref4 = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/admin/finance/orders/${order4Id}/refund`,
        headers: authHeader(adminToken),
        body: { reason: 'Customer changed mind', idempotencyKey: 'idem-ref-ord4' }
      });
      assert.equal(ref4.statusCode, 201);
      assert.equal(ref4.json.obligation.refundedAmountMinor, 10000);
      const rzpRefund4Id = String(ref4.json.refund.razorpayRefundId);

      const refFailRaw = Buffer.from(
        JSON.stringify({
          id: 'evt_rfnd_fail_4',
          event: 'refund.failed',
          payload: { refund: { entity: { id: rzpRefund4Id, payment_id: p4.id, amount: 10000 } } }
        }),
        'utf8'
      );
      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: '/api/v1/webhooks/razorpay/route',
        headers: { 'x-razorpay-signature': signWebhookHmac(refFailRaw, routeWebhookSecret), 'x-razorpay-event-id': 'evt_rfnd_fail_4' },
        rawBody: refFailRaw
      });
      const refFailStats = await processRouteWebhookBatch(merchPool);
      assert.equal(refFailStats.processedCount, 1);

      const obl4After = await merchPool.query(
        `SELECT refunded_amount_minor FROM marketplace_settlement_obligations WHERE order_id = $1`,
        [order4Id]
      );
      assert.equal(Number(obl4After.rows[0].refunded_amount_minor), 0);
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

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\nPHASE 2.10 LIVE INTEGRATION SUMMARY: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal P2.10 live test error:', err);
  process.exit(1);
});
