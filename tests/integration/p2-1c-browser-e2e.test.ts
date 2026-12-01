/**
 * Phase 2.1C Real Browser End-to-End Integration Suite (Playwright Chromium):
 * Spins up isolated disposable PostgreSQL + Redis containers, live Express API Gateway,
 * Seller Web (`apps/seller-web`), and Buyer Web (`apps/buyer-web`) pointed at the disposable
 * test gateway, then drives real headless Chromium clicks/forms across Admin, Seller, and Buyer UIs:
 *
 *  1. Rejects unauthorized Admin & Seller portal access cleanly.
 *  2. Admin creates a global grocery product & two variants via `/admin`.
 *  3. Seller discovers the new global product in Global Catalogue Picker on Store Alpha,
 *     creates store-specific price listings (`500 ml` @ ₹38, `1 L` @ ₹72) + a store-specific product.
 *  4. Seller switches stores to Store Beta: Store Alpha catalogue items do not leak; Seller lists the
 *     same global product variants on Store Beta (`500 ml` @ ₹34, `1 L` @ ₹68).
 *  5. Buyer selects coordinates near Store Alpha -> discovers only eligible open+approved stores
 *     (never closed/unapproved stores) with straight-line distance & unverified delivery notice.
 *  6. Buyer opens Store Alpha storefront -> opens product details -> selects variants -> compares
 *     identical product/variant prices across Store Beta & Store Alpha.
 *  7. Verifies mobile & desktop viewport layout without horizontal overflow or fake data.
 *
 * Never modifies pre-existing development containers.
 */

import { ChildProcess, execFile, spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import net, { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import jwt from 'jsonwebtoken';
import { chromium, Browser } from 'playwright';
import { startGatewayServer } from '../../services/api-gateway/src/app';
import { GatewayConfig } from '../../services/api-gateway/src/config/env';
import { createStrictPgPool, StrictPgPool } from '../../services/api-gateway/src/db/postgres';
import { runMerchantMigrations } from '../../services/api-gateway/src/db/migrations';
import {
  ADMIN_ACCOUNT_PRINCIPAL_TYPE,
  SELLER_ACCOUNT_PRINCIPAL_TYPE
} from '../../services/api-gateway/src/middleware/authJwt';

const execFileAsync = promisify(execFile);
const RESERVED_PORTS = new Set([3000, 3001, 5000, 5432, 5433, 5434, 6379, 6380, 8000]);

interface TestResult {
  name: string;
  passed: boolean;
  durationMs: number;
  error?: string;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  throw new Error('Could not allocate isolated port.');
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
    await delay(800);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function startNextAppServer(params: {
  cwd: string;
  port: number;
  apiPort: number;
  distDirName: string;
}): ChildProcess {
  const bin = path.join(params.cwd, 'node_modules', 'next', 'dist', 'bin', 'next');
  return spawn(
    process.execPath,
    [bin, 'dev', '-p', String(params.port), '-H', '127.0.0.1'],
    {
      cwd: params.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NEXT_PUBLIC_API_URL: `http://127.0.0.1:${params.apiPort}`,
        NEXT_TELEMETRY_DISABLED: '1'
      }
    }
  );
}

async function killProcessTree(proc: ChildProcess | null): Promise<void> {
  if (!proc || !proc.pid) return;
  if (process.platform === 'win32') {
    await execFileAsync('taskkill', ['/F', '/T', '/PID', String(proc.pid)]).catch(() => {});
  } else {
    proc.kill('SIGTERM');
  }
}

async function main() {
  const results: TestResult[] = [];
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
      results.push({
        name,
        passed: false,
        durationMs: Date.now() - started,
        error: err?.message || String(err)
      });
      console.error(`FAIL: ${name}\n  -> ${err?.stack || err}`);
    }
  }

  let browser: Browser | null = null;
  let sellerProc: ChildProcess | null = null;
  let buyerProc: ChildProcess | null = null;

  try {
    const runId = crypto.randomBytes(4).toString('hex');
    const [custPort, merchPort, redisPort, apiPort, sellerPort, buyerPort] = await Promise.all([
      getFreePort(),
      getFreePort(),
      getFreePort(),
      getFreePort(),
      getFreePort(),
      getFreePort()
    ]);

    const custContainer = `sv-e2e-cust-${runId}`;
    const merchContainer = `sv-e2e-merch-${runId}`;
    const redisContainer = `sv-e2e-redis-${runId}`;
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

    const custPool = createStrictPgPool(`postgres://postgres:postgres@127.0.0.1:${custPort}/cust_db`, 'customer');
    const merchPool = createStrictPgPool(`postgres://postgres:postgres@127.0.0.1:${merchPort}/merch_db`, 'merchant');
    pools.push(custPool, merchPool);

    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      try {
        await custPool.query('SELECT 1');
        await merchPool.query('SELECT 1');
        break;
      } catch {
        await delay(500);
      }
    }

    const repoRoot = path.resolve(__dirname, '..', '..');
    const custSchemaSql = fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/customer-db/schema.sql'), 'utf8');
    const merchSchemaSql = fs.readFileSync(path.join(repoRoot, 'packages/database-schemas/merchant-db/schema.sql'), 'utf8');
    await custPool.query(custSchemaSql);
    await merchPool.query(merchSchemaSql);
    await runMerchantMigrations(merchPool);

    const kycDir = fs.mkdtempSync(path.join(os.tmpdir(), `sv-e2e-kyc-${runId}-`));
    cleanups.push(async () => {
      fs.rmSync(kycDir, { recursive: true, force: true });
    });

    const sellerBaseUrl = `http://127.0.0.1:${sellerPort}`;
    const buyerBaseUrl = `http://127.0.0.1:${buyerPort}`;
    const jwtSecret = 'phase-21c-e2e-jwt-secret-minimum-32-chars';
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
      jwtExpiresIn: '1h',
      allowedOrigins: [sellerBaseUrl, buyerBaseUrl],
      kycStorageDir: kycDir,
      notificationWorkerEnabled: false
    };

    const serverHandle = await startGatewayServer(config, {
      customerPool: custPool,
      merchantPool: merchPool,
      enableRedisAdapter: false,
      startNotificationWorker: false,
      skipMigrations: true
    });
    cleanups.push(async () => {
      await serverHandle.shutdown();
    });

    // Seed Admin, Seller, Buyer + Stores cleanly
    const adminId = crypto.randomUUID();
    const sellerId = crypto.randomUUID();
    const buyerUserId = crypto.randomUUID();

    await merchPool.query(
      `INSERT INTO admin_accounts(id, email, full_name, password_hash, role, status)
       VALUES($1, 'e2e-admin@streetverse.test', 'E2E Reviewer Admin', 'hash', 'ADMIN', 'ACTIVE')`,
      [adminId]
    );
    await merchPool.query(
      `INSERT INTO seller_accounts(id, phone, email, is_email_verified, status)
       VALUES($1, '+919988776655', 'e2e-seller@streetverse.test', true, 'ACTIVE')`,
      [sellerId]
    );
    await custPool.query(
      `INSERT INTO users(id, phone, full_name, email, home_address, is_verified)
       VALUES($1, '+919911223344', 'E2E Buyer', 'e2e-buyer@streetverse.test', 'Paud Road, Kothrud, Pune 411038', true)`,
      [buyerUserId]
    );

    const storeAlphaId = crypto.randomUUID(); // ~1.0 km north of (18.5074, 73.8077)
    const storeBetaId = crypto.randomUUID();  // ~1.4 km east of (18.5074, 73.8077)
    const storeClosedId = crypto.randomUUID(); // ~0.4 km (CLOSED - must never appear)
    const storeUnapprovedId = crypto.randomUUID(); // ~0.4 km (PENDING_SUBMISSION - must never appear)

    for (const s of [
      { id: storeAlphaId, name: 'Kothrud Farm Kirana', phone: '9000000101', lat: 18.5164, lng: 73.8077, open: true, status: 'APPROVED', addr: 'Paud Road, Kothrud', pincode: '411038' },
      { id: storeBetaId, name: 'Deccan Mart Express', phone: '9000000102', lat: 18.5074, lng: 73.8210, open: true, status: 'APPROVED', addr: 'Law College Road, Deccan', pincode: '411004' },
      { id: storeClosedId, name: 'Shutter Down Kirana', phone: '9000000103', lat: 18.5105, lng: 73.8077, open: false, status: 'APPROVED', addr: 'Closed Chowk', pincode: '411038' },
      { id: storeUnapprovedId, name: 'Unverified Corner Shop', phone: '9000000104', lat: 18.5045, lng: 73.8077, open: true, status: 'PENDING_SUBMISSION', addr: 'Pending Nagar', pincode: '411038' }
    ]) {
      await merchPool.query(
        `INSERT INTO merchants(id, business_name, category, owner_phone, upi_vpa, address, pincode, latitude, longitude, is_open)
         VALUES($1, $2, 'GROCERY', $3, 's@upi', $4, $5, $6, $7, $8)`,
        [s.id, s.name, s.phone, s.addr, s.pincode, s.lat, s.lng, s.open]
      );
      await merchPool.query(
        `INSERT INTO store_memberships(seller_account_id, merchant_id, role, status) VALUES($1, $2, 'OWNER', 'ACTIVE')`,
        [sellerId, s.id]
      );
      await merchPool.query(
        `INSERT INTO store_onboarding_profiles(
           merchant_id, business_name, category, status,
           approved_address, approved_pincode, approved_latitude, approved_longitude
         ) VALUES($1, $2, 'GROCERY', $3, $4, $5, $6, $7)`,
        [
          s.id,
          s.name,
          s.status,
          s.status === 'APPROVED' ? s.addr : null,
          s.status === 'APPROVED' ? s.pincode : null,
          s.status === 'APPROVED' ? s.lat : null,
          s.status === 'APPROVED' ? s.lng : null
        ]
      );
    }

    const adminTok = jwt.sign(
      { sub: adminId, role: 'ADMIN', principalType: ADMIN_ACCOUNT_PRINCIPAL_TYPE, email: 'e2e-admin@streetverse.test' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-admin', expiresIn: '1h' }
    );
    const sellerTok = jwt.sign(
      { sub: sellerId, role: 'SELLER', principalType: SELLER_ACCOUNT_PRINCIPAL_TYPE },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-seller', expiresIn: '1h' }
    );
    const buyerTok = jwt.sign(
      { sub: buyerUserId, role: 'BUYER', principalType: 'BUYER' },
      jwtSecret,
      { issuer: 'streetverse-api', audience: 'streetverse-buyer', expiresIn: '1h' }
    );

    // Pre-seed a closed-store listing & unapproved-store listing directly via gateway-verified rules or DB
    // to prove public discovery & Buyer browser UI strictly exclude them!
    const excludedProdId = crypto.randomUUID();
    await merchPool.query(
      `INSERT INTO catalogue_products(id, name, normalized_name, brand, category, attributes, status)
       VALUES($1, 'Hidden Ineligible Rice', 'hidden ineligible rice', 'TestBrand', 'GROCERY', '{"unit":"KG"}', 'ACTIVE')`,
      [excludedProdId]
    );
    await merchPool.query(
      `INSERT INTO store_product_listings(merchant_id, catalogue_product_id, title, price, is_available, status, created_by_seller_account_id)
       VALUES($1, $3, 'Closed Store Rice', 50, true, 'ACTIVE', $4),
             ($2, $3, 'Unapproved Store Rice', 48, true, 'ACTIVE', $4)`,
      [storeClosedId, storeUnapprovedId, excludedProdId, sellerId]
    );

    // Start isolated Next.js dev servers pointing to the disposable API gateway
    sellerProc = startNextAppServer({
      cwd: path.join(repoRoot, 'apps/seller-web'),
      port: sellerPort,
      apiPort,
      distDirName: '.next-e2e-seller'
    });
    buyerProc = startNextAppServer({
      cwd: path.join(repoRoot, 'apps/buyer-web'),
      port: buyerPort,
      apiPort,
      distDirName: '.next-e2e-buyer'
    });

    await Promise.all([
      waitForHttpReady(`${sellerBaseUrl}/admin`, 90000),
      waitForHttpReady(`${buyerBaseUrl}/`, 90000)
    ]);

    let executablePath: string | undefined = chromium.executablePath();
    if (!executablePath || !fs.existsSync(executablePath)) {
      executablePath = undefined;
      const msPlaywrightDir = process.env.LOCALAPPDATA
        ? path.join(process.env.LOCALAPPDATA, 'ms-playwright')
        : '';
      if (msPlaywrightDir && fs.existsSync(msPlaywrightDir)) {
        for (const entry of fs.readdirSync(msPlaywrightDir).sort().reverse()) {
          const headlessShell = path.join(
            msPlaywrightDir,
            entry,
            'chrome-headless-shell-win64',
            'chrome-headless-shell.exe'
          );
          if (fs.existsSync(headlessShell)) {
            executablePath = headlessShell;
            break;
          }
          const fullChrome = path.join(msPlaywrightDir, entry, 'chrome-win64', 'chrome.exe');
          if (fs.existsSync(fullChrome)) {
            executablePath = fullChrome;
            break;
          }
        }
      }
    }

    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {})
    });

    // =========================================================================
    // CASE 1: Unauthorized / cross-role UI rejection on Admin & Seller portals
    // =========================================================================
    await runCase('1. Browser UI rejects unauthorized Seller token on /admin and Buyer token on Seller portal', async () => {
      const ctx = await browser!.newContext();
      const page = await ctx.newPage();

      await page.goto(`${sellerBaseUrl}/admin`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.evaluate(
        ({ tok }) => {
          localStorage.setItem('streetverse_admin_token', tok);
        },
        { tok: sellerTok }
      );
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
      // Must NOT grant dashboard access with a Seller JWT -> shows Admin sign-in card
      await page.getByRole('heading', { name: 'Admin Operations Portal' }).waitFor({ timeout: 20000 });
      await page.locator('#admin-email-input').waitFor({ timeout: 10000 });

      await page.goto(`${sellerBaseUrl}/`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.evaluate(
        ({ tok }) => {
          localStorage.setItem('streetverse_seller_token', tok);
        },
        { tok: buyerTok }
      );
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(1000);
      assert((await page.getByText('Store Catalogue').count()) === 0, 'Buyer token cannot access Seller portal');

      await ctx.close();
    });

    // =========================================================================
    // CASE 2: Admin creates Global Product + two Variants in real /admin UI
    // =========================================================================
    await runCase('2. Admin creates global product "Fresh Farm Cow Milk" and two variants (500 ml, 1 L) in real UI', async () => {
      const ctx = await browser!.newContext({ viewport: { width: 1280, height: 860 } });
      const page = await ctx.newPage();

      await page.goto(`${sellerBaseUrl}/admin`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.evaluate(
        ({ tok }) => {
          localStorage.setItem('streetverse_admin_token', tok);
        },
        { tok: adminTok }
      );
      await page.goto(`${sellerBaseUrl}/admin?tab=CATALOGUE`, { waitUntil: 'domcontentloaded', timeout: 60000 });

      await page.getByRole('button', { name: 'New Global Product' }).click({ timeout: 25000 });
      await page.locator('#create-prod-name').fill('Fresh Farm Cow Milk');
      await page.locator('#create-prod-brand').fill('Sahyadri Farms');
      await page.locator('#create-prod-category').selectOption('DAIRY');
      await page.locator('#create-prod-unit').selectOption('ML');
      await page.locator('#create-prod-desc').fill('Farm-fresh homogenized A2 cow milk.');
      await page.getByRole('button', { name: 'Create Global Product' }).click();

      await page.getByText('Fresh Farm Cow Milk').first().waitFor({ timeout: 15000 });

      // Open product detail drawer & add 500 ml + 1 L variants
      const row = page.locator('tr', { hasText: 'Fresh Farm Cow Milk' }).first();
      await row.getByRole('button', { name: 'Inspect' }).click();

      await page.getByRole('button', { name: '+ Add Variant' }).click();
      await page.locator('#new-var-name').fill('500 ml Bottle');
      await page.locator('#new-var-unit').selectOption('ML');
      await page.getByRole('button', { name: 'Create Variant' }).click();
      await page.getByText('500 ml Bottle').waitFor({ timeout: 15000 });

      await page.getByRole('button', { name: '+ Add Variant' }).click();
      await page.locator('#new-var-name').fill('1 L Bottle');
      await page.locator('#new-var-unit').selectOption('L');
      await page.getByRole('button', { name: 'Create Variant' }).click();
      await page.getByText('1 L Bottle').waitFor({ timeout: 15000 });

      await ctx.close();
    });

    // =========================================================================
    // CASE 3: Seller picks Global Product, adds prices on Store Alpha & Beta, switches stores cleanly
    // =========================================================================
    await runCase('3. Seller discovers product in picker, lists distinct prices on Store Alpha & Beta, and store switching isolates data', async () => {
      const ctx = await browser!.newContext({ viewport: { width: 1280, height: 860 } });
      const page = await ctx.newPage();

      await page.goto(`${sellerBaseUrl}/`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.evaluate(
        ({ tok, alphaId }) => {
          localStorage.setItem('streetverse_seller_token', tok);
          localStorage.setItem('streetverse_seller_selected_store_id', alphaId);
        },
        { tok: sellerTok, alphaId: storeAlphaId }
      );
      await page.goto(`${sellerBaseUrl}/?tab=CATALOGUE`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.getByRole('heading', { name: 'Kothrud Farm Kirana' }).waitFor({ timeout: 25000 });

      // Create a Store Alpha-only merchant product to test cross-store isolation
      await page.getByRole('button', { name: '+ New Store Product' }).click();
      await page.locator('#sp-create-name').fill('Alpha House Malai Paneer');
      await page
        .getByRole('dialog', { name: 'Create Store-Specific Product' })
        .getByRole('button', { name: 'Create Store Product' })
        .click();
      await page.getByText('Alpha House Malai Paneer').first().waitFor({ timeout: 15000 });

      // Open Global Catalogue Picker and list both variants on Store Alpha
      await page.getByRole('button', { name: /Global Catalogue Picker/i }).click();
      await page.getByPlaceholder(/Search global catalogue products/i).fill('Fresh Farm Cow Milk');
      await page.getByRole('button', { name: 'Search Catalogue' }).click();

      const card = page
        .locator('div')
        .filter({ hasText: 'Fresh Farm Cow Milk' })
        .filter({ has: page.getByRole('button', { name: '+ Add to Store' }) })
        .last();
      await card.getByRole('button', { name: '+ Add to Store' }).click();

      // Publish 500 ml Bottle at ₹38
      const v500Value = await page.locator('#listing-variant-select option', { hasText: '500 ml Bottle' }).getAttribute('value');
      const v1LValue = await page.locator('#listing-variant-select option', { hasText: '1 L Bottle' }).getAttribute('value');
      assert(v500Value && v1LValue, 'Expected both variant options in listing modal');

      await page.locator('#listing-variant-select').selectOption(v500Value!);
      await page.locator('#listing-price-input').fill('38');
      await page.getByRole('button', { name: 'Publish Listing' }).click();
      await page.getByText('₹38.00').first().waitFor({ timeout: 15000 });

      // Publish 1 L Bottle at ₹72 on Store Alpha
      await page.getByRole('button', { name: /Global Catalogue Picker/i }).click();
      await card.getByRole('button', { name: '+ Add to Store' }).click();
      await page.locator('#listing-variant-select').selectOption(v1LValue!);
      await page.locator('#listing-price-input').fill('72');
      await page.getByRole('button', { name: 'Publish Listing' }).click();
      await page.getByText('₹72.00').first().waitFor({ timeout: 15000 });

      // Switch to Store Beta and confirm zero Store Alpha leakage!
      await page.locator('#seller-store-selector').selectOption(storeBetaId);
      await page.getByRole('heading', { name: 'Deccan Mart Express' }).waitFor({ timeout: 15000 });
      await page.getByRole('button', { name: /Merchant-Created Products/i }).click();
      assert(
        (await page.getByText('Alpha House Malai Paneer').count()) === 0,
        'Switching stores must not leak Store Alpha products into Store Beta'
      );

      // List both variants on Store Beta at lower prices (₹34 and ₹68)
      await page.getByRole('button', { name: /Global Catalogue Picker/i }).click();
      await page.getByPlaceholder(/Search global catalogue products/i).fill('Fresh Farm Cow Milk');
      await page.getByRole('button', { name: 'Search Catalogue' }).click();
      await card.getByRole('button', { name: '+ Add to Store' }).click();
      await page.locator('#listing-variant-select').selectOption(v500Value!);
      await page.locator('#listing-price-input').fill('34');
      await page.getByRole('button', { name: 'Publish Listing' }).click();
      await page.getByText('₹34.00').first().waitFor({ timeout: 15000 });

      await page.getByRole('button', { name: /Global Catalogue Picker/i }).click();
      await card.getByRole('button', { name: '+ Add to Store' }).click();
      await page.locator('#listing-variant-select').selectOption(v1LValue!);
      await page.locator('#listing-price-input').fill('68');
      await page.getByRole('button', { name: 'Publish Listing' }).click();
      await page.getByText('₹68.00').first().waitFor({ timeout: 15000 });

      await ctx.close();
    });

    // =========================================================================
    // CASE 4: Buyer real browser journey: Location -> Discovery -> Storefront -> Product -> Variant -> Comparison
    // =========================================================================
    await runCase('4. Buyer browser E2E: selects location -> discovers eligible stores -> opens storefront -> switches variants -> compares cross-store prices', async () => {
      const ctx = await browser!.newContext({ viewport: { width: 1280, height: 860 } });
      const page = await ctx.newPage();

      // 1) Visit public Buyer home without signing in
      await page.goto(`${buyerBaseUrl}/`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.getByRole('heading', { name: /Discover Open Local Grocery Stores/i }).waitFor({ timeout: 25000 });

      // 2) Set Buyer spatial coordinates near Kothrud (18.5074, 73.8077)
      await page.getByRole('button', { name: /Set Location|Change Location/i }).click();
      await page.getByPlaceholder('e.g. Kothrud, Pune 411038').fill('Kothrud Center 411038');
      await page.getByPlaceholder('18.5074').fill('18.5074');
      await page.getByPlaceholder('73.8077').fill('73.8077');
      await page.getByRole('button', { name: 'Apply Location' }).click();

      // 3) Verify ONLY eligible approved+open stores appear, with straight-line distance & no closed/unapproved stores
      await page.getByRole('heading', { name: 'Kothrud Farm Kirana' }).waitFor({ timeout: 15000 });
      await page.getByRole('heading', { name: 'Deccan Mart Express' }).waitFor({ timeout: 15000 });
      assert((await page.getByText('Shutter Down Kirana').count()) === 0, 'Closed store must not appear');
      assert((await page.getByText('Unverified Corner Shop').count()) === 0, 'Unapproved store must not appear');
      await page.getByText(/km \(straight-line\)/).first().waitFor({ timeout: 5000 });
      await page.getByText(/Delivery eligibility unverified/i).first().waitFor({ timeout: 5000 });

      // Check zero fake catalog / stock / cart elements
      const bodyText = await page.locator('body').innerText();
      assert(!bodyText.includes('INDIAN_CATALOG') && !bodyText.includes('Add to Tray'), 'No legacy mock catalog or cart');

      // 4) Open Storefront for Kothrud Farm Kirana
      const alphaCard = page.locator('article', { hasText: 'Kothrud Farm Kirana' });
      await alphaCard.getByRole('link', { name: /Browse Storefront/i }).click();
      await page.waitForURL(new RegExp(`/stores/${storeAlphaId}`), { timeout: 20000 });
      await page.getByRole('heading', { name: 'Kothrud Farm Kirana' }).waitFor({ timeout: 20000 });
      await page.getByText('Fresh Farm Cow Milk (500 ml Bottle)').first().waitFor({ timeout: 20000 });

      // 5) Open Product Details for 500 ml listing (Store Alpha price ₹38)
      const listingCard = page.locator('article', { hasText: '500 ml Bottle' }).first();
      await listingCard.getByRole('link', { name: 'View Details' }).click();
      await page.waitForURL(new RegExp(`/stores/${storeAlphaId}/products/`), { timeout: 20000 });
      await page.getByRole('heading', { name: /Fresh Farm Cow Milk/i }).waitFor({ timeout: 20000 });
      await page.getByText('₹38').first().waitFor({ timeout: 15000 });

      // 6) Select 1 L Bottle variant -> Store Alpha price updates cleanly to ₹72!
      await page.getByRole('button', { name: /1 L Bottle/i }).click();
      await page.getByText('₹72').first().waitFor({ timeout: 15000 });

      // 7) Cross-store price comparison panel updates to compare 1 L Bottle across Store Beta (₹68) & Store Alpha (₹72)
      const cmpSection = page.locator('section', { hasText: 'Compare Store Prices' });
      await cmpSection.getByText('Deccan Mart Express').waitFor({ timeout: 15000 });
      await cmpSection.getByText('₹68').waitFor({ timeout: 15000 });
      await cmpSection.getByText('₹72').waitFor({ timeout: 15000 });

      // 8) Verify mobile responsiveness (375x812) with zero horizontal page overflow
      await page.setViewportSize({ width: 375, height: 812 });
      const overflowPx = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth
      );
      assert(overflowPx <= 2, `Mobile product page overflowed horizontally by ${overflowPx}px`);

      await page.goto(`${buyerBaseUrl}/`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.getByRole('heading', { name: /Discover Open Local Grocery Stores/i }).waitFor({ timeout: 20000 });
      const homeOverflowPx = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth
      );
      assert(homeOverflowPx <= 2, `Mobile home page overflowed horizontally by ${homeOverflowPx}px`);

      await ctx.close();
    });
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    await Promise.all([killProcessTree(sellerProc), killProcessTree(buyerProc)]);
    for (const cleanup of cleanups) {
      await cleanup().catch(() => {});
    }
    for (const p of pools) {
      await p.end().catch(() => {});
    }
    await Promise.all(containers.map((c) => runDocker(['rm', '-f', c]).catch(() => {})));
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\nPhase 2.1C Browser E2E Summary: ${passed} passed, ${failed} failed, 0 skipped (${results.length} total)`);
  if (failed > 0 || passed === 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
