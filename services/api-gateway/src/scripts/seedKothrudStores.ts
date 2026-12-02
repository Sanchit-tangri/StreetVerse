import crypto from 'crypto';
import path from 'path';
import bcrypt from 'bcryptjs';
import zlib from 'zlib';
import { loadGatewayEnvFiles, validateNodeEnv } from '../config/env';
import { createStrictPgPool, StrictPgClient, withPgTransaction } from '../db/postgres';
import { runMerchantMigrations } from '../db/migrations';
import {
  computeSha256,
  FilesystemKycDocumentStorage,
  KycDocumentStorage
} from '../storage/kycDocumentStorage';

export interface KothrudStoreSeed {
  srNo: number;
  merchantId: string;
  sellerAccountId: string;
  profileId: string;
  submissionId: string;
  businessName: string;
  storeTypeLabel: string;
  locality: string;
  address: string;
  pincode: string;
  latitude: number;
  longitude: number;
  ownerPhone: string;
  ownerEmail: string;
  sellerPhone: string;
  sellerEmail: string;
  upiVpa: string;
  rating: number;
}

export const KOTHRUD_STORES: readonly KothrudStoreSeed[] = [
  {
    srNo: 1,
    merchantId: '71000001-0000-4000-8000-000000000001',
    sellerAccountId: '72000001-0000-4000-8000-000000000001',
    profileId: '73000001-0000-4000-8000-000000000001',
    submissionId: '74000001-0000-4000-8000-000000000001',
    businessName: 'Dhanlaxmi Mini Market',
    storeTypeLabel: 'Mini Market / Kirana',
    locality: 'MIT College Road',
    address: 'Shop No. 6, Anand Terrace, Opposite Kolhapur Bank, MIT College Road, Kothrud, Pune - 411038',
    pincode: '411038',
    latitude: 18.5179,
    longitude: 73.8156,
    ownerPhone: '+919822001001',
    ownerEmail: 'store.dhanlaxmi@kothrud.streetverse.local',
    sellerPhone: '+919822101001',
    sellerEmail: 'owner.dhanlaxmi@kothrud.streetverse.local',
    upiVpa: 'dhanlaxmi.kothrud@okicici',
    rating: 4.6
  },
  {
    srNo: 2,
    merchantId: '71000001-0000-4000-8000-000000000002',
    sellerAccountId: '72000001-0000-4000-8000-000000000002',
    profileId: '73000001-0000-4000-8000-000000000002',
    submissionId: '74000001-0000-4000-8000-000000000002',
    businessName: 'Bhagyalaxmi Mini Market',
    storeTypeLabel: 'Mini Market / Kirana',
    locality: 'MIT College Road',
    address: 'Sudakshana Society, Bedekar Ganpati Lane Road, Near MIT College, Kothrud, Pune - 411038',
    pincode: '411038',
    latitude: 18.5183,
    longitude: 73.8144,
    ownerPhone: '+919822001002',
    ownerEmail: 'store.bhagyalaxmi@kothrud.streetverse.local',
    sellerPhone: '+919822101002',
    sellerEmail: 'owner.bhagyalaxmi@kothrud.streetverse.local',
    upiVpa: 'bhagyalaxmi.kothrud@okicici',
    rating: 4.5
  },
  {
    srNo: 3,
    merchantId: '71000001-0000-4000-8000-000000000003',
    sellerAccountId: '72000001-0000-4000-8000-000000000003',
    profileId: '73000001-0000-4000-8000-000000000003',
    submissionId: '74000001-0000-4000-8000-000000000003',
    businessName: 'Mahalaxmi Mini Market',
    storeTypeLabel: 'Mini Market / Kirana',
    locality: 'MIT College Road',
    address: 'Jeevan Chaya Society, Near MIT College, Paud Road, Kothrud, Pune - 411038',
    pincode: '411038',
    latitude: 18.5169,
    longitude: 73.8162,
    ownerPhone: '+919822001003',
    ownerEmail: 'store.mahalaxmi@kothrud.streetverse.local',
    sellerPhone: '+919822101003',
    sellerEmail: 'owner.mahalaxmi@kothrud.streetverse.local',
    upiVpa: 'mahalaxmi.kothrud@okicici',
    rating: 4.7
  },
  {
    srNo: 4,
    merchantId: '71000001-0000-4000-8000-000000000004',
    sellerAccountId: '72000001-0000-4000-8000-000000000004',
    profileId: '73000001-0000-4000-8000-000000000004',
    submissionId: '74000001-0000-4000-8000-000000000004',
    businessName: 'Ideal Store',
    storeTypeLabel: 'Kirana / General Store',
    locality: 'Ideal Colony',
    address: 'Shop No. 19, Ideal Park Society, Near Ideal Ground, Ideal Colony, Kothrud, Pune - 411038',
    pincode: '411038',
    latitude: 18.5128,
    longitude: 73.8195,
    ownerPhone: '+919822001004',
    ownerEmail: 'store.idealstore@kothrud.streetverse.local',
    sellerPhone: '+919822101004',
    sellerEmail: 'owner.idealstore@kothrud.streetverse.local',
    upiVpa: 'idealstore.kothrud@okicici',
    rating: 4.6
  },
  {
    srNo: 5,
    merchantId: '71000001-0000-4000-8000-000000000005',
    sellerAccountId: '72000001-0000-4000-8000-000000000005',
    profileId: '73000001-0000-4000-8000-000000000005',
    submissionId: '74000001-0000-4000-8000-000000000005',
    businessName: 'Lakshmi Mini Market',
    storeTypeLabel: 'Mini Market / Kirana',
    locality: 'Ideal Colony',
    address: 'Ideal Colony Road, Near MIT College, Kothrud, Pune - 411038',
    pincode: '411038',
    latitude: 18.5142,
    longitude: 73.8181,
    ownerPhone: '+919822001005',
    ownerEmail: 'store.lakshmimarket@kothrud.streetverse.local',
    sellerPhone: '+919822101005',
    sellerEmail: 'owner.lakshmimarket@kothrud.streetverse.local',
    upiVpa: 'lakshmimarket.kothrud@okicici',
    rating: 4.5
  },
  {
    srNo: 6,
    merchantId: '71000001-0000-4000-8000-000000000006',
    sellerAccountId: '72000001-0000-4000-8000-000000000006',
    profileId: '73000001-0000-4000-8000-000000000006',
    submissionId: '74000001-0000-4000-8000-000000000006',
    businessName: 'Santosh Supermarket',
    storeTypeLabel: 'Supermarket / Grocery',
    locality: 'Rambaug Colony',
    address: 'Rambaug Colony, Near Ranjita Electricals, Vishwashanti Marg, Kothrud, Pune - 411038',
    pincode: '411038',
    latitude: 18.5155,
    longitude: 73.8132,
    ownerPhone: '+919822001006',
    ownerEmail: 'store.santoshsupermarket@kothrud.streetverse.local',
    sellerPhone: '+919822101006',
    sellerEmail: 'owner.santoshsupermarket@kothrud.streetverse.local',
    upiVpa: 'santoshsuper.kothrud@okicici',
    rating: 4.7
  },
  {
    srNo: 7,
    merchantId: '71000001-0000-4000-8000-000000000007',
    sellerAccountId: '72000001-0000-4000-8000-000000000007',
    profileId: '73000001-0000-4000-8000-000000000007',
    submissionId: '74000001-0000-4000-8000-000000000007',
    businessName: 'Omkar Store (Anupam Heights)',
    storeTypeLabel: 'Kirana / General Store',
    locality: 'Rambaug Colony',
    address: 'Shop No. 6, Anupam Heights, Rambaug Colony, Paud Road, Behind MSEB Office, Near Chaitanya Health Club, Kothrud, Pune - 411038',
    pincode: '411038',
    latitude: 18.5146,
    longitude: 73.8118,
    ownerPhone: '+919822001007',
    ownerEmail: 'store.omkarstore@kothrud.streetverse.local',
    sellerPhone: '+919822101007',
    sellerEmail: 'owner.omkarstore@kothrud.streetverse.local',
    upiVpa: 'omkarstore.kothrud@okicici',
    rating: 4.6
  },
  {
    srNo: 8,
    merchantId: '71000001-0000-4000-8000-000000000008',
    sellerAccountId: '72000001-0000-4000-8000-000000000008',
    profileId: '73000001-0000-4000-8000-000000000008',
    submissionId: '74000001-0000-4000-8000-000000000008',
    businessName: 'Aaigee Super Shopee',
    storeTypeLabel: 'Supermarket / Grocery',
    locality: 'Rambaug Colony',
    address: 'Sheshadri Apartment, Paud Road, Near Durga Cafe, Rambaug Colony, Kothrud, Pune - 411038',
    pincode: '411038',
    latitude: 18.5162,
    longitude: 73.8124,
    ownerPhone: '+919822001008',
    ownerEmail: 'store.aaigeesupershopee@kothrud.streetverse.local',
    sellerPhone: '+919822101008',
    sellerEmail: 'owner.aaigeesupershopee@kothrud.streetverse.local',
    upiVpa: 'aaigeeshopee.kothrud@okicici',
    rating: 4.8
  },
  {
    srNo: 9,
    merchantId: '71000001-0000-4000-8000-000000000009',
    sellerAccountId: '72000001-0000-4000-8000-000000000009',
    profileId: '73000001-0000-4000-8000-000000000009',
    submissionId: '74000001-0000-4000-8000-000000000009',
    businessName: 'Hari Om Super Market',
    storeTypeLabel: 'Supermarket / Grocery',
    locality: 'Shivtirth Nagar',
    address: 'Aboli Park, Paud Road, State Bank Staff Colony, Shivtirth Nagar (Near Kinara Hotel), Kothrud, Pune - 411038',
    pincode: '411038',
    latitude: 18.5112,
    longitude: 73.8105,
    ownerPhone: '+919822001009',
    ownerEmail: 'store.hariomsupermarket@kothrud.streetverse.local',
    sellerPhone: '+919822101009',
    sellerEmail: 'owner.hariomsupermarket@kothrud.streetverse.local',
    upiVpa: 'hariomsuper.kothrud@okicici',
    rating: 4.5
  },
  {
    srNo: 10,
    merchantId: '71000001-0000-4000-8000-000000000010',
    sellerAccountId: '72000001-0000-4000-8000-000000000010',
    profileId: '73000001-0000-4000-8000-000000000010',
    submissionId: '74000001-0000-4000-8000-000000000010',
    businessName: 'Vijay Laxmi Super Market',
    storeTypeLabel: 'Supermarket / Grocery',
    locality: 'Shivtirth Nagar',
    address: 'Shop No. 2, Kanchan Building, Shivtirth Nagar Road, Shivtirth Nagar, Kothrud, Pune - 411038',
    pincode: '411038',
    latitude: 18.5121,
    longitude: 73.8094,
    ownerPhone: '+919822001010',
    ownerEmail: 'store.vijaylaxmisupermarket@kothrud.streetverse.local',
    sellerPhone: '+919822101010',
    sellerEmail: 'owner.vijaylaxmisupermarket@kothrud.streetverse.local',
    upiVpa: 'vijaylaxmi.kothrud@okicici',
    rating: 4.7
  }
];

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
  ihdrData.writeUInt32BE(2, 0);
  ihdrData.writeUInt32BE(2, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  ihdrData[10] = 0;
  ihdrData[11] = 0;
  ihdrData[12] = 0;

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
    `% StreetVerse Store KYC Document: ${title}`,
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

function buildPlusEmail(baseSmtpUser: string, tag: string): string {
  const trimmed = baseSmtpUser.trim();
  const atIdx = trimmed.indexOf('@');
  if (atIdx > 0 && atIdx < trimmed.length - 1) {
    const local = trimmed.slice(0, atIdx).split('+')[0];
    const domain = trimmed.slice(atIdx + 1);
    return `${local}+${tag}@${domain}`.toLowerCase();
  }
  return `${tag}@kothrud.streetverse.local`.toLowerCase();
}

function getStoreEmailSlug(store: KothrudStoreSeed): string {
  const prefix = 'owner.';
  const idx = store.sellerEmail.indexOf('@');
  const local = idx > 0 ? store.sellerEmail.slice(0, idx) : store.sellerEmail;
  return local.startsWith(prefix) ? local.slice(prefix.length) : local;
}

async function seedSingleKothrudStore(params: {
  client: StrictPgClient;
  kycStorage: KycDocumentStorage;
  createdStorageKeys: string[];
  store: KothrudStoreSeed;
  passwordHash: string;
  smtpUser: string;
}): Promise<'inserted' | 'updated' | 'skipped'> {
  const { client, kycStorage, store, passwordHash, smtpUser } = params;
  const slug = getStoreEmailSlug(store);
  const resolvedSellerEmail = buildPlusEmail(smtpUser, slug);
  const resolvedOwnerEmail = buildPlusEmail(smtpUser, `store.${slug}`);

  const existingMerchant = await client.query(
    `SELECT id, owner_email FROM merchants WHERE id = $1 OR owner_phone = $2 OR owner_email = $3 LIMIT 1`,
    [store.merchantId, store.ownerPhone, resolvedOwnerEmail]
  );
  if (existingMerchant.rows.length > 0) {
    const currentEmail = String(existingMerchant.rows[0]?.owner_email ?? '').toLowerCase();
    if (currentEmail !== resolvedOwnerEmail) {
      await client.query(
        `UPDATE seller_accounts
         SET email = $1, password_hash = $2, is_email_verified = true, updated_at = CURRENT_TIMESTAMP
         WHERE id = $3`,
        [resolvedSellerEmail, passwordHash, store.sellerAccountId]
      );
      await client.query(
        `UPDATE merchants
         SET owner_email = $1, password_hash = $2
         WHERE id = $3`,
        [resolvedOwnerEmail, passwordHash, store.merchantId]
      );
      await client.query(
        `UPDATE store_kyc_submissions
         SET seller_contact_snapshot = $1::jsonb, updated_at = CURRENT_TIMESTAMP
         WHERE id = $2`,
        [
          JSON.stringify({
            sellerAccountId: store.sellerAccountId,
            email: resolvedSellerEmail,
            phone: store.sellerPhone,
            isEmailVerified: true
          }),
          store.submissionId
        ]
      );
      return 'updated';
    }
    return 'skipped';
  }

  await client.query(
    `INSERT INTO seller_accounts (id, phone, email, password_hash, is_email_verified, status)
     VALUES ($1, $2, $3, $4, true, 'ACTIVE')
     ON CONFLICT (id) DO NOTHING`,
    [store.sellerAccountId, store.sellerPhone, resolvedSellerEmail, passwordHash]
  );

  await client.query(
    `INSERT INTO merchants (
       id, business_name, category, owner_phone, owner_email, password_hash,
       is_verified, upi_vpa, address, pincode, latitude, longitude, is_open, rating
     ) VALUES ($1, $2, 'GROCERY', $3, $4, $5, false, $6, $7, $8, $9, $10, false, $11)`,
    [
      store.merchantId,
      store.businessName,
      store.ownerPhone,
      resolvedOwnerEmail,
      passwordHash,
      store.upiVpa,
      store.address,
      store.pincode,
      store.latitude,
      store.longitude,
      store.rating
    ]
  );

  await client.query(
    `INSERT INTO store_memberships (seller_account_id, merchant_id, role, status)
     VALUES ($1, $2, 'OWNER', 'ACTIVE')
     ON CONFLICT (seller_account_id, merchant_id) DO NOTHING`,
    [store.sellerAccountId, store.merchantId]
  );

  await client.query(
    `INSERT INTO store_onboarding_profiles (
       id, merchant_id, business_name, category, business_type,
       business_type_confirmed, fixed_premises_confirmed, premises_ownership_type,
       address, pincode, latitude, longitude, gps_captured_at, gps_accuracy_meters, status
     ) VALUES ($1, $2, $3, 'GROCERY', 'FIXED_SHOP', true, true, 'RENTED', $4, $5, $6, $7, CURRENT_TIMESTAMP, 12.5, 'DRAFT')
     ON CONFLICT (merchant_id) DO NOTHING`,
    [
      store.profileId,
      store.merchantId,
      store.businessName,
      store.address,
      store.pincode,
      store.latitude,
      store.longitude
    ]
  );

  const reqRes = await client.query(
    `SELECT requirement_key, category, is_mandatory, document_type, label, effective_version
     FROM kyc_document_requirements
     WHERE is_active = true AND (category IS NULL OR category = 'GROCERY')
     ORDER BY sort_order ASC, requirement_key ASC`
  );
  const requirements = reqRes.rows;
  const maxVersion = requirements.reduce(
    (max: number, r: Record<string, unknown>) => Math.max(max, Number(r.effective_version ?? 1)),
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
       $3, $4, 'GROCERY',
       'FIXED_SHOP', true,
       $5, $6, $7, $8,
       CURRENT_TIMESTAMP, 12.5,
       $9, $10::jsonb, $11::jsonb, false
     )`,
    [
      store.submissionId,
      store.merchantId,
      store.sellerAccountId,
      store.businessName,
      store.address,
      store.pincode,
      store.latitude,
      store.longitude,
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
        sellerAccountId: store.sellerAccountId,
        email: resolvedSellerEmail,
        phone: store.sellerPhone,
        isEmailVerified: true
      })
    ]
  );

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

  let colorIdx = 0;
  for (const r of requirements) {
    const key = String(r.requirement_key);
    const docType = String(r.document_type);
    const upperKey = key.toUpperCase();
    const isPhoto = upperKey.includes('PHOTO') || upperKey.includes('STOREFRONT');
    const isPremises =
      upperKey.includes('PREMISES') ||
      upperKey.includes('RENT') ||
      upperKey.includes('LEASE') ||
      upperKey.includes('UTILITY');

    if (Boolean(r.is_mandatory) || isPhoto || isPremises) {
      colorIdx += 1;
      const mimeType: 'image/png' | 'application/pdf' = isPhoto ? 'image/png' : 'application/pdf';
      const buffer =
        mimeType === 'image/png'
          ? buildValidTinyPng(25 + colorIdx * 20, 120 + store.srNo * 8, 90, `${store.submissionId}-${key}`)
          : buildMinimalPdf(`${store.businessName} - ${key} (${store.locality})`);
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

  let storefrontCount = specs.filter((s) => s.isStorefrontPhoto).length;
  while (storefrontCount < 2) {
    storefrontCount += 1;
    const baseKey = storefrontCount === 1 ? 'STOREFRONT_EXTERIOR_PHOTO' : 'STOREFRONT_INTERIOR_PHOTO';
    const finalKey = addedReqKeys.has(baseKey) ? `${baseKey}_${storefrontCount}` : baseKey;
    addedReqKeys.add(finalKey);
    specs.push({
      requirementKey: finalKey,
      documentType: 'STOREFRONT_PHOTO',
      isStorefrontPhoto: true,
      isPremisesProof: false,
      mimeType: 'image/png',
      filename: `storefront-${storefrontCount}.png`,
      buffer: buildValidTinyPng(40 * storefrontCount, 180, 96, `${store.submissionId}-photo-${storefrontCount}`)
    });
  }

  if (specs.filter((s) => s.isPremisesProof).length < 1) {
    specs.push({
      requirementKey: 'PREMISES_OCCUPANCY_PROOF',
      documentType: 'PREMISES_PROOF',
      isStorefrontPhoto: false,
      isPremisesProof: true,
      mimeType: 'application/pdf',
      filename: 'premises-proof.pdf',
      buffer: buildMinimalPdf(`${store.businessName} - Premises Proof (${store.address})`)
    });
  }

  for (const doc of specs) {
    const stored = await kycStorage.store({
      buffer: doc.buffer,
      mimeType: doc.mimeType,
      originalFilename: doc.filename
    });
    params.createdStorageKeys.push(stored.storageKey);
    const sha = stored.sha256 || computeSha256(doc.buffer);
    await client.query(
      `INSERT INTO kyc_documents (
         submission_id, merchant_id, requirement_key, document_type,
         original_filename_sanitized, storage_key, mime_type, file_size_bytes, sha256_checksum,
         uploaded_by_seller_account_id, is_storefront_photo, is_premises_proof
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        store.submissionId,
        store.merchantId,
        doc.requirementKey,
        doc.documentType,
        stored.originalFilenameSanitized,
        stored.storageKey,
        stored.mimeType,
        stored.fileSizeBytes,
        sha,
        store.sellerAccountId,
        doc.isStorefrontPhoto,
        doc.isPremisesProof
      ]
    );
  }

  await client.query(
    `UPDATE store_kyc_submissions
     SET status = 'SUBMITTED', submitted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
     WHERE id = $1 AND status = 'DRAFT'`,
    [store.submissionId]
  );

  await client.query(
    `UPDATE store_onboarding_profiles
     SET status = 'SUBMITTED', current_submission_id = $1, draft_submission_id = NULL, updated_at = CURRENT_TIMESTAMP
     WHERE merchant_id = $2`,
    [store.submissionId, store.merchantId]
  );

  await client.query(
    `INSERT INTO store_onboarding_audit_events (merchant_id, actor_type, actor_id, event_type, event_metadata)
     VALUES ($1, 'SELLER', $2, 'SUBMISSION_SUBMITTED', json_build_object('source', 'seedKothrudStores', 'locality', $3::text, 'submissionId', $4::text)::jsonb)`,
    [store.merchantId, store.sellerAccountId, store.locality, store.submissionId]
  );

  return 'inserted';
}

export async function seedKothrudStores(): Promise<{ inserted: number; updated: number; skipped: number }> {
  loadGatewayEnvFiles();
  validateNodeEnv(process.env.NODE_ENV);

  const merchantDbUrl =
    (process.env.MERCHANT_DB_URL ?? '').trim() ||
    'postgresql://postgres:postgres@localhost:5434/streetverse_merchant_db';

  const kycStorageDir = path.resolve(
    (process.env.KYC_STORAGE_DIR ?? '').trim() ||
      path.resolve(__dirname, '..', '..', 'data', 'kyc-documents')
  );

  const smtpUser = (process.env.SMTP_USER ?? '').trim();
  const sellerPassword = (process.env.SEED_SELLER_PASSWORD ?? '').trim() || 'KothrudStore!2026';

  const merchantPool = createStrictPgPool(merchantDbUrl, 'merchant');
  const kycStorage = new FilesystemKycDocumentStorage(kycStorageDir);
  const createdStorageKeys: string[] = [];

  try {
    await runMerchantMigrations(merchantPool);

    const passwordHash = await bcrypt.hash(sellerPassword, 10);

    let inserted = 0;
    let updated = 0;
    let skipped = 0;

    await withPgTransaction(merchantPool, async (client) => {
      for (const store of KOTHRUD_STORES) {
        const outcome = await seedSingleKothrudStore({
          client,
          kycStorage,
          createdStorageKeys,
          store,
          passwordHash,
          smtpUser
        });
        if (outcome === 'inserted') {
          inserted += 1;
        } else if (outcome === 'updated') {
          updated += 1;
        } else {
          skipped += 1;
        }
      }
    });

    return { inserted, updated, skipped };
  } catch (err) {
    for (const key of createdStorageKeys) {
      await kycStorage.delete(key).catch(() => undefined);
    }
    throw err;
  } finally {
    await merchantPool.end().catch(() => {});
  }
}

if (require.main === module) {
  seedKothrudStores()
    .then((res) => {
      console.log(
        `[StreetVerse Kothrud Seed] Complete: inserted=${res.inserted}, updated=${res.updated}, skipped=${res.skipped} (status=SUBMITTED, ready for Admin Portal approval).`
      );
      process.exit(0);
    })
    .catch((err) => {
      console.error('[StreetVerse Kothrud Seed] Failed:', err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
