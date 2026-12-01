-- ========================================================
-- Phase 2.3A: Cart, Checkout, Orders & Atomic Inventory Reservation (Migration 011)
-- ========================================================
-- Design invariants:
--   - All cart/order/reservation tables live strictly in Merchant DB.
--   - Buyer identity & delivery address are snapshot-copied into orders;
--     Customer DB is never joined or coupled via cross-DB FKs.
--   - A buyer may hold at most ONE active cart at a time, strictly bound
--     to a single merchant store (`uq_buyer_carts_one_active_per_buyer`).
--   - Adding/updating cart items NEVER reserves inventory.
--   - Order placement validates store + listing + price + stock inside ONE
--     PostgreSQL transaction (Merchant DB) using deterministic UUID lock order,
--     inserts order + immutable item snapshots + reservation + ledger event,
--     increments `store_listing_inventory.reserved_quantity`, marks cart
--     CHECKED_OUT, and queues an `owner_notification_events` outbox record.
--   - Delivery fee is not configured in Phase 2.3A (`delivery_fee_status = 'UNCONFIGURED'`).
--   - `reservation_events` is append-only and protected by an immutability trigger.

-- =========================================================
-- 27. Buyer Carts (single active cart per buyer across stores)
-- =========================================================
CREATE TABLE IF NOT EXISTS buyer_carts (
    id              UUID        PRIMARY KEY DEFAULT uuid_generate_v4(),
    buyer_id        UUID        NOT NULL,
    store_id        UUID        NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    status          VARCHAR(16) NOT NULL DEFAULT 'ACTIVE'
                    CHECK (status IN ('ACTIVE', 'CHECKED_OUT', 'ABANDONED')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

DROP INDEX IF EXISTS uq_buyer_carts_active_per_store;
CREATE UNIQUE INDEX IF NOT EXISTS uq_buyer_carts_one_active_per_buyer
    ON buyer_carts (buyer_id)
    WHERE status = 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_buyer_carts_buyer_status
    ON buyer_carts (buyer_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_buyer_carts_store_status
    ON buyer_carts (store_id, status, updated_at DESC);

-- =========================================================
-- 28. Cart Items
-- =========================================================
CREATE TABLE IF NOT EXISTS buyer_cart_items (
    id              UUID        PRIMARY KEY DEFAULT uuid_generate_v4(),
    cart_id         UUID        NOT NULL REFERENCES buyer_carts(id) ON DELETE CASCADE,
    listing_id      UUID        NOT NULL REFERENCES store_product_listings(id) ON DELETE RESTRICT,
    quantity        INT         NOT NULL CHECK (quantity > 0),
    price_minor     INT         NOT NULL CHECK (price_minor >= 0),
    snapshot        JSONB       NOT NULL DEFAULT '{}'::jsonb,
    added_at        TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_cart_item_listing UNIQUE (cart_id, listing_id)
);

CREATE INDEX IF NOT EXISTS idx_buyer_cart_items_cart
    ON buyer_cart_items (cart_id);

-- =========================================================
-- 29. Buyer Orders
-- =========================================================
CREATE TABLE IF NOT EXISTS buyer_orders (
    id                             UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    buyer_id                       UUID         NOT NULL,
    store_id                       UUID         NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    buyer_snapshot                 JSONB        NOT NULL DEFAULT '{}'::jsonb,
    address_snapshot               JSONB        NOT NULL DEFAULT '{}'::jsonb,
    payment_method                 VARCHAR(8)   NOT NULL CHECK (payment_method IN ('UPI', 'COD')),
    payment_status                 VARCHAR(16)  NOT NULL DEFAULT 'PENDING'
                                   CHECK (payment_status IN ('PENDING', 'COMPLETED', 'FAILED')),
    status                         VARCHAR(16)  NOT NULL DEFAULT 'PENDING'
                                   CHECK (status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'CANCELLED')),
    subtotal_minor                 INT          NOT NULL DEFAULT 0 CHECK (subtotal_minor >= 0),
    delivery_fee_status            VARCHAR(24)  NOT NULL DEFAULT 'UNCONFIGURED'
                                   CHECK (delivery_fee_status IN ('UNCONFIGURED', 'CONFIGURED')),
    delivery_fee_minor             INT          NULL CHECK (delivery_fee_minor IS NULL OR delivery_fee_minor >= 0),
    total_minor                    INT          NOT NULL CHECK (total_minor >= 0),
    rejection_reason               TEXT         NULL,
    accepted_by_seller_account_id  UUID         NULL REFERENCES seller_accounts(id) ON DELETE RESTRICT,
    accepted_at                    TIMESTAMPTZ  NULL,
    rejected_by_seller_account_id  UUID         NULL REFERENCES seller_accounts(id) ON DELETE RESTRICT,
    rejected_at                    TIMESTAMPTZ  NULL,
    cancelled_at                   TIMESTAMPTZ  NULL,
    idempotency_key                VARCHAR(128) NULL CHECK (idempotency_key IS NULL OR char_length(btrim(idempotency_key)) >= 1),
    placed_at                      TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at                     TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_buyer_orders_id_store UNIQUE (id, store_id),
    CONSTRAINT chk_buyer_orders_total_math CHECK (
        total_minor = subtotal_minor + COALESCE(delivery_fee_minor, 0)
    ),
    CONSTRAINT chk_buyer_orders_delivery_fee_consistency CHECK (
        (delivery_fee_status = 'UNCONFIGURED' AND delivery_fee_minor IS NULL)
        OR (delivery_fee_status = 'CONFIGURED' AND delivery_fee_minor IS NOT NULL)
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_buyer_orders_buyer_idempotency
    ON buyer_orders (buyer_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_buyer_orders_buyer_status
    ON buyer_orders (buyer_id, status, placed_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_buyer_orders_store_status
    ON buyer_orders (store_id, status, placed_at DESC, id DESC);

-- =========================================================
-- 30. Order Items (immutable line-item snapshots at placement)
-- =========================================================
CREATE TABLE IF NOT EXISTS buyer_order_items (
    id               UUID  PRIMARY KEY DEFAULT uuid_generate_v4(),
    order_id         UUID  NOT NULL REFERENCES buyer_orders(id) ON DELETE RESTRICT,
    line_number      INT   NOT NULL CHECK (line_number >= 1),
    listing_id       UUID  NOT NULL REFERENCES store_product_listings(id) ON DELETE RESTRICT,
    quantity         INT   NOT NULL CHECK (quantity > 0),
    unit_price_minor INT   NOT NULL CHECK (unit_price_minor >= 0),
    line_total_minor INT   NOT NULL CHECK (line_total_minor >= 0),
    snapshot         JSONB NOT NULL DEFAULT '{}'::jsonb,
    CONSTRAINT uq_buyer_order_items_line UNIQUE (order_id, line_number),
    CONSTRAINT chk_buyer_order_item_total CHECK (line_total_minor = quantity * unit_price_minor)
);

CREATE INDEX IF NOT EXISTS idx_buyer_order_items_order
    ON buyer_order_items (order_id, line_number ASC);

-- =========================================================
-- 31. Order Reservations
-- =========================================================
CREATE TABLE IF NOT EXISTS order_reservations (
    id              UUID        PRIMARY KEY DEFAULT uuid_generate_v4(),
    order_id        UUID        NOT NULL,
    order_item_id   UUID        NOT NULL REFERENCES buyer_order_items(id) ON DELETE RESTRICT,
    merchant_id     UUID        NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    listing_id      UUID        NOT NULL,
    reserved_qty    INT         NOT NULL CHECK (reserved_qty > 0),
    status          VARCHAR(16) NOT NULL DEFAULT 'RESERVED'
                    CHECK (status IN ('RESERVED', 'RELEASED', 'CONSUMED')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at      TIMESTAMPTZ NULL,
    CONSTRAINT uq_order_reservation_per_item UNIQUE (order_item_id),
    CONSTRAINT fk_order_reservation_order_store FOREIGN KEY (order_id, merchant_id)
        REFERENCES buyer_orders(id, store_id) ON DELETE RESTRICT,
    CONSTRAINT fk_order_reservation_listing_store FOREIGN KEY (listing_id, merchant_id)
        REFERENCES store_product_listings(id, merchant_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_order_reservations_order
    ON order_reservations (order_id, status);

CREATE INDEX IF NOT EXISTS idx_order_reservations_listing
    ON order_reservations (merchant_id, listing_id, status);

-- =========================================================
-- 32. Reservation Events (immutable append-only audit log)
-- =========================================================
CREATE TABLE IF NOT EXISTS reservation_events (
    id              UUID        PRIMARY KEY DEFAULT uuid_generate_v4(),
    reservation_id  UUID        NOT NULL REFERENCES order_reservations(id) ON DELETE RESTRICT,
    order_id        UUID        NOT NULL REFERENCES buyer_orders(id) ON DELETE RESTRICT,
    merchant_id     UUID        NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    listing_id      UUID        NOT NULL,
    event_type      VARCHAR(32) NOT NULL CHECK (event_type IN (
                        'ORDER_RESERVATION',
                        'ORDER_RELEASE',
                        'ORDER_CONSUMPTION'
                    )),
    qty             INT         NOT NULL CHECK (qty > 0),
    actor_type      VARCHAR(24) NOT NULL CHECK (actor_type IN ('BUYER', 'SELLER', 'SYSTEM')),
    actor_id        UUID        NULL,
    reason          TEXT        NULL,
    logged_at       TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_reservation_event_listing_store FOREIGN KEY (listing_id, merchant_id)
        REFERENCES store_product_listings(id, merchant_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_reservation_events_reservation
    ON reservation_events (reservation_id, logged_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_reservation_events_order
    ON reservation_events (order_id, logged_at DESC, id DESC);

CREATE OR REPLACE FUNCTION guard_reservation_events_immutability()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'Reservation event log records are immutable and cannot be updated or deleted.'
        USING ERRCODE = '23514';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_reservation_events_immutable ON reservation_events;
CREATE TRIGGER trg_reservation_events_immutable
    BEFORE UPDATE OR DELETE ON reservation_events
    FOR EACH ROW EXECUTE FUNCTION guard_reservation_events_immutability();

-- =========================================================
-- 33. Extend transactional outbox for order & buyer events
-- =========================================================
ALTER TABLE owner_notification_events
    ALTER COLUMN owner_seller_account_id DROP NOT NULL;

DO $$
DECLARE
    req_roles TEXT[] := ARRAY['OWNER', 'ADMIN', 'BUYER'];
    req_events TEXT[] := ARRAY[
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
        'ORDER_CANCELLED'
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
          AND c.conname <> 'chk_owner_notification_recipient_actor'
          AND pg_get_constraintdef(c.oid) NOT LIKE '%owner_seller_account_id%'
          AND (
              c.conname = 'chk_owner_notification_recipient_role'
              OR pg_get_constraintdef(c.oid) LIKE '%recipient_role%'
          )
    ) INTO existing_vals;

    SELECT COUNT(*) INTO missing_cnt
    FROM unnest(req_roles) AS r(v)
    WHERE NOT (r.v = ANY(COALESCE(existing_vals, ARRAY[]::text[])));

    SELECT COUNT(*) INTO unnamed_cnt
    FROM pg_constraint c
    WHERE c.conrelid = 'owner_notification_events'::regclass
      AND c.contype = 'c'
      AND c.conname <> 'chk_owner_notification_recipient_role'
      AND c.conname <> 'chk_owner_notification_recipient_actor'
      AND pg_get_constraintdef(c.oid) LIKE '%recipient_role%'
      AND pg_get_constraintdef(c.oid) NOT LIKE '%owner_seller_account_id%';

    IF missing_cnt > 0 OR unnamed_cnt > 0 OR NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'owner_notification_events'::regclass
          AND conname = 'chk_owner_notification_recipient_role'
    ) THEN
        SELECT ARRAY(
            SELECT DISTINCT val
            FROM unnest(COALESCE(existing_vals, ARRAY[]::text[]) || req_roles) AS t(val)
            ORDER BY val
        ) INTO merged_vals;

        FOR drop_row IN
            SELECT c.conname
            FROM pg_constraint c
            WHERE c.conrelid = 'owner_notification_events'::regclass
              AND c.contype = 'c'
              AND c.conname <> 'chk_owner_notification_recipient_actor'
              AND pg_get_constraintdef(c.oid) NOT LIKE '%owner_seller_account_id%'
              AND (
                  c.conname = 'chk_owner_notification_recipient_role'
                  OR pg_get_constraintdef(c.oid) LIKE '%recipient_role%'
              )
        LOOP
            EXECUTE format('ALTER TABLE owner_notification_events DROP CONSTRAINT %I', drop_row.conname);
        END LOOP;

        SELECT string_agg(quote_literal(v), ', ') INTO list_sql FROM unnest(merged_vals) AS v;
        EXECUTE format(
            'ALTER TABLE owner_notification_events ADD CONSTRAINT chk_owner_notification_recipient_role CHECK (recipient_role IN (%s))',
            list_sql
        );
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'owner_notification_events'::regclass
          AND conname = 'chk_owner_notification_recipient_actor'
    ) THEN
        ALTER TABLE owner_notification_events
            ADD CONSTRAINT chk_owner_notification_recipient_actor
            CHECK (recipient_role = 'BUYER' OR owner_seller_account_id IS NOT NULL);
    END IF;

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
    FROM unnest(req_events) AS r(v)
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
            FROM unnest(COALESCE(existing_vals, ARRAY[]::text[]) || req_events) AS t(val)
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

-- =========================================================
-- 34. Durable Buyer In-App Notifications (idempotent per outbox event)
-- =========================================================
CREATE TABLE IF NOT EXISTS buyer_notifications (
    id              UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    outbox_event_id UUID         NOT NULL UNIQUE REFERENCES owner_notification_events(id) ON DELETE RESTRICT,
    merchant_id     UUID         NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    buyer_id        UUID         NOT NULL,
    order_id        UUID         NULL REFERENCES buyer_orders(id) ON DELETE RESTRICT,
    event_type      VARCHAR(60)  NOT NULL,
    title           VARCHAR(200) NOT NULL,
    message         TEXT         NOT NULL,
    metadata        JSONB        NOT NULL DEFAULT '{}'::jsonb,
    is_read         BOOLEAN      NOT NULL DEFAULT false,
    read_at         TIMESTAMPTZ  NULL,
    created_at      TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_buyer_notifications_buyer_created
    ON buyer_notifications (buyer_id, created_at DESC, id DESC);

