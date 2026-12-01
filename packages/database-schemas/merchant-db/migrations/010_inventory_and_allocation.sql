-- ========================================================
-- Phase 2.2A: Inventory Foundation & Online Stock Allocation (Migration 010)
-- ========================================================
-- Two-pool model:
--   - Merchant retains full control over physical shop stock (never duplicated here).
--   - StreetVerse tracks ONLY explicit online allocation per active store listing,
--     preserving reserved vs allocated vs derived available online quantities,
--     an immutable movement ledger, and auditable supplier receipt links.

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'uq_store_product_listings_id_merchant'
          AND conrelid = 'store_product_listings'::regclass
    ) THEN
        ALTER TABLE store_product_listings
            ADD CONSTRAINT uq_store_product_listings_id_merchant UNIQUE (id, merchant_id);
    END IF;
END $$;

-- 23. Supplier Receipt Headers (audit record of reported shop deliveries; does NOT auto-allocate online)
CREATE TABLE IF NOT EXISTS supplier_receipts (
    id                               UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    merchant_id                      UUID         NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    supplier_name                    VARCHAR(200) NOT NULL CHECK (char_length(btrim(supplier_name)) >= 1),
    supplier_contact                 VARCHAR(160) NULL,
    receipt_reference                VARCHAR(120) NOT NULL CHECK (char_length(btrim(receipt_reference)) >= 1),
    receipt_date                     DATE         NOT NULL,
    notes                            TEXT         NULL,
    idempotency_key                  VARCHAR(120) NULL CHECK (idempotency_key IS NULL OR char_length(btrim(idempotency_key)) >= 1),
    recorded_by_seller_account_id    UUID         NOT NULL REFERENCES seller_accounts(id) ON DELETE RESTRICT,
    created_at                       TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_supplier_receipts_id_merchant UNIQUE (id, merchant_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_supplier_receipts_reference
    ON supplier_receipts (merchant_id, LOWER(BTRIM(receipt_reference)));
CREATE UNIQUE INDEX IF NOT EXISTS uq_supplier_receipts_idempotency
    ON supplier_receipts (merchant_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_supplier_receipts_store_date
    ON supplier_receipts (merchant_id, receipt_date DESC, created_at DESC, id DESC);

-- 24. Supplier Receipt Line Items (tracks received vs explicitly allocated online quantities per listing)
CREATE TABLE IF NOT EXISTS supplier_receipt_items (
    id                        UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    receipt_id                UUID         NOT NULL,
    merchant_id               UUID         NOT NULL,
    listing_id                UUID         NOT NULL,
    received_quantity         INT          NOT NULL CHECK (received_quantity > 0),
    allocated_online_quantity INT          NOT NULL DEFAULT 0
                              CHECK (allocated_online_quantity >= 0 AND allocated_online_quantity <= received_quantity),
    unit_cost_note            VARCHAR(120) NULL,
    notes                     TEXT         NULL,
    created_at                TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at                TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_supplier_receipt_items_receipt_listing UNIQUE (receipt_id, listing_id),
    CONSTRAINT uq_supplier_receipt_items_id_merchant UNIQUE (id, merchant_id),
    CONSTRAINT fk_receipt_item_header FOREIGN KEY (receipt_id, merchant_id)
        REFERENCES supplier_receipts(id, merchant_id) ON DELETE RESTRICT,
    CONSTRAINT fk_receipt_item_listing FOREIGN KEY (listing_id, merchant_id)
        REFERENCES store_product_listings(id, merchant_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_supplier_receipt_items_listing
    ON supplier_receipt_items (merchant_id, listing_id, created_at DESC);

-- 25. Store Listing Inventory Balance (one authoritative online-allocation balance per listing)
CREATE TABLE IF NOT EXISTS store_listing_inventory (
    listing_id         UUID        PRIMARY KEY,
    merchant_id        UUID        NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    allocated_quantity INT         NOT NULL DEFAULT 0 CHECK (allocated_quantity >= 0),
    reserved_quantity  INT         NOT NULL DEFAULT 0 CHECK (reserved_quantity >= 0),
    available_quantity INT         GENERATED ALWAYS AS (allocated_quantity - reserved_quantity) STORED,
    stock_status       VARCHAR(24) NOT NULL DEFAULT 'OUT_OF_STOCK'
                       CHECK (stock_status IN ('IN_STOCK', 'RESERVED_ONLY', 'OUT_OF_STOCK')),
    version            INT         NOT NULL DEFAULT 1 CHECK (version >= 1),
    last_movement_at   TIMESTAMPTZ NULL,
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_inventory_listing_owner FOREIGN KEY (listing_id, merchant_id)
        REFERENCES store_product_listings(id, merchant_id) ON DELETE RESTRICT,
    CONSTRAINT chk_inventory_reserved_lte_allocated CHECK (
        reserved_quantity >= 0 AND reserved_quantity <= allocated_quantity
    ),
    CONSTRAINT chk_inventory_stock_status_consistency CHECK (
        (stock_status = 'IN_STOCK' AND allocated_quantity > reserved_quantity)
        OR (stock_status = 'RESERVED_ONLY' AND allocated_quantity = reserved_quantity AND reserved_quantity > 0)
        OR (stock_status = 'OUT_OF_STOCK' AND allocated_quantity = 0 AND reserved_quantity = 0)
    )
);

CREATE INDEX IF NOT EXISTS idx_store_listing_inventory_merchant_status
    ON store_listing_inventory (merchant_id, stock_status, updated_at DESC);

-- 26. Immutable Stock Movement Ledger
CREATE TABLE IF NOT EXISTS inventory_stock_movements (
    id                          UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    merchant_id                 UUID         NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    listing_id                  UUID         NOT NULL,
    movement_type               VARCHAR(40)  NOT NULL CHECK (movement_type IN (
                                    'ONLINE_ALLOCATION',
                                    'ALLOCATION_REDUCTION',
                                    'WALK_IN_CONSUMPTION',
                                    'DAMAGE_EXPIRY',
                                    'CORRECTION'
                                )),
    quantity_delta              INT          NOT NULL CHECK (quantity_delta <> 0),
    previous_allocated_quantity INT          NOT NULL CHECK (previous_allocated_quantity >= 0),
    resulting_allocated_quantity INT         NOT NULL CHECK (resulting_allocated_quantity >= 0),
    reserved_quantity_snapshot  INT          NOT NULL CHECK (reserved_quantity_snapshot >= 0),
    reason                      VARCHAR(200) NULL,
    notes                       TEXT         NULL,
    actor_seller_account_id     UUID         NOT NULL REFERENCES seller_accounts(id) ON DELETE RESTRICT,
    supplier_receipt_item_id    UUID         NULL,
    idempotency_key             VARCHAR(120) NULL CHECK (idempotency_key IS NULL OR char_length(btrim(idempotency_key)) >= 1),
    created_at                  TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_movement_listing_owner FOREIGN KEY (listing_id, merchant_id)
        REFERENCES store_product_listings(id, merchant_id) ON DELETE RESTRICT,
    CONSTRAINT fk_movement_receipt_item_owner FOREIGN KEY (supplier_receipt_item_id, merchant_id)
        REFERENCES supplier_receipt_items(id, merchant_id) ON DELETE RESTRICT,
    CONSTRAINT chk_movement_balance_math CHECK (
        resulting_allocated_quantity = previous_allocated_quantity + quantity_delta
    ),
    CONSTRAINT chk_movement_reserved_invariant CHECK (
        reserved_quantity_snapshot <= resulting_allocated_quantity
    ),
    CONSTRAINT chk_movement_sign_matches_type CHECK (
        (movement_type = 'ONLINE_ALLOCATION' AND quantity_delta > 0)
        OR (movement_type IN ('ALLOCATION_REDUCTION', 'WALK_IN_CONSUMPTION', 'DAMAGE_EXPIRY') AND quantity_delta < 0)
        OR (movement_type = 'CORRECTION' AND quantity_delta <> 0 AND reason IS NOT NULL AND char_length(btrim(reason)) >= 3)
    ),
    CONSTRAINT chk_movement_receipt_link_only_allocation CHECK (
        supplier_receipt_item_id IS NULL OR movement_type = 'ONLINE_ALLOCATION'
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_movements_idempotency
    ON inventory_stock_movements (merchant_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_inventory_movements_store_created
    ON inventory_stock_movements (merchant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_inventory_movements_listing_created
    ON inventory_stock_movements (merchant_id, listing_id, created_at DESC, id DESC);

CREATE OR REPLACE FUNCTION guard_inventory_stock_movements_immutability()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'Inventory stock movement ledger records are immutable and cannot be updated or deleted.'
        USING ERRCODE = '23514';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_inventory_stock_movements_immutable ON inventory_stock_movements;
CREATE TRIGGER trg_inventory_stock_movements_immutable
    BEFORE UPDATE OR DELETE ON inventory_stock_movements
    FOR EACH ROW EXECUTE FUNCTION guard_inventory_stock_movements_immutability();
