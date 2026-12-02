import fs from 'fs';
import path from 'path';
import { StrictPgPool, withPgTransaction } from '../postgres';

export const PHASE212B_KYC_VERIFIED_MIGRATION_SQL_PATH = path.resolve(
  __dirname,
  '..', '..', '..', '..', '..',
  'packages', 'database-schemas', 'merchant-db', 'migrations',
  '018_phase212b_kyc_verified_backfill.sql'
);

export interface Phase212bKycVerifiedMigrationResult {
  applied: true;
  backfilledMerchantsCount: number;
}

export function loadPhase212bKycVerifiedMigrationSql(): string {
  return fs.readFileSync(PHASE212B_KYC_VERIFIED_MIGRATION_SQL_PATH, 'utf8');
}

/**
 * Applies Phase 2.12B idempotent backfill (`018_phase212b_kyc_verified_backfill.sql`)
 * ensuring KYC-approved stores have `merchants.is_verified = true` while leaving
 * `merchants.is_open` untouched.
 */
export async function applyPhase212bKycVerifiedMigration(
  pool: StrictPgPool,
  options: { migrationSql?: string } = {}
): Promise<Phase212bKycVerifiedMigrationResult> {
  const sql = options.migrationSql ?? loadPhase212bKycVerifiedMigrationSql();

  return withPgTransaction(pool, async (client) => {
    const prereqRes = await client.query(
      `SELECT to_regclass('public.merchants') AS m,
              to_regclass('public.store_onboarding_profiles') AS sop`
    );
    const prereq = prereqRes.rows[0] || {};
    if (!prereq.m || !prereq.sop) {
      throw new Error(
        'Phase 2.12B KYC backfill migration (018) requires merchants and store_onboarding_profiles tables to exist.'
      );
    }

    const res = await client.query(sql);
    return {
      applied: true,
      backfilledMerchantsCount: Number(res.rowCount ?? 0)
    };
  });
}
