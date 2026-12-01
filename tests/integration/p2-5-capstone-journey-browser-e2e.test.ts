/**
 * Phase 2.5 End-to-End Capstone Marketplace Journey & Hardening Suite
 *
 * Proves the complete demo journey against isolated disposable Docker DBs, Redis,
 * Express API Gateway, Buyer Web (:3000-like ephemeral port), and Seller/Admin Web:
 *
 *   DEMO SETUP -> ADMIN KYC -> SELLER CONFIG & STORE SWITCH & RBAC
 *   -> BUYER DISCOVERY / VARIANT / COMPARE / CART CONFLICT / CHECKOUT & HONEST FEE GATE
 *   -> SELLER ORDER ACCEPT & READY -> ADMIN DELIVERY DISPATCH -> BUYER LIVE TIMELINE
 *   -> DESKTOP (1440x900) + TABLET (768x1024) + MOBILE (390x844) VISUAL VERIFICATION
 *   -> OPT-IN DEMO RESET PRESERVES NON-DEMO DATA
 */

import assert from 'node:assert/strict';
import { ChildProcess, execFile, spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import net, { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import jwt from 'jsonwebtoken';
import { Browser, BrowserContext, chromium, Page } from 'playwright';
import { startGatewayServer } from '../../services/api-gateway/src/app';
import { GatewayConfig } from '../../services/api-gateway/src/config/env';
import { createStrictPgPool, StrictPgPool } from '../../services/api-gateway/src/db/postgres';
import { runMerchantMigrations } from '../../services/api-gateway/src/db/migrations';
import { FilesystemKycDocumentStorage } from '../../services/api-gateway/src/storage/kycDocumentStorage';
import {
  ADMIN_ACCOUNT_PRINCIPAL_TYPE,
  SELLER_ACCOUNT_PRINCIPAL_TYPE
} from '../../services/api-gateway/src/middleware/authJwt';
import {
  DEMO_CREDENTIALS,
  DEMO_STORES,
  DEMO_UUIDS,
  resetDemoData,
  runDemoSetup
} from '../../services/api-gateway/src/scripts/demoSetup';

const execFileAsync = promisify(execFile);
const RESERVED_PORTS = new Set([3000, 3001, 5000, 5432, 5433, 5434, 6379, 6380, 8000]);
const SCREENSHOT_DIR =
  process.env.P25_SCREENSHOT_DIR ||
  'C:\\Users\\HP\\.gemini\\antigravity\\brain\\f4c13098-3f4c-4234-871b-8facaaac8bbb\\scratch';

interface CaseResult {
  name: string;
  passed: boolean;
  ms: number;
  error?: string;
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function runDocker(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('docker', args, { timeout: 120000, encoding: 'utf8' });
}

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

async function waitForUntil(
  predicate: () => Promise<boolean>,
  timeoutMs: number,
  msg: string
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return;
    } catch (e) {
      lastErr = e;
    }
    await delay(300);
  }
  throw new Error(`${msg}${lastErr instanceof Error ? ` (${lastErr.message})` : ''}`);
}

async function waitForHttpReady(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolve) => {
      const req = http.get(url, { timeout: 3000 }, (res) => {
        res.resume();
        resolve((res.statusCode || 0) >= 200 && (res.statusCode || 0) < 500);
      });
      req.on('error', () => resolve(false));
      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });
    });
    if (ok) return;
    await delay(700);
  }
  throw new Error(`HTTP readiness timed out: ${url}`);
}

async function httpRequest(params: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<{ statusCode: number; json: any }> {
  const raw = params.body !== undefined ? JSON.stringify(params.body) : undefined;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: params.port,
        path: params.path,
        method: params.method,
        headers: {
          ...(raw ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw).toString() } : {}),
          ...(params.headers || {})
        }
      },
      (res) => {
        let chunks = '';
        res.on('data', (d) => (chunks += d));
        res.on('end', () => {
          let json: any = null;
          try {
            json = chunks ? JSON.parse(chunks) : null;
          } catch {
            json = { raw: chunks };
          }
          resolve({ statusCode: res.statusCode || 0, json });
        });
      }
    );
    req.on('error', reject);
    if (raw) req.write(raw);
    req.end();
  });
}

function startNextAppServer(params: { cwd: string; port: number; apiPort: number }): ChildProcess {
  const bin = path.join(params.cwd, 'node_modules', 'next', 'dist', 'bin', 'next');
  return spawn(process.execPath, [bin, 'dev', '-p', String(params.port), '-H', '127.0.0.1'], {
    cwd: params.cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NEXT_PUBLIC_API_URL: `http://127.0.0.1:${params.apiPort}`,
      NEXT_TELEMETRY_DISABLED: '1'
    }
  });
}

async function killProc(proc: ChildProcess | null): Promise<void> {
  if (!proc || !proc.pid) return;
  if (process.platform === 'win32') {
    await execFileAsync('taskkill', ['/PID', String(proc.pid), '/T', '/F']).catch(() => { });
  } else {
    proc.kill('SIGTERM');
  }
}

async function launchBrowser(): Promise<Browser> {
  for (const executablePath of [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
  ]) {
    if (fs.existsSync(executablePath)) {
      return chromium.launch({ headless: true, executablePath });
    }
  }
  return chromium.launch({ headless: true });
}

async function assertNoBrokenImages(page: Page, contextLabel: string): Promise<void> {
  const broken = await page.evaluate(() => {
    const imgs = Array.from(document.querySelectorAll('img'));
    return imgs
      .filter((img) => img.complete && img.naturalWidth === 0)
      .map((img) => img.getAttribute('src') || img.getAttribute('alt') || 'unknown-img');
  });
  assert.equal(broken.length, 0, `${contextLabel}: broken images found: ${broken.join(', ')}`);
}

async function assertViewportLayout(page: Page, width: number, height: number, screenshotPath: string, label: string) {
  await page.setViewportSize({ width, height });
  await delay(350);
  await page.screenshot({ path: screenshotPath, fullPage: false });
  const overflowInfo = await page.evaluate(() => {
    const overflow = document.documentElement.scrollWidth - window.innerWidth;
    const culprits = overflow > 2
      ? Array.from(document.querySelectorAll('*'))
        .filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1)
        .slice(0, 6)
        .map((el) => `${el.tagName}.${String((el as HTMLElement).className || '').slice(0, 60)} right=${Math.round(el.getBoundingClientRect().right)}`)
      : [];
    return { overflow, culprits };
  });
  assert.ok(
    overflowInfo.overflow <= 2,
    `${label} (${width}x${height}) horizontal overflow=${overflowInfo.overflow}px [${overflowInfo.culprits.join(' | ')}]`
  );
}

async function main() {
  const results: CaseResult[] = [];
  const containers: string[] = [];
  const pools: StrictPgPool[] = [];
  const cleanups: Array<() => Promise<void>> = [];
  let buyerProc: ChildProcess | null = null;
  let sellerProc: ChildProcess | null = null;
  let browser: Browser | null = null;

  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

  async function runCase(name: string, fn: () => Promise<void>) {
    const t = Date.now();
    try {
      await fn();
      results.push({ name, passed: true, ms: Date.now() - t });
      console.log(`PASS: ${name}`);
    } catch (err: any) {
      results.push({ name, passed: false, ms: Date.now() - t, error: err?.message || String(err) });
      console.error(`FAIL: ${name}\n  -> ${err?.stack || err}`);
    }
  }

  try {
    const runId = crypto.randomBytes(4).toString('hex');
    const [custPort, merchPort, redisPort, apiPort, buyerPort, sellerPort] = await Promise.all([
      getFreePort(), getFreePort(), getFreePort(), getFreePort(), getFreePort(), getFreePort()
    ]);

    const custC = `sv-p25-e2e-cust-${runId}`;
    const merchC = `sv-p25-e2e-merch-${runId}`;
    const redisC = `sv-p25-e2e-redis-${runId}`;
    containers.push(custC, merchC, redisC);

    await Promise.all([
      runDocker(['run', '-d', '--name', custC, '-e', 'POSTGRES_USER=postgres', '-e', 'POSTGRES_PASSWORD=postgres', '-e', 'POSTGRES_DB=cust_db', '-p', `127.0.0.1:${custPort}:5432`, 'postgres:16-alpine']),
      runDocker(['run', '-d', '--name', merchC, '-e', 'POSTGRES_USER=postgres', '-e', 'POSTGRES_PASSWORD=postgres', '-e', 'POSTGRES_DB=merch_db', '-p', `127.0.0.1:${merchPort}:5432`, 'pgvector/pgvector:pg16']),
      runDocker(['run', '-d', '--name', redisC, '-p', `127.0.0.1:${redisPort}:6379`, 'redis:7-alpine'])
    ]);

    const custPool = createStrictPgPool(`postgres://postgres:postgres@127.0.0.1:${custPort}/cust_db`, 'customer');
    const merchPool = createStrictPgPool(`postgres://postgres:postgres@127.0.0.1:${merchPort}/merch_db`, 'merchant');
    pools.push(custPool, merchPool);

    await waitForUntil(async () => {
      await custPool.query('SELECT 1');
      await merchPool.query('SELECT 1');
      return true;
    }, 35000, 'Isolated Postgres containers did not become ready');

    const repoRoot = path.resolve(__dirname, '..', '..');
    await custPool.query(fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/customer-db/schema.sql'), 'utf8'));
    await merchPool.query(fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/merchant-db/schema.sql'), 'utf8'));
    await runMerchantMigrations(merchPool);

    const kycDir = fs.mkdtempSync(path.join(os.tmpdir(), `sv-p25-e2e-${runId}-`));
    cleanups.push(async () => fs.rmSync(kycDir, { recursive: true, force: true }));
    const kycStorage = new FilesystemKycDocumentStorage(kycDir);

    const jwtSecret = 'phase-25-capstone-e2e-jwt-secret-32chars!';
    const buyerBaseUrl = `http://127.0.0.1:${buyerPort}`;
    const sellerBaseUrl = `http://127.0.0.1:${sellerPort}`;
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
      jwtExpiresIn: '2h',
      allowedOrigins: [buyerBaseUrl, sellerBaseUrl],
      kycStorageDir: kycDir,
      notificationWorkerEnabled: false,
      deliverySimulationEnabled: true,
      razorpayMode: 'test',
      razorpayKeyId: 'rzp_test_p25e2ekey123',
      razorpayKeySecret: 'p25_e2e_test_secret_not_real'
    };

    const server = await startGatewayServer(config, {
      customerPool: custPool,
      merchantPool: merchPool,
      kycStorage,
      enableRedisAdapter: false,
      startNotificationWorker: false
    });
    cleanups.push(async () => server.shutdown());

    // Add one unrelated non-demo merchant record to prove demoReset leaves non-demo rows intact
    const nonDemoStoreId = crypto.randomUUID();
    await merchPool.query(
      `INSERT INTO merchants (
         id, business_name, category, owner_phone, owner_email, password_hash,
         is_verified, upi_vpa, address, pincode, latitude, longitude, is_open
       ) VALUES ($1, 'Preexisting Non-Demo Store', 'GROCERY', '+919888800001', 'nondemo@example.test', 'hash', false, 'nondemo@upi', '10 MG Road', '560001', 12.9716, 77.5946, false)`,
      [nonDemoStoreId]
    );

    // ------------------------------------------------------------------
    // 1. Demo Setup Atomicity, CLI Safeguards & Idempotent npm run demo:setup
    // ------------------------------------------------------------------
    const demoEnv = {
      ...process.env,
      NODE_ENV: 'development',
      CUSTOMER_DB_URL: `postgresql://postgres:postgres@127.0.0.1:${custPort}/cust_db`,
      MERCHANT_DB_URL: `postgresql://postgres:postgres@127.0.0.1:${merchPort}/merch_db`,
      REDIS_URL: `redis://127.0.0.1:${redisPort}`,
      KYC_STORAGE_DIR: kycDir
    };

    const runCli = async (cmd: string, args: string[], envOverride: Record<string, string | undefined>) => {
      try {
        const res = await execFileAsync(cmd, args, {
          cwd: repoRoot,
          env: envOverride as NodeJS.ProcessEnv,
          shell: process.platform === 'win32',
          timeout: 120000,
          encoding: 'utf8'
        });
        return { code: 0, stdout: res.stdout, stderr: res.stderr };
      } catch (e: any) {
        return { code: typeof e?.code === 'number' ? e.code : 1, stdout: String(e?.stdout || ''), stderr: String(e?.stderr || e?.message || '') };
      }
    };

    await runCase('1. Opt-in npm demo:setup safeguards, rollback atomicity & idempotency', async () => {
      // 1a. Missing --confirm-demo fails cleanly
      const missingFlag = await runCli('npx', ['tsx', 'services/api-gateway/src/scripts/demoSetup.ts'], demoEnv);
      assert.notEqual(missingFlag.code, 0);
      assert.match(missingFlag.stderr + missingFlag.stdout, /--confirm-demo/i);

      // 1b. Production NODE_ENV is hard-blocked before touching DB
      const prodAttempt = await runCli('npm', ['run', 'demo:setup'], { ...demoEnv, NODE_ENV: 'production' });
      assert.notEqual(prodAttempt.code, 0);
      assert.match(prodAttempt.stderr + prodAttempt.stdout, /NODE_ENV=production/i);

      // 1c. Failed provisioning transaction rolls back DB rows & newly created KYC files completely
      let storeCalls = 0;
      const failingStorage = {
        store: async (params: Parameters<FilesystemKycDocumentStorage['store']>[0]) => {
          storeCalls += 1;
          if (storeCalls === 3) {
            throw new Error('Injected storage write failure on 3rd KYC file');
          }
          return kycStorage.store(params);
        },
        retrieve: (k: string) => kycStorage.retrieve(k),
        delete: (k: string) => kycStorage.delete(k)
      };
      await assert.rejects(
        () =>
          runDemoSetup({
            nodeEnv: 'test',
            confirmDemo: true,
            reset: false,
            customerPool: custPool,
            merchantPool: merchPool,
            kycStorage: failingStorage,
            runMigrations: false
          }),
        /Injected storage write failure/
      );
      const storesAfterFail = await merchPool.query(
        `SELECT COUNT(*)::int AS cnt FROM merchants WHERE id = ANY($1::uuid[])`,
        [[DEMO_STORES.freshBasket.id, DEMO_STORES.sunriseGrocers.id, DEMO_STORES.urbanMart.id]]
      );
      assert.equal(storesAfterFail.rows[0].cnt, 0, 'Failed provisioning must leave zero partial demo stores');
      const buyerAfterFail = await custPool.query(`SELECT COUNT(*)::int AS cnt FROM users WHERE id = $1`, [DEMO_UUIDS.BUYER_PRIMARY]);
      assert.equal(buyerAfterFail.rows[0].cnt, 0, 'Failed provisioning must leave zero partial demo buyer');
      assert.equal(fs.readdirSync(kycDir).length, 0, 'Failed provisioning must clean up any partial KYC files on disk');

      // 1d. Invoke actual npm run demo:setup twice (repeated idempotency check)
      const firstRun = await runCli('npm', ['run', 'demo:setup'], demoEnv);
      assert.equal(firstRun.code, 0, `npm run demo:setup failed: ${firstRun.stderr}\n${firstRun.stdout}`);
      const secondRun = await runCli('npm', ['run', 'demo:setup'], demoEnv);
      assert.equal(secondRun.code, 0, `repeated npm run demo:setup failed: ${secondRun.stderr}\n${secondRun.stdout}`);

      const storeCnt = await merchPool.query(
        `SELECT COUNT(*)::int AS cnt FROM merchants WHERE id = ANY($1::uuid[])`,
        [[DEMO_STORES.freshBasket.id, DEMO_STORES.sunriseGrocers.id, DEMO_STORES.urbanMart.id]]
      );
      assert.equal(storeCnt.rows[0].cnt, 3);
      const listingCnt = await merchPool.query(
        `SELECT COUNT(*)::int AS cnt FROM store_product_listings WHERE merchant_id = ANY($1::uuid[])`,
        [[DEMO_STORES.freshBasket.id, DEMO_STORES.sunriseGrocers.id, DEMO_STORES.urbanMart.id]]
      );
      assert.equal(listingCnt.rows[0].cnt, 7, 'Repeated demo:setup must not duplicate store listings');
      assert.ok(fs.readdirSync(kycDir).length >= 3, 'Demo KYC files provisioned on disk');
    });

    buyerProc = startNextAppServer({ cwd: path.join(repoRoot, 'apps/buyer-web'), port: buyerPort, apiPort });
    sellerProc = startNextAppServer({ cwd: path.join(repoRoot, 'apps/seller-web'), port: sellerPort, apiPort });
    await Promise.all([
      waitForHttpReady(buyerBaseUrl, 120000),
      waitForHttpReady(sellerBaseUrl, 120000)
    ]);

    const adminRow = await merchPool.query(`SELECT id FROM admin_accounts WHERE LOWER(email) = LOWER($1)`, [
      DEMO_CREDENTIALS.admin.email
    ]);
    assert.ok(adminRow.rows[0]?.id, 'Demo admin account must exist before browser tests');
    const adminId = String(adminRow.rows[0].id);

    const adminTok = jwt.sign(
      { sub: adminId, role: 'ADMIN', principalType: ADMIN_ACCOUNT_PRINCIPAL_TYPE, email: DEMO_CREDENTIALS.admin.email },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-admin', expiresIn: '2h' }
    );
    const ownerTok = jwt.sign(
      { sub: DEMO_UUIDS.SELLER_OWNER, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE, email: DEMO_CREDENTIALS.sellerOwner.email },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-seller', expiresIn: '2h' }
    );
    const staffTok = jwt.sign(
      { sub: DEMO_UUIDS.SELLER_STAFF, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE, email: DEMO_CREDENTIALS.sellerStaff.email },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-seller', expiresIn: '2h' }
    );
    const buyerTok = jwt.sign(
      {
        sub: DEMO_UUIDS.BUYER_PRIMARY,
        role: 'BUYER',
        email: DEMO_CREDENTIALS.buyer.email,
        fullName: DEMO_CREDENTIALS.buyer.fullName,
        phone: DEMO_CREDENTIALS.buyer.phone
      },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-buyer', expiresIn: '2h' }
    );

    browser = await launchBrowser();
    const adminCtx: BrowserContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const sellerCtx: BrowserContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const buyerCtx: BrowserContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });

    const adminPage = await adminCtx.newPage();
    const sellerPage = await sellerCtx.newPage();
    const buyerPage = await buyerCtx.newPage();

    const pageErrors: string[] = [];
    for (const [label, pg] of [['Admin', adminPage], ['Seller', sellerPage], ['Buyer', buyerPage]] as const) {
      pg.on('pageerror', (e) => pageErrors.push(`${label} pageerror: ${e.message}`));
    }

    // Hydrate Admin session via /admin
    await adminPage.goto(`${sellerBaseUrl}/admin`, { waitUntil: 'domcontentloaded', timeout: 120000 });
    await adminPage.evaluate((tok) => {
      window.localStorage.setItem('streetverse_admin_token', tok);
    }, adminTok);

    // Hydrate Seller Owner session via /
    await sellerPage.goto(sellerBaseUrl, { waitUntil: 'domcontentloaded', timeout: 120000 });
    await sellerPage.evaluate(
      ({ tok, storeId }) => {
        window.localStorage.setItem('streetverse_seller_token', tok);
        window.localStorage.setItem('streetverse_seller_selected_store_id', storeId);
      },
      { tok: ownerTok, storeId: DEMO_STORES.freshBasket.id }
    );

    // Hydrate Buyer session via /
    await buyerPage.goto(buyerBaseUrl, { waitUntil: 'domcontentloaded', timeout: 120000 });
    await buyerPage.evaluate((tok) => {
      window.localStorage.setItem('streetverse_buyer_token', tok);
    }, buyerTok);

    // ------------------------------------------------------------------
    // 2. ADMIN: Review & Approve [DEMO] Sunrise Grocers KYC in UI
    // ------------------------------------------------------------------
    await runCase('2. ADMIN: Approves [DEMO] Sunrise Grocers KYC (is_open stays false)', async () => {
      await adminPage.goto(`${sellerBaseUrl}/admin/stores/${DEMO_STORES.sunriseGrocers.id}`, {
        waitUntil: 'domcontentloaded',
        timeout: 120000
      });
      await adminPage.getByText('[DEMO] Sunrise Grocers').first().waitFor({ timeout: 30000 });
      await adminPage.getByRole('button', { name: /Mark Submission Under Review/i }).click();

      // Wait for checklist & check every checkbox inside Structured Approval Checklist
      await adminPage.getByText('Structured Approval Checklist').first().waitFor({ timeout: 20000 });
      const checkboxes = adminPage.locator('input[type="checkbox"]');
      const count = await checkboxes.count();
      assert.ok(count >= 9, `expected structured checklist checkboxes (got ${count})`);
      for (let i = 0; i < count; i++) {
        const box = checkboxes.nth(i);
        if (!(await box.isChecked())) {
          await box.check();
        }
      }

      const approveBtn = adminPage.getByRole('button', { name: /Approve Physical Store Onboarding/i });
      await approveBtn.waitFor({ timeout: 10000 });
      assert.equal(await approveBtn.isDisabled(), false, 'Approve button enabled once all checkboxes ticked');
      await approveBtn.click();

      await waitForUntil(async () => {
        const res = await merchPool.query(
          `SELECT p.status AS onboarding_status, m.is_open
           FROM store_onboarding_profiles p
           JOIN merchants m ON m.id = p.merchant_id
           WHERE p.merchant_id = $1`,
          [DEMO_STORES.sunriseGrocers.id]
        );
        return res.rows[0]?.onboarding_status === 'APPROVED';
      }, 20000, 'Sunrise Grocers onboarding was not marked APPROVED');

      const verifyRow = await merchPool.query(
        `SELECT is_open FROM merchants WHERE id = $1`,
        [DEMO_STORES.sunriseGrocers.id]
      );
      assert.equal(verifyRow.rows[0].is_open, false, 'Admin approval must NEVER auto-open merchants.is_open');

      await assertViewportLayout(
        adminPage,
        1440,
        900,
        path.join(SCREENSHOT_DIR, 'p25_admin_kyc_approved_desktop.png'),
        'Admin KYC approved desktop'
      );
      await assertViewportLayout(
        adminPage,
        390,
        844,
        path.join(SCREENSHOT_DIR, 'p26_admin_kyc_mobile_390.png'),
        'Admin KYC approved mobile'
      );
      await adminPage.setViewportSize({ width: 1440, height: 900 });
    });

    // ------------------------------------------------------------------
    // 3. SELLER: Store Switch State Reset, Catalogue Listing, Stock Allocation & Staff RBAC
    // ------------------------------------------------------------------
    await runCase('3. SELLER: Configures newly approved Sunrise listing/stock, isolates store switches & enforces Staff RBAC', async () => {
      await sellerPage.goto(sellerBaseUrl, { waitUntil: 'domcontentloaded', timeout: 120000 });
      await sellerPage.locator('#seller-store-selector').waitFor({ timeout: 30000 });

      // Switch to [DEMO] Sunrise Grocers via selector
      await sellerPage.locator('#seller-store-selector').selectOption(DEMO_STORES.sunriseGrocers.id);
      await sellerPage.getByText('Verified & Approved').first().waitFor({ timeout: 20000 });

      // Open Store Catalogue -> Global Catalogue Picker -> Add Rice
      await sellerPage.getByRole('button', { name: /Store Catalogue/i }).click();
      await sellerPage.getByRole('button', { name: /Global Catalogue Picker/i }).click();
      await sellerPage.getByText('[DEMO] India Gate Classic Basmati Rice').first().waitFor({ timeout: 20000 });
      await sellerPage.getByRole('button', { name: /\+ Add to Store/i }).first().click();

      await sellerPage.locator('#listing-price-input').waitFor({ timeout: 15000 });
      await sellerPage.locator('#listing-price-input').fill('121.00');
      await sellerPage.getByRole('button', { name: /Publish Listing/i }).click();
      await sellerPage.getByText(/Listed "/i).first().waitFor({ timeout: 20000 });

      // Navigate to Store Inventory & allocate 15 units
      await sellerPage.getByRole('button', { name: /Store Inventory/i }).click();
      await sellerPage.getByRole('button', { name: /\+ Allocate/i }).first().waitFor({ timeout: 20000 });
      await sellerPage.getByRole('button', { name: /\+ Allocate/i }).first().click();
      await sellerPage.locator('#inv-action-qty').fill('15');
      await sellerPage.getByRole('button', { name: 'Allocate Online Stock' }).click();
      await sellerPage.getByText(/Allocated \+15/i).first().waitFor({ timeout: 20000 });

      // Switch back to [DEMO] FreshBasket Kirana and verify Sunrise alerts/modals clear cleanly
      await sellerPage.locator('#seller-store-selector').selectOption(DEMO_STORES.freshBasket.id);
      await sellerPage.getByText('Online Stock Allocation — [DEMO] FreshBasket Kirana').first().waitFor({ timeout: 20000 });
      const allocatedBanner = await sellerPage.getByText(/Allocated \+15/i).count();
      assert.equal(allocatedBanner, 0, 'Store-specific success banner must clear cleanly upon store switch');

      await assertViewportLayout(
        sellerPage,
        1440,
        900,
        path.join(SCREENSHOT_DIR, 'p26_seller_inventory_desktop_1440.png'),
        'Seller Inventory desktop'
      );

      // Staff RBAC checks (Staff belongs to FreshBasket only)
      const staffBilling = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${DEMO_STORES.freshBasket.id}/billing`,
        headers: { Authorization: `Bearer ${staffTok}` }
      });
      assert.equal(staffBilling.statusCode, 403, `Staff must not manage store billing (got ${staffBilling.statusCode})`);

      const staffOtherStoreOrders = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/seller/stores/${DEMO_STORES.sunriseGrocers.id}/orders`,
        headers: { Authorization: `Bearer ${staffTok}` }
      });
      assert.equal(staffOtherStoreOrders.statusCode, 403, `Staff must not read unassigned store orders (got ${staffOtherStoreOrders.statusCode})`);
    });

    // ------------------------------------------------------------------
    // 4. BUYER: Location, Discovery, Variant Switch, Compare, Cart Store Switch & Honest Checkout
    // ------------------------------------------------------------------
    let mainCodOrderId = '';
    await runCase('4. BUYER: Discovers stores, switches variant, compares prices, checks store-switch cart modal & places COD order', async () => {
      await buyerPage.goto(buyerBaseUrl, { waitUntil: 'domcontentloaded', timeout: 120000 });
      // Set Koramangala Bengaluru coordinates via Location Bar UI to exercise hyperlocal spatial discovery
      await buyerPage.getByRole('button', { name: /Set Location|Change Location/i }).waitFor({ timeout: 25000 });
      await buyerPage.getByRole('button', { name: /Set Location|Change Location/i }).click();
      await buyerPage.locator('input[placeholder="e.g. Kothrud, Pune 411038"]').fill('Koramangala 4th Block, Bengaluru 560034');
      await buyerPage.locator('input[placeholder="18.5074"]').fill(String(DEMO_CREDENTIALS.buyer.latitude));
      await buyerPage.locator('input[placeholder="73.8077"]').fill(String(DEMO_CREDENTIALS.buyer.longitude));
      await buyerPage.getByRole('button', { name: /Apply Location/i }).click();

      await buyerPage.getByText('[DEMO] FreshBasket Kirana').first().waitFor({ timeout: 30000 });
      await assertNoBrokenImages(buyerPage, 'Buyer Home Desktop');

      await assertViewportLayout(
        buyerPage,
        1440,
        900,
        path.join(SCREENSHOT_DIR, 'p25_buyer_home_desktop.png'),
        'Buyer Home desktop'
      );

      // Navigate to FreshBasket storefront -> Rice listing
      await buyerPage.goto(
        `${buyerBaseUrl}/stores/${DEMO_STORES.freshBasket.id}/products/${DEMO_UUIDS.LISTING_FB_RICE_1KG}`,
        { waitUntil: 'domcontentloaded', timeout: 120000 }
      );
      await buyerPage.getByText('[DEMO] India Gate Classic Basmati Rice (1 kg)').first().waitFor({ timeout: 25000 });
      await assertNoBrokenImages(buyerPage, 'Buyer Product Detail');

      // Switch variant 5 kg Family Pack <-> 1 kg Pack
      await buyerPage.getByRole('button', { name: /5 kg Family Pack/i }).click();
      await buyerPage.getByText(/₹545/i).first().waitFor({ timeout: 15000 });
      await buyerPage.getByRole('button', { name: /1 kg Pack/i }).click();
      await buyerPage.getByText(/₹118/i).first().waitFor({ timeout: 15000 });

      // Cross-store comparison shows UrbanMart Express
      await buyerPage.getByText('Compare Store Prices').first().waitFor({ timeout: 15000 });
      await buyerPage.getByText('[DEMO] UrbanMart Express').first().waitFor({ timeout: 15000 });

      await assertViewportLayout(
        buyerPage,
        1440,
        900,
        path.join(SCREENSHOT_DIR, 'p26_buyer_product_detail_desktop_1440.png'),
        'Buyer Product Detail desktop'
      );

      // Add 1 kg Rice from FreshBasket to cart
      await buyerPage.getByRole('button', { name: /Add to Cart/i }).click();
      await buyerPage.getByText(/Saved .* to your cart/i).first().waitFor({ timeout: 15000 });

      // Attempt adding from UrbanMart Express -> BuyerStoreSwitchModal appears -> Keep Existing Cart
      await buyerPage.goto(
        `${buyerBaseUrl}/stores/${DEMO_STORES.urbanMart.id}/products/${DEMO_UUIDS.LISTING_UM_RICE_1KG}`,
        { waitUntil: 'domcontentloaded', timeout: 120000 }
      );
      await buyerPage.getByRole('button', { name: /Add to Cart/i }).waitFor({ timeout: 20000 });
      await buyerPage.getByRole('button', { name: /Add to Cart/i }).click();
      await buyerPage.getByRole('button', { name: /Keep Existing Cart/i }).waitFor({ timeout: 15000 });
      await buyerPage.getByRole('button', { name: /Keep Existing Cart/i }).click();

      // Proceed to Cart & Checkout
      await buyerPage.goto(`${buyerBaseUrl}/cart`, { waitUntil: 'domcontentloaded', timeout: 120000 });
      await buyerPage.getByText('[DEMO] FreshBasket Kirana').first().waitFor({ timeout: 20000 });
      await assertViewportLayout(
        buyerPage,
        1440,
        900,
        path.join(SCREENSHOT_DIR, 'p26_buyer_cart_desktop_1440.png'),
        'Buyer Cart desktop'
      );
      await assertViewportLayout(
        buyerPage,
        390,
        844,
        path.join(SCREENSHOT_DIR, 'p26_buyer_cart_mobile_390.png'),
        'Buyer Cart mobile'
      );
      await buyerPage.setViewportSize({ width: 1440, height: 900 });

      await buyerPage.goto(`${buyerBaseUrl}/checkout`, { waitUntil: 'domcontentloaded', timeout: 120000 });
      await buyerPage.getByTestId('place-order-btn').waitFor({ timeout: 20000 });

      // Verify updated honest UPI copy is shown (and stale Phase 2.3B copy is gone)
      const checkoutBody = await buyerPage.locator('body').innerText();
      assert.equal(checkoutBody.includes('UPI (Razorpay Checkout)'), true, 'Checkout must describe Razorpay UPI Checkout honestly');
      assert.equal(checkoutBody.includes('Actual gateway payment is not implemented yet'), false, 'Outdated UPI copy must not exist');
      assert.equal(
        checkoutBody.includes('Delivery Charges Not Configured') && checkoutBody.includes('UNCONFIGURED'),
        true,
        'Unconfigured delivery fee disclosure must remain honest'
      );

      await assertViewportLayout(
        buyerPage,
        1440,
        900,
        path.join(SCREENSHOT_DIR, 'p26_buyer_checkout_desktop_1440.png'),
        'Buyer Checkout desktop'
      );

      await buyerPage.getByTestId('place-order-btn').click();
      await buyerPage.waitForURL(/\/orders\/[0-9a-f-]+/i, { timeout: 30000 });
      mainCodOrderId = buyerPage.url().match(/\/orders\/([0-9a-f-]+)/i)?.[1] || '';
      assert.ok(mainCodOrderId, 'COD order placed successfully');

      // Also verify via API that an accepted UPI order remains blocked with 409 PAYMENT_TOTAL_UNFINALIZED until delivery fee is configured
      const putCartRes = await httpRequest({
        port: apiPort,
        method: 'PUT',
        path: `/api/v1/buyer/cart/items/${DEMO_UUIDS.LISTING_UM_MILK_1L}`,
        headers: { Authorization: `Bearer ${buyerTok}` },
        body: { storeId: DEMO_STORES.urbanMart.id, quantity: 1, replaceCart: true }
      });
      assert.equal(putCartRes.statusCode, 200, JSON.stringify(putCartRes.json));
      const upiOrderRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: '/api/v1/buyer/checkout/orders',
        headers: { Authorization: `Bearer ${buyerTok}` },
        body: {
          storeId: DEMO_STORES.urbanMart.id,
          paymentMethod: 'UPI',
          addressSnapshot: {
            recipientName: DEMO_CREDENTIALS.buyer.fullName,
            phone: DEMO_CREDENTIALS.buyer.phone,
            line1: DEMO_CREDENTIALS.buyer.address,
            city: 'Bengaluru',
            pincode: '560034'
          }
        }
      });
      assert.equal(upiOrderRes.statusCode, 201, JSON.stringify(upiOrderRes.json));
      const upiOrderId = upiOrderRes.json.order.id;
      const partnerTok = jwt.sign(
        { sub: DEMO_UUIDS.PARTNER_OWNER, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE, email: DEMO_CREDENTIALS.partnerOwner.email },
        jwtSecret,
        { issuer: 'streetverse-api', audience: 'streetverse-seller', expiresIn: '2h' }
      );
      await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/seller/stores/${DEMO_STORES.urbanMart.id}/orders/${upiOrderId}/accept`,
        headers: { Authorization: `Bearer ${partnerTok}` },
        body: {}
      });
      const payStatusRes = await httpRequest({
        port: apiPort,
        method: 'GET',
        path: `/api/v1/buyer/orders/${upiOrderId}/payment`,
        headers: { Authorization: `Bearer ${buyerTok}` }
      });
      assert.equal(payStatusRes.statusCode, 200);
      assert.equal(payStatusRes.json.payment.canPay, false);
      assert.equal(payStatusRes.json.payment.blockedCode, 'PAYMENT_TOTAL_UNFINALIZED');

      const payGateRes = await httpRequest({
        port: apiPort,
        method: 'POST',
        path: `/api/v1/buyer/orders/${upiOrderId}/payment`,
        headers: { Authorization: `Bearer ${buyerTok}` },
        body: {}
      });
      assert.equal(payGateRes.statusCode, 409, `UPI payment with unconfigured delivery fee must return 409 (got ${payGateRes.statusCode}: ${JSON.stringify(payGateRes.json)})`);
      assert.equal(payGateRes.json.code, 'PAYMENT_TOTAL_UNFINALIZED');
    });

    // ------------------------------------------------------------------
    // 5. SELLER -> ADMIN -> BUYER: Order Accept -> Mark Ready -> Deliver -> Buyer Live Status Separation
    // ------------------------------------------------------------------
    let mainDeliveryRef = '';
    await runCase('5. SELLER -> ADMIN -> BUYER: Accept COD -> Mark Ready -> Simulate Delivery -> Verify 3-status separation', async () => {
      await sellerPage.goto(
        `${sellerBaseUrl}/?tab=ORDERS&storeId=${DEMO_STORES.freshBasket.id}`,
        { waitUntil: 'domcontentloaded', timeout: 120000 }
      );
      await sellerPage.getByTestId(`seller-order-card-${mainCodOrderId}`).waitFor({ timeout: 30000 });
      await sellerPage
        .getByTestId(`seller-order-card-${mainCodOrderId}`)
        .getByRole('button', { name: /Inspect Details/i })
        .click();
      await sellerPage.getByTestId('seller-accept-order-btn').click();
      await sellerPage.getByRole('button', { name: /Confirm Accept Order/i }).click();
      await sellerPage.getByText(/accepted \(ACCEPTED\)/i).first().waitFor({ timeout: 20000 });

      await sellerPage.getByTestId('seller-mark-ready').waitFor({ timeout: 20000 });
      await sellerPage.getByTestId('seller-mark-ready').click();
      await sellerPage.getByText(/DEMO delivery SV-DEMO-\d{4,}/i).first().waitFor({ timeout: 20000 });

      const dRow = await merchPool.query(`SELECT id, partner_reference, status FROM delivery_simulations WHERE order_id = $1`, [mainCodOrderId]);
      assert.equal(dRow.rows.length, 1);
      mainDeliveryRef = String(dRow.rows[0].partner_reference);

      await assertViewportLayout(
        sellerPage,
        1440,
        900,
        path.join(SCREENSHOT_DIR, 'p25_seller_orders_desktop.png'),
        'Seller Orders desktop'
      );

      // Admin Delivery Operations advances stages through DELIVERED
      await adminPage.goto(`${sellerBaseUrl}/admin?tab=DELIVERIES`, { waitUntil: 'domcontentloaded', timeout: 120000 });
      await adminPage.getByTestId(`delivery-open-${mainDeliveryRef}`).waitFor({ timeout: 30000 });
      await adminPage.getByTestId(`delivery-open-${mainDeliveryRef}`).click();
      await adminPage.getByTestId('delivery-action-pickup').click();
      await adminPage.getByTestId('delivery-event-PICKED_UP').waitFor({ timeout: 15000 });
      await adminPage.getByTestId('delivery-action-out').click();
      await adminPage.getByTestId('delivery-event-OUT_FOR_DELIVERY').waitFor({ timeout: 15000 });
      await adminPage.getByTestId('delivery-action-deliver').click();
      await adminPage.getByTestId('delivery-confirm-action').click();
      await adminPage.getByTestId('delivery-event-DELIVERED').waitFor({ timeout: 15000 });

      await assertViewportLayout(
        adminPage,
        1440,
        900,
        path.join(SCREENSHOT_DIR, 'p25_admin_deliveries_desktop.png'),
        'Admin Deliveries desktop'
      );

      // Buyer sees Delivered simulation while COD payment strictly remains PENDING and order ACCEPTED
      await buyerPage.goto(`${buyerBaseUrl}/orders/${mainCodOrderId}`, { waitUntil: 'domcontentloaded', timeout: 120000 });
      await buyerPage.getByTestId('buyer-delivery-card').waitFor({ timeout: 25000 });
      await buyerPage.getByTestId('delivery-demo-badge').waitFor();
      await buyerPage.getByText(mainDeliveryRef).first().waitFor();
      assert.equal(
        await buyerPage.getByTestId('delivery-step-DELIVERED').getAttribute('data-state'),
        'complete'
      );

      const dbVerify = await merchPool.query(
        `SELECT status, payment_method, payment_status FROM buyer_orders WHERE id = $1`,
        [mainCodOrderId]
      );
      assert.equal(dbVerify.rows[0].status, 'ACCEPTED');
      assert.equal(dbVerify.rows[0].payment_method, 'COD');
      assert.equal(dbVerify.rows[0].payment_status, 'PENDING');
    });

    // ------------------------------------------------------------------
    // 6. Responsive Viewport & Zero Horizontal Overflow Checks (1440, 768, 390)
    // ------------------------------------------------------------------
    await runCase('6. Responsive layout checks across Desktop (1440), Tablet (768) & Mobile (390)', async () => {
      await assertViewportLayout(
        buyerPage,
        1440,
        900,
        path.join(SCREENSHOT_DIR, 'p25_buyer_order_desktop_1440.png'),
        'Buyer Order 1440'
      );
      await assertViewportLayout(
        buyerPage,
        768,
        1024,
        path.join(SCREENSHOT_DIR, 'p25_buyer_order_tablet_768.png'),
        'Buyer Order 768'
      );
      await assertViewportLayout(
        buyerPage,
        390,
        844,
        path.join(SCREENSHOT_DIR, 'p25_buyer_order_mobile_390.png'),
        'Buyer Order 390'
      );

      await buyerPage.goto(buyerBaseUrl, { waitUntil: 'domcontentloaded', timeout: 120000 });
      await buyerPage.getByText('[DEMO] FreshBasket Kirana').first().waitFor({ timeout: 25000 });
      await assertViewportLayout(
        buyerPage,
        390,
        844,
        path.join(SCREENSHOT_DIR, 'p25_buyer_home_mobile_390.png'),
        'Buyer Home 390'
      );

      await assertViewportLayout(
        sellerPage,
        768,
        1024,
        path.join(SCREENSHOT_DIR, 'p25_seller_orders_tablet_768.png'),
        'Seller Orders 768'
      );
      await assertViewportLayout(
        sellerPage,
        390,
        844,
        path.join(SCREENSHOT_DIR, 'p25_seller_orders_mobile_390.png'),
        'Seller Orders 390'
      );

      await assertViewportLayout(
        adminPage,
        768,
        1024,
        path.join(SCREENSHOT_DIR, 'p25_admin_deliveries_tablet_768.png'),
        'Admin Deliveries 768'
      );
      await assertViewportLayout(
        adminPage,
        390,
        844,
        path.join(SCREENSHOT_DIR, 'p25_admin_deliveries_mobile_390.png'),
        'Admin Deliveries 390'
      );

      assert.equal(pageErrors.length, 0, `Uncaught browser page errors: ${pageErrors.join(' | ')}`);
    });

    await buyerCtx.close();
    await sellerCtx.close();
    await adminCtx.close();

    // ------------------------------------------------------------------
    // 7. Opt-in npm run demo:reset Check (Cleans Demo Data & KYC Files, Preserves Non-Demo Data)
    // ------------------------------------------------------------------
    await runCase('7. npm run demo:reset removes all [DEMO] rows and KYC files while keeping unrelated store intact', async () => {
      const resetRun = await runCli('npm', ['run', 'demo:reset'], demoEnv);
      assert.equal(resetRun.code, 0, `npm run demo:reset failed: ${resetRun.stderr}\n${resetRun.stdout}`);
      assert.match(resetRun.stdout, /Capstone Demo Reset Complete/i);

      // Verify idempotent second demo:reset also exits cleanly
      const resetAgain = await runCli('npm', ['run', 'demo:reset'], demoEnv);
      assert.equal(resetAgain.code, 0, `repeated npm run demo:reset failed: ${resetAgain.stderr}\n${resetAgain.stdout}`);

      const demoLeft = await merchPool.query(
        `SELECT COUNT(*)::int AS cnt FROM merchants WHERE id = ANY($1::uuid[])`,
        [[DEMO_STORES.freshBasket.id, DEMO_STORES.sunriseGrocers.id, DEMO_STORES.urbanMart.id]]
      );
      assert.equal(demoLeft.rows[0].cnt, 0, 'All demo stores must be removed by npm run demo:reset');

      const buyerLeft = await custPool.query(
        `SELECT COUNT(*)::int AS cnt FROM users WHERE id = $1`,
        [DEMO_UUIDS.BUYER_PRIMARY]
      );
      assert.equal(buyerLeft.rows[0].cnt, 0, 'Demo buyer user must be removed by npm run demo:reset');

      assert.equal(fs.readdirSync(kycDir).length, 0, 'All demo KYC files must be removed from disk after demo:reset');

      const nonDemoKept = await merchPool.query(
        `SELECT id, business_name FROM merchants WHERE id = $1`,
        [nonDemoStoreId]
      );
      assert.equal(nonDemoKept.rows.length, 1, 'Preexisting non-demo store must NOT be deleted');
      assert.equal(nonDemoKept.rows[0].business_name, 'Preexisting Non-Demo Store');
    });
  } finally {
    if (browser) await browser.close().catch(() => { });
    await killProc(buyerProc);
    await killProc(sellerProc);
    for (let i = cleanups.length - 1; i >= 0; i--) {
      await cleanups[i]().catch((e) => console.error('cleanup', e));
    }
    for (const pool of pools) await pool.end().catch(() => { });
    await Promise.all(containers.map((c) => runDocker(['rm', '-f', c]).catch(() => { })));
  }

  console.log('\n========== Phase 2.5 Capstone E2E Results ==========');
  let passed = 0;
  for (const r of results) {
    console.log(`  ${r.passed ? 'PASS' : 'FAIL'} [${r.ms}ms] ${r.name}${r.error ? ` | ${r.error}` : ''}`);
    if (r.passed) passed++;
  }
  console.log(`Total: ${passed}/${results.length} passed`);
  if (passed !== results.length) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal Phase 2.5 E2E error:', err);
  process.exit(1);
});
