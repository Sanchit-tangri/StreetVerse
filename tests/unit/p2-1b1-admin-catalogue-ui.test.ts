import assert from 'assert';
import fs from 'fs';
import path from 'path';
import {
  AdminAccountPublic,
  ADMIN_TOKEN_STORAGE_KEY,
  hasAdminPermission
} from '../../apps/seller-web/src/utils/adminSession';
import {
  createAdminCatalogueProduct,
  createAdminCatalogueVariant,
  fetchAdminCatalogueOverviewCounts,
  fetchAdminCatalogueProducts,
  mergeAdminCatalogueProducts,
  updateAdminCatalogueProduct,
  updateAdminCatalogueVariant
} from '../../apps/seller-web/src/utils/adminCatalogue';
import {
  buildAttributesPayloadFromDraft,
  createAttributeDraft,
  GROCERY_CATEGORY_OPTIONS,
  GROCERY_CATEGORY_RULES,
  validateCatalogueImageUrlClient
} from '../../apps/seller-web/src/utils/catalogueConstants';

interface TestResult {
  name: string;
  passed: boolean;
  error?: string;
}

function makeJsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null } as unknown as Headers,
    json: async () => body
  } as Response;
}

const VALID_ADMIN_JWT =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJhZG1pbi0wMDEifQ.sig_admin_example';

const ACTIVE_ADMIN: AdminAccountPublic = {
  id: '99999999-9999-4999-8999-999999999999',
  email: 'catalogue.admin@streetverse.local',
  fullName: 'Catalogue Admin',
  role: 'ADMIN',
  permissions: [
    'KYC_QUEUE_READ',
    'KYC_SUBMISSION_READ',
    'KYC_REVIEW_DECIDE',
    'STORE_COMPLIANCE_MANAGE'
  ],
  principalType: 'ADMIN_ACCOUNT',
  status: 'ACTIVE',
  lastLoginAt: null,
  createdAt: '2026-11-27T00:00:00Z',
  updatedAt: '2026-11-27T00:00:00Z'
};

const READ_ONLY_ADMIN: AdminAccountPublic = {
  ...ACTIVE_ADMIN,
  permissions: ['KYC_QUEUE_READ']
};

const SUSPENDED_ADMIN: AdminAccountPublic = {
  ...ACTIVE_ADMIN,
  status: 'SUSPENDED'
};

export async function runPhase21b1AdminCatalogueUiTests(): Promise<TestResult[]> {
  const results: TestResult[] = [];

  async function runCase(name: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
      results.push({ name, passed: true });
    } catch (err: any) {
      results.push({ name, passed: false, error: err?.message || String(err) });
    }
  }

  await runCase(
    '1. Authorization & session isolation: gates KYC_QUEUE_READ / KYC_REVIEW_DECIDE and rejects suspended or missing tokens before network',
    async () => {
      assert.strictEqual(hasAdminPermission(ACTIVE_ADMIN, 'KYC_QUEUE_READ'), true);
      assert.strictEqual(hasAdminPermission(READ_ONLY_ADMIN, 'KYC_QUEUE_READ'), true);
      assert.strictEqual(hasAdminPermission(READ_ONLY_ADMIN, 'KYC_REVIEW_DECIDE'), false);
      assert.strictEqual(hasAdminPermission(SUSPENDED_ADMIN, 'KYC_QUEUE_READ'), false);
      assert.strictEqual(hasAdminPermission(null, 'KYC_QUEUE_READ'), false);

      let fetchCalls = 0;
      const mockFetch = (async () => {
        fetchCalls++;
        return makeJsonResponse(200, {});
      }) as typeof fetch;

      const unauth = await fetchAdminCatalogueProducts({
        apiUrl: 'https://api.test',
        token: 'invalid-token',
        admin: ACTIVE_ADMIN,
        fetchImpl: mockFetch
      });
      assert.strictEqual(unauth.ok, false);
      assert.strictEqual(unauth.authExpired, true);

      const suspendedRead = await fetchAdminCatalogueProducts({
        apiUrl: 'https://api.test',
        token: VALID_ADMIN_JWT,
        admin: SUSPENDED_ADMIN,
        fetchImpl: mockFetch
      });
      assert.strictEqual(suspendedRead.ok, false);
      assert.strictEqual(suspendedRead.forbidden, true);
      assert.strictEqual(suspendedRead.status, 403);

      const blockedWrite = await Promise.all([
        createAdminCatalogueProduct({
          apiUrl: 'https://api.test',
          token: VALID_ADMIN_JWT,
          admin: READ_ONLY_ADMIN,
          name: 'Blocked Milk',
          category: 'DAIRY',
          attributes: { unit: 'L' },
          fetchImpl: mockFetch
        }),
        updateAdminCatalogueProduct({
          apiUrl: 'https://api.test',
          token: VALID_ADMIN_JWT,
          admin: READ_ONLY_ADMIN,
          productId: 'p-1',
          archive: true,
          fetchImpl: mockFetch
        }),
        createAdminCatalogueVariant({
          apiUrl: 'https://api.test',
          token: VALID_ADMIN_JWT,
          admin: READ_ONLY_ADMIN,
          productId: 'p-1',
          name: '1L',
          attributes: { unit: 'L' },
          fetchImpl: mockFetch
        }),
        updateAdminCatalogueVariant({
          apiUrl: 'https://api.test',
          token: VALID_ADMIN_JWT,
          admin: READ_ONLY_ADMIN,
          productId: 'p-1',
          variantId: 'v-1',
          archive: true,
          fetchImpl: mockFetch
        }),
        mergeAdminCatalogueProducts({
          apiUrl: 'https://api.test',
          token: VALID_ADMIN_JWT,
          admin: READ_ONLY_ADMIN,
          sourceId: 'p-1',
          targetId: 'p-2',
          fetchImpl: mockFetch
        })
      ]);

      for (const r of blockedWrite) {
        assert.strictEqual(r.ok, false);
        assert.strictEqual(r.forbidden, true);
        assert.strictEqual(r.status, 403);
      }
      assert.strictEqual(fetchCalls, 0, 'Zero network requests permitted when local permission or JWT check fails');
    }
  );

  await runCase(
    '2. Product list, filters, pagination, and live overview counts query GET /api/v1/admin/catalogue/products accurately',
    async () => {
      const seenUrls: string[] = [];
      const mockFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
        seenUrls.push(String(url));
        assert.strictEqual((init?.headers as Record<string, string>)?.Authorization, `Bearer ${VALID_ADMIN_JWT}`);
        const parsed = new URL(String(url));
        const st = parsed.searchParams.get('status') || '';
        const countByStatus: Record<string, number> = { '': 14, ACTIVE: 9, ARCHIVED: 3, MERGED: 2 };
        return makeJsonResponse(200, {
          success: true,
          totalCount: countByStatus[st] ?? 0,
          limit: Number(parsed.searchParams.get('limit') || 20),
          offset: Number(parsed.searchParams.get('offset') || 0),
          products: []
        });
      }) as typeof fetch;

      const listRes = await fetchAdminCatalogueProducts({
        apiUrl: 'https://gateway.test',
        token: VALID_ADMIN_JWT,
        admin: ACTIVE_ADMIN,
        status: 'MERGED',
        category: 'PANTRY',
        q: 'Toor Dal',
        limit: 20,
        offset: 40,
        fetchImpl: mockFetch
      });
      assert.strictEqual(listRes.ok, true);
      assert(seenUrls[0].includes('/api/v1/admin/catalogue/products?'));
      assert(seenUrls[0].includes('status=MERGED'));
      assert(seenUrls[0].includes('category=PANTRY'));
      assert(seenUrls[0].includes('q=Toor+Dal'));
      assert(seenUrls[0].includes('limit=20&offset=40'));

      const countsRes = await fetchAdminCatalogueOverviewCounts({
        apiUrl: 'https://gateway.test',
        token: VALID_ADMIN_JWT,
        admin: ACTIVE_ADMIN,
        fetchImpl: mockFetch
      });
      assert.strictEqual(countsRes.ok, true);
      assert.deepStrictEqual(countsRes.data, { total: 14, active: 9, archived: 3, merged: 2 });
    }
  );

  await runCase(
    '3. Product creation, attribute alignment, backend validation errors, editing, and soft archival behave cleanly',
    async () => {
      // Attribute metadata matches backend catalogueValidation rules
      assert.strictEqual(GROCERY_CATEGORY_OPTIONS.length, 6);
      assert.deepStrictEqual(GROCERY_CATEGORY_RULES.BEVERAGES.units, ['ML', 'L', 'BOX']);
      assert.strictEqual(GROCERY_CATEGORY_RULES.HOUSEHOLD.optionalAttribute.key, 'packSize');

      const draft = createAttributeDraft('HOUSEHOLD', { unit: 'PCS', packSize: 6 });
      const built = buildAttributesPayloadFromDraft('HOUSEHOLD', draft);
      assert.strictEqual(built.ok, true);
      if (built.ok) {
        assert.deepStrictEqual(built.attributes, { unit: 'PCS', packSize: 6 });
      }
      const badPack = buildAttributesPayloadFromDraft('HOUSEHOLD', {
        unit: 'PCS',
        booleanChoice: '',
        textValue: '',
        numberValue: '-2'
      });
      assert.strictEqual(badPack.ok, false);

      const milkDraft = createAttributeDraft('DAIRY', { unit: 'ML', quantity: 500, vegetarian: true });
      assert.strictEqual(milkDraft.unit, 'ML');
      assert.strictEqual(milkDraft.quantity, '500');
      const milkBuilt = buildAttributesPayloadFromDraft('DAIRY', milkDraft);
      assert.strictEqual(milkBuilt.ok, true);
      if (milkBuilt.ok) {
        assert.deepStrictEqual(milkBuilt.attributes, { unit: 'ML', quantity: 500, vegetarian: true });
      }

      const boxBuilt = buildAttributesPayloadFromDraft('GROCERY', {
        unit: 'BOX',
        quantity: '1',
        itemsPerBox: '10',
        booleanChoice: '',
        textValue: '',
        numberValue: ''
      });
      assert.strictEqual(boxBuilt.ok, true);
      if (boxBuilt.ok) {
        assert.deepStrictEqual(boxBuilt.attributes, { unit: 'BOX', quantity: 1, itemsPerBox: 10 });
      }
      assert.strictEqual(
        GROCERY_CATEGORY_OPTIONS.some((o) => o.value === 'FRESH_PRODUCE' || o.value === 'SNACKS'),
        false
      );
      assert.strictEqual(validateCatalogueImageUrlClient('https://cdn.streetverse.example/a.png').ok, true);
      assert.strictEqual(validateCatalogueImageUrlClient('http://cdn.streetverse.example/a.png').ok, false);

      // Creation transmits POST and surfaces 400 INVALID_CATALOGUE_ATTRIBUTES cleanly
      const createErr = await createAdminCatalogueProduct({
        apiUrl: 'https://gateway.test',
        token: VALID_ADMIN_JWT,
        admin: ACTIVE_ADMIN,
        name: 'Bad Beverage',
        category: 'BEVERAGES',
        attributes: { unit: 'PCS' },
        fetchImpl: (async () =>
          makeJsonResponse(400, {
            error: 'Invalid attribute: unit.',
            code: 'INVALID_CATALOGUE_ATTRIBUTES'
          })) as typeof fetch
      });
      assert.strictEqual(createErr.ok, false);
      assert.strictEqual(createErr.status, 400);
      assert.strictEqual(createErr.code, 'INVALID_CATALOGUE_ATTRIBUTES');

      // Edit & soft-archive use PATCH cleanly
      const seenCalls: Array<{ method: string; url: string; body: any }> = [];
      const mockPatchFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
        seenCalls.push({
          method: String(init?.method || 'GET'),
          url: String(url),
          body: init?.body ? JSON.parse(String(init.body)) : null
        });
        return makeJsonResponse(200, {
          success: true,
          product: { id: 'prod-1', name: 'Updated Dal', status: 'ARCHIVED' }
        });
      }) as typeof fetch;

      const editRes = await updateAdminCatalogueProduct({
        apiUrl: 'https://gateway.test',
        token: VALID_ADMIN_JWT,
        admin: ACTIVE_ADMIN,
        productId: 'prod-1',
        name: 'Updated Dal',
        brand: 'StreetMill',
        category: 'PANTRY',
        attributes: { unit: 'KG', vegetarian: true },
        fetchImpl: mockPatchFetch
      });
      assert.strictEqual(editRes.ok, true);
      assert.strictEqual(seenCalls[0].method, 'PATCH');
      assert(seenCalls[0].url.endsWith('/api/v1/admin/catalogue/products/prod-1'));

      const archiveRes = await updateAdminCatalogueProduct({
        apiUrl: 'https://gateway.test',
        token: VALID_ADMIN_JWT,
        admin: ACTIVE_ADMIN,
        productId: 'prod-1',
        archive: true,
        fetchImpl: mockPatchFetch
      });
      assert.strictEqual(archiveRes.ok, true);
      assert.strictEqual(seenCalls[1].method, 'PATCH');
      assert.deepStrictEqual(seenCalls[1].body, { archive: true });
    }
  );

  await runCase(
    '4. Variant creation, editing, soft archival, merge success, merge 409 conflict details, and 401 expiry',
    async () => {
      const varCreate = await createAdminCatalogueVariant({
        apiUrl: 'https://gateway.test',
        token: VALID_ADMIN_JWT,
        admin: ACTIVE_ADMIN,
        productId: 'prod-1',
        name: '500 ml Bottle',
        attributes: { unit: 'ML', flavour: 'Mango' },
        fetchImpl: (async (_u, init) => {
          assert.strictEqual(init?.method, 'POST');
          return makeJsonResponse(201, {
            success: true,
            variant: { id: 'var-1', name: '500 ml Bottle', status: 'ACTIVE', attributes: { unit: 'ML', flavour: 'Mango' } }
          });
        }) as typeof fetch
      });
      assert.strictEqual(varCreate.ok, true);

      const varPatch = await updateAdminCatalogueVariant({
        apiUrl: 'https://gateway.test',
        token: VALID_ADMIN_JWT,
        admin: ACTIVE_ADMIN,
        productId: 'prod-1',
        variantId: 'var-1',
        archive: true,
        fetchImpl: (async (url, init) => {
          assert.strictEqual(init?.method, 'PATCH');
          assert(String(url).endsWith('/api/v1/admin/catalogue/products/prod-1/variants/var-1'));
          return makeJsonResponse(200, {
            success: true,
            variant: { id: 'var-1', status: 'ARCHIVED' }
          });
        }) as typeof fetch
      });
      assert.strictEqual(varPatch.ok, true);

      // Merge 409 conflict preserves merchant_id, source_listing_id, and target_listing_id
      const mergeConflict = await mergeAdminCatalogueProducts({
        apiUrl: 'https://gateway.test',
        token: VALID_ADMIN_JWT,
        admin: ACTIVE_ADMIN,
        sourceId: 'src-1',
        targetId: 'tgt-1',
        fetchImpl: (async () =>
          makeJsonResponse(409, {
            error: 'Merge requires listing reconciliation for this store.',
            code: 'MERGE_LISTING_CONFLICT',
            conflict: {
              merchant_id: 'merch-77',
              source_listing_id: 'list-src-1',
              target_listing_id: 'list-tgt-2'
            }
          })) as typeof fetch
      });
      assert.strictEqual(mergeConflict.ok, false);
      assert.strictEqual(mergeConflict.status, 409);
      assert.strictEqual(mergeConflict.code, 'MERGE_LISTING_CONFLICT');
      assert.strictEqual(mergeConflict.conflict?.merchant_id, 'merch-77');
      assert.strictEqual(mergeConflict.conflict?.source_listing_id, 'list-src-1');
      assert.strictEqual(mergeConflict.conflict?.target_listing_id, 'list-tgt-2');

      // Successful merge
      const mergeOk = await mergeAdminCatalogueProducts({
        apiUrl: 'https://gateway.test',
        token: VALID_ADMIN_JWT,
        admin: ACTIVE_ADMIN,
        sourceId: 'src-1',
        targetId: 'tgt-1',
        fetchImpl: (async (url, init) => {
          assert.strictEqual(init?.method, 'POST');
          assert(String(url).endsWith('/api/v1/admin/catalogue/products/src-1/merge/tgt-1'));
          return makeJsonResponse(200, { success: true });
        }) as typeof fetch
      });
      assert.strictEqual(mergeOk.ok, true);

      // 401 session expiry handled cleanly
      const expired = await fetchAdminCatalogueProducts({
        apiUrl: 'https://gateway.test',
        token: VALID_ADMIN_JWT,
        admin: ACTIVE_ADMIN,
        fetchImpl: (async () => makeJsonResponse(401, { error: 'Admin token expired' })) as typeof fetch
      });
      assert.strictEqual(expired.ok, false);
      assert.strictEqual(expired.authExpired, true);
    }
  );

  await runCase(
    '5. Static audit: new Admin Catalogue UI files preserve token isolation, no mock data, and no destructive DELETEs',
    async () => {
      const repoRoot = process.cwd();
      assert.strictEqual(ADMIN_TOKEN_STORAGE_KEY, 'streetverse_admin_token');

      const files = [
        'apps/seller-web/src/utils/adminSession.ts',
        'apps/seller-web/src/utils/adminCatalogue.ts',
        'apps/seller-web/src/utils/catalogueConstants.ts',
        'apps/seller-web/src/components/admin/AdminCatalogueAttributesFields.tsx',
        'apps/seller-web/src/components/admin/AdminCatalogueProductDetailDrawer.tsx',
        'apps/seller-web/src/components/admin/AdminCatalogueMergeModal.tsx',
        'apps/seller-web/src/components/admin/AdminCatalogueTab.tsx',
        'apps/seller-web/src/pages/admin/index.tsx'
      ];

      for (const rel of files) {
        const raw = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
        const codeOnly = raw.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
        assert(!codeOnly.includes('streetverse_seller_token'), `${rel} must not touch seller token`);
        assert(!codeOnly.includes('streetverse_buyer_token'), `${rel} must not touch buyer token`);
        assert(!codeOnly.includes("method: 'DELETE'"), `${rel} must not issue destructive DELETE requests`);
        assert(!codeOnly.includes('DEFAULT_INVENTORY'), `${rel} must not include demo inventory`);
      }
    }
  );

  return results;
}

if (typeof require !== 'undefined' && require.main === module) {
  runPhase21b1AdminCatalogueUiTests()
    .then((results) => {
      let failed = 0;
      for (const r of results) {
        if (r.passed) {
          console.log(`  PASS: ${r.name}`);
        } else {
          failed++;
          console.error(`  FAIL: ${r.name} -> ${r.error}`);
        }
      }
      console.log(
        `\nPhase 2.1B.1 Admin Catalogue UI Summary: ${results.length - failed} passed, ${failed} failed, 0 skipped (${results.length} total)`
      );
      process.exit(failed > 0 ? 1 : 0);
    })
    .catch((err) => {
      console.error('Fatal Phase 2.1B.1 UI test error:', err);
      process.exit(1);
    });
}
