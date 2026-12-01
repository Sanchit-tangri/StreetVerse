# StreetVerse Capstone Demonstration Runbook

> **Audience:** Evaluators, faculty reviewers, or demo operators running StreetVerse locally for the final-year engineering capstone presentation.  
> **Scope:** Repeatable local multi-role marketplace demonstration (**Admin → Seller → Buyer → Seller → Admin → Buyer**).

---

## A. Environment Preparation

### 1. Required Software
- **Node.js** `20+` / `22+` and **npm**
- **Docker** + **Docker Compose** (e.g., Docker Desktop on Windows/macOS or Docker Engine on Linux)
- **PostgreSQL client tools** (optional, or use `docker exec ... psql`)
- **Modern Chromium/Chrome browser** (for interactive demonstration & Playwright tests)

### 2. Required Environment Variables
Create `services/api-gateway/.env` from [`services/api-gateway/.env.example`](../services/api-gateway/.env.example) for **local development**:

- `NODE_ENV=development` (**Note:** demo provisioning strictly blocks `NODE_ENV=production`)
- `PORT=5000`
- `ALLOWED_ORIGINS=http://localhost:3000,http://localhost:3001`
- `JWT_SECRET=<at least 32 random bytes>` (must not be a placeholder or weak secret; generate via `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`)
- `JWT_ISSUER=streetverse-api`
- `JWT_BUYER_AUDIENCE=streetverse-buyer`
- `JWT_SELLER_AUDIENCE=streetverse-seller`
- `JWT_ADMIN_AUDIENCE=streetverse-admin`
- `CUSTOMER_DB_URL=postgresql://postgres:postgres@localhost:5433/streetverse_customer_db`
- `MERCHANT_DB_URL=postgresql://postgres:postgres@localhost:5434/streetverse_merchant_db`
- `REDIS_URL=redis://localhost:6380`
- `KYC_STORAGE_DIR=./data/kyc-documents`
- `SUBSCRIPTION_ENFORCEMENT_ENABLED=false`
- `DELIVERY_SIMULATION_ENABLED=true` *(Important: [`services/api-gateway/.env.example`](../services/api-gateway/.env.example) ships with `DELIVERY_SIMULATION_ENABLED=false`. Set `true` in your local `services/api-gateway/.env` for simulated delivery tracking during the capstone demo.)*

For the two Next.js frontends, verify `apps/buyer-web/.env.local` and `apps/seller-web/.env.local` point to your local API Gateway:
```env
NEXT_PUBLIC_API_URL=http://localhost:5000
```

### 3. Start Existing Docker Infrastructure Services
From the repository root, start the isolated databases and Redis defined in [`docker-compose.yml`](../docker-compose.yml):
```bash
npm run db:up
```
Container services and host ports:
- **Customer PostgreSQL (`streetverse-customer-db`, `postgres:16-alpine`)**: `localhost:5433` (`streetverse_customer_db`)
- **Merchant PostgreSQL (`streetverse-merchant-db`, `pgvector/pgvector:pg16`)**: `localhost:5434` (`streetverse_merchant_db`)
- **Redis (`streetverse-redis`, `redis:7-alpine`)**: `localhost:6380`

### 4. Check Database Health & Initialize Base Schemas (First-Time Setup)
Confirm all three containers report healthy status:
```bash
docker ps --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
docker exec streetverse-customer-db pg_isready -U postgres -d streetverse_customer_db
docker exec streetverse-merchant-db pg_isready -U postgres -d streetverse_merchant_db
docker exec streetverse-redis redis-cli ping
```
If starting from empty volumes, load the base SQL schemas once (incremental migrations `001`–`014` apply automatically on gateway startup and during `demo:setup`):
```bash
docker exec -i streetverse-customer-db psql -U postgres -d streetverse_customer_db < packages/database-schemas/customer-db/schema.sql
docker exec -i streetverse-merchant-db psql -U postgres -d streetverse_merchant_db < packages/database-schemas/merchant-db/schema.sql
```

### 5. Start the Applications & Confirm URLs
Open three separate terminals at the repository root:
1. **API Gateway (`http://localhost:5000`)**:
   ```bash
   npm run dev:gateway
   ```
   Verify readiness:
   ```bash
   curl http://localhost:5000/api/health
   curl http://localhost:5000/api/ready
   ```
2. **Buyer Web (`http://localhost:3000`)**:
   ```bash
   npm run dev:buyer
   ```
3. **Seller & Admin Web (`http://localhost:3001` and `http://localhost:3001/admin`)**:
   ```bash
   npm run dev:seller
   ```
*(Optional: `npm run dev:ai` starts the Python FastAPI engine on `http://localhost:8000`; core marketplace discovery, orders, payments, and delivery work even if AI Engine is offline.)*

---

## B. Opt-In Demo Data Setup & Safe Reset

StreetVerse **never** seeds demo users or stores automatically during application startup. Provisioning is strictly opt-in via [`services/api-gateway/src/scripts/demoSetup.ts`](../services/api-gateway/src/scripts/demoSetup.ts) and is **blocked when `NODE_ENV=production`**.

### 1. Run Idempotent Demo Setup
```bash
npm run demo:setup
```
Underlying command (`services/api-gateway/package.json`):
```bash
tsx src/scripts/demoSetup.ts --confirm-demo
```
**Missing `--confirm-demo` or `NODE_ENV=production` safety:** Running `demoSetup.ts` without `--confirm-demo` aborts immediately (`DEMO SETUP ABORTED`), and running with `NODE_ENV=production` refuses execution (`DEMO SETUP BLOCKED`).

### 2. What `demo:setup` Creates (Deterministically & Idempotently)
Running `npm run demo:setup` multiple times never duplicates rows:
- **1 Demo Admin** (`admin_accounts`)
- **3 Demo Seller Accounts** (`seller_accounts`): Primary Owner, Partner Owner, Staff
- **1 Demo Buyer Account** (`users` in Customer DB)
- **3 Demo Stores** (`merchants` + `store_memberships` + KYC profiles/submissions):
  - `[DEMO] FreshBasket Kirana` — `APPROVED` KYC & `is_open = true` (4 global + 1 store-specific listings stocked)
  - `[DEMO] UrbanMart Express` — `APPROVED` KYC & `is_open = true` (2 overlapping global listings for cross-store price comparison & cart conflict demo)
  - `[DEMO] Sunrise Grocers` — `SUBMITTED` KYC & `is_open = false` (with magic-byte validated PNG storefront photos & PDF premises proof stored in `KYC_STORAGE_DIR` for live Admin KYC review)
- **3 Global Catalogue Products + 3 Variants** (including `India Gate Classic Basmati Rice` in `1 kg Pack` and `5 kg Family Pack`) + **1 Store-Specific Product** (`[DEMO] FreshBasket Homemade Garam Masala (200g)`) + **7 Active Store Listings** + online stock allocations (`store_listing_inventory` & `inventory_stock_movements`).

### 3. Verify Demo Setup
- Admin Queue at `http://localhost:3001/admin` lists `[DEMO] Sunrise Grocers` under **Submitted / Pending**.
- Buyer Web at `http://localhost:3000` (with Koramangala `12.9355, 77.6248`) displays `[DEMO] FreshBasket Kirana` and `[DEMO] UrbanMart Express`.

### 4. Reset Demo Data Safely
To remove **only** deterministic `[DEMO]` database rows, demo carts/orders/deliveries, and generated demo KYC files while leaving non-demo data completely untouched:
```bash
npm run demo:reset
```
Underlying command: `tsx src/scripts/demoSetup.ts --reset --confirm-demo`.  
*(To wipe all `[DEMO]` state and immediately re-seed fresh demo data, run `npm run demo:reset && npm run demo:setup` or pass `--reset --reseed --confirm-demo`.)*

---

## C. Local Demonstration Login Reference

> **SECURITY WARNING — LOCAL DEMO ONLY:** All credentials below are synthetic fixtures for local non-production capstone demonstrations (`@demo.streetverse.local`). **Never** create, deploy, or reuse these accounts or passwords in staging or production environments.

| Role | Portal URL | Identifier / Email | Phone | Password | Store Scope |
|---|---|---|---|---|---|
| **Admin** | `http://localhost:3001/admin` | `admin.demo@demo.streetverse.local` | — | `DemoAdmin!2026` | Platform KYC, Catalogue, Plans & Delivery Ops |
| **Seller Owner** | `http://localhost:3001` | `owner@demo.streetverse.local` | `+919000010001` | `DemoSeller!2026` | `OWNER` on `[DEMO] FreshBasket Kirana` & `[DEMO] Sunrise Grocers` |
| **Seller Staff** | `http://localhost:3001` | `staff@demo.streetverse.local` | `+919000010003` | `DemoStaff!2026` | `STAFF` on `[DEMO] FreshBasket Kirana` only |
| **Partner Seller** | `http://localhost:3001` | `partner@demo.streetverse.local` | `+919000010002` | `DemoSeller!2026` | `OWNER` on `[DEMO] UrbanMart Express` |
| **Buyer** | `http://localhost:3000` | `buyer@demo.streetverse.local` | `+919000020001` | `DemoBuyer!2026` | Koramangala `12.9355, 77.6248` |

> **OTP Verification Note:** Seller and Buyer sign-in flows require a 6-digit email OTP after password verification. In `NODE_ENV=development` without external SMTP credentials, check the `npm run dev:gateway` console output for `[DEV EMAIL MOCK]` to read the generated 6-digit code. Admin sign-in uses email + password directly on `/admin`.

---

## D. Complete 17-Step Demonstration Walkthrough

### Phase 1 — Admin Store KYC Approval
1. **Admin reviews merchant KYC:** Open `http://localhost:3001/admin`, sign in as `admin.demo@demo.streetverse.local` / `DemoAdmin!2026`. Locate `[DEMO] Sunrise Grocers` (`Submitted`) in the onboarding queue and click **Inspect Store**.
2. **Admin approves the pending demo store:** Inspect the uploaded storefront PNG photos and premises proof PDF. Click **Mark Submission Under Review**, tick every item under **Structured Approval Checklist**, and click **Approve Physical Store Onboarding**. Confirm status becomes **Verified & Approved** *(store storefront visibility remains `NOT YET ACTIVE` / `is_open = false`, never auto-opened by KYC approval)*.

### Phase 2 — Seller Setup, Multi-Store Switching & Staff RBAC
3. **Seller logs in and switches stores:** Open `http://localhost:3001`, sign in as `owner@demo.streetverse.local` (enter OTP from gateway stdout). Use the **Active Store** selector dropdown to switch between `[DEMO] FreshBasket Kirana` and newly approved `[DEMO] Sunrise Grocers`, observing immediate context isolation.
4. **Seller adds a global product:** On `[DEMO] Sunrise Grocers`, go to **Store Catalogue → Global Catalogue Picker**, click **+ Add to Store** on `[DEMO] India Gate Classic Basmati Rice`, enter a store price (e.g., `121.00`), and click **Publish Listing**.
5. **Seller allocates online inventory:** Open **Store Inventory**, click **+ Allocate** on the new listing, allocate `15` units, and verify `Allocated = 15` and `Available = 15`.
6. **Demonstrate Staff RBAC boundaries:** Sign in as `staff@demo.streetverse.local` (or inspect API/UI): verify Staff sees only `[DEMO] FreshBasket Kirana` (cannot view `[DEMO] Sunrise Grocers`) and receives owner-access restriction on **Store Onboarding**, **Compliance**, and **Subscription & Billing**, while still allowed to manage orders/inventory.

### Phase 3 — Buyer Discovery, Comparison, Cart & Checkout
7. **Buyer selects location:** Open `http://localhost:3000`, click **Set Location** (or **Change Location**), enter `Koramangala 4th Block, Bengaluru 560034` with Latitude `12.9355` and Longitude `77.6248`, and click **Apply Location**.
8. **Buyer discovers nearby stores:** Observe spatial discovery returning `[DEMO] FreshBasket Kirana` (~47 m) and `[DEMO] UrbanMart Express` (~522 m). Notice numeric stock quantities are never exposed publicly (only availability statuses such as `Available online`).
9. **Buyer compares variant prices across stores:** Open `[DEMO] India Gate Classic Basmati Rice (1 kg)` inside `[DEMO] FreshBasket Kirana`. Toggle **1 kg Pack** (`₹118.00`) ↔ **5 kg Family Pack** (`₹545.00`), then switch back to `1 kg Pack` and view **Compare Store Prices** showing `[DEMO] UrbanMart Express` (`₹126.00`).
10. **Buyer adds item to cart:** Sign in as `buyer@demo.streetverse.local` (`DemoBuyer!2026` + dev OTP if not already signed in) and click **Add to Cart**.
11. **Buyer demonstrates store-switch cart protection:** Navigate to `[DEMO] UrbanMart Express`'s listing for `India Gate Classic Basmati Rice (1 kg)` and click **Add to Cart**. Verify the single-store cart conflict modal prompts to replace vs keep the existing cart; click **Keep Existing Cart**.
12. **Buyer places an order:** Open **Cart → Proceed to Checkout**, confirm the delivery address, inspect the transparent payment notices (**UPI (Razorpay Checkout)** note and **Delivery Charges Not Configured (`UNCONFIGURED`)** disclosure), select **Cash on Delivery (COD)**, and click **Place Order**.

### Phase 4 — Seller Fulfilment → Admin Dispatch Simulation → Buyer Tracking
13. **Seller accepts the order:** Return to Seller Portal (`http://localhost:3001/?tab=ORDERS`) on `[DEMO] FreshBasket Kirana`. Click **Inspect Details** on the new `ORDER_PLACED` COD order, click **Accept Order → Confirm Accept Order**. Observe order becomes **Accepted (`ACCEPTED`)** while payment remains **`PENDING`** (reserved inventory held, NOT completed).
14. **Seller marks Ready for Pickup:** Inside Order Details → Delivery Simulation card, click **Mark Ready for Pickup**.
15. **Simulated partner assigned:** Confirm a simulated reference `SV-DEMO-XXXX` for **StreetVerse Demo Logistics (`DEMO SIMULATION`)** appears automatically (`PARTNER_ASSIGNED`).
16. **Admin advances simulated delivery stages:** On `http://localhost:3001/admin` → **Delivery Operations** tab, open `SV-DEMO-XXXX` and click through:
    - **Simulate Pickup** (`PICKED_UP`)
    - **Simulate Out for Delivery** (`OUT_FOR_DELIVERY`)
    - **Simulate Delivery Completion → Confirm** (`DELIVERED`)
17. **Buyer displays completed timeline & status separation:** Return to `http://localhost:3000/orders/<orderId>`. Confirm:
    - Order Status = **Accepted** (`ACCEPTED`)
    - Payment Status = **Payment Pending (COD)** (`PENDING`, honest COD cash-collection wording)
    - Delivery Card = **Delivered** (`DEMO SIMULATION` badge, `SV-DEMO-XXXX`, complete event timeline, zero fabricated GPS/ETA claims)

---

## E. Financial & Demo Restrictions (Strict Guarantees)

1. **Unconfigured Delivery Fees:** Delivery pricing policies are intentionally `UNCONFIGURED` (`delivery_fee_minor = NULL`). StreetVerse never invents or adds flat delivery fees at checkout.
2. **UPI Payable-Amount Gate:** Attempting `POST /api/v1/buyer/orders/:orderId/payment` on a `UPI` order while `delivery_fee_status = 'UNCONFIGURED'` is deterministically rejected with `409 PAYMENT_TOTAL_UNFINALIZED` (unless a fee policy is explicitly configured at checkout). That is why the standard capstone demo order uses the **COD** flow.
3. **Strict Payment vs Order vs Delivery Separation:**
   - Merchant order acceptance **never** marks `payment_status = 'COMPLETED'`.
   - Marking a simulated delivery `DELIVERED` **never** marks COD cash collected (`payment_status` stays `PENDING`) or alters order status.
4. **Simulated Delivery Boundary:** Delivery tracking (`SV-DEMO-*`, **StreetVerse Demo Logistics**) is an internal state-machine demonstration (`is_simulation = true`, `DEMO SIMULATION` badge). It integrates no real third-party courier API, live rider app, real GPS stream, or fabricated delivery ETA.
5. **Subscriptions Enforcement Flag:** Store subscription billing routes & Razorpay Plan administration exist on Seller **Subscription & Billing** and Admin **Subscription Plans**, with `SUBSCRIPTION_ENFORCEMENT_ENABLED=false` by default and zero hardcoded commercial prices.

---

## F. Troubleshooting

| Symptom | Likely Cause & Resolution |
|---|---|
| `failed to connect to dockerDesktopLinuxEngine` | Docker Desktop is not running. Start Docker Desktop cleanly, wait for `docker info` to succeed, then run `npm run db:up`. |
| `DEMO SETUP ABORTED: Explicit opt-in required` | Script invoked directly without `--confirm-demo`. Always use `npm run demo:setup` or `npm run demo:reset`. |
| `DEMO SETUP BLOCKED ... NODE_ENV=production` | `NODE_ENV` is set to `production`. Switch `services/api-gateway/.env` to `NODE_ENV=development` for local demos. |
| `Customer DB / Merchant DB schema is not initialized` | Empty Postgres volumes need base DDL first. Load `packages/database-schemas/customer-db/schema.sql` and `merchant-db/schema.sql` into ports `5433` and `5434`. |
| `Configuration error: JWT_SECRET ...` | `JWT_SECRET` in `services/api-gateway/.env` is shorter than 32 bytes or matches a placeholder/weak default. Generate a fresh 48-byte URL-safe random secret. |
| `Delivery simulation disabled` in Buyer/Seller/Admin | `DELIVERY_SIMULATION_ENABLED` is `false` in `services/api-gateway/.env`. Set `DELIVERY_SIMULATION_ENABLED=true` and restart `npm run dev:gateway`. |
| Port conflict on `3000`, `3001`, `5000`, `5433`, `5434`, `6380` | Another local dev process is bound to that port. Stop the conflicting process; do **not** run overlapping dev servers on the same ports. |
| OTP code needed for Buyer/Seller login | In `NODE_ENV=development` with placeholder SMTP settings, inspect the `npm run dev:gateway` terminal for `[DEV EMAIL MOCK]` containing the 6-digit code. |
| `CORS` / network error in browser | Ensure `ALLOWED_ORIGINS` in `services/api-gateway/.env` includes `http://localhost:3000,http://localhost:3001` and `.env.local` in both frontends sets `NEXT_PUBLIC_API_URL=http://localhost:5000`. |
