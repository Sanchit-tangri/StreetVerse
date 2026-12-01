-- ========================================================
-- Phase 2.1C: Spatial Store Discovery Index (Migration 009)
-- ========================================================
-- Reuses existing cube + earthdistance extensions for straight-line
-- hyperlocal store discovery without paid geocoding dependencies.

CREATE EXTENSION IF NOT EXISTS "cube";
CREATE EXTENSION IF NOT EXISTS "earthdistance";

CREATE INDEX IF NOT EXISTS idx_merchants_earth
    ON merchants USING gist (ll_to_earth(latitude, longitude));

CREATE INDEX IF NOT EXISTS idx_onboarding_approved_earth
    ON store_onboarding_profiles USING gist (ll_to_earth(approved_latitude, approved_longitude))
    WHERE status = 'APPROVED'
      AND approved_latitude IS NOT NULL
      AND approved_longitude IS NOT NULL;
