import fs from 'fs';
import path from 'path';
import { StrictPgPool, withPgTransaction } from '../postgres';

export const SUBSCRIPTIONS_MIGRATION_SQL_PATH = path.resolve(
  __dirname,
  '..', '..', '..', '..', '..',
  'packages', 'database-schemas', 'merchant-db', 'migrations',
  '012_merchant_subscriptions.sql'
);

export interface SubscriptionsMigrationResult {
  applied: true;
  tablesCreated: string[];
}

export function loadSubscriptionsMigrationSql(): string {
  return fs.readFileSync(SUBSCRIPTIONS_MIGRATION_SQL_PATH, 'utf8');
}

/**
 * Applies Phase 2.4A Merchant Subscription Billing migration (`012_merchant_subscriptions.sql`)
 * atomically inside Merchant DB, verifying prerequisite tables first.
 */
export async function applySubscriptionsMigration(
  pool: StrictPgPool,
  options: { migrationSql?: string } = {}
): Promise<SubscriptionsMigrationResult> {
  const sql = options.migrationSql ?? loadSubscriptionsMigrationSql();

  return withPgTransaction(pool, async (client) => {
    const prereqRes = await client.query(
      `SELECT to_regclass('public.merchants') AS m,
              to_regclass('public.seller_accounts') AS sa,
              to_regclass('public.admin_accounts') AS aa,
              to_regclass('public.owner_notification_events') AS one`
    );
    const prereq = prereqRes.rows[0] || {};
    if (!prereq.m || !prereq.sa || !prereq.aa || !prereq.one) {
      throw new Error(
        'Subscriptions migration (012) requires merchants, seller_accounts, admin_accounts, and owner_notification_events tables to exist.'
      );
    }

    await client.query(sql);

    const tableCheck = await client.query(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name IN (
           'merchant_subscription_plans',
           'store_subscriptions',
           'subscription_invoices',
           'razorpay_webhook_events',
           'subscription_admin_audit_events'
         )`
    );
    const tablesCreated = tableCheck.rows.map((r: { table_name: string }) => r.table_name);

    return { applied: true, tablesCreated };
  });
}
