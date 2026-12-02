import fs from 'fs';
import path from 'path';
import { StrictPgPool, withPgTransaction } from '../postgres';

export const PHASE212_DEMO_PAYMENT_MIGRATION_SQL_PATH = path.resolve(
  __dirname,
  '..', '..', '..', '..', '..',
  'packages', 'database-schemas', 'merchant-db', 'migrations',
  '017_phase212_demo_payment_approval.sql'
);

export interface Phase212DemoPaymentMigrationResult {
  applied: true;
  tablesCreated: string[];
  triggersReady: boolean;
}

export function loadPhase212DemoPaymentMigrationSql(): string {
  return fs.readFileSync(PHASE212_DEMO_PAYMENT_MIGRATION_SQL_PATH, 'utf8');
}

/**
 * Applies Phase 2.12 Admin-Controlled Demo Payment Approval migration
 * (`017_phase212_demo_payment_approval.sql`) monotonically and idempotently.
 */
export async function applyPhase212DemoPaymentMigration(
  pool: StrictPgPool,
  options: { migrationSql?: string } = {}
): Promise<Phase212DemoPaymentMigrationResult> {
  const sql = options.migrationSql ?? loadPhase212DemoPaymentMigrationSql();

  return withPgTransaction(pool, async (client) => {
    const prereqRes = await client.query(
      `SELECT to_regclass('public.merchants') AS m,
              to_regclass('public.admin_accounts') AS aa,
              to_regclass('public.buyer_orders') AS bo,
              to_regclass('public.owner_notification_events') AS one`
    );
    const prereq = prereqRes.rows[0] || {};
    if (!prereq.m || !prereq.aa || !prereq.bo || !prereq.one) {
      throw new Error(
        'Phase 2.12 demo payment migration (017) requires merchants, admin_accounts, buyer_orders, and owner_notification_events tables to exist.'
      );
    }

    await client.query(sql);

    const tableCheck = await client.query(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name IN ('demo_order_payment_approvals')`
    );
    const tablesCreated = tableCheck.rows.map((r: { table_name: string }) => r.table_name);

    const trgCheck = await client.query(
      `SELECT COUNT(*)::int AS cnt
       FROM pg_trigger
       WHERE tgname = 'trg_demo_order_payment_approvals_immutable'`
    );

    return {
      applied: true,
      tablesCreated,
      triggersReady: Number(trgCheck.rows[0]?.cnt ?? 0) >= 1
    };
  });
}
