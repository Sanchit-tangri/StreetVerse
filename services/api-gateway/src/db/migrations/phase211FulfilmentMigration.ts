import fs from 'fs';
import path from 'path';
import { StrictPgPool, withPgTransaction } from '../postgres';

export const PHASE211_FULFILMENT_MIGRATION_SQL_PATH = path.resolve(
  __dirname,
  '..', '..', '..', '..', '..',
  'packages', 'database-schemas', 'merchant-db', 'migrations',
  '016_phase211_fulfilment_control.sql'
);

export interface Phase211FulfilmentMigrationResult {
  applied: true;
  tablesCreated: string[];
  triggersReady: boolean;
}

export function loadPhase211FulfilmentMigrationSql(): string {
  return fs.readFileSync(PHASE211_FULFILMENT_MIGRATION_SQL_PATH, 'utf8');
}

/**
 * Applies Phase 2.11 Fulfilment Control, Demo Delivery Pricing, Admin Approval,
 * and Unpaid Expiry migration (`016_phase211_fulfilment_control.sql`).
 */
export async function applyPhase211FulfilmentMigration(
  pool: StrictPgPool,
  options: { migrationSql?: string } = {}
): Promise<Phase211FulfilmentMigrationResult> {
  const sql = options.migrationSql ?? loadPhase211FulfilmentMigrationSql();

  return withPgTransaction(pool, async (client) => {
    const prereqRes = await client.query(
      `SELECT to_regclass('public.merchants') AS m,
              to_regclass('public.seller_accounts') AS sa,
              to_regclass('public.admin_accounts') AS aa,
              to_regclass('public.buyer_orders') AS bo,
              to_regclass('public.delivery_simulations') AS ds,
              to_regclass('public.owner_notification_events') AS one,
              to_regclass('public.marketplace_settlement_obligations') AS mso`
    );
    const prereq = prereqRes.rows[0] || {};
    if (!prereq.m || !prereq.sa || !prereq.aa || !prereq.bo || !prereq.ds || !prereq.one || !prereq.mso) {
      throw new Error(
        'Phase 2.11 fulfilment migration (016) requires merchants, seller_accounts, admin_accounts, buyer_orders, delivery_simulations, owner_notification_events, and marketplace_settlement_obligations tables to exist.'
      );
    }

    await client.query(sql);

    const tableCheck = await client.query(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name IN (
           'demo_fulfilment_pricing',
           'demo_fulfilment_pricing_audit',
           'order_fulfilment_audit',
           'buyer_unpaid_expiry_events',
           'buyer_unpaid_order_policies'
         )`
    );
    const tablesCreated = tableCheck.rows.map((r: { table_name: string }) => r.table_name);

    const trgCheck = await client.query(
      `SELECT COUNT(*)::int AS cnt
       FROM pg_trigger
       WHERE tgname IN (
         'trg_demo_fulfilment_pricing_audit_immutable',
         'trg_order_fulfilment_audit_immutable'
       )`
    );

    return {
      applied: true,
      tablesCreated,
      triggersReady: Number(trgCheck.rows[0]?.cnt ?? 0) >= 2
    };
  });
}
