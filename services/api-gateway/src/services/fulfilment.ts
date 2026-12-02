import { StrictPgClient, StrictPgPool, withPgTransaction } from '../db/postgres';
import { GatewayConfig } from '../config/env';
import { UUID_REGEX } from './inventory';
import { minorToPrice, parseCartUuid } from './cart';
import { initiateOrderRefund, SettlementDomainError } from './marketplaceSettlement';
import { RazorpayClient } from './razorpayClient';

export const FULFILMENT_OPTIONS = [
  'PRIORITY_DELIVERY',
  'ECO_DELIVERY',
  'STORE_PICKUP'
] as const;

export type FulfilmentOption = (typeof FULFILMENT_OPTIONS)[number];

export const FULFILMENT_APPROVAL_STATUSES = [
  'NOT_APPLICABLE',
  'PENDING_APPROVAL',
  'APPROVED',
  'REJECTED'
] as const;

export type FulfilmentApprovalStatus = (typeof FULFILMENT_APPROVAL_STATUSES)[number];

export const FULFILMENT_STAGES = [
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
] as const;

export type FulfilmentStage = (typeof FULFILMENT_STAGES)[number];

export interface FulfilmentOptionDefinition {
  option: FulfilmentOption;
  label: string;
  shortDescription: string;
  deliveryTypeLabel: string;
  requiresDeliveryAddress: boolean;
  supportsDeliverySimulation: boolean;
  icon: string;
}

export const FULFILMENT_OPTION_DEFINITIONS: ReadonlyArray<FulfilmentOptionDefinition> = [
  {
    option: 'PRIORITY_DELIVERY',
    label: 'Priority Delivery',
    shortDescription: 'Simulated priority local dispatch via StreetVerse Demo Logistics after payment & Admin approval.',
    deliveryTypeLabel: 'Simulated Priority Dispatch',
    requiresDeliveryAddress: true,
    supportsDeliverySimulation: true,
    icon: 'bolt'
  },
  {
    option: 'ECO_DELIVERY',
    label: 'Eco Delivery',
    shortDescription: 'Simulated standard consolidated local dispatch via StreetVerse Demo Logistics after approval.',
    deliveryTypeLabel: 'Simulated Eco Dispatch',
    requiresDeliveryAddress: true,
    supportsDeliverySimulation: true,
    icon: 'eco'
  },
  {
    option: 'STORE_PICKUP',
    label: 'Store Pickup',
    shortDescription: 'Collect your packed order directly from the store counter after payment verification & approval.',
    deliveryTypeLabel: 'Direct Counter Collection (No Courier)',
    requiresDeliveryAddress: false,
    supportsDeliverySimulation: false,
    icon: 'storefront'
  }
];

export const FULFILMENT_OPTION_LABELS: Record<FulfilmentOption, string> = {
  PRIORITY_DELIVERY: 'Priority Delivery',
  ECO_DELIVERY: 'Eco Delivery',
  STORE_PICKUP: 'Store Pickup'
};

export class FulfilmentDomainError extends Error {
  public readonly status: 400 | 403 | 404 | 409 | 422 | 502 | 503;
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    status: 400 | 403 | 404 | 409 | 422 | 502 | 503,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'FulfilmentDomainError';
    this.code = code;
    this.status = status;
    this.details = details;
    Object.setPrototypeOf(this, FulfilmentDomainError.prototype);
  }
}

export interface DemoFulfilmentPricingOption {
  option: FulfilmentOption;
  label: string;
  shortDescription: string;
  deliveryTypeLabel: string;
  requiresDeliveryAddress: boolean;
  supportsDeliverySimulation: boolean;
  icon: string;
  feeStatus: 'UNCONFIGURED' | 'CONFIGURED';
  feeMinor: number | null;
  note: string | null;
  updatedAt: string | null;
}

export interface DemoPricingAuditRecord {
  id: string;
  fulfilmentOption: FulfilmentOption;
  previousFeeStatus: string;
  previousFeeMinor: number | null;
  newFeeStatus: 'UNCONFIGURED' | 'CONFIGURED';
  newFeeMinor: number | null;
  changedByAdminId: string;
  changedByEmail: string | null;
  changedByName: string | null;
  reason: string | null;
  changedAt: string;
}

export function parseFulfilmentOption(
  raw: unknown,
  options: { allowUndefined?: boolean; defaultOption?: FulfilmentOption } = {}
): FulfilmentOption {
  if (raw === undefined || raw === null) {
    if (options.allowUndefined) {
      return options.defaultOption ?? 'PRIORITY_DELIVERY';
    }
    throw new FulfilmentDomainError(
      'INVALID_FULFILMENT_OPTION',
      400,
      'fulfilmentOption must be PRIORITY_DELIVERY, ECO_DELIVERY, or STORE_PICKUP.'
    );
  }
  if (typeof raw !== 'string') {
    throw new FulfilmentDomainError(
      'INVALID_FULFILMENT_OPTION',
      400,
      'fulfilmentOption must be a valid option string.'
    );
  }
  const normalized = raw.trim().toUpperCase();
  if (!(FULFILMENT_OPTIONS as readonly string[]).includes(normalized)) {
    throw new FulfilmentDomainError(
      'INVALID_FULFILMENT_OPTION',
      400,
      `Unsupported fulfilmentOption "${normalized}". Allowed values: PRIORITY_DELIVERY, ECO_DELIVERY, STORE_PICKUP.`
    );
  }
  return normalized as FulfilmentOption;
}

function toIsoNullable(val: unknown): string | null {
  if (!val) return null;
  const d = val instanceof Date ? val : new Date(String(val));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export async function getFulfilmentOptionsWithPricing(
  clientOrPool: Pick<StrictPgClient, 'query'>
): Promise<DemoFulfilmentPricingOption[]> {
  const res = await clientOrPool.query(
    `SELECT fulfilment_option, fee_status, fee_minor, note, updated_at
     FROM demo_fulfilment_pricing`
  );
  const byOpt = new Map<string, any>();
  for (const row of res.rows) {
    byOpt.set(String(row.fulfilment_option), row);
  }

  return FULFILMENT_OPTION_DEFINITIONS.map((def) => {
    const row = byOpt.get(def.option);
    const feeStatus = row?.fee_status === 'CONFIGURED' ? 'CONFIGURED' : 'UNCONFIGURED';
    const feeMinor =
      feeStatus === 'CONFIGURED' && row?.fee_minor !== null && row?.fee_minor !== undefined
        ? Number(row.fee_minor)
        : null;
    return {
      ...def,
      feeStatus,
      feeMinor,
      note: row?.note ? String(row.note) : null,
      updatedAt: toIsoNullable(row?.updated_at)
    };
  });
}

export async function resolveFulfilmentFeeForOrder(
  client: Pick<StrictPgClient, 'query'>,
  option: FulfilmentOption
): Promise<{ feeStatus: 'UNCONFIGURED' | 'CONFIGURED'; feeMinor: number | null }> {
  const res = await client.query(
    `SELECT fee_status, fee_minor
     FROM demo_fulfilment_pricing
     WHERE fulfilment_option = $1
     LIMIT 1`,
    [option]
  );
  const row = res.rows[0];
  if (!row || row.fee_status !== 'CONFIGURED' || row.fee_minor === null || row.fee_minor === undefined) {
    return { feeStatus: 'UNCONFIGURED', feeMinor: null };
  }
  const feeMinor = Number(row.fee_minor);
  if (!Number.isSafeInteger(feeMinor) || feeMinor < 0) {
    return { feeStatus: 'UNCONFIGURED', feeMinor: null };
  }
  return { feeStatus: 'CONFIGURED', feeMinor };
}

export async function updateAdminDemoPricing(
  pool: StrictPgPool,
  params: {
    adminId: string;
    option: unknown;
    feeStatus: unknown;
    feeMinor: unknown;
    note?: unknown;
    reason?: unknown;
  }
): Promise<{ options: DemoFulfilmentPricingOption[]; auditEntry: DemoPricingAuditRecord }> {
  const adminId = parseCartUuid(params.adminId, 'adminId');
  const option = parseFulfilmentOption(params.option);
  const rawStatus = typeof params.feeStatus === 'string' ? params.feeStatus.trim().toUpperCase() : '';
  if (rawStatus !== 'UNCONFIGURED' && rawStatus !== 'CONFIGURED') {
    throw new FulfilmentDomainError(
      'INVALID_FEE_STATUS',
      400,
      'feeStatus must be UNCONFIGURED or CONFIGURED.'
    );
  }
  const feeStatus = rawStatus as 'UNCONFIGURED' | 'CONFIGURED';

  let parsedFeeMinor: number | null = null;
  if (feeStatus === 'CONFIGURED') {
    const n = Number(params.feeMinor);
    if (!Number.isSafeInteger(n) || n < 0 || n > 1000000) {
      throw new FulfilmentDomainError(
        'INVALID_FEE_MINOR',
        400,
        'feeMinor must be a non-negative integer in paise (0 to 1,000,000) when feeStatus is CONFIGURED.'
      );
    }
    parsedFeeMinor = n;
  }

  const note =
    typeof params.note === 'string' && params.note.trim()
      ? params.note.trim().slice(0, 300)
      : feeStatus === 'CONFIGURED'
        ? `Admin demo fee configured (₹${minorToPrice(parsedFeeMinor!).toFixed(2)}).`
        : 'Reset to UNCONFIGURED by Admin.';
  const reason =
    typeof params.reason === 'string' && params.reason.trim()
      ? params.reason.trim().slice(0, 400)
      : note;

  return withPgTransaction(pool, async (client) => {
    const curRes = await client.query(
      `SELECT fulfilment_option, fee_status, fee_minor
       FROM demo_fulfilment_pricing
       WHERE fulfilment_option = $1
       FOR UPDATE`,
      [option]
    );
    const prev = curRes.rows[0] ?? {
      fulfilment_option: option,
      fee_status: 'UNCONFIGURED',
      fee_minor: null
    };

    await client.query(
      `INSERT INTO demo_fulfilment_pricing
         (fulfilment_option, fee_status, fee_minor, updated_by_admin_id, note, updated_at)
       VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)
       ON CONFLICT (fulfilment_option) DO UPDATE
       SET fee_status = EXCLUDED.fee_status,
           fee_minor = EXCLUDED.fee_minor,
           updated_by_admin_id = EXCLUDED.updated_by_admin_id,
           note = EXCLUDED.note,
           updated_at = CURRENT_TIMESTAMP`,
      [option, feeStatus, parsedFeeMinor, adminId, note]
    );

    const auditRes = await client.query(
      `INSERT INTO demo_fulfilment_pricing_audit
         (fulfilment_option, previous_fee_status, previous_fee_minor,
          new_fee_status, new_fee_minor, changed_by_admin_id, reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, changed_at`,
      [
        option,
        String(prev.fee_status),
        prev.fee_minor === null || prev.fee_minor === undefined ? null : Number(prev.fee_minor),
        feeStatus,
        parsedFeeMinor,
        adminId,
        reason
      ]
    );

    const adminRes = await client.query(
      `SELECT email, full_name FROM admin_accounts WHERE id = $1 LIMIT 1`,
      [adminId]
    );
    const adminRow = adminRes.rows[0];

    const options = await getFulfilmentOptionsWithPricing(client);
    return {
      options,
      auditEntry: {
        id: String(auditRes.rows[0].id),
        fulfilmentOption: option,
        previousFeeStatus: String(prev.fee_status),
        previousFeeMinor: prev.fee_minor === null || prev.fee_minor === undefined ? null : Number(prev.fee_minor),
        newFeeStatus: feeStatus,
        newFeeMinor: parsedFeeMinor,
        changedByAdminId: adminId,
        changedByEmail: adminRow?.email ? String(adminRow.email) : null,
        changedByName: adminRow?.full_name ? String(adminRow.full_name) : null,
        reason,
        changedAt: new Date(auditRes.rows[0].changed_at).toISOString()
      }
    };
  });
}

export async function listAdminDemoPricingAudit(
  pool: StrictPgPool,
  limit = 25
): Promise<DemoPricingAuditRecord[]> {
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 25));
  const res = await pool.query(
    `SELECT a.*, ad.email AS admin_email, ad.full_name AS admin_name
     FROM demo_fulfilment_pricing_audit a
     LEFT JOIN admin_accounts ad ON ad.id = a.changed_by_admin_id
     ORDER BY a.changed_at DESC, a.id DESC
     LIMIT $1`,
    [safeLimit]
  );
  return res.rows.map((r: any) => ({
    id: String(r.id),
    fulfilmentOption: String(r.fulfilment_option) as FulfilmentOption,
    previousFeeStatus: String(r.previous_fee_status),
    previousFeeMinor: r.previous_fee_minor === null || r.previous_fee_minor === undefined ? null : Number(r.previous_fee_minor),
    newFeeStatus: String(r.new_fee_status) as 'UNCONFIGURED' | 'CONFIGURED',
    newFeeMinor: r.new_fee_minor === null || r.new_fee_minor === undefined ? null : Number(r.new_fee_minor),
    changedByAdminId: String(r.changed_by_admin_id),
    changedByEmail: r.admin_email ? String(r.admin_email) : null,
    changedByName: r.admin_name ? String(r.admin_name) : null,
    reason: r.reason ? String(r.reason) : null,
    changedAt: new Date(r.changed_at).toISOString()
  }));
}

export async function appendOrderFulfilmentAudit(
  client: Pick<StrictPgClient, 'query'>,
  params: {
    orderId: string;
    action: string;
    previousStage: string | null;
    newStage: string;
    previousApprovalStatus: string | null;
    newApprovalStatus: string | null;
    actorType: 'ADMIN' | 'SELLER' | 'BUYER' | 'SYSTEM';
    actorId: string | null;
    reason?: string | null;
    metadata?: Record<string, unknown>;
  }
): Promise<void> {
  await client.query(
    `INSERT INTO order_fulfilment_audit
       (order_id, action, previous_stage, new_stage, previous_approval_status,
        new_approval_status, actor_type, actor_id, reason, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
    [
      params.orderId,
      params.action,
      params.previousStage,
      params.newStage,
      params.previousApprovalStatus,
      params.newApprovalStatus,
      params.actorType,
      params.actorId,
      params.reason ?? null,
      JSON.stringify(params.metadata ?? {})
    ]
  );
}

export const DEMO_PAYMENT_CONFIRMATION_STATEMENT =
  'This is a demonstration-only payment approval. No real payment has been received, and no money has been collected or transferred.';

export function isDemoPaymentModeEnabled(
  config?: Pick<GatewayConfig, 'nodeEnv' | 'demoManualPaymentApprovalEnabled'>
): boolean {
  if (!config) return false;
  return config.nodeEnv !== 'production' && config.demoManualPaymentApprovalEnabled === true;
}

export async function isOrderClearedByDemoPayment(
  client: Pick<StrictPgClient, 'query'>,
  orderId: string,
  config?: Pick<GatewayConfig, 'nodeEnv' | 'demoManualPaymentApprovalEnabled'>
): Promise<boolean> {
  if (!isDemoPaymentModeEnabled(config)) return false;
  const res = await client.query(
    `SELECT 1 FROM demo_order_payment_approvals
     WHERE order_id = $1 AND approval_mode = 'DEMO_MANUAL' AND is_demo = true AND status = 'APPROVED'
     LIMIT 1`,
    [orderId]
  );
  return res.rows.length > 0;
}

async function queueDualOrderNotification(
  client: Pick<StrictPgClient, 'query'>,
  params: {
    merchantId: string;
    orderId: string;
    eventType:
      | 'ORDER_FULFILMENT_APPROVED'
      | 'ORDER_FULFILMENT_REJECTED'
      | 'ORDER_PACKING_STARTED'
      | 'PICKUP_READY_FOR_COLLECTION'
      | 'PICKUP_COLLECTED'
      | 'ORDER_PAYMENT_REMINDER'
      | 'ORDER_PAYMENT_EXPIRED'
      | 'DEMO_PAYMENT_APPROVED';
    payload: Record<string, unknown>;
    notifyOwner: boolean;
    notifyBuyer: boolean;
  }
): Promise<void> {
  if (params.notifyBuyer) {
    await client.query(
      `INSERT INTO owner_notification_events
         (merchant_id, event_type, payload, recipient_role, owner_seller_account_id)
       VALUES ($1, $2, $3::jsonb, 'BUYER', NULL)`,
      [params.merchantId, params.eventType, JSON.stringify({ ...params.payload, orderId: params.orderId })]
    );
  }
  if (params.notifyOwner) {
    await client.query(
      `INSERT INTO owner_notification_events
         (merchant_id, event_type, payload, recipient_role, owner_seller_account_id)
       SELECT sm.merchant_id, $2, $3::jsonb, 'OWNER', sa.id
       FROM store_memberships sm
       JOIN seller_accounts sa ON sa.id = sm.seller_account_id
       WHERE sm.merchant_id = $1
         AND sm.role = 'OWNER'
         AND sm.status = 'ACTIVE'
         AND sa.status = 'ACTIVE'
       ORDER BY sm.created_at ASC
       LIMIT 1`,
      [params.merchantId, params.eventType, JSON.stringify({ ...params.payload, orderId: params.orderId })]
    );
  }
}

export interface AdminFulfilmentOrderItemView {
  id: string;
  lineNumber: number;
  listingId: string;
  title: string;
  quantity: number;
  unitPriceMinor: number;
  lineTotalMinor: number;
}

export interface AdminFulfilmentRefundRecord {
  id: string;
  razorpayRefundId: string | null;
  refundStatus: string;
  amountMinor: number;
  currency: string;
  reason: string;
  failureReason: string | null;
  processedAt: string | null;
  createdAt: string;
}

export interface AdminFulfilmentAuditRecord {
  id: string;
  action: string;
  previousStage: string | null;
  newStage: string;
  previousApprovalStatus: string | null;
  newApprovalStatus: string | null;
  actorType: string;
  reason: string | null;
  createdAt: string;
}

export interface AdminFulfilmentOrderView {
  orderId: string;
  storeId: string;
  storeName: string;
  storeAddress: string | null;
  storePincode: string | null;
  buyerId: string;
  buyerDisplayName: string;
  buyerContactHint: string | null;
  paymentMethod: string;
  paymentStatus: string;
  paymentProvider: string | null;
  paymentProviderEnv: string | null;
  paymentCurrency: string;
  capturedPaymentMethod: string | null;
  paymentVerifiedAt: string | null;
  checkoutSignatureVerified: boolean;
  orderStatus: string;
  fulfilmentOption: FulfilmentOption;
  fulfilmentOptionLabel: string;
  fulfilmentApprovalStatus: FulfilmentApprovalStatus;
  fulfilmentStage: FulfilmentStage;
  subtotalMinor: number;
  deliveryFeeStatus: 'UNCONFIGURED' | 'CONFIGURED';
  deliveryFeeMinor: number | null;
  totalMinor: number;
  paymentDueAt: string | null;
  paymentCapturedAt: string | null;
  paymentExpiredAt: string | null;
  fulfilmentApprovedAt: string | null;
  fulfilmentRejectedAt: string | null;
  fulfilmentRejectionReason: string | null;
  packingStartedAt: string | null;
  readyForCollectionAt: string | null;
  collectedAt: string | null;
  acceptedAt: string | null;
  cancelledAt: string | null;
  rejectedAt: string | null;
  lateCaptureReconciliationRequired: boolean;
  razorpayOrderId: string | null;
  razorpayPaymentId: string | null;
  capturedAttemptAmountMinor: number | null;
  deliveryId: string | null;
  deliveryStatus: string | null;
  deliveryReference: string | null;
  refundId: string | null;
  razorpayRefundId: string | null;
  refundStatus: string | null;
  refundAmountMinor: number | null;
  refundReason: string | null;
  refundFailureReason: string | null;
  refundProcessedAt: string | null;
  reservationStatus: 'RESERVED' | 'RELEASED' | 'CONSUMED' | 'MIXED' | 'NONE';
  reservedUnits: number;
  releasedUnits: number;
  consumedUnits: number;
  itemCount: number;
  totalUnits: number;
  items: AdminFulfilmentOrderItemView[];
  canApprove: boolean;
  approveBlockedReason: string | null;
  isDemoPaymentApproved: boolean;
  demoPaymentApproval: {
    id: string;
    approvalMode: 'DEMO_MANUAL';
    isDemo: true;
    status: 'APPROVED';
    approvedByAdminId: string;
    approvedByEmail: string | null;
    approvedByName: string | null;
    reason: string;
    previousPaymentStatus: string;
    approvedAt: string;
  } | null;
  canApproveDemoPayment: boolean;
  demoPaymentBlockedReason: string | null;
  placedAt: string;
  updatedAt: string;
}

export interface AdminFulfilmentOrderDetailView extends AdminFulfilmentOrderView {
  addressSnapshot: Record<string, unknown> | null;
  refunds: AdminFulfilmentRefundRecord[];
  auditLogs: AdminFulfilmentAuditRecord[];
}

const ADMIN_FULFILMENT_ORDER_SELECT_FROM = `
  SELECT o.*,
         m.business_name AS store_name,
         m.address AS store_address,
         m.pincode AS store_pincode,
         dpa.id AS demo_approval_id,
         dpa.approval_mode AS demo_approval_mode,
         dpa.is_demo AS demo_is_demo,
         dpa.status AS demo_approval_status,
         dpa.reason AS demo_approval_reason,
         dpa.previous_payment_status AS demo_previous_payment_status,
         dpa.approved_by_admin_id AS demo_approved_by_admin_id,
         da.email AS demo_approved_by_email,
         da.full_name AS demo_approved_by_name,
         dpa.approved_at AS demo_approved_at,
         opa.provider AS payment_provider,
         opa.provider_env AS payment_provider_env,
         opa.currency AS attempt_currency,
         opa.payment_method AS attempt_payment_method,
         COALESCE(opa.provider_payload_summary->>'method', opa.payment_method) AS captured_method,
         opa.razorpay_order_id,
         opa.razorpay_payment_id,
         opa.amount_minor AS captured_amount_minor,
         opa.checkout_signature_verified,
         COALESCE(opa.captured_at, opa.checkout_signature_verified_at, o.payment_captured_at) AS payment_verified_at,
         ds.id AS delivery_id,
         ds.status AS delivery_status,
         ds.partner_reference AS delivery_reference,
         mr.id AS refund_id,
         mr.razorpay_refund_id,
         mr.refund_status AS refund_status,
         mr.amount_minor AS refund_amount_minor,
         mr.reason AS refund_reason,
         mr.failure_reason AS refund_failure_reason,
         mr.processed_at AS refund_processed_at,
         rsv.rsv_reserved_units,
         rsv.rsv_released_units,
         rsv.rsv_consumed_units,
         rsv.rsv_reserved_rows,
         rsv.rsv_released_rows,
         rsv.rsv_consumed_rows,
         rsv.rsv_total_rows
  FROM buyer_orders o
  JOIN merchants m ON m.id = o.store_id
  LEFT JOIN demo_order_payment_approvals dpa ON dpa.order_id = o.id AND dpa.is_demo = true
  LEFT JOIN admin_accounts da ON da.id = dpa.approved_by_admin_id
  LEFT JOIN LATERAL (
    SELECT provider, provider_env, currency, payment_method, provider_payload_summary,
           razorpay_order_id, razorpay_payment_id, amount_minor,
           checkout_signature_verified, checkout_signature_verified_at, captured_at
    FROM order_payment_attempts
    WHERE order_id = o.id AND status = 'CAPTURED'
    ORDER BY captured_at DESC NULLS LAST, created_at DESC
    LIMIT 1
  ) opa ON true
  LEFT JOIN delivery_simulations ds ON ds.order_id = o.id
  LEFT JOIN LATERAL (
    SELECT id, razorpay_refund_id, refund_status, amount_minor, reason, failure_reason, processed_at
    FROM marketplace_refunds
    WHERE order_id = o.id
    ORDER BY created_at DESC
    LIMIT 1
  ) mr ON true
  LEFT JOIN LATERAL (
    SELECT
      COALESCE(SUM(reserved_qty) FILTER (WHERE status = 'RESERVED'), 0)::int AS rsv_reserved_units,
      COALESCE(SUM(reserved_qty) FILTER (WHERE status = 'RELEASED'), 0)::int AS rsv_released_units,
      COALESCE(SUM(reserved_qty) FILTER (WHERE status = 'CONSUMED'), 0)::int AS rsv_consumed_units,
      COUNT(*) FILTER (WHERE status = 'RESERVED')::int AS rsv_reserved_rows,
      COUNT(*) FILTER (WHERE status = 'RELEASED')::int AS rsv_released_rows,
      COUNT(*) FILTER (WHERE status = 'CONSUMED')::int AS rsv_consumed_rows,
      COUNT(*)::int AS rsv_total_rows
    FROM order_reservations
    WHERE order_id = o.id
  ) rsv ON true
`;

function deriveReservationStatus(r: any): {
  reservationStatus: AdminFulfilmentOrderView['reservationStatus'];
  reservedUnits: number;
  releasedUnits: number;
  consumedUnits: number;
} {
  const reservedUnits = Number(r.rsv_reserved_units ?? 0);
  const releasedUnits = Number(r.rsv_released_units ?? 0);
  const consumedUnits = Number(r.rsv_consumed_units ?? 0);
  const reservedRows = Number(r.rsv_reserved_rows ?? 0);
  const releasedRows = Number(r.rsv_released_rows ?? 0);
  const consumedRows = Number(r.rsv_consumed_rows ?? 0);
  const totalRows = Number(r.rsv_total_rows ?? 0);

  let reservationStatus: AdminFulfilmentOrderView['reservationStatus'] = 'NONE';
  if (totalRows > 0) {
    if (reservedRows === totalRows) reservationStatus = 'RESERVED';
    else if (releasedRows === totalRows) reservationStatus = 'RELEASED';
    else if (consumedRows === totalRows) reservationStatus = 'CONSUMED';
    else reservationStatus = 'MIXED';
  }
  return { reservationStatus, reservedUnits, releasedUnits, consumedUnits };
}

export function evaluateApprovalEligibility(input: {
  orderStatus: string;
  paymentStatus: string;
  deliveryFeeStatus: 'UNCONFIGURED' | 'CONFIGURED';
  deliveryFeeMinor: number | null;
  fulfilmentApprovalStatus: FulfilmentApprovalStatus;
  fulfilmentStage: FulfilmentStage;
  lateCaptureReconciliationRequired: boolean;
  razorpayPaymentId: string | null;
  capturedAttemptAmountMinor: number | null;
  paymentCurrency: string;
  totalMinor: number;
  reservationStatus: AdminFulfilmentOrderView['reservationStatus'];
  reservedUnits: number;
  expectedUnits?: number;
  demoPaymentApproved?: boolean;
  demoApprovalAllowedByServer?: boolean;
}): {
  eligible: boolean;
  code: string | null;
  reason: string | null;
} {
  if (input.fulfilmentApprovalStatus === 'APPROVED') {
    return {
      eligible: false,
      code: 'ORDER_ALREADY_APPROVED',
      reason: 'Order has already been approved for fulfilment and cannot be approved twice.'
    };
  }
  if (input.fulfilmentApprovalStatus === 'REJECTED' || input.orderStatus === 'REJECTED') {
    return {
      eligible: false,
      code: 'ORDER_ALREADY_REJECTED',
      reason: 'Order was already rejected and cannot be approved.'
    };
  }
  if (input.orderStatus === 'CANCELLED') {
    return {
      eligible: false,
      code: 'ORDER_CANCELLED',
      reason: 'Cancelled orders cannot be approved for fulfilment.'
    };
  }
  if (
    input.orderStatus === 'EXPIRED' ||
    input.fulfilmentStage === 'EXPIRED' ||
    input.lateCaptureReconciliationRequired
  ) {
    return {
      eligible: false,
      code: 'ORDER_EXPIRED_RECONCILIATION_REQUIRED',
      reason: 'Order expired or requires late-capture reconciliation and cannot be approved for fulfilment.'
    };
  }
  if (input.orderStatus !== 'ACCEPTED') {
    return {
      eligible: false,
      code: 'ORDER_NOT_ACCEPTED',
      reason: `Order must be ACCEPTED before Admin fulfilment approval. Current status: ${input.orderStatus}.`
    };
  }
  if (input.deliveryFeeStatus !== 'CONFIGURED' || input.deliveryFeeMinor === null) {
    return {
      eligible: false,
      code: 'PAYMENT_TOTAL_UNFINALIZED',
      reason: 'Payable order total is not finalized (fulfilment charge is UNCONFIGURED).'
    };
  }

  const hasCapturedPayment = input.paymentStatus === 'COMPLETED';
  const hasDemoApproval = Boolean(input.demoPaymentApproved);

  if (hasCapturedPayment) {
    if (!input.razorpayPaymentId || input.capturedAttemptAmountMinor === null) {
      return {
        eligible: false,
        code: 'CAPTURED_PAYMENT_NOT_VERIFIED',
        reason: 'No verified captured Razorpay payment attempt was found for this order.'
      };
    }
    if (input.capturedAttemptAmountMinor !== input.totalMinor || input.paymentCurrency !== 'INR') {
      return {
        eligible: false,
        code: 'CAPTURED_AMOUNT_MISMATCH',
        reason: 'Captured payment amount or currency does not match the finalized order total.'
      };
    }
  } else if (hasDemoApproval) {
    if (input.demoApprovalAllowedByServer === false) {
      return {
        eligible: false,
        code: 'DEMO_PAYMENT_DISABLED',
        reason:
          'Demo payment approvals cannot be advanced for fulfilment when demo mode is disabled or in production.'
      };
    }
  } else {
    return {
      eligible: false,
      code: 'PAYMENT_REQUIRED_BEFORE_APPROVAL',
      reason: 'Admin cannot approve an unpaid order. Buyer online payment (or Admin Demo Payment Approval) is required first.'
    };
  }

  if (input.reservationStatus !== 'RESERVED' || input.reservedUnits <= 0) {
    return {
      eligible: false,
      code: 'INVENTORY_RESERVATION_INVALID',
      reason: 'Active inventory reservation is missing or has already been released.'
    };
  }
  if (input.expectedUnits !== undefined && input.expectedUnits > 0 && input.reservedUnits !== input.expectedUnits) {
    return {
      eligible: false,
      code: 'INVENTORY_RESERVATION_INVALID',
      reason: 'Inventory reservation quantity no longer matches ordered item quantities.'
    };
  }
  return { eligible: true, code: null, reason: null };
}

export function evaluateDemoPaymentEligibility(input: {
  nodeEnv?: string;
  demoManualPaymentApprovalEnabled?: boolean;
  orderStatus: string;
  paymentMethod: string;
  paymentStatus: string;
  paymentExpiredAt?: string | Date | null;
  deliveryFeeStatus: 'UNCONFIGURED' | 'CONFIGURED';
  deliveryFeeMinor: number | null;
  subtotalMinor: number;
  totalMinor: number;
  fulfilmentApprovalStatus: FulfilmentApprovalStatus;
  fulfilmentStage: FulfilmentStage;
  lateCaptureReconciliationRequired?: boolean;
  hasCapturedRazorpayAttempt: boolean;
  hasExistingDemoApproval: boolean;
  reservationStatus: AdminFulfilmentOrderView['reservationStatus'];
  reservedUnits: number;
  expectedUnits?: number;
}): {
  eligible: boolean;
  code: string | null;
  status: 403 | 409 | null;
  reason: string | null;
} {
  if (input.nodeEnv === 'production') {
    return {
      eligible: false,
      code: 'DEMO_PAYMENT_DISABLED_IN_PRODUCTION',
      status: 403,
      reason: 'Demo payment approval is strictly disabled in production.'
    };
  }
  if (!input.demoManualPaymentApprovalEnabled) {
    return {
      eligible: false,
      code: 'DEMO_PAYMENT_DISABLED',
      status: 403,
      reason: 'Demo payment approval mode is disabled on the server (DEMO_MANUAL_PAYMENT_APPROVAL_ENABLED=false).'
    };
  }
  if (input.hasExistingDemoApproval) {
    return {
      eligible: false,
      code: 'DEMO_PAYMENT_ALREADY_APPROVED',
      status: 409,
      reason: 'A demonstration payment approval has already been recorded for this order.'
    };
  }
  if (input.paymentStatus === 'COMPLETED' || input.hasCapturedRazorpayAttempt) {
    return {
      eligible: false,
      code: 'REAL_PAYMENT_ALREADY_CAPTURED',
      status: 409,
      reason: 'This order already has a genuine captured Razorpay payment. Approve fulfilment directly instead.'
    };
  }
  if (input.orderStatus === 'REJECTED') {
    return {
      eligible: false,
      code: 'ORDER_REJECTED',
      status: 409,
      reason: 'Rejected orders cannot receive demo payment approval.'
    };
  }
  if (input.orderStatus === 'CANCELLED') {
    return {
      eligible: false,
      code: 'ORDER_CANCELLED',
      status: 409,
      reason: 'Cancelled orders cannot receive demo payment approval.'
    };
  }
  if (
    input.orderStatus === 'EXPIRED' ||
    input.fulfilmentStage === 'EXPIRED' ||
    Boolean(input.paymentExpiredAt) ||
    Boolean(input.lateCaptureReconciliationRequired)
  ) {
    return {
      eligible: false,
      code: 'ORDER_EXPIRED',
      status: 409,
      reason: 'Expired unpaid orders cannot receive demo payment approval.'
    };
  }
  if (input.orderStatus !== 'ACCEPTED') {
    return {
      eligible: false,
      code: 'ORDER_NOT_ACCEPTED',
      status: 409,
      reason: 'Seller must accept the order before Admin can approve demo payment.'
    };
  }
  if (input.fulfilmentApprovalStatus === 'APPROVED' || input.fulfilmentApprovalStatus === 'REJECTED') {
    return {
      eligible: false,
      code: 'FULFILMENT_ALREADY_DECIDED',
      status: 409,
      reason: 'Order has already received a final Admin fulfilment decision.'
    };
  }
  if (input.fulfilmentStage !== 'AWAITING_PAYMENT') {
    return {
      eligible: false,
      code: 'ORDER_NOT_AWAITING_PAYMENT',
      status: 409,
      reason: `Demo payment approval is only available while awaiting payment. Current stage: ${input.fulfilmentStage}.`
    };
  }
  if (input.paymentMethod !== 'UPI') {
    return {
      eligible: false,
      code: 'DEMO_PAYMENT_UPI_ONLY',
      status: 409,
      reason: 'Demo payment approval applies only to unpaid online (UPI) orders awaiting payment.'
    };
  }
  if (
    input.deliveryFeeStatus !== 'CONFIGURED' ||
    input.deliveryFeeMinor === null ||
    !Number.isSafeInteger(input.deliveryFeeMinor) ||
    input.deliveryFeeMinor < 0 ||
    !Number.isSafeInteger(input.totalMinor) ||
    input.totalMinor <= 0 ||
    input.totalMinor !== input.subtotalMinor + input.deliveryFeeMinor
  ) {
    return {
      eligible: false,
      code: 'PAYMENT_TOTAL_UNFINALIZED',
      status: 409,
      reason: 'Payable order total is not finalized yet (delivery fee is UNCONFIGURED).'
    };
  }
  if (input.reservationStatus !== 'RESERVED' || input.reservedUnits <= 0) {
    return {
      eligible: false,
      code: 'INVENTORY_RESERVATION_INVALID',
      status: 409,
      reason: 'Active inventory reservation is missing or has already been released.'
    };
  }
  if (input.expectedUnits !== undefined && input.expectedUnits > 0 && input.reservedUnits !== input.expectedUnits) {
    return {
      eligible: false,
      code: 'INVENTORY_RESERVATION_INVALID',
      status: 409,
      reason: 'Inventory reservation quantity no longer matches ordered item quantities.'
    };
  }
  return { eligible: true, code: null, status: null, reason: null };
}

function buildBuyerContactHint(bSnap: Record<string, unknown>, aSnap: Record<string, unknown>): string | null {
  const parts: string[] = [];
  const phone =
    (typeof bSnap.phone === 'string' && bSnap.phone.trim()) ||
    (typeof aSnap.contactPhone === 'string' && aSnap.contactPhone.trim()) ||
    '';
  const email = typeof bSnap.email === 'string' && bSnap.email.trim() ? bSnap.email.trim() : '';
  if (phone) parts.push(phone);
  if (email) parts.push(email);
  return parts.length > 0 ? parts.join(' · ') : null;
}

async function fetchOrderItemsByOrderIds(
  client: Pick<StrictPgClient, 'query'>,
  orderIds: string[]
): Promise<Map<string, AdminFulfilmentOrderItemView[]>> {
  const map = new Map<string, AdminFulfilmentOrderItemView[]>();
  if (orderIds.length === 0) return map;
  const res = await client.query(
    `SELECT id, order_id, line_number, listing_id, quantity, unit_price_minor, line_total_minor, snapshot
     FROM buyer_order_items
     WHERE order_id = ANY($1::uuid[])
     ORDER BY order_id ASC, line_number ASC`,
    [orderIds]
  );
  for (const row of res.rows) {
    const oid = String(row.order_id);
    const snap = row.snapshot && typeof row.snapshot === 'object' ? row.snapshot : {};
    const title =
      (typeof snap.title === 'string' && snap.title.trim()) ||
      (typeof snap.productName === 'string' && snap.productName.trim()) ||
      'Order Item';
    const items = map.get(oid) ?? [];
    items.push({
      id: String(row.id),
      lineNumber: Number(row.line_number),
      listingId: String(row.listing_id),
      title,
      quantity: Number(row.quantity),
      unitPriceMinor: Number(row.unit_price_minor),
      lineTotalMinor: Number(row.line_total_minor)
    });
    map.set(oid, items);
  }
  return map;
}

function mapAdminFulfilmentOrderRow(
  r: any,
  items: AdminFulfilmentOrderItemView[] = [],
  config?: Pick<GatewayConfig, 'nodeEnv' | 'demoManualPaymentApprovalEnabled'>
): AdminFulfilmentOrderView {
  const bSnap = r.buyer_snapshot && typeof r.buyer_snapshot === 'object' ? r.buyer_snapshot : {};
  const aSnap = r.address_snapshot && typeof r.address_snapshot === 'object' ? r.address_snapshot : {};
  const buyerDisplayName =
    (typeof bSnap.fullName === 'string' && bSnap.fullName.trim()) ||
    (typeof aSnap.recipientName === 'string' && aSnap.recipientName.trim()) ||
    'Buyer';
  const opt = (r.fulfilment_option || 'PRIORITY_DELIVERY') as FulfilmentOption;
  const orderStatus = String(r.status);
  const paymentStatus = String(r.payment_status);
  const subtotalMinor = Number(r.subtotal_minor);
  const deliveryFeeStatus = r.delivery_fee_status === 'CONFIGURED' ? 'CONFIGURED' : 'UNCONFIGURED';
  const deliveryFeeMinor =
    r.delivery_fee_minor === null || r.delivery_fee_minor === undefined
      ? null
      : Number(r.delivery_fee_minor);
  const totalMinor = Number(r.total_minor);
  const fulfilmentApprovalStatus = (r.fulfilment_approval_status || 'NOT_APPLICABLE') as FulfilmentApprovalStatus;
  const fulfilmentStage = (r.fulfilment_stage || 'PLACED') as FulfilmentStage;
  const razorpayPaymentId = r.razorpay_payment_id ? String(r.razorpay_payment_id) : null;
  const capturedAttemptAmountMinor =
    r.captured_amount_minor !== null && r.captured_amount_minor !== undefined
      ? Number(r.captured_amount_minor)
      : null;
  const paymentCurrency = r.attempt_currency ? String(r.attempt_currency) : 'INR';
  const rsv = deriveReservationStatus(r);
  const totalUnits = items.reduce((acc, it) => acc + it.quantity, 0);

  const isDemoPaymentApproved = Boolean(
    r.demo_approval_id && r.demo_is_demo && r.demo_approval_status === 'APPROVED'
  );
  const demoApprovalAllowedByServer = isDemoPaymentModeEnabled(config);

  const eligibility = evaluateApprovalEligibility({
    orderStatus,
    paymentStatus,
    deliveryFeeStatus,
    deliveryFeeMinor,
    fulfilmentApprovalStatus,
    fulfilmentStage,
    lateCaptureReconciliationRequired: Boolean(r.late_capture_reconciliation_required),
    razorpayPaymentId,
    capturedAttemptAmountMinor,
    paymentCurrency,
    totalMinor,
    reservationStatus: rsv.reservationStatus,
    reservedUnits: rsv.reservedUnits,
    expectedUnits: items.length > 0 ? totalUnits : undefined,
    demoPaymentApproved: isDemoPaymentApproved,
    demoApprovalAllowedByServer
  });

  const demoEligibility = evaluateDemoPaymentEligibility({
    nodeEnv: config?.nodeEnv,
    demoManualPaymentApprovalEnabled: config?.demoManualPaymentApprovalEnabled,
    orderStatus,
    paymentMethod: String(r.payment_method),
    paymentStatus,
    paymentExpiredAt: r.payment_expired_at,
    deliveryFeeStatus,
    deliveryFeeMinor,
    subtotalMinor,
    totalMinor,
    fulfilmentApprovalStatus,
    fulfilmentStage,
    lateCaptureReconciliationRequired: Boolean(r.late_capture_reconciliation_required),
    hasCapturedRazorpayAttempt: Boolean(razorpayPaymentId),
    hasExistingDemoApproval: isDemoPaymentApproved,
    reservationStatus: rsv.reservationStatus,
    reservedUnits: rsv.reservedUnits,
    expectedUnits: items.length > 0 ? totalUnits : undefined
  });

  const capturedMethodRaw =
    typeof r.captured_method === 'string' && r.captured_method.trim()
      ? r.captured_method.trim().toUpperCase()
      : null;

  return {
    orderId: String(r.id),
    storeId: String(r.store_id),
    storeName: String(r.store_name || ''),
    storeAddress: r.store_address ? String(r.store_address) : null,
    storePincode: r.store_pincode ? String(r.store_pincode) : null,
    buyerId: String(r.buyer_id),
    buyerDisplayName,
    buyerContactHint: buildBuyerContactHint(bSnap, aSnap),
    paymentMethod: String(r.payment_method),
    paymentStatus,
    paymentProvider: r.payment_provider ? String(r.payment_provider) : null,
    paymentProviderEnv: r.payment_provider_env ? String(r.payment_provider_env) : null,
    paymentCurrency,
    capturedPaymentMethod: paymentStatus === 'COMPLETED' ? capturedMethodRaw : null,
    paymentVerifiedAt: paymentStatus === 'COMPLETED' ? toIsoNullable(r.payment_verified_at) : null,
    checkoutSignatureVerified: Boolean(r.checkout_signature_verified),
    orderStatus,
    fulfilmentOption: opt,
    fulfilmentOptionLabel: FULFILMENT_OPTION_LABELS[opt] ?? opt,
    fulfilmentApprovalStatus,
    fulfilmentStage,
    subtotalMinor: Number(r.subtotal_minor),
    deliveryFeeStatus,
    deliveryFeeMinor,
    totalMinor,
    paymentDueAt: toIsoNullable(r.payment_due_at),
    paymentCapturedAt: toIsoNullable(r.payment_captured_at),
    paymentExpiredAt: toIsoNullable(r.payment_expired_at),
    fulfilmentApprovedAt: toIsoNullable(r.fulfilment_approved_at),
    fulfilmentRejectedAt: toIsoNullable(r.fulfilment_rejected_at),
    fulfilmentRejectionReason: r.fulfilment_rejection_reason ? String(r.fulfilment_rejection_reason) : null,
    packingStartedAt: toIsoNullable(r.packing_started_at),
    readyForCollectionAt: toIsoNullable(r.ready_for_collection_at),
    collectedAt: toIsoNullable(r.collected_at),
    acceptedAt: toIsoNullable(r.accepted_at),
    cancelledAt: toIsoNullable(r.cancelled_at),
    rejectedAt: toIsoNullable(r.rejected_at),
    lateCaptureReconciliationRequired: Boolean(r.late_capture_reconciliation_required),
    razorpayOrderId: r.razorpay_order_id ? String(r.razorpay_order_id) : null,
    razorpayPaymentId,
    capturedAttemptAmountMinor,
    deliveryId: r.delivery_id ? String(r.delivery_id) : null,
    deliveryStatus: r.delivery_status ? String(r.delivery_status) : null,
    deliveryReference: r.delivery_reference ? String(r.delivery_reference) : null,
    refundId: r.refund_id ? String(r.refund_id) : null,
    razorpayRefundId: r.razorpay_refund_id ? String(r.razorpay_refund_id) : null,
    refundStatus: r.refund_status ? String(r.refund_status) : null,
    refundAmountMinor:
      r.refund_amount_minor !== null && r.refund_amount_minor !== undefined
        ? Number(r.refund_amount_minor)
        : null,
    refundReason: r.refund_reason ? String(r.refund_reason) : null,
    refundFailureReason: r.refund_failure_reason ? String(r.refund_failure_reason) : null,
    refundProcessedAt: toIsoNullable(r.refund_processed_at),
    reservationStatus: rsv.reservationStatus,
    reservedUnits: rsv.reservedUnits,
    releasedUnits: rsv.releasedUnits,
    consumedUnits: rsv.consumedUnits,
    itemCount: items.length,
    totalUnits,
    items,
    canApprove: eligibility.eligible,
    approveBlockedReason: eligibility.reason,
    isDemoPaymentApproved,
    demoPaymentApproval: isDemoPaymentApproved
      ? {
          id: String(r.demo_approval_id),
          approvalMode: 'DEMO_MANUAL',
          isDemo: true,
          status: 'APPROVED',
          approvedByAdminId: String(r.demo_approved_by_admin_id),
          approvedByEmail: r.demo_approved_by_email ? String(r.demo_approved_by_email) : null,
          approvedByName: r.demo_approved_by_name ? String(r.demo_approved_by_name) : null,
          reason: String(r.demo_approval_reason || ''),
          previousPaymentStatus: String(r.demo_previous_payment_status || 'PENDING'),
          approvedAt: new Date(r.demo_approved_at).toISOString()
        }
      : null,
    canApproveDemoPayment: demoEligibility.eligible,
    demoPaymentBlockedReason: demoEligibility.reason,
    placedAt: new Date(r.placed_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString()
  };
}

export async function listAdminFulfilmentQueue(
  pool: StrictPgPool,
  params: {
    section?: string | null;
    approvalStatus?: string | null;
    fulfilmentOption?: string | null;
    fulfilmentStage?: string | null;
    q?: string | null;
    limit?: number;
    offset?: number;
  } = {},
  config?: Pick<GatewayConfig, 'nodeEnv' | 'demoManualPaymentApprovalEnabled'>
): Promise<{
  orders: AdminFulfilmentOrderView[];
  total: number;
  demoPaymentModeEnabled: boolean;
  summary: {
    awaitingPaymentCount: number;
    pendingApprovalCount: number;
    approvedCount: number;
    rejectedCount: number;
    storePickupReadyCount: number;
    storePickupCollectedCount: number;
    lateCaptureCount: number;
  };
}> {
  const limit = Math.max(1, Math.min(100, Number(params.limit ?? 25) || 25));
  const offset = Math.max(0, Number(params.offset ?? 0) || 0);

  const conds: string[] = ['1=1'];
  const values: unknown[] = [];
  let idx = 1;

  if (params.section && params.section.toUpperCase() !== 'ALL') {
    const sec = params.section.trim().toUpperCase();
    if (sec === 'AWAITING_PAYMENT') {
      conds.push(
        `(o.status = 'ACCEPTED' AND o.payment_status = 'PENDING' AND o.fulfilment_approval_status = 'NOT_APPLICABLE' AND dpa.id IS NULL)`
      );
    } else if (sec === 'PENDING_APPROVAL') {
      conds.push(
        `(o.fulfilment_approval_status = 'PENDING_APPROVAL' AND o.status = 'ACCEPTED' AND (o.payment_status = 'COMPLETED' OR (dpa.id IS NOT NULL AND dpa.is_demo = true AND dpa.status = 'APPROVED')))`
      );
    } else if (sec === 'APPROVED') {
      conds.push(`o.fulfilment_approval_status = 'APPROVED'`);
    } else if (sec === 'REJECTED') {
      conds.push(`(o.fulfilment_approval_status = 'REJECTED' OR o.status = 'REJECTED')`);
    } else {
      throw new FulfilmentDomainError('INVALID_FILTER', 400, 'Invalid section filter.');
    }
  }

  if (params.approvalStatus && params.approvalStatus.toUpperCase() !== 'ALL') {
    const raw = params.approvalStatus.trim().toUpperCase();
    if (!(FULFILMENT_APPROVAL_STATUSES as readonly string[]).includes(raw)) {
      throw new FulfilmentDomainError('INVALID_FILTER', 400, 'Invalid approvalStatus filter.');
    }
    conds.push(`o.fulfilment_approval_status = $${idx++}`);
    values.push(raw);
  }
  if (params.fulfilmentOption && params.fulfilmentOption.toUpperCase() !== 'ALL') {
    const opt = parseFulfilmentOption(params.fulfilmentOption);
    conds.push(`o.fulfilment_option = $${idx++}`);
    values.push(opt);
  }
  if (params.fulfilmentStage && params.fulfilmentStage.toUpperCase() !== 'ALL') {
    const stage = params.fulfilmentStage.trim().toUpperCase();
    if (!(FULFILMENT_STAGES as readonly string[]).includes(stage)) {
      throw new FulfilmentDomainError('INVALID_FILTER', 400, 'Invalid fulfilmentStage filter.');
    }
    conds.push(`o.fulfilment_stage = $${idx++}`);
    values.push(stage);
  }
  if (params.q && params.q.trim()) {
    const escaped = params.q.trim().replace(/[\\%_]/g, '\\$&');
    const like = `%${escaped}%`;
    conds.push(
      `(o.id::text ILIKE $${idx} ESCAPE '\\' OR m.business_name ILIKE $${idx} ESCAPE '\\' OR COALESCE(opa.razorpay_payment_id, '') ILIKE $${idx} ESCAPE '\\' OR COALESCE(o.buyer_snapshot->>'fullName', '') ILIKE $${idx} ESCAPE '\\')`
    );
    values.push(like);
    idx++;
  }

  const where = conds.join(' AND ');

  const summaryRes = await pool.query(
    `SELECT
       COUNT(*) FILTER (
         WHERE o.status = 'ACCEPTED'
           AND o.payment_status = 'PENDING'
           AND o.fulfilment_approval_status = 'NOT_APPLICABLE'
           AND NOT EXISTS (
             SELECT 1 FROM demo_order_payment_approvals dpa
             WHERE dpa.order_id = o.id AND dpa.is_demo = true AND dpa.status = 'APPROVED'
           )
       )::int AS awaiting_payment_count,
       COUNT(*) FILTER (
         WHERE o.fulfilment_approval_status = 'PENDING_APPROVAL'
           AND o.status = 'ACCEPTED'
           AND (
             o.payment_status = 'COMPLETED'
             OR EXISTS (
               SELECT 1 FROM demo_order_payment_approvals dpa
               WHERE dpa.order_id = o.id AND dpa.is_demo = true AND dpa.status = 'APPROVED'
             )
           )
       )::int AS pending_approval_count,
       COUNT(*) FILTER (WHERE o.fulfilment_approval_status = 'APPROVED')::int AS approved_count,
       COUNT(*) FILTER (WHERE o.fulfilment_approval_status = 'REJECTED' OR o.status = 'REJECTED')::int AS rejected_count,
       COUNT(*) FILTER (WHERE o.fulfilment_option = 'STORE_PICKUP' AND o.fulfilment_stage = 'READY_FOR_COLLECTION')::int AS pickup_ready_count,
       COUNT(*) FILTER (WHERE o.fulfilment_option = 'STORE_PICKUP' AND o.fulfilment_stage = 'COLLECTED')::int AS pickup_collected_count,
       COUNT(*) FILTER (WHERE o.late_capture_reconciliation_required = true)::int AS late_capture_count
     FROM buyer_orders o`
  );
  const sRow = summaryRes.rows[0] || {};

  const countRes = await pool.query(
    `SELECT COUNT(*)::int AS total
     FROM buyer_orders o
     JOIN merchants m ON m.id = o.store_id
     LEFT JOIN demo_order_payment_approvals dpa ON dpa.order_id = o.id AND dpa.is_demo = true
     LEFT JOIN LATERAL (
       SELECT razorpay_payment_id
       FROM order_payment_attempts
       WHERE order_id = o.id AND status = 'CAPTURED'
       ORDER BY captured_at DESC NULLS LAST, created_at DESC
       LIMIT 1
     ) opa ON true
     WHERE ${where}`,
    values
  );

  const listRes = await pool.query(
    `${ADMIN_FULFILMENT_ORDER_SELECT_FROM}
     WHERE ${where}
     ORDER BY
       CASE
         WHEN o.fulfilment_approval_status = 'PENDING_APPROVAL'
           AND (o.payment_status = 'COMPLETED' OR dpa.id IS NOT NULL)
         THEN 0
         ELSE 1
       END ASC,
       o.updated_at DESC,
       o.id DESC
     LIMIT $${idx++} OFFSET $${idx}`,
    [...values, limit, offset]
  );

  const orderIds = listRes.rows.map((r: any) => String(r.id));
  const itemsByOrder = await fetchOrderItemsByOrderIds(pool, orderIds);

  return {
    orders: listRes.rows.map((r: any) =>
      mapAdminFulfilmentOrderRow(r, itemsByOrder.get(String(r.id)) ?? [], config)
    ),
    total: Number(countRes.rows[0]?.total ?? 0),
    demoPaymentModeEnabled: isDemoPaymentModeEnabled(config),
    summary: {
      awaitingPaymentCount: Number(sRow.awaiting_payment_count ?? 0),
      pendingApprovalCount: Number(sRow.pending_approval_count ?? 0),
      approvedCount: Number(sRow.approved_count ?? 0),
      rejectedCount: Number(sRow.rejected_count ?? 0),
      storePickupReadyCount: Number(sRow.pickup_ready_count ?? 0),
      storePickupCollectedCount: Number(sRow.pickup_collected_count ?? 0),
      lateCaptureCount: Number(sRow.late_capture_count ?? 0)
    }
  };
}

export async function getAdminFulfilmentOrderDetail(
  pool: StrictPgPool,
  params: { orderId: string },
  config?: Pick<GatewayConfig, 'nodeEnv' | 'demoManualPaymentApprovalEnabled'>
): Promise<AdminFulfilmentOrderDetailView> {
  const orderId = parseCartUuid(params.orderId, 'orderId');
  const res = await pool.query(
    `${ADMIN_FULFILMENT_ORDER_SELECT_FROM}
     WHERE o.id = $1
     LIMIT 1`,
    [orderId]
  );
  if (res.rows.length === 0) {
    throw new FulfilmentDomainError('ORDER_NOT_FOUND', 404, 'Order not found.');
  }
  const row = res.rows[0];
  const [itemsByOrder, refundsRes, auditRes] = await Promise.all([
    fetchOrderItemsByOrderIds(pool, [orderId]),
    pool.query(
      `SELECT id, razorpay_refund_id, refund_status, amount_minor, currency, reason, failure_reason, processed_at, created_at
       FROM marketplace_refunds
       WHERE order_id = $1
       ORDER BY created_at DESC`,
      [orderId]
    ),
    pool.query(
      `SELECT id, action, previous_stage, new_stage, previous_approval_status, new_approval_status, actor_type, reason, created_at
       FROM order_fulfilment_audit
       WHERE order_id = $1
       ORDER BY created_at ASC, id ASC`,
      [orderId]
    )
  ]);

  const base = mapAdminFulfilmentOrderRow(row, itemsByOrder.get(orderId) ?? [], config);
  const aSnap = row.address_snapshot && typeof row.address_snapshot === 'object' ? row.address_snapshot : null;

  return {
    ...base,
    addressSnapshot:
      base.fulfilmentOption === 'STORE_PICKUP' || !aSnap
        ? null
        : {
            line1: typeof aSnap.line1 === 'string' ? aSnap.line1 : null,
            city: typeof aSnap.city === 'string' ? aSnap.city : null,
            pincode: typeof aSnap.pincode === 'string' ? aSnap.pincode : null,
            landmark: typeof aSnap.landmark === 'string' ? aSnap.landmark : null
          },
    refunds: refundsRes.rows.map((rf: any) => ({
      id: String(rf.id),
      razorpayRefundId: rf.razorpay_refund_id ? String(rf.razorpay_refund_id) : null,
      refundStatus: String(rf.refund_status),
      amountMinor: Number(rf.amount_minor),
      currency: String(rf.currency || 'INR'),
      reason: String(rf.reason || ''),
      failureReason: rf.failure_reason ? String(rf.failure_reason) : null,
      processedAt: toIsoNullable(rf.processed_at),
      createdAt: new Date(rf.created_at).toISOString()
    })),
    auditLogs: auditRes.rows.map((au: any) => ({
      id: String(au.id),
      action: String(au.action),
      previousStage: au.previous_stage ? String(au.previous_stage) : null,
      newStage: String(au.new_stage),
      previousApprovalStatus: au.previous_approval_status ? String(au.previous_approval_status) : null,
      newApprovalStatus: au.new_approval_status ? String(au.new_approval_status) : null,
      actorType: String(au.actor_type),
      reason: au.reason ? String(au.reason) : null,
      createdAt: new Date(au.created_at).toISOString()
    }))
  };
}

export async function approveDemoOrderPayment(
  pool: StrictPgPool,
  config: Pick<GatewayConfig, 'nodeEnv' | 'demoManualPaymentApprovalEnabled'>,
  params: { orderId: string; adminId: string; reason: unknown }
): Promise<{
  order: AdminFulfilmentOrderView;
  changed: boolean;
  isDemo: true;
  approvalMode: 'DEMO_MANUAL';
}> {
  if (config.nodeEnv === 'production') {
    throw new FulfilmentDomainError(
      'DEMO_PAYMENT_DISABLED_IN_PRODUCTION',
      403,
      'Demo payment approval is strictly prohibited in production.'
    );
  }
  if (config.demoManualPaymentApprovalEnabled !== true) {
    throw new FulfilmentDomainError(
      'DEMO_PAYMENT_DISABLED',
      403,
      'Demo payment approval mode is disabled on the server (DEMO_MANUAL_PAYMENT_APPROVAL_ENABLED=false).'
    );
  }

  const orderId = parseCartUuid(params.orderId, 'orderId');
  const adminId = parseCartUuid(params.adminId, 'adminId');
  const reason = typeof params.reason === 'string' ? params.reason.trim() : '';
  if (reason.length < 3 || reason.length > 500) {
    throw new FulfilmentDomainError(
      'DEMO_APPROVAL_REASON_REQUIRED',
      400,
      'A mandatory demonstration approval reason (3-500 characters) is required.'
    );
  }

  return withPgTransaction(pool, async (client) => {
    const oRes = await client.query(
      `SELECT o.*, m.business_name AS store_name
       FROM buyer_orders o
       JOIN merchants m ON m.id = o.store_id
       WHERE o.id = $1
       FOR UPDATE OF o`,
      [orderId]
    );
    if (oRes.rows.length === 0) {
      throw new FulfilmentDomainError('ORDER_NOT_FOUND', 404, 'Order not found.');
    }
    const o = oRes.rows[0];

    const existingDemoRes = await client.query(
      `SELECT id FROM demo_order_payment_approvals WHERE order_id = $1 FOR UPDATE`,
      [orderId]
    );
    const capRes = await client.query(
      `SELECT id FROM order_payment_attempts WHERE order_id = $1 AND status = 'CAPTURED' LIMIT 1`,
      [orderId]
    );
    const rsvRes = await client.query(
      `SELECT
         COALESCE(SUM(reserved_qty) FILTER (WHERE status = 'RESERVED'), 0)::int AS rsv_reserved_units,
         COUNT(*) FILTER (WHERE status = 'RESERVED')::int AS rsv_reserved_rows,
         COUNT(*)::int AS rsv_total_rows
       FROM order_reservations
       WHERE order_id = $1`,
      [orderId]
    );
    const itemsQtyRes = await client.query(
      `SELECT COALESCE(SUM(quantity), 0)::int AS expected_units FROM buyer_order_items WHERE order_id = $1`,
      [orderId]
    );

    const rsv = rsvRes.rows[0] || {};
    const expectedUnits = Number(itemsQtyRes.rows[0]?.expected_units ?? 0);
    const reservedUnits = Number(rsv.rsv_reserved_units ?? 0);
    const totalRsvRows = Number(rsv.rsv_total_rows ?? 0);
    const reservedRows = Number(rsv.rsv_reserved_rows ?? 0);
    const reservationStatus: AdminFulfilmentOrderView['reservationStatus'] =
      totalRsvRows === 0 ? 'NONE' : reservedRows === totalRsvRows ? 'RESERVED' : 'MIXED';

    const deliveryFeeStatus = o.delivery_fee_status === 'CONFIGURED' ? 'CONFIGURED' : 'UNCONFIGURED';
    const deliveryFeeMinor =
      o.delivery_fee_minor === null || o.delivery_fee_minor === undefined
        ? null
        : Number(o.delivery_fee_minor);

    const eligibility = evaluateDemoPaymentEligibility({
      nodeEnv: config.nodeEnv,
      demoManualPaymentApprovalEnabled: config.demoManualPaymentApprovalEnabled,
      orderStatus: String(o.status),
      paymentMethod: String(o.payment_method),
      paymentStatus: String(o.payment_status),
      paymentExpiredAt: o.payment_expired_at,
      deliveryFeeStatus,
      deliveryFeeMinor,
      subtotalMinor: Number(o.subtotal_minor),
      totalMinor: Number(o.total_minor),
      fulfilmentApprovalStatus: (o.fulfilment_approval_status || 'NOT_APPLICABLE') as FulfilmentApprovalStatus,
      fulfilmentStage: (o.fulfilment_stage || 'PLACED') as FulfilmentStage,
      lateCaptureReconciliationRequired: Boolean(o.late_capture_reconciliation_required),
      hasCapturedRazorpayAttempt: capRes.rows.length > 0,
      hasExistingDemoApproval: existingDemoRes.rows.length > 0,
      reservationStatus,
      reservedUnits,
      expectedUnits: expectedUnits > 0 ? expectedUnits : undefined
    });

    if (!eligibility.eligible) {
      throw new FulfilmentDomainError(
        eligibility.code || 'DEMO_PAYMENT_NOT_ELIGIBLE',
        eligibility.status ?? 409,
        eligibility.reason || 'Order is not eligible for demo payment approval.'
      );
    }

    const opt = (o.fulfilment_option || 'PRIORITY_DELIVERY') as FulfilmentOption;
    const demoInsertRes = await client.query(
      `INSERT INTO demo_order_payment_approvals
         (order_id, approval_mode, is_demo, status, previous_payment_status, approved_by_admin_id, reason, metadata)
       VALUES ($1, 'DEMO_MANUAL', true, 'APPROVED', $2, $3, $4, $5::jsonb)
       RETURNING id`,
      [
        orderId,
        String(o.payment_status),
        adminId,
        reason,
        JSON.stringify({
          isDemo: true,
          approvalMode: 'DEMO_MANUAL',
          confirmationStatement: DEMO_PAYMENT_CONFIRMATION_STATEMENT,
          paymentMethod: String(o.payment_method),
          orderTotalMinor: Number(o.total_minor),
          fulfilmentOption: opt
        })
      ]
    );
    const demoApprovalId = String(demoInsertRes.rows[0].id);

    await client.query(
      `UPDATE buyer_orders
       SET fulfilment_approval_status = 'PENDING_APPROVAL',
           fulfilment_stage = 'DEMO_PAID_AWAITING_APPROVAL',
           expiry_locked_by = NULL,
           expiry_lease_expires_at = NULL,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [orderId]
    );

    await appendOrderFulfilmentAudit(client, {
      orderId,
      action: 'ADMIN_DEMO_PAYMENT_APPROVED',
      previousStage: String(o.fulfilment_stage || 'AWAITING_PAYMENT'),
      newStage: 'DEMO_PAID_AWAITING_APPROVAL',
      previousApprovalStatus: String(o.fulfilment_approval_status || 'NOT_APPLICABLE'),
      newApprovalStatus: 'PENDING_APPROVAL',
      actorType: 'ADMIN',
      actorId: adminId,
      reason,
      metadata: {
        demoApprovalId,
        approvalMode: 'DEMO_MANUAL',
        isDemo: true,
        realMoneyCollected: false,
        previousPaymentStatus: String(o.payment_status),
        fulfilmentOption: opt
      }
    });

    await queueDualOrderNotification(client, {
      merchantId: String(o.store_id),
      orderId,
      eventType: 'DEMO_PAYMENT_APPROVED',
      payload: {
        businessName: o.store_name,
        fulfilmentOption: opt,
        fulfilmentOptionLabel: FULFILMENT_OPTION_LABELS[opt] ?? opt,
        approvalMode: 'DEMO_MANUAL',
        isDemo: true
      },
      notifyBuyer: true,
      notifyOwner: true
    });

    const updatedView = await loadSingleAdminFulfilmentView(client, orderId, config);
    return {
      order: updatedView,
      changed: true,
      isDemo: true,
      approvalMode: 'DEMO_MANUAL'
    };
  });
}

export async function approveOrderForFulfilment(
  pool: StrictPgPool,
  params: { orderId: string; adminId: string; note?: unknown },
  config?: Pick<GatewayConfig, 'nodeEnv' | 'demoManualPaymentApprovalEnabled'>
): Promise<{ order: AdminFulfilmentOrderView; changed: boolean }> {
  const orderId = parseCartUuid(params.orderId, 'orderId');
  const adminId = parseCartUuid(params.adminId, 'adminId');
  const note =
    typeof params.note === 'string' && params.note.trim()
      ? params.note.trim().slice(0, 400)
      : 'Verified payment clearance and approved order for store packing.';

  return withPgTransaction(pool, async (client) => {
    const oRes = await client.query(
      `SELECT o.*, m.business_name AS store_name
       FROM buyer_orders o
       JOIN merchants m ON m.id = o.store_id
       WHERE o.id = $1
       FOR UPDATE OF o`,
      [orderId]
    );
    if (oRes.rows.length === 0) {
      throw new FulfilmentDomainError('ORDER_NOT_FOUND', 404, 'Order not found.');
    }
    const o = oRes.rows[0];

    const capRes = await client.query(
      `SELECT id, razorpay_order_id, razorpay_payment_id, amount_minor, currency
       FROM order_payment_attempts
       WHERE order_id = $1 AND status = 'CAPTURED'
       ORDER BY captured_at DESC NULLS LAST, created_at DESC
       LIMIT 1`,
      [orderId]
    );
    const demoRes = await client.query(
      `SELECT id, approval_mode, is_demo, status
       FROM demo_order_payment_approvals
       WHERE order_id = $1 AND is_demo = true AND status = 'APPROVED'
       LIMIT 1`,
      [orderId]
    );
    const rsvRes = await client.query(
      `SELECT
         COALESCE(SUM(reserved_qty) FILTER (WHERE status = 'RESERVED'), 0)::int AS rsv_reserved_units,
         COUNT(*) FILTER (WHERE status = 'RESERVED')::int AS rsv_reserved_rows,
         COUNT(*)::int AS rsv_total_rows
       FROM order_reservations
       WHERE order_id = $1`,
      [orderId]
    );
    const itemsQtyRes = await client.query(
      `SELECT COALESCE(SUM(quantity), 0)::int AS expected_units FROM buyer_order_items WHERE order_id = $1`,
      [orderId]
    );

    const cap = capRes.rows[0] || null;
    const demoRow = demoRes.rows[0] || null;
    const demoPaymentApproved = Boolean(demoRow);
    const demoApprovalAllowedByServer = isDemoPaymentModeEnabled(config);
    const rsv = rsvRes.rows[0] || {};
    const expectedUnits = Number(itemsQtyRes.rows[0]?.expected_units ?? 0);
    const reservedUnits = Number(rsv.rsv_reserved_units ?? 0);
    const totalRsvRows = Number(rsv.rsv_total_rows ?? 0);
    const reservedRows = Number(rsv.rsv_reserved_rows ?? 0);
    const reservationStatus: AdminFulfilmentOrderView['reservationStatus'] =
      totalRsvRows === 0 ? 'NONE' : reservedRows === totalRsvRows ? 'RESERVED' : 'MIXED';

    const eligibility = evaluateApprovalEligibility({
      orderStatus: String(o.status),
      paymentStatus: String(o.payment_status),
      deliveryFeeStatus: o.delivery_fee_status === 'CONFIGURED' ? 'CONFIGURED' : 'UNCONFIGURED',
      deliveryFeeMinor:
        o.delivery_fee_minor === null || o.delivery_fee_minor === undefined
          ? null
          : Number(o.delivery_fee_minor),
      fulfilmentApprovalStatus: (o.fulfilment_approval_status || 'NOT_APPLICABLE') as FulfilmentApprovalStatus,
      fulfilmentStage: (o.fulfilment_stage || 'PLACED') as FulfilmentStage,
      lateCaptureReconciliationRequired: Boolean(o.late_capture_reconciliation_required),
      razorpayPaymentId: cap?.razorpay_payment_id ? String(cap.razorpay_payment_id) : null,
      capturedAttemptAmountMinor: cap ? Number(cap.amount_minor) : null,
      paymentCurrency: cap?.currency ? String(cap.currency) : 'INR',
      totalMinor: Number(o.total_minor),
      reservationStatus,
      reservedUnits,
      expectedUnits: expectedUnits > 0 ? expectedUnits : undefined,
      demoPaymentApproved,
      demoApprovalAllowedByServer
    });

    if (!eligibility.eligible) {
      throw new FulfilmentDomainError(
        eligibility.code || 'ORDER_NOT_ELIGIBLE_FOR_APPROVAL',
        409,
        eligibility.reason || 'Order is not eligible for fulfilment approval.'
      );
    }

    await client.query(
      `UPDATE buyer_orders
       SET fulfilment_approval_status = 'APPROVED',
           fulfilment_stage = 'APPROVED_FOR_PACKING',
           fulfilment_approved_at = CURRENT_TIMESTAMP,
           fulfilment_approved_by = $2,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [orderId, adminId]
    );

    const opt = (o.fulfilment_option || 'PRIORITY_DELIVERY') as FulfilmentOption;
    await appendOrderFulfilmentAudit(client, {
      orderId,
      action: 'ADMIN_FULFILMENT_APPROVED',
      previousStage: String(o.fulfilment_stage || 'PAID_AWAITING_APPROVAL'),
      newStage: 'APPROVED_FOR_PACKING',
      previousApprovalStatus: String(o.fulfilment_approval_status || 'PENDING_APPROVAL'),
      newApprovalStatus: 'APPROVED',
      actorType: 'ADMIN',
      actorId: adminId,
      reason: note,
      metadata: cap
        ? {
            fulfilmentOption: opt,
            capturedAttemptId: String(cap.id),
            razorpayPaymentId: cap.razorpay_payment_id
          }
        : {
            fulfilmentOption: opt,
            approvalMode: 'DEMO_MANUAL',
            isDemo: true,
            demoApprovalId: demoRow ? String(demoRow.id) : null,
            realMoneyCollected: false
          }
    });

    await queueDualOrderNotification(client, {
      merchantId: String(o.store_id),
      orderId,
      eventType: 'ORDER_FULFILMENT_APPROVED',
      payload: {
        businessName: o.store_name,
        fulfilmentOption: opt,
        fulfilmentOptionLabel: FULFILMENT_OPTION_LABELS[opt] ?? opt,
        ...(demoPaymentApproved && !cap ? { isDemoOrder: true } : {})
      },
      notifyBuyer: true,
      notifyOwner: true
    });

    const updatedView = await loadSingleAdminFulfilmentView(client, orderId, config);
    return { order: updatedView, changed: true };
  });
}

async function loadSingleAdminFulfilmentView(
  client: Pick<StrictPgClient, 'query'>,
  orderId: string,
  config?: Pick<GatewayConfig, 'nodeEnv' | 'demoManualPaymentApprovalEnabled'>
): Promise<AdminFulfilmentOrderView> {
  const res = await client.query(
    `${ADMIN_FULFILMENT_ORDER_SELECT_FROM}
     WHERE o.id = $1
     LIMIT 1`,
    [orderId]
  );
  const itemsByOrder = await fetchOrderItemsByOrderIds(client, [orderId]);
  return mapAdminFulfilmentOrderRow(res.rows[0], itemsByOrder.get(orderId) ?? [], config);
}

export async function rejectOrderForFulfilment(
  pool: StrictPgPool,
  config: Pick<GatewayConfig, 'razorpayMode' | 'nodeEnv' | 'demoManualPaymentApprovalEnabled'>,
  razorpayClient: RazorpayClient,
  params: { orderId: string; adminId: string; reason: unknown }
): Promise<{
  order: AdminFulfilmentOrderView;
  refundTriggered: boolean;
  refundId: string | null;
  refundStatus: string | null;
  changed: boolean;
}> {
  const orderId = parseCartUuid(params.orderId, 'orderId');
  const adminId = parseCartUuid(params.adminId, 'adminId');
  const reason = typeof params.reason === 'string' ? params.reason.trim() : '';
  if (reason.length < 3 || reason.length > 500) {
    throw new FulfilmentDomainError(
      'REJECTION_REASON_REQUIRED',
      400,
      'A mandatory rejection reason (3-500 characters) is required when rejecting an order.'
    );
  }

  // 1. Validate state before refund attempt (real payment triggers refund; demo payment rejects cleanly without refund)
  const preCheck = await pool.query(
    `SELECT o.id, o.status, o.payment_status, o.fulfilment_approval_status, o.store_id,
            (SELECT id FROM marketplace_settlement_obligations WHERE order_id = o.id LIMIT 1) AS obligation_id,
            dpa.id AS demo_approval_id,
            dpa.status AS demo_approval_status
     FROM buyer_orders o
     LEFT JOIN demo_order_payment_approvals dpa
       ON dpa.order_id = o.id AND dpa.is_demo = true AND dpa.status = 'APPROVED'
     WHERE o.id = $1
     LIMIT 1`,
    [orderId]
  );
  if (preCheck.rows.length === 0) {
    throw new FulfilmentDomainError('ORDER_NOT_FOUND', 404, 'Order not found.');
  }
  const pre = preCheck.rows[0];
  if (pre.fulfilment_approval_status === 'REJECTED') {
    throw new FulfilmentDomainError(
      'ORDER_ALREADY_REJECTED',
      409,
      'Order fulfilment has already been rejected.'
    );
  }
  if (pre.fulfilment_approval_status === 'APPROVED') {
    throw new FulfilmentDomainError(
      'ORDER_ALREADY_APPROVED',
      409,
      'Order has already been approved for fulfilment.'
    );
  }
  const isRealPaid = pre.payment_status === 'COMPLETED';
  const isDemoPaid = Boolean(pre.demo_approval_id && pre.demo_approval_status === 'APPROVED');
  if (pre.status !== 'ACCEPTED' || (!isRealPaid && !isDemoPaid)) {
    throw new FulfilmentDomainError(
      'ORDER_NOT_ELIGIBLE_FOR_FULFILMENT_REJECTION',
      409,
      'Only accepted, payment-verified (or demo-approved) orders awaiting fulfilment review can be rejected via Admin Fulfilment Rejection.'
    );
  }
  if (pre.fulfilment_approval_status !== 'PENDING_APPROVAL') {
    throw new FulfilmentDomainError(
      'ORDER_ALREADY_DECIDED',
      409,
      `Order fulfilment decision is already ${pre.fulfilment_approval_status}.`
    );
  }

  // 2. Trigger real refund workflow ONLY if a genuine payment was captured (never create fake Razorpay refunds for demo approvals)
  let refundId: string | null = null;
  let refundTriggered = false;
  let refundStatus: string | null = null;
  if (isRealPaid) {
    if (pre.obligation_id) {
      try {
        const refRes = await initiateOrderRefund(pool, config, razorpayClient, {
          orderId,
          reason: `Admin fulfilment rejected: ${reason}`,
          idempotencyKey: `fulfil_reject_${orderId}`,
          actorType: 'ADMIN',
          actorId: adminId,
          allowClawbackAdvance: true
        });
        refundId = refRes.refund.id;
        refundStatus = refRes.refund.refundStatus;
        refundTriggered = true;
      } catch (err) {
        if (err instanceof SettlementDomainError) {
          const mappedStatus = (
            [400, 403, 404, 409, 422, 502, 503].includes(err.status) ? err.status : 409
          ) as 400 | 403 | 404 | 409 | 422 | 502 | 503;
          throw new FulfilmentDomainError(err.code, mappedStatus, err.message);
        }
        throw err;
      }
    } else {
      throw new FulfilmentDomainError(
        'SETTLEMENT_OBLIGATION_NOT_FOUND',
        409,
        'Cannot reject paid order without a recorded captured settlement obligation for refund.'
      );
    }
  }

  // 3. Finalize rejection atomically while keeping payment_status unchanged
  return withPgTransaction(pool, async (client) => {
    const oRes = await client.query(
      `SELECT o.*, m.business_name AS store_name
       FROM buyer_orders o
       JOIN merchants m ON m.id = o.store_id
       WHERE o.id = $1
       FOR UPDATE OF o`,
      [orderId]
    );
    const o = oRes.rows[0];
    if (o.fulfilment_approval_status === 'REJECTED') {
      const existingView = await loadSingleAdminFulfilmentView(client, orderId, config);
      return {
        order: existingView,
        refundTriggered,
        refundId,
        refundStatus: existingView.refundStatus ?? refundStatus,
        changed: false
      };
    }

    // Release active inventory reservations back online inside same TX
    const rsvRes = await client.query(
      `SELECT r.id, r.listing_id, r.reserved_qty
       FROM order_reservations r
       WHERE r.order_id = $1 AND r.merchant_id = $2 AND r.status = 'RESERVED'
       ORDER BY r.listing_id ASC
       FOR UPDATE`,
      [orderId, String(o.store_id)]
    );
    if (rsvRes.rows.length > 0) {
      const listingIds = rsvRes.rows.map((r: { listing_id: string }) => r.listing_id);
      await client.query(
        `SELECT listing_id FROM store_listing_inventory
         WHERE merchant_id = $1 AND listing_id = ANY($2::uuid[])
         ORDER BY listing_id ASC FOR UPDATE`,
        [String(o.store_id), listingIds]
      );
      for (const rsv of rsvRes.rows) {
        const qty = Number(rsv.reserved_qty);
        await client.query(
          `INSERT INTO reservation_events
             (reservation_id, order_id, merchant_id, listing_id, event_type, qty, actor_type, actor_id, reason)
           VALUES ($1, $2, $3, $4, 'ORDER_RELEASE', $5, 'SYSTEM', $6, $7)`,
          [rsv.id, orderId, String(o.store_id), rsv.listing_id, qty, adminId, `Admin fulfilment rejection: ${reason}`]
        );
        await client.query(
          `UPDATE order_reservations SET status = 'RELEASED', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
          [rsv.id]
        );
        await client.query(
          `UPDATE store_listing_inventory
           SET reserved_quantity = GREATEST(0, reserved_quantity - $1),
               stock_status = CASE
                 WHEN (allocated_quantity - GREATEST(0, reserved_quantity - $1)) > 0 THEN 'IN_STOCK'
                 WHEN (allocated_quantity - GREATEST(0, reserved_quantity - $1)) = 0
                   AND GREATEST(0, reserved_quantity - $1) > 0 THEN 'RESERVED_ONLY'
                 ELSE 'OUT_OF_STOCK'
               END,
               version = version + 1,
               updated_at = CURRENT_TIMESTAMP
           WHERE listing_id = $2 AND merchant_id = $3`,
          [qty, rsv.listing_id, String(o.store_id)]
        );
      }
    }

    await client.query(
      `UPDATE buyer_orders
       SET status = 'REJECTED',
           rejection_reason = $2,
           rejected_at = COALESCE(rejected_at, CURRENT_TIMESTAMP),
           fulfilment_approval_status = 'REJECTED',
           fulfilment_stage = 'REJECTED',
           fulfilment_rejected_at = CURRENT_TIMESTAMP,
           fulfilment_rejected_by = $3,
           fulfilment_rejection_reason = $2,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [orderId, reason, adminId]
    );

    await appendOrderFulfilmentAudit(client, {
      orderId,
      action: 'ADMIN_FULFILMENT_REJECTED',
      previousStage: String(
        o.fulfilment_stage || (isDemoPaid ? 'DEMO_PAID_AWAITING_APPROVAL' : 'PAID_AWAITING_APPROVAL')
      ),
      newStage: 'REJECTED',
      previousApprovalStatus: String(o.fulfilment_approval_status || 'PENDING_APPROVAL'),
      newApprovalStatus: 'REJECTED',
      actorType: 'ADMIN',
      actorId: adminId,
      reason,
      metadata: {
        refundId,
        refundTriggered,
        refundStatus,
        isDemoOrder: isDemoPaid && !isRealPaid
      }
    });

    await queueDualOrderNotification(client, {
      merchantId: String(o.store_id),
      orderId,
      eventType: 'ORDER_FULFILMENT_REJECTED',
      payload: {
        businessName: o.store_name,
        reason,
        refundId,
        refundStatus,
        isDemoOrder: isDemoPaid && !isRealPaid
      },
      notifyBuyer: true,
      notifyOwner: true
    });

    const updatedView = await loadSingleAdminFulfilmentView(client, orderId, config);
    return {
      order: updatedView,
      refundTriggered,
      refundId,
      refundStatus: updatedView.refundStatus ?? refundStatus,
      changed: true
    };
  });
}

export async function startOrderPacking(
  pool: StrictPgPool,
  params: { storeId: string; orderId: string; actorSellerAccountId: string },
  config: Pick<GatewayConfig, 'nodeEnv' | 'demoManualPaymentApprovalEnabled'> = {
    nodeEnv: 'development',
    demoManualPaymentApprovalEnabled: false
  }
): Promise<{
  orderId: string;
  fulfilmentStage: FulfilmentStage;
  packingStartedAt: string;
  changed: boolean;
}> {
  const storeId = parseCartUuid(params.storeId, 'storeId');
  const orderId = parseCartUuid(params.orderId, 'orderId');
  const actorSellerAccountId = parseCartUuid(params.actorSellerAccountId, 'actorSellerAccountId');

  return withPgTransaction(pool, async (client) => {
    const oRes = await client.query(
      `SELECT o.id, o.store_id, o.status, o.payment_status, o.fulfilment_option,
              o.fulfilment_approval_status, o.fulfilment_stage, o.packing_started_at,
              m.business_name AS store_name
       FROM buyer_orders o
       JOIN merchants m ON m.id = o.store_id
       WHERE o.id = $1 AND o.store_id = $2
       FOR UPDATE OF o`,
      [orderId, storeId]
    );
    if (oRes.rows.length === 0) {
      throw new FulfilmentDomainError('ORDER_NOT_FOUND', 404, 'Order not found for this store.');
    }
    const o = oRes.rows[0];

    if (o.fulfilment_stage === 'PACKING') {
      return {
        orderId,
        fulfilmentStage: 'PACKING' as const,
        packingStartedAt: new Date(o.packing_started_at).toISOString(),
        changed: false
      };
    }

    if (o.status !== 'ACCEPTED') {
      throw new FulfilmentDomainError(
        'ORDER_NOT_ACCEPTED',
        409,
        `Order cannot start packing in status ${o.status}.`
      );
    }

    const demoCleared =
      o.payment_status !== 'COMPLETED'
        ? await isOrderClearedByDemoPayment(client, orderId, config)
        : false;
    if (o.payment_status !== 'COMPLETED' && !demoCleared) {
      throw new FulfilmentDomainError(
        'PAYMENT_REQUIRED_BEFORE_PACKING',
        409,
        'Buyer payment (or server-enabled Admin Demo Payment Approval) must be recorded before starting order packing.'
      );
    }

    if (o.fulfilment_approval_status !== 'APPROVED') {
      throw new FulfilmentDomainError(
        'ADMIN_APPROVAL_REQUIRED_BEFORE_PACKING',
        409,
        'Admin fulfilment approval is required before packing this order.'
      );
    }

    if (o.fulfilment_stage !== 'APPROVED_FOR_PACKING') {
      throw new FulfilmentDomainError(
        'INVALID_FULFILMENT_STAGE',
        409,
        `Order cannot start packing from stage ${o.fulfilment_stage}.`
      );
    }

    const upd = await client.query(
      `UPDATE buyer_orders
       SET fulfilment_stage = 'PACKING',
           packing_started_at = CURRENT_TIMESTAMP,
           packing_started_by = $2,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1
       RETURNING packing_started_at`,
      [orderId, actorSellerAccountId]
    );

    const opt = (o.fulfilment_option || 'PRIORITY_DELIVERY') as FulfilmentOption;
    await appendOrderFulfilmentAudit(client, {
      orderId,
      action: 'SELLER_PACKING_STARTED',
      previousStage: String(o.fulfilment_stage),
      newStage: 'PACKING',
      previousApprovalStatus: String(o.fulfilment_approval_status),
      newApprovalStatus: 'APPROVED',
      actorType: 'SELLER',
      actorId: actorSellerAccountId,
      metadata: { fulfilmentOption: opt }
    });

    await queueDualOrderNotification(client, {
      merchantId: storeId,
      orderId,
      eventType: 'ORDER_PACKING_STARTED',
      payload: {
        businessName: o.store_name,
        fulfilmentOption: opt,
        fulfilmentOptionLabel: FULFILMENT_OPTION_LABELS[opt] ?? opt
      },
      notifyBuyer: true,
      notifyOwner: false
    });

    return {
      orderId,
      fulfilmentStage: 'PACKING' as const,
      packingStartedAt: new Date(upd.rows[0].packing_started_at).toISOString(),
      changed: true
    };
  });
}

export async function confirmStorePickupCollection(
  pool: StrictPgPool,
  params: { storeId: string; orderId: string; actorSellerAccountId: string; note?: unknown },
  config: Pick<GatewayConfig, 'nodeEnv' | 'demoManualPaymentApprovalEnabled'> = {
    nodeEnv: 'development',
    demoManualPaymentApprovalEnabled: false
  }
): Promise<{
  orderId: string;
  fulfilmentStage: FulfilmentStage;
  collectedAt: string;
  changed: boolean;
}> {
  const storeId = parseCartUuid(params.storeId, 'storeId');
  const orderId = parseCartUuid(params.orderId, 'orderId');
  const actorSellerAccountId = parseCartUuid(params.actorSellerAccountId, 'actorSellerAccountId');
  const note =
    typeof params.note === 'string' && params.note.trim()
      ? params.note.trim().slice(0, 300)
      : 'Customer collected order at store counter.';

  return withPgTransaction(pool, async (client) => {
    const oRes = await client.query(
      `SELECT o.id, o.store_id, o.status, o.payment_status, o.fulfilment_option,
              o.fulfilment_approval_status, o.fulfilment_stage, o.collected_at,
              m.business_name AS store_name
       FROM buyer_orders o
       JOIN merchants m ON m.id = o.store_id
       WHERE o.id = $1 AND o.store_id = $2
       FOR UPDATE OF o`,
      [orderId, storeId]
    );
    if (oRes.rows.length === 0) {
      throw new FulfilmentDomainError('ORDER_NOT_FOUND', 404, 'Order not found for this store.');
    }
    const o = oRes.rows[0];

    if (o.fulfilment_option !== 'STORE_PICKUP') {
      throw new FulfilmentDomainError(
        'NOT_STORE_PICKUP_ORDER',
        409,
        'Pickup collection confirmation is valid only for STORE_PICKUP orders.'
      );
    }

    if (o.fulfilment_stage === 'COLLECTED') {
      return {
        orderId,
        fulfilmentStage: 'COLLECTED' as const,
        collectedAt: new Date(o.collected_at).toISOString(),
        changed: false
      };
    }

    const demoCleared =
      o.payment_status !== 'COMPLETED'
        ? await isOrderClearedByDemoPayment(client, orderId, config)
        : false;
    if (
      o.status !== 'ACCEPTED' ||
      (o.payment_status !== 'COMPLETED' && !demoCleared) ||
      o.fulfilment_approval_status !== 'APPROVED'
    ) {
      throw new FulfilmentDomainError(
        'ORDER_NOT_ELIGIBLE_FOR_COLLECTION',
        409,
        'Order must be accepted, payment-verified (or demo-approved), and Admin-approved before confirming store pickup collection.'
      );
    }

    if (o.fulfilment_stage !== 'READY_FOR_COLLECTION') {
      throw new FulfilmentDomainError(
        'PICKUP_NOT_READY_FOR_COLLECTION',
        409,
        `Order must be marked Ready for Customer Collection before confirming collection. Current stage: ${o.fulfilment_stage}.`
      );
    }

    // Consume active reserved online stock upon confirmed handover
    const rsvRes = await client.query(
      `SELECT id, listing_id, reserved_qty
       FROM order_reservations
       WHERE order_id = $1 AND merchant_id = $2 AND status = 'RESERVED'
       ORDER BY listing_id ASC
       FOR UPDATE`,
      [orderId, storeId]
    );
    if (rsvRes.rows.length > 0) {
      const listingIds = rsvRes.rows.map((r: { listing_id: string }) => r.listing_id);
      await client.query(
        `SELECT listing_id FROM store_listing_inventory
         WHERE merchant_id = $1 AND listing_id = ANY($2::uuid[])
         ORDER BY listing_id ASC FOR UPDATE`,
        [storeId, listingIds]
      );
      for (const rsv of rsvRes.rows) {
        const qty = Number(rsv.reserved_qty);
        await client.query(
          `INSERT INTO reservation_events
             (reservation_id, order_id, merchant_id, listing_id, event_type, qty, actor_type, actor_id, reason)
           VALUES ($1, $2, $3, $4, 'ORDER_CONSUMPTION', $5, 'SELLER', $6, $7)`,
          [rsv.id, orderId, storeId, rsv.listing_id, qty, actorSellerAccountId, note]
        );
        await client.query(
          `UPDATE order_reservations SET status = 'CONSUMED', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
          [rsv.id]
        );
        await client.query(
          `UPDATE store_listing_inventory
           SET allocated_quantity = GREATEST(0, allocated_quantity - $1),
               reserved_quantity = GREATEST(0, reserved_quantity - $1),
               stock_status = CASE
                 WHEN (GREATEST(0, allocated_quantity - $1) - GREATEST(0, reserved_quantity - $1)) > 0 THEN 'IN_STOCK'
                 WHEN (GREATEST(0, allocated_quantity - $1) - GREATEST(0, reserved_quantity - $1)) = 0
                   AND GREATEST(0, reserved_quantity - $1) > 0 THEN 'RESERVED_ONLY'
                 ELSE 'OUT_OF_STOCK'
               END,
               version = version + 1,
               updated_at = CURRENT_TIMESTAMP
           WHERE listing_id = $2 AND merchant_id = $3`,
          [qty, rsv.listing_id, storeId]
        );
      }
    }

    const upd = await client.query(
      `UPDATE buyer_orders
       SET fulfilment_stage = 'COLLECTED',
           collected_at = CURRENT_TIMESTAMP,
           collected_confirmed_by = $2,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1
       RETURNING collected_at`,
      [orderId, actorSellerAccountId]
    );

    await appendOrderFulfilmentAudit(client, {
      orderId,
      action: 'STORE_PICKUP_COLLECTED',
      previousStage: 'READY_FOR_COLLECTION',
      newStage: 'COLLECTED',
      previousApprovalStatus: 'APPROVED',
      newApprovalStatus: 'APPROVED',
      actorType: 'SELLER',
      actorId: actorSellerAccountId,
      reason: note
    });

    await queueDualOrderNotification(client, {
      merchantId: storeId,
      orderId,
      eventType: 'PICKUP_COLLECTED',
      payload: {
        businessName: o.store_name
      },
      notifyBuyer: true,
      notifyOwner: true
    });

    return {
      orderId,
      fulfilmentStage: 'COLLECTED' as const,
      collectedAt: new Date(upd.rows[0].collected_at).toISOString(),
      changed: true
    };
  });
}

export interface BuyerUnpaidPolicyView {
  buyerId: string;
  expiredUnpaidCount: number;
  lastExpiredAt: string | null;
  softRestricted: boolean;
  restrictionReason: string | null;
  softRestrictionEnabledByConfig: boolean;
  softRestrictionThreshold: number;
  updatedAt: string | null;
}

export async function getBuyerUnpaidStatus(
  clientOrPool: Pick<StrictPgClient, 'query'>,
  config: Pick<GatewayConfig, 'unpaidOrderSoftRestrictionEnabled' | 'unpaidOrderSoftRestrictionThreshold'>,
  buyerId: string
): Promise<BuyerUnpaidPolicyView> {
  const validBuyerId = UUID_REGEX.test(buyerId) ? buyerId : parseCartUuid(buyerId, 'buyerId');
  const res = await clientOrPool.query(
    `SELECT * FROM buyer_unpaid_order_policies WHERE buyer_id = $1 LIMIT 1`,
    [validBuyerId]
  );
  const row = res.rows[0];
  const threshold = Number(config.unpaidOrderSoftRestrictionThreshold ?? 3);
  const configEnabled = Boolean(config.unpaidOrderSoftRestrictionEnabled);
  const count = Number(row?.expired_unpaid_count ?? 0);
  const explicitSoft = Boolean(row?.soft_restricted);
  const thresholdTriggered = configEnabled && count >= threshold;

  return {
    buyerId: validBuyerId,
    expiredUnpaidCount: count,
    lastExpiredAt: toIsoNullable(row?.last_expired_at),
    softRestricted: explicitSoft || thresholdTriggered,
    restrictionReason: row?.restriction_reason
      ? String(row.restriction_reason)
      : thresholdTriggered
        ? `Repeated expired unpaid orders (${count}/${threshold}) reached soft restriction policy.`
        : null,
    softRestrictionEnabledByConfig: configEnabled,
    softRestrictionThreshold: threshold,
    updatedAt: toIsoNullable(row?.updated_at)
  };
}

export async function listAdminUnpaidAndExpiredOrders(
  pool: StrictPgPool,
  config: Pick<
    GatewayConfig,
    | 'unpaidOrderSoftRestrictionEnabled'
    | 'unpaidOrderSoftRestrictionThreshold'
    | 'nodeEnv'
    | 'demoManualPaymentApprovalEnabled'
  >,
  params: { limit?: number; offset?: number } = {}
): Promise<{
  awaitingPaymentOrders: AdminFulfilmentOrderView[];
  expiredOrders: AdminFulfilmentOrderView[];
  buyerPolicies: BuyerUnpaidPolicyView[];
  summary: {
    awaitingPaymentCount: number;
    expiredCount: number;
    lateCaptureCount: number;
    softRestrictedBuyersCount: number;
  };
}> {
  const limit = Math.max(1, Math.min(100, Number(params.limit ?? 25) || 25));
  const offset = Math.max(0, Number(params.offset ?? 0) || 0);

  const awaitingRes = await pool.query(
    `${ADMIN_FULFILMENT_ORDER_SELECT_FROM}
     WHERE o.status = 'ACCEPTED'
       AND o.payment_method = 'UPI'
       AND o.payment_status = 'PENDING'
       AND dpa.id IS NULL
     ORDER BY o.payment_due_at ASC NULLS LAST, o.accepted_at DESC
     LIMIT $1 OFFSET $2`,
    [limit, offset]
  );

  const expiredRes = await pool.query(
    `${ADMIN_FULFILMENT_ORDER_SELECT_FROM}
     WHERE o.status = 'EXPIRED'
        OR o.late_capture_reconciliation_required = true
     ORDER BY o.payment_expired_at DESC NULLS LAST, o.updated_at DESC
     LIMIT $1 OFFSET $2`,
    [limit, offset]
  );

  const polRes = await pool.query(
    `SELECT * FROM buyer_unpaid_order_policies
     ORDER BY expired_unpaid_count DESC, updated_at DESC
     LIMIT 50`
  );

  const summaryRes = await pool.query(
    `SELECT
       COUNT(*) FILTER (
         WHERE o.status = 'ACCEPTED'
           AND o.payment_method = 'UPI'
           AND o.payment_status = 'PENDING'
           AND NOT EXISTS (
             SELECT 1 FROM demo_order_payment_approvals dpa
             WHERE dpa.order_id = o.id AND dpa.is_demo = true AND dpa.status = 'APPROVED'
           )
       )::int AS awaiting_cnt,
       COUNT(*) FILTER (WHERE o.status = 'EXPIRED')::int AS expired_cnt,
       COUNT(*) FILTER (WHERE o.late_capture_reconciliation_required = true)::int AS late_cnt
     FROM buyer_orders o`
  );
  const softRes = await pool.query(
    `SELECT COUNT(*) FILTER (WHERE soft_restricted = true)::int AS soft_cnt FROM buyer_unpaid_order_policies`
  );

  const threshold = Number(config.unpaidOrderSoftRestrictionThreshold ?? 3);
  const configEnabled = Boolean(config.unpaidOrderSoftRestrictionEnabled);
  const unpaidIds = [...awaitingRes.rows, ...expiredRes.rows].map((r: any) => String(r.id));
  const unpaidItemsByOrder = await fetchOrderItemsByOrderIds(pool, unpaidIds);

  return {
    awaitingPaymentOrders: awaitingRes.rows.map((r: any) =>
      mapAdminFulfilmentOrderRow(r, unpaidItemsByOrder.get(String(r.id)) ?? [], config)
    ),
    expiredOrders: expiredRes.rows.map((r: any) =>
      mapAdminFulfilmentOrderRow(r, unpaidItemsByOrder.get(String(r.id)) ?? [], config)
    ),
    buyerPolicies: polRes.rows.map((row: any) => ({
      buyerId: String(row.buyer_id),
      expiredUnpaidCount: Number(row.expired_unpaid_count ?? 0),
      lastExpiredAt: toIsoNullable(row.last_expired_at),
      softRestricted: Boolean(row.soft_restricted),
      restrictionReason: row.restriction_reason ? String(row.restriction_reason) : null,
      softRestrictionEnabledByConfig: configEnabled,
      softRestrictionThreshold: threshold,
      updatedAt: toIsoNullable(row.updated_at)
    })),
    summary: {
      awaitingPaymentCount: Number(summaryRes.rows[0]?.awaiting_cnt ?? 0),
      expiredCount: Number(summaryRes.rows[0]?.expired_cnt ?? 0),
      lateCaptureCount: Number(summaryRes.rows[0]?.late_cnt ?? 0),
      softRestrictedBuyersCount: Number(softRes.rows[0]?.soft_cnt ?? 0)
    }
  };
}

export async function updateBuyerUnpaidPolicy(
  pool: StrictPgPool,
  params: { adminId: string; buyerId: string; softRestricted: unknown; reason?: unknown }
): Promise<BuyerUnpaidPolicyView> {
  const adminId = parseCartUuid(params.adminId, 'adminId');
  const buyerId = parseCartUuid(params.buyerId, 'buyerId');
  if (typeof params.softRestricted !== 'boolean') {
    throw new FulfilmentDomainError('INVALID_INPUT', 400, 'softRestricted must be a boolean.');
  }
  const reason =
    typeof params.reason === 'string' && params.reason.trim()
      ? params.reason.trim().slice(0, 400)
      : params.softRestricted
        ? 'Admin applied temporary unpaid-order restriction.'
        : 'Admin cleared unpaid-order restriction.';

  const res = await pool.query(
    `INSERT INTO buyer_unpaid_order_policies
       (buyer_id, soft_restricted, restriction_reason, restriction_updated_by_admin_id, restriction_updated_at, updated_at)
     VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON CONFLICT (buyer_id) DO UPDATE
     SET soft_restricted = EXCLUDED.soft_restricted,
         restriction_reason = EXCLUDED.restriction_reason,
         restriction_updated_by_admin_id = EXCLUDED.restriction_updated_by_admin_id,
         restriction_updated_at = CURRENT_TIMESTAMP,
         updated_at = CURRENT_TIMESTAMP
     RETURNING *`,
    [buyerId, params.softRestricted, reason, adminId]
  );
  const row = res.rows[0];
  return {
    buyerId,
    expiredUnpaidCount: Number(row.expired_unpaid_count ?? 0),
    lastExpiredAt: toIsoNullable(row.last_expired_at),
    softRestricted: Boolean(row.soft_restricted),
    restrictionReason: row.restriction_reason ? String(row.restriction_reason) : null,
    softRestrictionEnabledByConfig: false,
    softRestrictionThreshold: 3,
    updatedAt: toIsoNullable(row.updated_at)
  };
}
