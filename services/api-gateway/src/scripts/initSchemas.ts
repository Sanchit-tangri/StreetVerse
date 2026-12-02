import fs from 'fs';
import path from 'path';
import { loadGatewayEnvFiles, validateNodeEnv, ValidNodeEnv } from '../config/env';
import { runMerchantMigrations, MerchantMigrationRunResult } from '../db/migrations';
import { runCustomerMigrations, CustomerMigrationRunResult } from '../db/migrations/customerMigrations';
import { createStrictPgPool, StrictPgPool } from '../db/postgres';
import { sanitizeErrorForLog } from '../utils/infraErrors';

const DEFAULT_DEV_CUSTOMER_DB_URL = 'postgresql://postgres:postgres@localhost:5433/streetverse_customer_db';
const DEFAULT_DEV_MERCHANT_DB_URL = 'postgresql://postgres:postgres@localhost:5434/streetverse_merchant_db';

export const CUSTOMER_SCHEMA_SQL_PATH = path.resolve(
  __dirname,
  '..',
  '..',
  '..',
  '..',
  'packages',
  'database-schemas',
  'customer-db',
  'schema.sql'
);

export const MERCHANT_SCHEMA_SQL_PATH = path.resolve(
  __dirname,
  '..',
  '..',
  '..',
  '..',
  'packages',
  'database-schemas',
  'merchant-db',
  'schema.sql'
);

export interface SchemaInitConfig {
  nodeEnv: ValidNodeEnv;
  customerDbUrl: string;
  merchantDbUrl: string;
}

export interface InitProductionSchemasOptions {
  env?: NodeJS.ProcessEnv;
  customerPool?: StrictPgPool;
  merchantPool?: StrictPgPool;
  customerSchemaSql?: string;
  merchantSchemaSql?: string;
  skipEnvLoad?: boolean;
}

export interface InitProductionSchemasResult {
  customerSchemaApplied: boolean;
  customerMigrations: CustomerMigrationRunResult;
  merchantBaseSchemaApplied: boolean;
  merchantMigrations: MerchantMigrationRunResult;
}

function isUnconfiguredPlaceholder(raw: string): boolean {
  const trimmed = raw.trim();
  return !trimmed || /^(YOUR_|CHANGE_ME|REPLACE_WITH|EXAMPLE_|TODO_|<.*>)/i.test(trimmed);
}

/**
 * Resolves Customer and Merchant DB connection URLs safely without printing secrets.
 * In production/staging, both URLs must be explicitly configured.
 */
export function resolveSchemaInitConfig(env: NodeJS.ProcessEnv = process.env): SchemaInitConfig {
  const nodeEnv = validateNodeEnv(env.NODE_ENV);
  const isProdLike = nodeEnv === 'production' || nodeEnv === 'staging';

  const rawCustomerUrl = (env.CUSTOMER_DB_URL ?? '').trim();
  const rawMerchantUrl = (env.MERCHANT_DB_URL ?? '').trim();

  if (isProdLike) {
    if (isUnconfiguredPlaceholder(rawCustomerUrl)) {
      throw new Error(`Configuration error: CUSTOMER_DB_URL must be configured when NODE_ENV=${nodeEnv}.`);
    }
    if (isUnconfiguredPlaceholder(rawMerchantUrl)) {
      throw new Error(`Configuration error: MERCHANT_DB_URL must be configured when NODE_ENV=${nodeEnv}.`);
    }
  }

  return {
    nodeEnv,
    customerDbUrl: rawCustomerUrl || DEFAULT_DEV_CUSTOMER_DB_URL,
    merchantDbUrl: rawMerchantUrl || DEFAULT_DEV_MERCHANT_DB_URL
  };
}

/**
 * Safely initializes Customer DB and Merchant DB schemas without creating or
 * overwriting any user, merchant, seller, or demo account rows.
 */
export async function initProductionSchemas(
  options: InitProductionSchemasOptions = {}
): Promise<InitProductionSchemasResult> {
  if (!options.skipEnvLoad && !options.env) {
    loadGatewayEnvFiles();
  }

  const config =
    options.customerPool && options.merchantPool
      ? {
          nodeEnv: validateNodeEnv((options.env ?? process.env).NODE_ENV),
          customerDbUrl: 'injected-pool',
          merchantDbUrl: 'injected-pool'
        }
      : resolveSchemaInitConfig(options.env ?? process.env);

  const ownsCustomerPool = !options.customerPool;
  const ownsMerchantPool = !options.merchantPool;

  const customerPool = options.customerPool ?? createStrictPgPool(config.customerDbUrl, 'customer');
  const merchantPool = options.merchantPool ?? createStrictPgPool(config.merchantDbUrl, 'merchant');

  try {
    const customerSql =
      options.customerSchemaSql ?? fs.readFileSync(CUSTOMER_SCHEMA_SQL_PATH, 'utf8');
    console.log(`[StreetVerse Schema Init] Applying Customer DB schema (env=${config.nodeEnv})...`);
    await customerPool.query(customerSql);
    const customerMigrations = await runCustomerMigrations(customerPool);
    console.log('[StreetVerse Schema Init] Customer DB schema and migrations verified.');

    const baseCheck = await merchantPool.query(`SELECT to_regclass('public.merchants') AS merchants_tbl`);
    const hasMerchantsTable = Boolean(baseCheck.rows[0]?.merchants_tbl);

    let merchantBaseSchemaApplied = false;
    if (!hasMerchantsTable) {
      const merchantSql =
        options.merchantSchemaSql ?? fs.readFileSync(MERCHANT_SCHEMA_SQL_PATH, 'utf8');
      console.log('[StreetVerse Schema Init] Applying fresh Merchant DB base schema...');
      await merchantPool.query(merchantSql);
      merchantBaseSchemaApplied = true;
      console.log('[StreetVerse Schema Init] Merchant DB base schema applied.');
    } else {
      console.log('[StreetVerse Schema Init] Merchant DB base tables already present; skipping base DDL.');
    }

    console.log('[StreetVerse Schema Init] Running idempotent Merchant DB migrations (001-014)...');
    const merchantMigrations = await runMerchantMigrations(merchantPool);
    console.log(
      `[StreetVerse Schema Init] Schema initialization complete (eventTypes=${merchantMigrations.notificationConstraints.eventTypesCount}).`
    );

    return {
      customerSchemaApplied: true,
      customerMigrations,
      merchantBaseSchemaApplied,
      merchantMigrations
    };
  } finally {
    if (ownsCustomerPool) {
      await customerPool.end().catch(() => {});
    }
    if (ownsMerchantPool) {
      await merchantPool.end().catch(() => {});
    }
  }
}

if (require.main === module) {
  initProductionSchemas()
    .then(() => {
      process.exit(0);
    })
    .catch((err) => {
      console.error(`[StreetVerse Schema Init] Fatal error: ${sanitizeErrorForLog(err)}`);
      process.exit(1);
    });
}
