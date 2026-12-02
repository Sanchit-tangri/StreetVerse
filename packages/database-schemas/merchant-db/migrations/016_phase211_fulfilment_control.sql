-- ============================================================================
-- StreetVerse Phase 2.11 Migration (016):
-- Order Approval, Payment Gate, Fulfilment Control & Three Delivery Options
--
-- Scope & Invariants:
--   - Extends `buyer_orders` with authoritative `fulfilment_option`
--     ('PRIORITY_DELIVERY' | 'ECO_DELIVERY' | 'STORE_PICKUP'), Admin
--     `fulfilment_approval_status`, granular `fulfilment_stage`, payment expiry
--     deadline & durable lease columns, packing/collection timestamps, and
--     terminal `'EXPIRED'` status.
--   - Adds Admin-configured demo pricing (`demo_fulfilment_pricing`) defaulting
--     strictly to `UNCONFIGURED` (`NULL`) plus immutable pricing audit history
--     (`demo_fulfilment_pricing_audit`).
--   - Adds append-only `order_fulfilment_audit`, idempotent unpaid expiry ledger
--     (`buyer_unpaid_expiry_events`), and configurable soft unpaid policy table
--     (`buyer_unpaid_order_policies`).
--   - Preserves monotonic union semantics for `chk_owner_notification_event_type`.
-- ============================================================================

-- 1. Extend buyer_orders columns idempotently
ALTER TABLE buyer_orders
    ADD COLUMN IF NOT EXISTS fulfilment_option VARCHAR(24) NOT NULL DEFAULT 'PRIORITY_DELIVERY',
    ADD COLUMN IF NOT EXISTS fulfilment_approval_status VARCHAR(24) NOT NULL DEFAULT 'NOT_APPLICABLE',
    ADD COLUMN IF NOT EXISTS fulfilment_stage VARCHAR(32) NOT NULL DEFAULT 'PLACED',
    ADD COLUMN IF NOT EXISTS payment_due_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS payment_reminder_sent_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS payment_expired_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS expiry_locked_by VARCHAR(120) NULL,
    ADD COLUMN IF NOT EXISTS expiry_lease_expires_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS packing_started_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS packing_started_by UUID NULL REFERENCES seller_accounts(id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS ready_for_collection_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS collected_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS collected_confirmed_by UUID NULL REFERENCES seller_accounts(id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS fulfilment_approved_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS fulfilment_approved_by UUID NULL REFERENCES admin_accounts(id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS fulfilment_rejected_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS fulfilment_rejected_by UUID NULL REFERENCES admin_accounts(id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS fulfilment_rejection_reason TEXT NULL,
    ADD COLUMN IF NOT EXISTS late_capture_reconciliation_required BOOLEAN NOT NULL DEFAULT false;

-- Monotonically replace inline or named status constraint on buyer_orders to add 'EXPIRED'
DO $$
DECLARE
    req_vals TEXT[] := ARRAY['PENDING', 'ACCEPTED', 'REJECTED', 'CANCELLED', 'EXPIRED'];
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
              c.conname = 'chk_buyer_orders_status'
              OR (
                  pg_get_constraintdef(c.oid) LIKE '%status%'
                  AND pg_get_constraintdef(c.oid) LIKE '%PENDING%'
                  AND pg_get_constraintdef(c.oid) LIKE '%ACCEPTED%'
                  AND pg_get_constraintdef(c.oid) NOT LIKE '%payment_status%'
                  AND pg_get_constraintdef(c.oid) NOT LIKE '%delivery_fee_status%'
                  AND pg_get_constraintdef(c.oid) NOT LIKE '%fulfilment%'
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
      AND pg_get_constraintdef(c.oid) LIKE '%status%'
      AND pg_get_constraintdef(c.oid) LIKE '%PENDING%'
      AND pg_get_constraintdef(c.oid) LIKE '%ACCEPTED%'
      AND pg_get_constraintdef(c.oid) NOT LIKE '%payment_status%'
      AND pg_get_constraintdef(c.oid) NOT LIKE '%delivery_fee_status%'
      AND pg_get_constraintdef(c.oid) NOT LIKE '%fulfilment%'
      AND c.conname <> 'chk_buyer_orders_status';

    IF missing_cnt > 0 OR unnamed_cnt > 0 OR NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'buyer_orders'::regclass
          AND conname = 'chk_buyer_orders_status'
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
                  c.conname = 'chk_buyer_orders_status'
                  OR (
                      pg_get_constraintdef(c.oid) LIKE '%status%'
                      AND pg_get_constraintdef(c.oid) LIKE '%PENDING%'
                      AND pg_get_constraintdef(c.oid) LIKE '%ACCEPTED%'
                      AND pg_get_constraintdef(c.oid) NOT LIKE '%payment_status%'
                      AND pg_get_constraintdef(c.oid) NOT LIKE '%delivery_fee_status%'
                      AND pg_get_constraintdef(c.oid) NOT LIKE '%fulfilment%'
                  )
              )
        LOOP
            EXECUTE format('ALTER TABLE buyer_orders DROP CONSTRAINT %I', drop_row.conname);
        END LOOP;

        SELECT string_agg(quote_literal(v), ', ') INTO list_sql FROM unnest(merged_vals) AS v;
        EXECUTE format(
            'ALTER TABLE buyer_orders ADD CONSTRAINT chk_buyer_orders_status CHECK (status IN (%s))',
            list_sql
        );
    END IF;
END $$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'buyer_orders'::regclass
          AND conname = 'chk_buyer_orders_fulfilment_option'
    ) THEN
        ALTER TABLE buyer_orders
            ADD CONSTRAINT chk_buyer_orders_fulfilment_option
            CHECK (fulfilment_option IN ('PRIORITY_DELIVERY', 'ECO_DELIVERY', 'STORE_PICKUP'));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'buyer_orders'::regclass
          AND conname = 'chk_buyer_orders_fulfilment_approval_status'
    ) THEN
        ALTER TABLE buyer_orders
            ADD CONSTRAINT chk_buyer_orders_fulfilment_approval_status
            CHECK (fulfilment_approval_status IN ('NOT_APPLICABLE', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED'));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'buyer_orders'::regclass
          AND conname = 'chk_buyer_orders_fulfilment_stage'
    ) THEN
        ALTER TABLE buyer_orders
            ADD CONSTRAINT chk_buyer_orders_fulfilment_stage
            CHECK (fulfilment_stage IN (
                'PLACED',
                'AWAITING_PAYMENT',
                'PAID_AWAITING_APPROVAL',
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
            ));
    END IF;
END $$;

-- Idempotent state alignment for pre-016 historical rows
UPDATE buyer_orders
SET fulfilment_stage = CASE
        WHEN status = 'REJECTED' THEN 'REJECTED'
        WHEN status = 'CANCELLED' THEN 'CANCELLED'
        WHEN status = 'EXPIRED' THEN 'EXPIRED'
        WHEN status = 'ACCEPTED' AND payment_status = 'COMPLETED' AND fulfilment_approval_status = 'NOT_APPLICABLE' THEN 'PAID_AWAITING_APPROVAL'
        WHEN status = 'ACCEPTED' THEN 'AWAITING_PAYMENT'
        ELSE fulfilment_stage
    END,
    fulfilment_approval_status = CASE
        WHEN status = 'ACCEPTED' AND payment_status = 'COMPLETED' AND fulfilment_approval_status = 'NOT_APPLICABLE' THEN 'PENDING_APPROVAL'
        ELSE fulfilment_approval_status
    END
WHERE (status IN ('REJECTED', 'CANCELLED', 'EXPIRED') AND fulfilment_stage = 'PLACED')
   OR (status = 'ACCEPTED' AND fulfilment_stage = 'PLACED');

CREATE INDEX IF NOT EXISTS idx_buyer_orders_payment_expiry
    ON buyer_orders (status, payment_method, payment_status, payment_due_at)
    WHERE status = 'ACCEPTED' AND payment_method = 'UPI' AND payment_status = 'PENDING' AND payment_due_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_buyer_orders_fulfilment_approval
    ON buyer_orders (fulfilment_approval_status, payment_status, placed_at ASC);

CREATE INDEX IF NOT EXISTS idx_buyer_orders_fulfilment_option_stage
    ON buyer_orders (fulfilment_option, fulfilment_stage, updated_at DESC);

-- 2. Admin-configured Demo Delivery Pricing (strictly UNCONFIGURED by default)
CREATE TABLE IF NOT EXISTS demo_fulfilment_pricing (
    fulfilment_option   VARCHAR(24) PRIMARY KEY,
    fee_status          VARCHAR(24) NOT NULL DEFAULT 'UNCONFIGURED',
    fee_minor           INT         NULL,
    updated_by_admin_id UUID        NULL REFERENCES admin_accounts(id) ON DELETE RESTRICT,
    note                TEXT        NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_demo_fulfilment_pricing_option
        CHECK (fulfilment_option IN ('PRIORITY_DELIVERY', 'ECO_DELIVERY', 'STORE_PICKUP')),
    CONSTRAINT chk_demo_fulfilment_pricing_fee_status
        CHECK (fee_status IN ('UNCONFIGURED', 'CONFIGURED')),
    CONSTRAINT chk_demo_fulfilment_pricing_fee_minor
        CHECK (fee_minor IS NULL OR fee_minor >= 0),
    CONSTRAINT chk_demo_fulfilment_pricing_consistency CHECK (
        (fee_status = 'UNCONFIGURED' AND fee_minor IS NULL)
        OR (fee_status = 'CONFIGURED' AND fee_minor IS NOT NULL)
    )
);

INSERT INTO demo_fulfilment_pricing (fulfilment_option, fee_status, fee_minor, note)
VALUES
    ('PRIORITY_DELIVERY', 'UNCONFIGURED', NULL, 'Awaiting explicit demo configuration by Admin.'),
    ('ECO_DELIVERY', 'UNCONFIGURED', NULL, 'Awaiting explicit demo configuration by Admin.'),
    ('STORE_PICKUP', 'UNCONFIGURED', NULL, 'Awaiting explicit demo configuration by Admin.')
ON CONFLICT (fulfilment_option) DO NOTHING;

-- 3. Immutable Audit Log for Demo Delivery Pricing Changes
CREATE TABLE IF NOT EXISTS demo_fulfilment_pricing_audit (
    id                  UUID        PRIMARY KEY DEFAULT uuid_generate_v4(),
    fulfilment_option   VARCHAR(24) NOT NULL REFERENCES demo_fulfilment_pricing(fulfilment_option) ON DELETE RESTRICT,
    previous_fee_status VARCHAR(24) NOT NULL,
    previous_fee_minor  INT         NULL,
    new_fee_status      VARCHAR(24) NOT NULL,
    new_fee_minor       INT         NULL,
    changed_by_admin_id UUID        NOT NULL REFERENCES admin_accounts(id) ON DELETE RESTRICT,
    reason              TEXT        NULL,
    changed_at          TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_demo_pricing_audit_new_status
        CHECK (new_fee_status IN ('UNCONFIGURED', 'CONFIGURED')),
    CONSTRAINT chk_demo_pricing_audit_new_fee_minor
        CHECK (new_fee_minor IS NULL OR new_fee_minor >= 0)
);

CREATE INDEX IF NOT EXISTS idx_demo_fulfilment_pricing_audit_option
    ON demo_fulfilment_pricing_audit (fulfilment_option, changed_at DESC, id DESC);

CREATE OR REPLACE FUNCTION guard_demo_fulfilment_pricing_audit_immutable()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'Demo fulfilment pricing audit log is append-only and immutable.'
        USING ERRCODE = '23514';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_demo_fulfilment_pricing_audit_immutable ON demo_fulfilment_pricing_audit;
CREATE TRIGGER trg_demo_fulfilment_pricing_audit_immutable
    BEFORE UPDATE OR DELETE ON demo_fulfilment_pricing_audit
    FOR EACH ROW EXECUTE FUNCTION guard_demo_fulfilment_pricing_audit_immutable();

-- 4. Immutable Order Fulfilment & Approval Audit Log
CREATE TABLE IF NOT EXISTS order_fulfilment_audit (
    id                       UUID        PRIMARY KEY DEFAULT uuid_generate_v4(),
    order_id                 UUID        NOT NULL REFERENCES buyer_orders(id) ON DELETE RESTRICT,
    action                   VARCHAR(40) NOT NULL,
    previous_stage           VARCHAR(32) NULL,
    new_stage                VARCHAR(32) NOT NULL,
    previous_approval_status VARCHAR(24) NULL,
    new_approval_status      VARCHAR(24) NULL,
    actor_type               VARCHAR(16) NOT NULL,
    actor_id                 UUID        NULL,
    reason                   TEXT        NULL,
    metadata                 JSONB       NOT NULL DEFAULT '{}'::jsonb,
    created_at               TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_order_fulfilment_audit_actor_type
        CHECK (actor_type IN ('ADMIN', 'SELLER', 'BUYER', 'SYSTEM'))
);

CREATE INDEX IF NOT EXISTS idx_order_fulfilment_audit_order
    ON order_fulfilment_audit (order_id, created_at ASC, id ASC);

CREATE OR REPLACE FUNCTION guard_order_fulfilment_audit_immutable()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'Order fulfilment audit records are append-only and immutable.'
        USING ERRCODE = '23514';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_order_fulfilment_audit_immutable ON order_fulfilment_audit;
CREATE TRIGGER trg_order_fulfilment_audit_immutable
    BEFORE UPDATE OR DELETE ON order_fulfilment_audit
    FOR EACH ROW EXECUTE FUNCTION guard_order_fulfilment_audit_immutable();

-- 5. Unpaid Order Expiry Ledger (at most once per order) & Buyer Soft Policy
CREATE TABLE IF NOT EXISTS buyer_unpaid_expiry_events (
    id                                   UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    order_id                             UUID         NOT NULL REFERENCES buyer_orders(id) ON DELETE RESTRICT,
    buyer_id                             UUID         NOT NULL,
    store_id                             UUID         NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    payment_due_at                       TIMESTAMPTZ  NOT NULL,
    expired_at                           TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    reservation_released                 BOOLEAN      NOT NULL DEFAULT true,
    late_capture_reconciliation_required BOOLEAN      NOT NULL DEFAULT false,
    worker_id                            VARCHAR(120) NULL,
    metadata                             JSONB        NOT NULL DEFAULT '{}'::jsonb,
    CONSTRAINT uq_buyer_unpaid_expiry_order UNIQUE (order_id)
);

CREATE INDEX IF NOT EXISTS idx_buyer_unpaid_expiry_buyer
    ON buyer_unpaid_expiry_events (buyer_id, expired_at DESC);

CREATE INDEX IF NOT EXISTS idx_buyer_unpaid_expiry_expired
    ON buyer_unpaid_expiry_events (expired_at DESC);

CREATE TABLE IF NOT EXISTS buyer_unpaid_order_policies (
    buyer_id                       UUID        PRIMARY KEY,
    expired_unpaid_count           INT         NOT NULL DEFAULT 0,
    last_expired_at                TIMESTAMPTZ NULL,
    soft_restricted                BOOLEAN     NOT NULL DEFAULT false,
    restriction_reason             TEXT        NULL,
    restriction_updated_by_admin_id UUID       NULL REFERENCES admin_accounts(id) ON DELETE RESTRICT,
    restriction_updated_at         TIMESTAMPTZ NULL,
    updated_at                     TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_buyer_unpaid_policy_count_nonneg CHECK (expired_unpaid_count >= 0)
);

-- 6. Monotonic Notification Outbox Event Type Extension (Phase 2.11 events)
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
