# StreetVerse: AI-Powered Hyperlocal Commerce & Service Discovery Platform

**Capstone Project Synopsis - Group P76 | Department of Computer Engineering & Technology, MIT-WPU**

### Team Members:
- **Sanchit Tangri** (PRN: 1032231835) - *Lead Backend & AI Architect*
- **Darshan Mavadhiya** (PRN: 1032230727) - *Lead Frontend & UI/UX Developer*
- **Dishank Gandhi** (PRN: 1032232071) - *Database Administrator & Real-Time Systems*
- **Amar Gupta** (PRN: 1032233653) - *Vendor Operations & External API Integration*

**Project Guide:** Dr. Sumedha Sirsikar  
**Domain:** Artificial Intelligence, Full Stack Web Development, Hyperlocal Commerce & Retail Tech

---

## 1. Project Overview

**StreetVerse** is an AI-powered hyperlocal commerce and service discovery platform designed to digitize offline neighborhood businesses (groceries, salons, restaurants, pharmacies, hardware stores) and bridge them directly with local consumers.

### Core Capabilities:
- **Hyperlocal Discovery & Semantic RAG Search:** Consumers discover neighborhood shops and inventory using conversational AI and PostGIS geospatial proximity.
- **Service Appointment Scheduling:** Real-time calendar slot reservation with 5-minute atomic holding locks to prevent double-booking.
- **Direct Real-Time Chat:** Low-latency customer-to-vendor communication powered by Socket.io and Redis pub/sub.
- **Zero-Friction Dynamic UPI Payments:** Instant QR-code generation and callback verification before store visits.
- **Merchant Intelligence & Demand Forecasting:** AI agents automate routine query handling, restocking predictions, and foot-traffic analytics.

---

## 2. System Architecture & Data Isolation

StreetVerse strictly isolates customer and merchant data across two decoupled PostgreSQL databases:

```
                           ┌──────────────────────────────┐
                           │      Client Applications     │
                           │ ┌──────────────┬───────────┐ │
                           │ │  Buyer Web   │Seller Web │ │
                           │ │  (Next.js)   │ (Next.js) │ │
                           │ └──────┬───────┴─────┬─────┘ │
                           └────────┼─────────────┼───────┘
                                    │             │
                                    ▼             ▼
┌──────────────────────────────────────────────────────────────────────────┐
│ API Gateway & Orchestration (Node.js / Express / Socket.io)              │
│  - JWT Authentication & RBAC                                             │
│  - 5-Minute Atomic Slot Booking Locks                                    │
│  - Real-time Chat Dispatcher                                             │
└───────────────────────┬───────────────────────────────┬──────────────────┘
                        │                               │
                        ▼                               ▼
        ┌──────────────────────────────┐   ┌──────────────────────────────┐
        │  AI Multi-Agent Engine       │   │  Redis Pub/Sub & Lock Cache  │
        │  (Python / FastAPI)          │   │  - Socket.io Chat Channel    │
        │  - LangGraph / CrewAI Agents │   │  - 5-Min Booking TTL Keys    │
        │  - Geospatial + Semantic RAG │   └──────────────────────────────┘
        └───────────────┬──────────────┘
                        │
       ┌────────────────┴────────────────┐
       ▼                                 ▼
┌──────────────────────────────┐  ┌──────────────────────────────────────┐
│ Database 1: Customer DB      │  │ Database 2: Merchant DB              │
│ (PostgreSQL)                 │  │ (PostgreSQL + PostGIS + pgvector)    │
│ - Customer Profiles          │  │ - Business Profiles & Geofences      │
│ - Order Histories            │  │ - Live Product Inventory + Embeddings│
│ - Booking Receipts           │  │ - Service Slots & Booking Locks      │
│ [Zero Merchant Secrets]      │  │ [Zero Customer PII]                  │
└──────────────────────────────┘  └──────────────────────────────────────┘
```

---

## 3. Monorepo Structure

```
StreetVerse/
├── apps/
│   ├── buyer-web/                 # Next.js customer discovery & booking app
│   └── seller-web/                # Next.js merchant management dashboard
├── services/
│   ├── api-gateway/               # Node.js / Express gateway & Socket.io chat
│   └── ai-agent-engine/           # Python FastAPI with LangGraph & pgvector RAG
├── packages/
│   └── database-schemas/          # SQL DDL, Prisma/Drizzle schemas for DB1 & DB2
│       ├── customer-db/
│       └── merchant-db/
├── docker-compose.yml             # Dual PostgreSQL (PostGIS + pgvector) & Redis
├── start-tunnel.ps1               # Cloudflare tunnel for external previews
└── README.md
```

---

## 4. Quick Start (Local Development)

### 1. Start Isolated Databases & Redis
```bash
docker compose up -d
```
- **Customer DB:** `localhost:5433` (`streetverse_customer_db`)
- **Merchant DB:** `localhost:5434` (`streetverse_merchant_db` with PostGIS + pgvector)
- **Redis Cache:** `localhost:6380`

### 2. Optional Local Capstone Demo Data (Opt-In, Non-Production Only)
Populate realistic local demo accounts, a pending KYC store (`[DEMO] Sunrise Grocers`), two approved open stores (`[DEMO] FreshBasket Kirana` and `[DEMO] UrbanMart Express`), multi-variant catalogue products, online inventory, and sample KYC files:
```bash
npm run demo:setup
```
To reset ONLY the deterministic `[DEMO]` records cleanly before another dry run:
```bash
npm run demo:reset
```
> Note: Both scripts refuse to run when `NODE_ENV=production` and leave any existing non-demo data untouched.

### 3. Start Services
- **Production Deployment Guide:** See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for Vercel cross-origin env vars, production schema initialization, and PM2 readiness checks.
- **API Gateway:** `npm run dev:gateway` (Port `5000`)
- **AI Agent Engine:** `npm run dev:ai` (Port `8000`)
- **Buyer Web:** `npm run dev:buyer` (Port `3000`)
- **Seller Web:** `npm run dev:seller` (Port `3001`)

### 4. End-to-End Capstone Demo Walkthrough (`ADMIN → SELLER → BUYER → SELLER → ADMIN → BUYER`)
1. **Admin (`/admin`)**: Sign in with `admin.demo@demo.streetverse.local`, inspect `[DEMO] Sunrise Grocers` KYC documents & checklist, and approve onboarding.
2. **Seller (`:3001`)**: Sign in as `owner@demo.streetverse.local` (OTP printed to gateway console in `development` mode), open `[DEMO] Sunrise Grocers` or manage `[DEMO] FreshBasket Kirana` catalogue/inventory, and check Orders.
3. **Buyer (`:3000`)**: Set Koramangala location (`12.9355, 77.6248`), browse products, switch variants (`1 kg` ↔ `5 kg`), compare prices across stores, test single-store cart switch confirmation, and place a **COD** order (or **UPI** if `RAZORPAY_MODE=test` + fee policy permits).
4. **Seller Orders (`:3001`)**: Accept the COD order and mark **Ready for Pickup** in the Delivery Simulation card (`DEMO SIMULATION`).
5. **Admin Delivery Operations (`/admin` → Delivery Operations)**: Dispatch and advance simulated stages (`PICKED_UP` → `OUT_FOR_DELIVERY` → `DELIVERED`).
6. **Buyer Tracking (`:3000/orders/[orderId]`)**: Observe live status separation across Order (`ACCEPTED`), Payment (`PENDING` for COD cash-on-delivery), and Simulated Delivery (`DELIVERED`).