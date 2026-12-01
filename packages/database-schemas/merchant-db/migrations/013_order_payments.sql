-- ========================================================
-- Phase 2.4B: Buyer UPI Order Payments (Razorpay Standard Checkout) — Migration 013
-- ========================================================
-- Design invariants:
--   - All order payment state lives strictly in Merchant DB, scoped to buyer_orders.
--   - A local payment attempt row is persisted BEFORE any Razorpay Order is created so
--     ambiguous provider outcomes (timeouts / dropped responses) are reconcilable and
--     never blindly retried into duplicate provider orders.
--   - Razorpay Order IDs and Payment IDs are unique per provider environment.
--   - Exactly ONE captured payment may exist per buyer order (`uq_order_payment_one_captured`).
--   - At most one in-flight attempt per order (`uq_order_payment_one_active_attempt`).
--   - `buyer_orders.payment_status` only becomes COMPLETED after a verified capture
--     (Checkout verification or signed webhook), never on order acceptance.
--   - Payment webhook events use a SEPARATE durable inbox table from subscription
--     webhooks (`order_payment_webhook_events`), never sharing dedupe state.
--   - Payment attempt history is immutable audit data (no deletes, no provider ID rewrite).
-- ========================================================

-- =========================================================
-- 40. Extend buyer orders with verified capture timestamp
-- =========================================================
ALTER TABLE buyer_orders
    ADD COLUMN IF NOT EXISTS payment_captured_at TIMESTAMPTZ NULL;

-- =========================================================
-- 41. Order Payment Attempts (local-first provider attempts)
-- =========================================================
CREATE TABLE IF NOT EXISTS order_payment_attempts (
    id                       UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    order_id                 UUID         NOT NULL,
    buyer_id                 UUID         NOT NULL,
    merchant_id              UUID         NOT NULL,
    provider                 VARCHAR(16)  NOT NULL DEFAULT 'RAZORPAY'
                             CHECK (provider = 'RAZORPAY'),
    provider_env             VARCHAR(8)   NOT NULL CHECK (provider_env IN ('test', 'live')),
    payment_method           VARCHAR(8)   NOT NULL DEFAULT 'UPI' CHECK (payment_method = 'UPI'),
    currency                 CHAR(3)      NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
    amount_minor             INT          NOT NULL CHECK (amount_minor > 0),
    status                   VARCHAR(28)  NOT NULL DEFAULT 'CREATED'
                             CHECK (status IN (
                                 'CREATED',
                                 'PENDING',
                                 'AUTHORIZED',
                                 'CAPTURED',
                                 'FAILED',
                                 'CANCELLED',
                                 'EXPIRED',
                                 'RECONCILIATION_REQUIRED'
                             )),
    attempt_number           INT          NOT NULL DEFAULT 1 CHECK (attempt_number >= 1),
    -- Client-supplied idempotency key for this attempt (bounded, never trusted as identity).
    idempotency_key          VARCHAR(120) NULL
                             CHECK (idempotency_key IS NULL OR char_length(btrim(idempotency_key)) >= 1),
    -- Stable local reference generated before the provider call; sent as Razorpay `receipt`
    -- so ambiguous outcomes can be reconciled by receipt lookup.
    local_reference          UUID         NOT NULL DEFAULT uuid_generate_v4(),
    razorpay_order_id        VARCHAR(80)  NULL,
    razorpay_payment_id      VARCHAR(80)  NULL,
    provider_status          VARCHAR(40)  NULL,
    provider_payload_summary JSONB        NOT NULL DEFAULT '{}'::jsonb,
    failure_code             VARCHAR(80)  NULL,
    failure_description      TEXT         NULL,
    last_provider_event_at   BIGINT       NULL,
    checkout_signature_verified    BOOLEAN      NOT NULL DEFAULT false,
    checkout_signature_verified_at TIMESTAMPTZ  NULL,
    authorized_at            TIMESTAMPTZ  NULL,
    captured_at              TIMESTAMPTZ  NULL,
    failed_at                TIMESTAMPTZ  NULL,
    created_at               TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at               TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_order_payment_attempt_order_store FOREIGN KEY (order_id, merchant_id)
        REFERENCES buyer_orders(id, store_id) ON DELETE RESTRICT,
    CONSTRAINT chk_order_payment_attempt_captured_payment CHECK (
        status <> 'CAPTURED' OR razorpay_payment_id IS NOT NULL
    )
);

ALTER TABLE order_payment_attempts
    ADD COLUMN IF NOT EXISTS checkout_signature_verified BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS checkout_signature_verified_at TIMESTAMPTZ NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_order_payment_attempt_local_reference
    ON order_payment_attempts (local_reference);

CREATE UNIQUE INDEX IF NOT EXISTS uq_order_payment_attempt_rzp_order
    ON order_payment_attempts (provider_env, razorpay_order_id)
    WHERE razorpay_order_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_order_payment_attempt_rzp_payment
    ON order_payment_attempts (provider_env, razorpay_payment_id)
    WHERE razorpay_payment_id IS NOT NULL;

-- An idempotency key maps to at most one non-failed attempt per order.
CREATE UNIQUE INDEX IF NOT EXISTS uq_order_payment_attempt_idempotency
    ON order_payment_attempts (order_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL
      AND status NOT IN ('FAILED', 'CANCELLED', 'EXPIRED');

-- Exactly one captured payment per buyer order.
CREATE UNIQUE INDEX IF NOT EXISTS uq_order_payment_one_captured
    ON order_payment_attempts (order_id)
    WHERE status = 'CAPTURED';

-- At most one in-flight attempt per buyer order.
CREATE UNIQUE INDEX IF NOT EXISTS uq_order_payment_one_active_attempt
    ON order_payment_attempts (order_id)
    WHERE status IN ('CREATED', 'PENDING', 'AUTHORIZED', 'RECONCILIATION_REQUIRED');

CREATE INDEX IF NOT EXISTS idx_order_payment_attempts_order
    ON order_payment_attempts (order_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_order_payment_attempts_store
    ON order_payment_attempts (merchant_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_order_payment_attempts_status
    ON order_payment_attempts (status, updated_at ASC);

-- =========================================================
-- 42. Payment Attempt Immutability Guard
-- =========================================================
CREATE OR REPLACE FUNCTION guard_order_payment_attempt_mutation()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Order payment attempt history is immutable and cannot be deleted.'
            USING ERRCODE = '23514';
    END IF;

    IF NEW.order_id <> OLD.order_id
       OR NEW.buyer_id <> OLD.buyer_id
       OR NEW.merchant_id <> OLD.merchant_id
       OR NEW.provider_env <> OLD.provider_env
       OR NEW.amount_minor <> OLD.amount_minor
       OR NEW.currency <> OLD.currency
       OR NEW.local_reference <> OLD.local_reference THEN
        RAISE EXCEPTION 'Order payment attempt identity, amount and currency are immutable.'
            USING ERRCODE = '23514';
    END IF;

    IF OLD.razorpay_order_id IS NOT NULL
       AND NEW.razorpay_order_id IS DISTINCT FROM OLD.razorpay_order_id THEN
        RAISE EXCEPTION 'Order payment attempt razorpay_order_id is immutable once set.'
            USING ERRCODE = '23514';
    END IF;

    IF OLD.razorpay_payment_id IS NOT NULL
       AND NEW.razorpay_payment_id IS DISTINCT FROM OLD.razorpay_payment_id THEN
        RAISE EXCEPTION 'Order payment attempt razorpay_payment_id is immutable once set.'
            USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_order_payment_attempt_immutable ON order_payment_attempts;
CREATE TRIGGER trg_order_payment_attempt_immutable
    BEFORE UPDATE OR DELETE ON order_payment_attempts
    FOR EACH ROW EXECUTE FUNCTION guard_order_payment_attempt_mutation();

-- =========================================================
-- 43. Payment Webhook Inbox (separate from subscription webhook inbox)
-- =========================================================
CREATE TABLE IF NOT EXISTS order_payment_webhook_events (
    id                   UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    provider_env         VARCHAR(8)   NOT NULL CHECK (provider_env IN ('test', 'live')),
    razorpay_event_id    VARCHAR(120) NOT NULL CHECK (char_length(btrim(razorpay_event_id)) >= 1),
    event_name           VARCHAR(80)  NOT NULL,
    entity_payment_id    VARCHAR(80)  NULL,
    entity_order_id      VARCHAR(80)  NULL,
    event_created_at     BIGINT       NULL,
    verified_payload     JSONB        NOT NULL,
    signature_verified   BOOLEAN      NOT NULL DEFAULT true CHECK (signature_verified = true),
    processing_status    VARCHAR(24)  NOT NULL DEFAULT 'PENDING'
                         CHECK (processing_status IN (
                             'PENDING',
                             'PROCESSING',
                             'RETRYING',
                             'PROCESSED',
                             'IGNORED_UNKNOWN',
                             'TERMINAL_FAILED'
                         )),
    processing_attempts  INT          NOT NULL DEFAULT 0 CHECK (processing_attempts >= 0),
    max_attempts         INT          NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
    locked_by            VARCHAR(100) NULL,
    lease_expires_at     TIMESTAMPTZ  NULL,
    next_attempt_at      TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_error           TEXT         NULL,
    received_at          TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    processed_at         TIMESTAMPTZ  NULL,
    updated_at           TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_order_payment_webhook_env_event_id UNIQUE (provider_env, razorpay_event_id)
);

CREATE INDEX IF NOT EXISTS idx_order_payment_webhook_worker_queue
    ON order_payment_webhook_events (processing_status, next_attempt_at ASC, received_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_order_payment_webhook_order_id
    ON order_payment_webhook_events (provider_env, entity_order_id)
    WHERE entity_order_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_order_payment_webhook_payment_id
    ON order_payment_webhook_events (provider_env, entity_payment_id)
    WHERE entity_payment_id IS NOT NULL;

-- =========================================================
-- 44. Extend transactional outbox for verified payment events
-- =========================================================
DO $$
DECLARE
    req_vals TEXT[] := ARRAY[
        'ORDER_PAYMENT_CAPTURED',
        'ORDER_PAYMENT_FAILED'
    ];
    existing_vals TEXT[];
    merged_vals   TEXT[];
    missing_cnt   INT;
    unnamed_cnt   INT;
    drop_row      RECORD;
    list_sql      TEXT;
BEGIN
    SELECT ARRAY(
        SELECT DISTINCT m[1]
        FROM pg_constraint c,
             LATERAL regexp_matches(pg_get_constraintdef(c.oid), '''([A-Z][A-Z0-9_]+)''', 'g') AS m
        WHERE c.conrelid = 'owner_notification_events'::regclass
          AND c.contype = 'c'
          AND (
              c.conname = 'chk_owner_notification_event_type'
              OR (
                  pg_get_constraintdef(c.oid) LIKE '%event_type%'
                  AND pg_get_constraintdef(c.oid) LIKE '%ONBOARDING_%'
              )
          )
    ) INTO existing_vals;

    SELECT COUNT(*) INTO missing_cnt
    FROM unnest(req_vals) AS r(v)
    WHERE NOT (r.v = ANY(COALESCE(existing_vals, ARRAY[]::text[])));

    SELECT COUNT(*) INTO unnamed_cnt
    FROM pg_constraint c
    WHERE c.conrelid = 'owner_notification_events'::regclass
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) LIKE '%event_type%'
      AND pg_get_constraintdef(c.oid) LIKE '%ONBOARDING_%'
      AND c.conname <> 'chk_owner_notification_event_type';

    IF missing_cnt > 0 OR unnamed_cnt > 0 OR NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'owner_notification_events'::regclass
          AND conname = 'chk_owner_notification_event_type'
    ) THEN
        SELECT ARRAY(
            SELECT DISTINCT val
            FROM unnest(COALESCE(existing_vals, ARRAY[]::text[]) || req_vals) AS t(val)
            ORDER BY val
        ) INTO merged_vals;

        FOR drop_row IN
            SELECT c.conname
            FROM pg_constraint c
            WHERE c.conrelid = 'owner_notification_events'::regclass
              AND c.contype = 'c'
              AND (
                  c.conname = 'chk_owner_notification_event_type'
                  OR (
                      pg_get_constraintdef(c.oid) LIKE '%event_type%'
                      AND pg_get_constraintdef(c.oid) LIKE '%ONBOARDING_%'
                  )
              )
        LOOP
            EXECUTE format('ALTER TABLE owner_notification_events DROP CONSTRAINT %I', drop_row.conname);
        END LOOP;

        SELECT string_agg(quote_literal(v), ', ') INTO list_sql FROM unnest(merged_vals) AS v;
        EXECUTE format(
            'ALTER TABLE owner_notification_events ADD CONSTRAINT chk_owner_notification_event_type CHECK (event_type IN (%s))',
            list_sql
        );
    END IF;
END $$;
