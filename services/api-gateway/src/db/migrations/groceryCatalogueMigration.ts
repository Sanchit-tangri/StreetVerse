import fs from 'fs';
import path from 'path';
import { StrictPgPool, withPgTransaction } from '../postgres';

export const GROCERY_CATALOGUE_MIGRATION_SQL_PATH = path.resolve(
  __dirname,
  '..', '..', '..', '..', '..',
  'packages', 'database-schemas', 'merchant-db', 'migrations',
  '007_grocery_catalogue.sql'
);

export function loadGroceryCatalogueMigrationSql(): string {
  return fs.readFileSync(GROCERY_CATALOGUE_MIGRATION_SQL_PATH, 'utf8');
}

export interface GroceryCatalogueMigrationResult {
  applied: true;
  catalogueProductsCount: number;
  storeSpecificProductsCount: number;
  storeListingsCount: number;
}

/**
 * Applies the idempotent Phase 2.1A catalogue DDL (`007_grocery_catalogue.sql`)
 * atomically inside a Merchant DB transaction only after required identity tables exist.
 */
export async function applyGroceryCatalogueMigration(
  pool: StrictPgPool,
  options: { migrationSql?: string } = {}
): Promise<GroceryCatalogueMigrationResult> {
  const sql = options.migrationSql ?? loadGroceryCatalogueMigrationSql();
  return withPgTransaction(pool, async (client) => {
    const prerequisites = await client.query(
      `SELECT to_regclass('public.merchants') AS merchants,
              to_regclass('public.seller_accounts') AS seller_accounts,
              to_regclass('public.admin_accounts') AS admin_accounts`
    );
    const row = prerequisites.rows[0] || {};
    if (!row.merchants || !row.seller_accounts || !row.admin_accounts) {
      throw new Error('Catalogue migration requires merchants, seller_accounts, and admin_accounts.');
    }
    await client.query(sql);

    const globalRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM catalogue_products`);
    const storeProdRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM store_specific_products`);
    const listingRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM store_product_listings`);

    return {
      applied: true,
      catalogueProductsCount: Number(globalRes.rows[0]?.cnt ?? 0),
      storeSpecificProductsCount: Number(storeProdRes.rows[0]?.cnt ?? 0),
      storeListingsCount: Number(listingRes.rows[0]?.cnt ?? 0)
    };
  });
}
