-- ========================================================
-- StreetVerse Customer DB Migration 003: Structured Buyer Delivery Addresses
-- Safe, forward-only, idempotent migration preserving all existing rows.
-- ========================================================

ALTER TABLE buyer_addresses
    ADD COLUMN IF NOT EXISTS house_flat_floor VARCHAR(120) NULL,
    ADD COLUMN IF NOT EXISTS building_society VARCHAR(160) NULL,
    ADD COLUMN IF NOT EXISTS landmark_area    VARCHAR(160) NULL,
    ADD COLUMN IF NOT EXISTS locality         VARCHAR(160) NULL,
    ADD COLUMN IF NOT EXISTS formatted_address TEXT NULL,
    ADD COLUMN IF NOT EXISTS address_type     VARCHAR(16) NOT NULL DEFAULT 'HOME',
    ADD COLUMN IF NOT EXISTS custom_label     VARCHAR(60) NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'chk_buyer_addresses_type'
          AND conrelid = 'buyer_addresses'::regclass
    ) THEN
        ALTER TABLE buyer_addresses
            ADD CONSTRAINT chk_buyer_addresses_type
            CHECK (address_type IN ('HOME', 'WORK', 'OTHER'));
    END IF;
END $$;
