import fs from 'fs';
import path from 'path';
import { StrictPgPool, withPgTransaction } from '../postgres';

export const INVENTORY_MIGRATION_SQL_PATH = path.resolve(
  __dirname,
  '..', '..', '..', '..', '..',
  'packages', 'database-schemas', 'merchant-db', 'migrations',
  '010_inventory_and_allocation.sql'
);

export interface InventoryMigrationResult {
  applied: true;
  inventoryBalanceCount: number;
}

export function loadInventoryMigrationSql(): string {
  return fs.readFileSync(INVENTORY_MIGRATION_SQL_PATH, 'utf8');
}

/**
 * Applies Phase 2.2A inventory and stock allocation migration (`010_inventory_and_allocation.sql`)
 * atomically inside Merchant DB, checking required catalogue parent tables first.
 */
export async function applyInventoryMigration(
  pool: StrictPgPool,
  options: { migrationSql?: string } = {}
): Promise<InventoryMigrationResult> {
  const sql = options.migrationSql ?? loadInventoryMigrationSql();

  return withPgTransaction(pool, async (client) => {
    const prereqRes = await client.query(
      `SELECT to_regclass('public.merchants') AS m,
              to_regclass('public.seller_accounts') AS sa,
              to_regclass('public.store_product_listings') AS spl`
    );
    const prereq = prereqRes.rows[0] || {};
    if (!prereq.m || !prereq.sa || !prereq.spl) {
      throw new Error(
        'Inventory migration (010) requires merchants, seller_accounts, and store_product_listings tables to exist.'
      );
    }

    await client.query(sql);

    const countRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM store_listing_inventory`);
    return {
      applied: true,
      inventoryBalanceCount: Number(countRes.rows[0]?.cnt ?? 0)
    };
  });
}
