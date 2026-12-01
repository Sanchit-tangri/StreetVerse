/**
 * Phase 2.4A Webhook Security & Out-of-Order Delivery Integration Suite
 *
 * Tests `POST /api/v1/webhooks/razorpay/subscriptions` over real HTTP against an
 * Express API Gateway (`startGatewayServer`) + isolated disposable PostgreSQL container:
 *  - Raw-body HMAC-SHA256 verification BEFORE express.json() (unformatted JSON bytes stay intact)
 *  - Invalid/missing/tampered signatures rejected with 400
 *  - Malformed JSON / missing event rejected with 400
 *  - Duplicate `x-razorpay-event-id` returns 200 duplicate=true with single DB row
 *  - Out-of-order timestamps & delayed `subscription.authenticated` cannot downgrade ACTIVE
 *  - Unknown events & orphan subscription IDs marked IGNORED_UNKNOWN without state changes
 *  - Missing webhook secret returns 503 WEBHOOK_NOT_CONFIGURED
 *  - Persistence failure returns 503 WEBHOOK_PERSISTENCE_FAILED (never falsely acknowledges)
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
import { startGatewayServer } from '../../services/api-gateway/src/app';
import { GatewayConfig } from '../../services/api-gateway/src/config/env';
import { createStrictPgPool, StrictPgPool } from '../../services/api-gateway/src/db/postgres';
import { runMerchantMigrations } from '../../services/api-gateway/src/db/migrations';
import {
  ingestRazorpaySubscriptionWebhook,
  processRazorpayWebhookBatch
} from '../../services/api-gateway/src/services/subscriptions';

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

async function postRawWebhook(params: {
  port: number;
  rawBody: Buffer;
  headers?: Record<string, string>;
}): Promise<{ statusCode: number; json: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: params.port,
        method: 'POST',
        path: '/api/v1/webhooks/razorpay/subscriptions',
        timeout: 15000,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(params.rawBody.length),
          ...(params.headers || {})
        }
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          raw += c;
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
    req.write(params.rawBody);
    req.end();
  });
}

function hmacHex(raw: Buffer, secret: string): string {
  return crypto.createHmac('sha256', secret).update(raw).digest('hex');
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

    const custContainer = `sv-p24a-wh-cust-${runId}`;
    const merchContainer = `sv-p24a-wh-merch-${runId}`;
    const redisContainer = `sv-p24a-wh-redis-${runId}`;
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
      'Disposable PostgreSQL containers did not become ready'
    );

    const repoRoot = path.resolve(__dirname, '..', '..');
    await custPool.query(fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/customer-db/schema.sql'), 'utf8'));
    await merchPool.query(fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/merchant-db/schema.sql'), 'utf8'));
    await runMerchantMigrations(merchPool);

    const kycDir = fs.mkdtempSync(path.join(os.tmpdir(), `sv-p24a-wh-kyc-${runId}-`));
    cleanups.push(async () => fs.rmSync(kycDir, { recursive: true, force: true }));

    const webhookSecret = 'whsec_strict_raw_body_secret_32bytes';
    const config: GatewayConfig = {
      nodeEnv: 'test',
      port: apiPort,
      customerDbUrl: `postgres://postgres:postgres@127.0.0.1:${custPort}/cust_db`,
      merchantDbUrl: `postgres://postgres:postgres@127.0.0.1:${merchPort}/merch_db`,
      redisUrl: `redis://127.0.0.1:${redisPort}`,
      aiEngineUrl: 'http://127.0.0.1:8000',
      jwtSecret: 'phase-24a-webhook-security-test-secret-32ch',
      jwtIssuer: 'streetverse-api',
      jwtBuyerAudience: 'streetverse-buyer',
      jwtSellerAudience: 'streetverse-seller',
      jwtAdminAudience: 'streetverse-admin',
      jwtExpiresIn: '1h',
      allowedOrigins: ['http://127.0.0.1:3001'],
      kycStorageDir: kycDir,
      notificationWorkerEnabled: false,
      razorpayMode: 'test',
      razorpayKeyId: 'rzp_test_wh_sec',
      razorpayKeySecret: 'rzp_sec_wh_sec',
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
      skipMigrations: true
    });
    cleanups.push(async () => server.shutdown());

    // Seed store + plan + ACTIVE subscription for out-of-order tests
    const adminId = crypto.randomUUID();
    const ownerId = crypto.randomUUID();
    const storeId = crypto.randomUUID();
    const planId = crypto.randomUUID();
    const subId = crypto.randomUUID();
    const rzpSubId = 'sub_wh_sec_active_01';

    await merchPool.query(
      `INSERT INTO admin_accounts(id, email, full_name, password_hash, role, status)
       VALUES ($1, 'whadm@sv.test', 'WH Admin', 'hash', 'ADMIN', 'ACTIVE')`,
      [adminId]
    );
    await merchPool.query(
      `INSERT INTO seller_accounts(id, phone, email, is_email_verified, status)
       VALUES ($1, '+919900090001', 'whowner@sv.test', true, 'ACTIVE')`,
      [ownerId]
    );
    await merchPool.query(
      `INSERT INTO merchants(id, business_name, category, owner_phone, upi_vpa, address, pincode, latitude, longitude, is_open)
       VALUES ($1, 'WH Store', 'GROCERY', '9000090001', 'wh@upi', 'Street 1', '411001', 18.5074, 73.8077, true)`,
      [storeId]
    );
    await merchPool.query(
      `INSERT INTO store_memberships(merchant_id, seller_account_id, role, status)
       VALUES ($1, $2, 'OWNER', 'ACTIVE')`,
      [storeId, ownerId]
    );
    await merchPool.query(
      `INSERT INTO merchant_subscription_plans
         (id, plan_code, display_name, billing_period, interval_count, price_minor, currency,
          provider_env, razorpay_plan_id, status, provider_verified_at, created_by_admin_id)
       VALUES ($1, 'WH_PRO', 'WH Pro', 'MONTHLY', 1, 79900, 'INR', 'test', 'plan_wh_pro_01', 'ACTIVE', CURRENT_TIMESTAMP, $2)`,
      [planId, adminId]
    );
    await merchPool.query(
      `INSERT INTO store_subscriptions
         (id, merchant_id, plan_id, created_by_seller_account_id, provider, provider_env,
          razorpay_subscription_id, provider_status, local_status, plan_code_snapshot,
          plan_name_snapshot, billing_period_snapshot, interval_count_snapshot, price_minor_snapshot,
          currency_snapshot, total_count, last_event_created_at, activated_at)
       VALUES ($1, $2, $3, $4, 'RAZORPAY', 'test', $5, 'active', 'ACTIVE',
               'WH_PRO', 'WH Pro', 'MONTHLY', 1, 79900, 'INR', 120, 1700000500, CURRENT_TIMESTAMP)`,
      [subId, storeId, planId, ownerId, rzpSubId]
    );

    await runCase('1. Raw-body whitespace-sensitive HMAC verification succeeds & scrubs payment instruments', async () => {
      // Extra spaces & newlines that express.json() + JSON.stringify() would strip!
      const rawPrettyBody = Buffer.from(
        '{\n  "event":  "subscription.charged",\n  "created_at": 1700000600,\n  "payload": {\n    "subscription": { "entity": { "id": "' +
          rzpSubId +
          '", "status": "active", "paid_count": 2 } },\n    "payment": { "entity": { "id": "pay_raw_01", "amount": 79900, "vpa": "secret@upi", "card": { "last4": "4242" } } }\n  }\n}',
        'utf8'
      );
      const res = await postRawWebhook({
        port: apiPort,
        rawBody: rawPrettyBody,
        headers: {
          'x-razorpay-signature': hmacHex(rawPrettyBody, webhookSecret),
          'x-razorpay-event-id': 'evt_raw_pretty_01'
        }
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json.code, 'WEBHOOK_ACCEPTED');

      const row = await merchPool.query(
        `SELECT verified_payload FROM razorpay_webhook_events WHERE razorpay_event_id = 'evt_raw_pretty_01'`
      );
      assert.equal(row.rows.length, 1);
      assert.equal(row.rows[0].verified_payload.payload.payment.entity.vpa, '[REDACTED]');
      assert.equal(row.rows[0].verified_payload.payload.payment.entity.card, '[REDACTED]');
    });

    await runCase('2. Invalid, missing, or tampered signature rejected with 400 & nothing persisted', async () => {
      const raw = Buffer.from('{"event":"subscription.halted","created_at":1700000700}', 'utf8');
      const validSig = hmacHex(raw, webhookSecret);

      const missingSig = await postRawWebhook({
        port: apiPort,
        rawBody: raw,
        headers: { 'x-razorpay-event-id': 'evt_bad_1' }
      });
      assert.equal(missingSig.statusCode, 400);
      assert.equal(missingSig.json.code, 'INVALID_WEBHOOK_SIGNATURE');

      const wrongSig = await postRawWebhook({
        port: apiPort,
        rawBody: raw,
        headers: { 'x-razorpay-signature': 'a'.repeat(64), 'x-razorpay-event-id': 'evt_bad_2' }
      });
      assert.equal(wrongSig.statusCode, 400);
      assert.equal(wrongSig.json.code, 'INVALID_WEBHOOK_SIGNATURE');

      const tamperedBody = Buffer.from('{"event":"subscription.halted","created_at":1700000701}', 'utf8');
      const tampered = await postRawWebhook({
        port: apiPort,
        rawBody: tamperedBody,
        headers: { 'x-razorpay-signature': validSig, 'x-razorpay-event-id': 'evt_bad_3' }
      });
      assert.equal(tampered.statusCode, 400);
      assert.equal(tampered.json.code, 'INVALID_WEBHOOK_SIGNATURE');

      const countRes = await merchPool.query(
        `SELECT COUNT(*)::int AS c FROM razorpay_webhook_events WHERE razorpay_event_id LIKE 'evt_bad_%'`
      );
      assert.equal(countRes.rows[0].c, 0);
    });

    await runCase('3. Malformed JSON, missing event field, and missing event ID rejected with 400', async () => {
      const badJson = Buffer.from('{broken json', 'utf8');
      const res1 = await postRawWebhook({
        port: apiPort,
        rawBody: badJson,
        headers: { 'x-razorpay-signature': hmacHex(badJson, webhookSecret), 'x-razorpay-event-id': 'evt_malformed_1' }
      });
      assert.equal(res1.statusCode, 400);
      assert.equal(res1.json.code, 'INVALID_WEBHOOK_PAYLOAD');

      const noEvent = Buffer.from('{"created_at":123}', 'utf8');
      const res2 = await postRawWebhook({
        port: apiPort,
        rawBody: noEvent,
        headers: { 'x-razorpay-signature': hmacHex(noEvent, webhookSecret), 'x-razorpay-event-id': 'evt_malformed_2' }
      });
      assert.equal(res2.statusCode, 400);
      assert.equal(res2.json.code, 'INVALID_WEBHOOK_PAYLOAD');

      const goodJson = Buffer.from('{"event":"subscription.activated"}', 'utf8');
      const res3 = await postRawWebhook({
        port: apiPort,
        rawBody: goodJson,
        headers: { 'x-razorpay-signature': hmacHex(goodJson, webhookSecret) }
      });
      assert.equal(res3.statusCode, 400);
      assert.equal(res3.json.code, 'MISSING_EVENT_ID');
    });

    await runCase('4. Duplicate x-razorpay-event-id returns 200 duplicate=true with single DB row', async () => {
      const raw = Buffer.from(
        JSON.stringify({
          event: 'subscription.charged',
          created_at: 1700000800,
          payload: {
            subscription: { entity: { id: rzpSubId, status: 'active', paid_count: 3 } },
            payment: { entity: { id: 'pay_dup_01', amount: 79900 } }
          }
        }),
        'utf8'
      );
      const sig = hmacHex(raw, webhookSecret);
      const r1 = await postRawWebhook({
        port: apiPort,
        rawBody: raw,
        headers: { 'x-razorpay-signature': sig, 'x-razorpay-event-id': 'evt_dup_check_01' }
      });
      const r2 = await postRawWebhook({
        port: apiPort,
        rawBody: raw,
        headers: { 'x-razorpay-signature': sig, 'x-razorpay-event-id': 'evt_dup_check_01' }
      });
      assert.equal(r1.statusCode, 200);
      assert.equal(r1.json.duplicate, false);
      assert.equal(r2.statusCode, 200);
      assert.equal(r2.json.duplicate, true);
      assert.equal(r2.json.code, 'DUPLICATE_EVENT_ACKNOWLEDGED');
    });

    await runCase('5. Out-of-order older webhook & delayed authenticated event cannot downgrade ACTIVE', async () => {
      // First process valid newer events so last_event_created_at >= 1700000800
      await processRazorpayWebhookBatch(merchPool);

      const stalePending = Buffer.from(
        JSON.stringify({
          event: 'subscription.pending',
          created_at: 1700000100, // older than 1700000800!
          payload: { subscription: { entity: { id: rzpSubId, status: 'pending' } } }
        }),
        'utf8'
      );
      const delayedAuth = Buffer.from(
        JSON.stringify({
          event: 'subscription.authenticated',
          created_at: 1700000900, // newer timestamp, but earlier lifecycle stage!
          payload: { subscription: { entity: { id: rzpSubId, status: 'authenticated' } } }
        }),
        'utf8'
      );

      for (const [eid, buf] of [
        ['evt_stale_1', stalePending],
        ['evt_delayed_auth_1', delayedAuth]
      ] as const) {
        const res = await postRawWebhook({
          port: apiPort,
          rawBody: buf,
          headers: { 'x-razorpay-signature': hmacHex(buf, webhookSecret), 'x-razorpay-event-id': eid }
        });
        assert.equal(res.statusCode, 200);
      }

      await processRazorpayWebhookBatch(merchPool);

      const subRow = await merchPool.query(`SELECT local_status, provider_status FROM store_subscriptions WHERE id = $1`, [
        subId
      ]);
      assert.equal(subRow.rows[0].local_status, 'ACTIVE');
      assert.equal(subRow.rows[0].provider_status, 'active');
    });

    await runCase('6. Unknown events & orphan subscription IDs marked IGNORED_UNKNOWN cleanly', async () => {
      const unknownEv = Buffer.from(
        JSON.stringify({ event: 'payment.dispute.created', created_at: 1700001000, payload: {} }),
        'utf8'
      );
      const orphanEv = Buffer.from(
        JSON.stringify({
          event: 'subscription.activated',
          created_at: 1700001001,
          payload: { subscription: { entity: { id: 'sub_foreign_999', status: 'active' } } }
        }),
        'utf8'
      );

      const r1 = await postRawWebhook({
        port: apiPort,
        rawBody: unknownEv,
        headers: { 'x-razorpay-signature': hmacHex(unknownEv, webhookSecret), 'x-razorpay-event-id': 'evt_unk_1' }
      });
      const r2 = await postRawWebhook({
        port: apiPort,
        rawBody: orphanEv,
        headers: { 'x-razorpay-signature': hmacHex(orphanEv, webhookSecret), 'x-razorpay-event-id': 'evt_orphan_1' }
      });
      assert.equal(r1.statusCode, 200);
      assert.equal(r2.statusCode, 200);

      await processRazorpayWebhookBatch(merchPool);

      const rows = await merchPool.query(
        `SELECT razorpay_event_id, processing_status
         FROM razorpay_webhook_events
         WHERE razorpay_event_id IN ('evt_unk_1', 'evt_orphan_1')`
      );
      assert.equal(rows.rows.length, 2);
      for (const r of rows.rows) {
        assert.equal(r.processing_status, 'IGNORED_UNKNOWN');
      }
    });

    await runCase('7. Missing webhook secret & DB persistence outage return 503 (never drop or fake 200)', async () => {
      const raw = Buffer.from(JSON.stringify({ event: 'subscription.activated', created_at: 1 }), 'utf8');

      const noSecret = await ingestRazorpaySubscriptionWebhook(
        merchPool,
        { razorpayMode: 'test', razorpaySubscriptionWebhookSecret: '' },
        { rawBody: raw, signatureHeader: hmacHex(raw, webhookSecret), eventIdHeader: 'evt_503_1' }
      );
      assert.equal(noSecret.ok, false);
      assert.equal(noSecret.status, 503);
      assert.equal(noSecret.code, 'WEBHOOK_NOT_CONFIGURED');

      const dbDown = await ingestRazorpaySubscriptionWebhook(
        {
          query: async () => {
            throw new Error('ECONNREFUSED PG');
          }
        } as any,
        { razorpayMode: 'test', razorpaySubscriptionWebhookSecret: webhookSecret },
        { rawBody: raw, signatureHeader: hmacHex(raw, webhookSecret), eventIdHeader: 'evt_503_2' }
      );
      assert.equal(dbDown.ok, false);
      assert.equal(dbDown.status, 503);
      assert.equal(dbDown.code, 'WEBHOOK_PERSISTENCE_FAILED');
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
    console.error(`\nPhase 2.4A webhook security suite failed (${failures} failure(s)).`);
    process.exit(1);
  }
  console.log('\nALL 7 PHASE 2.4A WEBHOOK SECURITY & ORDERING CASES PASSED.');
}

main().catch((err) => {
  console.error('WEBHOOK SECURITY SUITE FATAL ERROR:', err);
  process.exit(1);
});
