export type AuthWorkspace = 'BUYER' | 'SELLER' | 'ADMIN';

/**
 * Sanitizes post-login returnTo paths to same-origin relative routes only.
 * Rejects protocol-relative URLs (`//...`), external schemes, and backslash tricks.
 */
export function sanitizeReturnTo(raw: unknown, fallback = '/'): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return fallback;
  }
  return trimmed;
}

const DEFAULT_BUYER_PROD_ORIGIN = 'https://street-verse-buyer-web.vercel.app';
const DEFAULT_SELLER_PROD_ORIGIN = 'https://street-verse-seller-web.vercel.app';

function isLocalHostname(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '[::1]'
  );
}

export function resolveBuyerPortalOrigin(): string {
  const configured = (process.env.NEXT_PUBLIC_BUYER_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  if (typeof window !== 'undefined') {
    if (window.location.port === '3000') {
      return window.location.origin;
    }
    if (isLocalHostname(window.location.hostname)) {
      return `${window.location.protocol}//${window.location.hostname}:3000`;
    }
    return DEFAULT_BUYER_PROD_ORIGIN;
  }
  return process.env.VERCEL ? DEFAULT_BUYER_PROD_ORIGIN : 'http://localhost:3000';
}

export function resolveSellerPortalOrigin(): string {
  const configured = (process.env.NEXT_PUBLIC_SELLER_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  if (typeof window !== 'undefined') {
    if (window.location.port === '3001') {
      return window.location.origin;
    }
    if (isLocalHostname(window.location.hostname)) {
      return `${window.location.protocol}//${window.location.hostname}:3001`;
    }
    return DEFAULT_SELLER_PROD_ORIGIN;
  }
  return process.env.VERCEL ? DEFAULT_SELLER_PROD_ORIGIN : 'http://localhost:3001';
}

export function buildWorkspaceLoginUrl(workspace: AuthWorkspace, returnTo?: string): string {
  const wsParam = workspace.toLowerCase();
  if (workspace === 'BUYER') {
    const base = `${resolveBuyerPortalOrigin()}/login?workspace=${wsParam}`;
    const safeReturn = returnTo ? sanitizeReturnTo(returnTo, '') : '';
    return safeReturn && safeReturn !== '/login'
      ? `${base}&returnTo=${encodeURIComponent(safeReturn)}`
      : base;
  }
  if (workspace === 'ADMIN') {
    return `${resolveBuyerPortalOrigin()}/login?workspace=${wsParam}`;
  }
  return `${resolveSellerPortalOrigin()}/login?workspace=${wsParam}`;
}
