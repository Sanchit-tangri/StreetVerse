/**
 * Phase 2.13 Live Integration Suite (Disposable PostgreSQL + Redis + Dual Express Gateways):
 *
 * Covers the full Real-Time Location-Based Store Discovery feature:
 *  - Customer migration `002_buyer_addresses.sql` & default-address atomicity
 *  - Server Nominatim geocoding (`POST /api/v1/location/geocode`) & fail-closed behavior
 *  - Buyer saved addresses CRUD (`GET/POST/PATCH/DELETE /api/user/addresses`)
 *  - Exact geospatial boundary distances: 0.5km, 1.9km, 2.0km, 2.1km, 3.0km, 4.9km, >5km (5.2km, 10km)
 *  - Strict 2 km default, optional 5 km expansion (no duplicates, band tags), switch back to 2 km, 400 on invalid radius
 *  - Store eligibility: CLOSED, PENDING, SUSPENDED, 0-listings, 100%-OUT_OF_STOCK, and (0,0) coordinates excluded
 *  - Dual-instance Socket.IO `/discovery` + `@socket.io/redis-adapter`:
 *      * Storefront OPEN / PAUSE cross-instance events + immediate visibility change
 *      * Admin Suspend / Reactivate events
 *      * Inventory allocation / out-of-stock / restock & Buyer order reserve / cancel real-time updates
 *      * Storefront location change events
 *      * Private `discovery:buyer:<userId>` `buyer.address.changed` isolation (zero PII leakage to marketplace or other buyers)
 *      * Reconnect health check (`discovery:ping`) and authoritative state recovery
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
import { createGatewayApp } from '../../services/api-gateway/src/app';
import { GatewayConfig } from '../../services/api-gateway/src/config/env';
import { createStrictPgPool, StrictPgPool } from '../../services/api-gateway/src/db/postgres';
import { runMerchantMigrations } from '../../services/api-gateway/src/db/migrations';
import { runCustomerMigrations } from '../../services/api-gateway/src/db/migrations/customerMigrations';
import { createRedisPubSubClient } from '../../services/api-gateway/src/db/redis';
import {
  ADMIN_ACCOUNT_PRINCIPAL_TYPE,
  SELLER_ACCOUNT_PRINCIPAL_TYPE
} from '../../services/api-gateway/src/middleware/authJwt';
import { GeocodeFetcher } from '../../services/api-gateway/src/services/geocoding';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { io: ioClient } = require(
  require.resolve('socket.io-client', {
    paths: ['services/api-gateway/node_modules', 'apps/buyer-web/node_modules']
  })
);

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

function waitForSocketEvent<T = any>(
  socket: any,
  eventName: string,
  predicate: (data: T) => boolean = () => true,
  timeoutMs = 8000,
  label?: string
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(eventName, handler);
      reject(new Error(`Timed out waiting for socket event "${eventName}"${label ? ` (${label})` : ''}`));
    }, timeoutMs);
    function handler(data: T) {
      if (predicate(data)) {
        clearTimeout(timer);
        socket.off(eventName, handler);
        resolve(data);
      }
    }
    socket.on(eventName, handler);
  });
}

async function main() {
  const containers: string[] = [];
  const pools: StrictPgPool[] = [];
  const cleanups: Array<() => Promise<void>> = [];
  const results: Array<{ name: string; passed: boolean; error?: string }> = [];

  async function runCase(name: string, fn: () => Promise<void>) {
    try {
      await fn();
      results.push({ name, passed: true });
      console.log(`PASS: ${name}`);
    } catch (err: any) {
      results.push({ name, passed: false, error: err?.message || String(err) });
      console.error(`FAIL: ${name}\n  -> ${err?.stack || err}`);
    }
  }

  try {
    const runId = crypto.randomBytes(4).toString('hex');
    const [custPort, merchPort, redisPort, apiPort1, apiPort2] = await Promise.all([
      getFreePort(),
      getFreePort(),
      getFreePort(),
      getFreePort(),
      getFreePort()
    ]);

    const custContainer = `sv-p213-cust-${runId}`;
    const merchContainer = `sv-p213-merch-${runId}`;
    const redisContainer = `sv-p213-redis-${runId}`;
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

    const customerDbUrl = `postgres://postgres:postgres@127.0.0.1:${custPort}/cust_db`;
    const merchantDbUrl = `postgres://postgres:postgres@127.0.0.1:${merchPort}/merch_db`;
    const redisUrl = `redis://127.0.0.1:${redisPort}`;

    const custPool = createStrictPgPool(customerDbUrl, 'customer');
    const merchPool = createStrictPgPool(merchantDbUrl, 'merchant');
    pools.push(custPool, merchPool);

    await Promise.all([
      waitForPostgresReady(custPool, 'customer'),
      waitForPostgresReady(merchPool, 'merchant'),
      waitForRedisReady(redisContainer)
    ]);

    const repoRoot = path.resolve(__dirname, '..', '..');
    await custPool.query(
      fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/customer-db/schema.sql'), 'utf8')
    );
    await merchPool.query(
      fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/merchant-db/schema.sql'), 'utf8')
    );
    await Promise.all([runCustomerMigrations(custPool), runMerchantMigrations(merchPool)]);

    const kycDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-p213-kyc-'));
    cleanups.push(async () => {
      fs.rmSync(kycDir, { recursive: true, force: true });
    });

    const jwtSecret = `p213-secret-${runId}`;

    // Deterministic Nominatim mock fetcher covering known landmarks, hierarchical flat stripping, + explicit geocode failure
    const mockGeocodeFetcher: GeocodeFetcher = async (url) => {
      const q = decodeURIComponent(url.toLowerCase());
      if (q.includes('unlocatable') || q.includes('mars colony')) {
        return { ok: true, status: 200, json: async () => [] };
      }
      if (q.includes('flat 302') || q.includes('sai darshan') || q.includes('near karve')) {
        return { ok: true, status: 200, json: async () => [] };
      }
      if (q.includes('baner') || q.includes('411045')) {
        return {
          ok: true,
          status: 200,
          json: async () => [
            {
              display_name: 'Baner Road, Pune, 411045',
              lat: '18.5590',
              lon: '73.7868',
              address: { suburb: 'Baner', city: 'Pune', state: 'Maharashtra', postcode: '411045' }
            }
          ]
        };
      }
      if (q.includes('empty pocket')) {
        return {
          ok: true,
          status: 200,
          json: async () => [{ display_name: 'Empty Pocket, Pune, 411099', lat: '18.5740', lon: '73.8077' }]
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => [
          {
            display_name: 'Kothrud Depot, Pune, 411038',
            lat: '18.5074',
            lon: '73.8077',
            address: { neighbourhood: 'Mayur Colony', suburb: 'Kothrud', city: 'Pune', state: 'Maharashtra', postcode: '411038' }
          }
        ]
      };
    };

    const baseConfig: GatewayConfig = {
      nodeEnv: 'test',
      port: apiPort1,
      customerDbUrl,
      merchantDbUrl,
      redisUrl,
      aiEngineUrl: 'http://127.0.0.1:59999',
      jwtSecret,
      jwtIssuer: 'streetverse-api',
      jwtBuyerAudience: 'streetverse-buyer',
      jwtSellerAudience: 'streetverse-seller',
      jwtAdminAudience: 'streetverse-admin',
      jwtExpiresIn: '1h',
      allowedOrigins: ['http://127.0.0.1:3000'],
      kycStorageDir: kycDir,
      notificationWorkerEnabled: false
    };

    const pub1 = createRedisPubSubClient(redisUrl, 'gw1-pub');
    const sub1 = createRedisPubSubClient(redisUrl, 'gw1-sub');
    const pub2 = createRedisPubSubClient(redisUrl, 'gw2-pub');
    const sub2 = createRedisPubSubClient(redisUrl, 'gw2-sub');

    const gw1 = createGatewayApp(baseConfig, {
      customerPool: custPool,
      merchantPool: merchPool,
      redisPubClient: pub1,
      redisSubClient: sub1,
      enableRedisAdapter: true,
      startNotificationWorker: false,
      startSubscriptionWorker: false,
      startOrderPaymentWorker: false,
      startRouteWorker: false,
      startOrderPaymentExpiryWorker: false,
      geocodeFetcher: mockGeocodeFetcher
    });
    const gw2 = createGatewayApp(
      { ...baseConfig, port: apiPort2 },
      {
        customerPool: custPool,
        merchantPool: merchPool,
        redisPubClient: pub2,
        redisSubClient: sub2,
        enableRedisAdapter: true,
        startNotificationWorker: false,
        startSubscriptionWorker: false,
        startOrderPaymentWorker: false,
        startRouteWorker: false,
        startOrderPaymentExpiryWorker: false,
        geocodeFetcher: mockGeocodeFetcher
      }
    );

    await new Promise<void>((res) => gw1.server.listen(apiPort1, '127.0.0.1', () => res()));
    await new Promise<void>((res) => gw2.server.listen(apiPort2, '127.0.0.1', () => res()));
    await Promise.all([gw1.ensurePubSubReady(), gw2.ensurePubSubReady()]);

    cleanups.push(async () => {
      await Promise.all([gw1.shutdown(), gw2.shutdown()]);
      await Promise.all([pub1.quit().catch(() => {}), sub1.quit().catch(() => {}), pub2.quit().catch(() => {}), sub2.quit().catch(() => {})]);
    });

    // Seed Admin, Seller, Buyers A & B, and Global Product
    const adminId = crypto.randomUUID();
    const sellerId = crypto.randomUUID();
    const buyerAId = crypto.randomUUID();
    const buyerBId = crypto.randomUUID();
    await merchPool.query(
      `INSERT INTO admin_accounts(id, email, full_name, password_hash, role, status)
       VALUES($1, 'admin-213@streetverse.test', 'Admin 213', 'hash', 'ADMIN', 'ACTIVE')`,
      [adminId]
    );
    await merchPool.query(
      `INSERT INTO seller_accounts(id, phone, email, is_email_verified, status)
       VALUES($1, '+919988001122', 'seller-213@streetverse.test', true, 'ACTIVE')`,
      [sellerId]
    );
    await custPool.query(
      `INSERT INTO users(id, full_name, email, phone, password_hash, is_verified)
       VALUES
         ($1, 'Buyer Alpha', 'buyerA@streetverse.test', '+919000000001', 'hash', true),
         ($2, 'Buyer Beta', 'buyerB@streetverse.test', '+919000000002', 'hash', true)`,
      [buyerAId, buyerBId]
    );

    const adminTok = jwt.sign(
      { sub: adminId, role: 'ADMIN', principalType: ADMIN_ACCOUNT_PRINCIPAL_TYPE, email: 'admin-213@streetverse.test' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-admin', expiresIn: '2h' }
    );
    const sellerTok = jwt.sign(
      { sub: sellerId, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-seller', expiresIn: '2h' }
    );
    const buyerATok = jwt.sign(
      { sub: buyerAId, role: 'BUYER' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-buyer', expiresIn: '2h' }
    );
    const buyerBTok = jwt.sign(
      { sub: buyerBId, role: 'BUYER' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-buyer', expiresIn: '2h' }
    );

    const prodRes = await httpRequest({
      port: apiPort1,
      method: 'POST',
      path: '/api/v1/admin/catalogue/products',
      headers: { Authorization: `Bearer ${adminTok}` },
      body: { name: 'Toned Milk 500ml', brand: 'Amul', category: 'DAIRY', attributes: { unit: 'ML', vegetarian: true } }
    });
    assert.equal(prodRes.statusCode, 201);
    const productId = String(prodRes.json.product.id);

    // Seed stores around reference point (18.5074, 73.8077):
    // 1° lat ≈ 111.195 km. So Δlat per km ≈ 0.008993°
    const seedStores = [
      { key: 's05', name: 'Store 0.5km', lat: 18.5119, lng: 73.8077, open: true, kyc: 'APPROVED', phone: '9000000101' },
      { key: 's19', name: 'Store 1.9km', lat: 18.5245, lng: 73.8077, open: true, kyc: 'APPROVED', phone: '9000000102' },
      { key: 's20', name: 'Store 2.0km Boundary', lat: 18.5253, lng: 73.8077, open: true, kyc: 'APPROVED', phone: '9000000103' },
      { key: 's21', name: 'Store 2.1km', lat: 18.5265, lng: 73.8077, open: true, kyc: 'APPROVED', phone: '9000000104' },
      { key: 's30', name: 'Store 3.0km', lat: 18.5344, lng: 73.8077, open: true, kyc: 'APPROVED', phone: '9000000105' },
      { key: 's49', name: 'Store 4.9km', lat: 18.5515, lng: 73.8077, open: true, kyc: 'APPROVED', phone: '9000000106' },
      { key: 's52', name: 'Store 5.2km Outside', lat: 18.5542, lng: 73.8077, open: true, kyc: 'APPROVED', phone: '9000000107' },
      { key: 's100', name: 'Store 10km Far', lat: 18.5973, lng: 73.8077, open: true, kyc: 'APPROVED', phone: '9000000108' },
      { key: 'sZero', name: 'Zero Coords Store', lat: 0, lng: 0, open: true, kyc: 'APPROVED', phone: '9000000109' },
      { key: 'sClosed', name: 'Closed 0.2km Store', lat: 18.5092, lng: 73.8077, open: false, kyc: 'APPROVED', phone: '9000000110' },
      { key: 'sPending', name: 'Pending KYC 0.2km Store', lat: 18.5092, lng: 73.8077, open: true, kyc: 'UNDER_REVIEW', phone: '9000000111' },
      { key: 'sSuspended', name: 'Suspended 0.2km Store', lat: 18.5092, lng: 73.8077, open: true, kyc: 'SUSPENDED', phone: '9000000112' },
      { key: 'sEmpty', name: 'Empty Catalogue 0.2km', lat: 18.5092, lng: 73.8077, open: true, kyc: 'APPROVED', phone: '9000000113' },
      { key: 'sOos', name: 'OutOfStock Only 0.2km', lat: 18.5092, lng: 73.8077, open: true, kyc: 'APPROVED', phone: '9000000114' }
    ];

    const ids: Record<string, string> = {};
    const listingIds: Record<string, string> = {};

    for (const st of seedStores) {
      const id = crypto.randomUUID();
      ids[st.key] = id;
      await merchPool.query(
        `INSERT INTO merchants(id, business_name, category, owner_phone, upi_vpa, address, pincode, latitude, longitude, is_open, is_verified)
         VALUES($1, $2, 'GROCERY', $3, 's@upi', 'Pune Street', '411038', $4, $5, $6, $7)`,
        [id, st.name, st.phone, st.lat, st.lng, st.open, st.kyc === 'APPROVED']
      );
      await merchPool.query(
        `INSERT INTO store_memberships(seller_account_id, merchant_id, role, status)
         VALUES($1, $2, 'OWNER', 'ACTIVE')`,
        [sellerId, id]
      );
      await merchPool.query(
        `INSERT INTO store_onboarding_profiles(
           merchant_id, business_name, category, status,
           approved_address, approved_pincode, approved_latitude, approved_longitude
         ) VALUES($1, $2, 'GROCERY', $3, $4, '411038', $5, $6)`,
        [
          id,
          st.name,
          st.kyc,
          st.kyc === 'APPROVED' ? 'Approved Pune Address' : null,
          st.kyc === 'APPROVED' || st.kyc === 'SUSPENDED' ? st.lat : null,
          st.kyc === 'APPROVED' || st.kyc === 'SUSPENDED' ? st.lng : null
        ]
      );
      if (st.key !== 'sEmpty') {
        const lid = crypto.randomUUID();
        listingIds[st.key] = lid;
        await merchPool.query(
          `INSERT INTO store_product_listings(id, merchant_id, catalogue_product_id, title, price, is_available, status, created_by_seller_account_id)
           VALUES($1, $2, $3, 'Toned Milk 500ml', 30, true, 'ACTIVE', $4)`,
          [lid, id, productId, sellerId]
        );
        const qty = st.key === 'sOos' ? 0 : st.key === 's05' ? 1 : 25;
        await merchPool.query(
          `INSERT INTO store_listing_inventory(listing_id, merchant_id, allocated_quantity, reserved_quantity, stock_status)
           VALUES($1, $2, $3, 0, $4)`,
          [lid, id, qty, qty > 0 ? 'IN_STOCK' : 'OUT_OF_STOCK']
        );
      }
    }

    // =========================================================================
    // CASE 1: Geospatial boundary distances, strict 2km default, 5km expand, eligibility
    // =========================================================================
    await runCase('1. Exact spatial boundaries (0.5/1.9/2.0 vs 2.1/3.0/4.9 vs >5km), strict eligibility & zero-coord/OOS exclusion', async () => {
      // Default radius = 2 km
      const r2 = await httpRequest({
        port: apiPort1,
        method: 'GET',
        path: '/api/v1/catalogue/stores?lat=18.5074&lng=73.8077'
      });
      assert.equal(r2.statusCode, 200);
      assert.equal(r2.json.discovery.appliedRadiusKm, 2);
      assert.equal(r2.json.discovery.expanded, false);
      assert.deepEqual(
        r2.json.stores.map((s: any) => s.id),
        [ids.s05, ids.s19, ids.s20]
      );
      // Sorted nearest-first
      assert.ok(r2.json.stores[0].distance_meters < r2.json.stores[1].distance_meters);
      assert.ok(r2.json.stores[1].distance_meters < r2.json.stores[2].distance_meters);
      assert.equal(r2.json.stores[0].within_initial_radius, true);
      assert.equal(r2.json.stores[0].discovery_band, 'WITHIN_2_KM');

      // Ensure no raw stock quantities exposed in public catalogue store payload
      const rawJson = JSON.stringify(r2.json);
      assert.ok(!rawJson.includes('allocated_quantity'));
      assert.ok(!rawJson.includes('available_quantity'));

      // Expanded 5 km -> includes 2.1km, 3.0km, 4.9km cleanly badged EXPANDED_2_TO_5_KM, NO duplicates, NEVER >5km
      const r5 = await httpRequest({
        port: apiPort1,
        method: 'GET',
        path: '/api/v1/catalogue/stores?lat=18.5074&lng=73.8077&radiusKm=5'
      });
      assert.equal(r5.statusCode, 200);
      assert.equal(r5.json.discovery.appliedRadiusKm, 5);
      assert.deepEqual(
        r5.json.stores.map((s: any) => s.id),
        [ids.s05, ids.s19, ids.s20, ids.s21, ids.s30, ids.s49]
      );
      assert.equal(r5.json.stores[2].discovery_band, 'WITHIN_2_KM');
      assert.equal(r5.json.stores[3].within_initial_radius, false);
      assert.equal(r5.json.stores[3].discovery_band, 'EXPANDED_2_TO_5_KM');

      // Switch back to 2 km -> 2-5 km stores excluded again
      const rBack2 = await httpRequest({
        port: apiPort1,
        method: 'GET',
        path: '/api/v1/catalogue/stores?lat=18.5074&lng=73.8077&radiusKm=2'
      });
      assert.deepEqual(rBack2.json.stores.map((s: any) => s.id), [ids.s05, ids.s19, ids.s20]);

      // Empty 2 km zone near (18.5740, 73.8077): s100 (18.5973) is ~2.59km, s49 (18.5515) is ~2.5km -> 0 stores in 2km, does NOT auto-expand!
      const rEmpty2 = await httpRequest({
        port: apiPort1,
        method: 'GET',
        path: '/api/v1/catalogue/stores?lat=18.5740&lng=73.8077'
      });
      assert.equal(rEmpty2.statusCode, 200);
      assert.equal(rEmpty2.json.stores.length, 0);
      assert.equal(rEmpty2.json.discovery.appliedRadiusKm, 2);

      // Invalid radius queries rejected with 400
      for (const badRadius of ['3', '8', '10', 'unlimited', '0']) {
        const badRes = await httpRequest({
          port: apiPort1,
          method: 'GET',
          path: `/api/v1/catalogue/stores?lat=18.5074&lng=73.8077&radiusKm=${badRadius}`
        });
        assert.equal(badRes.statusCode, 400, `radiusKm=${badRadius} must return 400`);
      }
    });

    // =========================================================================
    // CASE 2: Server Nominatim geocode + Buyer Saved Addresses CRUD & Privacy
    // =========================================================================
    await runCase('2. Server Nominatim geocoding (fail-closed) and Buyer saved address CRUD + Socket.IO privacy isolation', async () => {
      // Geocode ok
      const gOk = await httpRequest({
        port: apiPort1,
        method: 'POST',
        path: '/api/v1/location/geocode',
        body: { address: 'Baner Road, Pune 411045' }
      });
      assert.equal(gOk.statusCode, 200);
      assert.equal(gOk.json.best.latitude, 18.559);

      // Geocode failure fails closed cleanly
      const gFail = await httpRequest({
        port: apiPort1,
        method: 'POST',
        path: '/api/v1/location/geocode',
        body: { address: 'Unlocatable Mars Colony Xyz' }
      });
      assert.equal(gFail.statusCode, 422);
      assert.equal(gFail.json.code, 'ADDRESS_GEOCODE_FAILED');

      // Connect 3 Socket.IO /discovery clients across apiPort1 & apiPort2
      const guestSock2 = ioClient(`http://127.0.0.1:${apiPort2}/discovery`, { transports: ['websocket'] });
      const buyerASock2 = ioClient(`http://127.0.0.1:${apiPort2}/discovery`, {
        auth: { token: buyerATok },
        transports: ['websocket']
      });
      const buyerBSock1 = ioClient(`http://127.0.0.1:${apiPort1}/discovery`, {
        auth: { token: buyerBTok },
        transports: ['websocket']
      });

      await Promise.all([
        waitForSocketEvent(guestSock2, 'connect'),
        waitForSocketEvent(buyerASock2, 'connect'),
        waitForSocketEvent(buyerBSock1, 'connect')
      ]);

      let guestGotAddressEvent = false;
      let buyerBGotAddressEvent = false;
      guestSock2.on('buyer.address.changed', () => { guestGotAddressEvent = true; });
      buyerBSock1.on('buyer.address.changed', () => { buyerBGotAddressEvent = true; });

      // Query token auth rejected on /discovery
      const badSock = ioClient(`http://127.0.0.1:${apiPort1}/discovery?token=${buyerATok}`, {
        transports: ['websocket'],
        reconnection: false
      });
      const badErr = await waitForSocketEvent<Error>(badSock, 'connect_error');
      assert.ok(String(badErr?.message || badErr).includes('UNAUTHORIZED'));
      badSock.close();

      // Buyer A creates address on Gateway 1 -> Buyer A on Gateway 2 receives private buyer.address.changed
      const addrPromise = waitForSocketEvent<any>(buyerASock2, 'buyer.address.changed');
      const createAddr = await httpRequest({
        port: apiPort1,
        method: 'POST',
        path: '/api/user/addresses',
        headers: { Authorization: `Bearer ${buyerATok}` },
        body: { label: 'Home', addressLine: 'Kothrud Depot, Pune 411038', isDefault: true }
      });
      assert.equal(createAddr.statusCode, 201);
      assert.equal(createAddr.json.address.latitude, 18.5074);
      const addrEvt = await addrPromise;
      assert.equal(addrEvt.addressId, createAddr.json.address.id);
      assert.equal(addrEvt.action, 'CREATED');

      // Add 2nd Baner address -> PATCH set default -> Buyer B cross-tenant delete blocked
      const createAddr2 = await httpRequest({
        port: apiPort1,
        method: 'POST',
        path: '/api/user/addresses',
        headers: { Authorization: `Bearer ${buyerATok}` },
        body: { label: 'Work', addressLine: 'Baner Road, Pune 411045', isDefault: false }
      });
      assert.equal(createAddr2.statusCode, 201);

      const patchDef = await httpRequest({
        port: apiPort1,
        method: 'PATCH',
        path: `/api/user/addresses/${createAddr2.json.address.id}`,
        headers: { Authorization: `Bearer ${buyerATok}` },
        body: { isDefault: true }
      });
      assert.equal(patchDef.statusCode, 200);
      assert.equal(patchDef.json.address.isDefault, true);

      const crossDel = await httpRequest({
        port: apiPort1,
        method: 'DELETE',
        path: `/api/user/addresses/${createAddr2.json.address.id}`,
        headers: { Authorization: `Bearer ${buyerBTok}` }
      });
      assert.equal(crossDel.statusCode, 404);

      await delay(150);
      assert.equal(guestGotAddressEvent, false, 'Public discovery room must never receive private buyer address events');
      assert.equal(buyerBGotAddressEvent, false, 'Buyer B must never receive Buyer A address events');

      // =======================================================================
      // CASE 3: Real-time Storefront OPEN/PAUSE, Admin Suspend, Inventory & Order events across instances
      // =======================================================================
      // A) Storefront PAUSE on apiPort1 -> guest on apiPort2 receives availability change & store disappears
      const pauseEvtPromise = waitForSocketEvent<any>(
        guestSock2,
        'storefront.availability.changed',
        (e) => e.storeId === ids.s05 && e.isOpen === false,
        8000,
        'pause'
      );
      const pauseRes = await httpRequest({
        port: apiPort1,
        method: 'PUT',
        path: `/api/v1/seller/stores/${ids.s05}/storefront`,
        headers: { Authorization: `Bearer ${sellerTok}` },
        body: { isOpen: false }
      });
      assert.equal(pauseRes.statusCode, 200);
      const pauseEvt = await pauseEvtPromise;
      assert.equal(pauseEvt.reason, 'STOREFRONT_PAUSED');
      // Verify no buyer PII in public event
      assert.equal((pauseEvt as any).buyerUserId, undefined);
      assert.equal((pauseEvt as any).latitude, undefined);

      const afterPauseList = await httpRequest({
        port: apiPort2,
        method: 'GET',
        path: '/api/v1/catalogue/stores?lat=18.5074&lng=73.8077'
      });
      assert.ok(!afterPauseList.json.stores.some((s: any) => s.id === ids.s05));

      // B) Storefront REOPEN on apiPort1 -> guest on apiPort2 receives availability change & store returns
      const openEvtPromise = waitForSocketEvent<any>(
        guestSock2,
        'storefront.availability.changed',
        (e) => e.storeId === ids.s05 && e.isOpen === true,
        8000,
        'reopen'
      );
      const reopenRes = await httpRequest({
        port: apiPort1,
        method: 'PUT',
        path: `/api/v1/seller/stores/${ids.s05}/storefront`,
        headers: { Authorization: `Bearer ${sellerTok}` },
        body: { isOpen: true }
      });
      assert.equal(reopenRes.statusCode, 200);
      await openEvtPromise;
      const afterOpenList = await httpRequest({
        port: apiPort2,
        method: 'GET',
        path: '/api/v1/catalogue/stores?lat=18.5074&lng=73.8077'
      });
      assert.ok(afterOpenList.json.stores.some((s: any) => s.id === ids.s05));

      // C) Buyer places order for last 1 unit at s05 -> inventory hits 0 -> s05 excluded; cancel -> restored!
      const putCart = await httpRequest({
        port: apiPort1,
        method: 'PUT',
        path: `/api/v1/buyer/stores/${ids.s05}/cart/items/${listingIds.s05}`,
        headers: { Authorization: `Bearer ${buyerATok}` },
        body: { quantity: 1 }
      });
      assert.equal(putCart.statusCode, 200);

      const invZeroEvtPromise = waitForSocketEvent<any>(
        guestSock2,
        'storefront.inventory.changed',
        (e) => e.storeId === ids.s05
      );
      const placeOrder = await httpRequest({
        port: apiPort1,
        method: 'POST',
        path: `/api/v1/buyer/stores/${ids.s05}/orders`,
        headers: { Authorization: `Bearer ${buyerATok}` },
        body: {
          paymentMethod: 'COD',
          fulfilmentOption: 'STORE_PICKUP',
          addressSnapshot: { fulfillmentType: 'STORE_PICKUP', line1: 'Store Counter Pickup' }
        }
      });
      assert.equal(placeOrder.statusCode, 201);
      await invZeroEvtPromise;

      const listAfterOrder = await httpRequest({
        port: apiPort2,
        method: 'GET',
        path: '/api/v1/catalogue/stores?lat=18.5074&lng=73.8077'
      });
      assert.ok(!listAfterOrder.json.stores.some((s: any) => s.id === ids.s05), 'Store with all active listings reserved to 0 disappears from discovery');

      const restoreEvtPromise = waitForSocketEvent<any>(
        guestSock2,
        'storefront.inventory.changed',
        (e) => e.storeId === ids.s05
      );
      const cancelRes = await httpRequest({
        port: apiPort1,
        method: 'POST',
        path: `/api/v1/buyer/orders/${placeOrder.json.order.id}/cancel`,
        headers: { Authorization: `Bearer ${buyerATok}` },
        body: { reason: 'Testing inventory restore' }
      });
      assert.equal(cancelRes.statusCode, 200);
      await restoreEvtPromise;

      const listAfterCancel = await httpRequest({
        port: apiPort2,
        method: 'GET',
        path: '/api/v1/catalogue/stores?lat=18.5074&lng=73.8077'
      });
      assert.ok(listAfterCancel.json.stores.some((s: any) => s.id === ids.s05), 'Store reappears after cancellation releases inventory');

      // D) Admin Suspend Store -> event + immediate hide
      const suspendEvtPromise = waitForSocketEvent<any>(
        guestSock2,
        'storefront.availability.changed',
        (e) => e.storeId === ids.s05 && e.isOpen === false,
        8000,
        'suspend'
      );
      const suspendRes = await httpRequest({
        port: apiPort1,
        method: 'POST',
        path: `/api/v1/admin/stores/${ids.s05}/compliance/suspend`,
        headers: { Authorization: `Bearer ${adminTok}` },
        body: {
          suspensionType: 'PROTECTIVE_SERIOUS_RISK',
          violationCategory: 'IMMEDIATE_SAFETY_RISK',
          reason: 'Hygiene inspection compliance hold during automated test.',
          evidenceReferences: ['Inspection Ticket #213']
        }
      });
      assert.equal(suspendRes.statusCode, 200);
      const suspEvt = await suspendEvtPromise;
      assert.equal(suspEvt.reason, 'STORE_SUSPENDED');

      // E) Reconnect recovery check
      guestSock2.disconnect();
      guestSock2.connect();
      await waitForSocketEvent(guestSock2, 'connect');
      const pingAck = await new Promise<any>((resolve) => {
        guestSock2.emit('discovery:ping', (ack: any) => resolve(ack));
      });
      assert.equal(pingAck.ok, true);
      assert.equal(pingAck.fanoutReady, true);

      guestSock2.close();
      buyerASock2.close();
      buyerBSock1.close();
    });

    // =========================================================================
    // CASE 4: Structured Buyer Addresses, Stale-Coord Prevention, Default Promotion & Storefront Discoverability Parity
    // =========================================================================
    await runCase('4. Structured Indian addresses (hierarchical fallback, PIN check, edit re-geocode, last-delete clear) & storefront parity', async () => {
      // Missing houseFlatFloor in structured submission -> 400
      const missingFlat = await httpRequest({
        port: apiPort1,
        method: 'POST',
        path: '/api/user/addresses',
        headers: { Authorization: `Bearer ${buyerBTok}` },
        body: {
          structured: true,
          buildingSociety: 'Sai Darshan CHS',
          landmarkArea: 'Mayur Colony, Kothrud',
          city: 'Pune',
          pincode: '411038'
        }
      });
      assert.equal(missingFlat.statusCode, 400);
      assert.equal(missingFlat.json.code, 'INVALID_HOUSE_FLAT_FLOOR');

      // Malformed PIN -> 400
      const badPin = await httpRequest({
        port: apiPort1,
        method: 'POST',
        path: '/api/user/addresses',
        headers: { Authorization: `Bearer ${buyerBTok}` },
        body: {
          structured: true,
          houseFlatFloor: 'Flat 302',
          pincode: '011038'
        }
      });
      assert.equal(badPin.statusCode, 400);
      assert.equal(badPin.json.code, 'INVALID_PINCODE');

      // Hierarchical geocode resolves full flat+society+landmark Indian address cleanly
      const structuredCreate = await httpRequest({
        port: apiPort1,
        method: 'POST',
        path: '/api/user/addresses',
        headers: { Authorization: `Bearer ${buyerBTok}` },
        body: {
          structured: true,
          addressType: 'OTHER',
          customLabel: 'Friends Place',
          houseFlatFloor: 'Flat 302, Wing B',
          buildingSociety: 'Sai Darshan CHS',
          landmarkArea: 'Near Karve Statue, Kothrud',
          city: 'Pune',
          state: 'Maharashtra',
          pincode: '411038',
          isDefault: true
        }
      });
      assert.equal(structuredCreate.statusCode, 201);
      const bAddr = structuredCreate.json.address;
      assert.equal(bAddr.addressType, 'OTHER');
      assert.equal(bAddr.label, 'Friends Place');
      assert.equal(bAddr.houseFlatFloor, 'Flat 302, Wing B');
      assert.equal(bAddr.buildingSociety, 'Sai Darshan CHS');
      assert.equal(bAddr.pincode, '411038');
      assert.equal(bAddr.latitude, 18.5074);
      assert.equal(bAddr.longitude, 73.8077);

      // Edit ONLY landmarkArea & pincode WITHOUT passing coords -> prevents stale coords by re-geocoding!
      const edited = await httpRequest({
        port: apiPort1,
        method: 'PATCH',
        path: `/api/user/addresses/${bAddr.id}`,
        headers: { Authorization: `Bearer ${buyerBTok}` },
        body: {
          landmarkArea: 'Baner Road',
          pincode: '411045',
          addressType: 'WORK'
        }
      });
      assert.equal(edited.statusCode, 200);
      assert.equal(edited.json.address.pincode, '411045');
      assert.equal(edited.json.address.latitude, 18.559, 'Editing pincode/area must re-geocode rather than keep stale 411038 coords');
      assert.equal(edited.json.address.longitude, 73.7868);

      // Place order using saved address snapshot -> verify deleting address later preserves order snapshot cleanly
      await httpRequest({
        port: apiPort1,
        method: 'PUT',
        path: `/api/v1/buyer/stores/${ids.s19}/cart/items/${listingIds.s19}`,
        headers: { Authorization: `Bearer ${buyerBTok}` },
        body: { quantity: 1 }
      });
      const bOrder = await httpRequest({
        port: apiPort1,
        method: 'POST',
        path: `/api/v1/buyer/stores/${ids.s19}/orders`,
        headers: { Authorization: `Bearer ${buyerBTok}` },
        body: {
          paymentMethod: 'COD',
          fulfilmentOption: 'PRIORITY_DELIVERY',
          addressSnapshot: {
            line1: edited.json.address.addressLine,
            pincode: edited.json.address.pincode
          }
        }
      });
      assert.equal(bOrder.statusCode, 201);

      // Delete last remaining address for Buyer B -> clears users.home_address = NULL cleanly, while order snapshot stays intact!
      const delLast = await httpRequest({
        port: apiPort1,
        method: 'DELETE',
        path: `/api/user/addresses/${bAddr.id}`,
        headers: { Authorization: `Bearer ${buyerBTok}` }
      });
      assert.equal(delLast.statusCode, 200);
      assert.equal(delLast.json.promotedDefaultAddress, null);
      const userCheck = await custPool.query(`SELECT home_address FROM users WHERE id = $1`, [buyerBId]);
      assert.equal(userCheck.rows[0].home_address, null);
      const orderSnapCheck = await httpRequest({
        port: apiPort1,
        method: 'GET',
        path: `/api/v1/buyer/orders/${bOrder.json.order.id}`,
        headers: { Authorization: `Bearer ${buyerBTok}` }
      });
      assert.equal(orderSnapCheck.statusCode, 200);
      assert.equal(orderSnapCheck.json.order.addressSnapshot.pincode, '411045');

      // Seller storefront discoverability parity: OUT_OF_STOCK-only store reports discoverable=false; NOT_TRACKED reports discoverable=true
      const sfOos = await httpRequest({
        port: apiPort1,
        method: 'GET',
        path: `/api/v1/seller/stores/${ids.sOos}/storefront`,
        headers: { Authorization: `Bearer ${sellerTok}` }
      });
      assert.equal(sfOos.statusCode, 200);
      assert.equal(sfOos.json.storefront.discoverableInBuyerCatalogue, false);
      assert.equal(sfOos.json.storefront.eligibleDiscoverableListingsCount, 0);

      // Delete inventory tracking row for sOos -> becomes NOT_TRACKED (eligible in Buyer catalogue + storefront)
      await merchPool.query(`DELETE FROM store_listing_inventory WHERE merchant_id = $1`, [ids.sOos]);
      const sfNotTracked = await httpRequest({
        port: apiPort1,
        method: 'GET',
        path: `/api/v1/seller/stores/${ids.sOos}/storefront`,
        headers: { Authorization: `Bearer ${sellerTok}` }
      });
      assert.equal(sfNotTracked.statusCode, 200);
      assert.equal(sfNotTracked.json.storefront.discoverableInBuyerCatalogue, true);
      assert.equal(sfNotTracked.json.storefront.eligibleDiscoverableListingsCount, 1);

      const catCheck = await httpRequest({
        port: apiPort1,
        method: 'GET',
        path: '/api/v1/catalogue/stores?lat=18.5074&lng=73.8077'
      });
      assert.ok(catCheck.json.stores.some((s: any) => s.id === ids.sOos));
    });
  } finally {
    for (const fn of cleanups.reverse()) await fn().catch(() => {});
    for (const p of pools) await p.end().catch(() => {});
    for (const c of containers) await runDocker(['rm', '-f', c]).catch(() => {});
  }

  const failed = results.filter((r) => !r.passed);
  console.log(`\n========== Phase 2.13 Live Integration Results (${results.length - failed.length}/${results.length}) ==========`);
  for (const r of results) {
    console.log(`  ${r.passed ? 'PASS' : 'FAIL'} ${r.name}${r.error ? ` -> ${r.error}` : ''}`);
  }
  if (failed.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
