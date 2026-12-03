import { StrictPgClient, StrictPgPool, withPgTransaction } from '../db/postgres';
import { GatewayConfig } from '../config/env';
import { UUID_REGEX } from './inventory';
import {
  appendOrderFulfilmentAudit,
  FulfilmentOption,
  isOrderClearedByDemoPayment
} from './fulfilment';

// ===========================================================================
// Phase 2.4C: Simulated Third-Party Delivery
//
// This module deliberately implements an INTERNAL demonstration only:
// - no external courier/provider API calls
// - no real rider assignment, GPS, ETA, booking, fee or settlement
// - all records are marked `is_simulation = true`
// ===========================================================================

export const DELIVERY_STATUSES = [
  'PARTNER_ASSIGNED',
  'PICKED_UP',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'DELIVERY_EXCEPTION',
  'CANCELLED'
] as const;

export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

/** Statuses that may appear in immutable history (includes the pre-assignment step). */
export const DELIVERY_EVENT_STATUSES = ['READY_FOR_PICKUP', ...DELIVERY_STATUSES] as const;
export type DeliveryEventStatus = (typeof DELIVERY_EVENT_STATUSES)[number];

export const DELIVERY_TERMINAL_STATUSES: readonly DeliveryStatus[] = ['DELIVERED', 'CANCELLED'];

export const DELIVERY_PARTNER_NAME = 'StreetVerse Demo Logistics';
export const DELIVERY_SERVICE_TYPE = 'Local Delivery';
export const DELIVERY_ASSIGNMENT_TYPE = 'SIMULATED';

export type DeliveryActorType = 'SYSTEM' | 'SELLER' | 'ADMIN';

export type DeliveryAdminAction =
  | 'PICKUP'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVER'
  | 'EXCEPTION'
  | 'RESOLVE'
  | 'CANCEL';

export class DeliveryDomainError extends Error {
  public readonly status: 400 | 403 | 404 | 409 | 422 | 503;
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    status: 400 | 403 | 404 | 409 | 422 | 503,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'DeliveryDomainError';
    this.code = code;
    this.status = status;
    this.details = details;
    Object.setPrototypeOf(this, DeliveryDomainError.prototype);
  }
}

export interface DeliveryEventView {
  id: string;
  previousStatus: DeliveryEventStatus | null;
  newStatus: DeliveryEventStatus;
  actorType: DeliveryActorType;
  actorReference?: string | null;
  reason: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface DeliverySimulationView {
  id: string;
  orderId: string;
  storeId: string;
  partnerName: string;
  partnerReference: string;
  serviceType: string;
  assignmentType: 'SIMULATED';
  status: DeliveryStatus;
  isSimulation: true;
  simulationLabel: 'DEMO SIMULATION';
  exceptionCode: string | null;
  exceptionReason: string | null;
  exceptionPreviousStatus: DeliveryStatus | null;
  orderStatus?: string;
  fulfilmentOption?: FulfilmentOption;
  storeName?: string;
  buyerDisplayName?: string;
  orderTotalMinor?: number;
  orderPlacedAt?: string | null;
  orderAcceptedAt?: string | null;
  readyForPickupAt: string;
  partnerAssignedAt: string;
  pickedUpAt: string | null;
  outForDeliveryAt: string | null;
  deliveredAt: string | null;
  exceptionAt: string | null;
  exceptionResolvedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
  updatedAt: string;
  events?: DeliveryEventView[];
}

export interface DeliverySummary {
  totalDeliveries: number;
  awaitingPickup: number;
  pickedUp: number;
  outForDelivery: number;
  delivered: number;
  deliveryExceptions: number;
  cancelled: number;
}

const DELIVERY_EXCEPTION_ELIGIBLE_STATUSES = new Set<DeliveryStatus>([
  'PARTNER_ASSIGNED',
  'PICKED_UP',
  'OUT_FOR_DELIVERY'
]);

export type DeliveryConfig = Pick<
  GatewayConfig,
  | 'deliverySimulationEnabled'
  | 'capstoneDemoMode'
  | 'razorpayMode'
  | 'nodeEnv'
  | 'demoManualPaymentApprovalEnabled'
>;

export function isDeliverySimulationEnabled(
  config: Pick<GatewayConfig, 'deliverySimulationEnabled' | 'capstoneDemoMode' | 'razorpayMode'>
): boolean {
  return (
    config.deliverySimulationEnabled === true ||
    (config.capstoneDemoMode === true && config.razorpayMode !== 'live')
  );
}

function assertSimulationEnabled(
  config: Pick<GatewayConfig, 'deliverySimulationEnabled' | 'capstoneDemoMode' | 'razorpayMode'>
): void {
  if (!isDeliverySimulationEnabled(config)) {
    throw new DeliveryDomainError(
      'DELIVERY_SIMULATION_DISABLED',
      503,
      'Simulated delivery operations are disabled on this server.'
    );
  }
}

function parseUuid(raw: unknown, code: string, label: string): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!UUID_REGEX.test(value)) {
    throw new DeliveryDomainError(code, 400, `${label} is not a valid identifier.`);
  }
  return value;
}

function normalizeText(raw: unknown, maxLength: number): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new DeliveryDomainError('DELIVERY_INVALID_NOTE', 422, 'Note must be a text value.');
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLength) {
    throw new DeliveryDomainError(
      'DELIVERY_NOTE_TOO_LONG',
      422,
      `Note cannot exceed ${maxLength} characters.`
    );
  }
  return trimmed;
}

function requireOperationalReason(raw: unknown, actionLabel: string): string {
  const reason = normalizeText(raw, 500);
  if (!reason || reason.length < 3) {
    throw new DeliveryDomainError(
      'DELIVERY_REASON_REQUIRED',
      422,
      `A clear reason of 3-500 characters is required to ${actionLabel}.`
    );
  }
  return reason;
}

function toIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function mapEvent(row: any, includeActorReference: boolean): DeliveryEventView {
  return {
    id: String(row.id),
    previousStatus: row.previous_status ? (String(row.previous_status) as DeliveryEventStatus) : null,
    newStatus: String(row.new_status) as DeliveryEventStatus,
    actorType: String(row.actor_type) as DeliveryActorType,
    ...(includeActorReference
      ? { actorReference: row.actor_reference ? String(row.actor_reference) : null }
      : {}),
    reason: row.reason ? String(row.reason) : null,
    metadata: row.metadata && typeof row.metadata === 'object' ? row.metadata : {},
    createdAt: String(toIso(row.created_at))
  };
}

function mapDeliveryRow(row: any, includeOrderContext: boolean): DeliverySimulationView {
  const buyerSnapshot =
    includeOrderContext && row.buyer_snapshot && typeof row.buyer_snapshot === 'object'
      ? (row.buyer_snapshot as Record<string, unknown>)
      : null;
  const buyerName =
    buyerSnapshot && typeof buyerSnapshot.fullName === 'string' && buyerSnapshot.fullName.trim()
      ? buyerSnapshot.fullName.trim()
      : null;

  return {
    id: String(row.id),
    orderId: String(row.order_id),
    storeId: String(row.store_id),
    partnerName: String(row.partner_name),
    partnerReference: String(row.partner_reference),
    serviceType: String(row.service_type),
    assignmentType: 'SIMULATED',
    status: String(row.status) as DeliveryStatus,
    isSimulation: true,
    simulationLabel: 'DEMO SIMULATION',
    exceptionCode: row.exception_code ? String(row.exception_code) : null,
    exceptionReason: row.exception_reason ? String(row.exception_reason) : null,
    exceptionPreviousStatus: row.exception_previous_status
      ? (String(row.exception_previous_status) as DeliveryStatus)
      : null,
    ...(includeOrderContext
      ? {
          orderStatus: row.order_status ? String(row.order_status) : undefined,
          fulfilmentOption: row.fulfilment_option
            ? (String(row.fulfilment_option) as FulfilmentOption)
            : (String(row.service_type) as FulfilmentOption),
          storeName: row.store_name ? String(row.store_name) : undefined,
          buyerDisplayName: buyerName || 'Buyer',
          orderTotalMinor: row.total_minor !== undefined ? Number(row.total_minor) : undefined,
          orderPlacedAt: toIso(row.placed_at),
          orderAcceptedAt: toIso(row.accepted_at)
        }
      : {}),
    readyForPickupAt: String(toIso(row.ready_for_pickup_at)),
    partnerAssignedAt: String(toIso(row.partner_assigned_at)),
    pickedUpAt: toIso(row.picked_up_at),
    outForDeliveryAt: toIso(row.out_for_delivery_at),
    deliveredAt: toIso(row.delivered_at),
    exceptionAt: toIso(row.exception_at),
    exceptionResolvedAt: toIso(row.exception_resolved_at),
    cancelledAt: toIso(row.cancelled_at),
    createdAt: String(toIso(row.created_at)),
    updatedAt: String(toIso(row.updated_at))
  };
}

async function fetchDeliveryEvents(
  client: Pick<StrictPgClient, 'query'>,
  deliveryId: string,
  includeActorReference: boolean
): Promise<DeliveryEventView[]> {
  const res = await client.query(
    `SELECT id, previous_status, new_status, actor_type, actor_reference, reason, metadata, created_at
     FROM delivery_simulation_events
     WHERE delivery_simulation_id = $1
     ORDER BY event_sequence ASC`,
    [deliveryId]
  );
  return res.rows.map((row: any) => mapEvent(row, includeActorReference));
}

async function insertDeliveryEvent(
  client: StrictPgClient,
  params: {
    deliveryId: string;
    previousStatus: DeliveryEventStatus | null;
    newStatus: DeliveryEventStatus;
    actorType: DeliveryActorType;
    actorReference: string | null;
    reason: string | null;
    metadata?: Record<string, unknown>;
  }
): Promise<any> {
  const res = await client.query(
    `INSERT INTO delivery_simulation_events
       (delivery_simulation_id, event_sequence, previous_status, new_status, actor_type, actor_reference, reason, metadata)
     SELECT $1::uuid, COALESCE(MAX(event_sequence), 0) + 1, $2, $3, $4, $5, $6, $7::jsonb
     FROM delivery_simulation_events
     WHERE delivery_simulation_id = $1::uuid
     RETURNING *`,
    [
      params.deliveryId,
      params.previousStatus,
      params.newStatus,
      params.actorType,
      params.actorReference,
      params.reason,
      JSON.stringify(params.metadata || {})
    ]
  );
  return res.rows[0];
}

const STATUS_TO_NOTIFICATION_EVENT: Record<string, string> = {
  PARTNER_ASSIGNED: 'DELIVERY_PARTNER_ASSIGNED',
  PICKED_UP: 'DELIVERY_PICKED_UP',
  OUT_FOR_DELIVERY: 'DELIVERY_OUT_FOR_DELIVERY',
  DELIVERED: 'DELIVERY_DELIVERED',
  DELIVERY_EXCEPTION: 'DELIVERY_EXCEPTION',
  CANCELLED: 'DELIVERY_CANCELLED',
  DELIVERY_EXCEPTION_RESOLVED: 'DELIVERY_EXCEPTION_RESOLVED'
};

/**
 * Queues a durable transactional outbox notification for a delivery simulation event.
 * Deduplicated by immutable delivery event id + recipient role, so retries or duplicate
 * frontend actions can never create duplicate notifications. Email delivery failures are
 * isolated inside the async outbox worker and never roll back a valid status transition.
 */
async function queueDeliveryNotification(
  client: StrictPgClient,
  params: {
    merchantId: string;
    orderId: string;
    deliveryId: string;
    deliveryEventId: string;
    eventType: string;
    deliveryStatus: string;
    partnerReference: string;
    recipientRole: 'BUYER' | 'OWNER';
    ownerSellerAccountId?: string | null;
  }
): Promise<void> {
  const payload = {
    orderId: params.orderId,
    deliveryId: params.deliveryId,
    deliveryEventId: params.deliveryEventId,
    deliveryStatus: params.deliveryStatus,
    partnerReference: params.partnerReference,
    partnerName: DELIVERY_PARTNER_NAME,
    simulation: true
  };

  if (params.recipientRole === 'BUYER') {
    await client.query(
      `INSERT INTO owner_notification_events
         (merchant_id, event_type, payload, recipient_role, owner_seller_account_id)
       SELECT $1::uuid, $2::varchar, $3::jsonb, 'BUYER', NULL
       WHERE NOT EXISTS (
         SELECT 1 FROM owner_notification_events e
         WHERE e.merchant_id = $1::uuid
           AND e.recipient_role = 'BUYER'
           AND e.payload->>'deliveryEventId' = $4::text
       )`,
      [params.merchantId, params.eventType, JSON.stringify(payload), params.deliveryEventId]
    );
    return;
  }

  await client.query(
    `INSERT INTO owner_notification_events
       (merchant_id, event_type, payload, recipient_role, owner_seller_account_id)
     SELECT sm.merchant_id, $2::varchar, $3::jsonb, 'OWNER', sa.id
     FROM store_memberships sm
     JOIN seller_accounts sa ON sa.id = sm.seller_account_id AND sa.status = 'ACTIVE'
     WHERE sm.merchant_id = $1::uuid
       AND sm.role = 'OWNER'
       AND sm.status = 'ACTIVE'
       AND NOT EXISTS (
         SELECT 1 FROM owner_notification_events e
         WHERE e.merchant_id = $1::uuid
           AND e.recipient_role = 'OWNER'
           AND e.payload->>'deliveryEventId' = $4::text
       )
     ORDER BY sm.created_at ASC
     LIMIT 1`,
    [params.merchantId, params.eventType, JSON.stringify(payload), params.deliveryEventId]
  );
}

async function queueDeliveryNotificationsForEvent(
  client: StrictPgClient,
  params: {
    merchantId: string;
    orderId: string;
    deliveryId: string;
    deliveryEventId: string;
    eventType: string;
    deliveryStatus: string;
    partnerReference: string;
    notifyOwner?: boolean;
  }
): Promise<void> {
  await queueDeliveryNotification(client, { ...params, recipientRole: 'BUYER' });
  if (params.notifyOwner !== false) {
    await queueDeliveryNotification(client, { ...params, recipientRole: 'OWNER' });
  }
}

async function loadDeliveryRow(
  client: Pick<StrictPgClient, 'query'>,
  deliveryId: string,
  lock: boolean
): Promise<any | null> {
  const res = await client.query(
    `SELECT d.*, o.status AS order_status, o.fulfilment_option, o.total_minor, o.placed_at, o.accepted_at,
            o.buyer_snapshot, m.business_name AS store_name
     FROM delivery_simulations d
     JOIN buyer_orders o ON o.id = d.order_id
     JOIN merchants m ON m.id = d.store_id
     WHERE d.id = $1
     ${lock ? 'FOR UPDATE OF d' : ''}`,
    [deliveryId]
  );
  return res.rows[0] ?? null;
}

async function loadOrderDelivery(
  client: Pick<StrictPgClient, 'query'>,
  orderId: string,
  lock: boolean
): Promise<any | null> {
  const res = await client.query(
    `SELECT d.*, o.status AS order_status, o.fulfilment_option, o.total_minor, o.placed_at, o.accepted_at,
            o.buyer_snapshot, m.business_name AS store_name
     FROM delivery_simulations d
     JOIN buyer_orders o ON o.id = d.order_id
     JOIN merchants m ON m.id = d.store_id
     WHERE d.order_id = $1
     ${lock ? 'FOR UPDATE OF d' : ''}`,
    [orderId]
  );
  return res.rows[0] ?? null;
}

async function requireBuyerOrderExist(
  client: Pick<StrictPgClient, 'query'>,
  params: { buyerId: string; orderId: string },
  lock = false
): Promise<any> {
  const res = await client.query(
    `SELECT id, buyer_id, store_id, status, fulfilment_option, placed_at, accepted_at
     FROM buyer_orders
     WHERE id = $1 AND buyer_id = $2
     ${lock ? 'FOR UPDATE' : ''}`,
    [params.orderId, params.buyerId]
  );
  if (res.rows.length === 0) {
    throw new DeliveryDomainError('ORDER_NOT_FOUND', 404, 'Order not found.');
  }
  return res.rows[0];
}

async function requireSellerOrderExist(
  client: Pick<StrictPgClient, 'query'>,
  params: { storeId: string; orderId: string },
  lock = false
): Promise<any> {
  const res = await client.query(
    `SELECT o.id, o.buyer_id, o.store_id, o.status, o.payment_status,
            o.fulfilment_option, o.fulfilment_approval_status, o.fulfilment_stage,
            o.ready_for_collection_at, o.placed_at, o.accepted_at,
            m.business_name AS store_name
     FROM buyer_orders o
     JOIN merchants m ON m.id = o.store_id
     WHERE o.id = $1 AND o.store_id = $2
     ${lock ? 'FOR UPDATE OF o' : ''}`,
    [params.orderId, params.storeId]
  );
  if (res.rows.length === 0) {
    throw new DeliveryDomainError('ORDER_NOT_FOUND', 404, 'Order not found for this store.');
  }
  return res.rows[0];
}

// ===========================================================================
// Seller: mark an accepted, paid & approved order ready for pickup or collection
// ===========================================================================

export async function markOrderReadyForPickup(
  pool: StrictPgPool,
  config: DeliveryConfig,
  params: { storeId: string; orderId: string; actorSellerAccountId: string }
): Promise<{
  delivery: DeliverySimulationView | null;
  orderStage: 'READY_FOR_PICKUP' | 'READY_FOR_COLLECTION' | 'COLLECTED';
  readyForCollectionAt?: string | null;
  created: boolean;
  simulationEnabled: boolean;
}> {
  const storeId = parseUuid(params.storeId, 'STORE_ID_INVALID', 'storeId');
  const orderId = parseUuid(params.orderId, 'ORDER_NOT_FOUND', 'orderId');
  const actorSellerAccountId = parseUuid(
    params.actorSellerAccountId,
    'SELLER_AUTH_REQUIRED',
    'actorSellerAccountId'
  );

  return withPgTransaction(pool, async (client) => {
    const order = await requireSellerOrderExist(client, { storeId, orderId }, true);

    if (order.status !== 'ACCEPTED') {
      throw new DeliveryDomainError(
        'ORDER_NOT_ACCEPTED',
        409,
        `Delivery or pickup preparation is only available for accepted orders. Current order status: ${order.status}.`
      );
    }

    const demoCleared =
      order.payment_status !== 'COMPLETED'
        ? await isOrderClearedByDemoPayment(client, orderId, config)
        : false;
    if (order.payment_status !== 'COMPLETED' && !demoCleared) {
      throw new DeliveryDomainError(
        'PAYMENT_REQUIRED_BEFORE_READY',
        409,
        'Buyer payment (or server-enabled Admin Demo Payment Approval) must be recorded before marking the order ready.'
      );
    }

    if (order.fulfilment_approval_status !== 'APPROVED') {
      throw new DeliveryDomainError(
        'ADMIN_APPROVAL_REQUIRED_BEFORE_READY',
        409,
        'Admin fulfilment approval is required before marking the order ready.'
      );
    }

    const fulfilmentOption = (order.fulfilment_option || 'PRIORITY_DELIVERY') as FulfilmentOption;

    // STORE_PICKUP: strictly counter collection, NEVER creates delivery_simulations
    if (fulfilmentOption === 'STORE_PICKUP') {
      if (order.fulfilment_stage === 'READY_FOR_COLLECTION' || order.fulfilment_stage === 'COLLECTED') {
        return {
          delivery: null,
          orderStage: order.fulfilment_stage,
          readyForCollectionAt: toIso(order.ready_for_collection_at),
          created: false,
          simulationEnabled: isDeliverySimulationEnabled(config)
        };
      }

      if (order.fulfilment_stage !== 'PACKING') {
        throw new DeliveryDomainError(
          'PACKING_REQUIRED_BEFORE_READY',
          409,
          `Order packing must start before marking Ready for Customer Collection. Current stage: ${order.fulfilment_stage}.`
        );
      }

      const updRes = await client.query(
        `UPDATE buyer_orders
         SET fulfilment_stage = 'READY_FOR_COLLECTION',
             ready_for_collection_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1
         RETURNING ready_for_collection_at`,
        [orderId]
      );

      await appendOrderFulfilmentAudit(client, {
        orderId,
        action: 'STORE_PICKUP_READY_FOR_COLLECTION',
        previousStage: 'PACKING',
        newStage: 'READY_FOR_COLLECTION',
        previousApprovalStatus: 'APPROVED',
        newApprovalStatus: 'APPROVED',
        actorType: 'SELLER',
        actorId: actorSellerAccountId
      });

      await client.query(
        `INSERT INTO owner_notification_events
           (merchant_id, event_type, payload, recipient_role, owner_seller_account_id)
         VALUES ($1, 'PICKUP_READY_FOR_COLLECTION', $2::jsonb, 'BUYER', NULL)`,
        [
          storeId,
          JSON.stringify({
            orderId,
            businessName: order.store_name
          })
        ]
      );

      return {
        delivery: null,
        orderStage: 'READY_FOR_COLLECTION' as const,
        readyForCollectionAt: toIso(updRes.rows[0]?.ready_for_collection_at),
        created: true,
        simulationEnabled: isDeliverySimulationEnabled(config)
      };
    }

    // PRIORITY_DELIVERY / ECO_DELIVERY: requires delivery simulation enabled & packing started
    assertSimulationEnabled(config);

    const existing = await loadOrderDelivery(client, orderId, true);
    if (existing) {
      if (existing.status === 'CANCELLED') {
        throw new DeliveryDomainError(
          'DELIVERY_CANCELLED',
          409,
          'The delivery simulation for this order has been cancelled and cannot be recreated.'
        );
      }
      return {
        delivery: await buildDeliveryWithEvents(client, existing, false),
        orderStage: 'READY_FOR_PICKUP' as const,
        created: false,
        simulationEnabled: true as const
      };
    }

    if (order.fulfilment_stage !== 'PACKING') {
      throw new DeliveryDomainError(
        'PACKING_REQUIRED_BEFORE_READY',
        409,
        `Start packing the order before marking it ready for pickup. Current stage: ${order.fulfilment_stage}.`
      );
    }

    const seqRes = await client.query(
      `SELECT nextval('delivery_simulation_reference_seq')::bigint AS seq`
    );
    const partnerReference = `SV-DEMO-${String(seqRes.rows[0].seq).padStart(4, '0')}`;

    const insertRes = await client.query(
      `INSERT INTO delivery_simulations
         (order_id, store_id, buyer_id, partner_name, partner_reference, service_type,
          assignment_type, status, is_simulation)
       VALUES ($1, $2, $3, $4, $5, $6, 'SIMULATED', 'PARTNER_ASSIGNED', true)
       RETURNING *`,
      [orderId, storeId, order.buyer_id, DELIVERY_PARTNER_NAME, partnerReference, fulfilmentOption]
    );
    const delivery = insertRes.rows[0];

    await client.query(
      `UPDATE buyer_orders
       SET fulfilment_stage = 'READY_FOR_PICKUP',
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [orderId]
    );

    await appendOrderFulfilmentAudit(client, {
      orderId,
      action: 'SELLER_READY_FOR_PICKUP',
      previousStage: 'PACKING',
      newStage: 'READY_FOR_PICKUP',
      previousApprovalStatus: 'APPROVED',
      newApprovalStatus: 'APPROVED',
      actorType: 'SELLER',
      actorId: actorSellerAccountId,
      metadata: { partnerReference, serviceType: fulfilmentOption }
    });

    await insertDeliveryEvent(client, {
      deliveryId: String(delivery.id),
      previousStatus: null,
      newStatus: 'READY_FOR_PICKUP',
      actorType: 'SELLER',
      actorReference: actorSellerAccountId,
      reason: null,
      metadata: { source: 'SELLER_READY_FOR_PICKUP', serviceType: fulfilmentOption, simulation: true }
    });

    const assignedEvent = await insertDeliveryEvent(client, {
      deliveryId: String(delivery.id),
      previousStatus: 'READY_FOR_PICKUP',
      newStatus: 'PARTNER_ASSIGNED',
      actorType: 'SYSTEM',
      actorReference: null,
      reason: null,
      metadata: {
        partnerName: DELIVERY_PARTNER_NAME,
        partnerReference,
        serviceType: fulfilmentOption,
        assignmentType: 'SIMULATED'
      }
    });

    // Buyer and Seller Owner are notified once when the demo partner is assigned.
    await queueDeliveryNotificationsForEvent(client, {
      merchantId: storeId,
      orderId,
      deliveryId: String(delivery.id),
      deliveryEventId: String(assignedEvent.id),
      eventType: STATUS_TO_NOTIFICATION_EVENT.PARTNER_ASSIGNED,
      deliveryStatus: 'PARTNER_ASSIGNED',
      partnerReference
    });

    return {
      delivery: await buildDeliveryWithEvents(client, delivery, false),
      orderStage: 'READY_FOR_PICKUP' as const,
      created: true,
      simulationEnabled: true as const
    };
  });
}

export async function initiateAdminDemoDelivery(
  pool: StrictPgPool,
  config: DeliveryConfig,
  params: { orderId: string; actorAdminId: string; reason?: unknown; note?: unknown }
): Promise<{
  delivery: DeliverySimulationView;
  orderStage: 'READY_FOR_PICKUP';
  buyerId: string;
  created: boolean;
  simulationEnabled: true;
}> {
  assertSimulationEnabled(config);
  const orderId = parseUuid(params.orderId, 'ORDER_NOT_FOUND', 'orderId');
  const actorAdminId = parseUuid(params.actorAdminId, 'ADMIN_AUTH_REQUIRED', 'actorAdminId');
  const note =
    normalizeText(params.note ?? params.reason, 500) ||
    'Admin initiated simulated delivery dispatch for capstone demo.';

  return withPgTransaction(pool, async (client) => {
    const orderRes = await client.query(
      `SELECT o.id, o.buyer_id, o.store_id, o.status, o.payment_status, o.fulfilment_option,
              o.fulfilment_approval_status, o.fulfilment_stage, o.packing_started_at,
              m.business_name AS store_name
       FROM buyer_orders o
       JOIN merchants m ON m.id = o.store_id
       WHERE o.id = $1
       FOR UPDATE OF o`,
      [orderId]
    );
    if (orderRes.rows.length === 0) {
      throw new DeliveryDomainError('ORDER_NOT_FOUND', 404, 'Order not found.');
    }
    const order = orderRes.rows[0];
    const fulfilmentOption = (order.fulfilment_option || 'PRIORITY_DELIVERY') as FulfilmentOption;
    if (fulfilmentOption === 'STORE_PICKUP') {
      throw new DeliveryDomainError(
        'STORE_PICKUP_NO_COURIER',
        409,
        'Store Pickup orders use counter collection and never create simulated courier deliveries.'
      );
    }
    if (order.status !== 'ACCEPTED' || order.fulfilment_approval_status !== 'APPROVED') {
      throw new DeliveryDomainError(
        'ADMIN_APPROVAL_REQUIRED_BEFORE_READY',
        409,
        'Order must be ACCEPTED and Admin fulfilment-approved before initiating delivery.'
      );
    }

    const existing = await loadOrderDelivery(client, orderId, true);
    if (existing) {
      if (existing.status === 'CANCELLED') {
        throw new DeliveryDomainError(
          'DELIVERY_CANCELLED',
          409,
          'The delivery simulation for this order has been cancelled and cannot be recreated.'
        );
      }
      return {
        delivery: await buildDeliveryWithEvents(client, existing, true),
        orderStage: 'READY_FOR_PICKUP' as const,
        buyerId: String(order.buyer_id),
        created: false,
        simulationEnabled: true as const
      };
    }

    if (order.fulfilment_stage !== 'APPROVED_FOR_PACKING' && order.fulfilment_stage !== 'PACKING') {
      throw new DeliveryDomainError(
        'INVALID_FULFILMENT_STAGE',
        409,
        `Cannot initiate delivery simulation from stage ${order.fulfilment_stage}.`
      );
    }

    const seqRes = await client.query(
      `SELECT nextval('delivery_simulation_reference_seq')::bigint AS seq`
    );
    const partnerReference = `SV-DEMO-${String(seqRes.rows[0].seq).padStart(4, '0')}`;

    const insertRes = await client.query(
      `INSERT INTO delivery_simulations
         (order_id, store_id, buyer_id, partner_name, partner_reference, service_type,
          assignment_type, status, is_simulation)
       VALUES ($1, $2, $3, $4, $5, $6, 'SIMULATED', 'PARTNER_ASSIGNED', true)
       RETURNING *`,
      [orderId, order.store_id, order.buyer_id, DELIVERY_PARTNER_NAME, partnerReference, fulfilmentOption]
    );
    const delivery = insertRes.rows[0];

    await client.query(
      `UPDATE buyer_orders
       SET fulfilment_stage = 'READY_FOR_PICKUP',
           packing_started_at = COALESCE(packing_started_at, CURRENT_TIMESTAMP),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [orderId]
    );

    await appendOrderFulfilmentAudit(client, {
      orderId,
      action: 'ADMIN_DEMO_DELIVERY_INITIATED',
      previousStage: String(order.fulfilment_stage),
      newStage: 'READY_FOR_PICKUP',
      previousApprovalStatus: 'APPROVED',
      newApprovalStatus: 'APPROVED',
      actorType: 'ADMIN',
      actorId: actorAdminId,
      reason: note,
      metadata: { partnerReference, serviceType: fulfilmentOption, simulation: true }
    });

    await insertDeliveryEvent(client, {
      deliveryId: String(delivery.id),
      previousStatus: null,
      newStatus: 'READY_FOR_PICKUP',
      actorType: 'ADMIN',
      actorReference: actorAdminId,
      reason: note,
      metadata: { source: 'ADMIN_DEMO_DELIVERY_INITIATED', serviceType: fulfilmentOption, simulation: true }
    });

    const assignedEvent = await insertDeliveryEvent(client, {
      deliveryId: String(delivery.id),
      previousStatus: 'READY_FOR_PICKUP',
      newStatus: 'PARTNER_ASSIGNED',
      actorType: 'ADMIN',
      actorReference: actorAdminId,
      reason: note,
      metadata: {
        partnerName: DELIVERY_PARTNER_NAME,
        partnerReference,
        serviceType: fulfilmentOption,
        assignmentType: 'SIMULATED'
      }
    });

    await queueDeliveryNotificationsForEvent(client, {
      merchantId: String(order.store_id),
      orderId,
      deliveryId: String(delivery.id),
      deliveryEventId: String(assignedEvent.id),
      eventType: STATUS_TO_NOTIFICATION_EVENT.PARTNER_ASSIGNED,
      deliveryStatus: 'PARTNER_ASSIGNED',
      partnerReference
    });

    const joined = await loadDeliveryRow(client, String(delivery.id), false);
    return {
      delivery: await buildDeliveryWithEvents(client, joined ?? delivery, true),
      orderStage: 'READY_FOR_PICKUP' as const,
      buyerId: String(order.buyer_id),
      created: true,
      simulationEnabled: true as const
    };
  });
}

async function buildDeliveryWithEvents(
  client: Pick<StrictPgClient, 'query'>,
  row: any,
  includeActorReference: boolean
): Promise<DeliverySimulationView> {
  const delivery = mapDeliveryRow(row, false);
  return {
    ...delivery,
    events: await fetchDeliveryEvents(client, delivery.id, includeActorReference)
  };
}

// ===========================================================================
// Authenticated reads (Buyer / Seller)
// ===========================================================================

export async function getBuyerOrderDelivery(
  pool: StrictPgPool,
  config: DeliveryConfig,
  params: { buyerId: string; orderId: string }
): Promise<{ delivery: DeliverySimulationView | null; simulationEnabled: boolean }> {
  const buyerId = parseUuid(params.buyerId, 'BUYER_AUTH_REQUIRED', 'buyerId');
  const orderId = parseUuid(params.orderId, 'ORDER_NOT_FOUND', 'orderId');

  // Ownership is enforced regardless of the feature flag; do not leak order existence.
  const orderRow = await requireBuyerOrderExist(pool, { buyerId, orderId });
  if (orderRow.fulfilment_option === 'STORE_PICKUP') {
    return { delivery: null, simulationEnabled: isDeliverySimulationEnabled(config) };
  }

  if (!isDeliverySimulationEnabled(config)) {
    return { delivery: null, simulationEnabled: false };
  }

  const res = await pool.query(
    `SELECT d.*, o.status AS order_status, o.fulfilment_option, o.total_minor, o.placed_at, o.accepted_at,
            o.buyer_snapshot, m.business_name AS store_name
     FROM delivery_simulations d
     JOIN buyer_orders o ON o.id = d.order_id
     JOIN merchants m ON m.id = d.store_id
     WHERE d.order_id = $1`,
    [orderId]
  );
  if (res.rows.length === 0) {
    return { delivery: null, simulationEnabled: true };
  }
  const delivery = mapDeliveryRow(res.rows[0], false);
  return {
    delivery: { ...delivery, events: await fetchDeliveryEvents(pool, delivery.id, false) },
    simulationEnabled: true
  };
}

export async function getSellerOrderDelivery(
  pool: StrictPgPool,
  config: DeliveryConfig,
  params: { storeId: string; orderId: string }
): Promise<{ delivery: DeliverySimulationView | null; simulationEnabled: boolean }> {
  const storeId = parseUuid(params.storeId, 'STORE_ID_INVALID', 'storeId');
  const orderId = parseUuid(params.orderId, 'ORDER_NOT_FOUND', 'orderId');

  const orderRes = await pool.query(
    `SELECT id, status, fulfilment_option, placed_at, accepted_at FROM buyer_orders WHERE id = $1 AND store_id = $2`,
    [orderId, storeId]
  );
  if (orderRes.rows.length === 0) {
    throw new DeliveryDomainError('ORDER_NOT_FOUND', 404, 'Order not found for this store.');
  }
  if (orderRes.rows[0].fulfilment_option === 'STORE_PICKUP') {
    return { delivery: null, simulationEnabled: isDeliverySimulationEnabled(config) };
  }

  if (!isDeliverySimulationEnabled(config)) {
    return { delivery: null, simulationEnabled: false };
  }

  const res = await pool.query(
    `SELECT d.*, o.status AS order_status, o.fulfilment_option, o.total_minor, o.placed_at, o.accepted_at,
            o.buyer_snapshot, m.business_name AS store_name
     FROM delivery_simulations d
     JOIN buyer_orders o ON o.id = d.order_id
     JOIN merchants m ON m.id = d.store_id
     WHERE d.order_id = $1`,
    [orderId]
  );
  if (res.rows.length === 0) {
    return { delivery: null, simulationEnabled: true };
  }
  const delivery = mapDeliveryRow(res.rows[0], false);
  return {
    delivery: { ...delivery, events: await fetchDeliveryEvents(pool, delivery.id, false) },
    simulationEnabled: true
  };
}

// ===========================================================================
// Admin Delivery Operations
// ===========================================================================

export async function getAdminDeliverySummary(
  pool: StrictPgPool,
  config: DeliveryConfig
): Promise<{ summary: DeliverySummary; simulationEnabled: boolean }> {
  if (!isDeliverySimulationEnabled(config)) {
    return {
      summary: {
        totalDeliveries: 0,
        awaitingPickup: 0,
        pickedUp: 0,
        outForDelivery: 0,
        delivered: 0,
        deliveryExceptions: 0,
        cancelled: 0
      },
      simulationEnabled: false
    };
  }

  const res = await pool.query(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE status = 'PARTNER_ASSIGNED')::int AS awaiting_pickup,
            COUNT(*) FILTER (WHERE status = 'PICKED_UP')::int AS picked_up,
            COUNT(*) FILTER (WHERE status = 'OUT_FOR_DELIVERY')::int AS out_for_delivery,
            COUNT(*) FILTER (WHERE status = 'DELIVERED')::int AS delivered,
            COUNT(*) FILTER (WHERE status = 'DELIVERY_EXCEPTION')::int AS exceptions,
            COUNT(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled
     FROM delivery_simulations`
  );
  const row = res.rows[0] || {};
  return {
    summary: {
      totalDeliveries: Number(row.total || 0),
      awaitingPickup: Number(row.awaiting_pickup || 0),
      pickedUp: Number(row.picked_up || 0),
      outForDelivery: Number(row.out_for_delivery || 0),
      delivered: Number(row.delivered || 0),
      deliveryExceptions: Number(row.exceptions || 0),
      cancelled: Number(row.cancelled || 0)
    },
    simulationEnabled: true
  };
}

function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export async function listAdminDeliveries(
  pool: StrictPgPool,
  config: DeliveryConfig,
  params: { status?: string | null; query?: string | null; limit?: number; offset?: number }
): Promise<{
  deliveries: DeliverySimulationView[];
  total: number;
  limit: number;
  offset: number;
  simulationEnabled: boolean;
  summary: DeliverySummary;
}> {
  const summaryResult = await getAdminDeliverySummary(pool, config);
  if (!summaryResult.simulationEnabled) {
    return {
      deliveries: [],
      total: 0,
      limit: 20,
      offset: 0,
      simulationEnabled: false,
      summary: summaryResult.summary
    };
  }

  const limit = Math.max(1, Math.min(100, Number(params.limit ?? 20) || 20));
  const offset = Math.max(0, Number(params.offset ?? 0) || 0);

  let status: string | null = null;
  if (params.status) {
    const normalized = String(params.status).trim().toUpperCase();
    if (!(DELIVERY_STATUSES as readonly string[]).includes(normalized)) {
      throw new DeliveryDomainError('INVALID_DELIVERY_STATUS', 400, 'Unknown delivery status filter.');
    }
    status = normalized;
  }

  const rawQuery = typeof params.query === 'string' ? params.query.trim() : '';
  const query = rawQuery ? escapeLike(rawQuery) : null;
  const like = query ? `%${query}%` : null;

  const where = `
    WHERE ($1::text IS NULL OR d.status = $1::text)
      AND (
        $2::text IS NULL
        OR d.partner_reference ILIKE $2::text ESCAPE '\\'
        OR d.order_id::text ILIKE $2::text ESCAPE '\\'
        OR m.business_name ILIKE $2::text ESCAPE '\\'
      )`;

  const countRes = await pool.query(
    `SELECT COUNT(*)::int AS total
     FROM delivery_simulations d
     JOIN merchants m ON m.id = d.store_id
     ${where}`,
    [status, like]
  );

  const rowsRes = await pool.query(
    `SELECT d.*, o.status AS order_status, o.fulfilment_option, o.total_minor, o.placed_at, o.accepted_at,
            o.buyer_snapshot, m.business_name AS store_name
     FROM delivery_simulations d
     JOIN buyer_orders o ON o.id = d.order_id
     JOIN merchants m ON m.id = d.store_id
     ${where}
     ORDER BY d.created_at DESC, d.id DESC
     LIMIT $3 OFFSET $4`,
    [status, like, limit, offset]
  );

  return {
    deliveries: rowsRes.rows.map((row: any) => mapDeliveryRow(row, true)),
    total: Number(countRes.rows[0]?.total || 0),
    limit,
    offset,
    simulationEnabled: true,
    summary: summaryResult.summary
  };
}

export async function getAdminDeliveryDetail(
  pool: StrictPgPool,
  config: DeliveryConfig,
  params: { deliveryId: string }
): Promise<{ delivery: DeliverySimulationView; simulationEnabled: boolean }> {
  const deliveryId = parseUuid(params.deliveryId, 'DELIVERY_NOT_FOUND', 'deliveryId');
  if (!isDeliverySimulationEnabled(config)) {
    throw new DeliveryDomainError(
      'DELIVERY_SIMULATION_DISABLED',
      503,
      'Simulated delivery operations are disabled on this server.'
    );
  }

  const row = await loadDeliveryRow(pool, deliveryId, false);
  if (!row) {
    throw new DeliveryDomainError('DELIVERY_NOT_FOUND', 404, 'Delivery simulation not found.');
  }
  const delivery = mapDeliveryRow(row, true);
  return {
    delivery: { ...delivery, events: await fetchDeliveryEvents(pool, deliveryId, true) },
    simulationEnabled: true
  };
}

interface TransitionDefinition {
  target: DeliveryStatus;
  allowedFrom: readonly DeliveryStatus[];
  stampColumn:
    | 'picked_up_at'
    | 'out_for_delivery_at'
    | 'delivered_at'
    | 'exception_at'
    | 'cancelled_at'
    | null;
  notificationEvent: string;
  actionLabel: string;
}

function resolveTransition(
  action: DeliveryAdminAction,
  exceptionPreviousStatus: DeliveryStatus | null
): TransitionDefinition {
  switch (action) {
    case 'PICKUP':
      return {
        target: 'PICKED_UP',
        allowedFrom: ['PARTNER_ASSIGNED'],
        stampColumn: 'picked_up_at',
        notificationEvent: STATUS_TO_NOTIFICATION_EVENT.PICKED_UP,
        actionLabel: 'mark this delivery picked up'
      };
    case 'OUT_FOR_DELIVERY':
      return {
        target: 'OUT_FOR_DELIVERY',
        allowedFrom: ['PICKED_UP'],
        stampColumn: 'out_for_delivery_at',
        notificationEvent: STATUS_TO_NOTIFICATION_EVENT.OUT_FOR_DELIVERY,
        actionLabel: 'mark this delivery out for delivery'
      };
    case 'DELIVER':
      return {
        target: 'DELIVERED',
        allowedFrom: ['OUT_FOR_DELIVERY'],
        stampColumn: 'delivered_at',
        notificationEvent: STATUS_TO_NOTIFICATION_EVENT.DELIVERED,
        actionLabel: 'mark this delivery delivered'
      };
    case 'EXCEPTION':
      return {
        target: 'DELIVERY_EXCEPTION',
        allowedFrom: ['PARTNER_ASSIGNED', 'PICKED_UP', 'OUT_FOR_DELIVERY'],
        stampColumn: null,
        notificationEvent: STATUS_TO_NOTIFICATION_EVENT.DELIVERY_EXCEPTION,
        actionLabel: 'record a delivery exception'
      };
    case 'CANCEL':
      return {
        target: 'CANCELLED',
        allowedFrom: ['PARTNER_ASSIGNED', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERY_EXCEPTION'],
        stampColumn: 'cancelled_at',
        notificationEvent: STATUS_TO_NOTIFICATION_EVENT.CANCELLED,
        actionLabel: 'cancel this delivery'
      };
    case 'RESOLVE': {
      const resumeStatus: DeliveryStatus =
        exceptionPreviousStatus && DELIVERY_EXCEPTION_ELIGIBLE_STATUSES.has(exceptionPreviousStatus)
          ? exceptionPreviousStatus
          : 'PARTNER_ASSIGNED';
      return {
        target: resumeStatus,
        allowedFrom: ['DELIVERY_EXCEPTION'],
        stampColumn: null,
        notificationEvent: STATUS_TO_NOTIFICATION_EVENT.DELIVERY_EXCEPTION_RESOLVED,
        actionLabel: 'resolve this delivery exception'
      };
    }
    default:
      throw new DeliveryDomainError('INVALID_DELIVERY_ACTION', 400, 'Unknown delivery action.');
  }
}

export async function advanceDeliverySimulation(
  pool: StrictPgPool,
  config: DeliveryConfig,
  params: {
    deliveryId: string;
    action: DeliveryAdminAction;
    actorAdminId: string;
    reason?: unknown;
    note?: unknown;
  }
): Promise<{
  delivery: DeliverySimulationView;
  buyerId: string;
  changed: boolean;
  simulationEnabled: true;
}> {
  assertSimulationEnabled(config);
  const deliveryId = parseUuid(params.deliveryId, 'DELIVERY_NOT_FOUND', 'deliveryId');
  const actorAdminId = parseUuid(params.actorAdminId, 'ADMIN_AUTH_REQUIRED', 'actorAdminId');

  const requiresReason = params.action === 'EXCEPTION' || params.action === 'CANCEL';
  const note = requiresReason
    ? requireOperationalReason(params.reason, requiresReason ? 'record this delivery action' : 'record this delivery action')
    : normalizeText(params.note ?? params.reason, 500);

  return withPgTransaction(pool, async (client) => {
    const row = await loadDeliveryRow(client, deliveryId, true);
    if (!row) {
      throw new DeliveryDomainError('DELIVERY_NOT_FOUND', 404, 'Delivery simulation not found.');
    }

    const currentStatus = String(row.status) as DeliveryStatus;
    const exceptionPreviousStatus = row.exception_previous_status
      ? (String(row.exception_previous_status) as DeliveryStatus)
      : null;
    const transition = resolveTransition(params.action, exceptionPreviousStatus);

    // Duplicate-safe: repeating the same successful action is an idempotent no-op.
    if (currentStatus === transition.target) {
      return {
        delivery: { ...mapDeliveryRow(row, true), events: await fetchDeliveryEvents(client, deliveryId, true) },
        buyerId: String(row.buyer_id),
        changed: false,
        simulationEnabled: true as const
      };
    }

    if (!transition.allowedFrom.includes(currentStatus)) {
      throw new DeliveryDomainError(
        'INVALID_DELIVERY_TRANSITION',
        409,
        `Cannot ${transition.actionLabel} from status ${currentStatus}.`,
        { currentStatus, action: params.action, targetStatus: transition.target }
      );
    }

    // Terminal statuses can never be left.
    if (DELIVERY_TERMINAL_STATUSES.includes(currentStatus)) {
      throw new DeliveryDomainError(
        'DELIVERY_TERMINAL',
        409,
        `Delivery is already ${currentStatus} and cannot transition further.`
      );
    }

    if (params.action === 'EXCEPTION' && !DELIVERY_EXCEPTION_ELIGIBLE_STATUSES.has(currentStatus)) {
      throw new DeliveryDomainError(
        'INVALID_DELIVERY_TRANSITION',
        409,
        'A delivery exception can only be recorded after partner assignment and before delivery.'
      );
    }

    const sets: string[] = [
      'status = $2',
      'updated_at = CURRENT_TIMESTAMP'
    ];
    const values: unknown[] = [deliveryId, transition.target];
    let idx = 3;

    if (transition.stampColumn) {
      sets.push(`${transition.stampColumn} = COALESCE(${transition.stampColumn}, CURRENT_TIMESTAMP)`);
    }

    if (params.action === 'EXCEPTION') {
      sets.push('exception_code = $' + idx++);
      values.push('DEMO_DELIVERY_EXCEPTION');
      sets.push('exception_reason = $' + idx++);
      values.push(note);
      sets.push('exception_previous_status = $' + idx++);
      values.push(currentStatus);
      sets.push('exception_at = CURRENT_TIMESTAMP');
      sets.push('exception_resolved_at = NULL');
    } else if (params.action === 'RESOLVE') {
      sets.push('exception_resolved_at = CURRENT_TIMESTAMP');
      sets.push('exception_code = NULL');
      sets.push('exception_reason = NULL');
      sets.push('exception_previous_status = NULL');
    }

    const updateRes = await client.query(
      `UPDATE delivery_simulations
       SET ${sets.join(', ')}
       WHERE id = $1
       RETURNING *`,
      values
    );
    const updated = updateRes.rows[0];

    const stageMap: Record<string, string | null> = {
      OUT_FOR_DELIVERY: 'OUT_FOR_DELIVERY',
      DELIVERED: 'DELIVERED',
      CANCELLED: 'CANCELLED'
    };
    const nextOrderStage = stageMap[transition.target] ?? null;
    if (nextOrderStage) {
      await client.query(
        `UPDATE buyer_orders
         SET fulfilment_stage = $2,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [String(row.order_id), nextOrderStage]
      );
      await appendOrderFulfilmentAudit(client, {
        orderId: String(row.order_id),
        action: `DELIVERY_${transition.target}`,
        previousStage: null,
        newStage: nextOrderStage,
        previousApprovalStatus: 'APPROVED',
        newApprovalStatus: 'APPROVED',
        actorType: 'ADMIN',
        actorId: actorAdminId,
        reason: note
      });
    }

    const event = await insertDeliveryEvent(client, {
      deliveryId,
      previousStatus: currentStatus,
      newStatus: transition.target,
      actorType: 'ADMIN',
      actorReference: actorAdminId,
      reason: note,
      metadata: {
        action: params.action,
        simulation: true,
        ...(params.action === 'EXCEPTION' ? { exceptionCode: 'DEMO_DELIVERY_EXCEPTION' } : {}),
        ...(params.action === 'RESOLVE' ? { resolvedTo: transition.target } : {})
      }
    });

    await queueDeliveryNotificationsForEvent(client, {
      merchantId: String(row.store_id),
      orderId: String(row.order_id),
      deliveryId,
      deliveryEventId: String(event.id),
      eventType: transition.notificationEvent,
      deliveryStatus:
        params.action === 'RESOLVE' ? 'DELIVERY_EXCEPTION_RESOLVED' : transition.target,
      partnerReference: String(row.partner_reference)
    });

    const joined = await loadDeliveryRow(client, deliveryId, false);
    return {
      delivery: {
        ...mapDeliveryRow(joined ?? updated, true),
        events: await fetchDeliveryEvents(client, deliveryId, true)
      },
      buyerId: String(row.buyer_id),
      changed: true,
      simulationEnabled: true as const
    };
  });
}
