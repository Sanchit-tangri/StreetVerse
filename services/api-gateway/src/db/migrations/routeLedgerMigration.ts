import fs from 'fs';
import path from 'path';
import { StrictPgPool, withPgTransaction } from '../postgres';

export const ROUTE_LEDGER_MIGRATION_SQL_PATH = path.resolve(
  __dirname,
  '..', '..', '..', '..', '..',
  'packages', 'database-schemas', 'merchant-db', 'migrations',
  '015_marketplace_route_ledger.sql'
);

export interface RouteLedgerMigrationResult {
  applied: true;
  tablesCreated: string[];
  immutabilityTriggerReady: boolean;
}

export function loadRouteLedgerMigrationSql(): string {
  return fs.readFileSync(ROUTE_LEDGER_MIGRATION_SQL_PATH, 'utf8');
}

/**
 * Applies Phase 2.10 Marketplace Ledger & Razorpay Route migration (`015_marketplace_route_ledger.sql`)
 * transactionally inside Merchant DB after verifying prerequisite merchant, seller, order,
 * and order-payment tables exist.
 */
export async function applyRouteLedgerMigration(
  pool: StrictPgPool,
  options: { migrationSql?: string } = {}
): Promise<RouteLedgerMigrationResult> {
  const sql = options.migrationSql ?? loadRouteLedgerMigrationSql();

  return withPgTransaction(pool, async (client) => {
    const prereqRes = await client.query(
      `SELECT to_regclass('public.merchants') AS m,
              to_regclass('public.seller_accounts') AS sa,
              to_regclass('public.buyer_orders') AS bo,
              to_regclass('public.order_payment_attempts') AS opa`
    );
    const prereq = prereqRes.rows[0] || {};
    if (!prereq.m || !prereq.sa || !prereq.bo || !prereq.opa) {
      throw new Error(
        'Route ledger migration (015) requires merchants, seller_accounts, buyer_orders, and order_payment_attempts tables to exist.'
      );
    }

    await client.query(sql);

    const tableCheck = await client.query(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name IN (
           'seller_payout_accounts',
           'marketplace_settlement_obligations',
           'marketplace_transfer_attempts',
           'marketplace_refunds',
           'financial_ledger_entries',
           'route_webhook_events'
         )`
    );
    const tablesCreated = tableCheck.rows.map((r: { table_name: string }) => r.table_name);

    const trgCheck = await client.query(
      `SELECT 1
       FROM pg_trigger
       WHERE tgname = 'trg_financial_ledger_immutable'
         AND tgrelid = 'public.financial_ledger_entries'::regclass`
    );

    return {
      applied: true,
      tablesCreated,
      immutabilityTriggerReady: trgCheck.rows.length > 0
    };
  });
}
