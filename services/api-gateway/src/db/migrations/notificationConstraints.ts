import { StrictPgClient, StrictPgPool, withPgTransaction } from '../postgres';

/**
 * Authoritative registry of valid outbox notification event types for
 * `owner_notification_events.event_type` across all Merchant DB phases.
 *
 * Migrations use monotonic set-union semantics (`existing ∪ required`) so
 * replaying earlier migrations never narrows or drops values introduced later
 * (such as Phase 2.4C `DELIVERY_*` or subsequent approved event types).
 */
export const OWNER_NOTIFICATION_EVENT_TYPES = [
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
] as const;

export type OwnerNotificationEventType = (typeof OWNER_NOTIFICATION_EVENT_TYPES)[number];

export const OWNER_NOTIFICATION_RECIPIENT_ROLES = ['OWNER', 'ADMIN', 'BUYER'] as const;

export const OWNER_NOTIFICATION_DELIVERY_STATUSES = [
  'PENDING',
  'PROCESSING',
  'RETRYING',
  'DELIVERED',
  'SENT',
  'TERMINAL_FAILED',
  'FAILED',
  'CANCELLED'
] as const;

export interface NotificationConstraintSyncResult {
  checked: true;
  eventTypesCount: number;
  recipientRolesCount: number;
  deliveryStatusesCount: number;
}

const SAFE_ENUM_TOKEN = /^[A-Z][A-Z0-9_]+$/;
const SAFE_SQL_IDENT = /^[a-z_][a-z0-9_]*$/;

function quoteSqlIdent(ident: string): string {
  if (!SAFE_SQL_IDENT.test(ident)) {
    throw new Error(`Unsafe SQL identifier refused: ${ident}`);
  }
  return `"${ident}"`;
}

function quoteSqlLiteral(val: string): string {
  if (!SAFE_ENUM_TOKEN.test(val)) {
    throw new Error(`Unsafe enum literal refused: ${val}`);
  }
  return `'${val}'`;
}

interface ConstraintRow {
  conname: string;
  condef: string;
  vals: string[];
}

async function reconcileEnumCheckConstraint(
  client: StrictPgClient,
  spec: {
    constraintName: string;
    columnName: string;
    requiredValues: readonly string[];
    matchesLegacy: (row: ConstraintRow) => boolean;
  }
): Promise<number> {
  const rowsRes = await client.query(
    `SELECT c.conname,
            pg_get_constraintdef(c.oid) AS condef,
            ARRAY(
                SELECT DISTINCT m[1]
                FROM regexp_matches(pg_get_constraintdef(c.oid), '''([A-Z][A-Z0-9_]+)''', 'g') AS m
            ) AS vals
     FROM pg_constraint c
     WHERE c.conrelid = 'public.owner_notification_events'::regclass
       AND c.contype = 'c'`
  );

  const matching: ConstraintRow[] = [];
  for (const r of rowsRes.rows) {
    const row: ConstraintRow = {
      conname: String(r.conname),
      condef: String(r.condef || ''),
      vals: Array.isArray(r.vals) ? r.vals.map((v: unknown) => String(v)) : []
    };
    if (row.conname === spec.constraintName || spec.matchesLegacy(row)) {
      matching.push(row);
    }
  }

  const existingSet = new Set<string>();
  let hasNamed = false;
  let hasLegacy = false;

  for (const row of matching) {
    if (row.conname === spec.constraintName) {
      hasNamed = true;
    } else {
      hasLegacy = true;
    }
    for (const v of row.vals) {
      if (SAFE_ENUM_TOKEN.test(v)) {
        existingSet.add(v);
      }
    }
  }

  const missing = spec.requiredValues.some((req) => !existingSet.has(req));
  if (!missing && hasNamed && !hasLegacy) {
    return existingSet.size;
  }

  const merged = Array.from(new Set([...existingSet, ...spec.requiredValues])).sort();
  for (const row of matching) {
    await client.query(`ALTER TABLE public.owner_notification_events DROP CONSTRAINT ${quoteSqlIdent(row.conname)}`);
  }

  const listSql = merged.map(quoteSqlLiteral).join(', ');
  await client.query(
    `ALTER TABLE public.owner_notification_events
     ADD CONSTRAINT ${quoteSqlIdent(spec.constraintName)}
     CHECK (${quoteSqlIdent(spec.columnName)} IN (${listSql}))`
  );

  return merged.length;
}

/**
 * Verifies and monotonically reconciles `owner_notification_events` CHECK
 * constraints against the authoritative lists above, always preserving any
 * additional pre-existing allowed values already present in PostgreSQL.
 */
export async function ensureAuthoritativeNotificationConstraints(
  pool: StrictPgPool
): Promise<NotificationConstraintSyncResult> {
  return withPgTransaction(pool, async (client) => {
    const tblRes = await client.query(`SELECT to_regclass('public.owner_notification_events') AS tbl`);
    if (!tblRes.rows[0]?.tbl) {
      return {
        checked: true,
        eventTypesCount: 0,
        recipientRolesCount: 0,
        deliveryStatusesCount: 0
      };
    }

    const eventTypesCount = await reconcileEnumCheckConstraint(client, {
      constraintName: 'chk_owner_notification_event_type',
      columnName: 'event_type',
      requiredValues: OWNER_NOTIFICATION_EVENT_TYPES,
      matchesLegacy: (row) => row.condef.includes('event_type') && row.condef.includes('ONBOARDING_')
    });

    const recipientRolesCount = await reconcileEnumCheckConstraint(client, {
      constraintName: 'chk_owner_notification_recipient_role',
      columnName: 'recipient_role',
      requiredValues: OWNER_NOTIFICATION_RECIPIENT_ROLES,
      matchesLegacy: (row) =>
        row.conname !== 'chk_owner_notification_recipient_actor' &&
        !row.condef.includes('owner_seller_account_id') &&
        row.condef.includes('recipient_role')
    });

    const actorCheck = await client.query(
      `SELECT 1 FROM pg_constraint
       WHERE conrelid = 'public.owner_notification_events'::regclass
         AND conname = 'chk_owner_notification_recipient_actor'`
    );
    if (actorCheck.rows.length === 0) {
      await client.query(
        `ALTER TABLE public.owner_notification_events
         ADD CONSTRAINT chk_owner_notification_recipient_actor
         CHECK (recipient_role = 'BUYER' OR owner_seller_account_id IS NOT NULL)`
      );
    }

    const deliveryStatusesCount = await reconcileEnumCheckConstraint(client, {
      constraintName: 'chk_owner_notification_delivery_status',
      columnName: 'delivery_status',
      requiredValues: OWNER_NOTIFICATION_DELIVERY_STATUSES,
      matchesLegacy: (row) => row.condef.includes('delivery_status') && row.condef.includes('PENDING')
    });

    return {
      checked: true,
      eventTypesCount,
      recipientRolesCount,
      deliveryStatusesCount
    };
  });
}
