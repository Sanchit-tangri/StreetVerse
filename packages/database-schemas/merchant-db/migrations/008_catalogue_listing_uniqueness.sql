-- ========================================================
-- StreetVerse Migration 008 (Phase 2.1B):
-- Strict Active Listing Uniqueness (PostgreSQL 16 NULLS NOT DISTINCT)
-- and Eligible-Listing Lookup Indexes
--
-- Forward-only, transactional, and idempotent.
-- Never deletes or merges conflicting existing merchant listings.
-- ========================================================

DO $$
DECLARE
  dup_global_count INT;
  dup_store_count  INT;
  is_nulls_not_distinct BOOLEAN;
BEGIN
  -- 1. Explicitly abort if any existing active duplicate listings violate uniqueness
  SELECT COUNT(*) INTO dup_global_count
  FROM (
    SELECT 1
    FROM store_product_listings
    WHERE status = 'ACTIVE' AND catalogue_product_id IS NOT NULL
    GROUP BY merchant_id, catalogue_product_id, catalogue_variant_id
    HAVING COUNT(*) > 1
  ) g;

  IF dup_global_count > 0 THEN
    RAISE EXCEPTION 'Migration 008 aborted: % duplicate active global listing group(s) detected in store_product_listings. Resolve duplicates explicitly before upgrading.', dup_global_count
      USING ERRCODE = '23505';
  END IF;

  SELECT COUNT(*) INTO dup_store_count
  FROM (
    SELECT 1
    FROM store_product_listings
    WHERE status = 'ACTIVE' AND store_specific_product_id IS NOT NULL
    GROUP BY merchant_id, store_specific_product_id, store_specific_variant_id
    HAVING COUNT(*) > 1
  ) s;

  IF dup_store_count > 0 THEN
    RAISE EXCEPTION 'Migration 008 aborted: % duplicate active store-specific listing group(s) detected in store_product_listings. Resolve duplicates explicitly before upgrading.', dup_store_count
      USING ERRCODE = '23505';
  END IF;

  -- 2. Upgrade uq_store_global_listing to NULLS NOT DISTINCT (idempotent across fresh & repeated runs)
  SELECT ix.indnullsnotdistinct INTO is_nulls_not_distinct
  FROM pg_index ix
  JOIN pg_class c ON c.oid = ix.indexrelid
  WHERE c.relname = 'uq_store_global_listing'
    AND pg_table_is_visible(c.oid);

  IF is_nulls_not_distinct IS DISTINCT FROM true THEN
    DROP INDEX IF EXISTS uq_store_global_listing;
    CREATE UNIQUE INDEX uq_store_global_listing
      ON store_product_listings (merchant_id, catalogue_product_id, catalogue_variant_id)
      NULLS NOT DISTINCT
      WHERE status = 'ACTIVE' AND catalogue_product_id IS NOT NULL;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_store_specific_listing
  ON store_product_listings (merchant_id, store_specific_product_id, store_specific_variant_id)
  NULLS NOT DISTINCT
  WHERE status = 'ACTIVE' AND store_specific_product_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_store_listings_global_active
  ON store_product_listings (catalogue_product_id, merchant_id)
  WHERE status = 'ACTIVE' AND is_available = true AND catalogue_product_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_store_listings_store_prod_active
  ON store_product_listings (store_specific_product_id, merchant_id)
  WHERE status = 'ACTIVE' AND is_available = true AND store_specific_product_id IS NOT NULL;
