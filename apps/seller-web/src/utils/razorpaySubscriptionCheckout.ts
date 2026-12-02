/**
 * Razorpay Subscription Checkout loader & launcher for the Seller Portal (`apps/seller-web`).
 *
 * Security notes:
 * - Only the PUBLIC `keyId` and server-created `razorpaySubscriptionId` are passed to the browser.
 * - UPI PIN, VPA, cards, netbanking, and wallets are handled inside Razorpay's hosted modal.
 * - Receives only `{ razorpay_payment_id, razorpay_subscription_id, razorpay_signature }`
 *   to submit for authoritative server-side signature + provider verification.
 */

export interface RazorpaySubscriptionCheckoutSuccess {
  razorpay_payment_id: string;
  razorpay_subscription_id: string;
  razorpay_signature: string;
}

export interface RazorpaySubscriptionFailure {
  error?: {
    code?: string;
    description?: string;
    reason?: string;
  };
}

interface RazorpaySubInstance {
  open: () => void;
  close: () => void;
  on: (event: string, handler: (resp: RazorpaySubscriptionFailure) => void) => void;
}

interface RazorpaySubConstructor {
  new (options: Record<string, unknown>): RazorpaySubInstance;
}

declare global {
  interface Window {
    Razorpay?: RazorpaySubConstructor;
  }
}

const CHECKOUT_SCRIPT_URL = 'https://checkout.razorpay.com/v1/checkout.js';
const SCRIPT_ID = 'razorpay-checkout-script';

let loadPromise: Promise<boolean> | null = null;

export function loadRazorpaySubscriptionScript(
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

export function __resetRazorpaySubScriptLoaderForTests(): void {
  loadPromise = null;
}

export interface OpenRazorpaySubscriptionCheckoutParams {
  keyId: string;
  razorpaySubscriptionId: string;
  planName: string;
  billingSummary: string;
  storeId: string;
  storeName: string;
  prefill?: { name?: string; email?: string; contact?: string };
  onSuccess: (response: RazorpaySubscriptionCheckoutSuccess) => void;
  onDismiss: () => void;
  onFailure: (message: string) => void;
}

export function openRazorpaySubscriptionCheckout(
  params: OpenRazorpaySubscriptionCheckoutParams
): { close: () => void } | null {
  if (typeof window === 'undefined' || typeof window.Razorpay !== 'function') {
    params.onFailure('Razorpay Checkout could not be loaded. Check your connection and retry.');
    return null;
  }

  const instance = new window.Razorpay({
    key: params.keyId,
    subscription_id: params.razorpaySubscriptionId,
    name: 'StreetVerse',
    description: `${params.planName} (${params.billingSummary})`.slice(0, 200),
    prefill: params.prefill,
    notes: {
      streetverse_store_id: params.storeId,
      store_name: params.storeName.slice(0, 100)
    },
    theme: { color: '#4f46e5' },
    modal: {
      ondismiss: params.onDismiss,
      escape: true,
      confirm_close: true,
      backdropclose: false
    },
    handler: params.onSuccess
  });

  instance.on('payment.failed', (resp) => {
    const desc =
      resp?.error?.description ||
      resp?.error?.reason ||
      'Subscription authorisation payment failed. Please retry.';
    params.onFailure(desc);
  });

  instance.open();
  return { close: () => instance.close() };
}
