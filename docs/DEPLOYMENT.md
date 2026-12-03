# StreetVerse Production Deployment & Configuration Guide

This document defines the production branch policy, automatic deployment pipeline, database schema initialization, and required manual environment variables across Vercel and the backend host.

> **Security rule:** Never commit `.env`, `.env.local`, private keys, or live credentials to Git. Configure real secrets only in host `.env` files and Vercel Project Settings.

---

## 1. Branch & Deployment Architecture

- **`sanchit` (Development Branch):** Active implementation, UI/UX, and test verification branch.
- **`main` (Production Branch):** Pushing/merging to `main` triggers [`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml) on the self-hosted Windows runner.
- **Frontends (`apps/buyer-web` & `apps/seller-web`):** Deployed separately on Vercel (`framework: "nextjs"`).
- **Backend & AI Engine:** Managed on the host server via PM2 ([`ecosystem.config.js`](../ecosystem.config.js)):
  - `streetverse-gateway` (`services/api-gateway/dist/index.js`, `PORT=5000`, `NODE_ENV=production`)
  - `streetverse-ai-engine` (`services/ai-agent-engine/main.py`)
  - `streetverse-tunnel` (optional `C:\Windows\ngrok.exe` when present)

---

## 2. Database Schema Initialization vs. Demo Seeding

- **Production schema initialization (safe, schema-only):**
  - Executed automatically by `deploy.yml` via `npm --prefix services/api-gateway run db:init-schemas:prod` ([`initSchemas.ts`](../services/api-gateway/src/scripts/initSchemas.ts)).
  - Applies `packages/database-schemas/customer-db/schema.sql`, runs idempotent Customer migrations `001`–`003` (`buyer_addresses` & structured address fields), applies `packages/database-schemas/merchant-db/schema.sql` only on an empty Merchant DB (`to_regclass('public.merchants')` is null), and runs idempotent Merchant migrations `001`–`014` under advisory lock `73210007`.
  - **Never** creates demo users/merchants, **never** uses `Password123!`, and **never** overwrites existing accounts.
- **Local demo provisioning (dev/demo only):**
  - Use `npm run demo:setup` / `npm run demo:reset` ([`demoSetup.ts`](../services/api-gateway/src/scripts/demoSetup.ts)). Hard-blocked when `NODE_ENV=production`.
- **Legacy helpers (`seed.js` / `clean-db.js`):**
  - Excluded from production deployment. Both refuse execution in `NODE_ENV=production` or `staging`, and `clean-db.js` requires explicit `--confirm-clean`.

---

## 3. Required Manual Vercel Environment Variables (Both Projects)

Phase 2.8 introduced unified cross-origin workspace switching (`Shop as a Buyer`, `Manage your Store`, `Admin Portal`) via [`portalOrigins.ts`](../apps/buyer-web/src/utils/portalOrigins.ts).

Set **all three** variables in **both** Vercel projects (`streetverse-buyer-web` and `streetverse-seller-web`) before serving production traffic:

| Variable | Example Placeholder Value | Purpose |
|---|---|---|
| `NEXT_PUBLIC_API_URL` | `https://api.example.com` | Public HTTPS API Gateway origin |
| `NEXT_PUBLIC_BUYER_URL` | `https://buyer.example.com` | Public HTTPS origin of Buyer Web (`apps/buyer-web`) |
| `NEXT_PUBLIC_SELLER_URL` | `https://seller.example.com` | Public HTTPS origin of Seller & Admin Web (`apps/seller-web`) |

> **Why `NEXT_PUBLIC_BUYER_URL` and `NEXT_PUBLIC_SELLER_URL` are mandatory on Vercel:** If either variable is unset, browser fallback logic constructs `${protocol}//${hostname}:3000` or `:3001`, which fails on Vercel HTTPS domains because Vercel serves over standard port `443` and hosts Buyer and Seller on separate domains.

---

## 4. Required Production Gateway Host Environment (`services/api-gateway/.env`)

Configure these values on the production server host (never commit them; see [`services/api-gateway/.env.example`](../services/api-gateway/.env.example)):

- `NODE_ENV=production`
- `PORT=5000`
- `ALLOWED_ORIGINS=https://buyer.example.com,https://seller.example.com` (exact HTTPS origins of both Vercel apps; wildcards `*` and `http://` origins are rejected in `production`)
- `CUSTOMER_DB_URL=postgresql://USER:PASSWORD@HOST:5433/streetverse_customer_db`
- `MERCHANT_DB_URL=postgresql://USER:PASSWORD@HOST:5434/streetverse_merchant_db`
- `REDIS_URL=redis://HOST:6380`
- `AI_ENGINE_URL=http://localhost:8000`
- `JWT_SECRET=<MIN_32_BYTE_RANDOM_SECRET>` (strong random secret; legacy/placeholder secrets fail startup)
- `JWT_ISSUER=streetverse-api`
- `JWT_BUYER_AUDIENCE=streetverse-buyer`
- `JWT_SELLER_AUDIENCE=streetverse-seller`
- `JWT_ADMIN_AUDIENCE=streetverse-admin`
- `KYC_STORAGE_DIR=<PERSISTENT_ENCRYPTED_DIRECTORY>` (must not be inside public web directories)
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`
- `RAZORPAY_MODE`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_SUBSCRIPTION_WEBHOOK_SECRET`, `RAZORPAY_PAYMENT_WEBHOOK_SECRET` (where Razorpay billing/payments are enabled)
- `DELIVERY_SIMULATION_ENABLED=false` (defaults to `false` when `NODE_ENV=production`)
- **Geocoding (optional paid fallback; OpenStreetMap Nominatim runs by default without any API key):**
  - `GEOCODING_PROVIDER=nominatim` (`nominatim` | `google` | `mapbox`)
  - `GOOGLE_MAPS_API_KEY` (only needed when `GEOCODING_PROVIDER=google`)
  - `MAPBOX_ACCESS_TOKEN` (only needed when `GEOCODING_PROVIDER=mapbox`)

---

## 5. Post-Deployment Verification

After PM2 starts `ecosystem.config.js`, `deploy.yml` verifies:
1. `streetverse-gateway` and `streetverse-ai-engine` report `online` in `pm2 jlist`.
2. `GET http://127.0.0.1:5000/api/ready` returns HTTP `200` within a bounded 30-second window (15 attempts × 2s) with `ready: true` and `customerDb`, `merchantDb`, and `redis` all `up`.
