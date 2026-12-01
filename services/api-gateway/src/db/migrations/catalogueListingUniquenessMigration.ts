import fs from 'fs';
import path from 'path';
import { StrictPgPool, withPgTransaction } from '../postgres';

export const CATALOGUE_LISTING_UNIQUENESS_MIGRATION_SQL_PATH = path.resolve(
  __dirname,
  '..', '..', '..', '..', '..',
  'packages', 'database-schemas', 'merchant-db', 'migrations',
  '008_catalogue_listing_uniqueness.sql'
);

export interface DuplicateListingConflict {
  sourceType: 'GLOBAL' | 'STORE_SPECIFIC';
  merchantId: string;
  productId: string;
  variantId: string | null;
  listingIds: string[];
  count: number;
}

export class CatalogueListingDuplicateError extends Error {
  public readonly conflicts: DuplicateListingConflict[];

  constructor(conflicts: DuplicateListingConflict[]) {
    const summary = conflicts
      .map(
        (c) =>
          `[${c.sourceType}] merchant=${c.merchantId}, product=${c.productId}, variant=${c.variantId ?? 'NULL'}, count=${c.count}, listings=[${c.listingIds.join(',')}]`
      )
      .join(' | ');
    super(`Migration 008 aborted safely due to ${conflicts.length} duplicate active listing group(s): ${summary}`);
    this.name = 'CatalogueListingDuplicateError';
    this.conflicts = conflicts;
    Object.setPrototypeOf(this, CatalogueListingDuplicateError.prototype);
  }
}

export interface CatalogueListingUniquenessMigrationResult {
  applied: true;
  activeListingsChecked: number;
}

export function loadCatalogueListingUniquenessMigrationSql(): string {
  return fs.readFileSync(CATALOGUE_LISTING_UNIQUENESS_MIGRATION_SQL_PATH, 'utf8');
}

/**
 * Applies Phase 2.1B migration (`008_catalogue_listing_uniqueness.sql`) atomically inside
 * Merchant DB. Detects duplicate active global/store-specific listings first and aborts cleanly
 * with rollback rather than mutating or deleting merchant data.
 */
export async function applyCatalogueListingUniquenessMigration(
  pool: StrictPgPool,
  options: { migrationSql?: string } = {}
): Promise<CatalogueListingUniquenessMigrationResult> {
  const sql = options.migrationSql ?? loadCatalogueListingUniquenessMigrationSql();

  return withPgTransaction(pool, async (client) => {
    const prerequisites = await client.query(
      `SELECT to_regclass('public.catalogue_products') AS cp,
              to_regclass('public.catalogue_product_variants') AS cpv,
              to_regclass('public.store_specific_products') AS ssp,
              to_regclass('public.store_specific_product_variants') AS ssv,
              to_regclass('public.store_product_listings') AS spl`
    );
    const prereq = prerequisites.rows[0] || {};
    if (!prereq.cp || !prereq.cpv || !prereq.ssp || !prereq.ssv || !prereq.spl) {
      throw new Error(
        'Catalogue listing uniqueness migration (008) requires migration 007 catalogue tables to exist.'
      );
    }

    await client.query(`LOCK TABLE store_product_listings IN SHARE ROW EXCLUSIVE MODE`);

    const [dupGlobalRes, dupStoreRes] = await Promise.all([
      client.query(
        `SELECT merchant_id,
                catalogue_product_id AS product_id,
                catalogue_variant_id AS variant_id,
                ARRAY_AGG(id::text ORDER BY created_at ASC, id ASC) AS listing_ids,
                COUNT(*)::int AS cnt
         FROM store_product_listings
         WHERE status = 'ACTIVE' AND catalogue_product_id IS NOT NULL
         GROUP BY merchant_id, catalogue_product_id, catalogue_variant_id
         HAVING COUNT(*) > 1`
      ),
      client.query(
        `SELECT merchant_id,
                store_specific_product_id AS product_id,
                store_specific_variant_id AS variant_id,
                ARRAY_AGG(id::text ORDER BY created_at ASC, id ASC) AS listing_ids,
                COUNT(*)::int AS cnt
         FROM store_product_listings
         WHERE status = 'ACTIVE' AND store_specific_product_id IS NOT NULL
         GROUP BY merchant_id, store_specific_product_id, store_specific_variant_id
         HAVING COUNT(*) > 1`
      )
    ]);

    const conflicts: DuplicateListingConflict[] = [
      ...dupGlobalRes.rows.map((r) => ({
        sourceType: 'GLOBAL' as const,
        merchantId: String(r.merchant_id),
        productId: String(r.product_id),
        variantId: r.variant_id ? String(r.variant_id) : null,
        listingIds: Array.isArray(r.listing_ids) ? r.listing_ids.map(String) : [],
        count: Number(r.cnt)
      })),
      ...dupStoreRes.rows.map((r) => ({
        sourceType: 'STORE_SPECIFIC' as const,
        merchantId: String(r.merchant_id),
        productId: String(r.product_id),
        variantId: r.variant_id ? String(r.variant_id) : null,
        listingIds: Array.isArray(r.listing_ids) ? r.listing_ids.map(String) : [],
        count: Number(r.cnt)
      }))
    ];

    if (conflicts.length > 0) {
      throw new CatalogueListingDuplicateError(conflicts);
    }

    await client.query(sql);

    const activeRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM store_product_listings WHERE status = 'ACTIVE'`
    );
    return {
      applied: true,
      activeListingsChecked: Number(activeRes.rows[0]?.cnt ?? 0)
    };
  });
}
