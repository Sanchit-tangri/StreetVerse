-- ============================================================================
-- StreetVerse Phase 2.12 Migration (017):
-- Admin-Controlled Demo Payment Approval (`DEMO_MANUAL`)
--
-- Scope & Invariants:
--   - Creates isolated append-only table `demo_order_payment_approvals` with
--     at most ONE effective approval record per order (`UNIQUE (order_id)`).
--   - Preserves `buyer_orders.payment_status` strictly unchanged (never set to
--     'COMPLETED' by demo approval; never creates fake Razorpay attempts,
--     invoices, settlement obligations, transfers, or financial ledger rows).
--   - Enforces immutable BEFORE UPDATE OR DELETE trigger on
--     `demo_order_payment_approvals`.
--   - Monotonically extends `chk_buyer_orders_fulfilment_stage` with
--     `'DEMO_PAID_AWAITING_APPROVAL'`.
--   - Monotonically extends `chk_owner_notification_event_type` with
--     `'DEMO_PAYMENT_APPROVED'`.
-- ============================================================================

-- 1. Isolated Demo Payment Approvals (strictly DEMO_MANUAL, immutable audit history)
CREATE TABLE IF NOT EXISTS demo_order_payment_approvals (
    id                      UUID        PRIMARY KEY DEFAULT uuid_generate_v4(),
    order_id                UUID        NOT NULL REFERENCES buyer_orders(id) ON DELETE RESTRICT,
    approval_mode           VARCHAR(32) NOT NULL,
    is_demo                 BOOLEAN     NOT NULL DEFAULT true,
    status                  VARCHAR(24) NOT NULL DEFAULT 'APPROVED',
    previous_payment_status VARCHAR(24) NOT NULL,
    approved_by_admin_id    UUID        NOT NULL REFERENCES admin_accounts(id) ON DELETE RESTRICT,
    reason                  TEXT        NOT NULL,
    approved_at             TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    metadata                JSONB       NOT NULL DEFAULT '{}'::jsonb,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_demo_order_payment_approvals_order UNIQUE (order_id),
    CONSTRAINT chk_demo_payment_approval_mode CHECK (approval_mode IN ('DEMO_MANUAL')),
    CONSTRAINT chk_demo_payment_approval_is_demo CHECK (is_demo = true),
    CONSTRAINT chk_demo_payment_approval_status CHECK (status IN ('APPROVED')),
    CONSTRAINT chk_demo_payment_approval_reason CHECK (
        char_length(btrim(reason)) >= 3 AND char_length(btrim(reason)) <= 500
    )
);

CREATE INDEX IF NOT EXISTS idx_demo_order_payment_approvals_admin
    ON demo_order_payment_approvals (approved_by_admin_id, approved_at DESC);

CREATE OR REPLACE FUNCTION guard_demo_order_payment_approvals_immutable()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'Demo order payment approval records are append-only and immutable.'
        USING ERRCODE = '23514';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_demo_order_payment_approvals_immutable ON demo_order_payment_approvals;
CREATE TRIGGER trg_demo_order_payment_approvals_immutable
    BEFORE UPDATE OR DELETE ON demo_order_payment_approvals
    FOR EACH ROW EXECUTE FUNCTION guard_demo_order_payment_approvals_immutable();

-- 2. Monotonic Extension of chk_buyer_orders_fulfilment_stage
DO $$
DECLARE
    req_vals TEXT[] := ARRAY[
        'PLACED',
        'AWAITING_PAYMENT',
        'PAID_AWAITING_APPROVAL',
        'DEMO_PAID_AWAITING_APPROVAL',
        'APPROVED_FOR_PACKING',
        'PACKING',
        'READY_FOR_PICKUP',
        'OUT_FOR_DELIVERY',
        'DELIVERED',
        'READY_FOR_COLLECTION',
        'COLLECTED',
        'REJECTED',
        'CANCELLED',
        'EXPIRED'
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
        WHERE c.conrelid = 'buyer_orders'::regclass
          AND c.contype = 'c'
          AND (
              c.conname = 'chk_buyer_orders_fulfilment_stage'
              OR (
                  pg_get_constraintdef(c.oid) LIKE '%fulfilment_stage%'
                  AND pg_get_constraintdef(c.oid) LIKE '%PLACED%'
              )
          )
    ) INTO existing_vals;

    SELECT COUNT(*) INTO missing_cnt
    FROM unnest(req_vals) AS r(v)
    WHERE NOT (r.v = ANY(COALESCE(existing_vals, ARRAY[]::text[])));

    SELECT COUNT(*) INTO unnamed_cnt
    FROM pg_constraint c
    WHERE c.conrelid = 'buyer_orders'::regclass
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) LIKE '%fulfilment_stage%'
      AND pg_get_constraintdef(c.oid) LIKE '%PLACED%'
      AND c.conname <> 'chk_buyer_orders_fulfilment_stage';

    IF missing_cnt > 0 OR unnamed_cnt > 0 OR NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'buyer_orders'::regclass
          AND conname = 'chk_buyer_orders_fulfilment_stage'
    ) THEN
        SELECT ARRAY(
            SELECT DISTINCT val
            FROM unnest(COALESCE(existing_vals, ARRAY[]::text[]) || req_vals) AS t(val)
            ORDER BY val
        ) INTO merged_vals;

        FOR drop_row IN
            SELECT c.conname
            FROM pg_constraint c
            WHERE c.conrelid = 'buyer_orders'::regclass
              AND c.contype = 'c'
              AND (
                  c.conname = 'chk_buyer_orders_fulfilment_stage'
                  OR (
                      pg_get_constraintdef(c.oid) LIKE '%fulfilment_stage%'
                      AND pg_get_constraintdef(c.oid) LIKE '%PLACED%'
                  )
              )
        LOOP
            EXECUTE format('ALTER TABLE buyer_orders DROP CONSTRAINT %I', drop_row.conname);
        END LOOP;

        SELECT string_agg(quote_literal(v), ', ') INTO list_sql FROM unnest(merged_vals) AS v;
        EXECUTE format(
            'ALTER TABLE buyer_orders ADD CONSTRAINT chk_buyer_orders_fulfilment_stage CHECK (fulfilment_stage IN (%s))',
            list_sql
        );
    END IF;
END $$;

-- 3. Monotonic Extension of chk_owner_notification_event_type (add DEMO_PAYMENT_APPROVED)
DO $$
DECLARE
    req_vals TEXT[] := ARRAY[
        'ONBOARDING_APPROVED',
        'ONBOARDING_MORE_INFO_REQUIRED',
        'ONBOARDING_REJECTED',
        'COMPLIANCE_WARNING_ISSUED',
        'COMPLIANCE_WARNING_RESPONSE_SUBMITTED',
        'COMPLIANCE_WARNING_RESOLVED',
        'COMPLIANCE_WARNING_ESCALATED',
        'COMPLIANCE_STORE_SUSPENDED',
        'COMPLIANCE_SUSPENSION_RESPONSE_SUBMITTED',
        'COMPLIANCE_STORE_REACTIVATED',
        'ORDER_PLACED',
        'ORDER_ACCEPTED',
        'ORDER_REJECTED',
        'ORDER_CANCELLED',
        'ORDER_PAYMENT_CAPTURED',
        'ORDER_PAYMENT_FAILED',
        'ORDER_PAYMENT_REMINDER',
        'ORDER_PAYMENT_EXPIRED',
        'DEMO_PAYMENT_APPROVED',
        'ORDER_FULFILMENT_APPROVED',
        'ORDER_FULFILMENT_REJECTED',
        'ORDER_PACKING_STARTED',
        'PICKUP_READY_FOR_COLLECTION',
        'PICKUP_COLLECTED',
        'DELIVERY_READY_FOR_PICKUP',
        'DELIVERY_PARTNER_ASSIGNED',
        'DELIVERY_PICKED_UP',
        'DELIVERY_OUT_FOR_DELIVERY',
        'DELIVERY_DELIVERED',
        'DELIVERY_EXCEPTION',
        'DELIVERY_EXCEPTION_RESOLVED',
        'DELIVERY_CANCELLED',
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
