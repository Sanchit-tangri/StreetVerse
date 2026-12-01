import fs from 'fs';
import path from 'path';
import { StrictPgPool, withPgTransaction } from '../postgres';

export const DELIVERY_SIMULATIONS_MIGRATION_SQL_PATH = path.resolve(
  __dirname,
  '..', '..', '..', '..', '..',
  'packages', 'database-schemas', 'merchant-db', 'migrations',
  '014_delivery_simulations.sql'
);

export interface DeliverySimulationsMigrationResult {
  applied: true;
  tablesCreated: string[];
  sequenceReady: boolean;
}

export function loadDeliverySimulationsMigrationSql(): string {
  return fs.readFileSync(DELIVERY_SIMULATIONS_MIGRATION_SQL_PATH, 'utf8');
}

/**
 * Applies Phase 2.4C Simulated Delivery migration (`014_delivery_simulations.sql`)
 * atomically inside Merchant DB, verifying prerequisite order/outbox tables first.
 *
 * This migration only creates internal demonstration records. It never references
 * an external courier provider or delivery credentials.
 */
export async function applyDeliverySimulationsMigration(
  pool: StrictPgPool,
  options: { migrationSql?: string } = {}
): Promise<DeliverySimulationsMigrationResult> {
  const sql = options.migrationSql ?? loadDeliverySimulationsMigrationSql();

  return withPgTransaction(pool, async (client) => {
    const prereqRes = await client.query(
      `SELECT to_regclass('public.buyer_orders') AS bo,
              to_regclass('public.merchants') AS m,
              to_regclass('public.owner_notification_events') AS one`
    );
    const prereq = prereqRes.rows[0] || {};
    if (!prereq.bo || !prereq.m || !prereq.one) {
      throw new Error(
        'Delivery simulations migration (014) requires buyer_orders, merchants, and owner_notification_events tables to exist.'
      );
    }

    await client.query(sql);

    const tableCheck = await client.query(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name IN ('delivery_simulations', 'delivery_simulation_events')`
    );
    const tablesCreated = tableCheck.rows.map((r: { table_name: string }) => r.table_name);

    const seqCheck = await client.query(
      `SELECT to_regclass('public.delivery_simulation_reference_seq') AS seq`
    );

    return {
      applied: true,
      tablesCreated,
      sequenceReady: Boolean(seqCheck.rows[0]?.seq)
    };
  });
}
