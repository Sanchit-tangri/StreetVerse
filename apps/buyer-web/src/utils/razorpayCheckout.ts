/**
 * Razorpay Standard Checkout loader & launcher for the Buyer web app.
 *
 * Security notes:
 * - Only the PUBLIC `keyId` is ever passed to the browser. No key secret, webhook secret,
 *   or provider credential is stored or referenced here.
 * - UPI PIN, VPA, card numbers and OTPs are entered inside Razorpay's hosted checkout iframe
 *   and are NEVER read, stored, logged, or transmitted by StreetVerse.
 * - The browser only ever receives back `razorpay_payment_id`, `razorpay_order_id` and
 *   `razorpay_signature`, which are posted to our backend for authoritative verification.
 */

export interface RazorpayCheckoutSuccessResponse {
  razorpay_payment_id: string;
  razorpay_order_id: string;
  razorpay_signature: string;
}

export interface RazorpayCheckoutFailureResponse {
  error: {
    code?: string;
    description?: string;
    source?: string;
    step?: string;
    reason?: string;
    metadata?: Record<string, unknown>;
  };
}

export interface RazorpayCheckoutOptions {
  key: string;
  amount: number;
  currency: 'INR';
  name: string;
  description?: string;
  order_id: string;
  prefill?: { name?: string; email?: string; contact?: string };
  notes?: Record<string, string>;
  theme?: { color?: string };
  modal?: {
    ondismiss?: () => void;
    escape?: boolean;
    confirm_close?: boolean;
    backdropclose?: boolean;
  };
  handler: (response: RazorpayCheckoutSuccessResponse) => void;
}

interface RazorpayInstance {
  open: () => void;
  close: () => void;
  on: (event: string, handler: (response: RazorpayCheckoutFailureResponse) => void) => void;
}

interface RazorpayConstructor {
  new (options: RazorpayCheckoutOptions): RazorpayInstance;
}

declare global {
  interface Window {
    Razorpay?: RazorpayConstructor;
  }
}

const CHECKOUT_SCRIPT_URL = 'https://checkout.razorpay.com/v1/checkout.js';
const SCRIPT_ID = 'razorpay-checkout-script';

let loadPromise: Promise<boolean> | null = null;

/**
 * Lazily loads the Razorpay Standard Checkout script exactly once.
 * Resolves `false` (never throws) when the script cannot be loaded so the UI can show
 * an honest retry message instead of crashing.
 */
export function loadRazorpayCheckoutScript(
  doc: Document | null = typeof document !== 'undefined' ? document : null
): Promise<boolean> {
  if (loadPromise) return loadPromise;

  loadPromise = new Promise<boolean>((resolve) => {
    if (typeof window === 'undefined' || !doc) {
      resolve(false);
      return;
    }
    if (typeof window.Razorpay === 'function') {
      resolve(true);
      return;
    }

    const existing = doc.getElementById(SCRIPT_ID) as HTMLScriptElement | null;
    if (existing) {
      existing.addEventListener('load', () => resolve(typeof window.Razorpay === 'function'));
      existing.addEventListener('error', () => resolve(false));
      return;
    }

    const script = doc.createElement('script');
    script.id = SCRIPT_ID;
    script.src = CHECKOUT_SCRIPT_URL;
    script.async = true;
    script.onload = () => resolve(typeof window.Razorpay === 'function');
    script.onerror = () => resolve(false);
    doc.body.appendChild(script);
  });

  return loadPromise;
}

/** Test/reset hook: clears the memoized loader promise. */
export function __resetRazorpayScriptLoaderForTests(): void {
  loadPromise = null;
}

export interface OpenRazorpayCheckoutParams {
  keyId: string;
  razorpayOrderId: string;
  amountMinor: number;
  currency: 'INR';
  name?: string;
  description?: string;
  orderId: string;
  storeName?: string;
  prefill?: { name?: string; email?: string; contact?: string };
  onSuccess: (response: RazorpayCheckoutSuccessResponse) => void;
  onDismiss: () => void;
  onFailure: (message: string) => void;
}

/**
 * Opens Razorpay Standard Checkout for an existing provider order.
 * Returns a handle with `close()` for cleanup, or `null` when checkout cannot start.
 */
export function openRazorpayCheckout(
  params: OpenRazorpayCheckoutParams
): { close: () => void } | null {
  if (typeof window === 'undefined' || typeof window.Razorpay !== 'function') {
    params.onFailure('Payment window could not be loaded. Please check your connection and retry.');
    return null;
  }

  const instance = new window.Razorpay({
    key: params.keyId,
    amount: params.amountMinor,
    currency: params.currency,
    name: params.name || 'StreetVerse',
    description: params.description,
    order_id: params.razorpayOrderId,
    prefill: params.prefill,
    notes: {
      streetverse_order_id: params.orderId,
      ...(params.storeName ? { store: params.storeName.slice(0, 100) } : {})
    },
    theme: { color: '#16a34a' },
    modal: {
      ondismiss: params.onDismiss,
      escape: true,
      confirm_close: true,
      backdropclose: false
    },
    handler: params.onSuccess
  });

  instance.on('payment.failed', (response) => {
    const description =
      response?.error?.description ||
      response?.error?.reason ||
      'The payment could not be completed. Please try again.';
    params.onFailure(description);
  });

  instance.open();
  return { close: () => instance.close() };
}
