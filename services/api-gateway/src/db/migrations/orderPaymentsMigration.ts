import fs from 'fs';
import path from 'path';
import { StrictPgPool, withPgTransaction } from '../postgres';

export const ORDER_PAYMENTS_MIGRATION_SQL_PATH = path.resolve(
  __dirname,
  '..', '..', '..', '..', '..',
  'packages', 'database-schemas', 'merchant-db', 'migrations',
  '013_order_payments.sql'
);

export interface OrderPaymentsMigrationResult {
  applied: true;
  tablesCreated: string[];
}

export function loadOrderPaymentsMigrationSql(): string {
  return fs.readFileSync(ORDER_PAYMENTS_MIGRATION_SQL_PATH, 'utf8');
}

/**
 * Applies Phase 2.4B Buyer UPI Order Payments migration (`013_order_payments.sql`)
 * atomically inside Merchant DB, verifying prerequisite tables first.
 */
export async function applyOrderPaymentsMigration(
  pool: StrictPgPool,
  options: { migrationSql?: string } = {}
): Promise<OrderPaymentsMigrationResult> {
  const sql = options.migrationSql ?? loadOrderPaymentsMigrationSql();

  return withPgTransaction(pool, async (client) => {
    const prereqRes = await client.query(
      `SELECT to_regclass('public.buyer_orders') AS bo,
              to_regclass('public.merchants') AS m,
              to_regclass('public.owner_notification_events') AS one`
    );
    const prereq = prereqRes.rows[0] || {};
    if (!prereq.bo || !prereq.m || !prereq.one) {
      throw new Error(
        'Order payments migration (013) requires buyer_orders, merchants, and owner_notification_events tables to exist.'
      );
    }

    await client.query(sql);

    const tableCheck = await client.query(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name IN ('order_payment_attempts', 'order_payment_webhook_events')`
    );
    const tablesCreated = tableCheck.rows.map((r: { table_name: string }) => r.table_name);

    return { applied: true, tablesCreated };
  });
}
