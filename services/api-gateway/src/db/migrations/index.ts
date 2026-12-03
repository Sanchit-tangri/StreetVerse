import { StrictPgPool } from '../postgres';
import { sanitizeErrorForLog } from '../../utils/infraErrors';
import {
  migrateAndBackfillSellerIdentities,
  SellerIdentityMigrationResult
} from './s14aSellerIdentityMigration';
import { applyMoaMigration, OnboardingMigrationResult } from './moaOnboardingMigration';
import { applyMob1Migration, Mob1MigrationResult } from './mob1AdminMigration';
import { applyMob2Migration, Mob2MigrationResult } from './mob2ReviewMigration';
import { applyMob3Migration, Mob3MigrationResult } from './mob3ComplianceMigration';
import { applyMob4Migration, Mob4MigrationResult } from './mob4NotificationMigration';
import {
  applyGroceryCatalogueMigration,
  GroceryCatalogueMigrationResult
} from './groceryCatalogueMigration';
import {
  applyCatalogueListingUniquenessMigration,
  CatalogueListingUniquenessMigrationResult
} from './catalogueListingUniquenessMigration';
import {
  applySpatialDiscoveryMigration,
  SpatialDiscoveryMigrationResult
} from './spatialDiscoveryMigration';
import { applyInventoryMigration, InventoryMigrationResult } from './inventoryMigration';
import { applyCartOrdersMigration, CartOrdersMigrationResult } from './cartOrdersMigration';
import { applySubscriptionsMigration, SubscriptionsMigrationResult } from './subscriptionsMigration';
import { applyOrderPaymentsMigration, OrderPaymentsMigrationResult } from './orderPaymentsMigration';
import {
  applyDeliverySimulationsMigration,
  DeliverySimulationsMigrationResult
} from './deliverySimulationMigration';
import {
  applyRouteLedgerMigration,
  RouteLedgerMigrationResult
} from './routeLedgerMigration';
import {
  applyPhase211FulfilmentMigration,
  Phase211FulfilmentMigrationResult
} from './phase211FulfilmentMigration';
import {
  applyPhase212DemoPaymentMigration,
  Phase212DemoPaymentMigrationResult
} from './phase212DemoPaymentMigration';
import {
  applyPhase212bKycVerifiedMigration,
  Phase212bKycVerifiedMigrationResult
} from './phase212bKycVerifiedMigration';
import {
  applyPhase214DemoAndCatalogueMigration,
  Phase214DemoAndCatalogueMigrationResult
} from './phase214DemoAndCatalogueMigration';
import {
  ensureAuthoritativeNotificationConstraints,
  NotificationConstraintSyncResult
} from './notificationConstraints';

// Fixed advisory lock key dedicated to serializing Merchant DB schema migrations across concurrent startups.
const MERCHANT_MIGRATION_ADVISORY_LOCK_KEY = 73210007;

export interface MerchantMigrationRunOptions {
  catalogueMigrationSql?: string;
  catalogueListingUniquenessSql?: string;
  spatialDiscoverySql?: string;
  inventorySql?: string;
  cartOrdersSql?: string;
  subscriptionsSql?: string;
  orderPaymentsSql?: string;
  deliverySimulationsSql?: string;
  routeLedgerSql?: string;
  phase211FulfilmentSql?: string;
  phase212DemoPaymentSql?: string;
  phase212bKycVerifiedSql?: string;
  phase214DemoAndCatalogueSql?: string;
}

export interface MerchantMigrationRunResult {
  s14a: SellerIdentityMigrationResult;
  moa: OnboardingMigrationResult;
  mob1: Mob1MigrationResult;
  mob2: Mob2MigrationResult;
  mob3: Mob3MigrationResult;
  mob4: Mob4MigrationResult;
  catalogue007: GroceryCatalogueMigrationResult;
  catalogue008: CatalogueListingUniquenessMigrationResult;
  spatial009: SpatialDiscoveryMigrationResult;
  inventory010: InventoryMigrationResult;
  cartOrders011: CartOrdersMigrationResult;
  subscriptions012: SubscriptionsMigrationResult;
  orderPayments013: OrderPaymentsMigrationResult;
  deliverySimulations014: DeliverySimulationsMigrationResult;
  routeLedger015: RouteLedgerMigrationResult;
  phase211Fulfilment016: Phase211FulfilmentMigrationResult;
  phase212DemoPayment017: Phase212DemoPaymentMigrationResult;
  phase212bKycVerified018: Phase212bKycVerifiedMigrationResult;
  phase214DemoCatalogue019: Phase214DemoAndCatalogueMigrationResult;
  notificationConstraints: NotificationConstraintSyncResult;
}

/**
 * Executes all Merchant DB migrations (001 through 014) in strict dependency order
 * under a PostgreSQL session advisory lock using each migration's transactional,
 * idempotent runner and prerequisite checks, then reconciles notification constraints
 * monotonically against the authoritative event/role/status registry.
 * Never silently swallows errors; any failure stops immediately and preserves rollback semantics.
 */
export async function runMerchantMigrations(
  merchantPool: StrictPgPool,
  options: MerchantMigrationRunOptions = {}
): Promise<MerchantMigrationRunResult> {
  const lockClient = await merchantPool.connect();
  let lockAcquired = false;
  let checkedOutError: Error | undefined;

  const onClientError = (err: unknown) => {
    const captured = err instanceof Error ? err : new Error(sanitizeErrorForLog(err));
    if (!checkedOutError) {
      checkedOutError = captured;
    }
    console.error(`[PostgreSQL:migrations] Advisory lock client error: ${sanitizeErrorForLog(err)}`);
  };

  if (typeof lockClient.on === 'function') {
    lockClient.on('error', onClientError);
  }

  try {
    await lockClient.query(`SELECT pg_advisory_lock($1)`, [MERCHANT_MIGRATION_ADVISORY_LOCK_KEY]);
    lockAcquired = true;

    const baseCheck = await merchantPool.query(`SELECT to_regclass('public.merchants') AS merchants_tbl`);
    if (!baseCheck.rows[0]?.merchants_tbl) {
      throw new Error(
        'Merchant DB migration prerequisite missing: base "merchants" table does not exist. Apply packages/database-schemas/merchant-db/schema.sql first.'
      );
    }

    const s14a = await migrateAndBackfillSellerIdentities(merchantPool);
    const moa = await applyMoaMigration(merchantPool);
    const mob1 = await applyMob1Migration(merchantPool);
    const mob2 = await applyMob2Migration(merchantPool);
    const mob3 = await applyMob3Migration(merchantPool);
    const mob4 = await applyMob4Migration(merchantPool);
    const catalogue007 = await applyGroceryCatalogueMigration(merchantPool, {
      migrationSql: options.catalogueMigrationSql
    });
    const catalogue008 = await applyCatalogueListingUniquenessMigration(merchantPool, {
      migrationSql: options.catalogueListingUniquenessSql
    });
    const spatial009 = await applySpatialDiscoveryMigration(merchantPool, {
      migrationSql: options.spatialDiscoverySql
    });
    const inventory010 = await applyInventoryMigration(merchantPool, {
      migrationSql: options.inventorySql
    });
    const cartOrders011 = await applyCartOrdersMigration(merchantPool, {
      migrationSql: options.cartOrdersSql
    });
    const subscriptions012 = await applySubscriptionsMigration(merchantPool, {
      migrationSql: options.subscriptionsSql
    });
    const orderPayments013 = await applyOrderPaymentsMigration(merchantPool, {
      migrationSql: options.orderPaymentsSql
    });
    const deliverySimulations014 = await applyDeliverySimulationsMigration(merchantPool, {
      migrationSql: options.deliverySimulationsSql
    });
    const routeLedger015 = await applyRouteLedgerMigration(merchantPool, {
      migrationSql: options.routeLedgerSql
    });
    const phase211Fulfilment016 = await applyPhase211FulfilmentMigration(merchantPool, {
      migrationSql: options.phase211FulfilmentSql
    });
    const phase212DemoPayment017 = await applyPhase212DemoPaymentMigration(merchantPool, {
      migrationSql: options.phase212DemoPaymentSql
    });
    const phase212bKycVerified018 = await applyPhase212bKycVerifiedMigration(merchantPool, {
      migrationSql: options.phase212bKycVerifiedSql
    });
    const phase214DemoCatalogue019 = await applyPhase214DemoAndCatalogueMigration(merchantPool, {
      migrationSql: options.phase214DemoAndCatalogueSql
    });
    const notificationConstraints = await ensureAuthoritativeNotificationConstraints(merchantPool);

    return {
      s14a,
      moa,
      mob1,
      mob2,
      mob3,
      mob4,
      catalogue007,
      catalogue008,
      spatial009,
      inventory010,
      cartOrders011,
      subscriptions012,
      orderPayments013,
      deliverySimulations014,
      routeLedger015,
      phase211Fulfilment016,
      phase212DemoPayment017,
      phase212bKycVerified018,
      phase214DemoCatalogue019,
      notificationConstraints
    };
  } finally {
    if (lockAcquired && !checkedOutError) {
      await lockClient.query(`SELECT pg_advisory_unlock($1)`, [MERCHANT_MIGRATION_ADVISORY_LOCK_KEY]).catch(() => {});
    }
    if (typeof lockClient.off === 'function') {
      lockClient.off('error', onClientError);
    } else if (typeof lockClient.removeListener === 'function') {
      lockClient.removeListener('error', onClientError);
    }
    lockClient.release(checkedOutError);
  }
}
