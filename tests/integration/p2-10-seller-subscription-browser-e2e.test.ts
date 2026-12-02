/**
 * Seller Subscription Checkout Browser E2E Suite (Playwright)
 *
 * Exercises the real Next.js Seller Portal Billing workspace (`apps/seller-web`)
 * against an intercepted deterministic API contract and stubbed Razorpay Checkout modal.
 *
 * Validates:
 *  - Streamlined Subscription Billing view hides Route Payouts tab when `razorpayRouteEnabled: false`
 *  - Paid plan name, INR amount, and billing interval visible on Billing tab
 *  - Clicking Subscribe creates subscription and launches Razorpay Subscription Checkout (`subscription_id`, public key only)
 *  - Checkout dismissal/failure never activates subscription
 *  - Authoritative server verification updates subscription to ACTIVE and persists on reload
 *  - Disabled subscription enforcement stays explicitly preserved (`Free Default Store Access Active`)
 */

import assert from 'node:assert/strict';
import { execFile, ChildProcess, spawn } from 'child_process';
import fs from 'node:fs';
import http from 'node:http';
import net, { AddressInfo } from 'net';
import path from 'node:path';
import { promisify } from 'node:util';
import { Browser, chromium, Page } from 'playwright';

const execFileAsync = promisify(execFile);
const RESERVED_PORTS = new Set([3000, 3001, 5000, 5432, 5433, 5434, 6379, 6380, 8000]);

const SELLER_ID = '11111111-1111-4111-8111-111111111111';
const STORE_ID = '22222222-2222-4222-8222-222222222222';
const PLAN_ID = '33333333-3333-4333-8333-333333333333';
const SUB_ID = '44444444-4444-4444-8444-444444444444';
const RZP_SUB_ID = 'sub_browserMock01';
const FAKE_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzZWxsZXItMSIsInJvbGUiOiJTRUxMRVIifQ.c2lnbmF0dXJl';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function startNextAppServer(params: { cwd: string; port: number; apiPort: number }): ChildProcess {
  const localBin = path.join(params.cwd, 'node_modules', 'next', 'dist', 'bin', 'next');
  const rootBin = path.join(path.resolve(params.cwd, '..', '..'), 'node_modules', 'next', 'dist', 'bin', 'next');
  const bin = fs.existsSync(localBin) ? localBin : rootBin;
  const child = spawn(process.execPath, [bin, 'dev', '-p', String(params.port), '-H', '127.0.0.1'], {
    cwd: params.cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NEXT_PUBLIC_API_URL: `http://127.0.0.1:${params.apiPort}`,
      NEXT_TELEMETRY_DISABLED: '1'
    }
  });
  child.stderr?.on('data', (d) => {
    const s = String(d).trim();
    if (s) console.log('[seller next stderr]', s.slice(0, 300));
  });
  return child;
}

async function killProcessTree(proc: ChildProcess | null): Promise<void> {
  if (!proc || !proc.pid) return;
  if (process.platform === 'win32') {
    await execFileAsync('taskkill', ['/PID', String(proc.pid), '/T', '/F']).catch(() => {});
  } else {
    proc.kill('SIGTERM');
  }
}

async function launchPlaywrightBrowser(): Promise<Browser> {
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

interface SellerSubScenario {
  subscriptionCreated: boolean;
  localStatus: 'AWAITING_AUTHORISATION' | 'ACTIVE';
  verifyMode: 'ok' | 'fail';
  createCalls: number;
  verifyBodies: any[];
}

function makeSubRecord(scenario: SellerSubScenario) {
  const now = new Date().toISOString();
  const nextMonth = new Date(Date.now() + 30 * 86400_000).toISOString();
  return {
    id: SUB_ID,
    merchantId: STORE_ID,
    planId: PLAN_ID,
    createdBySellerAccountId: SELLER_ID,
    provider: 'RAZORPAY',
    providerEnv: 'test',
    razorpaySubscriptionId: RZP_SUB_ID,
    providerStatus: scenario.localStatus === 'ACTIVE' ? 'active' : 'created',
    localStatus: scenario.localStatus,
    hasActiveEntitlement: scenario.localStatus === 'ACTIVE',
    planCodeSnapshot: 'GROWTH_M',
    planNameSnapshot: 'Growth Monthly',
    billingPeriodSnapshot: 'MONTHLY',
    intervalCountSnapshot: 1,
    priceMinorSnapshot: 49900,
    currencySnapshot: 'INR',
    totalCount: 120,
    paidCount: scenario.localStatus === 'ACTIVE' ? 1 : 0,
    shortUrl: `https://rzp.io/i/${RZP_SUB_ID}`,
    cancelAtCycleEnd: false,
    currentStart: scenario.localStatus === 'ACTIVE' ? now : null,
    currentEnd: scenario.localStatus === 'ACTIVE' ? nextMonth : null,
    nextChargeAt: nextMonth,
    activatedAt: scenario.localStatus === 'ACTIVE' ? now : null,
    haltedAt: null,
    cancelledAt: null,
    endedAt: null,
    providerErrorSummary: null,
    createdAt: now,
    updatedAt: now
  };
}

async function wireSellerApi(page: Page, scenario: SellerSubScenario) {
  await page.route('**/api/v1/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const p = url.pathname;
    const json = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (p === '/api/v1/auth/me') {
      return json(200, {
        authenticated: true,
        role: 'SELLER',
        principalType: 'SELLER_ACCOUNT',
        sellerAccount: {
          id: SELLER_ID,
          phone: '9876543210',
          email: 'owner@demo.local',
          isEmailVerified: true,
          status: 'ACTIVE'
        }
      });
    }

    if (p === '/api/v1/seller/stores') {
      return json(200, {
        stores: [
          {
            id: STORE_ID,
            businessName: 'Sunrise Demo Kirana',
            category: 'GROCERY',
            upiVpa: 'demo@upi',
            address: 'Lane 1',
            pincode: '411001',
            isOpen: true,
            membershipId: '55555555-5555-4555-8555-555555555555',
            role: 'OWNER',
            membershipStatus: 'ACTIVE',
            permissions: ['STORE_SETTINGS_WRITE', 'KYC_MANAGE', 'INVENTORY_WRITE', 'ORDER_MANAGE']
          }
        ]
      });
    }

    if (p.includes('/notifications/')) {
      return json(200, { unreadCount: 0, notifications: [] });
    }
    if (p.includes('/onboarding')) {
      return json(200, {
        verificationStatus: { status: 'APPROVED' },
        store: { onboardingStatus: 'APPROVED', isVerified: true },
        submissions: []
      });
    }

    if (p === `/api/v1/seller/stores/${STORE_ID}/billing` && req.method() === 'GET') {
      const sub = scenario.subscriptionCreated ? makeSubRecord(scenario) : null;
      return json(200, {
        success: true,
        storeId: STORE_ID,
        providerEnv: 'test',
        providerConfigured: true,
        razorpayKeyId: 'rzp_test_seller_pub',
        razorpayRouteEnabled: false,
        subscriptionEnforcementEnabled: false,
        hasActiveEntitlement: scenario.localStatus === 'ACTIVE',
        currentSubscription: sub,
        history: sub ? [sub] : [],
        invoices:
          scenario.localStatus === 'ACTIVE'
            ? [
                {
                  id: '66666666-6666-4666-8666-666666666666',
                  subscriptionId: SUB_ID,
                  merchantId: STORE_ID,
                  providerEnv: 'test',
                  razorpayInvoiceId: 'inv_mock_01',
                  razorpayPaymentId: 'pay_sub_browser01',
                  amountMinor: 49900,
                  currency: 'INR',
                  status: 'CHARGED',
                  billingStart: new Date().toISOString(),
                  billingEnd: new Date(Date.now() + 30 * 86400_000).toISOString(),
                  paidAt: new Date().toISOString(),
                  createdAt: new Date().toISOString()
                }
              ]
            : [],
        availablePlans: [
          {
            id: PLAN_ID,
            planCode: 'GROWTH_M',
            displayName: 'Growth Monthly',
            description: 'Monthly platform toolkit for neighbourhood stores',
            billingPeriod: 'MONTHLY',
            intervalCount: 1,
            priceMinor: 49900,
            currency: 'INR',
            providerEnv: 'test',
            status: 'ACTIVE',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          }
        ]
      });
    }

    if (p === `/api/v1/seller/stores/${STORE_ID}/billing/subscriptions` && req.method() === 'POST') {
      scenario.createCalls++;
      scenario.subscriptionCreated = true;
      scenario.localStatus = 'AWAITING_AUTHORISATION';
      return json(201, {
        success: true,
        subscription: makeSubRecord(scenario),
        idempotentReplay: false
      });
    }

    if (p === `/api/v1/seller/stores/${STORE_ID}/billing/subscriptions/${SUB_ID}/verify` && req.method() === 'POST') {
      const body = JSON.parse(req.postData() || '{}');
      scenario.verifyBodies.push(body);
      if (scenario.verifyMode === 'fail') {
        return json(400, {
          error: 'Subscription payment signature could not be verified.',
          code: 'INVALID_CHECKOUT_SIGNATURE'
        });
      }
      scenario.localStatus = 'ACTIVE';
      return json(200, {
        success: true,
        subscription: makeSubRecord(scenario),
        alreadyActive: false,
        checkoutVerified: true
      });
    }

    return json(200, { success: true, warnings: [], notifications: [], orders: [], alerts: [] });
  });
}

async function main() {
  const repoRoot = path.resolve(__dirname, '..', '..');
  const sellerWebDir = path.join(repoRoot, 'apps', 'seller-web');
  const [sellerPort, apiPort] = await Promise.all([getFreePort(), getFreePort()]);
  const sellerBaseUrl = `http://127.0.0.1:${sellerPort}`;
  const sellerProc = startNextAppServer({ cwd: sellerWebDir, port: sellerPort, apiPort });
  let browser: Browser | null = null;
  const results: Array<{ name: string; passed: boolean; durationMs: number; error?: string }> = [];

  async function runCase(name: string, fn: () => Promise<void>) {
    const start = Date.now();
    try {
      await fn();
      results.push({ name, passed: true, durationMs: Date.now() - start });
      console.log(`PASS: ${name}`);
    } catch (err: any) {
      results.push({ name, passed: false, durationMs: Date.now() - start, error: err?.message || String(err) });
      console.error(`FAIL: ${name}:`, err);
    }
  }

  try {
    await waitForHttpReady(`${sellerBaseUrl}/`, 90000);
    browser = await launchPlaywrightBrowser();
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });

    await context.route('https://checkout.razorpay.com/**', async (route) => {
      const js = `
        window.__svRzpSub = {
          instances: [],
          latestOptions() { return this.instances[this.instances.length - 1]?.options || null; },
          openedCount() { return this.instances.filter(i => i.opened).length; },
          dismissLatest() { this.instances[this.instances.length - 1]?.options?.modal?.ondismiss?.(); },
          succeedLatest(payId) {
            const latest = this.instances[this.instances.length - 1];
            latest?.options?.handler?.({
              razorpay_subscription_id: latest.options.subscription_id,
              razorpay_payment_id: payId,
              razorpay_signature: '${'c'.repeat(64)}'
            });
          }
        };
        window.Razorpay = function(options) {
          const entry = { options, opened: false, handlers: {} };
          window.__svRzpSub.instances.push(entry);
          this.open = function() { entry.opened = true; };
          this.close = function() {};
          this.on = function(evt, fn) { entry.handlers[evt] = fn; };
        };
      `;
      await route.fulfill({ status: 200, contentType: 'application/javascript', body: js });
    });

    await context.addInitScript(`
      window.localStorage.setItem('streetverse_seller_token', ${JSON.stringify(FAKE_JWT)});
      window.localStorage.setItem('streetverse_seller_selected_store_id', ${JSON.stringify(STORE_ID)});
    `);

    const page = await context.newPage();
    page.on('console', (m) => {
      if (m.type() === 'error') console.log('[seller console error]', m.text());
    });
    page.on('pageerror', (err) => console.log('[seller pageerror]', err.message));
    const scenario: SellerSubScenario = {
      subscriptionCreated: false,
      localStatus: 'AWAITING_AUTHORISATION',
      verifyMode: 'ok',
      createCalls: 0,
      verifyBodies: []
    };
    await wireSellerApi(page, scenario);

    await runCase('1. Billing renders streamlined subscription plan UI without Route payouts clutter', async () => {
      await page.goto(`${sellerBaseUrl}/?tab=BILLING`, { waitUntil: 'domcontentloaded', timeout: 120000 });
      await page.getByText('Subscription Billing').waitFor({ timeout: 20000 });
      assert.equal(await page.getByText('Payouts & Settlements').count(), 0, 'Route payouts hidden in demo view');
      await page.getByText(/Free Default Store Access Active/i).waitFor({ timeout: 10000 });
      await page.getByText('Growth Monthly').waitFor();
      await page.getByText('₹499.00').waitFor();
      await page.getByTestId('seller-subscribe-GROWTH_M').waitFor();
    });

    await runCase('2. Clicking Subscribe creates subscription and launches Razorpay Subscription Checkout', async () => {
      await page.getByTestId('seller-subscribe-GROWTH_M').click();
      await delay(400);
      const opts: any = await page.evaluate('window.__svRzpSub.latestOptions()');
      assert.ok(opts, 'Checkout modal options must exist');
      assert.equal(opts.key, 'rzp_test_seller_pub');
      assert.equal(opts.subscription_id, RZP_SUB_ID);
      assert.equal(scenario.createCalls, 1);
      assert.ok(!JSON.stringify(opts).includes('secret'));
      assert.ok((await page.evaluate('window.__svRzpSub.openedCount()')) >= 1);
    });

    await runCase('3. Checkout dismissal keeps subscription unactivated', async () => {
      await page.evaluate('window.__svRzpSub.dismissLatest()');
      await page.getByText(/Checkout Cancelled/i).waitFor({ timeout: 15000 });
      await page.getByText('Awaiting Authorisation').first().waitFor({ timeout: 10000 });
      assert.equal(await page.getByText('Subscription Active').count(), 0);
    });

    await runCase('4. Authoritative verification required before ACTIVE; bad verification stays honest', async () => {
      scenario.verifyMode = 'fail';
      await page.getByTestId('seller-open-sub-checkout').click();
      await delay(300);
      await page.evaluate("window.__svRzpSub.succeedLatest('pay_bad_sig')");
      await page.getByText(/Verification Pending \/ Failed/i).waitFor({ timeout: 15000 });
      assert.equal(await page.getByText('Subscription Active').count(), 0);

      scenario.verifyMode = 'ok';
      await page.getByTestId('seller-open-sub-checkout').click();
      await delay(300);
      await page.evaluate("window.__svRzpSub.succeedLatest('pay_sub_browser01')");
      await page.getByText('Subscription Active').first().waitFor({ timeout: 15000 });
      assert.equal(scenario.verifyBodies.length, 2);
      assert.equal(scenario.verifyBodies[1].razorpaySubscriptionId, RZP_SUB_ID);
    });

    await runCase('5. Verified ACTIVE subscription and invoice persist after refresh', async () => {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 120000 });
      await page.getByText('Subscription Active').first().waitFor({ timeout: 20000 });
      await page.getByText('Growth Monthly').first().waitFor();
      await page.getByText('Payment History').waitFor({ timeout: 10000 });
      await page.getByText('CHARGED').waitFor();
      const html = await page.content();
      assert.ok(!html.includes('rzp_test_secret'));
      assert.ok(!html.includes('whsec_'));
    });

    await context.close();
  } finally {
    if (browser) await browser.close().catch(() => {});
    await killProcessTree(sellerProc);
  }

  const failed = results.filter((r) => !r.passed).length;
  console.log(`\nSELLER SUBSCRIPTION BROWSER E2E: ${results.length - failed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal Seller browser test failure:', err);
  process.exit(1);
});
