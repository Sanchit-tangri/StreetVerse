-- ============================================================================
-- StreetVerse Phase 2.10 Migration (015):
-- Marketplace Financial Ledger & Razorpay Route Settlement Architecture
--
-- Scope & Invariants:
--   - Provider-neutral settlement obligation, transfer, refund, and immutable
--     audit ledger tables with Razorpay Route Linked Account mapping.
--   - Strict decoupling between StreetVerse Store KYC (`merchants.is_verified`),
--     Razorpay Linked Account Onboarding (`onboarding_status`), and Razorpay
--     Route Settlement Activation (`activation_status`).
--   - Zero raw bank account numbers, IFSC codes, PANs, or secret keys are
--     persisted; masked display hints only.
--   - All monetary values in integer INR paise (`INT`).
--   - Commission defaults strictly to `0` (`UNCONFIGURED`) unless explicitly
--     configured & enabled by business policy.
--   - Append-only `financial_ledger_entries` table enforced via PostgreSQL
--     BEFORE UPDATE OR DELETE trigger.
-- ============================================================================

-- 1. Seller Payout Accounts (Razorpay Route Linked Accounts)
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

-- 2. Marketplace Settlement Obligations (one per captured UPI order)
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

-- 3. Marketplace Transfer Attempts (local-first before Route transfer call)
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

-- 4. Marketplace Refunds & Reversals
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

-- 5. Append-Only Immutable Financial Ledger Entries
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

-- 6. Razorpay Route Webhook Inbox (dedicated pipeline separate from subscriptions & order checkout)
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
