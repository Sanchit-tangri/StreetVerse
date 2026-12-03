-- ============================================================================
-- StreetVerse Phase 2.14 Migration (019):
-- Admin Demo Operations Ledger (`demo_order_payment_events`) &
-- Global Catalogue HTTPS Image URLs (`catalogue_products.image_url`)
--
-- Scope & Invariants:
--   - Adds optional HTTPS-only `image_url TEXT NULL` column and check constraint
--     `chk_catalogue_products_image_url_https` on `catalogue_products`.
--   - Creates append-only immutable table `demo_order_payment_events` to track
--     Demo Cash Collected, Demo UPI Confirmed, Demo Payment Rejected, and
--     Demo Payment Reversed actions with amount, method, timestamp, admin actor,
--     and audit reason — completely separate from real Razorpay tables and
--     leaving `buyer_orders.payment_status` untouched.
--   - Backfills existing rows from `demo_order_payment_approvals` idempotently.
--   - Monotonically extends `chk_owner_notification_event_type` with
--     `'DEMO_CASH_COLLECTED'`, `'DEMO_PAYMENT_REJECTED'`, `'DEMO_PAYMENT_REVERSED'`.
-- ============================================================================

-- 1. Global Catalogue Product HTTPS Image URL
ALTER TABLE catalogue_products
    ADD COLUMN IF NOT EXISTS image_url TEXT NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conrelid = 'catalogue_products'::regclass
          AND conname = 'chk_catalogue_products_image_url_https'
    ) THEN
        ALTER TABLE catalogue_products
            ADD CONSTRAINT chk_catalogue_products_image_url_https CHECK (
                image_url IS NULL OR (
                    char_length(btrim(image_url)) >= 10
                    AND char_length(image_url) <= 1000
                    AND image_url ~* '^https://[^[:space:]]+$'
                )
            );
    END IF;
END $$;

-- 2. Append-Only Immutable Demo Payment Event Log
CREATE TABLE IF NOT EXISTS demo_order_payment_events (
    id                    UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    order_id              UUID         NOT NULL REFERENCES buyer_orders(id) ON DELETE RESTRICT,
    event_type            VARCHAR(32)  NOT NULL,
    demo_payment_method   VARCHAR(16)  NOT NULL,
    amount_minor          INT          NOT NULL CHECK (amount_minor >= 0),
    currency              VARCHAR(8)   NOT NULL DEFAULT 'INR',
    previous_demo_status  VARCHAR(32)  NOT NULL,
    new_demo_status       VARCHAR(32)  NOT NULL,
    is_demo               BOOLEAN      NOT NULL DEFAULT true,
    recorded_by_admin_id  UUID         NOT NULL REFERENCES admin_accounts(id) ON DELETE RESTRICT,
    reason                TEXT         NOT NULL,
    metadata              JSONB        NOT NULL DEFAULT '{}'::jsonb,
    created_at            TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_demo_order_payment_events_type CHECK (
        event_type IN (
            'DEMO_CASH_COLLECTED',
            'DEMO_UPI_CONFIRMED',
            'DEMO_PAYMENT_REJECTED',
            'DEMO_PAYMENT_REVERSED'
        )
    ),
    CONSTRAINT chk_demo_order_payment_events_method CHECK (
        demo_payment_method IN ('DEMO_CASH', 'DEMO_UPI')
    ),
    CONSTRAINT chk_demo_order_payment_events_new_status CHECK (
        new_demo_status IN (
            'DEMO_CASH_COLLECTED',
            'DEMO_UPI_CONFIRMED',
            'DEMO_PAYMENT_REJECTED',
            'DEMO_PAYMENT_REVERSED'
        )
    ),
    CONSTRAINT chk_demo_order_payment_events_is_demo CHECK (is_demo = true),
    CONSTRAINT chk_demo_order_payment_events_reason CHECK (
        char_length(btrim(reason)) >= 3 AND char_length(btrim(reason)) <= 500
    )
);

CREATE INDEX IF NOT EXISTS idx_demo_order_payment_events_order
    ON demo_order_payment_events (order_id, created_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_demo_order_payment_events_admin
    ON demo_order_payment_events (recorded_by_admin_id, created_at DESC);

CREATE OR REPLACE FUNCTION guard_demo_order_payment_events_immutable()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'Demo order payment event ledger records are append-only and immutable.'
        USING ERRCODE = '23514';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_demo_order_payment_events_immutable ON demo_order_payment_events;
CREATE TRIGGER trg_demo_order_payment_events_immutable
    BEFORE UPDATE OR DELETE ON demo_order_payment_events
    FOR EACH ROW EXECUTE FUNCTION guard_demo_order_payment_events_immutable();

-- Idempotent backfill of prior Phase 2.12 demo payment approvals
INSERT INTO demo_order_payment_events (
    order_id,
    event_type,
    demo_payment_method,
    amount_minor,
    currency,
    previous_demo_status,
    new_demo_status,
    is_demo,
    recorded_by_admin_id,
    reason,
    metadata,
    created_at
)
SELECT
    a.order_id,
    'DEMO_UPI_CONFIRMED',
    'DEMO_UPI',
    COALESCE(bo.total_minor, 0),
    'INR',
    'AWAITING_PAYMENT',
    'DEMO_UPI_CONFIRMED',
    true,
    a.approved_by_admin_id,
    a.reason,
    COALESCE(a.metadata, '{}'::jsonb) || jsonb_build_object('backfilledFromApprovalId', a.id),
    a.approved_at
FROM demo_order_payment_approvals a
JOIN buyer_orders bo ON bo.id = a.order_id
WHERE NOT EXISTS (
    SELECT 1
    FROM demo_order_payment_events e
    WHERE e.order_id = a.order_id
);

-- 3. Monotonic Extension of chk_owner_notification_event_type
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
        'DEMO_CASH_COLLECTED',
        'DEMO_PAYMENT_REJECTED',
        'DEMO_PAYMENT_REVERSED',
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
