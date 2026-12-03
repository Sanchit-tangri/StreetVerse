-- ========================================================
-- StreetVerse: Merchant DB (Database 2 - Isolated)
-- Purpose: Business profiles with Geospatial coordinates, product
--          inventories with vector embeddings for RAG, service
--          slots, vendor UPI VPAs, and sales data.
-- SECURITY: Zero customer PII stored here.
--
-- Fresh-install schema: synchronised with migrations up to 014, 015 (Marketplace Route & Ledger), 016 (Phase 2.11 Fulfilment Control), 017 (Phase 2.12 Demo Payment Approval), 018 (KYC Verified Backfill), and 019 (Admin Demo Ops & Global Catalogue Images).
-- ========================================================

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "cube";
CREATE EXTENSION IF NOT EXISTS "earthdistance";
CREATE EXTENSION IF NOT EXISTS "vector";

-- 1. Merchant Business Profiles with Geospatial Coordinates
CREATE TABLE IF NOT EXISTS merchants (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    business_name VARCHAR(150) NOT NULL,
    category VARCHAR(50) NOT NULL, -- GROCERY, SALON, PHARMACY, RESTAURANT, FLORIST, PET_SHOP, HARDWARE
    owner_phone VARCHAR(15) UNIQUE NOT NULL,
    owner_email VARCHAR(255) UNIQUE,
    password_hash VARCHAR(255),
    is_verified BOOLEAN DEFAULT false,
    upi_vpa VARCHAR(100) NOT NULL, -- Vendor's UPI ID for direct customer dynamic QR payments
    address TEXT NOT NULL,
    pincode VARCHAR(10) NOT NULL,
    latitude NUMERIC(10, 7) NOT NULL,
    longitude NUMERIC(10, 7) NOT NULL,
    -- New stores default to CLOSED; must be explicitly opened after Admin KYC approval
    is_open BOOLEAN DEFAULT false,
    rating NUMERIC(2, 1) DEFAULT 5.0,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_merchants_earth ON merchants USING gist (ll_to_earth(latitude, longitude));

-- 2. Inventory Items with pgvector Embeddings for Semantic RAG Search
CREATE TABLE IF NOT EXISTS inventory_items (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    item_name VARCHAR(200) NOT NULL,
    category VARCHAR(50) NOT NULL,
    description TEXT,
    price NUMERIC(10, 2) NOT NULL,
    stock_quantity INT NOT NULL DEFAULT 0,
    unit VARCHAR(20) DEFAULT 'pcs',
    is_available BOOLEAN DEFAULT true,
    embedding VECTOR(1536),
    last_restocked_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_inventory_embedding ON inventory_items USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS idx_inventory_merchant_id ON inventory_items(merchant_id);

-- 3. Service Appointment Slots (5-minute atomic holding locks)
CREATE TABLE IF NOT EXISTS service_slots (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    service_name VARCHAR(150) NOT NULL,
    slot_start TIMESTAMP WITH TIME ZONE NOT NULL,
    slot_end TIMESTAMP WITH TIME ZONE NOT NULL,
    capacity INT DEFAULT 1,
    booked_count INT DEFAULT 0,
    price NUMERIC(10, 2) NOT NULL,
    status VARCHAR(20) DEFAULT 'AVAILABLE', -- AVAILABLE, LOCKED, BOOKED
    locked_until TIMESTAMP WITH TIME ZONE,
    locked_by_user_id UUID,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_service_slots_merchant_time ON service_slots(merchant_id, slot_start);

-- 4. Seller Accounts (Human login principals separated from Merchant Store records)
CREATE TABLE IF NOT EXISTS seller_accounts (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    phone VARCHAR(15) UNIQUE NOT NULL,
    email VARCHAR(255) NOT NULL,
    password_hash VARCHAR(255),
    is_email_verified BOOLEAN NOT NULL DEFAULT false,
    status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED', 'DISABLED')),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_seller_accounts_lower_email
    ON seller_accounts (LOWER(email));

-- 5. Store Memberships (Seller Account <-> Merchant Store RBAC mapping)
CREATE TABLE IF NOT EXISTS store_memberships (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    seller_account_id UUID NOT NULL REFERENCES seller_accounts(id) ON DELETE CASCADE,
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    role VARCHAR(20) NOT NULL CHECK (role IN ('OWNER', 'STAFF')),
    status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'INVITED', 'SUSPENDED', 'REVOKED')),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (seller_account_id, merchant_id)
);

CREATE INDEX IF NOT EXISTS idx_store_memberships_seller
    ON store_memberships (seller_account_id, status);

CREATE INDEX IF NOT EXISTS idx_store_memberships_merchant
    ON store_memberships (merchant_id, status);

-- ========================================================
-- MO-A: Merchant Onboarding & KYC Schema (Migration 002)
-- ========================================================

-- 6. KYC Document Requirements Catalogue
CREATE TABLE IF NOT EXISTS kyc_document_requirements (
    id                  UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    requirement_key     VARCHAR(100) NOT NULL,
    category            VARCHAR(50)  NULL,
    is_mandatory        BOOLEAN      NOT NULL DEFAULT true,
    document_type       VARCHAR(100) NOT NULL,
    label               VARCHAR(200) NOT NULL,
    description         TEXT,
    sort_order          INT          NOT NULL DEFAULT 100,
    is_active           BOOLEAN      NOT NULL DEFAULT true,
    effective_version   INT          NOT NULL DEFAULT 1,
    created_at          TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_kyc_req_key_cat
    ON kyc_document_requirements (requirement_key, COALESCE(category, '__UNIVERSAL__'));
CREATE INDEX IF NOT EXISTS idx_kyc_req_category ON kyc_document_requirements (category, is_active);
CREATE INDEX IF NOT EXISTS idx_kyc_req_active   ON kyc_document_requirements (is_active, sort_order);

-- 7. Store Onboarding Profiles (one per merchant)
CREATE TABLE IF NOT EXISTS store_onboarding_profiles (
    id                          UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    merchant_id                 UUID         NOT NULL UNIQUE REFERENCES merchants(id) ON DELETE RESTRICT,
    business_name               VARCHAR(150) NULL,
    category                    VARCHAR(50)  NULL,
    business_type               VARCHAR(30)  NOT NULL DEFAULT 'FIXED_SHOP'
                                CHECK (business_type IN ('FIXED_SHOP')),
    business_type_confirmed     BOOLEAN      NOT NULL DEFAULT false,
    fixed_premises_confirmed    BOOLEAN      NOT NULL DEFAULT false,
    premises_ownership_type     VARCHAR(30)  NULL
                                CHECK (premises_ownership_type IS NULL OR premises_ownership_type IN ('OWNED','RENTED','LEASED')),
    address                     TEXT,
    pincode                     VARCHAR(10),
    latitude                    NUMERIC(10,7),
    longitude                   NUMERIC(10,7),
    gps_captured_at             TIMESTAMP WITH TIME ZONE,
    gps_accuracy_meters         NUMERIC(8,2),
    status                      VARCHAR(30)  NOT NULL DEFAULT 'PENDING_SUBMISSION'
                                CHECK (status IN (
                                    'PENDING_SUBMISSION','DRAFT','SUBMITTED','UNDER_REVIEW',
                                    'MORE_INFO_REQUIRED','APPROVED','REJECTED',
                                    'SUSPENDED','REVERIFICATION_REQUIRED'
                                )),
    current_submission_id       UUID         NULL,
    draft_submission_id         UUID         NULL,
    approved_submission_id      UUID         NULL,
    reverification_required     BOOLEAN      NOT NULL DEFAULT false,
    reverification_reason       TEXT         NULL,
    approved_address            TEXT         NULL,
    approved_pincode            VARCHAR(10)  NULL,
    approved_latitude           NUMERIC(10,7) NULL,
    approved_longitude          NUMERIC(10,7) NULL,
    approved_at                 TIMESTAMP WITH TIME ZONE NULL,
    supplementary_metadata      JSONB        NULL,
    pre_suspension_status       VARCHAR(30)  NULL
                                CHECK (pre_suspension_status IS NULL OR pre_suspension_status IN (
                                    'PENDING_SUBMISSION','DRAFT','SUBMITTED','UNDER_REVIEW',
                                    'MORE_INFO_REQUIRED','APPROVED','REJECTED',
                                    'SUSPENDED','REVERIFICATION_REQUIRED'
                                )),
    suspended_at                TIMESTAMP WITH TIME ZONE NULL,
    suspended_by_admin_id       UUID         NULL,
    suspension_reason           TEXT         NULL,
    suspension_type             VARCHAR(30)  NULL
                                CHECK (suspension_type IS NULL OR suspension_type IN ('ORDINARY_VIOLATION', 'PROTECTIVE_SERIOUS_RISK')),
    suspension_evidence         JSONB        NULL,
    owner_suspension_response   TEXT         NULL,
    owner_suspension_evidence   JSONB        NULL,
    owner_suspension_responded_at TIMESTAMP WITH TIME ZONE NULL,
    owner_suspension_responded_by UUID       NULL,
    last_reactivated_at         TIMESTAMP WITH TIME ZONE NULL,
    last_reactivated_by_admin_id UUID        NULL,
    last_reactivation_reason    TEXT         NULL,
    created_at                  TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at                  TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_onboarding_status   ON store_onboarding_profiles (status);
CREATE INDEX IF NOT EXISTS idx_onboarding_merchant ON store_onboarding_profiles (merchant_id, status);
CREATE INDEX IF NOT EXISTS idx_onboarding_approved_earth
    ON store_onboarding_profiles USING gist (ll_to_earth(approved_latitude, approved_longitude))
    WHERE status = 'APPROVED' AND approved_latitude IS NOT NULL AND approved_longitude IS NOT NULL;

-- 8. Store KYC Submissions (versioned draft & immutable submitted snapshots)
CREATE TABLE IF NOT EXISTS store_kyc_submissions (
    id                              UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    merchant_id                     UUID         NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    submission_version              INT          NOT NULL,
    submitted_by_seller_account_id  UUID         NOT NULL REFERENCES seller_accounts(id) ON DELETE RESTRICT,
    status                          VARCHAR(30)  NOT NULL DEFAULT 'DRAFT'
                                    CHECK (status IN (
                                        'DRAFT','SUBMITTED','UNDER_REVIEW',
                                        'MORE_INFO_REQUIRED','APPROVED','REJECTED','SUSPENDED'
                                    )),
    business_name_snapshot          VARCHAR(150) NOT NULL,
    category_snapshot               VARCHAR(50)  NOT NULL,
    business_type_snapshot          VARCHAR(30)  NOT NULL DEFAULT 'FIXED_SHOP'
                                    CHECK (business_type_snapshot IN ('FIXED_SHOP')),
    fixed_premises_confirmed_snapshot BOOLEAN    NOT NULL DEFAULT false,
    address_snapshot                TEXT         NOT NULL,
    pincode_snapshot                VARCHAR(10)  NOT NULL,
    latitude_snapshot               NUMERIC(10,7) NULL,
    longitude_snapshot              NUMERIC(10,7) NULL,
    gps_captured_at_snapshot        TIMESTAMP WITH TIME ZONE NULL,
    gps_accuracy_meters_snapshot    NUMERIC(8,2) NULL,
    submitted_requirements_version  INT          NOT NULL DEFAULT 1,
    requirements_snapshot           JSONB        NULL,
    seller_contact_snapshot         JSONB        NULL,
    is_reverification               BOOLEAN      NOT NULL DEFAULT false,
    submitted_at                    TIMESTAMP WITH TIME ZONE NULL,
    reviewed_at                     TIMESTAMP WITH TIME ZONE NULL,
    reviewed_by_admin_id            UUID         NULL,
    review_started_at               TIMESTAMP WITH TIME ZONE NULL,
    review_notes                    TEXT         NULL,
    review_checklist                JSONB        NULL,
    owner_feedback_reason           TEXT         NULL,
    requested_requirements          JSONB        NULL,
    rejection_category              VARCHAR(60)  NULL,
    created_at                      TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at                      TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (merchant_id, submission_version),
    CHECK (
        status = 'DRAFT' OR (
            submitted_at IS NOT NULL
            AND fixed_premises_confirmed_snapshot = true
            AND latitude_snapshot IS NOT NULL
            AND longitude_snapshot IS NOT NULL
            AND LENGTH(TRIM(address_snapshot)) > 0
        )
    )
);

CREATE INDEX IF NOT EXISTS idx_kyc_sub_merchant ON store_kyc_submissions (merchant_id, submission_version DESC);
CREATE INDEX IF NOT EXISTS idx_kyc_sub_status   ON store_kyc_submissions (status);
CREATE INDEX IF NOT EXISTS idx_kyc_sub_submitted_at ON store_kyc_submissions (submitted_at ASC NULLS LAST, id ASC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_kyc_sub_one_draft
    ON store_kyc_submissions (merchant_id) WHERE status = 'DRAFT';

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_current_submission') THEN
        ALTER TABLE store_onboarding_profiles
            ADD CONSTRAINT fk_current_submission
            FOREIGN KEY (current_submission_id) REFERENCES store_kyc_submissions(id) ON DELETE SET NULL;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_draft_submission') THEN
        ALTER TABLE store_onboarding_profiles
            ADD CONSTRAINT fk_draft_submission
            FOREIGN KEY (draft_submission_id) REFERENCES store_kyc_submissions(id) ON DELETE SET NULL;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_approved_submission') THEN
        ALTER TABLE store_onboarding_profiles
            ADD CONSTRAINT fk_approved_submission
            FOREIGN KEY (approved_submission_id) REFERENCES store_kyc_submissions(id) ON DELETE SET NULL;
    END IF;
END $$;

-- 9. KYC Documents (file metadata; bytes stored in private storage)
CREATE TABLE IF NOT EXISTS kyc_documents (
    id                              UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    submission_id                   UUID         NOT NULL REFERENCES store_kyc_submissions(id) ON DELETE RESTRICT,
    merchant_id                     UUID         NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    requirement_key                 VARCHAR(100) NOT NULL,
    document_type                   VARCHAR(100) NOT NULL,
    original_filename_sanitized     VARCHAR(255) NOT NULL,
    storage_key                     VARCHAR(500) NOT NULL UNIQUE,
    mime_type                       VARCHAR(100) NOT NULL,
    file_size_bytes                 BIGINT       NOT NULL CHECK (file_size_bytes > 0 AND file_size_bytes <= 10485760),
    sha256_checksum                 VARCHAR(64)  NOT NULL,
    uploaded_by_seller_account_id   UUID         NOT NULL REFERENCES seller_accounts(id) ON DELETE RESTRICT,
    uploaded_at                     TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    is_storefront_photo             BOOLEAN      NOT NULL DEFAULT false,
    is_premises_proof               BOOLEAN      NOT NULL DEFAULT false,
    metadata                        JSONB        NULL,
    UNIQUE (submission_id, sha256_checksum)
);

CREATE INDEX IF NOT EXISTS idx_kyc_docs_submission ON kyc_documents (submission_id);
CREATE INDEX IF NOT EXISTS idx_kyc_docs_merchant   ON kyc_documents (merchant_id);
CREATE INDEX IF NOT EXISTS idx_kyc_docs_req_key    ON kyc_documents (merchant_id, requirement_key);

-- Immutability guards for historical KYC submissions and documents
CREATE OR REPLACE FUNCTION prevent_non_draft_kyc_document_mutation()
RETURNS TRIGGER AS $$
DECLARE
    sub_status VARCHAR(30);
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF NEW.submission_id IS DISTINCT FROM OLD.submission_id
           OR NEW.merchant_id IS DISTINCT FROM OLD.merchant_id
           OR NEW.storage_key IS DISTINCT FROM OLD.storage_key
           OR NEW.sha256_checksum IS DISTINCT FROM OLD.sha256_checksum THEN
            RAISE EXCEPTION 'KYC document identity and checksum fields are immutable.' USING ERRCODE = '23514';
        END IF;
    END IF;

    SELECT status INTO sub_status
    FROM store_kyc_submissions
    WHERE id = COALESCE(OLD.submission_id, NEW.submission_id);

    IF sub_status IS DISTINCT FROM 'DRAFT' THEN
        RAISE EXCEPTION 'Historical or submitted KYC documents are immutable and cannot be modified or deleted.' USING ERRCODE = '23514';
    END IF;

    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_kyc_documents_immutable ON kyc_documents;
CREATE TRIGGER trg_kyc_documents_immutable
    BEFORE INSERT OR UPDATE OR DELETE ON kyc_documents
    FOR EACH ROW EXECUTE FUNCTION prevent_non_draft_kyc_document_mutation();

CREATE OR REPLACE FUNCTION prevent_submitted_kyc_submission_mutation()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF OLD.status IS DISTINCT FROM 'DRAFT' THEN
            RAISE EXCEPTION 'Submitted KYC versions are immutable and cannot be deleted.' USING ERRCODE = '23514';
        END IF;
        RETURN OLD;
    END IF;

    IF OLD.status IS DISTINCT FROM 'DRAFT' THEN
        IF NEW.status = 'DRAFT'
           OR NEW.merchant_id IS DISTINCT FROM OLD.merchant_id
           OR NEW.submission_version IS DISTINCT FROM OLD.submission_version
           OR NEW.submitted_by_seller_account_id IS DISTINCT FROM OLD.submitted_by_seller_account_id
           OR NEW.business_name_snapshot IS DISTINCT FROM OLD.business_name_snapshot
           OR NEW.category_snapshot IS DISTINCT FROM OLD.category_snapshot
           OR NEW.business_type_snapshot IS DISTINCT FROM OLD.business_type_snapshot
           OR NEW.fixed_premises_confirmed_snapshot IS DISTINCT FROM OLD.fixed_premises_confirmed_snapshot
           OR NEW.address_snapshot IS DISTINCT FROM OLD.address_snapshot
           OR NEW.pincode_snapshot IS DISTINCT FROM OLD.pincode_snapshot
           OR NEW.latitude_snapshot IS DISTINCT FROM OLD.latitude_snapshot
           OR NEW.longitude_snapshot IS DISTINCT FROM OLD.longitude_snapshot
           OR NEW.gps_captured_at_snapshot IS DISTINCT FROM OLD.gps_captured_at_snapshot
           OR NEW.gps_accuracy_meters_snapshot IS DISTINCT FROM OLD.gps_accuracy_meters_snapshot
           OR NEW.submitted_requirements_version IS DISTINCT FROM OLD.submitted_requirements_version
           OR NEW.requirements_snapshot IS DISTINCT FROM OLD.requirements_snapshot
           OR NEW.seller_contact_snapshot IS DISTINCT FROM OLD.seller_contact_snapshot
           OR NEW.submitted_at IS DISTINCT FROM OLD.submitted_at THEN
            RAISE EXCEPTION 'Submitted KYC snapshot fields are immutable.' USING ERRCODE = '23514';
        END IF;
    END IF;

    IF OLD.status = 'UNDER_REVIEW' THEN
        IF (OLD.reviewed_by_admin_id IS NOT NULL AND NEW.reviewed_by_admin_id IS DISTINCT FROM OLD.reviewed_by_admin_id)
           OR (OLD.review_started_at IS NOT NULL AND NEW.review_started_at IS DISTINCT FROM OLD.review_started_at) THEN
            RAISE EXCEPTION 'Active review assignment cannot be silently reassigned.' USING ERRCODE = '23514';
        END IF;
    END IF;

    IF OLD.status IN ('APPROVED', 'REJECTED', 'MORE_INFO_REQUIRED', 'SUSPENDED') THEN
        IF NEW.status IS DISTINCT FROM OLD.status
           OR NEW.reviewed_by_admin_id IS DISTINCT FROM OLD.reviewed_by_admin_id
           OR NEW.review_started_at IS DISTINCT FROM OLD.review_started_at
           OR NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at
           OR NEW.review_notes IS DISTINCT FROM OLD.review_notes
           OR NEW.review_checklist IS DISTINCT FROM OLD.review_checklist
           OR NEW.owner_feedback_reason IS DISTINCT FROM OLD.owner_feedback_reason
           OR NEW.requested_requirements IS DISTINCT FROM OLD.requested_requirements
           OR NEW.rejection_category IS DISTINCT FROM OLD.rejection_category THEN
            RAISE EXCEPTION 'Decided KYC submission (%) is permanently immutable.', OLD.status USING ERRCODE = '23514';
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_kyc_submissions_immutable ON store_kyc_submissions;
CREATE TRIGGER trg_kyc_submissions_immutable
    BEFORE UPDATE OR DELETE ON store_kyc_submissions
    FOR EACH ROW EXECUTE FUNCTION prevent_submitted_kyc_submission_mutation();

-- 10. Store Onboarding Audit Events (append-only ledger)
CREATE TABLE IF NOT EXISTS store_onboarding_audit_events (
    id              UUID        PRIMARY KEY DEFAULT uuid_generate_v4(),
    merchant_id     UUID        NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    actor_type      VARCHAR(24) NOT NULL CHECK (actor_type IN ('SELLER','ADMIN','SYSTEM')),
    actor_id        UUID        NULL,
    event_type      VARCHAR(80) NOT NULL,
    event_metadata  JSONB       NULL,
    created_at      TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_audit_merchant   ON store_onboarding_audit_events (merchant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_event_type ON store_onboarding_audit_events (event_type, created_at DESC);

CREATE OR REPLACE RULE no_update_audit_events AS
    ON UPDATE TO store_onboarding_audit_events DO INSTEAD NOTHING;
CREATE OR REPLACE RULE no_delete_audit_events AS
    ON DELETE TO store_onboarding_audit_events DO INSTEAD NOTHING;

-- 11. Seed default document requirements catalogue (idempotent)
INSERT INTO kyc_document_requirements
    (requirement_key, category, is_mandatory, document_type, label, description, sort_order)
VALUES
    ('STOREFRONT_PHOTO_1', NULL, true,  'STOREFRONT_PHOTO',
     'Storefront Photo (Front Signboard & Entrance)',
     'Clear photograph of the front of your physical shop showing the visible signboard and main entrance.',
     10),
    ('STOREFRONT_PHOTO_2', NULL, true,  'STOREFRONT_PHOTO',
     'Storefront Photo (Premises / Interior View)',
     'Second clear photograph showing the physical shop exterior from another angle or the shop premises interior.',
     20),
    ('PREMISES_PROOF',     NULL, true,  'PREMISES_PROOF',
     'Premises Proof Document',
     'Proof of lawful occupancy or ownership of the physical shop (utility bill, rent/lease agreement, or ownership deed).',
     30),
    ('ADDITIONAL_PREMISES_PHOTO', NULL, false, 'STOREFRONT_PHOTO',
     'Additional Storefront / Premises Photo (Optional)',
     'Optional supplementary photograph of your shop premises (up to 5 total storefront/premises photographs per submission).',
     35),
    ('SUPPORTING_PREMISES_DOC', NULL, false, 'PREMISES_PROOF',
     'Supporting Premises Document (Optional)',
     'Optional supplementary premises or municipal registration document.',
     38),
    ('DRUG_LICENSE', 'PHARMACY', true, 'DRUG_LICENSE',
     'Valid Drug License',
     'Retail or wholesale Drug License issued by the State Drugs Control Authority (e.g. Form 20/21).',
     40),
    ('FSSAI_LICENSE', 'RESTAURANT', true, 'FSSAI_LICENSE',
     'FSSAI Food Safety License / Registration (Food Service & Dining)',
     'Valid 14-digit FSSAI Registration or State/Central License Certificate covering food preparation, catering, or dine-in service.',
     40),
    ('FSSAI_FOOD_RETAIL_REGISTRATION', 'GROCERY', true, 'FSSAI_LICENSE',
     'FSSAI Food Business Registration / License (Grocery & Food Retail)',
     'Valid 14-digit FSSAI Basic Registration (eligible petty food retailers) or State/Central License Certificate for retail sale of food and grocery items.',
     40)
ON CONFLICT DO NOTHING;

-- ========================================================
-- MO-B1: Administrative Identity Foundation (Migration 003)
-- ========================================================

-- 12. Admin Accounts (isolated from seller_accounts and customer users)
CREATE TABLE IF NOT EXISTS admin_accounts (
    id              UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    email           VARCHAR(255) NOT NULL,
    full_name       VARCHAR(150) NOT NULL,
    password_hash   VARCHAR(255) NOT NULL,
    role            VARCHAR(40)  NOT NULL DEFAULT 'ADMIN'
                    CHECK (role IN ('ADMIN')),
    status          VARCHAR(20)  NOT NULL DEFAULT 'ACTIVE'
                    CHECK (status IN ('ACTIVE', 'SUSPENDED', 'DISABLED')),
    last_login_at   TIMESTAMP WITH TIME ZONE NULL,
    created_at      TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at      TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_accounts_lower_email
    ON admin_accounts (LOWER(email));

CREATE INDEX IF NOT EXISTS idx_admin_accounts_status
    ON admin_accounts (status);

DO $$
DECLARE
    existing_deltype "char";
BEGIN
    SELECT c.confdeltype INTO existing_deltype
    FROM pg_constraint c
    WHERE c.conname = 'fk_submission_reviewed_by_admin';

    IF existing_deltype IS NULL THEN
        ALTER TABLE store_kyc_submissions
            ADD CONSTRAINT fk_submission_reviewed_by_admin
            FOREIGN KEY (reviewed_by_admin_id)
            REFERENCES admin_accounts(id)
            ON DELETE RESTRICT;
    ELSIF existing_deltype <> 'r' THEN
        ALTER TABLE store_kyc_submissions
            DROP CONSTRAINT fk_submission_reviewed_by_admin;
        ALTER TABLE store_kyc_submissions
            ADD CONSTRAINT fk_submission_reviewed_by_admin
            FOREIGN KEY (reviewed_by_admin_id)
            REFERENCES admin_accounts(id)
            ON DELETE RESTRICT;
    END IF;
END $$;

CREATE OR REPLACE FUNCTION prevent_audited_admin_account_delete()
RETURNS TRIGGER AS $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM store_onboarding_audit_events
        WHERE actor_type = 'ADMIN'
          AND actor_id = OLD.id
    ) THEN
        RAISE EXCEPTION 'Admin account % has permanent audit history and must be SUSPENDED or DISABLED rather than deleted.', OLD.id
            USING ERRCODE = '23503';
    END IF;
    RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_admin_accounts_preserve_audit ON admin_accounts;
CREATE TRIGGER trg_admin_accounts_preserve_audit
    BEFORE DELETE ON admin_accounts
    FOR EACH ROW EXECUTE FUNCTION prevent_audited_admin_account_delete();

-- ========================================================
-- MO-B3: Store Compliance Warnings & Enforcement (Migration 005)
-- ========================================================

-- 13. Store Compliance Warnings (per-store sequential numbering, permanent history)
CREATE TABLE IF NOT EXISTS store_compliance_warnings (
    id                          UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    merchant_id                 UUID         NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    warning_number              INT          NOT NULL CHECK (warning_number >= 1),
    violation_category          VARCHAR(60)  NOT NULL,
    severity                    VARCHAR(20)  NOT NULL
                                CHECK (severity IN ('LOW', 'MODERATE', 'HIGH', 'CRITICAL')),
    is_formal_ordinary          BOOLEAN      NOT NULL DEFAULT true,
    reason                      TEXT         NOT NULL,
    required_corrective_action  TEXT         NOT NULL,
    issued_by_admin_id          UUID         NOT NULL REFERENCES admin_accounts(id) ON DELETE RESTRICT,
    issued_at                   TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    corrective_deadline         TIMESTAMP WITH TIME ZONE NULL,
    status                      VARCHAR(20)  NOT NULL DEFAULT 'OPEN'
                                CHECK (status IN ('OPEN', 'RESOLVED')),
    escalated_at                TIMESTAMP WITH TIME ZONE NULL,
    escalated_by_admin_id       UUID         NULL REFERENCES admin_accounts(id) ON DELETE RESTRICT,
    escalation_notes            TEXT         NULL,
    resolved_by_admin_id        UUID         NULL REFERENCES admin_accounts(id) ON DELETE RESTRICT,
    resolved_at                 TIMESTAMP WITH TIME ZONE NULL,
    resolution_reason           TEXT         NULL,
    resolution_evidence_checked BOOLEAN      NOT NULL DEFAULT false,
    evidence_references         JSONB        NOT NULL DEFAULT '[]'::jsonb,
    created_at                  TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at                  TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (merchant_id, warning_number),
    CHECK (
        status = 'OPEN' OR (
            resolved_by_admin_id IS NOT NULL
            AND resolved_at IS NOT NULL
            AND resolution_reason IS NOT NULL
            AND LENGTH(TRIM(resolution_reason)) > 0
        )
    )
);

CREATE INDEX IF NOT EXISTS idx_compliance_warnings_store_status
    ON store_compliance_warnings (merchant_id, status, warning_number ASC);
CREATE INDEX IF NOT EXISTS idx_compliance_warnings_open_deadline
    ON store_compliance_warnings (status, corrective_deadline ASC NULLS LAST);

CREATE OR REPLACE FUNCTION guard_compliance_warning_immutability()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Compliance warnings cannot be deleted and must remain in permanent store history.' USING ERRCODE = '23514';
    END IF;

    IF NEW.merchant_id IS DISTINCT FROM OLD.merchant_id
       OR NEW.warning_number IS DISTINCT FROM OLD.warning_number
       OR NEW.issued_by_admin_id IS DISTINCT FROM OLD.issued_by_admin_id
       OR NEW.issued_at IS DISTINCT FROM OLD.issued_at
       OR NEW.reason IS DISTINCT FROM OLD.reason
       OR NEW.required_corrective_action IS DISTINCT FROM OLD.required_corrective_action THEN
        RAISE EXCEPTION 'Original compliance warning issuance fields are immutable.' USING ERRCODE = '23514';
    END IF;

    IF OLD.status = 'RESOLVED' THEN
        IF NEW.status IS DISTINCT FROM 'RESOLVED'
           OR NEW.resolved_by_admin_id IS DISTINCT FROM OLD.resolved_by_admin_id
           OR NEW.resolved_at IS DISTINCT FROM OLD.resolved_at
           OR NEW.resolution_reason IS DISTINCT FROM OLD.resolution_reason THEN
            RAISE EXCEPTION 'Resolved compliance warning cannot be reopened or altered.' USING ERRCODE = '23514';
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_compliance_warnings_immutable ON store_compliance_warnings;
CREATE TRIGGER trg_compliance_warnings_immutable
    BEFORE UPDATE OR DELETE ON store_compliance_warnings
    FOR EACH ROW EXECUTE FUNCTION guard_compliance_warning_immutability();

-- 14. Append-only Owner Corrective Responses
CREATE TABLE IF NOT EXISTS store_compliance_warning_responses (
    id                               UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    warning_id                       UUID         NOT NULL REFERENCES store_compliance_warnings(id) ON DELETE RESTRICT,
    merchant_id                      UUID         NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    responded_by_seller_account_id   UUID         NOT NULL REFERENCES seller_accounts(id) ON DELETE RESTRICT,
    response_message                 TEXT         NOT NULL,
    evidence_references              JSONB        NOT NULL DEFAULT '[]'::jsonb,
    created_at                       TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_compliance_responses_warning
    ON store_compliance_warning_responses (warning_id, created_at ASC);

CREATE OR REPLACE RULE no_update_compliance_responses AS
    ON UPDATE TO store_compliance_warning_responses DO INSTEAD NOTHING;
CREATE OR REPLACE RULE no_delete_compliance_responses AS
    ON DELETE TO store_compliance_warning_responses DO INSTEAD NOTHING;

-- Foreign keys for suspension/reactivation actors on store_onboarding_profiles
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_profile_suspended_by_admin') THEN
        ALTER TABLE store_onboarding_profiles
            ADD CONSTRAINT fk_profile_suspended_by_admin
            FOREIGN KEY (suspended_by_admin_id) REFERENCES admin_accounts(id) ON DELETE RESTRICT;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_profile_reactivated_by_admin') THEN
        ALTER TABLE store_onboarding_profiles
            ADD CONSTRAINT fk_profile_reactivated_by_admin
            FOREIGN KEY (last_reactivated_by_admin_id) REFERENCES admin_accounts(id) ON DELETE RESTRICT;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_profile_suspension_responded_by') THEN
        ALTER TABLE store_onboarding_profiles
            ADD CONSTRAINT fk_profile_suspension_responded_by
            FOREIGN KEY (owner_suspension_responded_by) REFERENCES seller_accounts(id) ON DELETE RESTRICT;
    END IF;
END $$;

CREATE OR REPLACE FUNCTION prevent_opening_suspended_store()
RETURNS TRIGGER AS $$
DECLARE
    prof_status VARCHAR(30);
BEGIN
    IF NEW.is_open = true THEN
        SELECT status INTO prof_status
        FROM store_onboarding_profiles
        WHERE merchant_id = NEW.id;

        IF prof_status = 'SUSPENDED' THEN
            RAISE EXCEPTION 'Suspended store (%) cannot be opened until explicitly reactivated by Admin.', NEW.id
                USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_merchants_block_open_when_suspended ON merchants;
CREATE TRIGGER trg_merchants_block_open_when_suspended
    BEFORE INSERT OR UPDATE OF is_open ON merchants
    FOR EACH ROW EXECUTE FUNCTION prevent_opening_suspended_store();

-- ========================================================
-- MO-B2 / MO-B3 / MO-B4: Durable Notification Outbox &
-- Owner In-App Notifications (Migrations 004 + 005 + 006)
-- ========================================================

-- 15. Owner / Admin Notification Events (written transactionally; reliably delivered in MO-B4)
CREATE TABLE IF NOT EXISTS owner_notification_events (
    id                                   UUID                     PRIMARY KEY DEFAULT uuid_generate_v4(),
    merchant_id                          UUID                     NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    submission_id                        UUID                     NULL REFERENCES store_kyc_submissions(id) ON DELETE RESTRICT,
    submission_version                   INT                      NULL,
    warning_id                           UUID                     NULL REFERENCES store_compliance_warnings(id) ON DELETE RESTRICT,
    owner_seller_account_id              UUID                     NULL REFERENCES seller_accounts(id) ON DELETE RESTRICT,
    recipient_role                       VARCHAR(20)              NOT NULL DEFAULT 'OWNER'
                                         CONSTRAINT chk_owner_notification_recipient_role CHECK (recipient_role IN ('OWNER', 'ADMIN', 'BUYER')),
    CONSTRAINT chk_owner_notification_recipient_actor CHECK (
        recipient_role = 'BUYER' OR owner_seller_account_id IS NOT NULL
    ),
    event_type                           VARCHAR(60)              NOT NULL,
    CONSTRAINT chk_owner_notification_event_type CHECK (event_type IN (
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
                                         )),
    payload                              JSONB                    NOT NULL,
    delivery_status                      VARCHAR(24)              NOT NULL DEFAULT 'PENDING'
                                         CONSTRAINT chk_owner_notification_delivery_status CHECK (delivery_status IN (
                                             'PENDING',
                                             'PROCESSING',
                                             'RETRYING',
                                             'DELIVERED',
                                             'SENT',
                                             'TERMINAL_FAILED',
                                             'FAILED',
                                             'CANCELLED'
                                         )),
    delivery_attempts                    INT                      NOT NULL DEFAULT 0,
    max_attempts                         INT                      NOT NULL DEFAULT 5
                                         CHECK (max_attempts >= 1 AND max_attempts <= 25),
    next_attempt_at                      TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    locked_by                            VARCHAR(120)             NULL,
    lease_expires_at                     TIMESTAMP WITH TIME ZONE NULL,
    processing_started_at                TIMESTAMP WITH TIME ZONE NULL,
    last_attempted_at                    TIMESTAMP WITH TIME ZONE NULL,
    last_error                           TEXT                     NULL,
    failed_at                            TIMESTAMP WITH TIME ZONE NULL,
    replayed_at                          TIMESTAMP WITH TIME ZONE NULL,
    replayed_by_admin_id                 UUID                     NULL REFERENCES admin_accounts(id) ON DELETE RESTRICT,
    resolved_recipient_seller_account_id UUID                     NULL REFERENCES seller_accounts(id) ON DELETE RESTRICT,
    in_app_status                        VARCHAR(30)              NOT NULL DEFAULT 'PENDING'
                                         CHECK (in_app_status IN ('PENDING', 'DELIVERED', 'SKIPPED_ADMIN_EVENT', 'FAILED')),
    email_status                         VARCHAR(30)              NOT NULL DEFAULT 'PENDING'
                                         CHECK (email_status IN ('PENDING', 'SENT', 'UNCONFIGURED', 'NO_RECIPIENT_EMAIL', 'FAILED', 'SKIPPED_ADMIN_EVENT')),
    email_error                          TEXT                     NULL,
    email_sent_at                        TIMESTAMP WITH TIME ZONE NULL,
    created_at                           TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at                           TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    dispatched_at                        TIMESTAMP WITH TIME ZONE NULL
);

CREATE INDEX IF NOT EXISTS idx_owner_notif_pending
    ON owner_notification_events (delivery_status, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_owner_notif_merchant
    ON owner_notification_events (merchant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_owner_notif_claimable
    ON owner_notification_events (delivery_status, next_attempt_at ASC, created_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_owner_notif_stream_order
    ON owner_notification_events (merchant_id, recipient_role, created_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_owner_notif_lease
    ON owner_notification_events (delivery_status, lease_expires_at ASC);

-- 16. Durable Owner-facing in-app notification inbox (idempotent per outbox event)
CREATE TABLE IF NOT EXISTS owner_notifications (
    id                          UUID                     PRIMARY KEY DEFAULT uuid_generate_v4(),
    outbox_event_id             UUID                     NOT NULL UNIQUE REFERENCES owner_notification_events(id) ON DELETE RESTRICT,
    merchant_id                 UUID                     NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    recipient_seller_account_id UUID                     NOT NULL REFERENCES seller_accounts(id) ON DELETE RESTRICT,
    event_type                  VARCHAR(60)              NOT NULL,
    title                       VARCHAR(200)             NOT NULL,
    message                     TEXT                     NOT NULL,
    submission_id               UUID                     NULL REFERENCES store_kyc_submissions(id) ON DELETE RESTRICT,
    submission_version          INT                      NULL,
    warning_id                  UUID                     NULL REFERENCES store_compliance_warnings(id) ON DELETE RESTRICT,
    metadata                    JSONB                    NOT NULL DEFAULT '{}'::jsonb,
    is_read                     BOOLEAN                  NOT NULL DEFAULT false,
    read_at                     TIMESTAMP WITH TIME ZONE NULL,
    created_at                  TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_owner_notifications_recipient_created
    ON owner_notifications (recipient_seller_account_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_owner_notifications_store_recipient_unread
    ON owner_notifications (merchant_id, recipient_seller_account_id, is_read, created_at DESC, id DESC);

CREATE OR REPLACE FUNCTION guard_owner_notification_immutability()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Owner notifications cannot be deleted and must remain in permanent store history.'
            USING ERRCODE = '23514';
    END IF;

    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.outbox_event_id IS DISTINCT FROM OLD.outbox_event_id
       OR NEW.merchant_id IS DISTINCT FROM OLD.merchant_id
       OR NEW.recipient_seller_account_id IS DISTINCT FROM OLD.recipient_seller_account_id
       OR NEW.event_type IS DISTINCT FROM OLD.event_type
       OR NEW.title IS DISTINCT FROM OLD.title
       OR NEW.message IS DISTINCT FROM OLD.message
       OR NEW.submission_id IS DISTINCT FROM OLD.submission_id
       OR NEW.submission_version IS DISTINCT FROM OLD.submission_version
       OR NEW.warning_id IS DISTINCT FROM OLD.warning_id
       OR NEW.metadata IS DISTINCT FROM OLD.metadata
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION 'Owner notification content and attribution fields are immutable.'
            USING ERRCODE = '23514';
    END IF;

    IF OLD.is_read = true AND NEW.is_read IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'Read notifications cannot be marked unread.'
            USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_owner_notifications_immutable ON owner_notifications;
CREATE TRIGGER trg_owner_notifications_immutable
    BEFORE UPDATE OR DELETE ON owner_notifications
    FOR EACH ROW EXECUTE FUNCTION guard_owner_notification_immutability();

-- ========================================================
-- Phase 2.1A: Grocery Catalogue & Store-Specific Products (Migration 007)
-- ========================================================

-- 17. Global Catalogue Products (shared identity across stores)
CREATE TABLE IF NOT EXISTS catalogue_products (
    id              UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    name            VARCHAR(200) NOT NULL,
    normalized_name VARCHAR(200) NOT NULL,
    brand           VARCHAR(120),
    category        VARCHAR(80)  NOT NULL,
    description     TEXT,
    barcode         VARCHAR(80),
    image_url       TEXT         NULL,
    CONSTRAINT chk_catalogue_products_image_url_https CHECK (
        image_url IS NULL OR (
            char_length(btrim(image_url)) >= 10
            AND char_length(image_url) <= 1000
            AND image_url ~* '^https://[^[:space:]]+$'
        )
    ),
    attributes      JSONB        NOT NULL DEFAULT '{}'::jsonb,
    status          VARCHAR(20)  NOT NULL DEFAULT 'ACTIVE'
                    CHECK (status IN ('ACTIVE', 'ARCHIVED', 'MERGED')),
    created_by_type VARCHAR(20)  NOT NULL DEFAULT 'ADMIN'
                    CHECK (created_by_type IN ('ADMIN', 'SELLER')),
    created_at      TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at      TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_catalogue_products_barcode
    ON catalogue_products (barcode) WHERE barcode IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_catalogue_products_search
    ON catalogue_products (category, status, normalized_name);

-- 18. Global Catalogue Product Variants
CREATE TABLE IF NOT EXISTS catalogue_product_variants (
    id              UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    product_id      UUID         NOT NULL REFERENCES catalogue_products(id) ON DELETE RESTRICT,
    name            VARCHAR(160) NOT NULL,
    normalized_name VARCHAR(160) NOT NULL,
    barcode         VARCHAR(80),
    image_url       TEXT         NULL,
    CONSTRAINT chk_catalogue_products_image_url_https CHECK (
        image_url IS NULL OR (
            char_length(btrim(image_url)) >= 10
            AND char_length(image_url) <= 1000
            AND image_url ~* '^https://[^[:space:]]+$'
        )
    ),
    attributes      JSONB        NOT NULL DEFAULT '{}'::jsonb,
    status          VARCHAR(20)  NOT NULL DEFAULT 'ACTIVE'
                    CHECK (status IN ('ACTIVE', 'ARCHIVED')),
    created_at      TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (product_id, normalized_name),
    CONSTRAINT uq_catalogue_product_variants_id_product UNIQUE (id, product_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_catalogue_variants_barcode
    ON catalogue_product_variants (barcode) WHERE barcode IS NOT NULL;

-- 19. Store-Specific Products (merchant-authored identity isolated per store)
CREATE TABLE IF NOT EXISTS store_specific_products (
    id                           UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    merchant_id                  UUID         NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    name                         VARCHAR(200) NOT NULL,
    normalized_name              VARCHAR(200) NOT NULL,
    description                  TEXT,
    category                     VARCHAR(80)  NOT NULL,
    barcode                      VARCHAR(80),
    attributes                   JSONB        NOT NULL DEFAULT '{}'::jsonb,
    images                       JSONB        NOT NULL DEFAULT '[]'::jsonb,
    status                       VARCHAR(20)  NOT NULL DEFAULT 'ACTIVE'
                                 CHECK (status IN ('ACTIVE', 'ARCHIVED')),
    created_by_seller_account_id UUID         NOT NULL REFERENCES seller_accounts(id) ON DELETE RESTRICT,
    created_at                   TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at                   TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (merchant_id, normalized_name),
    CONSTRAINT uq_store_specific_products_id_merchant UNIQUE (id, merchant_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_store_specific_barcode
    ON store_specific_products (merchant_id, barcode) WHERE barcode IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_store_specific_products_store
    ON store_specific_products (merchant_id, status, category);

-- 20. Store-Specific Product Variants
CREATE TABLE IF NOT EXISTS store_specific_product_variants (
    id               UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    store_product_id UUID         NOT NULL REFERENCES store_specific_products(id) ON DELETE RESTRICT,
    name             VARCHAR(160) NOT NULL,
    normalized_name  VARCHAR(160) NOT NULL,
    barcode          VARCHAR(80),
    attributes       JSONB        NOT NULL DEFAULT '{}'::jsonb,
    status           VARCHAR(20)  NOT NULL DEFAULT 'ACTIVE'
                     CHECK (status IN ('ACTIVE', 'ARCHIVED')),
    created_at       TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (store_product_id, normalized_name),
    CONSTRAINT uq_store_specific_variants_id_product UNIQUE (id, store_product_id)
);

-- 21. Store Product Listings (references exactly one source: global OR store-specific)
CREATE TABLE IF NOT EXISTS store_product_listings (
    id                           UUID           PRIMARY KEY DEFAULT uuid_generate_v4(),
    merchant_id                  UUID           NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    catalogue_product_id         UUID           NULL REFERENCES catalogue_products(id) ON DELETE RESTRICT,
    catalogue_variant_id         UUID           NULL REFERENCES catalogue_product_variants(id) ON DELETE RESTRICT,
    store_specific_product_id    UUID           NULL REFERENCES store_specific_products(id) ON DELETE RESTRICT,
    store_specific_variant_id    UUID           NULL REFERENCES store_specific_product_variants(id) ON DELETE RESTRICT,
    title                        VARCHAR(200)   NOT NULL,
    description_override         TEXT,
    price                        NUMERIC(10,2)  NOT NULL CHECK (price >= 0),
    images                       JSONB          NOT NULL DEFAULT '[]'::jsonb,
    is_available                 BOOLEAN        NOT NULL DEFAULT true,
    status                       VARCHAR(20)    NOT NULL DEFAULT 'ACTIVE'
                                 CHECK (status IN ('ACTIVE', 'ARCHIVED')),
    created_by_seller_account_id UUID           NOT NULL REFERENCES seller_accounts(id) ON DELETE RESTRICT,
    created_at                   TIMESTAMPTZ    NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at                   TIMESTAMPTZ    NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_listing_one_product_source CHECK (
        (catalogue_product_id IS NOT NULL AND store_specific_product_id IS NULL)
        OR (catalogue_product_id IS NULL AND store_specific_product_id IS NOT NULL)
    ),
    CONSTRAINT chk_listing_catalogue_variant_requires_product CHECK (
        catalogue_variant_id IS NULL OR catalogue_product_id IS NOT NULL
    ),
    CONSTRAINT chk_listing_store_variant_requires_product CHECK (
        store_specific_variant_id IS NULL OR store_specific_product_id IS NOT NULL
    ),
    CONSTRAINT fk_listing_catalogue_variant_parent FOREIGN KEY (catalogue_variant_id, catalogue_product_id)
        REFERENCES catalogue_product_variants(id, product_id) ON DELETE RESTRICT,
    CONSTRAINT fk_listing_store_product_owner FOREIGN KEY (store_specific_product_id, merchant_id)
        REFERENCES store_specific_products(id, merchant_id) ON DELETE RESTRICT,
    CONSTRAINT fk_listing_store_variant_parent FOREIGN KEY (store_specific_variant_id, store_specific_product_id)
        REFERENCES store_specific_product_variants(id, store_product_id) ON DELETE RESTRICT,
    CONSTRAINT uq_store_product_listings_id_merchant UNIQUE (id, merchant_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_store_global_listing
    ON store_product_listings (merchant_id, catalogue_product_id, catalogue_variant_id)
    NULLS NOT DISTINCT
    WHERE status = 'ACTIVE' AND catalogue_product_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_store_specific_listing
    ON store_product_listings (merchant_id, store_specific_product_id, store_specific_variant_id)
    NULLS NOT DISTINCT
    WHERE status = 'ACTIVE' AND store_specific_product_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_store_product_listings_store
    ON store_product_listings (merchant_id, status, is_available);
CREATE INDEX IF NOT EXISTS idx_store_listings_global_active
    ON store_product_listings (catalogue_product_id, merchant_id)
    WHERE status = 'ACTIVE' AND is_available = true AND catalogue_product_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_store_listings_store_prod_active
    ON store_product_listings (store_specific_product_id, merchant_id)
    WHERE status = 'ACTIVE' AND is_available = true AND store_specific_product_id IS NOT NULL;

-- 22. Catalogue Admin Audit Events
CREATE TABLE IF NOT EXISTS catalogue_admin_audit_events (
    id                UUID        PRIMARY KEY DEFAULT uuid_generate_v4(),
    admin_id          UUID        NOT NULL REFERENCES admin_accounts(id) ON DELETE RESTRICT,
    event_type        VARCHAR(50) NOT NULL,
    source_product_id UUID        REFERENCES catalogue_products(id) ON DELETE RESTRICT,
    target_product_id UUID        REFERENCES catalogue_products(id) ON DELETE RESTRICT,
    metadata          JSONB       NOT NULL DEFAULT '{}'::jsonb,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ========================================================
-- Phase 2.2A: Inventory Foundation & Online Stock Allocation (Migration 010)
-- ========================================================

-- 23. Supplier Receipt Headers (audit record of reported shop deliveries)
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

-- 24. Supplier Receipt Line Items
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

-- 25. Store Listing Inventory Balance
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
    id                           UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    merchant_id                  UUID         NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    listing_id                   UUID         NOT NULL,
    movement_type                VARCHAR(40)  NOT NULL CHECK (movement_type IN (
                                     'ONLINE_ALLOCATION',
                                     'ALLOCATION_REDUCTION',
                                     'WALK_IN_CONSUMPTION',
                                     'DAMAGE_EXPIRY',
                                     'CORRECTION'
                                 )),
    quantity_delta               INT          NOT NULL CHECK (quantity_delta <> 0),
    previous_allocated_quantity  INT          NOT NULL CHECK (previous_allocated_quantity >= 0),
    resulting_allocated_quantity INT          NOT NULL CHECK (resulting_allocated_quantity >= 0),
    reserved_quantity_snapshot   INT          NOT NULL CHECK (reserved_quantity_snapshot >= 0),
    reason                       VARCHAR(200) NULL,
    notes                        TEXT         NULL,
    actor_seller_account_id      UUID         NOT NULL REFERENCES seller_accounts(id) ON DELETE RESTRICT,
    supplier_receipt_item_id     UUID         NULL,
    idempotency_key              VARCHAR(120) NULL CHECK (idempotency_key IS NULL OR char_length(btrim(idempotency_key)) >= 1),
    created_at                   TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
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

-- ========================================================
-- Phase 2.3A: Cart, Checkout, Orders & Atomic Inventory Reservation (Migration 011)
-- ========================================================

-- 27. Buyer Carts (single active cart per buyer across stores)
CREATE TABLE IF NOT EXISTS buyer_carts (
    id              UUID        PRIMARY KEY DEFAULT uuid_generate_v4(),
    buyer_id        UUID        NOT NULL,
    store_id        UUID        NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    status          VARCHAR(16) NOT NULL DEFAULT 'ACTIVE'
                    CHECK (status IN ('ACTIVE', 'CHECKED_OUT', 'ABANDONED')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_buyer_carts_one_active_per_buyer
    ON buyer_carts (buyer_id)
    WHERE status = 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_buyer_carts_buyer_status
    ON buyer_carts (buyer_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_buyer_carts_store_status
    ON buyer_carts (store_id, status, updated_at DESC);

-- 28. Cart Items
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

-- 29. Buyer Orders
CREATE TABLE IF NOT EXISTS buyer_orders (
    id                             UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    buyer_id                       UUID         NOT NULL,
    store_id                       UUID         NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    buyer_snapshot                 JSONB        NOT NULL DEFAULT '{}'::jsonb,
    address_snapshot               JSONB        NOT NULL DEFAULT '{}'::jsonb,
    payment_method                 VARCHAR(8)   NOT NULL CHECK (payment_method IN ('UPI', 'COD')),
    payment_status                 VARCHAR(16)  NOT NULL DEFAULT 'PENDING'
                                   CHECK (payment_status IN ('PENDING', 'COMPLETED', 'FAILED')),
    status                         VARCHAR(16)  NOT NULL DEFAULT 'PENDING',
    CONSTRAINT chk_buyer_orders_status CHECK (status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'CANCELLED', 'EXPIRED')),
    subtotal_minor                 INT          NOT NULL DEFAULT 0 CHECK (subtotal_minor >= 0),
    delivery_fee_status            VARCHAR(24)  NOT NULL DEFAULT 'UNCONFIGURED'
                                   CHECK (delivery_fee_status IN ('UNCONFIGURED', 'CONFIGURED')),
    delivery_fee_minor             INT          NULL CHECK (delivery_fee_minor IS NULL OR delivery_fee_minor >= 0),
    total_minor                    INT          NOT NULL CHECK (total_minor >= 0),
    fulfilment_option              VARCHAR(24)  NOT NULL DEFAULT 'PRIORITY_DELIVERY',
    CONSTRAINT chk_buyer_orders_fulfilment_option CHECK (
        fulfilment_option IN ('PRIORITY_DELIVERY', 'ECO_DELIVERY', 'STORE_PICKUP')
    ),
    fulfilment_approval_status     VARCHAR(24)  NOT NULL DEFAULT 'NOT_APPLICABLE',
    CONSTRAINT chk_buyer_orders_fulfilment_approval_status CHECK (
        fulfilment_approval_status IN ('NOT_APPLICABLE', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED')
    ),
    fulfilment_stage               VARCHAR(32)  NOT NULL DEFAULT 'PLACED',
    CONSTRAINT chk_buyer_orders_fulfilment_stage CHECK (
        fulfilment_stage IN (
            'PLACED',
            'AWAITING_PAYMENT',
            'PAID_AWAITING_APPROVAL',
            'DEMO_PAID_AWAITING_APPROVAL',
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
        )
    ),
    rejection_reason               TEXT         NULL,
    accepted_by_seller_account_id  UUID         NULL REFERENCES seller_accounts(id) ON DELETE RESTRICT,
    accepted_at                    TIMESTAMPTZ  NULL,
    rejected_by_seller_account_id  UUID         NULL REFERENCES seller_accounts(id) ON DELETE RESTRICT,
    rejected_at                    TIMESTAMPTZ  NULL,
    cancelled_at                   TIMESTAMPTZ  NULL,
    payment_captured_at            TIMESTAMPTZ  NULL,
    payment_due_at                 TIMESTAMPTZ  NULL,
    payment_reminder_sent_at       TIMESTAMPTZ  NULL,
    payment_expired_at             TIMESTAMPTZ  NULL,
    expiry_locked_by               VARCHAR(120) NULL,
    expiry_lease_expires_at        TIMESTAMPTZ  NULL,
    packing_started_at             TIMESTAMPTZ  NULL,
    packing_started_by             UUID         NULL REFERENCES seller_accounts(id) ON DELETE RESTRICT,
    ready_for_collection_at        TIMESTAMPTZ  NULL,
    collected_at                   TIMESTAMPTZ  NULL,
    collected_confirmed_by         UUID         NULL REFERENCES seller_accounts(id) ON DELETE RESTRICT,
    fulfilment_approved_at         TIMESTAMPTZ  NULL,
    fulfilment_approved_by         UUID         NULL REFERENCES admin_accounts(id) ON DELETE RESTRICT,
    fulfilment_rejected_at         TIMESTAMPTZ  NULL,
    fulfilment_rejected_by         UUID         NULL REFERENCES admin_accounts(id) ON DELETE RESTRICT,
    fulfilment_rejection_reason    TEXT         NULL,
    late_capture_reconciliation_required BOOLEAN NOT NULL DEFAULT false,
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

CREATE INDEX IF NOT EXISTS idx_buyer_orders_payment_expiry
    ON buyer_orders (status, payment_method, payment_status, payment_due_at)
    WHERE status = 'ACCEPTED' AND payment_method = 'UPI' AND payment_status = 'PENDING' AND payment_due_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_buyer_orders_fulfilment_approval
    ON buyer_orders (fulfilment_approval_status, payment_status, placed_at ASC);

CREATE INDEX IF NOT EXISTS idx_buyer_orders_fulfilment_option_stage
    ON buyer_orders (fulfilment_option, fulfilment_stage, updated_at DESC);

-- 30. Order Items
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

-- 31. Order Reservations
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

-- 32. Reservation Events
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

-- 33. Durable Buyer In-App Notifications (idempotent per outbox event)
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

-- ========================================================
-- Phase 2.4A: Merchant Subscription Billing (Migration 012)
-- ========================================================

-- 35. Merchant Subscription Plans (Admin-configured, provider-linked)
CREATE TABLE IF NOT EXISTS merchant_subscription_plans (
    id                      UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    plan_code               VARCHAR(64)  NOT NULL CHECK (char_length(btrim(plan_code)) >= 2),
    display_name            VARCHAR(160) NOT NULL CHECK (char_length(btrim(display_name)) >= 2),
    description             TEXT         NULL,
    billing_period          VARCHAR(12)  NOT NULL CHECK (billing_period IN ('MONTHLY', 'YEARLY')),
    interval_count          INT          NOT NULL DEFAULT 1 CHECK (interval_count >= 1 AND interval_count <= 12),
    price_minor             INT          NOT NULL CHECK (price_minor > 0),
    currency                CHAR(3)      NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
    provider_env            VARCHAR(8)   NOT NULL CHECK (provider_env IN ('test', 'live')),
    razorpay_plan_id        VARCHAR(80)  NOT NULL CHECK (char_length(btrim(razorpay_plan_id)) >= 6),
    status                  VARCHAR(16)  NOT NULL DEFAULT 'DRAFT'
                            CHECK (status IN ('DRAFT', 'ACTIVE', 'ARCHIVED')),
    provider_verified_at    TIMESTAMPTZ  NULL,
    provider_plan_snapshot  JSONB        NOT NULL DEFAULT '{}'::jsonb,
    created_by_admin_id     UUID         NOT NULL REFERENCES admin_accounts(id) ON DELETE RESTRICT,
    archived_by_admin_id    UUID         NULL REFERENCES admin_accounts(id) ON DELETE RESTRICT,
    archived_at             TIMESTAMPTZ  NULL,
    created_at              TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at              TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_merchant_sub_plans_code
    ON merchant_subscription_plans (UPPER(BTRIM(plan_code)));

CREATE UNIQUE INDEX IF NOT EXISTS uq_merchant_sub_plans_rzp_env_plan
    ON merchant_subscription_plans (provider_env, razorpay_plan_id);

CREATE INDEX IF NOT EXISTS idx_merchant_sub_plans_status_env
    ON merchant_subscription_plans (provider_env, status, created_at DESC);

CREATE OR REPLACE FUNCTION guard_subscription_plan_pricing_immutability()
RETURNS TRIGGER AS $$
BEGIN
    IF OLD.provider_verified_at IS NOT NULL THEN
        IF NEW.billing_period IS DISTINCT FROM OLD.billing_period
           OR NEW.interval_count IS DISTINCT FROM OLD.interval_count
           OR NEW.price_minor IS DISTINCT FROM OLD.price_minor
           OR NEW.currency IS DISTINCT FROM OLD.currency
           OR NEW.provider_env IS DISTINCT FROM OLD.provider_env
           OR NEW.razorpay_plan_id IS DISTINCT FROM OLD.razorpay_plan_id THEN
            RAISE EXCEPTION 'Verified subscription plan pricing, billing interval, currency, and provider plan ID are immutable. Create a new plan version for pricing changes.'
                USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_merchant_sub_plans_immutable_pricing ON merchant_subscription_plans;
CREATE TRIGGER trg_merchant_sub_plans_immutable_pricing
    BEFORE UPDATE ON merchant_subscription_plans
    FOR EACH ROW EXECUTE FUNCTION guard_subscription_plan_pricing_immutability();

-- 36. Store Subscriptions
CREATE TABLE IF NOT EXISTS store_subscriptions (
    id                             UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    merchant_id                    UUID         NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    plan_id                        UUID         NOT NULL REFERENCES merchant_subscription_plans(id) ON DELETE RESTRICT,
    created_by_seller_account_id   UUID         NOT NULL REFERENCES seller_accounts(id) ON DELETE RESTRICT,
    provider                       VARCHAR(24)  NOT NULL DEFAULT 'RAZORPAY' CHECK (provider = 'RAZORPAY'),
    provider_env                   VARCHAR(8)   NOT NULL CHECK (provider_env IN ('test', 'live')),
    razorpay_subscription_id       VARCHAR(80)  NULL,
    provider_status                VARCHAR(24)  NOT NULL DEFAULT 'PENDING_INIT'
                                   CHECK (provider_status IN (
                                       'PENDING_INIT',
                                       'FAILED_INIT',
                                       'created',
                                       'authenticated',
                                       'active',
                                       'pending',
                                       'halted',
                                       'cancelled',
                                       'completed',
                                       'expired'
                                   )),
    local_status                   VARCHAR(36)  NOT NULL DEFAULT 'AWAITING_AUTHORISATION'
                                   CHECK (local_status IN (
                                       'AWAITING_AUTHORISATION',
                                       'AUTHORISED_PENDING_ACTIVATION',
                                       'ACTIVE',
                                       'PAYMENT_ATTENTION_REQUIRED',
                                       'HALTED',
                                       'CANCELLED',
                                       'COMPLETED',
                                       'EXPIRED',
                                       'CREATION_FAILED'
                                   )),
    plan_code_snapshot             VARCHAR(64)  NOT NULL,
    plan_name_snapshot             VARCHAR(160) NOT NULL,
    billing_period_snapshot        VARCHAR(12)  NOT NULL CHECK (billing_period_snapshot IN ('MONTHLY', 'YEARLY')),
    interval_count_snapshot        INT          NOT NULL CHECK (interval_count_snapshot >= 1),
    price_minor_snapshot           INT          NOT NULL CHECK (price_minor_snapshot > 0),
    currency_snapshot              CHAR(3)      NOT NULL DEFAULT 'INR',
    total_count                    INT          NOT NULL CHECK (total_count >= 1),
    paid_count                     INT          NOT NULL DEFAULT 0 CHECK (paid_count >= 0),
    short_url                      TEXT         NULL,
    cancel_at_cycle_end            BOOLEAN      NOT NULL DEFAULT false,
    idempotency_key                VARCHAR(120) NULL CHECK (idempotency_key IS NULL OR char_length(btrim(idempotency_key)) >= 1),
    last_event_created_at          BIGINT       NULL,
    last_provider_synced_at        TIMESTAMPTZ  NULL,
    current_start                  TIMESTAMPTZ  NULL,
    current_end                    TIMESTAMPTZ  NULL,
    next_charge_at                 TIMESTAMPTZ  NULL,
    activated_at                   TIMESTAMPTZ  NULL,
    halted_at                      TIMESTAMPTZ  NULL,
    cancelled_at                   TIMESTAMPTZ  NULL,
    ended_at                       TIMESTAMPTZ  NULL,
    provider_error_summary         VARCHAR(300) NULL,
    created_at                     TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at                     TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_store_subscriptions_id_merchant UNIQUE (id, merchant_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_store_subscriptions_one_current
    ON store_subscriptions (merchant_id)
    WHERE local_status IN (
        'AWAITING_AUTHORISATION',
        'AUTHORISED_PENDING_ACTIVATION',
        'ACTIVE',
        'PAYMENT_ATTENTION_REQUIRED',
        'HALTED'
    );

CREATE UNIQUE INDEX IF NOT EXISTS uq_store_subscriptions_rzp_id
    ON store_subscriptions (provider_env, razorpay_subscription_id)
    WHERE razorpay_subscription_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_store_subscriptions_idempotency
    ON store_subscriptions (merchant_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_store_subscriptions_merchant_created
    ON store_subscriptions (merchant_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_store_subscriptions_plan_status
    ON store_subscriptions (plan_id, local_status);

-- 37. Subscription Invoices / Payments
CREATE TABLE IF NOT EXISTS subscription_invoices (
    id                       UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    subscription_id          UUID         NOT NULL,
    merchant_id              UUID         NOT NULL,
    provider_env             VARCHAR(8)   NOT NULL CHECK (provider_env IN ('test', 'live')),
    razorpay_invoice_id      VARCHAR(80)  NULL,
    razorpay_payment_id      VARCHAR(80)  NULL,
    amount_minor             INT          NOT NULL CHECK (amount_minor >= 0),
    currency                 CHAR(3)      NOT NULL DEFAULT 'INR',
    status                   VARCHAR(24)  NOT NULL CHECK (status IN ('CHARGED', 'PAID', 'FAILED', 'PENDING')),
    billing_start            TIMESTAMPTZ  NULL,
    billing_end              TIMESTAMPTZ  NULL,
    paid_at                  TIMESTAMPTZ  NULL,
    provider_payload_summary JSONB        NOT NULL DEFAULT '{}'::jsonb,
    created_at               TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at               TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_sub_invoice_subscription_store FOREIGN KEY (subscription_id, merchant_id)
        REFERENCES store_subscriptions(id, merchant_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_sub_invoices_rzp_payment
    ON subscription_invoices (provider_env, razorpay_payment_id)
    WHERE razorpay_payment_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_sub_invoices_rzp_invoice
    ON subscription_invoices (provider_env, razorpay_invoice_id, status)
    WHERE razorpay_invoice_id IS NOT NULL AND razorpay_payment_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_sub_invoices_store_created
    ON subscription_invoices (merchant_id, created_at DESC, id DESC);

-- 38. Razorpay Webhook Inbox
CREATE TABLE IF NOT EXISTS razorpay_webhook_events (
    id                       UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    provider_env             VARCHAR(8)   NOT NULL CHECK (provider_env IN ('test', 'live')),
    razorpay_event_id        VARCHAR(120) NOT NULL CHECK (char_length(btrim(razorpay_event_id)) >= 1),
    event_name               VARCHAR(80)  NOT NULL,
    entity_subscription_id   VARCHAR(80)  NULL,
    event_created_at         BIGINT       NULL,
    verified_payload         JSONB        NOT NULL,
    signature_verified       BOOLEAN      NOT NULL DEFAULT true CHECK (signature_verified = true),
    processing_status        VARCHAR(24)  NOT NULL DEFAULT 'PENDING'
                             CHECK (processing_status IN ('PENDING', 'PROCESSING', 'RETRYING', 'PROCESSED', 'IGNORED_UNKNOWN', 'TERMINAL_FAILED')),
    processing_attempts      INT          NOT NULL DEFAULT 0 CHECK (processing_attempts >= 0),
    max_attempts             INT          NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
    locked_by                VARCHAR(100) NULL,
    lease_expires_at         TIMESTAMPTZ  NULL,
    next_attempt_at          TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_error               TEXT         NULL,
    received_at              TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    processed_at             TIMESTAMPTZ  NULL,
    updated_at               TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_rzp_webhook_env_event_id UNIQUE (provider_env, razorpay_event_id)
);

CREATE INDEX IF NOT EXISTS idx_rzp_webhook_worker_queue
    ON razorpay_webhook_events (processing_status, next_attempt_at ASC, received_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_rzp_webhook_subscription_id
    ON razorpay_webhook_events (provider_env, entity_subscription_id)
    WHERE entity_subscription_id IS NOT NULL;

-- 39. Subscription Plan Admin Audit Log
CREATE TABLE IF NOT EXISTS subscription_admin_audit_events (
    id         UUID        PRIMARY KEY DEFAULT uuid_generate_v4(),
    admin_id   UUID        NOT NULL REFERENCES admin_accounts(id) ON DELETE RESTRICT,
    plan_id    UUID        NOT NULL REFERENCES merchant_subscription_plans(id) ON DELETE RESTRICT,
    event_type VARCHAR(60) NOT NULL,
    metadata   JSONB       NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_sub_admin_audit_plan
    ON subscription_admin_audit_events (plan_id, created_at DESC);

-- 40. Order Payment Attempts (Phase 2.4B: local-first Razorpay UPI attempts)
CREATE TABLE IF NOT EXISTS order_payment_attempts (
    id                       UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    order_id                 UUID         NOT NULL,
    buyer_id                 UUID         NOT NULL,
    merchant_id              UUID         NOT NULL,
    provider                 VARCHAR(16)  NOT NULL DEFAULT 'RAZORPAY'
                             CHECK (provider = 'RAZORPAY'),
    provider_env             VARCHAR(8)   NOT NULL CHECK (provider_env IN ('test', 'live')),
    payment_method           VARCHAR(8)   NOT NULL DEFAULT 'UPI' CHECK (payment_method = 'UPI'),
    currency                 CHAR(3)      NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
    amount_minor             INT          NOT NULL CHECK (amount_minor > 0),
    status                   VARCHAR(28)  NOT NULL DEFAULT 'CREATED'
                             CHECK (status IN (
                                 'CREATED',
                                 'PENDING',
                                 'AUTHORIZED',
                                 'CAPTURED',
                                 'FAILED',
                                 'CANCELLED',
                                 'EXPIRED',
                                 'RECONCILIATION_REQUIRED'
                             )),
    attempt_number           INT          NOT NULL DEFAULT 1 CHECK (attempt_number >= 1),
    idempotency_key          VARCHAR(120) NULL
                             CHECK (idempotency_key IS NULL OR char_length(btrim(idempotency_key)) >= 1),
    local_reference          UUID         NOT NULL DEFAULT uuid_generate_v4(),
    razorpay_order_id        VARCHAR(80)  NULL,
    razorpay_payment_id      VARCHAR(80)  NULL,
    provider_status          VARCHAR(40)  NULL,
    provider_payload_summary JSONB        NOT NULL DEFAULT '{}'::jsonb,
    failure_code             VARCHAR(80)  NULL,
    failure_description      TEXT         NULL,
    last_provider_event_at   BIGINT       NULL,
    checkout_signature_verified    BOOLEAN      NOT NULL DEFAULT false,
    checkout_signature_verified_at TIMESTAMPTZ  NULL,
    authorized_at            TIMESTAMPTZ  NULL,
    captured_at              TIMESTAMPTZ  NULL,
    failed_at                TIMESTAMPTZ  NULL,
    created_at               TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at               TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_order_payment_attempt_order_store FOREIGN KEY (order_id, merchant_id)
        REFERENCES buyer_orders(id, store_id) ON DELETE RESTRICT,
    CONSTRAINT chk_order_payment_attempt_captured_payment CHECK (
        status <> 'CAPTURED' OR razorpay_payment_id IS NOT NULL
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_order_payment_attempt_local_reference
    ON order_payment_attempts (local_reference);

CREATE UNIQUE INDEX IF NOT EXISTS uq_order_payment_attempt_rzp_order
    ON order_payment_attempts (provider_env, razorpay_order_id)
    WHERE razorpay_order_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_order_payment_attempt_rzp_payment
    ON order_payment_attempts (provider_env, razorpay_payment_id)
    WHERE razorpay_payment_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_order_payment_attempt_idempotency
    ON order_payment_attempts (order_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL
      AND status NOT IN ('FAILED', 'CANCELLED', 'EXPIRED');

CREATE UNIQUE INDEX IF NOT EXISTS uq_order_payment_one_captured
    ON order_payment_attempts (order_id)
    WHERE status = 'CAPTURED';

CREATE UNIQUE INDEX IF NOT EXISTS uq_order_payment_one_active_attempt
    ON order_payment_attempts (order_id)
    WHERE status IN ('CREATED', 'PENDING', 'AUTHORIZED', 'RECONCILIATION_REQUIRED');

CREATE INDEX IF NOT EXISTS idx_order_payment_attempts_order
    ON order_payment_attempts (order_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_order_payment_attempts_store
    ON order_payment_attempts (merchant_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_order_payment_attempts_status
    ON order_payment_attempts (status, updated_at ASC);

CREATE OR REPLACE FUNCTION guard_order_payment_attempt_mutation()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Order payment attempt history is immutable and cannot be deleted.'
            USING ERRCODE = '23514';
    END IF;

    IF NEW.order_id <> OLD.order_id
       OR NEW.buyer_id <> OLD.buyer_id
       OR NEW.merchant_id <> OLD.merchant_id
       OR NEW.provider_env <> OLD.provider_env
       OR NEW.amount_minor <> OLD.amount_minor
       OR NEW.currency <> OLD.currency
       OR NEW.local_reference <> OLD.local_reference THEN
        RAISE EXCEPTION 'Order payment attempt identity, amount and currency are immutable.'
            USING ERRCODE = '23514';
    END IF;

    IF OLD.razorpay_order_id IS NOT NULL
       AND NEW.razorpay_order_id IS DISTINCT FROM OLD.razorpay_order_id THEN
        RAISE EXCEPTION 'Order payment attempt razorpay_order_id is immutable once set.'
            USING ERRCODE = '23514';
    END IF;

    IF OLD.razorpay_payment_id IS NOT NULL
       AND NEW.razorpay_payment_id IS DISTINCT FROM OLD.razorpay_payment_id THEN
        RAISE EXCEPTION 'Order payment attempt razorpay_payment_id is immutable once set.'
            USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_order_payment_attempt_immutable ON order_payment_attempts;
CREATE TRIGGER trg_order_payment_attempt_immutable
    BEFORE UPDATE OR DELETE ON order_payment_attempts
    FOR EACH ROW EXECUTE FUNCTION guard_order_payment_attempt_mutation();

-- 41. Order Payment Webhook Inbox (separate from subscription webhook inbox)
CREATE TABLE IF NOT EXISTS order_payment_webhook_events (
    id                   UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    provider_env         VARCHAR(8)   NOT NULL CHECK (provider_env IN ('test', 'live')),
    razorpay_event_id    VARCHAR(120) NOT NULL CHECK (char_length(btrim(razorpay_event_id)) >= 1),
    event_name           VARCHAR(80)  NOT NULL,
    entity_payment_id    VARCHAR(80)  NULL,
    entity_order_id      VARCHAR(80)  NULL,
    event_created_at     BIGINT       NULL,
    verified_payload     JSONB        NOT NULL,
    signature_verified   BOOLEAN      NOT NULL DEFAULT true CHECK (signature_verified = true),
    processing_status    VARCHAR(24)  NOT NULL DEFAULT 'PENDING'
                         CHECK (processing_status IN (
                             'PENDING',
                             'PROCESSING',
                             'RETRYING',
                             'PROCESSED',
                             'IGNORED_UNKNOWN',
                             'TERMINAL_FAILED'
                         )),
    processing_attempts  INT          NOT NULL DEFAULT 0 CHECK (processing_attempts >= 0),
    max_attempts         INT          NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
    locked_by            VARCHAR(100) NULL,
    lease_expires_at     TIMESTAMPTZ  NULL,
    next_attempt_at      TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_error           TEXT         NULL,
    received_at          TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    processed_at         TIMESTAMPTZ  NULL,
    updated_at           TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_order_payment_webhook_env_event_id UNIQUE (provider_env, razorpay_event_id)
);

CREATE INDEX IF NOT EXISTS idx_order_payment_webhook_worker_queue
    ON order_payment_webhook_events (processing_status, next_attempt_at ASC, received_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_order_payment_webhook_order_id
    ON order_payment_webhook_events (provider_env, entity_order_id)
    WHERE entity_order_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_order_payment_webhook_payment_id
    ON order_payment_webhook_events (provider_env, entity_payment_id)
    WHERE entity_payment_id IS NOT NULL;

-- =========================================================
-- Phase 2.4C: Simulated Third-Party Delivery Experience
-- INTERNAL DEMONSTRATION ONLY - no real courier provider is contacted.
-- =========================================================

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
-- 46. Marketplace Route & Financial Ledger (015)
-- =========================================================
CREATE TABLE IF NOT EXISTS seller_payout_accounts (
    id                            UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    merchant_id                   UUID         NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    provider                      VARCHAR(24)  NOT NULL DEFAULT 'RAZORPAY'
                                  CHECK (provider IN ('RAZORPAY')),
    provider_env                  VARCHAR(8)   NOT NULL CHECK (provider_env IN ('test', 'live')),
    razorpay_account_id           VARCHAR(80)  NULL,
    razorpay_stakeholder_id       VARCHAR(80)  NULL,
    razorpay_product_id           VARCHAR(80)  NULL,
    reference_id                  VARCHAR(120) NOT NULL CHECK (char_length(btrim(reference_id)) >= 4),
    legal_business_name           VARCHAR(200) NOT NULL,
    business_type                 VARCHAR(64)  NOT NULL,
    contact_name                  VARCHAR(150) NOT NULL,
    contact_email                 VARCHAR(255) NOT NULL,
    contact_phone                 VARCHAR(24)  NOT NULL,
    beneficiary_name              VARCHAR(150) NULL,
    bank_ifsc_prefix              VARCHAR(16)  NULL,
    bank_account_last4            VARCHAR(8)   NULL,
    legal_pan_last4               VARCHAR(8)   NULL,
    onboarding_mode               VARCHAR(32)  NOT NULL DEFAULT 'DASHBOARD_MANUAL'
                                  CHECK (onboarding_mode IN ('DASHBOARD_MANUAL', 'ROUTE_V2_API')),
    verification_source           VARCHAR(40)  NOT NULL DEFAULT 'NONE'
                                  CHECK (verification_source IN (
                                      'NONE',
                                      'RAZORPAY_API',
                                      'RAZORPAY_WEBHOOK',
                                      'ADMIN_DASHBOARD_CONFIRMATION'
                                  )),
    onboarding_status             VARCHAR(32)  NOT NULL DEFAULT 'NOT_STARTED'
                                  CHECK (onboarding_status IN (
                                      'NOT_STARTED',
                                      'DRAFT',
                                      'PENDING_DASHBOARD_CREATION',
                                      'SUBMITTED',
                                      'UNDER_REVIEW',
                                      'NEEDS_CLARIFICATION',
                                      'ACTIVATED',
                                      'SUSPENDED',
                                      'FAILED'
                                  )),
    activation_status             VARCHAR(32)  NOT NULL DEFAULT 'INACTIVE'
                                  CHECK (activation_status IN (
                                      'INACTIVE',
                                      'PENDING_KYC',
                                      'ACTIVATED',
                                      'SUSPENDED',
                                      'DISABLED'
                                  )),
    clarification_reason          TEXT         NULL,
    provider_payload_summary      JSONB        NOT NULL DEFAULT '{}'::jsonb,
    last_synced_at                TIMESTAMPTZ  NULL,
    created_by_seller_account_id  UUID         NOT NULL REFERENCES seller_accounts(id) ON DELETE RESTRICT,
    created_at                    TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at                    TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_seller_payout_account_merchant_env UNIQUE (merchant_id, provider, provider_env),
    CONSTRAINT uq_seller_payout_reference UNIQUE (provider_env, reference_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_seller_payout_rzp_account_id
    ON seller_payout_accounts (provider_env, razorpay_account_id)
    WHERE razorpay_account_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_seller_payout_accounts_activation
    ON seller_payout_accounts (provider_env, activation_status, onboarding_status, updated_at DESC);

CREATE TABLE IF NOT EXISTS marketplace_settlement_obligations (
    id                        UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    order_id                  UUID         NOT NULL REFERENCES buyer_orders(id) ON DELETE RESTRICT,
    merchant_id               UUID         NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    payment_attempt_id        UUID         NULL REFERENCES order_payment_attempts(id) ON DELETE RESTRICT,
    provider                  VARCHAR(24)  NOT NULL DEFAULT 'RAZORPAY'
                              CHECK (provider IN ('RAZORPAY')),
    provider_env              VARCHAR(8)   NOT NULL CHECK (provider_env IN ('test', 'live')),
    razorpay_payment_id       VARCHAR(80)  NOT NULL CHECK (char_length(btrim(razorpay_payment_id)) >= 4),
    currency                  CHAR(3)      NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
    gross_amount_minor        INT          NOT NULL CHECK (gross_amount_minor > 0),
    commission_status         VARCHAR(24)  NOT NULL DEFAULT 'UNCONFIGURED'
                              CHECK (commission_status IN ('UNCONFIGURED', 'DISABLED', 'APPLIED')),
    commission_bps            INT          NOT NULL DEFAULT 0 CHECK (commission_bps >= 0 AND commission_bps <= 10000),
    platform_commission_minor INT          NOT NULL DEFAULT 0 CHECK (platform_commission_minor >= 0),
    seller_payable_minor      INT          NOT NULL CHECK (seller_payable_minor >= 0),
    transferred_amount_minor  INT          NOT NULL DEFAULT 0 CHECK (transferred_amount_minor >= 0),
    refunded_amount_minor     INT          NOT NULL DEFAULT 0 CHECK (refunded_amount_minor >= 0),
    reversed_amount_minor     INT          NOT NULL DEFAULT 0 CHECK (reversed_amount_minor >= 0),
    provider_transfer_fees_minor INT       NOT NULL DEFAULT 0 CHECK (provider_transfer_fees_minor >= 0),
    provider_transfer_tax_minor  INT       NOT NULL DEFAULT 0 CHECK (provider_transfer_tax_minor >= 0),
    recipient_settlement_status  VARCHAR(24) NOT NULL DEFAULT 'NOT_STARTED'
                                 CHECK (recipient_settlement_status IN (
                                     'NOT_STARTED',
                                     'PENDING',
                                     'ON_HOLD',
                                     'SETTLED'
                                 )),
    recipient_settlement_id   VARCHAR(80)  NULL,
    settlement_status         VARCHAR(32)  NOT NULL DEFAULT 'PENDING_ELIGIBILITY'
                              CHECK (settlement_status IN (
                                  'PENDING_ELIGIBILITY',
                                  'ELIGIBLE',
                                  'ON_HOLD',
                                  'TRANSFER_PENDING',
                                  'TRANSFERRED',
                                  'PARTIALLY_REFUNDED',
                                  'REFUNDED_BEFORE_TRANSFER',
                                  'REFUNDED_AND_REVERSED',
                                  'RECONCILIATION_REQUIRED',
                                  'CLAWBACK_REQUIRED',
                                  'CANCELLED'
                              )),
    hold_reason               TEXT         NULL,
    last_error                TEXT         NULL,
    eligible_at               TIMESTAMPTZ  NULL,
    settled_at                TIMESTAMPTZ  NULL,
    created_at                TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at                TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_marketplace_settlement_order_store FOREIGN KEY (order_id, merchant_id)
        REFERENCES buyer_orders(id, store_id) ON DELETE RESTRICT,
    CONSTRAINT uq_marketplace_settlement_order UNIQUE (order_id),
    CONSTRAINT chk_marketplace_settlement_math CHECK (
        gross_amount_minor = platform_commission_minor + seller_payable_minor
        AND (
            (commission_status IN ('UNCONFIGURED', 'DISABLED')
             AND platform_commission_minor = 0
             AND commission_bps = 0)
            OR commission_status = 'APPLIED'
        )
    ),
    CONSTRAINT chk_marketplace_refund_bounds CHECK (
        refunded_amount_minor <= gross_amount_minor
        AND transferred_amount_minor <= seller_payable_minor
        AND reversed_amount_minor <= transferred_amount_minor
    )
);

CREATE INDEX IF NOT EXISTS idx_marketplace_settlement_merchant_status
    ON marketplace_settlement_obligations (merchant_id, settlement_status, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_marketplace_settlement_env_status
    ON marketplace_settlement_obligations (provider_env, settlement_status, updated_at DESC);

CREATE TABLE IF NOT EXISTS marketplace_transfer_attempts (
    id                         UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    obligation_id              UUID         NOT NULL REFERENCES marketplace_settlement_obligations(id) ON DELETE RESTRICT,
    order_id                   UUID         NOT NULL REFERENCES buyer_orders(id) ON DELETE RESTRICT,
    merchant_id                UUID         NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    payout_account_id          UUID         NOT NULL REFERENCES seller_payout_accounts(id) ON DELETE RESTRICT,
    provider_env               VARCHAR(8)   NOT NULL CHECK (provider_env IN ('test', 'live')),
    idempotency_key            VARCHAR(128) NOT NULL CHECK (char_length(btrim(idempotency_key)) >= 8),
    razorpay_payment_id        VARCHAR(80)  NOT NULL,
    razorpay_account_id        VARCHAR(80)  NOT NULL,
    razorpay_transfer_id       VARCHAR(80)  NULL,
    amount_minor               INT          NOT NULL CHECK (amount_minor > 0),
    currency                   CHAR(3)      NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
    status                     VARCHAR(32)  NOT NULL DEFAULT 'PENDING'
                               CHECK (status IN (
                                   'CREATED',
                                   'PENDING',
                                   'PROCESSED',
                                   'FAILED',
                                   'REVERSED',
                                   'PARTIALLY_REVERSED',
                                   'RECONCILIATION_REQUIRED'
                               )),
    settlement_status_provider VARCHAR(40)  NULL,
    recipient_settlement_id    VARCHAR(80)  NULL,
    provider_fees_minor        INT          NOT NULL DEFAULT 0 CHECK (provider_fees_minor >= 0),
    provider_tax_minor         INT          NOT NULL DEFAULT 0 CHECK (provider_tax_minor >= 0),
    on_hold                    BOOLEAN      NOT NULL DEFAULT false,
    on_hold_until              BIGINT       NULL,
    failure_code               VARCHAR(80)  NULL,
    failure_reason             TEXT         NULL,
    provider_payload_summary   JSONB        NOT NULL DEFAULT '{}'::jsonb,
    initiated_by_actor_type    VARCHAR(16)  NOT NULL DEFAULT 'ADMIN'
                               CHECK (initiated_by_actor_type IN ('ADMIN', 'SELLER', 'SYSTEM')),
    initiated_by_actor_id      UUID         NULL,
    processed_at               TIMESTAMPTZ  NULL,
    created_at                 TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at                 TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_marketplace_transfer_idempotency UNIQUE (obligation_id, idempotency_key)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_marketplace_transfer_one_active
    ON marketplace_transfer_attempts (obligation_id)
    WHERE status IN ('CREATED', 'PENDING', 'PROCESSED', 'PARTIALLY_REVERSED', 'RECONCILIATION_REQUIRED');

CREATE UNIQUE INDEX IF NOT EXISTS uq_marketplace_transfer_provider_id
    ON marketplace_transfer_attempts (provider_env, razorpay_transfer_id)
    WHERE razorpay_transfer_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_marketplace_transfer_merchant_created
    ON marketplace_transfer_attempts (merchant_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS marketplace_refunds (
    id                      UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    order_id                UUID         NOT NULL REFERENCES buyer_orders(id) ON DELETE RESTRICT,
    obligation_id           UUID         NOT NULL REFERENCES marketplace_settlement_obligations(id) ON DELETE RESTRICT,
    merchant_id             UUID         NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    provider_env            VARCHAR(8)   NOT NULL CHECK (provider_env IN ('test', 'live')),
    idempotency_key         VARCHAR(128) NOT NULL CHECK (char_length(btrim(idempotency_key)) >= 8),
    razorpay_payment_id     VARCHAR(80)  NOT NULL,
    razorpay_refund_id      VARCHAR(80)  NULL,
    amount_minor            INT          NOT NULL CHECK (amount_minor > 0),
    currency                CHAR(3)      NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
    reason                  TEXT         NOT NULL CHECK (char_length(btrim(reason)) >= 3),
    refund_status           VARCHAR(32)  NOT NULL DEFAULT 'PENDING'
                            CHECK (refund_status IN (
                                'PENDING',
                                'PROCESSED',
                                'FAILED',
                                'RECONCILIATION_REQUIRED'
                            )),
    reversal_required       BOOLEAN      NOT NULL DEFAULT false,
    reversal_status         VARCHAR(32)  NOT NULL DEFAULT 'NOT_REQUIRED'
                            CHECK (reversal_status IN (
                                'NOT_REQUIRED',
                                'PENDING',
                                'PROCESSED',
                                'FAILED',
                                'RECONCILIATION_REQUIRED',
                                'CLAWBACK_REQUIRED'
                            )),
    razorpay_reversal_id    VARCHAR(80)  NULL,
    reversal_amount_minor   INT          NOT NULL DEFAULT 0 CHECK (reversal_amount_minor >= 0),
    failure_code            VARCHAR(80)  NULL,
    failure_reason          TEXT         NULL,
    initiated_by_actor_type VARCHAR(16)  NOT NULL CHECK (initiated_by_actor_type IN ('ADMIN', 'SELLER', 'SYSTEM')),
    initiated_by_actor_id   UUID         NULL,
    provider_payload_summary JSONB       NOT NULL DEFAULT '{}'::jsonb,
    processed_at            TIMESTAMPTZ  NULL,
    created_at              TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at              TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_marketplace_refund_idempotency UNIQUE (order_id, idempotency_key)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_marketplace_refund_provider_id
    ON marketplace_refunds (provider_env, razorpay_refund_id)
    WHERE razorpay_refund_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_marketplace_refunds_order_created
    ON marketplace_refunds (order_id, created_at DESC);

CREATE TABLE IF NOT EXISTS financial_ledger_entries (
    id                  UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    provider_env        VARCHAR(8)   NOT NULL CHECK (provider_env IN ('test', 'live')),
    merchant_id         UUID         NOT NULL REFERENCES merchants(id) ON DELETE RESTRICT,
    order_id            UUID         NULL REFERENCES buyer_orders(id) ON DELETE RESTRICT,
    obligation_id       UUID         NULL REFERENCES marketplace_settlement_obligations(id) ON DELETE RESTRICT,
    transfer_attempt_id UUID         NULL REFERENCES marketplace_transfer_attempts(id) ON DELETE RESTRICT,
    refund_id           UUID         NULL REFERENCES marketplace_refunds(id) ON DELETE RESTRICT,
    entry_type          VARCHAR(40)  NOT NULL CHECK (entry_type IN (
                            'PAYMENT_CAPTURED',
                            'SELLER_PAYABLE_RECORDED',
                            'TRANSFER_INITIATED',
                            'TRANSFER_PROCESSED',
                            'TRANSFER_BANK_SETTLED',
                            'TRANSFER_FAILED',
                            'TRANSFER_REVERSAL_INITIATED',
                            'TRANSFER_REVERSED',
                            'TRANSFER_REVERSAL_FAILED',
                            'REFUND_INITIATED',
                            'REFUND_PROCESSED',
                            'REFUND_FAILED',
                            'RECONCILIATION_FLAGGED',
                            'CLAWBACK_REQUIRED'
                        )),
    direction           VARCHAR(8)   NOT NULL CHECK (direction IN ('CREDIT', 'DEBIT', 'INFO')),
    amount_minor        INT          NOT NULL CHECK (amount_minor >= 0),
    currency            CHAR(3)      NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
    reference_code      VARCHAR(120) NULL,
    notes               TEXT         NULL,
    metadata            JSONB        NOT NULL DEFAULT '{}'::jsonb,
    created_at          TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_financial_ledger_merchant_created
    ON financial_ledger_entries (merchant_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_financial_ledger_obligation
    ON financial_ledger_entries (obligation_id, created_at ASC)
    WHERE obligation_id IS NOT NULL;

CREATE OR REPLACE FUNCTION guard_financial_ledger_immutable()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Financial ledger entries are append-only and cannot be deleted.'
            USING ERRCODE = '23514';
    END IF;

    RAISE EXCEPTION 'Financial ledger entries are append-only and cannot be modified.'
        USING ERRCODE = '23514';

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_financial_ledger_immutable ON financial_ledger_entries;
CREATE TRIGGER trg_financial_ledger_immutable
    BEFORE UPDATE OR DELETE ON financial_ledger_entries
    FOR EACH ROW EXECUTE FUNCTION guard_financial_ledger_immutable();

CREATE TABLE IF NOT EXISTS route_webhook_events (
    id                  UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
    provider_env        VARCHAR(8)   NOT NULL CHECK (provider_env IN ('test', 'live')),
    razorpay_event_id   VARCHAR(120) NOT NULL CHECK (char_length(btrim(razorpay_event_id)) >= 1),
    event_name          VARCHAR(80)  NOT NULL,
    entity_id           VARCHAR(80)  NULL,
    entity_account_id   VARCHAR(80)  NULL,
    event_created_at    BIGINT       NULL,
    verified_payload    JSONB        NOT NULL,
    signature_verified  BOOLEAN      NOT NULL DEFAULT true CHECK (signature_verified = true),
    processing_status   VARCHAR(24)  NOT NULL DEFAULT 'PENDING'
                        CHECK (processing_status IN (
                            'PENDING',
                            'PROCESSING',
                            'RETRYING',
                            'PROCESSED',
                            'IGNORED_UNKNOWN',
                            'TERMINAL_FAILED'
                        )),
    processing_attempts INT          NOT NULL DEFAULT 0 CHECK (processing_attempts >= 0),
    max_attempts        INT          NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
    locked_by           VARCHAR(100) NULL,
    lease_expires_at    TIMESTAMPTZ  NULL,
    next_attempt_at     TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_error          TEXT         NULL,
    received_at         TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    processed_at        TIMESTAMPTZ  NULL,
    updated_at          TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_route_webhook_env_event_id UNIQUE (provider_env, razorpay_event_id)
);

CREATE INDEX IF NOT EXISTS idx_route_webhook_worker_queue
    ON route_webhook_events (processing_status, next_attempt_at ASC, received_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_route_webhook_entity
    ON route_webhook_events (provider_env, entity_id)
    WHERE entity_id IS NOT NULL;

-- 47. Phase 2.11 Fulfilment Control, Demo Delivery Pricing & Expiry Tracking (016)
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
    buyer_id                        UUID        PRIMARY KEY,
    expired_unpaid_count            INT         NOT NULL DEFAULT 0,
    last_expired_at                 TIMESTAMPTZ NULL,
    soft_restricted                 BOOLEAN     NOT NULL DEFAULT false,
    restriction_reason              TEXT        NULL,
    restriction_updated_by_admin_id UUID        NULL REFERENCES admin_accounts(id) ON DELETE RESTRICT,
    restriction_updated_at          TIMESTAMPTZ NULL,
    updated_at                      TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_buyer_unpaid_policy_count_nonneg CHECK (expired_unpaid_count >= 0)
);

-- ========================================================
-- Phase 2.12: Admin-Controlled Demo Payment Approvals (Migration 017)
-- ========================================================

CREATE TABLE IF NOT EXISTS demo_order_payment_approvals (
    id                      UUID        PRIMARY KEY DEFAULT uuid_generate_v4(),
    order_id                UUID        NOT NULL REFERENCES buyer_orders(id) ON DELETE RESTRICT,
    approval_mode           VARCHAR(32) NOT NULL,
    is_demo                 BOOLEAN     NOT NULL DEFAULT true,
    status                  VARCHAR(24) NOT NULL DEFAULT 'APPROVED',
    previous_payment_status VARCHAR(24) NOT NULL,
    approved_by_admin_id    UUID        NOT NULL REFERENCES admin_accounts(id) ON DELETE RESTRICT,
    reason                  TEXT        NOT NULL,
    approved_at             TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    metadata                JSONB       NOT NULL DEFAULT '{}'::jsonb,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_demo_order_payment_approvals_order UNIQUE (order_id),
    CONSTRAINT chk_demo_payment_approval_mode CHECK (approval_mode IN ('DEMO_MANUAL')),
    CONSTRAINT chk_demo_payment_approval_is_demo CHECK (is_demo = true),
    CONSTRAINT chk_demo_payment_approval_status CHECK (status IN ('APPROVED')),
    CONSTRAINT chk_demo_payment_approval_reason CHECK (
        char_length(btrim(reason)) >= 3 AND char_length(btrim(reason)) <= 500
    )
);

CREATE INDEX IF NOT EXISTS idx_demo_order_payment_approvals_admin
    ON demo_order_payment_approvals (approved_by_admin_id, approved_at DESC);

CREATE OR REPLACE FUNCTION guard_demo_order_payment_approvals_immutable()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'Demo order payment approval records are append-only and immutable.'
        USING ERRCODE = '23514';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_demo_order_payment_approvals_immutable ON demo_order_payment_approvals;
CREATE TRIGGER trg_demo_order_payment_approvals_immutable
    BEFORE UPDATE OR DELETE ON demo_order_payment_approvals
    FOR EACH ROW EXECUTE FUNCTION guard_demo_order_payment_approvals_immutable();

-- ========================================================
-- Phase 2.14: Admin Demo Payment Events Ledger (Migration 019)
-- ========================================================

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