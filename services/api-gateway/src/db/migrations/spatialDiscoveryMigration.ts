import fs from 'fs';
import path from 'path';
import { StrictPgPool, withPgTransaction } from '../postgres';

export const SPATIAL_DISCOVERY_MIGRATION_SQL_PATH = path.resolve(
  __dirname,
  '..', '..', '..', '..', '..',
  'packages', 'database-schemas', 'merchant-db', 'migrations',
  '009_spatial_discovery_index.sql'
);

export interface SpatialDiscoveryMigrationResult {
  applied: true;
  earthDistanceReady: boolean;
}

export function loadSpatialDiscoveryMigrationSql(): string {
  return fs.readFileSync(SPATIAL_DISCOVERY_MIGRATION_SQL_PATH, 'utf8');
}

/**
 * Applies Phase 2.1C spatial indexing migration (`009_spatial_discovery_index.sql`)
 * atomically inside Merchant DB.
 */
export async function applySpatialDiscoveryMigration(
  pool: StrictPgPool,
  options: { migrationSql?: string } = {}
): Promise<SpatialDiscoveryMigrationResult> {
  const sql = options.migrationSql ?? loadSpatialDiscoveryMigrationSql();

  return withPgTransaction(pool, async (client) => {
    const prereqRes = await client.query(
      `SELECT to_regclass('public.merchants') AS m,
              to_regclass('public.store_onboarding_profiles') AS sop`
    );
    const prereq = prereqRes.rows[0] || {};
    if (!prereq.m || !prereq.sop) {
      throw new Error(
        'Spatial discovery migration (009) requires merchants and store_onboarding_profiles tables to exist.'
      );
    }

    await client.query(sql);

    const checkRes = await client.query(
      `SELECT to_regprocedure('ll_to_earth(double precision,double precision)') IS NOT NULL AS has_earth`
    );

    return {
      applied: true,
      earthDistanceReady: Boolean(checkRes.rows[0]?.has_earth)
    };
  });
}
