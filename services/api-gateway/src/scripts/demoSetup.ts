import crypto from 'crypto';
import path from 'path';
import bcrypt from 'bcryptjs';
import zlib from 'zlib';
import { loadGatewayEnvFiles, validateNodeEnv } from '../config/env';
import { createStrictPgPool, StrictPgClient, StrictPgPool, withPgTransaction } from '../db/postgres';
import { runMerchantMigrations } from '../db/migrations';
import { provisionAdminAccount, validateAdminPasswordStrength } from '../services/adminAuth';
import {
  computeSha256,
  FilesystemKycDocumentStorage,
  KycDocumentStorage
} from '../storage/kycDocumentStorage';

// =========================================================================
// Phase 2.5 — Safe, Idempotent, Opt-In Local Capstone Demo Setup & Reset
//
// Strictly forbidden in NODE_ENV=production.
// Requires explicit --confirm-demo confirmation when invoked via CLI.
// Targets ONLY deterministic demo IDs and @demo.streetverse.local records.
// =========================================================================

export const DEMO_UUIDS = {
  ADMIN_REVIEWER: '11111111-1111-4111-8111-111111111001',
  SELLER_OWNER: '22222222-2222-4222-8222-222222222001',
  PARTNER_OWNER: '22222222-2222-4222-8222-222222222002',
  SELLER_STAFF: '22222222-2222-4222-8222-222222222003',
  BUYER_PRIMARY: '33333333-3333-4333-8333-333333333001',
  STORE_APPROVED_PRIMARY: '44444444-4444-4444-8444-444444444001',
  STORE_PENDING_KYC: '44444444-4444-4444-8444-444444444002',
  STORE_APPROVED_COMPARE: '44444444-4444-4444-8444-444444444003',
  PRODUCT_RICE: '55555555-5555-4555-8555-555555555001',
  PRODUCT_MILK: '55555555-5555-4555-8555-555555555002',
  PRODUCT_OIL: '55555555-5555-4555-8555-555555555003',
  VARIANT_RICE_1KG: '66666666-6666-4666-8666-666666666001',
  VARIANT_RICE_5KG: '66666666-6666-4666-8666-666666666002',
  VARIANT_MILK_1L: '66666666-6666-4666-8666-666666666003',
  STORE_PRODUCT_MASALA: '77777777-7777-4777-8777-777777777001',
  LISTING_FB_RICE_1KG: '88888888-8888-4888-8888-888888888001',
  LISTING_FB_RICE_5KG: '88888888-8888-4888-8888-888888888002',
  LISTING_FB_MILK_1L: '88888888-8888-4888-8888-888888888003',
  LISTING_FB_OIL: '88888888-8888-4888-8888-888888888004',
  LISTING_FB_MASALA: '88888888-8888-4888-8888-888888888005',
  LISTING_UM_RICE_1KG: '88888888-8888-4888-8888-888888888006',
  LISTING_UM_MILK_1L: '88888888-8888-4888-8888-888888888007',
  SUBMISSION_FB_APPROVED: '99999999-9999-4999-8999-999999999001',
  SUBMISSION_SUNRISE_PENDING: '99999999-9999-4999-8999-999999999002',
  SUBMISSION_UM_APPROVED: '99999999-9999-4999-8999-999999999003',
  PROFILE_FB: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa001',
  PROFILE_SUNRISE: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa002',
  PROFILE_UM: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa003'
} as const;

export const DEMO_CREDENTIALS = {
  admin: {
    email: 'admin.demo@demo.streetverse.local',
    fullName: '[DEMO] StreetVerse Admin',
    password: 'DemoAdmin!2026'
  },
  sellerOwner: {
    email: 'owner@demo.streetverse.local',
    phone: '+919000010001',
    password: 'DemoSeller!2026'
  },
  partnerOwner: {
    email: 'partner@demo.streetverse.local',
    phone: '+919000010002',
    password: 'DemoSeller!2026'
  },
  sellerStaff: {
    email: 'staff@demo.streetverse.local',
    phone: '+919000010003',
    password: 'DemoStaff!2026'
  },
  buyer: {
    email: 'buyer@demo.streetverse.local',
    phone: '+919000020001',
    password: 'DemoBuyer!2026',
    fullName: '[DEMO] Asha Patel',
    latitude: 12.9355,
    longitude: 77.6248,
    address: '42, 4th Block Koramangala, Bengaluru 560034'
  }
} as const;

export const DEMO_STORES = {
  freshBasket: {
    id: DEMO_UUIDS.STORE_APPROVED_PRIMARY,
    name: '[DEMO] FreshBasket Kirana',
    category: 'GROCERY',
    address: '14, 80 Feet Road, Koramangala 4th Block, Bengaluru',
    pincode: '560034',
    latitude: 12.9352,
    longitude: 77.6245,
    upiVpa: 'freshbasket.demo@upi'
  },
  sunriseGrocers: {
    id: DEMO_UUIDS.STORE_PENDING_KYC,
    name: '[DEMO] Sunrise Grocers',
    category: 'GROCERY',
    address: '28, 12th Main Road, Indiranagar-Koramangala Link, Bengaluru',
    pincode: '560034',
    latitude: 12.9372,
    longitude: 77.6262,
    upiVpa: 'sunrise.demo@upi'
  },
  urbanMart: {
    id: DEMO_UUIDS.STORE_APPROVED_COMPARE,
    name: '[DEMO] UrbanMart Express',
    category: 'GROCERY',
    address: '91, 1st Cross, Koramangala 5th Block, Bengaluru',
    pincode: '560034',
    latitude: 12.939,
    longitude: 77.628,
    upiVpa: 'urbanmart.demo@upi'
  }
} as const;

export interface DemoSetupCliFlags {
  confirmDemo: boolean;
  reset: boolean;
  reseed: boolean;
}

export interface DemoSetupOptions {
  nodeEnv: string;
  confirmDemo: boolean;
  reset?: boolean;
  reseed?: boolean;
  customerPool: StrictPgPool;
  merchantPool: StrictPgPool;
  kycStorage: KycDocumentStorage;
  runMigrations?: boolean;
}

export interface DemoSetupSummary {
  resetPerformed: boolean;
  seeded: boolean;
  adminEmail: string;
  sellerOwnerEmail: string;
  sellerStaffEmail: string;
  buyerEmail: string;
  stores: {
    freshBasketId: string;
    sunriseGrocersPendingId: string;
    urbanMartCompareId: string;
  };
  productsSeeded: number;
  listingsSeeded: number;
}

export function parseDemoCliFlags(argv: readonly string[]): DemoSetupCliFlags {
  return {
    confirmDemo: argv.includes('--confirm-demo'),
    reset: argv.includes('--reset'),
    reseed: argv.includes('--reseed')
  };
}

export function validateDemoSetupPreconditions(params: {
  nodeEnv: string;
  confirmDemo: boolean;
}): void {
  const normalizedEnv = (params.nodeEnv || '').trim().toLowerCase();
  if (normalizedEnv === 'production') {
    throw new Error(
      'DEMO SETUP BLOCKED: Refusing to seed or reset demo fixtures when NODE_ENV=production.'
    );
  }
  if (!params.confirmDemo) {
    throw new Error(
      'DEMO SETUP ABORTED: Explicit opt-in required. Re-run with --confirm-demo.'
    );
  }
}

// -------------------------------------------------------------------------
// Valid 1x1 PNG & minimal PDF generators for deterministic KYC demo files
// -------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function buildValidTinyPng(r: number, g: number, b: number, label: string): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(2, 0); // width 2px
  ihdrData.writeUInt32BE(2, 4); // height 2px
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // RGB
  ihdrData[10] = 0;
  ihdrData[11] = 0;
  ihdrData[12] = 0;

  // 2x2 RGB rows: each row has 1 filter byte (0) + 2 * 3 RGB bytes = 7 bytes
  const rawRows = Buffer.from([
    0, r, g, b, r, g, b,
    0, r, g, b, r, g, b
  ]);
  const compressed = zlib.deflateSync(rawRows);
  const textData = Buffer.from(`Comment\0${label}`, 'utf8');

  return Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdrData),
    makePngChunk('tEXt', textData),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0))
  ]);
}

function buildMinimalPdf(title: string): Buffer {
  const content = [
    '%PDF-1.4',
    `% StreetVerse Demo KYC Document: ${title}`,
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] >> endobj',
    'xref',
    '0 4',
    '0000000000 65535 f ',
    '0000000010 00000 n ',
    'trailer << /Size 4 /Root 1 0 R >>',
    'startxref',
    '0',
    '%%EOF'
  ].join('\n');
  return Buffer.from(content, 'utf8');
}

const DEMO_STORE_IDS = [
  DEMO_UUIDS.STORE_APPROVED_PRIMARY,
  DEMO_UUIDS.STORE_PENDING_KYC,
  DEMO_UUIDS.STORE_APPROVED_COMPARE
];

const DEMO_SELLER_ACCOUNT_IDS = [
  DEMO_UUIDS.SELLER_OWNER,
  DEMO_UUIDS.PARTNER_OWNER,
  DEMO_UUIDS.SELLER_STAFF
];

const DEMO_BUYER_USER_IDS = [DEMO_UUIDS.BUYER_PRIMARY];

const DEMO_PRODUCT_IDS = [
  DEMO_UUIDS.PRODUCT_RICE,
  DEMO_UUIDS.PRODUCT_MILK,
  DEMO_UUIDS.PRODUCT_OIL
];

const DEMO_VARIANT_IDS = [
  DEMO_UUIDS.VARIANT_RICE_1KG,
  DEMO_UUIDS.VARIANT_RICE_5KG,
  DEMO_UUIDS.VARIANT_MILK_1L
];

export async function resetDemoData(params: {
  customerPool: StrictPgPool;
  merchantPool: StrictPgPool;
  kycStorage: KycDocumentStorage;
}): Promise<void> {
  const { customerPool, merchantPool, kycStorage } = params;

  // Fetch stored KYC file keys before deleting DB rows so disk files are also cleaned
  const docRes = await merchantPool.query(
    `SELECT storage_key FROM kyc_documents WHERE merchant_id = ANY($1::uuid[])`,
    [DEMO_STORE_IDS]
  );
  const storageKeys = docRes.rows.map((r) => String(r.storage_key));

  await withPgTransaction(merchantPool, async (client: StrictPgClient) => {
    // Scope cleanup solely to deterministic demo rows within a single local non-prod txn
    await client.query(`SET LOCAL session_replication_role = 'replica'`);

    // 1. Delivery simulations & order payments
    await client.query(
      `DELETE FROM delivery_simulation_events
       WHERE delivery_simulation_id IN (
         SELECT id FROM delivery_simulations WHERE store_id = ANY($1::uuid[]) OR buyer_id = ANY($2::uuid[])
       )`,
      [DEMO_STORE_IDS, DEMO_BUYER_USER_IDS]
    );
    await client.query(
      `DELETE FROM delivery_simulations WHERE store_id = ANY($1::uuid[]) OR buyer_id = ANY($2::uuid[])`,
      [DEMO_STORE_IDS, DEMO_BUYER_USER_IDS]
    );
    await client.query(
      `DELETE FROM order_payment_attempts
       WHERE merchant_id = ANY($1::uuid[]) OR buyer_id = ANY($2::uuid[])`,
      [DEMO_STORE_IDS, DEMO_BUYER_USER_IDS]
    );

    // 2. Cart, orders, reservations & buyer notifications
    await client.query(
      `DELETE FROM reservation_events WHERE merchant_id = ANY($1::uuid[])`,
      [DEMO_STORE_IDS]
    );
    await client.query(
      `DELETE FROM order_reservations WHERE merchant_id = ANY($1::uuid[])`,
      [DEMO_STORE_IDS]
    );
    await client.query(
      `DELETE FROM buyer_order_items
       WHERE order_id IN (
         SELECT id FROM buyer_orders WHERE store_id = ANY($1::uuid[]) OR buyer_id = ANY($2::uuid[])
       )`,
      [DEMO_STORE_IDS, DEMO_BUYER_USER_IDS]
    );
    await client.query(
      `DELETE FROM buyer_orders WHERE store_id = ANY($1::uuid[]) OR buyer_id = ANY($2::uuid[])`,
      [DEMO_STORE_IDS, DEMO_BUYER_USER_IDS]
    );
    await client.query(
      `DELETE FROM buyer_cart_items
       WHERE cart_id IN (
         SELECT id FROM buyer_carts WHERE store_id = ANY($1::uuid[]) OR buyer_id = ANY($2::uuid[])
       )`,
      [DEMO_STORE_IDS, DEMO_BUYER_USER_IDS]
    );
    await client.query(
      `DELETE FROM buyer_carts WHERE store_id = ANY($1::uuid[]) OR buyer_id = ANY($2::uuid[])`,
      [DEMO_STORE_IDS, DEMO_BUYER_USER_IDS]
    );
    await client.query(
      `DELETE FROM buyer_notifications WHERE buyer_id = ANY($1::uuid[]) OR merchant_id = ANY($2::uuid[])`,
      [DEMO_BUYER_USER_IDS, DEMO_STORE_IDS]
    );

    // 3. Subscriptions
    await client.query(
      `DELETE FROM subscription_invoices WHERE merchant_id = ANY($1::uuid[])`,
      [DEMO_STORE_IDS]
    );
    await client.query(
      `DELETE FROM store_subscriptions WHERE merchant_id = ANY($1::uuid[])`,
      [DEMO_STORE_IDS]
    );

    // 4. Inventory & catalogue listings
    await client.query(
      `DELETE FROM inventory_stock_movements WHERE merchant_id = ANY($1::uuid[])`,
      [DEMO_STORE_IDS]
    );
    await client.query(
      `DELETE FROM supplier_receipt_items WHERE merchant_id = ANY($1::uuid[])`,
      [DEMO_STORE_IDS]
    );
    await client.query(
      `DELETE FROM supplier_receipts WHERE merchant_id = ANY($1::uuid[])`,
      [DEMO_STORE_IDS]
    );
    await client.query(
      `DELETE FROM store_listing_inventory WHERE merchant_id = ANY($1::uuid[])`,
      [DEMO_STORE_IDS]
    );
    await client.query(
      `DELETE FROM store_product_listings WHERE merchant_id = ANY($1::uuid[])`,
      [DEMO_STORE_IDS]
    );
    await client.query(
      `DELETE FROM store_specific_product_variants
       WHERE store_product_id IN (
         SELECT id FROM store_specific_products WHERE merchant_id = ANY($1::uuid[])
       )`,
      [DEMO_STORE_IDS]
    );
    await client.query(
      `DELETE FROM store_specific_products WHERE merchant_id = ANY($1::uuid[])`,
      [DEMO_STORE_IDS]
    );
    // Clean up global demo products ONLY if no external non-demo listings reference them
    await client.query(
      `DELETE FROM catalogue_product_variants v
       WHERE v.id = ANY($1::uuid[])
         AND NOT EXISTS (SELECT 1 FROM store_product_listings l WHERE l.catalogue_variant_id = v.id)`,
      [DEMO_VARIANT_IDS]
    );
    await client.query(
      `DELETE FROM catalogue_products p
       WHERE p.id = ANY($1::uuid[])
         AND NOT EXISTS (SELECT 1 FROM store_product_listings l WHERE l.catalogue_product_id = p.id)`,
      [DEMO_PRODUCT_IDS]
    );

    // 5. Onboarding, KYC, compliance, notifications & store memberships
    await client.query(
      `DELETE FROM owner_notification_events WHERE merchant_id = ANY($1::uuid[])`,
      [DEMO_STORE_IDS]
    );
    await client.query(
      `DELETE FROM store_compliance_warnings WHERE merchant_id = ANY($1::uuid[])`,
      [DEMO_STORE_IDS]
    );
    await client.query(
      `DELETE FROM store_onboarding_audit_events WHERE merchant_id = ANY($1::uuid[])`,
      [DEMO_STORE_IDS]
    );
    await client.query(
      `DELETE FROM kyc_documents WHERE merchant_id = ANY($1::uuid[])`,
      [DEMO_STORE_IDS]
    );
    await client.query(
      `UPDATE store_onboarding_profiles
       SET current_submission_id = NULL, draft_submission_id = NULL, approved_submission_id = NULL
       WHERE merchant_id = ANY($1::uuid[])`,
      [DEMO_STORE_IDS]
    );
    await client.query(
      `DELETE FROM store_kyc_submissions WHERE merchant_id = ANY($1::uuid[])`,
      [DEMO_STORE_IDS]
    );
    await client.query(
      `DELETE FROM store_onboarding_profiles WHERE merchant_id = ANY($1::uuid[])`,
      [DEMO_STORE_IDS]
    );
    await client.query(
      `DELETE FROM store_memberships WHERE merchant_id = ANY($1::uuid[]) OR seller_account_id = ANY($2::uuid[])`,
      [DEMO_STORE_IDS, DEMO_SELLER_ACCOUNT_IDS]
    );
    await client.query(
      `DELETE FROM merchants WHERE id = ANY($1::uuid[])`,
      [DEMO_STORE_IDS]
    );
    await client.query(
      `DELETE FROM seller_accounts WHERE id = ANY($1::uuid[]) OR LOWER(email) LIKE '%@demo.streetverse.local'`,
      [DEMO_SELLER_ACCOUNT_IDS]
    );
    await client.query(
      `DELETE FROM admin_accounts a
       WHERE LOWER(a.email) = LOWER($1)
         AND NOT EXISTS (SELECT 1 FROM store_kyc_submissions s WHERE s.reviewed_by_admin_id = a.id)
         AND NOT EXISTS (SELECT 1 FROM catalogue_admin_audit_events c WHERE c.admin_id = a.id)
         AND NOT EXISTS (SELECT 1 FROM subscription_admin_audit_events sa WHERE sa.admin_id = a.id)`,
      [DEMO_CREDENTIALS.admin.email]
    );
  });

  await withPgTransaction(customerPool, async (client: StrictPgClient) => {
    await client.query(
      `DELETE FROM messages
       WHERE conversation_id IN (
         SELECT id FROM conversations WHERE buyer_user_id = ANY($1::uuid[]) OR merchant_id = ANY($2::uuid[])
       )`,
      [DEMO_BUYER_USER_IDS, DEMO_STORE_IDS]
    );
    await client.query(
      `DELETE FROM conversations WHERE buyer_user_id = ANY($1::uuid[]) OR merchant_id = ANY($2::uuid[])`,
      [DEMO_BUYER_USER_IDS, DEMO_STORE_IDS]
    );
    await client.query(
      `DELETE FROM orders WHERE user_id = ANY($1::uuid[]) OR merchant_id = ANY($2::uuid[])`,
      [DEMO_BUYER_USER_IDS, DEMO_STORE_IDS]
    );
    await client.query(
      `DELETE FROM users WHERE id = ANY($1::uuid[]) OR LOWER(email) = LOWER($2)`,
      [DEMO_BUYER_USER_IDS, DEMO_CREDENTIALS.buyer.email]
    );
  });

  for (const key of storageKeys) {
    try {
      await kycStorage.delete(key);
    } catch {
      // Best-effort file cleanup for demo files
    }
  }
}

async function seedSubmittedKycBundle(params: {
  client: StrictPgClient;
  kycStorage: KycDocumentStorage;
  createdStorageKeys?: string[];
  merchantId: string;
  submissionId: string;
  profileId: string;
  sellerAccountId: string;
  sellerEmail: string;
  sellerPhone: string;
  businessName: string;
  category: string;
  address: string;
  pincode: string;
  latitude: number;
  longitude: number;
  targetStatus: 'SUBMITTED' | 'APPROVED';
  adminId: string;
}): Promise<void> {
  const { client, kycStorage } = params;

  const existingSub = await client.query(
    `SELECT id, status FROM store_kyc_submissions WHERE id = $1`,
    [params.submissionId]
  );

  // Upsert onboarding profile first (with nullable submission refs until submission is created)
  await client.query(
    `INSERT INTO store_onboarding_profiles (
       id, merchant_id, business_name, category, business_type,
       business_type_confirmed, fixed_premises_confirmed, premises_ownership_type,
       address, pincode, latitude, longitude, gps_captured_at, gps_accuracy_meters, status
     ) VALUES ($1, $2, $3, $4, 'FIXED_SHOP', true, true, 'RENTED', $5, $6, $7, $8, CURRENT_TIMESTAMP, 12.5, 'DRAFT')
     ON CONFLICT (merchant_id) DO NOTHING`,
    [
      params.profileId,
      params.merchantId,
      params.businessName,
      params.category,
      params.address,
      params.pincode,
      params.latitude,
      params.longitude
    ]
  );

  if (existingSub.rows.length > 0) {
    return;
  }

  const reqRes = await client.query(
    `SELECT requirement_key, category, is_mandatory, document_type, label, effective_version
     FROM kyc_document_requirements
     WHERE is_active = true AND (category IS NULL OR category = $1)
     ORDER BY sort_order ASC, requirement_key ASC`,
    [params.category]
  );
  const requirements = reqRes.rows;
  const maxVersion = requirements.reduce(
    (max: number, r: any) => Math.max(max, Number(r.effective_version ?? 1)),
    1
  );

  await client.query(
    `INSERT INTO store_kyc_submissions (
       id, merchant_id, submission_version, status,
       submitted_by_seller_account_id, business_name_snapshot, category_snapshot,
       business_type_snapshot, fixed_premises_confirmed_snapshot,
       address_snapshot, pincode_snapshot, latitude_snapshot, longitude_snapshot,
       gps_captured_at_snapshot, gps_accuracy_meters_snapshot,
       submitted_requirements_version, requirements_snapshot, seller_contact_snapshot, is_reverification
     ) VALUES (
       $1, $2, 1, 'DRAFT',
       $3, $4, $5,
       'FIXED_SHOP', true,
       $6, $7, $8, $9,
       CURRENT_TIMESTAMP, 12.5,
       $10, $11::jsonb, $12::jsonb, false
     )`,
    [
      params.submissionId,
      params.merchantId,
      params.sellerAccountId,
      params.businessName,
      params.category,
      params.address,
      params.pincode,
      params.latitude,
      params.longitude,
      maxVersion,
      JSON.stringify(
        requirements.map((r) => ({
          requirementKey: String(r.requirement_key),
          documentType: String(r.document_type),
          isMandatory: Boolean(r.is_mandatory),
          effectiveVersion: Number(r.effective_version ?? 1)
        }))
      ),
      JSON.stringify({
        sellerAccountId: params.sellerAccountId,
        email: params.sellerEmail,
        phone: params.sellerPhone,
        isEmailVerified: true
      })
    ]
  );

  // Build documents satisfying all mandatory requirement keys + >=2 storefront photos + >=1 premises proof
  type DocSpec = {
    requirementKey: string;
    documentType: string;
    isStorefrontPhoto: boolean;
    isPremisesProof: boolean;
    mimeType: 'image/png' | 'application/pdf';
    filename: string;
    buffer: Buffer;
  };
  const specs: DocSpec[] = [];
  const addedReqKeys = new Set<string>();

  // First honor DB requirement rows so any active mandatory key is covered
  let colorIdx = 0;
  for (const r of requirements) {
    const key = String(r.requirement_key);
    const docType = String(r.document_type);
    const upperKey = key.toUpperCase();
    const isPhoto = upperKey.includes('PHOTO') || upperKey.includes('STOREFRONT');
    const isPremises = upperKey.includes('PREMISES') || upperKey.includes('RENT') || upperKey.includes('LEASE') || upperKey.includes('UTILITY');
    if (Boolean(r.is_mandatory) || isPhoto || isPremises) {
      colorIdx += 1;
      const mimeType: 'image/png' | 'application/pdf' = isPhoto ? 'image/png' : 'application/pdf';
      const buffer =
        mimeType === 'image/png'
          ? buildValidTinyPng(20 + colorIdx * 30, 140, 80 + colorIdx * 20, `${params.submissionId}-${key}`)
          : buildMinimalPdf(`${params.businessName} - ${key} (${params.submissionId})`);
      specs.push({
        requirementKey: key,
        documentType: docType,
        isStorefrontPhoto: isPhoto,
        isPremisesProof: isPremises,
        mimeType,
        filename: isPhoto ? `${key.toLowerCase()}.png` : `${key.toLowerCase()}.pdf`,
        buffer
      });
      addedReqKeys.add(upperKey);
    }
  }

  // Ensure >=2 storefront photos even if seeded requirement rows only had 1 photo requirement
  let storefrontCount = specs.filter((s) => s.isStorefrontPhoto).length;
  while (storefrontCount < 2) {
    storefrontCount += 1;
    const key = storefrontCount === 1 ? 'STOREFRONT_EXTERIOR_PHOTO' : 'STOREFRONT_INTERIOR_PHOTO';
    const finalKey = addedReqKeys.has(key) ? `${key}_${storefrontCount}` : key;
    addedReqKeys.add(finalKey);
    specs.push({
      requirementKey: finalKey,
      documentType: 'STOREFRONT_PHOTO',
      isStorefrontPhoto: true,
      isPremisesProof: false,
      mimeType: 'image/png',
      filename: `storefront-${storefrontCount}.png`,
      buffer: buildValidTinyPng(34 * storefrontCount, 197, 94, `${params.submissionId}-photo-${storefrontCount}`)
    });
  }

  // Ensure >=1 premises proof
  if (specs.filter((s) => s.isPremisesProof).length < 1) {
    const key = 'PREMISES_OCCUPANCY_PROOF';
    specs.push({
      requirementKey: key,
      documentType: 'PREMISES_PROOF',
      isStorefrontPhoto: false,
      isPremisesProof: true,
      mimeType: 'application/pdf',
      filename: 'premises-lease-demo.pdf',
      buffer: buildMinimalPdf(`${params.businessName} - Premises Proof (${params.submissionId})`)
    });
  }

  for (const doc of specs) {
    const stored = await kycStorage.store({
      buffer: doc.buffer,
      mimeType: doc.mimeType,
      originalFilename: doc.filename
    });
    params.createdStorageKeys?.push(stored.storageKey);
    const sha = stored.sha256 || computeSha256(doc.buffer);
    await client.query(
      `INSERT INTO kyc_documents (
         submission_id, merchant_id, requirement_key, document_type,
         original_filename_sanitized, storage_key, mime_type, file_size_bytes, sha256_checksum,
         uploaded_by_seller_account_id, is_storefront_photo, is_premises_proof
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        params.submissionId,
        params.merchantId,
        doc.requirementKey,
        doc.documentType,
        stored.originalFilenameSanitized,
        stored.storageKey,
        stored.mimeType,
        stored.fileSizeBytes,
        sha,
        params.sellerAccountId,
        doc.isStorefrontPhoto,
        doc.isPremisesProof
      ]
    );
  }

  // Transition DRAFT -> SUBMITTED (trigger-compliant)
  await client.query(
    `UPDATE store_kyc_submissions
     SET status = 'SUBMITTED', submitted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
     WHERE id = $1 AND status = 'DRAFT'`,
    [params.submissionId]
  );

  if (params.targetStatus === 'SUBMITTED') {
    await client.query(
      `UPDATE store_onboarding_profiles
       SET status = 'SUBMITTED', current_submission_id = $1, draft_submission_id = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE merchant_id = $2`,
      [params.submissionId, params.merchantId]
    );
    await client.query(
      `INSERT INTO store_onboarding_audit_events (merchant_id, actor_type, actor_id, event_type, event_metadata)
       VALUES ($1, 'SELLER', $2, 'SUBMISSION_SUBMITTED', json_build_object('source', 'demoSetup', 'submissionId', $3::text)::jsonb)`,
      [params.merchantId, params.sellerAccountId, params.submissionId]
    );
  } else {
    const checklist = {
      sellerIdentityReviewed: true,
      businessNameAndCategoryConfirmed: true,
      fixedPhysicalShopConfirmed: true,
      gpsLocationChecked: true,
      storefrontPhotosInspected: true,
      premisesEvidenceChecked: true,
      categoryDocumentsChecked: true,
      informationConsistent: true,
      noUnresolvedDiscrepancy: true,
      confirmedRequirementKeys: requirements
        .filter((r) => Boolean(r.is_mandatory))
        .map((r) => String(r.requirement_key).toUpperCase())
    };
    await client.query(
      `UPDATE store_kyc_submissions
       SET status = 'UNDER_REVIEW',
           reviewed_by_admin_id = $1,
           review_started_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2 AND status = 'SUBMITTED'`,
      [params.adminId, params.submissionId]
    );
    await client.query(
      `UPDATE store_kyc_submissions
       SET status = 'APPROVED',
           reviewed_at = CURRENT_TIMESTAMP,
           review_checklist = $1::jsonb,
           review_notes = 'Demo approved grocery storefront.',
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2 AND status = 'UNDER_REVIEW'`,
      [JSON.stringify(checklist), params.submissionId]
    );
    await client.query(
      `UPDATE store_onboarding_profiles
       SET status = 'APPROVED',
           current_submission_id = $1,
           approved_submission_id = $1,
           draft_submission_id = NULL,
           approved_address = $2,
           approved_pincode = $3,
           approved_latitude = $4,
           approved_longitude = $5,
           approved_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE merchant_id = $6`,
      [
        params.submissionId,
        params.address,
        params.pincode,
        params.latitude,
        params.longitude,
        params.merchantId
      ]
    );
    await client.query(
      `INSERT INTO store_onboarding_audit_events (merchant_id, actor_type, actor_id, event_type, event_metadata)
       VALUES ($1, 'ADMIN', $2, 'SUBMISSION_APPROVED', json_build_object('source', 'demoSetup', 'submissionId', $3::text)::jsonb)`,
      [params.merchantId, params.adminId, params.submissionId]
    );
  }
}

export async function runDemoSetup(options: DemoSetupOptions): Promise<DemoSetupSummary> {
  validateDemoSetupPreconditions({
    nodeEnv: options.nodeEnv,
    confirmDemo: options.confirmDemo
  });

  const { customerPool, merchantPool, kycStorage } = options;

  // Verify base Customer DB schema exists before seeding or resetting
  const custSchemaCheck = await customerPool.query(
    `SELECT to_regclass('public.users') AS users_tbl`
  );
  if (!custSchemaCheck.rows[0]?.users_tbl) {
    throw new Error(
      'Customer DB schema is not initialized (missing "users" table). Apply packages/database-schemas/customer-db/schema.sql first.'
    );
  }

  // Verify base Merchant DB schema exists before running incremental migrations
  const merchSchemaCheck = await merchantPool.query(
    `SELECT to_regclass('public.merchants') AS merchants_tbl`
  );
  if (!merchSchemaCheck.rows[0]?.merchants_tbl) {
    throw new Error(
      'Merchant DB schema is not initialized (missing "merchants" table). Apply packages/database-schemas/merchant-db/schema.sql first.'
    );
  }

  if (options.runMigrations !== false) {
    await runMerchantMigrations(merchantPool);
  }

  let resetPerformed = false;
  if (options.reset) {
    await resetDemoData({ customerPool, merchantPool, kycStorage });
    resetPerformed = true;
    if (!options.reseed) {
      return {
        resetPerformed: true,
        seeded: false,
        adminEmail: DEMO_CREDENTIALS.admin.email,
        sellerOwnerEmail: DEMO_CREDENTIALS.sellerOwner.email,
        sellerStaffEmail: DEMO_CREDENTIALS.sellerStaff.email,
        buyerEmail: DEMO_CREDENTIALS.buyer.email,
        stores: {
          freshBasketId: DEMO_STORES.freshBasket.id,
          sunriseGrocersPendingId: DEMO_STORES.sunriseGrocers.id,
          urbanMartCompareId: DEMO_STORES.urbanMart.id
        },
        productsSeeded: 0,
        listingsSeeded: 0
      };
    }
  }

  // 1. Validate Admin password policy & track pre-existing state for atomic rollback on failure
  const pwCheck = validateAdminPasswordStrength(DEMO_CREDENTIALS.admin.password);
  if (!pwCheck.ok) {
    throw new Error(`Demo Admin password validation failed: ${pwCheck.error}`);
  }
  const existingAdmin = await merchantPool.query(
    `SELECT id FROM admin_accounts WHERE LOWER(email) = LOWER($1)`,
    [DEMO_CREDENTIALS.admin.email]
  );
  const existingMerchantSeed = await merchantPool.query(
    `SELECT 1 FROM merchants WHERE id = $1`,
    [DEMO_STORES.freshBasket.id]
  );
  const existingBuyerSeed = await customerPool.query(
    `SELECT 1 FROM users WHERE id = $1`,
    [DEMO_UUIDS.BUYER_PRIMARY]
  );

  const createdStorageKeys: string[] = [];
  let createdAdminId: string | null = null;
  const freshInstallRun =
    existingMerchantSeed.rows.length === 0 && existingBuyerSeed.rows.length === 0;

  let adminId: string;
  if (existingAdmin.rows.length > 0) {
    adminId = String(existingAdmin.rows[0].id);
  } else {
    const provRes = await provisionAdminAccount(merchantPool, {
      email: DEMO_CREDENTIALS.admin.email,
      fullName: DEMO_CREDENTIALS.admin.fullName,
      password: DEMO_CREDENTIALS.admin.password
    });
    if (!provRes.ok) {
      throw new Error(`Failed to provision Demo Admin: ${provRes.error}`);
    }
    adminId = provRes.data.id;
    createdAdminId = adminId;
  }

  // Hash demo passwords deterministically once per invocation
  const sellerOwnerHash = await bcrypt.hash(DEMO_CREDENTIALS.sellerOwner.password, 10);
  const partnerOwnerHash = await bcrypt.hash(DEMO_CREDENTIALS.partnerOwner.password, 10);
  const sellerStaffHash = await bcrypt.hash(DEMO_CREDENTIALS.sellerStaff.password, 10);
  const buyerHash = await bcrypt.hash(DEMO_CREDENTIALS.buyer.password, 10);

  try {
    // 2. Seed Merchant DB Seller Accounts, Stores, KYC Profiles, Catalogue & Inventory
    await withPgTransaction(merchantPool, async (client) => {
      // Seller Accounts
      const accounts = [
        {
          id: DEMO_UUIDS.SELLER_OWNER,
        phone: DEMO_CREDENTIALS.sellerOwner.phone,
        email: DEMO_CREDENTIALS.sellerOwner.email,
        hash: sellerOwnerHash
      },
      {
        id: DEMO_UUIDS.PARTNER_OWNER,
        phone: DEMO_CREDENTIALS.partnerOwner.phone,
        email: DEMO_CREDENTIALS.partnerOwner.email,
        hash: partnerOwnerHash
      },
      {
        id: DEMO_UUIDS.SELLER_STAFF,
        phone: DEMO_CREDENTIALS.sellerStaff.phone,
        email: DEMO_CREDENTIALS.sellerStaff.email,
        hash: sellerStaffHash
      }
    ];
    for (const acc of accounts) {
      await client.query(
        `INSERT INTO seller_accounts (id, phone, email, password_hash, is_email_verified, status)
         VALUES ($1, $2, $3, $4, true, 'ACTIVE')
         ON CONFLICT (id) DO UPDATE
         SET email = EXCLUDED.email,
             password_hash = EXCLUDED.password_hash,
             is_email_verified = true,
             status = 'ACTIVE',
             updated_at = CURRENT_TIMESTAMP`,
        [acc.id, acc.phone, acc.email, acc.hash]
      );
    }

    // Stores
    await client.query(
      `INSERT INTO merchants (
         id, business_name, category, owner_phone, owner_email, password_hash,
         is_verified, upi_vpa, address, pincode, latitude, longitude, is_open, rating
       ) VALUES ($1, $2, $3, '+919000010101', 'freshbasket.store@demo.streetverse.local', $4, true, $5, $6, $7, $8, $9, true, 4.8)
       ON CONFLICT (id) DO UPDATE
       SET business_name = EXCLUDED.business_name, is_verified = true, is_open = true`,
      [
        DEMO_STORES.freshBasket.id,
        DEMO_STORES.freshBasket.name,
        DEMO_STORES.freshBasket.category,
        sellerOwnerHash,
        DEMO_STORES.freshBasket.upiVpa,
        DEMO_STORES.freshBasket.address,
        DEMO_STORES.freshBasket.pincode,
        DEMO_STORES.freshBasket.latitude,
        DEMO_STORES.freshBasket.longitude
      ]
    );

    await client.query(
      `INSERT INTO merchants (
         id, business_name, category, owner_phone, owner_email, password_hash,
         is_verified, upi_vpa, address, pincode, latitude, longitude, is_open, rating
       ) VALUES ($1, $2, $3, '+919000010102', 'sunrise.store@demo.streetverse.local', $4, false, $5, $6, $7, $8, $9, false, 5.0)
       ON CONFLICT (id) DO NOTHING`,
      [
        DEMO_STORES.sunriseGrocers.id,
        DEMO_STORES.sunriseGrocers.name,
        DEMO_STORES.sunriseGrocers.category,
        sellerOwnerHash,
        DEMO_STORES.sunriseGrocers.upiVpa,
        DEMO_STORES.sunriseGrocers.address,
        DEMO_STORES.sunriseGrocers.pincode,
        DEMO_STORES.sunriseGrocers.latitude,
        DEMO_STORES.sunriseGrocers.longitude
      ]
    );

    await client.query(
      `INSERT INTO merchants (
         id, business_name, category, owner_phone, owner_email, password_hash,
         is_verified, upi_vpa, address, pincode, latitude, longitude, is_open, rating
       ) VALUES ($1, $2, $3, '+919000010103', 'urbanmart.store@demo.streetverse.local', $4, true, $5, $6, $7, $8, $9, true, 4.6)
       ON CONFLICT (id) DO UPDATE
       SET business_name = EXCLUDED.business_name, is_verified = true, is_open = true`,
      [
        DEMO_STORES.urbanMart.id,
        DEMO_STORES.urbanMart.name,
        DEMO_STORES.urbanMart.category,
        partnerOwnerHash,
        DEMO_STORES.urbanMart.upiVpa,
        DEMO_STORES.urbanMart.address,
        DEMO_STORES.urbanMart.pincode,
        DEMO_STORES.urbanMart.latitude,
        DEMO_STORES.urbanMart.longitude
      ]
    );

    // Store Memberships (Seller Owner owns FreshBasket + Sunrise; Staff belongs ONLY to FreshBasket)
    const memberships = [
      { sellerId: DEMO_UUIDS.SELLER_OWNER, storeId: DEMO_STORES.freshBasket.id, role: 'OWNER' },
      { sellerId: DEMO_UUIDS.SELLER_OWNER, storeId: DEMO_STORES.sunriseGrocers.id, role: 'OWNER' },
      { sellerId: DEMO_UUIDS.PARTNER_OWNER, storeId: DEMO_STORES.urbanMart.id, role: 'OWNER' },
      { sellerId: DEMO_UUIDS.SELLER_STAFF, storeId: DEMO_STORES.freshBasket.id, role: 'STAFF' }
    ];
    for (const m of memberships) {
      await client.query(
        `INSERT INTO store_memberships (seller_account_id, merchant_id, role, status)
         VALUES ($1, $2, $3, 'ACTIVE')
         ON CONFLICT (seller_account_id, merchant_id) DO UPDATE
         SET role = EXCLUDED.role, status = 'ACTIVE', updated_at = CURRENT_TIMESTAMP`,
        [m.sellerId, m.storeId, m.role]
      );
    }

    // KYC Submissions + Profiles
    await seedSubmittedKycBundle({
      client,
      kycStorage,
      createdStorageKeys,
      merchantId: DEMO_STORES.freshBasket.id,
      submissionId: DEMO_UUIDS.SUBMISSION_FB_APPROVED,
      profileId: DEMO_UUIDS.PROFILE_FB,
      sellerAccountId: DEMO_UUIDS.SELLER_OWNER,
      sellerEmail: DEMO_CREDENTIALS.sellerOwner.email,
      sellerPhone: DEMO_CREDENTIALS.sellerOwner.phone,
      businessName: DEMO_STORES.freshBasket.name,
      category: DEMO_STORES.freshBasket.category,
      address: DEMO_STORES.freshBasket.address,
      pincode: DEMO_STORES.freshBasket.pincode,
      latitude: DEMO_STORES.freshBasket.latitude,
      longitude: DEMO_STORES.freshBasket.longitude,
      targetStatus: 'APPROVED',
      adminId
    });

    await seedSubmittedKycBundle({
      client,
      kycStorage,
      createdStorageKeys,
      merchantId: DEMO_STORES.sunriseGrocers.id,
      submissionId: DEMO_UUIDS.SUBMISSION_SUNRISE_PENDING,
      profileId: DEMO_UUIDS.PROFILE_SUNRISE,
      sellerAccountId: DEMO_UUIDS.SELLER_OWNER,
      sellerEmail: DEMO_CREDENTIALS.sellerOwner.email,
      sellerPhone: DEMO_CREDENTIALS.sellerOwner.phone,
      businessName: DEMO_STORES.sunriseGrocers.name,
      category: DEMO_STORES.sunriseGrocers.category,
      address: DEMO_STORES.sunriseGrocers.address,
      pincode: DEMO_STORES.sunriseGrocers.pincode,
      latitude: DEMO_STORES.sunriseGrocers.latitude,
      longitude: DEMO_STORES.sunriseGrocers.longitude,
      targetStatus: 'SUBMITTED',
      adminId
    });

    await seedSubmittedKycBundle({
      client,
      kycStorage,
      createdStorageKeys,
      merchantId: DEMO_STORES.urbanMart.id,
      submissionId: DEMO_UUIDS.SUBMISSION_UM_APPROVED,
      profileId: DEMO_UUIDS.PROFILE_UM,
      sellerAccountId: DEMO_UUIDS.PARTNER_OWNER,
      sellerEmail: DEMO_CREDENTIALS.partnerOwner.email,
      sellerPhone: DEMO_CREDENTIALS.partnerOwner.phone,
      businessName: DEMO_STORES.urbanMart.name,
      category: DEMO_STORES.urbanMart.category,
      address: DEMO_STORES.urbanMart.address,
      pincode: DEMO_STORES.urbanMart.pincode,
      latitude: DEMO_STORES.urbanMart.latitude,
      longitude: DEMO_STORES.urbanMart.longitude,
      targetStatus: 'APPROVED',
      adminId
    });

    // Global Catalogue Products & Variants
    const globalProducts = [
      {
        id: DEMO_UUIDS.PRODUCT_RICE,
        name: '[DEMO] India Gate Classic Basmati Rice',
        normalized: 'demo india gate classic basmati rice',
        brand: 'India Gate',
        category: 'GROCERY',
        desc: 'Aged long-grain basmati rice ideal for everyday biryani and pulao.'
      },
      {
        id: DEMO_UUIDS.PRODUCT_MILK,
        name: '[DEMO] Amul Taaza Toned Milk',
        normalized: 'demo amul taaza toned milk',
        brand: 'Amul',
        category: 'GROCERY',
        desc: 'Pasteurised toned milk pouch for daily kitchen use.'
      },
      {
        id: DEMO_UUIDS.PRODUCT_OIL,
        name: '[DEMO] Fortune Sunlite Refined Oil',
        normalized: 'demo fortune sunlite refined oil',
        brand: 'Fortune',
        category: 'GROCERY',
        desc: 'Light refined sunflower cooking oil fortified with vitamins A and D.'
      }
    ];
    for (const p of globalProducts) {
      await client.query(
        `INSERT INTO catalogue_products (
           id, name, normalized_name, brand, category, description, attributes, status, created_by_type
         ) VALUES ($1, $2, $3, $4, $5, $6, '{"demo":true}'::jsonb, 'ACTIVE', 'ADMIN')
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description`,
        [p.id, p.name, p.normalized, p.brand, p.category, p.desc]
      );
    }

    const variants = [
      {
        id: DEMO_UUIDS.VARIANT_RICE_1KG,
        productId: DEMO_UUIDS.PRODUCT_RICE,
        name: '1 kg Pack',
        normalized: '1 kg pack'
      },
      {
        id: DEMO_UUIDS.VARIANT_RICE_5KG,
        productId: DEMO_UUIDS.PRODUCT_RICE,
        name: '5 kg Family Pack',
        normalized: '5 kg family pack'
      },
      {
        id: DEMO_UUIDS.VARIANT_MILK_1L,
        productId: DEMO_UUIDS.PRODUCT_MILK,
        name: '1 Litre',
        normalized: '1 litre'
      }
    ];
    for (const v of variants) {
      await client.query(
        `INSERT INTO catalogue_product_variants (id, product_id, name, normalized_name, attributes, status)
         VALUES ($1, $2, $3, $4, '{"demo":true}'::jsonb, 'ACTIVE')
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name`,
        [v.id, v.productId, v.name, v.normalized]
      );
    }

    // Store-Specific Product on FreshBasket Kirana
    await client.query(
      `INSERT INTO store_specific_products (
         id, merchant_id, name, normalized_name, description, category, attributes, images, status, created_by_seller_account_id
       ) VALUES ($1, $2, $3, $4, $5, 'GROCERY', '{"demo":true}'::jsonb, '[]'::jsonb, 'ACTIVE', $6)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name`,
      [
        DEMO_UUIDS.STORE_PRODUCT_MASALA,
        DEMO_STORES.freshBasket.id,
        '[DEMO] FreshBasket Homemade Garam Masala (200g)',
        'demo freshbasket homemade garam masala 200g',
        'Small-batch stone-ground spice blend prepared in-store.',
        DEMO_UUIDS.SELLER_OWNER
      ]
    );

    // Listings & Initial Online Stock Allocation
    const listings = [
      {
        id: DEMO_UUIDS.LISTING_FB_RICE_1KG,
        storeId: DEMO_STORES.freshBasket.id,
        catProdId: DEMO_UUIDS.PRODUCT_RICE,
        catVarId: DEMO_UUIDS.VARIANT_RICE_1KG,
        storeProdId: null,
        title: '[DEMO] India Gate Classic Basmati Rice (1 kg)',
        price: 118.0,
        qty: 24,
        actor: DEMO_UUIDS.SELLER_OWNER
      },
      {
        id: DEMO_UUIDS.LISTING_FB_RICE_5KG,
        storeId: DEMO_STORES.freshBasket.id,
        catProdId: DEMO_UUIDS.PRODUCT_RICE,
        catVarId: DEMO_UUIDS.VARIANT_RICE_5KG,
        storeProdId: null,
        title: '[DEMO] India Gate Classic Basmati Rice (5 kg)',
        price: 545.0,
        qty: 12,
        actor: DEMO_UUIDS.SELLER_OWNER
      },
      {
        id: DEMO_UUIDS.LISTING_FB_MILK_1L,
        storeId: DEMO_STORES.freshBasket.id,
        catProdId: DEMO_UUIDS.PRODUCT_MILK,
        catVarId: DEMO_UUIDS.VARIANT_MILK_1L,
        storeProdId: null,
        title: '[DEMO] Amul Taaza Toned Milk (1 Litre)',
        price: 56.0,
        qty: 30,
        actor: DEMO_UUIDS.SELLER_OWNER
      },
      {
        id: DEMO_UUIDS.LISTING_FB_OIL,
        storeId: DEMO_STORES.freshBasket.id,
        catProdId: DEMO_UUIDS.PRODUCT_OIL,
        catVarId: null,
        storeProdId: null,
        title: '[DEMO] Fortune Sunlite Refined Oil (1 Litre)',
        price: 142.0,
        qty: 20,
        actor: DEMO_UUIDS.SELLER_OWNER
      },
      {
        id: DEMO_UUIDS.LISTING_FB_MASALA,
        storeId: DEMO_STORES.freshBasket.id,
        catProdId: null,
        catVarId: null,
        storeProdId: DEMO_UUIDS.STORE_PRODUCT_MASALA,
        title: '[DEMO] FreshBasket Homemade Garam Masala (200g)',
        price: 85.0,
        qty: 15,
        actor: DEMO_UUIDS.SELLER_OWNER
      },
      {
        id: DEMO_UUIDS.LISTING_UM_RICE_1KG,
        storeId: DEMO_STORES.urbanMart.id,
        catProdId: DEMO_UUIDS.PRODUCT_RICE,
        catVarId: DEMO_UUIDS.VARIANT_RICE_1KG,
        storeProdId: null,
        title: '[DEMO] India Gate Classic Basmati Rice (1 kg)',
        price: 126.0,
        qty: 18,
        actor: DEMO_UUIDS.PARTNER_OWNER
      },
      {
        id: DEMO_UUIDS.LISTING_UM_MILK_1L,
        storeId: DEMO_STORES.urbanMart.id,
        catProdId: DEMO_UUIDS.PRODUCT_MILK,
        catVarId: DEMO_UUIDS.VARIANT_MILK_1L,
        storeProdId: null,
        title: '[DEMO] Amul Taaza Toned Milk (1 Litre)',
        price: 54.0,
        qty: 22,
        actor: DEMO_UUIDS.PARTNER_OWNER
      }
    ];

    for (const l of listings) {
      await client.query(
        `INSERT INTO store_product_listings (
           id, merchant_id, catalogue_product_id, catalogue_variant_id,
           store_specific_product_id, store_specific_variant_id,
           title, price, images, is_available, status, created_by_seller_account_id
         ) VALUES ($1, $2, $3, $4, $5, NULL, $6, $7, '[]'::jsonb, true, 'ACTIVE', $8)
         ON CONFLICT (id) DO NOTHING`,
        [l.id, l.storeId, l.catProdId, l.catVarId, l.storeProdId, l.title, l.price, l.actor]
      );

      const invRes = await client.query(
        `INSERT INTO store_listing_inventory (
           listing_id, merchant_id, allocated_quantity, reserved_quantity, stock_status, last_movement_at
         ) VALUES ($1, $2, $3, 0, 'IN_STOCK', CURRENT_TIMESTAMP)
         ON CONFLICT (listing_id) DO NOTHING
         RETURNING listing_id`,
        [l.id, l.storeId, l.qty]
      );

      if (invRes.rows.length > 0) {
        const idemKey = `demo-init-${l.id}`;
        await client.query(
          `INSERT INTO inventory_stock_movements (
             merchant_id, listing_id, movement_type, quantity_delta,
             previous_allocated_quantity, resulting_allocated_quantity, reserved_quantity_snapshot,
             reason, notes, actor_seller_account_id, idempotency_key
           ) VALUES ($1, $2, 'ONLINE_ALLOCATION', $3, 0, $3, 0, 'Initial demo online stock', 'Seeded by demoSetup.ts', $4, $5)
           ON CONFLICT (merchant_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING`,
          [l.storeId, l.id, l.qty, l.actor, idemKey]
        );
      }
    }
    });

    // 3. Seed Customer DB Buyer only after Merchant DB transaction commits cleanly
    await withPgTransaction(customerPool, async (client) => {
      await client.query(
        `INSERT INTO users (id, phone, full_name, email, preferred_language, home_address, password_hash, is_verified)
         VALUES ($1, $2, $3, $4, 'en', $5, $6, true)
         ON CONFLICT (id) DO UPDATE
         SET full_name = EXCLUDED.full_name,
             email = EXCLUDED.email,
             home_address = EXCLUDED.home_address,
             password_hash = EXCLUDED.password_hash,
             is_verified = true,
             updated_at = CURRENT_TIMESTAMP`,
        [
          DEMO_UUIDS.BUYER_PRIMARY,
          DEMO_CREDENTIALS.buyer.phone,
          DEMO_CREDENTIALS.buyer.fullName,
          DEMO_CREDENTIALS.buyer.email,
          DEMO_CREDENTIALS.buyer.address,
          buyerHash
        ]
      );
    });
  } catch (err) {
    // Roll back any newly created KYC disk files or cross-DB entities from a partial run
    for (const key of createdStorageKeys) {
      await kycStorage.delete(key).catch(() => undefined);
    }
    if (freshInstallRun) {
      await resetDemoData({ customerPool, merchantPool, kycStorage }).catch(() => undefined);
    } else if (createdAdminId) {
      await withPgTransaction(merchantPool, async (client) => {
        await client.query(`SET LOCAL session_replication_role = 'replica'`);
        await client.query(`DELETE FROM admin_accounts WHERE id = $1`, [createdAdminId]);
      }).catch(() => undefined);
    }
    throw err;
  }

  return {
    resetPerformed,
    seeded: true,
    adminEmail: DEMO_CREDENTIALS.admin.email,
    sellerOwnerEmail: DEMO_CREDENTIALS.sellerOwner.email,
    sellerStaffEmail: DEMO_CREDENTIALS.sellerStaff.email,
    buyerEmail: DEMO_CREDENTIALS.buyer.email,
    stores: {
      freshBasketId: DEMO_STORES.freshBasket.id,
      sunriseGrocersPendingId: DEMO_STORES.sunriseGrocers.id,
      urbanMartCompareId: DEMO_STORES.urbanMart.id
    },
    productsSeeded: 4,
    listingsSeeded: 7
  };
}

async function main() {
  const flags = parseDemoCliFlags(process.argv.slice(2));
  loadGatewayEnvFiles();

  const nodeEnv = validateNodeEnv(process.env.NODE_ENV);
  validateDemoSetupPreconditions({
    nodeEnv,
    confirmDemo: flags.confirmDemo
  });

  const customerDbUrl = (
    process.env.CUSTOMER_DB_URL ||
    'postgresql://postgres:postgres@localhost:5433/streetverse_customer_db'
  ).trim();
  const merchantDbUrl = (
    process.env.MERCHANT_DB_URL ||
    'postgresql://postgres:postgres@localhost:5434/streetverse_merchant_db'
  ).trim();
  const kycStorageDir = (
    process.env.KYC_STORAGE_DIR || path.resolve(__dirname, '..', '..', 'data', 'kyc-documents')
  ).trim();

  const customerPool = createStrictPgPool(customerDbUrl, 'customer');
  const merchantPool = createStrictPgPool(merchantDbUrl, 'merchant');
  const kycStorage = new FilesystemKycDocumentStorage(kycStorageDir);

  try {
    const summary = await runDemoSetup({
      nodeEnv,
      confirmDemo: flags.confirmDemo,
      reset: flags.reset,
      reseed: flags.reseed,
      customerPool,
      merchantPool,
      kycStorage,
      runMigrations: true
    });

    console.log('\n============================================================');
    if (summary.resetPerformed && !summary.seeded) {
      console.log('StreetVerse Capstone Demo Reset Complete');
      console.log('============================================================');
      console.log('Removed ONLY deterministic [DEMO] records and demo KYC files.');
      console.log('Non-demo database records were left completely untouched.');
      console.log('To seed fresh demo fixtures again, run: npm run demo:setup');
    } else {
      console.log('StreetVerse Capstone Demo Setup Complete');
      console.log('============================================================');
      console.log('WARNING: Local non-production demo credentials ONLY — never reuse in production.');
      console.log(`Reset performed      : ${summary.resetPerformed}`);
      console.log(`Admin Login          : ${summary.adminEmail} / ${DEMO_CREDENTIALS.admin.password}`);
      console.log(`Seller Owner Login   : ${summary.sellerOwnerEmail} / ${DEMO_CREDENTIALS.sellerOwner.password}`);
      console.log(`Seller Staff Login   : ${summary.sellerStaffEmail} / ${DEMO_CREDENTIALS.sellerStaff.password}`);
      console.log(`Partner Seller Login : ${DEMO_CREDENTIALS.partnerOwner.email} / ${DEMO_CREDENTIALS.partnerOwner.password}`);
      console.log(`Buyer Login          : ${summary.buyerEmail} / ${DEMO_CREDENTIALS.buyer.password}`);
      console.log(`Approved Open Store  : [DEMO] FreshBasket Kirana (${summary.stores.freshBasketId})`);
      console.log(`Pending KYC Store    : [DEMO] Sunrise Grocers (${summary.stores.sunriseGrocersPendingId})`);
      console.log(`Compare Open Store   : [DEMO] UrbanMart Express (${summary.stores.urbanMartCompareId})`);
      console.log(`Demo Buyer Location  : ${DEMO_CREDENTIALS.buyer.latitude}, ${DEMO_CREDENTIALS.buyer.longitude}`);
    }
    console.log('============================================================\n');
  } finally {
    await customerPool.end().catch(() => undefined);
    await merchantPool.end().catch(() => undefined);
  }
}

const isCliEntry =
  typeof require !== 'undefined' &&
  typeof module !== 'undefined' &&
  require.main === module;

if (isCliEntry) {
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[demoSetup] Error: ${message}`);
    process.exit(1);
  });
}
