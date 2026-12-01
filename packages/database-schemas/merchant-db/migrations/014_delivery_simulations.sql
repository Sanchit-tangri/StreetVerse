-- =========================================================
-- Phase 2.4C: Simulated Third-Party Delivery Experience
--
-- INTERNAL DEMONSTRATION ONLY.
-- No external courier provider is contacted, no real rider is assigned,
-- no real delivery booking/payment occurs, and no GPS/ETA is produced.
-- Every row is explicitly flagged as a simulation.
-- =========================================================

-- Deterministic, collision-free demo partner references (SV-DEMO-0001, ...).
CREATE SEQUENCE IF NOT EXISTS delivery_simulation_reference_seq
    START WITH 1
    INCREMENT BY 1;

CREATE TABLE IF NOT EXISTS delivery_simulations (
    id                       UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    order_id                 UUID         NOT NULL,
    store_id                 UUID         NOT NULL,
    buyer_id                 UUID         NOT NULL,
    partner_name             VARCHAR(120) NOT NULL DEFAULT 'StreetVerse Demo Logistics',
    partner_reference        VARCHAR(40)  NOT NULL,
    service_type             VARCHAR(40)  NOT NULL DEFAULT 'LOCAL_DELIVERY',
    assignment_type          VARCHAR(20)  NOT NULL DEFAULT 'SIMULATED'
                             CHECK (assignment_type IN ('SIMULATED')),
    status                   VARCHAR(32)  NOT NULL DEFAULT 'PARTNER_ASSIGNED'
                             CHECK (status IN (
                                 'PARTNER_ASSIGNED',
                                 'PICKED_UP',
                                 'OUT_FOR_DELIVERY',
                                 'DELIVERED',
                                 'DELIVERY_EXCEPTION',
                                 'CANCELLED'
                             )),
    is_simulation            BOOLEAN      NOT NULL DEFAULT true,
    exception_code           VARCHAR(40)  NULL,
    exception_reason         TEXT         NULL,
    exception_previous_status VARCHAR(32) NULL
                             CHECK (exception_previous_status IS NULL OR exception_previous_status IN (
                                 'PARTNER_ASSIGNED',
                                 'PICKED_UP',
                                 'OUT_FOR_DELIVERY'
                             )),
    ready_for_pickup_at      TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    partner_assigned_at      TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    picked_up_at             TIMESTAMPTZ  NULL,
    out_for_delivery_at      TIMESTAMPTZ  NULL,
    delivered_at             TIMESTAMPTZ  NULL,
    exception_at             TIMESTAMPTZ  NULL,
    exception_resolved_at    TIMESTAMPTZ  NULL,
    cancelled_at             TIMESTAMPTZ  NULL,
    created_at               TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at               TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_delivery_simulation_order_store FOREIGN KEY (order_id, store_id)
        REFERENCES buyer_orders(id, store_id) ON DELETE RESTRICT,
    CONSTRAINT chk_delivery_simulation_partner_reference CHECK (
        partner_reference ~ '^SV-DEMO-[0-9]{4,}$'
    ),
    CONSTRAINT uq_delivery_simulation_partner_reference UNIQUE (partner_reference),
    CONSTRAINT uq_delivery_simulation_order UNIQUE (order_id)
);

-- Normalize legacy constraint names on upgrades created prior to Phase 2.7
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'delivery_simulations'::regclass
          AND conname = 'chk_delivery_simulation_reference_unique'
    ) AND NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'delivery_simulations'::regclass
          AND conname = 'uq_delivery_simulation_partner_reference'
    ) THEN
        ALTER TABLE delivery_simulations
            RENAME CONSTRAINT chk_delivery_simulation_reference_unique
            TO uq_delivery_simulation_partner_reference;
    END IF;

    IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'delivery_simulations'::regclass
          AND conname = 'chk_delivery_simulation_one_per_order'
    ) AND NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'delivery_simulations'::regclass
          AND conname = 'uq_delivery_simulation_order'
    ) THEN
        ALTER TABLE delivery_simulations
            RENAME CONSTRAINT chk_delivery_simulation_one_per_order
            TO uq_delivery_simulation_order;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_delivery_simulations_status_updated
    ON delivery_simulations (status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_delivery_simulations_store_created
    ON delivery_simulations (store_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_delivery_simulations_created
    ON delivery_simulations (created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS delivery_simulation_events (
    id                     UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    delivery_simulation_id UUID         NOT NULL REFERENCES delivery_simulations(id) ON DELETE RESTRICT,
    event_sequence         INT          NOT NULL CHECK (event_sequence >= 1),
    previous_status        VARCHAR(32)  NULL CHECK (previous_status IS NULL OR previous_status IN (
                               'READY_FOR_PICKUP',
                               'PARTNER_ASSIGNED',
                               'PICKED_UP',
                               'OUT_FOR_DELIVERY',
                               'DELIVERED',
                               'DELIVERY_EXCEPTION',
                               'CANCELLED'
                           )),
    new_status             VARCHAR(32)  NOT NULL CHECK (new_status IN (
                               'READY_FOR_PICKUP',
                               'PARTNER_ASSIGNED',
                               'PICKED_UP',
                               'OUT_FOR_DELIVERY',
                               'DELIVERED',
                               'DELIVERY_EXCEPTION',
                               'CANCELLED'
                           )),
    actor_type             VARCHAR(20)  NOT NULL CHECK (actor_type IN ('SYSTEM', 'SELLER', 'ADMIN')),
    actor_reference        UUID         NULL,
    reason                 TEXT         NULL,
    metadata               JSONB        NOT NULL DEFAULT '{}'::jsonb,
    created_at             TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE delivery_simulation_events
    ADD COLUMN IF NOT EXISTS event_sequence INT;

WITH ranked AS (
    SELECT id, ROW_NUMBER() OVER (
        PARTITION BY delivery_simulation_id
        ORDER BY created_at ASC, id ASC
    ) AS rn
    FROM delivery_simulation_events
    WHERE event_sequence IS NULL
)
UPDATE delivery_simulation_events e
SET event_sequence = ranked.rn
FROM ranked
WHERE e.id = ranked.id;

ALTER TABLE delivery_simulation_events
    ALTER COLUMN event_sequence SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_delivery_simulation_event_sequence
    ON delivery_simulation_events (delivery_simulation_id, event_sequence);

CREATE INDEX IF NOT EXISTS idx_delivery_simulation_events_timeline
    ON delivery_simulation_events (delivery_simulation_id, event_sequence ASC);

CREATE OR REPLACE FUNCTION guard_delivery_simulation_event_mutation()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Delivery simulation event history is immutable and cannot be deleted.'
            USING ERRCODE = '23514';
    END IF;

    RAISE EXCEPTION 'Delivery simulation event history is immutable and cannot be modified.'
        USING ERRCODE = '23514';

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_delivery_simulation_event_immutable ON delivery_simulation_events;
CREATE TRIGGER trg_delivery_simulation_event_immutable
    BEFORE UPDATE OR DELETE ON delivery_simulation_events
    FOR EACH ROW EXECUTE FUNCTION guard_delivery_simulation_event_mutation();

-- =========================================================
-- Notification outbox event types for the delivery simulation.
-- Monotonic union preserves all earlier/future approved event types.
-- =========================================================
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
