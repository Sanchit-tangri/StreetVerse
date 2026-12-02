/**
 * Phase 2.4B Buyer Browser Checkout Suite (Playwright)
 *
 * Exercises the real Next.js Buyer order-detail payment UI against an intercepted,
 * deterministic API contract and a stubbed Razorpay Standard Checkout object.
 *
 * This validates frontend behaviour only:
 *  - Pay Now eligibility, honest summaries and delivery-fee blocking
 *  - Server-generated checkout data passed to Razorpay (public key only)
 *  - Dismissal / failure / success / network interruption handling
 *  - Server verification is required before any success UI is shown
 *  - Refresh persistence, session expiry and mobile layout
 *
 * It does NOT prove a real Razorpay sandbox payment was made.
 */

import assert from 'node:assert/strict';
import { execFile, ChildProcess, spawn } from 'child_process';
import fs from 'node:fs';
import http from 'node:http';
import net, { AddressInfo } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { Browser, chromium, Page } from 'playwright';

const execFileAsync = promisify(execFile);
const RESERVED_PORTS = new Set([3000, 3001, 5000, 5432, 5433, 5434, 6379, 6380, 8000]);

const BUYER_ID = '11111111-1111-4111-8111-111111111111';
const ORDER_ID = '22222222-2222-4222-8222-222222222222';
const STORE_ID = '33333333-3333-4333-8333-333333333333';
const RAZORPAY_ORDER_ID = 'order_browserMock01';
const AMOUNT_MINOR = 6000;
const FAKE_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJidXllci0xIiwicm9sZSI6IkJVWUVSIn0.c2lnbmF0dXJl';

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

interface Scenario {
  orderStatus: 'PENDING' | 'ACCEPTED';
  completed: boolean;
  deliveryFeeStatus: 'CONFIGURED' | 'UNCONFIGURED';
  deliveryFeeMinor: number | null;
  latestAttempt: null | { status: string; attemptNumber: number };
  resumeCheckout: boolean;
  canPay: boolean;
  blockedCode: string | null;
  blockedMessage: string | null;
  providerConfigured: boolean;
  authStatus: 200 | 401 | 503;
  verifyMode: 'ok' | 'error' | 'network';
  createCalls: number;
  verifyBodies: any[];
  requestedPaths: string[];
}

function baseScenario(overrides: Partial<Scenario> = {}): Scenario {
  return {
    orderStatus: 'ACCEPTED',
    completed: false,
    deliveryFeeStatus: 'CONFIGURED',
    deliveryFeeMinor: 2000,
    latestAttempt: null,
    resumeCheckout: false,
    canPay: true,
    blockedCode: null,
    blockedMessage: null,
    providerConfigured: true,
    authStatus: 200,
    verifyMode: 'ok',
    createCalls: 0,
    verifyBodies: [],
    requestedPaths: [],
    ...overrides
  };
}

function orderPayload(scenario: Scenario): any {
  const subtotal = 4000;
  const fee = scenario.deliveryFeeMinor;
  return {
    id: ORDER_ID,
    buyerId: BUYER_ID,
    storeId: STORE_ID,
    storeName: 'Browser Test Mart',
    status: scenario.orderStatus,
    paymentMethod: 'UPI',
    paymentStatus: scenario.completed ? 'COMPLETED' : 'PENDING',
    subtotalMinor: subtotal,
    deliveryFeeStatus: scenario.deliveryFeeStatus,
    deliveryFeeMinor: fee,
    totalMinor: subtotal + (fee ?? 0),
    placedAt: new Date(Date.now() - 3600_000).toISOString(),
    acceptedAt: scenario.orderStatus === 'ACCEPTED' ? new Date(Date.now() - 1800_000).toISOString() : null,
    rejectedAt: null,
    cancelledAt: null,
    rejectionReason: null,
    addressSnapshot: { line1: '10 MG Road, Kothrud', city: 'Pune', pincode: '411038' },
    items: [
      {
        id: '44444444-4444-4444-8444-444444444444',
        title: 'Payment Test Rice 1kg',
        quantity: 1,
        unitPriceMinor: 4000,
        lineTotalMinor: 4000,
        variantName: null,
        imageUrl: null
      }
    ]
  };
}

function paymentPayload(scenario: Scenario): any {
  const latestAttempt = scenario.completed
    ? { id: 'attempt-browser', status: 'CAPTURED', attemptNumber: 1, razorpayOrderId: RAZORPAY_ORDER_ID, razorpayPaymentId: 'pay_browser01' }
    : scenario.latestAttempt
      ? { id: 'attempt-browser', ...scenario.latestAttempt, razorpayOrderId: RAZORPAY_ORDER_ID, razorpayPaymentId: null }
      : null;
  return {
    orderId: ORDER_ID,
    storeId: STORE_ID,
    storeName: 'Browser Test Mart',
    orderStatus: scenario.orderStatus,
    paymentMethod: 'UPI',
    paymentStatus: scenario.completed ? 'COMPLETED' : 'PENDING',
    subtotalMinor: 4000,
    deliveryFeeStatus: scenario.deliveryFeeStatus,
    deliveryFeeMinor: scenario.deliveryFeeMinor,
    totalMinor: 4000 + (scenario.deliveryFeeMinor ?? 0),
    payableAmountMinor: scenario.canPay ? AMOUNT_MINOR : null,
    canPay: scenario.canPay && !scenario.completed,
    blockedCode: scenario.blockedCode,
    blockedMessage: scenario.blockedMessage,
    providerConfigured: scenario.providerConfigured,
    razorpayKeyId: scenario.providerConfigured ? 'rzp_test_browser_public' : null,
    currency: 'INR',
    latestAttempt,
    resumeCheckout:
      scenario.resumeCheckout && !scenario.completed
        ? {
            keyId: 'rzp_test_browser_public',
            razorpayOrderId: RAZORPAY_ORDER_ID,
            amountMinor: AMOUNT_MINOR,
            currency: 'INR',
            name: 'StreetVerse',
            description: `Order ${ORDER_ID.slice(0, 8)} — Browser Test Mart`,
            orderId: ORDER_ID,
            storeName: 'Browser Test Mart',
            attemptId: 'attempt-browser'
          }
        : null
  };
}

function checkoutPayload(scenario: Scenario): any {
  return {
    keyId: 'rzp_test_browser_public',
    razorpayOrderId: RAZORPAY_ORDER_ID,
    amountMinor: AMOUNT_MINOR,
    currency: 'INR',
    name: 'StreetVerse',
    description: `Order ${ORDER_ID.slice(0, 8)} — Browser Test Mart`,
    orderId: ORDER_ID,
    storeName: 'Browser Test Mart',
    attemptId: 'attempt-browser'
  };
}

async function wireApi(page: Page, scenario: Scenario): Promise<void> {
  await page.route('**/api/v1/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const routePath = url.pathname;
    scenario.requestedPaths.push(routePath);
    const json = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (routePath === '/api/v1/auth/me') {
      if (scenario.authStatus === 401) {
        return json(401, { error: 'Session expired', code: 'UNAUTHORIZED' });
      }
      if (scenario.authStatus === 503) {
        return json(503, { error: 'Auth unavailable', code: 'SERVICE_UNAVAILABLE' });
      }
      return json(200, {
        authenticated: true,
        role: 'BUYER',
        user: {
          id: BUYER_ID,
          fullName: 'Browser Buyer',
          email: 'browser.buyer@sv.test',
          phone: '+919900440001'
        }
      });
    }

    if (routePath === '/api/v1/buyer/cart') {
      return json(200, { success: true, cart: { itemCount: 0, storeName: null } });
    }
    if (routePath === '/api/v1/buyer/notifications') {
      return json(200, { success: true, notifications: [], unreadCount: 0, totalCount: 0 });
    }

    if (routePath === `/api/v1/buyer/orders/${ORDER_ID}` && req.method() === 'GET') {
      return json(200, { success: true, order: orderPayload(scenario) });
    }

    if (routePath === `/api/v1/buyer/orders/${ORDER_ID}/payment` && req.method() === 'GET') {
      return json(200, { success: true, payment: paymentPayload(scenario) });
    }

    if (routePath === `/api/v1/buyer/orders/${ORDER_ID}/payment` && req.method() === 'POST') {
      scenario.createCalls++;
      if (!scenario.canPay) {
        return json(409, {
          success: false,
          code: scenario.blockedCode ?? 'PAYMENT_NOT_ALLOWED',
          error: scenario.blockedMessage ?? 'Payment unavailable'
        });
      }
      scenario.latestAttempt = { status: 'PENDING', attemptNumber: 1 };
      scenario.resumeCheckout = true;
      return json(201, {
        success: true,
        replay: scenario.createCalls > 1,
        resumed: scenario.createCalls > 1,
        reconciled: false,
        checkout: checkoutPayload(scenario),
        attempt: { id: 'attempt-browser', status: 'PENDING', amountMinor: AMOUNT_MINOR, currency: 'INR' }
      });
    }

    if (routePath === `/api/v1/buyer/orders/${ORDER_ID}/payment/verify` && req.method() === 'POST') {
      const body = JSON.parse(req.postData() || '{}');
      scenario.verifyBodies.push(body);
      if (scenario.verifyMode === 'network') {
        return route.abort('failed');
      }
      if (scenario.verifyMode === 'error') {
        return json(500, { error: 'Internal server error.', code: 'INTERNAL_ERROR' });
      }
      scenario.completed = true;
      return json(200, {
        success: true,
        order: orderPayload(scenario),
        payment: {
          id: 'attempt-browser',
          status: 'CAPTURED',
          amountMinor: AMOUNT_MINOR,
          currency: 'INR'
        },
        alreadyCompleted: false
      });
    }

    return json(200, { success: true });
  });
}

/**
 * Injected as a raw source string (not a serialized function) because tsx/esbuild can emit
 * `__name(...)` helper calls that do not exist inside the browser realm.
 */
const RAZORPAY_STUB_SOURCE = `
(function () {
  var w = window;
  w.__rzpInstances = [];
  w.__rzpOpened = 0;
  w.Razorpay = function Razorpay(options) {
    var self = this;
    self.options = options;
    self.handlers = {};
    self.open = function () { w.__rzpOpened += 1; };
    self.close = function () {};
    self.on = function (event, handler) { self.handlers[event] = handler; };
    w.__rzpInstances.push(self);
  };
  w.__svRzp = {
    latestOptions: function () {
      var list = w.__rzpInstances || [];
      return list.length ? list[list.length - 1].options : null;
    },
    fireSuccess: function (rzpOrderId, payId, signature) {
      var list = w.__rzpInstances || [];
      var instance = list[list.length - 1];
      instance.options.handler({
        razorpay_order_id: rzpOrderId,
        razorpay_payment_id: payId,
        razorpay_signature: signature
      });
    },
    fireDismiss: function () {
      var list = w.__rzpInstances || [];
      var instance = list[list.length - 1];
      instance.options.modal.ondismiss();
    },
    openedCount: function () { return w.__rzpOpened || 0; }
  };
})();
`;

async function installRazorpayStub(context: any): Promise<void> {
  await context.addInitScript({ content: RAZORPAY_STUB_SOURCE });
}

async function latestRazorpayOptions(page: Page): Promise<any> {
  await page.waitForFunction(
    'window.__rzpInstances && window.__rzpInstances.length > 0',
    undefined,
    { timeout: 15000 }
  );
  return page.evaluate('window.__svRzp.latestOptions()');
}

async function fireCheckoutSuccess(page: Page, paymentId: string): Promise<void> {
  const script = `window.__svRzp.fireSuccess(${JSON.stringify(RAZORPAY_ORDER_ID)}, ${JSON.stringify(paymentId)}, ${JSON.stringify('a'.repeat(64))})`;
  await page.evaluate(script);
}

async function fireCheckoutDismiss(page: Page): Promise<void> {
  await page.evaluate('window.__svRzp.fireDismiss()');
}

async function main() {
  const results: Array<{ name: string; passed: boolean; durationMs: number; error?: string }> = [];
  let buyerProc: ChildProcess | null = null;
  let browser: Browser | null = null;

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
    const repoRoot = path.resolve(__dirname, '..', '..');
    const buyerWebDir = path.join(repoRoot, 'apps', 'buyer-web');
    const [nextPort, apiPort] = await Promise.all([getFreePort(), getFreePort()]);
    const buyerBaseUrl = `http://127.0.0.1:${nextPort}`;

    buyerProc = startNextAppServer({ cwd: buyerWebDir, port: nextPort, apiPort });

    let serverLog = '';
    buyerProc.stdout?.on('data', (chunk) => {
      serverLog += String(chunk);
    });
    buyerProc.stderr?.on('data', (chunk) => {
      serverLog += String(chunk);
    });

    await waitForHttpReady(`${buyerBaseUrl}/orders`, 180000).catch((err) => {
      throw new Error(`Buyer web app did not start: ${err.message}\n${serverLog.slice(-1500)}`);
    });

    browser = await launchPlaywrightBrowser();
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await installRazorpayStub(context);
    await context.addInitScript({
      content: `try { window.localStorage.setItem('streetverse_buyer_token', ${JSON.stringify(FAKE_JWT)}); } catch (e) {}`
    });

    const page = await context.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.log('[browser console]', msg.text());
    });
    page.on('pageerror', (err) => console.log('[browser pageerror]', err.message));
    const scenario = baseScenario();
    await wireApi(page, scenario);

    async function reset(overrides: Partial<Scenario> = {}, options: { reload?: boolean } = {}) {
      Object.assign(scenario, baseScenario(overrides));
      try {
        // Re-seed the token: an expired-session scenario clears localStorage during hydration.
        await page.evaluate(`window.localStorage.setItem('streetverse_buyer_token', ${JSON.stringify(FAKE_JWT)})`);
      } catch {
        // First navigation has no origin yet; the init script seeds storage instead.
      }
      if (options.reload !== false) {
        await page.goto(`${buyerBaseUrl}/orders/${ORDER_ID}`, { waitUntil: 'domcontentloaded', timeout: 120000 });
      }
    }

    // ---- 1. Eligible accepted UPI order shows Pay Now, methods & non-payable QR preview ----
    await runCase('1. Eligible accepted UPI order shows Pay Now, methods & non-payable QR demo preview', async () => {
      await reset();
      await page.getByTestId('order-payment-section').waitFor({ timeout: 20000 });
      await page.getByTestId('order-pay-now').waitFor({ timeout: 15000 });
      assert.ok((await page.getByTestId('order-pay-now').innerText()).includes('Pay Now'));
      await page.getByText(/Amount payable/i).waitFor();
      await page.getByText(/₹60\.00/).first().waitFor();
      await page.getByText(/never stored by StreetVerse/i).waitFor();
      for (const mId of ['upi', 'qr', 'netbanking', 'debit', 'credit', 'wallets']) {
        await page.getByTestId(`payment-method-${mId}`).waitFor({ timeout: 10000 });
      }
      await page.getByTestId('buyer-demo-qr-card').waitFor({ timeout: 10000 });
      await page.getByText('DEMO ONLY — QR is not scannable and no payment will be processed.').waitFor();
      const content = await page.content();
      assert.ok(!content.includes('upi://'), 'demo QR must never encode a scannable upi:// URI');
      assert.ok(!content.includes('rzp_test_secret'), 'no key secret in DOM');
      assert.ok(!content.includes('whsec_'), 'no webhook secret in DOM');
      assert.ok(scenario.requestedPaths.some((p) => p.endsWith('/payment')), 'server payment status consulted');
    });

    // ---- 2. Checkout opens with server-generated data only ----
    await runCase('2. Checkout opens with server-generated order, amount and public key', async () => {
      await page.getByTestId('order-pay-now').click();

      const options = await latestRazorpayOptions(page);
      assert.equal(options.key, 'rzp_test_browser_public', 'only the public key id is used');
      assert.equal(options.order_id, RAZORPAY_ORDER_ID, 'stored Razorpay order id used');
      assert.equal(options.amount, AMOUNT_MINOR, 'server amount passed to checkout');
      assert.equal(options.currency, 'INR');
      assert.equal(scenario.createCalls, 1, 'exactly one create call');
      assert.ok(!JSON.stringify(options).includes('secret'), 'no secret in checkout options');
      assert.ok((await page.evaluate('window.__svRzp.openedCount()')) >= 1, 'checkout opened');
    });

    // ---- 3. Dismissal never shows success ----
    await runCase('3. Checkout dismissal shows retryable info, never success', async () => {
      await fireCheckoutDismiss(page);
      await page.getByText(/closed before completion/i).waitFor({ timeout: 15000 });
      assert.equal(scenario.verifyBodies.length, 0, 'no server verification on dismissal');
      assert.equal(await page.getByTestId('order-pay-now').isVisible(), true, 'pay action remains available');
      await page.getByText('Awaiting payment').first().waitFor({ timeout: 15000 });
      const content = await page.content();
      assert.ok(!content.includes('Payment captured successfully'), 'no false success UI');
    });

    // ---- 4. Success callback requires backend verification ----
    await runCase('4. Checkout callback triggers server verification before success UI', async () => {
      const createsBefore = scenario.createCalls;
      scenario.verifyMode = 'ok';
      // Simulate resume: the latest attempt already exists, so create is replayed server-side.
      await page.getByText('Awaiting payment').first().waitFor({ timeout: 15000 });
      await page.getByTestId('order-pay-now').click();
      await latestRazorpayOptions(page);
      await fireCheckoutSuccess(page, 'pay_browser01');
      await page.getByText('Payment Completed').first().waitFor({ timeout: 20000 });
      assert.equal(scenario.verifyBodies.length, 1, 'verify called exactly once');
      const body = scenario.verifyBodies[0];
      assert.equal(body.razorpayOrderId, RAZORPAY_ORDER_ID);
      assert.equal(body.razorpayPaymentId, 'pay_browser01');
      assert.equal(typeof body.razorpaySignature, 'string');
      assert.equal(body.razorpaySignature.length, 64);
      assert.equal(scenario.createCalls, createsBefore, 'resume does not create another local attempt');
      assert.equal(await page.getByTestId('order-pay-now').count(), 0, 'Pay Now removed after completion');
    });

    // ---- 5. Refresh persistence ----
    await runCase('5. Payment status persists after a browser refresh', async () => {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 120000 });
      await page.getByText('Payment Completed').first().waitFor({ timeout: 20000 });
      assert.equal(await page.getByTestId('order-pay-now').count(), 0, 'no Pay Now after refresh');
      assert.equal(await page.getByTestId('order-payment-section').count(), 0, 'payment section retired after completion');
      await page.getByTestId('order-payment-completed-section').waitFor({ timeout: 15000 });
      await page.getByText(/Test Payment Successful/i).waitFor();
      await page.getByText(/Payment has been recorded as completed/i).first().waitFor();
    });

    // ---- 6. Network interruption during verification ----
    await runCase('6. Network interruption during verification never shows success', async () => {
      await reset({ latestAttempt: { status: 'PENDING', attemptNumber: 1 }, resumeCheckout: true });
      await page.getByTestId('order-pay-now').waitFor({ timeout: 15000 });
      scenario.verifyMode = 'network';
      await page.getByText('Awaiting payment').first().waitFor({ timeout: 15000 });
      await page.getByTestId('order-pay-now').click();
      await latestRazorpayOptions(page);
      await fireCheckoutSuccess(page, 'pay_browser_network');
      await page.getByText(/Unable to reach StreetVerse API|could not confirm your payment yet/i).first().waitFor({ timeout: 20000 });
      const content = await page.content();
      assert.ok(!content.includes('Payment captured successfully'), 'no success on network failure');

      // Authoritative backend later reports capture (webhook completed independently).
      scenario.completed = true;
      scenario.verifyMode = 'ok';
      await page.getByRole('button', { name: /Refresh Status/i }).first().click({ timeout: 15000 });
      await page.getByText('Payment Completed').first().waitFor({ timeout: 20000 });
    });

    // ---- 7. Provider error during verification ----
    await runCase('7. Verification error remains retryable and honest', async () => {
      await reset({ latestAttempt: { status: 'PENDING', attemptNumber: 1 }, resumeCheckout: true });
      await page.getByTestId('order-pay-now').waitFor({ timeout: 15000 });
      scenario.verifyMode = 'error';
      await page.getByText('Awaiting payment').first().waitFor({ timeout: 15000 });
      await page.getByTestId('order-pay-now').click();
      await latestRazorpayOptions(page);
      await fireCheckoutSuccess(page, 'pay_browser_error');
      await page.getByText(/could not confirm your payment yet|Internal server error/i).first().waitFor({ timeout: 20000 });
      const content = await page.content();
      assert.ok(!content.includes('Payment captured successfully'));
      assert.equal(await page.getByTestId('order-pay-now').isVisible(), true, 'retry action remains');
    });

    // ---- 8. Unconfigured delivery fee blocks payment honestly ----
    await runCase('8. UNCONFIGURED delivery fee disables payment without zero-fee assumption', async () => {
      await reset({
        deliveryFeeStatus: 'UNCONFIGURED',
        deliveryFeeMinor: null,
        canPay: false,
        blockedCode: 'PAYMENT_TOTAL_UNFINALIZED',
        blockedMessage: 'The payable total for this order is not finalized yet.'
      });
      await page.getByTestId('order-payment-section').waitFor({ timeout: 20000 });
      await page.getByTestId('buyer-demo-qr-card').waitFor({ timeout: 10000 });
      await page.getByText(/Presentation-Only Payment Preview \(Non-Payable\)/i).waitFor({ timeout: 10000 });
      await page.getByText(/delivery fee has not been configured/i).waitFor({ timeout: 15000 });
      await page.getByText(/never charge an estimated amount/i).waitFor();
      assert.equal(await page.getByTestId('order-pay-now').count(), 0, 'no Pay Now while total is unfinalized');
      await page.getByText(/Unconfigured \(not added\)/i).waitFor();
    });

    // ---- 9. Pre-acceptance order cannot pay ----
    await runCase('9. Payment becomes available only after Seller acceptance', async () => {
      await reset({
        orderStatus: 'PENDING',
        canPay: false,
        blockedCode: 'PAYMENT_NOT_ALLOWED_BEFORE_ACCEPTANCE',
        blockedMessage: 'Payment becomes available only after the store accepts your order.'
      });
      await page.getByTestId('order-payment-section').waitFor({ timeout: 20000 });
      await page.getByText(/after the store accepts your order/i).first().waitFor({ timeout: 15000 });
      assert.equal(await page.getByTestId('order-pay-now').count(), 0);
    });

    // ---- 10. Session expiration ----
    await runCase('10. Expired Buyer session hides order and prompts sign-in', async () => {
      await reset({ authStatus: 401 });
      await page.getByText(/Sign In to View Order Details/i).waitFor({ timeout: 20000 });
      assert.equal(await page.getByTestId('order-pay-now').count(), 0);
      assert.equal(await page.getByTestId('order-payment-section').count(), 0);
    });

    // ---- 11. Mobile responsiveness ----
    await runCase('11. Mobile viewport keeps payment UI usable without horizontal overflow', async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await reset();
      await page.getByTestId('order-pay-now').waitFor({ timeout: 20000 });
      const overflow = await page.evaluate('document.documentElement.scrollWidth - window.innerWidth');
      assert.ok(overflow <= 2, `no horizontal overflow (got ${overflow}px)`);
      const box = await page.getByTestId('order-pay-now').boundingBox();
      assert.ok(box && box.width > 40 && box.height > 20, 'Pay Now is tappable');
    });

    await context.close();
  } finally {
    if (browser) await browser.close().catch(() => {});
    await killProcessTree(buyerProc);
  }

  console.log('\n========== Phase 2.4B Buyer Browser Checkout Results ==========');
  let passed = 0;
  for (const r of results) {
    console.log(`  ${r.passed ? 'PASS' : 'FAIL'} [${r.durationMs}ms] ${r.name}${r.error ? ` | ${r.error}` : ''}`);
    if (r.passed) passed++;
  }
  console.log(`Total: ${passed}/${results.length} passed`);
  if (passed !== results.length) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal Phase 2.4B browser test error:', err);
  process.exit(1);
});
