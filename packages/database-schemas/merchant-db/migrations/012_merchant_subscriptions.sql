-- ========================================================
-- Phase 2.4A: Merchant Subscription Billing (Migration 012)
-- ========================================================
-- Design invariants:
--   - All subscription, invoice, plan, audit, and Razorpay webhook inbox records live in Merchant DB.
--   - Subscription entitlement is per physical store (`merchants.id`), separate from KYC approval.
--   - No pre-seeded paid plans or invented default prices.
--   - Plan pricing, currency, billing period, interval, provider env & provider plan ID become immutable
--     once verified/linked against Razorpay.
--   - One current/non-terminal subscription attempt per store (`uq_store_subscriptions_one_current`).
--   - Only verified ACTIVE status grants active subscription entitlement.

-- =========================================================
-- 35. Merchant Subscription Plans (Admin-configured, provider-linked)
-- =========================================================
CREATE TABLE IF NOT EXISTS merchant_subscription_plans (
    id                      UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    plan_code               VARCHAR(64)  NOT NULL CHECK (char_length(btrim(plan_code)) >= 2),
    display_name            VARCHAR(160) NOT NULL CHECK (char_length(btrim(display_name)) >= 2),
    description             TEXT         NULL,
    billing_period          VARCHAR(12)  NOT NULL CHECK (billing_period IN ('MONTHLY', 'YEARLY')),
    interval_count          INT          NOT NULL DEFAULT 1 CHECK (interval_count >= 1 AND interval_count <= 12),
    price_minor             INT          NOT NULL CHECK (price_minor > 0),
    currency                CHAR(3)      NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
    provider_env            VARCHAR(8)   NOT NULL CHECK (provider_env IN ('test', 'live')),
    razorpay_plan_id        VARCHAR(80)  NOT NULL CHECK (char_length(btrim(razorpay_plan_id)) >= 6),
    status                  VARCHAR(16)  NOT NULL DEFAULT 'DRAFT'
                            CHECK (status IN ('DRAFT', 'ACTIVE', 'ARCHIVED')),
    provider_verified_at    TIMESTAMPTZ  NULL,
    provider_plan_snapshot  JSONB        NOT NULL DEFAULT '{}'::jsonb,
    created_by_admin_id     UUID         NOT NULL REFERENCES admin_accounts(id) ON DELETE RESTRICT,
    archived_by_admin_id    UUID         NULL REFERENCES admin_accounts(id) ON DELETE RESTRICT,
    archived_at             TIMESTAMPTZ  NULL,
    created_at              TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at              TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_merchant_sub_plans_code
    ON merchant_subscription_plans (UPPER(BTRIM(plan_code)));

CREATE UNIQUE INDEX IF NOT EXISTS uq_merchant_sub_plans_rzp_env_plan
    ON merchant_subscription_plans (provider_env, razorpay_plan_id);

CREATE INDEX IF NOT EXISTS idx_merchant_sub_plans_status_env
    ON merchant_subscription_plans (provider_env, status, created_at DESC);

CREATE OR REPLACE FUNCTION guard_subscription_plan_pricing_immutability()
RETURNS TRIGGER AS $$
BEGIN
    IF OLD.provider_verified_at IS NOT NULL THEN
        IF NEW.billing_period IS DISTINCT FROM OLD.billing_period
           OR NEW.interval_count IS DISTINCT FROM OLD.interval_count
           OR NEW.price_minor IS DISTINCT FROM OLD.price_minor
           OR NEW.currency IS DISTINCT FROM OLD.currency
           OR NEW.provider_env IS DISTINCT FROM OLD.provider_env
           OR NEW.razorpay_plan_id IS DISTINCT FROM OLD.razorpay_plan_id THEN
            RAISE EXCEPTION 'Verified subscription plan pricing, billing interval, currency, and provider plan ID are immutable. Create a new plan version for pricing changes.'
                USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_merchant_sub_plans_immutable_pricing ON merchant_subscription_plans;
CREATE TRIGGER trg_merchant_sub_plans_immutable_pricing
    BEFORE UPDATE ON merchant_subscription_plans
    FOR EACH ROW EXECUTE FUNCTION guard_subscription_plan_pricing_immutability();

-- =========================================================
-- 36. Store Subscriptions (per physical merchant store)
-- =========================================================
CREATE TABLE IF NOT EXISTS store_subscriptions (
    id                             UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    merchant_id                    UUID         NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    plan_id                        UUID         NOT NULL REFERENCES merchant_subscription_plans(id) ON DELETE RESTRICT,
    created_by_seller_account_id   UUID         NOT NULL REFERENCES seller_accounts(id) ON DELETE RESTRICT,
    provider                       VARCHAR(24)  NOT NULL DEFAULT 'RAZORPAY' CHECK (provider = 'RAZORPAY'),
    provider_env                   VARCHAR(8)   NOT NULL CHECK (provider_env IN ('test', 'live')),
    razorpay_subscription_id       VARCHAR(80)  NULL,
    provider_status                VARCHAR(24)  NOT NULL DEFAULT 'PENDING_INIT'
                                   CHECK (provider_status IN (
                                       'PENDING_INIT',
                                       'FAILED_INIT',
                                       'created',
                                       'authenticated',
                                       'active',
                                       'pending',
                                       'halted',
                                       'cancelled',
                                       'completed',
                                       'expired'
                                   )),
    local_status                   VARCHAR(36)  NOT NULL DEFAULT 'AWAITING_AUTHORISATION'
                                   CHECK (local_status IN (
                                       'AWAITING_AUTHORISATION',
                                       'AUTHORISED_PENDING_ACTIVATION',
                                       'ACTIVE',
                                       'PAYMENT_ATTENTION_REQUIRED',
                                       'HALTED',
                                       'CANCELLED',
                                       'COMPLETED',
                                       'EXPIRED',
                                       'CREATION_FAILED'
                                   )),
    plan_code_snapshot             VARCHAR(64)  NOT NULL,
    plan_name_snapshot             VARCHAR(160) NOT NULL,
    billing_period_snapshot        VARCHAR(12)  NOT NULL CHECK (billing_period_snapshot IN ('MONTHLY', 'YEARLY')),
    interval_count_snapshot        INT          NOT NULL CHECK (interval_count_snapshot >= 1),
    price_minor_snapshot           INT          NOT NULL CHECK (price_minor_snapshot > 0),
    currency_snapshot              CHAR(3)      NOT NULL DEFAULT 'INR',
    total_count                    INT          NOT NULL CHECK (total_count >= 1),
    paid_count                     INT          NOT NULL DEFAULT 0 CHECK (paid_count >= 0),
    short_url                      TEXT         NULL,
    cancel_at_cycle_end            BOOLEAN      NOT NULL DEFAULT false,
    idempotency_key                VARCHAR(120) NULL CHECK (idempotency_key IS NULL OR char_length(btrim(idempotency_key)) >= 1),
    last_event_created_at          BIGINT       NULL,
    last_provider_synced_at        TIMESTAMPTZ  NULL,
    current_start                  TIMESTAMPTZ  NULL,
    current_end                    TIMESTAMPTZ  NULL,
    next_charge_at                 TIMESTAMPTZ  NULL,
    activated_at                   TIMESTAMPTZ  NULL,
    halted_at                      TIMESTAMPTZ  NULL,
    cancelled_at                   TIMESTAMPTZ  NULL,
    ended_at                       TIMESTAMPTZ  NULL,
    provider_error_summary         VARCHAR(300) NULL,
    created_at                     TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at                     TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_store_subscriptions_id_merchant UNIQUE (id, merchant_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_store_subscriptions_one_current
    ON store_subscriptions (merchant_id)
    WHERE local_status IN (
        'AWAITING_AUTHORISATION',
        'AUTHORISED_PENDING_ACTIVATION',
        'ACTIVE',
        'PAYMENT_ATTENTION_REQUIRED',
        'HALTED'
    );

CREATE UNIQUE INDEX IF NOT EXISTS uq_store_subscriptions_rzp_id
    ON store_subscriptions (provider_env, razorpay_subscription_id)
    WHERE razorpay_subscription_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_store_subscriptions_idempotency
    ON store_subscriptions (merchant_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_store_subscriptions_merchant_created
    ON store_subscriptions (merchant_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_store_subscriptions_plan_status
    ON store_subscriptions (plan_id, local_status);

-- =========================================================
-- 37. Subscription Invoices / Payments (no payment instruments stored)
-- =========================================================
CREATE TABLE IF NOT EXISTS subscription_invoices (
    id                       UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    subscription_id          UUID         NOT NULL,
    merchant_id              UUID         NOT NULL,
    provider_env             VARCHAR(8)   NOT NULL CHECK (provider_env IN ('test', 'live')),
    razorpay_invoice_id      VARCHAR(80)  NULL,
    razorpay_payment_id      VARCHAR(80)  NULL,
    amount_minor             INT          NOT NULL CHECK (amount_minor >= 0),
    currency                 CHAR(3)      NOT NULL DEFAULT 'INR',
    status                   VARCHAR(24)  NOT NULL CHECK (status IN ('CHARGED', 'PAID', 'FAILED', 'PENDING')),
    billing_start            TIMESTAMPTZ  NULL,
    billing_end              TIMESTAMPTZ  NULL,
    paid_at                  TIMESTAMPTZ  NULL,
    provider_payload_summary JSONB        NOT NULL DEFAULT '{}'::jsonb,
    created_at               TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at               TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_sub_invoice_subscription_store FOREIGN KEY (subscription_id, merchant_id)
        REFERENCES store_subscriptions(id, merchant_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_sub_invoices_rzp_payment
    ON subscription_invoices (provider_env, razorpay_payment_id)
    WHERE razorpay_payment_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_sub_invoices_rzp_invoice
    ON subscription_invoices (provider_env, razorpay_invoice_id, status)
    WHERE razorpay_invoice_id IS NOT NULL AND razorpay_payment_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_sub_invoices_store_created
    ON subscription_invoices (merchant_id, created_at DESC, id DESC);

-- =========================================================
-- 38. Razorpay Webhook Inbox (durable receipt & idempotent processing)
-- =========================================================
CREATE TABLE IF NOT EXISTS razorpay_webhook_events (
    id                       UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    provider_env             VARCHAR(8)   NOT NULL CHECK (provider_env IN ('test', 'live')),
    razorpay_event_id        VARCHAR(120) NOT NULL CHECK (char_length(btrim(razorpay_event_id)) >= 1),
    event_name               VARCHAR(80)  NOT NULL,
    entity_subscription_id   VARCHAR(80)  NULL,
    event_created_at         BIGINT       NULL,
    verified_payload         JSONB        NOT NULL,
    signature_verified       BOOLEAN      NOT NULL DEFAULT true CHECK (signature_verified = true),
    processing_status        VARCHAR(24)  NOT NULL DEFAULT 'PENDING'
                             CHECK (processing_status IN ('PENDING', 'PROCESSING', 'RETRYING', 'PROCESSED', 'IGNORED_UNKNOWN', 'TERMINAL_FAILED')),
    processing_attempts      INT          NOT NULL DEFAULT 0 CHECK (processing_attempts >= 0),
    max_attempts             INT          NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
    locked_by                VARCHAR(100) NULL,
    lease_expires_at         TIMESTAMPTZ  NULL,
    next_attempt_at          TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_error               TEXT         NULL,
    received_at              TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    processed_at             TIMESTAMPTZ  NULL,
    updated_at               TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_rzp_webhook_env_event_id UNIQUE (provider_env, razorpay_event_id)
);

CREATE INDEX IF NOT EXISTS idx_rzp_webhook_worker_queue
    ON razorpay_webhook_events (processing_status, next_attempt_at ASC, received_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_rzp_webhook_subscription_id
    ON razorpay_webhook_events (provider_env, entity_subscription_id)
    WHERE entity_subscription_id IS NOT NULL;

-- =========================================================
-- 39. Subscription Plan Admin Audit Log
-- =========================================================
CREATE TABLE IF NOT EXISTS subscription_admin_audit_events (
    id         UUID        PRIMARY KEY DEFAULT uuid_generate_v4(),
    admin_id   UUID        NOT NULL REFERENCES admin_accounts(id) ON DELETE RESTRICT,
    plan_id    UUID        NOT NULL REFERENCES merchant_subscription_plans(id) ON DELETE RESTRICT,
    event_type VARCHAR(60) NOT NULL,
    metadata   JSONB       NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_sub_admin_audit_plan
    ON subscription_admin_audit_events (plan_id, created_at DESC);

-- =========================================================
-- 40. Extend transactional notification outbox CHECK for Subscription Events
-- =========================================================
DO $$
DECLARE
    req_vals TEXT[] := ARRAY[
        'SUBSCRIPTION_AUTHORISATION_REQUIRED',
        'SUBSCRIPTION_ACTIVATED',
        'SUBSCRIPTION_CHARGED',
        'SUBSCRIPTION_PAYMENT_FAILED',
        'SUBSCRIPTION_HALTED',
        'SUBSCRIPTION_CANCELLED',
        'SUBSCRIPTION_COMPLETED',
        'SUBSCRIPTION_EXPIRED'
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
