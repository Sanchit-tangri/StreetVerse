-- ========================================================
-- StreetVerse Customer DB Migration 002: Buyer Saved Addresses & Geocoded Coordinates
-- Idempotent and safe for repeated execution and live production upgrades.
-- ========================================================

CREATE TABLE IF NOT EXISTS buyer_addresses (
    id               UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    label            VARCHAR(80) NOT NULL DEFAULT 'Delivery Address',
    address_line     TEXT NOT NULL,
    city             VARCHAR(100) NULL,
    state            VARCHAR(100) NULL,
    pincode          VARCHAR(10) NULL,
    latitude         DOUBLE PRECISION NULL,
    longitude        DOUBLE PRECISION NULL,
    geocode_provider VARCHAR(40) NULL,
    geocode_status   VARCHAR(24) NOT NULL DEFAULT 'PENDING'
                     CHECK (geocode_status IN ('RESOLVED', 'FAILED', 'PENDING')),
    is_default       BOOLEAN NOT NULL DEFAULT false,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_buyer_addresses_user_lookup
    ON buyer_addresses (user_id, is_default DESC, updated_at DESC, id DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_buyer_addresses_one_default
    ON buyer_addresses (user_id)
    WHERE is_default = true;
