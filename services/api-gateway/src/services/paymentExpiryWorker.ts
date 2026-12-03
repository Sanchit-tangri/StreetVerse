import os from 'os';
import { StrictPgPool, withPgTransaction } from '../db/postgres';
import { GatewayConfig } from '../config/env';
import { sanitizeErrorForLog } from '../utils/infraErrors';
import { releaseOrderReservations } from './orders';
import { appendOrderFulfilmentAudit, hasActiveDemoPaymentRecord } from './fulfilment';

export interface ExpiryBatchResult {
  remindersSentCount: number;
  expiredCount: number;
  skippedAlreadyPaidCount: number;
  lateCaptureRaceCount: number;
  errors: Array<{ orderId: string; error: string }>;
}

export interface OrderPaymentExpiryWorkerOptions {
  enabled: boolean;
  pollIntervalMs?: number;
  batchSize?: number;
  leaseDurationMs?: number;
  workerId?: string;
  expiryConfig: Pick<
    GatewayConfig,
    | 'orderPaymentExpiryMinutes'
    | 'orderPaymentReminderMinutes'
    | 'unpaidOrderSoftRestrictionEnabled'
    | 'unpaidOrderSoftRestrictionThreshold'
  >;
}

export interface OrderPaymentExpiryWorkerTelemetry {
  enabled: boolean;
  running: boolean;
  workerId: string;
  pollIntervalMs: number;
  lastRunAt: string | null;
  totalRemindersSent: number;
  totalExpiredOrders: number;
  lastError: string | null;
}

export interface OrderPaymentExpiryWorker {
  start: () => void;
  stop: (timeoutMs?: number) => Promise<{ timedOut: boolean }>;
  runOnce: () => Promise<ExpiryBatchResult>;
  getTelemetry: () => OrderPaymentExpiryWorkerTelemetry;
}

/**
 * Processes a bounded batch of:
 *   1. Idempotent pre-expiry payment reminders for accepted unpaid UPI orders.
 *   2. Durable lease-locked expiration of overdue unpaid UPI orders, releasing inventory
 *      reservations once and tracking repeated unpaid buyer expiries.
 */
export async function processOrderPaymentExpiryBatch(
  pool: StrictPgPool,
  config: Pick<
    GatewayConfig,
    | 'orderPaymentExpiryMinutes'
    | 'orderPaymentReminderMinutes'
    | 'unpaidOrderSoftRestrictionEnabled'
    | 'unpaidOrderSoftRestrictionThreshold'
  >,
  options: {
    workerId?: string;
    batchSize?: number;
    leaseDurationMs?: number;
    nowOverride?: Date;
  } = {}
): Promise<ExpiryBatchResult> {
  const workerId =
    options.workerId?.trim() || `expiry-${os.hostname()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const batchSize = Math.max(1, Math.min(100, Number(options.batchSize ?? 20) || 20));
  const leaseMs = Math.max(5000, Number(options.leaseDurationMs ?? 30000) || 30000);
  const reminderMinutes = Math.max(1, Number(config.orderPaymentReminderMinutes ?? 5) || 5);
  const nowIso = (options.nowOverride ?? new Date()).toISOString();

  const result: ExpiryBatchResult = {
    remindersSentCount: 0,
    expiredCount: 0,
    skippedAlreadyPaidCount: 0,
    lateCaptureRaceCount: 0,
    errors: []
  };

  // 1. Idempotent pre-expiry payment reminders
  await withPgTransaction(pool, async (client) => {
    const dueForReminder = await client.query(
      `SELECT o.id, o.store_id, o.buyer_id, o.payment_due_at, m.business_name AS store_name
       FROM buyer_orders o
       JOIN merchants m ON m.id = o.store_id
       WHERE o.status = 'ACCEPTED'
         AND o.payment_method = 'UPI'
         AND o.payment_status = 'PENDING'
         AND o.payment_due_at IS NOT NULL
         AND NOT (
           COALESCE((
             SELECT e.new_demo_status IN ('DEMO_CASH_COLLECTED', 'DEMO_UPI_CONFIRMED')
             FROM demo_order_payment_events e
             WHERE e.order_id = o.id AND e.is_demo = true
             ORDER BY e.created_at DESC, e.id DESC
             LIMIT 1
           ), false)
           OR (
             NOT EXISTS (SELECT 1 FROM demo_order_payment_events e2 WHERE e2.order_id = o.id AND e2.is_demo = true)
             AND EXISTS (
               SELECT 1 FROM demo_order_payment_approvals dpa
               WHERE dpa.order_id = o.id AND dpa.is_demo = true AND dpa.status = 'APPROVED'
             )
           )
         )
         AND o.payment_expired_at IS NULL
         AND o.payment_reminder_sent_at IS NULL
         AND $1::timestamptz >= (o.payment_due_at - ($2::int * interval '1 minute'))
         AND $1::timestamptz < o.payment_due_at
       ORDER BY o.payment_due_at ASC, o.id ASC
       LIMIT $3
       FOR UPDATE OF o SKIP LOCKED`,
      [nowIso, reminderMinutes, batchSize]
    );

    for (const row of dueForReminder.rows) {
      const orderId = String(row.id);
      const upd = await client.query(
        `UPDATE buyer_orders
         SET payment_reminder_sent_at = $2::timestamptz,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1
           AND payment_reminder_sent_at IS NULL
           AND status = 'ACCEPTED'
           AND payment_status = 'PENDING'
         RETURNING id`,
        [orderId, nowIso]
      );
      if (upd.rows.length === 0) continue;

      await client.query(
        `INSERT INTO owner_notification_events
           (merchant_id, event_type, payload, recipient_role, owner_seller_account_id)
         VALUES ($1, 'ORDER_PAYMENT_REMINDER', $2::jsonb, 'BUYER', NULL)`,
        [
          String(row.store_id),
          JSON.stringify({
            orderId,
            businessName: row.store_name,
            paymentDueAt: new Date(row.payment_due_at).toISOString()
          })
        ]
      );

      await appendOrderFulfilmentAudit(client, {
        orderId,
        action: 'PAYMENT_REMINDER_SENT',
        previousStage: 'AWAITING_PAYMENT',
        newStage: 'AWAITING_PAYMENT',
        previousApprovalStatus: 'NOT_APPLICABLE',
        newApprovalStatus: 'NOT_APPLICABLE',
        actorType: 'SYSTEM',
        actorId: null,
        reason: 'Sent idempotent payment deadline reminder before expiry.',
        metadata: { paymentDueAt: new Date(row.payment_due_at).toISOString() }
      });

      result.remindersSentCount++;
    }
  });

  // 2. Claim durable leases on overdue unpaid UPI orders
  const leasedOrderIds = await withPgTransaction(pool, async (client) => {
    const claimRes = await client.query(
      `WITH candidates AS (
         SELECT o.id
         FROM buyer_orders o
         WHERE o.status = 'ACCEPTED'
           AND o.payment_method = 'UPI'
           AND o.payment_status = 'PENDING'
           AND o.payment_due_at IS NOT NULL
           AND o.payment_due_at <= $1::timestamptz
           AND NOT (
             COALESCE((
               SELECT e.new_demo_status IN ('DEMO_CASH_COLLECTED', 'DEMO_UPI_CONFIRMED')
               FROM demo_order_payment_events e
               WHERE e.order_id = o.id AND e.is_demo = true
               ORDER BY e.created_at DESC, e.id DESC
               LIMIT 1
             ), false)
             OR (
               NOT EXISTS (SELECT 1 FROM demo_order_payment_events e2 WHERE e2.order_id = o.id AND e2.is_demo = true)
               AND EXISTS (
                 SELECT 1 FROM demo_order_payment_approvals dpa
                 WHERE dpa.order_id = o.id AND dpa.is_demo = true AND dpa.status = 'APPROVED'
               )
             )
           )
           AND (
             o.expiry_locked_by IS NULL
             OR o.expiry_lease_expires_at IS NULL
             OR o.expiry_lease_expires_at < CURRENT_TIMESTAMP
           )
         ORDER BY o.payment_due_at ASC, o.id ASC
         LIMIT $2
         FOR UPDATE OF o SKIP LOCKED
       )
       UPDATE buyer_orders o
       SET expiry_locked_by = $3,
           expiry_lease_expires_at = CURRENT_TIMESTAMP + ($4::int * interval '1 millisecond')
       FROM candidates
       WHERE o.id = candidates.id
       RETURNING o.id`,
      [nowIso, batchSize, workerId, leaseMs]
    );
    return claimRes.rows.map((r: { id: string }) => String(r.id));
  });

  // 3. Process each claimed order safely inside its own transaction
  for (const orderId of leasedOrderIds) {
    try {
      const outcome = await withPgTransaction(pool, async (client) => {
        const orderRes = await client.query(
          `SELECT o.*, m.business_name AS store_name
           FROM buyer_orders o
           JOIN merchants m ON m.id = o.store_id
           WHERE o.id = $1
           FOR UPDATE OF o`,
          [orderId]
        );
        if (orderRes.rows.length === 0) {
          return 'noop' as const;
        }
        const o = orderRes.rows[0];

        // Clear lease cleanly on any path leaving this block
        const clearLease = async () => {
          await client.query(
            `UPDATE buyer_orders
             SET expiry_locked_by = NULL,
                 expiry_lease_expires_at = NULL
             WHERE id = $1`,
            [orderId]
          );
        };

        // Re-check authoritative payment/captured state or demo manual approval under row lock
        const capRes = await client.query(
          `SELECT id FROM order_payment_attempts
           WHERE order_id = $1 AND status = 'CAPTURED'
           LIMIT 1`,
          [orderId]
        );
        const hasDemoActive = await hasActiveDemoPaymentRecord(client, orderId);
        if (
          o.status !== 'ACCEPTED' ||
          o.payment_method !== 'UPI' ||
          o.payment_status === 'COMPLETED' ||
          capRes.rows.length > 0 ||
          hasDemoActive
        ) {
          await clearLease();
          return o.payment_status === 'COMPLETED' || capRes.rows.length > 0 || hasDemoActive
            ? ('skipped_paid' as const)
            : ('noop' as const);
        }

        // Also check existing expiry event for strict idempotency
        const existingExp = await client.query(
          `SELECT id FROM buyer_unpaid_expiry_events WHERE order_id = $1 LIMIT 1`,
          [orderId]
        );
        if (existingExp.rows.length > 0) {
          await clearLease();
          return 'noop' as const;
        }

        const storeId = String(o.store_id);
        const buyerId = String(o.buyer_id);

        // Release inventory reservation once (no-op if already released)
        await releaseOrderReservations(client, {
          orderId,
          storeId,
          actorType: 'SYSTEM',
          actorId: null,
          reason: 'Order payment deadline expired before Razorpay payment capture.'
        });

        // Mark in-flight non-captured attempts EXPIRED so late client verify fails cleanly
        await client.query(
          `UPDATE order_payment_attempts
           SET status = 'EXPIRED',
               failure_code = COALESCE(failure_code, 'ORDER_PAYMENT_DEADLINE_EXPIRED'),
               failure_description = COALESCE(failure_description, 'Accepted order payment deadline elapsed.'),
               updated_at = CURRENT_TIMESTAMP
           WHERE order_id = $1
             AND status IN ('CREATED', 'PENDING', 'AUTHORIZED')`,
          [orderId]
        );

        await client.query(
          `UPDATE buyer_orders
           SET status = 'EXPIRED',
               fulfilment_stage = 'EXPIRED',
               payment_expired_at = $2::timestamptz,
               expiry_locked_by = NULL,
               expiry_lease_expires_at = NULL,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $1`,
          [orderId, nowIso]
        );

        await client.query(
          `INSERT INTO buyer_unpaid_expiry_events
             (order_id, buyer_id, store_id, payment_due_at, expired_at, reservation_released, worker_id, metadata)
           VALUES ($1, $2, $3, $4, $5::timestamptz, true, $6, $7::jsonb)
           ON CONFLICT (order_id) DO NOTHING`,
          [
            orderId,
            buyerId,
            storeId,
            o.payment_due_at,
            nowIso,
            workerId,
            JSON.stringify({ source: 'PAYMENT_EXPIRY_WORKER' })
          ]
        );

        const threshold = Math.max(1, Number(config.unpaidOrderSoftRestrictionThreshold ?? 3) || 3);
        const policyEnabled = Boolean(config.unpaidOrderSoftRestrictionEnabled);
        await client.query(
          `INSERT INTO buyer_unpaid_order_policies
             (buyer_id, expired_unpaid_count, last_expired_at, soft_restricted, restriction_reason, updated_at)
           VALUES (
             $1, 1, $2::timestamptz,
             ($3::boolean AND 1 >= $4::int),
             CASE WHEN ($3::boolean AND 1 >= $4::int)
               THEN 'Soft unpaid-order warning threshold reached.'
               ELSE NULL END,
             CURRENT_TIMESTAMP
           )
           ON CONFLICT (buyer_id) DO UPDATE
           SET expired_unpaid_count = buyer_unpaid_order_policies.expired_unpaid_count + 1,
               last_expired_at = EXCLUDED.last_expired_at,
               soft_restricted = CASE
                 WHEN buyer_unpaid_order_policies.soft_restricted THEN true
                 WHEN $3::boolean AND (buyer_unpaid_order_policies.expired_unpaid_count + 1) >= $4::int THEN true
                 ELSE false
               END,
               restriction_reason = COALESCE(
                 buyer_unpaid_order_policies.restriction_reason,
                 CASE
                   WHEN $3::boolean AND (buyer_unpaid_order_policies.expired_unpaid_count + 1) >= $4::int
                     THEN 'Soft unpaid-order warning threshold reached.'
                   ELSE NULL
                 END
               ),
               updated_at = CURRENT_TIMESTAMP`,
          [buyerId, nowIso, policyEnabled, threshold]
        );

        await appendOrderFulfilmentAudit(client, {
          orderId,
          action: 'ORDER_PAYMENT_EXPIRED',
          previousStage: String(o.fulfilment_stage || 'AWAITING_PAYMENT'),
          newStage: 'EXPIRED',
          previousApprovalStatus: String(o.fulfilment_approval_status || 'NOT_APPLICABLE'),
          newApprovalStatus: String(o.fulfilment_approval_status || 'NOT_APPLICABLE'),
          actorType: 'SYSTEM',
          actorId: null,
          reason: 'Order payment deadline expired; reserved online inventory released.',
          metadata: { workerId, paymentDueAt: new Date(o.payment_due_at).toISOString() }
        });

        await client.query(
          `INSERT INTO owner_notification_events
             (merchant_id, event_type, payload, recipient_role, owner_seller_account_id)
           VALUES ($1, 'ORDER_PAYMENT_EXPIRED', $2::jsonb, 'BUYER', NULL)`,
          [
            storeId,
            JSON.stringify({
              orderId,
              businessName: o.store_name
            })
          ]
        );

        await client.query(
          `INSERT INTO owner_notification_events
             (merchant_id, event_type, payload, recipient_role, owner_seller_account_id)
           SELECT sm.merchant_id, 'ORDER_PAYMENT_EXPIRED', $2::jsonb, 'OWNER', sa.id
           FROM store_memberships sm
           JOIN seller_accounts sa ON sa.id = sm.seller_account_id
           WHERE sm.merchant_id = $1
             AND sm.role = 'OWNER'
             AND sm.status = 'ACTIVE'
             AND sa.status = 'ACTIVE'
           ORDER BY sm.created_at ASC
           LIMIT 1`,
          [
            storeId,
            JSON.stringify({
              orderId,
              businessName: o.store_name
            })
          ]
        );

        return 'expired' as const;
      });

      if (outcome === 'expired') result.expiredCount++;
      else if (outcome === 'skipped_paid') result.skippedAlreadyPaidCount++;
    } catch (err) {
      result.errors.push({ orderId, error: sanitizeErrorForLog(err) });
      // Release lease on failure so another pass can recover cleanly
      await pool
        .query(
          `UPDATE buyer_orders
           SET expiry_locked_by = NULL, expiry_lease_expires_at = NULL
           WHERE id = $1 AND expiry_locked_by = $2`,
          [orderId, workerId]
        )
        .catch(() => {});
    }
  }

  return result;
}

export function createOrderPaymentExpiryWorker(
  pool: StrictPgPool,
  options: OrderPaymentExpiryWorkerOptions
): OrderPaymentExpiryWorker {
  const pollIntervalMs = Math.max(1000, Number(options.pollIntervalMs ?? 5000) || 5000);
  const batchSize = Math.max(1, Number(options.batchSize ?? 20) || 20);
  const leaseDurationMs = Math.max(5000, Number(options.leaseDurationMs ?? 30000) || 30000);
  const workerId =
    options.workerId?.trim() || `expiry-${os.hostname()}-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;

  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;
  let activeRun: Promise<ExpiryBatchResult> | null = null;
  let lastRunAt: string | null = null;
  let totalRemindersSent = 0;
  let totalExpiredOrders = 0;
  let lastError: string | null = null;

  const runOnce = async (): Promise<ExpiryBatchResult> => {
    if (activeRun) return activeRun;
    activeRun = (async () => {
      try {
        const res = await processOrderPaymentExpiryBatch(pool, options.expiryConfig, {
          workerId,
          batchSize,
          leaseDurationMs
        });
        lastRunAt = new Date().toISOString();
        totalRemindersSent += res.remindersSentCount;
        totalExpiredOrders += res.expiredCount;
        lastError = res.errors.length > 0 ? res.errors[0].error : null;
        return res;
      } catch (err) {
        lastRunAt = new Date().toISOString();
        lastError = sanitizeErrorForLog(err);
        return {
          remindersSentCount: 0,
          expiredCount: 0,
          skippedAlreadyPaidCount: 0,
          lateCaptureRaceCount: 0,
          errors: [{ orderId: 'batch', error: lastError }]
        };
      } finally {
        activeRun = null;
      }
    })();
    return activeRun;
  };

  return {
    start: () => {
      if (!options.enabled || running) return;
      running = true;
      timer = setInterval(() => {
        if (!running) return;
        void runOnce();
      }, pollIntervalMs);
      timer.unref?.();
    },
    stop: async (timeoutMs = 3000) => {
      running = false;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (!activeRun) return { timedOut: false };
      let timedOut = false;
      await Promise.race([
        activeRun.then(() => undefined),
        new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            timedOut = true;
            resolve();
          }, timeoutMs);
          t.unref?.();
        })
      ]);
      return { timedOut };
    },
    runOnce,
    getTelemetry: () => ({
      enabled: options.enabled,
      running,
      workerId,
      pollIntervalMs,
      lastRunAt,
      totalRemindersSent,
      totalExpiredOrders,
      lastError
    })
  };
}
