import fs from 'fs';
import path from 'path';
import { StrictPgPool, withPgTransaction } from '../postgres';

export const PHASE214_DEMO_AND_CATALOGUE_MIGRATION_SQL_PATH = path.resolve(
  __dirname,
  '..', '..', '..', '..', '..',
  'packages', 'database-schemas', 'merchant-db', 'migrations',
  '019_admin_demo_ops_and_global_catalogue_images.sql'
);

export interface Phase214DemoAndCatalogueMigrationResult {
  applied: true;
  catalogueImageColumnReady: boolean;
  eventsTableReady: boolean;
  triggersReady: boolean;
}

export function loadPhase214DemoAndCatalogueMigrationSql(): string {
  return fs.readFileSync(PHASE214_DEMO_AND_CATALOGUE_MIGRATION_SQL_PATH, 'utf8');
}

/**
 * Applies Phase 2.14 Admin Demo Operations Ledger & Global Catalogue Image URL
 * migration (`019_admin_demo_ops_and_global_catalogue_images.sql`) idempotently.
 */
export async function applyPhase214DemoAndCatalogueMigration(
  pool: StrictPgPool,
  options: { migrationSql?: string } = {}
): Promise<Phase214DemoAndCatalogueMigrationResult> {
  const sql = options.migrationSql ?? loadPhase214DemoAndCatalogueMigrationSql();

  return withPgTransaction(pool, async (client) => {
    const prereqRes = await client.query(
      `SELECT to_regclass('public.catalogue_products') AS cp,
              to_regclass('public.buyer_orders') AS bo,
              to_regclass('public.admin_accounts') AS aa,
              to_regclass('public.demo_order_payment_approvals') AS dopa,
              to_regclass('public.owner_notification_events') AS one`
    );
    const prereq = prereqRes.rows[0] || {};
    if (!prereq.cp || !prereq.bo || !prereq.aa || !prereq.dopa || !prereq.one) {
      throw new Error(
        'Phase 2.14 migration (019) requires catalogue_products, buyer_orders, admin_accounts, demo_order_payment_approvals, and owner_notification_events to exist.'
      );
    }

    await client.query(sql);

    const colCheck = await client.query(
      `SELECT COUNT(*)::int AS cnt
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'catalogue_products'
         AND column_name = 'image_url'`
    );
    const tblCheck = await client.query(
      `SELECT to_regclass('public.demo_order_payment_events') AS tbl`
    );
    const trgCheck = await client.query(
      `SELECT COUNT(*)::int AS cnt
       FROM pg_trigger
       WHERE tgname = 'trg_demo_order_payment_events_immutable'`
    );

    return {
      applied: true,
      catalogueImageColumnReady: Number(colCheck.rows[0]?.cnt ?? 0) >= 1,
      eventsTableReady: Boolean(tblCheck.rows[0]?.tbl),
      triggersReady: Number(trgCheck.rows[0]?.cnt ?? 0) >= 1
    };
  });
}
