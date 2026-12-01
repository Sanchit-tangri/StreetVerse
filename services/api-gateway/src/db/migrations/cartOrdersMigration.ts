import fs from 'fs';
import path from 'path';
import { StrictPgPool, withPgTransaction } from '../postgres';

export const CART_ORDERS_MIGRATION_SQL_PATH = path.resolve(
  __dirname,
  '..', '..', '..', '..', '..',
  'packages', 'database-schemas', 'merchant-db', 'migrations',
  '011_cart_and_orders.sql'
);

export interface CartOrdersMigrationResult {
  applied: true;
  tablesCreated: string[];
}

export function loadCartOrdersMigrationSql(): string {
  return fs.readFileSync(CART_ORDERS_MIGRATION_SQL_PATH, 'utf8');
}

/**
 * Applies Phase 2.3A cart/order/reservation migration (`011_cart_and_orders.sql`)
 * atomically inside Merchant DB, verifying prerequisite tables first.
 */
export async function applyCartOrdersMigration(
  pool: StrictPgPool,
  options: { migrationSql?: string } = {}
): Promise<CartOrdersMigrationResult> {
  const sql = options.migrationSql ?? loadCartOrdersMigrationSql();

  return withPgTransaction(pool, async (client) => {
    const prereqRes = await client.query(
      `SELECT to_regclass('public.merchants') AS m,
              to_regclass('public.store_product_listings') AS spl,
              to_regclass('public.store_listing_inventory') AS sli`
    );
    const prereq = prereqRes.rows[0] || {};
    if (!prereq.m || !prereq.spl || !prereq.sli) {
      throw new Error(
        'Cart/orders migration (011) requires merchants, store_product_listings, and store_listing_inventory tables to exist.'
      );
    }

    await client.query(sql);

    // Verify tables were created
    const tableCheck = await client.query(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name IN ('buyer_carts','buyer_cart_items','buyer_orders','buyer_order_items','order_reservations','reservation_events','buyer_notifications')`
    );
    const tablesCreated = tableCheck.rows.map((r: { table_name: string }) => r.table_name);

    return { applied: true, tablesCreated };
  });
}
