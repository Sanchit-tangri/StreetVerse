/**
 * Phase 2.9A Live Disposable PostgreSQL Schema Initialization Tests
 *
 * Uses isolated disposable Docker PostgreSQL containers on ephemeral ports
 * (never touches streetverse-customer-db, streetverse-merchant-db, or production).
 *
 * Covers all 9 requirements:
 *  1. Customer schema initialization on an empty database.
 *  2. Merchant schema initialization on an empty database.
 *  3. Repeated schema initialization (idempotency).
 *  4. Preservation of existing customer records.
 *  5. Preservation of existing merchant and seller records.
 *  6. Preservation of existing password hashes and verification states.
 *  7. Zero legacy demo records created.
 *  8. Database errors produce a non-zero process exit without leaking credentials.
 *  9. No production credential is inserted or overwritten.
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import net, { AddressInfo } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { createStrictPgPool } from '../../services/api-gateway/src/db/postgres';
import { initProductionSchemas } from '../../services/api-gateway/src/scripts/initSchemas';

const execFileAsync = promisify(execFile);
const RESERVED_PORTS = new Set([3000, 3001, 5000, 5432, 5433, 5434, 6379, 6380, 8000]);
const repoRoot = path.resolve(__dirname, '..', '..');

async function getFreePort(): Promise<number> {
  for (let i = 0; i < 40; i++) {
    const port = await new Promise<number>((resolve, reject) => {
      const s = net.createServer();
      s.unref();
      s.on('error', reject);
      s.listen(0, '127.0.0.1', () => {
        const addr = s.address() as AddressInfo;
        s.close((err) => (err ? reject(err) : resolve(addr.port)));
      });
    });
    if (!RESERVED_PORTS.has(port)) return port;
  }
  throw new Error('Failed to find free ephemeral port.');
}

async function runDocker(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('docker', args, { timeout: 120000, encoding: 'utf8' });
}

async function waitForPgReady(url: string, label: 'customer' | 'merchant', timeoutMs = 45000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pool = createStrictPgPool(url, label);
    try {
      await pool.query('SELECT 1');
      await pool.end();
      return;
    } catch {
      await pool.end().catch(() => {});
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  throw new Error(`Timed out waiting for disposable ${label} PostgreSQL container.`);
}

async function main() {
  const suffix = crypto.randomBytes(4).toString('hex');
  const custContainer = `sv-p29a-cust-${suffix}`;
  const merchContainer = `sv-p29a-merch-${suffix}`;
  const custPort = await getFreePort();
  const merchPort = await getFreePort();
  const custUrl = `postgresql://postgres:postgres@127.0.0.1:${custPort}/cust_p29a`;
  const merchUrl = `postgresql://postgres:postgres@127.0.0.1:${merchPort}/merch_p29a`;

  try {
    await Promise.all([
      runDocker([
        'run', '-d', '--rm', '--name', custContainer,
        '-e', 'POSTGRES_PASSWORD=postgres',
        '-e', 'POSTGRES_DB=cust_p29a',
        '-p', `${custPort}:5432`,
        'postgres:16-alpine'
      ]),
      runDocker([
        'run', '-d', '--rm', '--name', merchContainer,
        '-e', 'POSTGRES_PASSWORD=postgres',
        '-e', 'POSTGRES_DB=merch_p29a',
        '-p', `${merchPort}:5432`,
        'pgvector/pgvector:pg16'
      ])
    ]);

    await Promise.all([waitForPgReady(custUrl, 'customer'), waitForPgReady(merchUrl, 'merchant')]);

    // 1 & 2. Fresh Customer + Merchant schema initialization (empty DBs)
    const first = await initProductionSchemas({
      env: { NODE_ENV: 'production', CUSTOMER_DB_URL: custUrl, MERCHANT_DB_URL: merchUrl },
      skipEnvLoad: true
    });
    assert.equal(first.customerSchemaApplied, true);
    assert.equal(first.merchantBaseSchemaApplied, true);
    assert.equal(first.merchantMigrations.notificationConstraints.eventTypesCount, 32);

    const custPool = createStrictPgPool(custUrl, 'customer');
    const merchPool = createStrictPgPool(merchUrl, 'merchant');
    try {
      // 7. Zero legacy demo records created on fresh initialization
      const custCnt = await custPool.query(`SELECT COUNT(*)::int AS cnt FROM users`);
      const merchCnt = await merchPool.query(`SELECT COUNT(*)::int AS cnt FROM merchants`);
      const sellerCnt = await merchPool.query(`SELECT COUNT(*)::int AS cnt FROM seller_accounts`);
      assert.equal(custCnt.rows[0].cnt, 0, 'No dummy customer records should exist after initSchemas');
      assert.equal(merchCnt.rows[0].cnt, 0, 'No dummy merchant records should exist after initSchemas');
      assert.equal(sellerCnt.rows[0].cnt, 0, 'No dummy seller records should exist after initSchemas');

      // Seed real non-demo production-like records (with unverified state & custom hash)
      const realBuyerHash = '$2b$10$RealProductionBuyerHashMustNotChange0000000000000000';
      const realSellerHash = '$2b$10$RealProductionSellerHashMustNotChange000000000000000';
      const realUserRes = await custPool.query(
        `INSERT INTO users (phone, full_name, email, password_hash, is_verified, home_address)
         VALUES ('+919876543210', 'Real Production Buyer', 'real.buyer@company.example', $1, false, 'Mumbai')
         RETURNING id`,
        [realBuyerHash]
      );
      const realUserId = realUserRes.rows[0].id;

      const realMerchRes = await merchPool.query(
        `INSERT INTO merchants (business_name, category, owner_phone, owner_email, password_hash, is_verified, upi_vpa, address, pincode, latitude, longitude, is_open)
         VALUES ('Real Neighborhood Store', 'GROCERY', '+919876543210', 'real.owner@store.example', $1, false, 'realstore@upi', 'Pune', '411001', 18.5204, 73.8567, false)
         RETURNING id`,
        [realSellerHash]
      );
      const realMerchId = realMerchRes.rows[0].id;

      // 3, 4, 5, 6, 9. Re-run schema initialization and verify existing records & hashes preserved
      const second = await initProductionSchemas({
        env: { NODE_ENV: 'production', CUSTOMER_DB_URL: custUrl, MERCHANT_DB_URL: merchUrl },
        skipEnvLoad: true
      });
      assert.equal(second.customerSchemaApplied, true);
      assert.equal(second.merchantBaseSchemaApplied, false, 'Existing Merchant DB must skip base schema DDL');

      const buyerAfter = await custPool.query(
        `SELECT id, full_name, email, password_hash, is_verified FROM users WHERE id = $1`,
        [realUserId]
      );
      assert.equal(buyerAfter.rows.length, 1);
      assert.equal(buyerAfter.rows[0].password_hash, realBuyerHash);
      assert.equal(buyerAfter.rows[0].is_verified, false);
      assert.equal(buyerAfter.rows[0].email, 'real.buyer@company.example');

      const merchAfter = await merchPool.query(
        `SELECT id, business_name, owner_email, password_hash, is_verified FROM merchants WHERE id = $1`,
        [realMerchId]
      );
      assert.equal(merchAfter.rows.length, 1);
      assert.equal(merchAfter.rows[0].business_name, 'Real Neighborhood Store');
      assert.equal(merchAfter.rows[0].owner_email, 'real.owner@store.example');
      assert.equal(merchAfter.rows[0].password_hash, realSellerHash);
      assert.equal(merchAfter.rows[0].is_verified, false);

      const sellerAfter = await merchPool.query(
        `SELECT email, password_hash, is_email_verified FROM seller_accounts WHERE phone = '+919876543210'`
      );
      assert.equal(sellerAfter.rows.length, 1);
      assert.equal(sellerAfter.rows[0].email, 'real.owner@store.example');
      assert.equal(sellerAfter.rows[0].password_hash, realSellerHash);
      assert.equal(sellerAfter.rows[0].is_email_verified, false);

      const demoCount = await merchPool.query(
        `SELECT COUNT(*)::int AS cnt FROM merchants WHERE owner_email LIKE '%streetverse.local'`
      );
      assert.equal(demoCount.rows[0].cnt, 0, 'Zero legacy streetverse.local demo merchants created');
    } finally {
      await custPool.end();
      await merchPool.end();
    }

    // 8. Database error produces non-zero CLI exit without printing secret connection password
    const badPort = await getFreePort();
    const secretMarker = 'SuperSecretDbPass999';
    let failedCli = false;
    try {
      await execFileAsync(
        process.execPath,
        [path.join(repoRoot, 'services', 'api-gateway', 'dist', 'scripts', 'initSchemas.js')],
        {
          cwd: repoRoot,
          env: {
            ...process.env,
            NODE_ENV: 'production',
            CUSTOMER_DB_URL: `postgresql://postgres:${secretMarker}@127.0.0.1:${badPort}/cust`,
            MERCHANT_DB_URL: `postgresql://postgres:${secretMarker}@127.0.0.1:${badPort}/merch`
          },
          encoding: 'utf8',
          timeout: 15000
        }
      );
    } catch (err: any) {
      failedCli = true;
      assert.notEqual(err?.code, 0, 'CLI must exit non-zero on DB error');
      const combined = `${err?.stdout || ''}\n${err?.stderr || ''}`;
      assert.ok(!combined.includes(secretMarker), 'CLI failure logs must never expose DB password');
    }
    assert.equal(failedCli, true, 'Expected CLI to fail non-zero on unreachable DB');

    console.log('ALL PHASE 2.9A LIVE DISPOSABLE DB SCHEMA INIT TESTS PASSED');
  } finally {
    await Promise.all([
      runDocker(['rm', '-f', '-v', custContainer]).catch(() => {}),
      runDocker(['rm', '-f', '-v', merchContainer]).catch(() => {})
    ]);
  }
}

void main();
