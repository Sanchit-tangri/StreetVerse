-- =========================================================================
-- Phase 2.12B: Backfill merchants.is_verified for KYC-Approved Stores
--
-- Ensures any store whose onboarding profile is already 'APPROVED' also has
-- `merchants.is_verified = true` so Storefront Availability and Buyer
-- discovery reflect Admin KYC approval.
-- Explicitly leaves `merchants.is_open` untouched (closed by default until
-- the Store Owner opens their storefront).
-- =========================================================================

UPDATE merchants m
SET is_verified = true
FROM store_onboarding_profiles sop
WHERE sop.merchant_id = m.id
  AND sop.status = 'APPROVED'
  AND m.is_verified = false;
