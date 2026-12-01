# StreetVerse Database Migration Architecture & Conventions

## 1. Execution Model

StreetVerse isolates Customer and Merchant state into two separate PostgreSQL databases:

- **Customer DB (`streetverse_customer_db`)**
  - Initialized from [`packages/database-schemas/customer-db/schema.sql`](../packages/database-schemas/customer-db/schema.sql).
  - Contains one SQL migration file ([`001_s1_4_c_conversations_messages.sql`](../packages/database-schemas/customer-db/migrations/001_s1_4_c_conversations_messages.sql)), which is already incorporated into `customer-db/schema.sql`.
  - No automatic runtime migration runner executes against Customer DB on API Gateway startup.

- **Merchant DB (`streetverse_merchant_db`)**
  - Base schema plus accumulated DDL live in [`packages/database-schemas/merchant-db/schema.sql`](../packages/database-schemas/merchant-db/schema.sql) (synchronised through migration `014`).
  - [`startGatewayServer()`](../services/api-gateway/src/app.ts) executes [`runMerchantMigrations()`](../services/api-gateway/src/db/migrations/index.ts) automatically on every gateway startup (unless `skipMigrations: true` is passed by a caller), as does [`demoSetup.ts`](../services/api-gateway/src/scripts/demoSetup.ts).
  - `runMerchantMigrations()` acquires PostgreSQL session advisory lock `pg_advisory_lock(73210007)` and executes numbered migrations **`001` through `014`** sequentially, each inside its own atomic database transaction (`withPgTransaction()`).

## 2. Migration Contract (Re-Runnable & Idempotent)

1. **No version-tracking table or file checksums:** Neither database maintains a `schema_migrations` table or SHA-256 hash ledger. Migrations are **not** skipped by filename.
2. **Every migration must be safely re-runnable (idempotent):** Because `001`–`014` replay unconditionally on every server start:
   - Schema objects use `CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, `CREATE OR REPLACE FUNCTION`, and guarded `DO $$ ... END $$` blocks.
   - Prerequisites (`to_regclass(...)`, duplicate checks in `008`, identity conflict checks in `001`/`002`) fail closed inside a transaction with zero partial state committed.
   - Modifying any migration file takes effect on the next gateway startup/replay, so edits must remain strictly additive and data-preserving.

## 3. Monotonic Constraint Convention (Notifications & Constraints)

Unconditional `DROP CONSTRAINT ...; ADD CONSTRAINT ... CHECK (col IN (...))` statements inside re-runnable migrations cause **constraint narrowing regressions** whenever an earlier migration replays after a newer phase introduces additional enum values (for example, Phase 2.4C `DELIVERY_*` event types).

StreetVerse enforces **strict monotonic superset expansion** for shared enum-like `CHECK` constraints on `owner_notification_events`:

1. **Monotonic SQL `DO $$` guards (`005`, `006`, `011`, `012`, `013`, `014`):**
   - Each migration specifies only its own newly required literals (`req_vals TEXT[]`).
   - Before touching PostgreSQL, it parses all existing allowed literal values from matching `pg_constraint` definitions via `pg_get_constraintdef(oid)`.
   - If every element of `req_vals` is already permitted and no legacy unnamed duplicate constraint exists, **no `DROP CONSTRAINT` or table lock occurs**.
   - If any element is missing, the migration builds the distinct sorted union **`existing_vals ∪ req_vals`**, preserving every pre-existing value (including later-phase `DELIVERY_*` or future `015+` event types).
2. **Authoritative registry reconciliation:**
   - [`notificationConstraints.ts`](../services/api-gateway/src/db/migrations/notificationConstraints.ts) defines the canonical tuples `OWNER_NOTIFICATION_EVENT_TYPES`, `OWNER_NOTIFICATION_RECIPIENT_ROLES`, and `OWNER_NOTIFICATION_DELIVERY_STATUSES` and runs `ensureAuthoritativeNotificationConstraints()` inside `runMerchantMigrations()`.
3. **`schema.sql` parity rule:**
   - Fresh installs from `packages/database-schemas/merchant-db/schema.sql` and base-plus-migration upgrades (`001`–`014`) must yield matching table columns, indexes, triggers, rules, foreign keys, and constraint names (e.g., `uq_delivery_simulation_partner_reference`, `uq_delivery_simulation_order`, `chk_owner_notification_event_type`, `chk_owner_notification_recipient_role`, `chk_owner_notification_recipient_actor`, `chk_owner_notification_delivery_status`).
