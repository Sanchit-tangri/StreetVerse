import fs from 'fs';
import path from 'path';
import { StrictPgPool } from '../postgres';
import { sanitizeErrorForLog } from '../../utils/infraErrors';

const CUSTOMER_MIGRATION_ADVISORY_LOCK_KEY = 73210008;

const CUSTOMER_MIGRATION_001_PATH = path.resolve(
  __dirname, '..', '..', '..', '..', '..',
  'packages', 'database-schemas', 'customer-db', 'migrations',
  '001_s1_4_c_conversations_messages.sql'
);

const CUSTOMER_MIGRATION_002_PATH = path.resolve(
  __dirname, '..', '..', '..', '..', '..',
  'packages', 'database-schemas', 'customer-db', 'migrations',
  '002_buyer_addresses.sql'
);

const CUSTOMER_MIGRATION_003_PATH = path.resolve(
  __dirname, '..', '..', '..', '..', '..',
  'packages', 'database-schemas', 'customer-db', 'migrations',
  '003_structured_buyer_addresses.sql'
);

export interface CustomerMigrationRunResult {
  applied: true;
  buyerAddressesReady: boolean;
}

/**
 * Executes idempotent Customer DB migrations (001..003) under a session advisory lock.
 */
export async function runCustomerMigrations(
  customerPool: StrictPgPool
): Promise<CustomerMigrationRunResult> {
  const lockClient = await customerPool.connect();
  let lockAcquired = false;
  let checkedOutError: Error | undefined;

  const onClientError = (err: unknown) => {
    const captured = err instanceof Error ? err : new Error(sanitizeErrorForLog(err));
    if (!checkedOutError) checkedOutError = captured;
    console.error(`[PostgreSQL:customerMigrations] Advisory lock error: ${sanitizeErrorForLog(err)}`);
  };

  if (typeof lockClient.on === 'function') {
    lockClient.on('error', onClientError);
  }

  try {
    await lockClient.query(`SELECT pg_advisory_lock($1)`, [CUSTOMER_MIGRATION_ADVISORY_LOCK_KEY]);
    lockAcquired = true;

    const usersCheck = await customerPool.query(`SELECT to_regclass('public.users') AS users_tbl`);
    if (!usersCheck.rows[0]?.users_tbl) {
      throw new Error(
        'Customer DB migration prerequisite missing: base "users" table does not exist. Apply packages/database-schemas/customer-db/schema.sql first.'
      );
    }

    const sql001 = fs.readFileSync(CUSTOMER_MIGRATION_001_PATH, 'utf8');
    const sql002 = fs.readFileSync(CUSTOMER_MIGRATION_002_PATH, 'utf8');
    const sql003 = fs.readFileSync(CUSTOMER_MIGRATION_003_PATH, 'utf8');
    await customerPool.query(sql001);
    await customerPool.query(sql002);
    await customerPool.query(sql003);

    const addrCheck = await customerPool.query(`SELECT to_regclass('public.buyer_addresses') AS addr_tbl`);
    return {
      applied: true,
      buyerAddressesReady: Boolean(addrCheck.rows[0]?.addr_tbl)
    };
  } finally {
    if (lockAcquired && !checkedOutError) {
      await lockClient.query(`SELECT pg_advisory_unlock($1)`, [CUSTOMER_MIGRATION_ADVISORY_LOCK_KEY]).catch(() => {});
    }
    if (typeof lockClient.off === 'function') {
      lockClient.off('error', onClientError);
    } else if (typeof (lockClient as any).removeListener === 'function') {
      (lockClient as any).removeListener('error', onClientError);
    }
    lockClient.release(checkedOutError);
  }
}
