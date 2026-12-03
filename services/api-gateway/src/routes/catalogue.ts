import { Router, Response } from 'express';
import { StrictPgPool, withPgTransaction } from '../db/postgres';
import { AuthenticatedRequest, requireAdminJwt, requireSellerJwt, requireStoreMembership } from '../middleware/authJwt';
import { JwtAuthConfig } from '../middleware/authJwt';
import { classifyHttpError } from '../utils/infraErrors';
import {
  EXPANDED_DISCOVERY_RADIUS_KM,
  GROCERY_CATEGORIES,
  INITIAL_DISCOVERY_RADIUS_KM,
  MAX_DISCOVERY_RADIUS_KM,
  parseAdminCatalogueListQuery,
  parsePublicCatalogueProductsQuery,
  parsePublicCatalogueStoresQuery,
  parsePublicStoreListingsQuery,
  validateCatalogueAttributes,
  validateCatalogueImageUrl
} from '../services/catalogueValidation';
import { hasStorePermission, isValidStoreMembershipRole } from '../services/sellerRbac';
import { DiscoveryEventPublisher, NOOP_DISCOVERY_PUBLISHER } from '../realtime/discoverySocket';

const text = (v: unknown, max: number) => typeof v === 'string' && v.trim() && v.trim().length <= max ? v.trim() : null;
const norm = (v: string) => v.trim().toLowerCase().replace(/\s+/g, ' ');

class CatalogueValidationError extends Error {}

function attrs(categoryOrValue: string | unknown, maybeValue?: unknown) {
  const category = typeof categoryOrValue === 'string' && maybeValue !== undefined ? categoryOrValue : 'GROCERY';
  const value = maybeValue === undefined ? categoryOrValue : maybeValue;
  const checked = validateCatalogueAttributes(category, value ?? {});
  if (!checked.ok) throw new CatalogueValidationError(checked.error);
  return checked.value;
}

function mergeAndValidatePatchAttributes(
  category: string,
  existingAttributes: unknown,
  rawPatchAttributes: unknown
): Record<string, unknown> {
  if (rawPatchAttributes !== undefined) {
    if (!rawPatchAttributes || typeof rawPatchAttributes !== 'object' || Array.isArray(rawPatchAttributes)) {
      throw new CatalogueValidationError('Attributes must be an object.');
    }
  }
  const base =
    existingAttributes && typeof existingAttributes === 'object' && !Array.isArray(existingAttributes)
      ? (existingAttributes as Record<string, unknown>)
      : {};
  const patch = (rawPatchAttributes ?? {}) as Record<string, unknown>;
  const checked = validateCatalogueAttributes(category, { ...base, ...patch });
  if (!checked.ok) throw new CatalogueValidationError(checked.error);
  return checked.value;
}

function fail(res: Response, e: unknown) {
  if (e instanceof CatalogueValidationError) {
    return res.status(400).json({ error: e.message, code: 'INVALID_CATALOGUE_ATTRIBUTES' });
  }
  const m = classifyHttpError(e, { treatInvalidInputAs400: true });
  return res.status(m.status).json({ error: m.message, code: m.code });
}

export function createCatalogueRouter(
  pool: StrictPgPool,
  config: JwtAuthConfig,
  discoveryPublisher: DiscoveryEventPublisher = NOOP_DISCOVERY_PUBLISHER
): Router {
  const router = Router();

  router.get('/catalogue/products', async (req, res) => {
    try {
      const parsed = parsePublicCatalogueProductsQuery((req.query || {}) as Record<string, unknown>);
      if (!parsed.ok) {
        return res.status(400).json({ error: parsed.error, code: 'INVALID_CATALOGUE_FILTER' });
      }
      const { category, q, limit, offset } = parsed.value;
      const r = await pool.query(
        `WITH filtered AS (
           SELECT p.id, p.name, p.normalized_name, p.brand, p.category, p.description, p.barcode, p.image_url, p.attributes, p.created_at
           FROM catalogue_products p
           WHERE p.status = 'ACTIVE'
             AND p.category NOT IN ('FRESH_PRODUCE', 'SNACKS')
             AND ($1::text IS NULL OR p.category = $1)
             AND (
               $2::text IS NULL
               OR p.name ILIKE ('%' || $2 || '%') ESCAPE '\\'
               OR COALESCE(p.brand, '') ILIKE ('%' || $2 || '%') ESCAPE '\\'
               OR COALESCE(p.barcode, '') ILIKE ('%' || $2 || '%') ESCAPE '\\'
             )
         ),
         counted AS (
           SELECT COUNT(*)::int AS total_count FROM filtered
         ),
         paged AS (
           SELECT id, name, normalized_name, brand, category, description, barcode, image_url, attributes, created_at
           FROM filtered
           ORDER BY normalized_name ASC, created_at DESC, id ASC
           LIMIT $3 OFFSET $4
         )
         SELECT c.total_count,
                p.id, p.name, p.brand, p.category, p.description, p.barcode, p.image_url, p.attributes, p.created_at,
                COALESCE(
                  json_agg(
                    json_build_object(
                      'id', v.id,
                      'name', v.name,
                      'barcode', v.barcode,
                      'attributes', v.attributes
                    )
                    ORDER BY v.created_at ASC, v.name ASC, v.id ASC
                  ) FILTER (WHERE v.id IS NOT NULL),
                  '[]'::json
                ) AS variants
         FROM counted c
         LEFT JOIN paged p ON true
         LEFT JOIN catalogue_product_variants v ON v.product_id = p.id AND v.status = 'ACTIVE'
         GROUP BY c.total_count, p.id, p.name, p.normalized_name, p.brand, p.category, p.description, p.barcode, p.image_url, p.attributes, p.created_at
         ORDER BY p.normalized_name ASC NULLS LAST, p.created_at DESC NULLS LAST, p.id ASC NULLS LAST`,
        [category, q, limit, offset]
      );

      const totalCount = Number(r.rows[0]?.total_count ?? 0);
      const products = r.rows
        .filter((row) => row.id !== null)
        .map(({ total_count: _tc, ...product }) => product);

      return res.json({
        success: true,
        totalCount,
        limit,
        offset,
        products
      });
    } catch (e) {
      return fail(res, e);
    }
  });

  router.get('/catalogue/products/:productId', async (req, res) => {
    try {
      const productId = String(req.params.productId || '').trim();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(productId)) {
        return res.status(400).json({ error: 'Invalid productId parameter.', code: 'INVALID_PRODUCT_ID' });
      }
      const r = await pool.query(
        `SELECT p.*,
                COALESCE(
                  json_agg(
                    json_build_object('id',v.id,'name',v.name,'barcode',v.barcode,'attributes',v.attributes)
                    ORDER BY v.created_at ASC, v.name ASC, v.id ASC
                  ) FILTER(WHERE v.id IS NOT NULL),
                  '[]'::json
                ) AS variants
         FROM catalogue_products p
         LEFT JOIN catalogue_product_variants v ON v.product_id=p.id AND v.status='ACTIVE'
         WHERE p.id=$1 AND p.status='ACTIVE'
         GROUP BY p.id`,
        [productId]
      );
      if (!r.rows.length) {
        return res.status(404).json({ error: 'Catalogue product not found.', code: 'CATALOGUE_PRODUCT_NOT_FOUND' });
      }
      return res.json({ success: true, product: r.rows[0] });
    } catch (e) {
      return fail(res, e);
    }
  });

  // Public eligible-store discovery: only open, Admin-KYC-approved stores with active eligible listings.
  // Supports optional spatial filtering via earthdistance (cube/earthdistance GiST indexes) with
  // progressive tiered discovery radius (2 km -> 3 km -> max 5 km) and strict separation of
  // discovery radius vs merchant delivery radius vs platform delivery coverage.
  router.get('/catalogue/stores', async (req, res) => {
    try {
      const parsed = parsePublicCatalogueStoresQuery((req.query || {}) as Record<string, unknown>);
      if (!parsed.ok) {
        return res.status(400).json({ error: parsed.error, code: 'INVALID_CATALOGUE_FILTER' });
      }
      const { category, productId, q, lat, lng, radiusKm, limit, offset } = parsed.value;
      const hasCoordinates = lat !== null && lng !== null;

      if (hasCoordinates) {
        const appliedRadiusKm = radiusKm ?? INITIAL_DISCOVERY_RADIUS_KM;
        const maxRadiusMeters = Math.min(MAX_DISCOVERY_RADIUS_KM, appliedRadiusKm) * 1000;
        const initialRadiusMeters = INITIAL_DISCOVERY_RADIUS_KM * 1000;
        const r = await pool.query(
          `WITH candidate_stores AS (
             SELECT m.id,
                    m.business_name,
                    m.category,
                    COALESCE(sop.approved_address, m.address) AS address,
                    COALESCE(sop.approved_pincode, m.pincode) AS pincode,
                    COALESCE(sop.approved_latitude, m.latitude)::float AS latitude,
                    COALESCE(sop.approved_longitude, m.longitude)::float AS longitude,
                    m.is_open,
                    m.rating::float AS rating,
                    round(
                      earth_distance(
                        ll_to_earth(
                          COALESCE(sop.approved_latitude, m.latitude)::float8,
                          COALESCE(sop.approved_longitude, m.longitude)::float8
                        ),
                        ll_to_earth($4::float8, $5::float8)
                      )::numeric,
                      1
                    )::float AS distance_meters
             FROM merchants m
             JOIN store_onboarding_profiles sop ON sop.merchant_id = m.id
             WHERE m.is_open = true
               AND sop.status = 'APPROVED'
               AND COALESCE(sop.approved_latitude, m.latitude) IS NOT NULL
               AND COALESCE(sop.approved_longitude, m.longitude) IS NOT NULL
               AND NOT (
                 COALESCE(sop.approved_latitude, m.latitude) = 0
                 AND COALESCE(sop.approved_longitude, m.longitude) = 0
               )
               AND (
                 (
                   sop.approved_latitude IS NOT NULL
                   AND sop.approved_longitude IS NOT NULL
                   AND earth_box(ll_to_earth($4::float8, $5::float8), $8::float8)
                       @> ll_to_earth(sop.approved_latitude, sop.approved_longitude)
                 )
                 OR (
                   sop.approved_latitude IS NULL
                   AND earth_box(ll_to_earth($4::float8, $5::float8), $8::float8)
                       @> ll_to_earth(m.latitude, m.longitude)
                 )
               )
               AND earth_distance(
                     ll_to_earth(
                       COALESCE(sop.approved_latitude, m.latitude)::float8,
                       COALESCE(sop.approved_longitude, m.longitude)::float8
                     ),
                     ll_to_earth($4::float8, $5::float8)
                   ) <= $8::float8
           ),
           eligible_listings AS (
             SELECT cs.id AS merchant_id,
                    l.id AS listing_id,
                    l.title,
                    l.price::float AS price,
                    l.images,
                    p.image_url AS global_image_url,
                    COALESCE(
                      NULLIF(ssp.images, '[]'::jsonb),
                      CASE
                        WHEN p.image_url IS NOT NULL AND btrim(p.image_url) <> ''
                          THEN jsonb_build_array(p.image_url)
                        ELSE '[]'::jsonb
                      END
                    ) AS product_images,
                    l.is_available,
                    l.catalogue_product_id,
                    l.catalogue_variant_id,
                    l.store_specific_product_id,
                    l.store_specific_variant_id,
                    COALESCE(cv.name, ssv.name) AS variant_name,
                    COALESCE(p.category, ssp.category) AS product_category,
                    CASE
                      WHEN l.status <> 'ACTIVE' OR l.is_available = false THEN 'LISTING_UNAVAILABLE'
                      WHEN inv.listing_id IS NULL THEN 'NOT_TRACKED'
                      WHEN inv.available_quantity > 0 THEN 'AVAILABLE'
                      ELSE 'OUT_OF_STOCK'
                    END AS availability_status,
                    l.created_at AS listing_created_at
             FROM candidate_stores cs
             JOIN store_product_listings l ON l.merchant_id = cs.id
             LEFT JOIN store_listing_inventory inv
                    ON inv.listing_id = l.id AND inv.merchant_id = l.merchant_id
             LEFT JOIN catalogue_products p ON p.id = l.catalogue_product_id
             LEFT JOIN catalogue_product_variants cv ON cv.id = l.catalogue_variant_id
             LEFT JOIN store_specific_products ssp ON ssp.id = l.store_specific_product_id
             LEFT JOIN store_specific_product_variants ssv ON ssv.id = l.store_specific_variant_id
             WHERE l.status = 'ACTIVE'
               AND l.is_available = true
               AND (
                 (l.catalogue_product_id IS NOT NULL AND p.status = 'ACTIVE' AND (l.catalogue_variant_id IS NULL OR cv.status = 'ACTIVE'))
                 OR
                 (l.store_specific_product_id IS NOT NULL AND ssp.status = 'ACTIVE' AND (l.store_specific_variant_id IS NULL OR ssv.status = 'ACTIVE'))
               )
               AND COALESCE(p.category, ssp.category) NOT IN ('FRESH_PRODUCE', 'SNACKS')
               AND ($1::text IS NULL OR COALESCE(p.category, ssp.category) = $1)
               AND ($2::uuid IS NULL OR l.catalogue_product_id = $2)
               AND (
                 $3::text IS NULL
                 OR cs.business_name ILIKE ('%' || $3 || '%') ESCAPE '\\'
                 OR cs.address ILIKE ('%' || $3 || '%') ESCAPE '\\'
                 OR cs.pincode ILIKE ('%' || $3 || '%') ESCAPE '\\'
                 OR l.title ILIKE ('%' || $3 || '%') ESCAPE '\\'
                 OR COALESCE(p.name, ssp.name) ILIKE ('%' || $3 || '%') ESCAPE '\\'
                 OR COALESCE(p.brand, '') ILIKE ('%' || $3 || '%') ESCAPE '\\'
               )
           ),
           grouped_stores AS (
             SELECT cs.id,
                    cs.business_name,
                    cs.category,
                    cs.address,
                    cs.pincode,
                    cs.latitude,
                    cs.longitude,
                    cs.is_open,
                    cs.rating,
                    cs.distance_meters,
                    COUNT(el.listing_id)::int AS active_listing_count,
                    COUNT(el.listing_id) FILTER (WHERE el.availability_status = 'AVAILABLE')::int AS available_listing_count,
                    MIN(el.price)::float AS min_price,
                    MAX(el.price)::float AS max_price,
                    ARRAY_AGG(DISTINCT el.product_category ORDER BY el.product_category) AS matched_categories,
                    json_agg(
                      json_build_object(
                        'id', el.listing_id,
                        'title', el.title,
                        'price', el.price,
                        'images', el.images,
                        'product_images', el.product_images,
                        'global_image_url', el.global_image_url,
                        'is_available', el.is_available,
                        'availability_status', el.availability_status,
                        'category', el.product_category,
                        'catalogue_product_id', el.catalogue_product_id,
                        'catalogue_variant_id', el.catalogue_variant_id,
                        'store_specific_product_id', el.store_specific_product_id,
                        'store_specific_variant_id', el.store_specific_variant_id,
                        'variant_name', el.variant_name
                      )
                      ORDER BY el.listing_created_at DESC, el.listing_id ASC
                    ) AS all_matched_listings
             FROM eligible_listings el
             JOIN candidate_stores cs ON cs.id = el.merchant_id
             GROUP BY cs.id, cs.business_name, cs.category, cs.address, cs.pincode,
                      cs.latitude, cs.longitude, cs.is_open, cs.rating, cs.distance_meters
             HAVING COUNT(el.listing_id) FILTER (WHERE el.availability_status IN ('AVAILABLE', 'NOT_TRACKED')) > 0
           ),
           counted AS (
             SELECT COUNT(*)::int AS total_count,
                    COUNT(*) FILTER (WHERE distance_meters <= $9::float8)::int AS within_initial_count,
                    COUNT(*) FILTER (WHERE distance_meters > $9::float8)::int AS beyond_initial_count
             FROM grouped_stores
           ),
           paged AS (
             SELECT id, business_name, category, address, pincode, latitude, longitude, is_open, rating,
                    distance_meters, active_listing_count, available_listing_count,
                    min_price, max_price, matched_categories, all_matched_listings
             FROM grouped_stores
             ORDER BY distance_meters ASC, rating DESC NULLS LAST, business_name ASC, id ASC
             LIMIT $6 OFFSET $7
           )
           SELECT c.total_count,
                  c.within_initial_count,
                  c.beyond_initial_count,
                  p.id, p.business_name, p.category, p.address, p.pincode, p.latitude, p.longitude,
                  p.is_open, p.rating, p.distance_meters, p.active_listing_count, p.available_listing_count,
                  p.min_price, p.max_price, p.matched_categories, p.all_matched_listings
           FROM counted c
           LEFT JOIN paged p ON true
           ORDER BY p.distance_meters ASC NULLS LAST, p.rating DESC NULLS LAST, p.business_name ASC NULLS LAST, p.id ASC NULLS LAST`,
          [category, productId, q, lat, lng, limit, offset, maxRadiusMeters, initialRadiusMeters]
        );

        const totalCount = Number(r.rows[0]?.total_count ?? 0);
        const withinInitialCount = Number(r.rows[0]?.within_initial_count ?? 0);
        const beyondInitialCount = Number(r.rows[0]?.beyond_initial_count ?? 0);
        const expanded = appliedRadiusKm > INITIAL_DISCOVERY_RADIUS_KM;

        const stores = r.rows
          .filter((row) => row.id !== null)
          .map((row) => {
            const distanceMeters = Number(row.distance_meters);
            const withinInitial = distanceMeters <= initialRadiusMeters;
            return {
              id: row.id,
              business_name: row.business_name,
              category: row.category,
              address: row.address,
              pincode: row.pincode,
              latitude: row.latitude,
              longitude: row.longitude,
              is_open: Boolean(row.is_open),
              rating: row.rating,
              distance_meters: distanceMeters,
              within_initial_radius: withinInitial,
              discovery_band: withinInitial ? ('WITHIN_2_KM' as const) : ('EXPANDED_2_TO_5_KM' as const),
              active_listing_count: row.active_listing_count,
              available_listing_count: row.available_listing_count ?? 0,
              min_price: row.min_price,
              max_price: row.max_price,
              matched_categories: row.matched_categories || [],
              sample_listings: Array.isArray(row.all_matched_listings) ? row.all_matched_listings.slice(0, 3) : [],
              eligibility: {
                withinDiscoveryRadius: true,
                discoveryRadiusKm: appliedRadiusKm,
                merchantDeliveryEligible: null,
                platformCoverageEligible: null,
                deliveryEligibilityStatus: 'UNVERIFIED' as const
              }
            };
          });

        return res.json({
          success: true,
          totalCount,
          limit,
          offset,
          discovery: {
            mode: 'SPATIAL' as const,
            latitude: lat,
            longitude: lng,
            requestedRadiusKm: radiusKm,
            initialRadiusKm: INITIAL_DISCOVERY_RADIUS_KM,
            expandedRadiusKm: EXPANDED_DISCOVERY_RADIUS_KM,
            maxRadiusKm: MAX_DISCOVERY_RADIUS_KM,
            appliedRadiusKm,
            expanded,
            withinInitialCount,
            beyondInitialCount,
            distanceMetric: 'STRAIGHT_LINE_EARTH_DISTANCE' as const,
            eligibility: {
              merchantDeliveryRadiusSupported: false,
              platformDeliveryCoverageSupported: false,
              deliveryEligibilityStatus: 'UNVERIFIED' as const,
              note: expanded
                ? `Showing eligible stores within ${appliedRadiusKm} km straight-line radius (including additional stores between ${INITIAL_DISCOVERY_RADIUS_KM} km and ${MAX_DISCOVERY_RADIUS_KM} km).`
                : `Showing eligible stores within the default ${INITIAL_DISCOVERY_RADIUS_KM} km straight-line radius. You can expand up to ${MAX_DISCOVERY_RADIUS_KM} km.`
            }
          },
          stores
        });
      }

      const r = await pool.query(
        `WITH eligible_listings AS (
           SELECT l.id AS listing_id,
                  l.merchant_id,
                  l.title,
                  l.price::float AS price,
                  l.images,
                  p.image_url AS global_image_url,
                  COALESCE(
                    NULLIF(ssp.images, '[]'::jsonb),
                    CASE
                      WHEN p.image_url IS NOT NULL AND btrim(p.image_url) <> ''
                        THEN jsonb_build_array(p.image_url)
                      ELSE '[]'::jsonb
                    END
                  ) AS product_images,
                  l.is_available,
                  l.catalogue_product_id,
                  l.catalogue_variant_id,
                  l.store_specific_product_id,
                  l.store_specific_variant_id,
                  COALESCE(cv.name, ssv.name) AS variant_name,
                  COALESCE(p.category, ssp.category) AS product_category,
                  CASE
                    WHEN l.status <> 'ACTIVE' OR l.is_available = false THEN 'LISTING_UNAVAILABLE'
                    WHEN inv.listing_id IS NULL THEN 'NOT_TRACKED'
                    WHEN inv.available_quantity > 0 THEN 'AVAILABLE'
                    ELSE 'OUT_OF_STOCK'
                  END AS availability_status,
                  l.created_at AS listing_created_at
           FROM store_product_listings l
           JOIN merchants m ON m.id = l.merchant_id
           JOIN store_onboarding_profiles sop ON sop.merchant_id = m.id
           LEFT JOIN store_listing_inventory inv
                  ON inv.listing_id = l.id AND inv.merchant_id = l.merchant_id
           LEFT JOIN catalogue_products p ON p.id = l.catalogue_product_id
           LEFT JOIN catalogue_product_variants cv ON cv.id = l.catalogue_variant_id
           LEFT JOIN store_specific_products ssp ON ssp.id = l.store_specific_product_id
           LEFT JOIN store_specific_product_variants ssv ON ssv.id = l.store_specific_variant_id
           WHERE m.is_open = true
             AND sop.status = 'APPROVED'
             AND l.status = 'ACTIVE'
             AND l.is_available = true
             AND (
               (l.catalogue_product_id IS NOT NULL AND p.status = 'ACTIVE' AND (l.catalogue_variant_id IS NULL OR cv.status = 'ACTIVE'))
               OR
               (l.store_specific_product_id IS NOT NULL AND ssp.status = 'ACTIVE' AND (l.store_specific_variant_id IS NULL OR ssv.status = 'ACTIVE'))
             )
             AND COALESCE(p.category, ssp.category) NOT IN ('FRESH_PRODUCE', 'SNACKS')
             AND ($1::text IS NULL OR COALESCE(p.category, ssp.category) = $1)
             AND ($2::uuid IS NULL OR l.catalogue_product_id = $2)
             AND (
               $3::text IS NULL
               OR m.business_name ILIKE ('%' || $3 || '%') ESCAPE '\\'
               OR COALESCE(sop.approved_address, m.address) ILIKE ('%' || $3 || '%') ESCAPE '\\'
               OR COALESCE(sop.approved_pincode, m.pincode) ILIKE ('%' || $3 || '%') ESCAPE '\\'
               OR l.title ILIKE ('%' || $3 || '%') ESCAPE '\\'
               OR COALESCE(p.name, ssp.name) ILIKE ('%' || $3 || '%') ESCAPE '\\'
               OR COALESCE(p.brand, '') ILIKE ('%' || $3 || '%') ESCAPE '\\'
             )
         ),
         grouped_stores AS (
           SELECT m.id,
                  m.business_name,
                  m.category,
                  COALESCE(sop.approved_address, m.address) AS address,
                  COALESCE(sop.approved_pincode, m.pincode) AS pincode,
                  COALESCE(sop.approved_latitude, m.latitude)::float AS latitude,
                  COALESCE(sop.approved_longitude, m.longitude)::float AS longitude,
                  m.is_open,
                  m.rating::float AS rating,
                  COUNT(el.listing_id)::int AS active_listing_count,
                  COUNT(el.listing_id) FILTER (WHERE el.availability_status = 'AVAILABLE')::int AS available_listing_count,
                  MIN(el.price)::float AS min_price,
                  MAX(el.price)::float AS max_price,
                  ARRAY_AGG(DISTINCT el.product_category ORDER BY el.product_category) AS matched_categories,
                  json_agg(
                    json_build_object(
                      'id', el.listing_id,
                      'title', el.title,
                      'price', el.price,
                      'images', el.images,
                      'product_images', el.product_images,
                      'global_image_url', el.global_image_url,
                      'is_available', el.is_available,
                      'availability_status', el.availability_status,
                      'category', el.product_category,
                      'catalogue_product_id', el.catalogue_product_id,
                      'catalogue_variant_id', el.catalogue_variant_id,
                      'store_specific_product_id', el.store_specific_product_id,
                      'store_specific_variant_id', el.store_specific_variant_id,
                      'variant_name', el.variant_name
                    )
                    ORDER BY el.listing_created_at DESC, el.listing_id ASC
                  ) AS all_matched_listings
           FROM eligible_listings el
           JOIN merchants m ON m.id = el.merchant_id
           JOIN store_onboarding_profiles sop ON sop.merchant_id = m.id
           GROUP BY m.id, m.business_name, m.category,
                    sop.approved_address, m.address,
                    sop.approved_pincode, m.pincode,
                    sop.approved_latitude, m.latitude,
                    sop.approved_longitude, m.longitude,
                    m.is_open, m.rating
           HAVING COUNT(el.listing_id) FILTER (WHERE el.availability_status IN ('AVAILABLE', 'NOT_TRACKED')) > 0
         ),
         counted AS (
           SELECT COUNT(*)::int AS total_count FROM grouped_stores
         ),
         paged AS (
           SELECT id, business_name, category, address, pincode, latitude, longitude, is_open, rating,
                  active_listing_count, available_listing_count,
                  min_price, max_price, matched_categories, all_matched_listings
           FROM grouped_stores
           ORDER BY rating DESC NULLS LAST, business_name ASC, id ASC
           LIMIT $4 OFFSET $5
         )
         SELECT c.total_count,
                p.id, p.business_name, p.category, p.address, p.pincode, p.latitude, p.longitude,
                p.is_open, p.rating, p.active_listing_count, p.available_listing_count,
                p.min_price, p.max_price, p.matched_categories, p.all_matched_listings
         FROM counted c
         LEFT JOIN paged p ON true
         ORDER BY p.rating DESC NULLS LAST, p.business_name ASC, p.id ASC`,
        [category, productId, q, limit, offset]
      );

      const totalCount = Number(r.rows[0]?.total_count ?? 0);
      const stores = r.rows
        .filter((row) => row.id !== null)
        .map((row) => ({
          id: row.id,
          business_name: row.business_name,
          category: row.category,
          address: row.address,
          pincode: row.pincode,
          latitude: row.latitude,
          longitude: row.longitude,
          is_open: Boolean(row.is_open),
          rating: row.rating,
          distance_meters: null,
          active_listing_count: row.active_listing_count,
          available_listing_count: row.available_listing_count ?? 0,
          min_price: row.min_price,
          max_price: row.max_price,
          matched_categories: row.matched_categories || [],
          sample_listings: Array.isArray(row.all_matched_listings) ? row.all_matched_listings.slice(0, 3) : [],
          eligibility: {
            withinDiscoveryRadius: null,
            discoveryRadiusKm: null,
            merchantDeliveryEligible: null,
            platformCoverageEligible: null,
            deliveryEligibilityStatus: 'UNVERIFIED' as const
          }
        }));

      return res.json({
        success: true,
        totalCount,
        limit,
        offset,
        discovery: {
          mode: 'UNSCOPED' as const,
          latitude: null,
          longitude: null,
          requestedRadiusKm: null,
          initialRadiusKm: INITIAL_DISCOVERY_RADIUS_KM,
          expandedRadiusKm: EXPANDED_DISCOVERY_RADIUS_KM,
          maxRadiusKm: MAX_DISCOVERY_RADIUS_KM,
          appliedRadiusKm: null,
          expanded: false,
          distanceMetric: null,
          eligibility: {
            merchantDeliveryRadiusSupported: false,
            platformDeliveryCoverageSupported: false,
            deliveryEligibilityStatus: 'UNVERIFIED' as const,
            note: 'No location coordinates supplied; showing eligible platform stores by text/category filters without distance filtering or delivery confirmation.'
          }
        },
        stores
      });
    } catch (e) {
      return fail(res, e);
    }
  });

  // Public store storefront listings: only open, Admin-KYC-approved stores with ACTIVE products/variants.
  router.get('/catalogue/stores/:storeId/listings', async (req, res) => {
    try {
      const storeId = String(req.params.storeId || '').trim();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(storeId)) {
        return res.status(400).json({ error: 'Invalid storeId parameter.', code: 'INVALID_STORE_ID' });
      }
      const parsed = parsePublicStoreListingsQuery((req.query || {}) as Record<string, unknown>);
      if (!parsed.ok) {
        return res.status(400).json({ error: parsed.error, code: 'INVALID_CATALOGUE_FILTER' });
      }
      const { category, q, limit, offset } = parsed.value;

      const storeRes = await pool.query(
        `SELECT m.id,
                m.business_name,
                m.category,
                COALESCE(sop.approved_address, m.address) AS address,
                COALESCE(sop.approved_pincode, m.pincode) AS pincode,
                m.is_open,
                sop.status AS onboarding_status
         FROM merchants m
         LEFT JOIN store_onboarding_profiles sop ON sop.merchant_id = m.id
         WHERE m.id = $1`,
        [storeId]
      );

      const storeRow = storeRes.rows[0] || null;
      const isApproved = storeRow?.onboarding_status === 'APPROVED';
      const isOpen = Boolean(storeRow?.is_open);
      const isEligible = Boolean(storeRow && isApproved && isOpen);
      const publicStore = storeRow
        ? {
            id: storeRow.id,
            business_name: storeRow.business_name,
            category: storeRow.category,
            address: storeRow.address,
            pincode: storeRow.pincode,
            is_open: isOpen,
            eligible: isEligible,
            unavailable_reason: !isApproved ? 'NOT_APPROVED' : !isOpen ? 'STORE_CLOSED' : null
          }
        : null;

      if (!isEligible) {
        return res.json({
          success: true,
          store: publicStore,
          totalCount: 0,
          limit,
          offset,
          listings: []
        });
      }

      const r = await pool.query(
        `WITH filtered AS (
           SELECT l.id, l.title, l.description_override, l.price::float, l.images, l.is_available, l.created_at,
                  l.catalogue_product_id, l.catalogue_variant_id,
                  l.store_specific_product_id, l.store_specific_variant_id,
                  COALESCE(p.name, ssp.name) AS product_name,
                  p.name AS global_name,
                  ssp.name AS store_product_name,
                  p.brand,
                  p.image_url AS global_image_url,
                  COALESCE(p.category, ssp.category) AS category,
                  COALESCE(cv.name, ssv.name) AS variant_name,
                  COALESCE(p.description, ssp.description) AS product_description,
                  COALESCE(cv.attributes, p.attributes, ssv.attributes, ssp.attributes, '{}'::jsonb) AS attributes,
                  COALESCE(
                    NULLIF(ssp.images, '[]'::jsonb),
                    CASE
                      WHEN p.image_url IS NOT NULL AND btrim(p.image_url) <> ''
                        THEN jsonb_build_array(p.image_url)
                      ELSE '[]'::jsonb
                    END
                  ) AS product_images,
                  CASE
                    WHEN l.status <> 'ACTIVE' OR l.is_available = false THEN 'LISTING_UNAVAILABLE'
                    WHEN inv.listing_id IS NULL THEN 'NOT_TRACKED'
                    WHEN inv.available_quantity > 0 THEN 'AVAILABLE'
                    ELSE 'OUT_OF_STOCK'
                  END AS availability_status
           FROM store_product_listings l
           JOIN merchants m ON m.id = l.merchant_id
           JOIN store_onboarding_profiles sop ON sop.merchant_id = m.id
           LEFT JOIN store_listing_inventory inv
                  ON inv.listing_id = l.id AND inv.merchant_id = l.merchant_id
           LEFT JOIN catalogue_products p ON p.id = l.catalogue_product_id
           LEFT JOIN catalogue_product_variants cv ON cv.id = l.catalogue_variant_id
           LEFT JOIN store_specific_products ssp ON ssp.id = l.store_specific_product_id
           LEFT JOIN store_specific_product_variants ssv ON ssv.id = l.store_specific_variant_id
             WHERE l.merchant_id = $1
               AND l.status = 'ACTIVE'
               AND m.is_open = true
               AND sop.status = 'APPROVED'
               AND (
                 (l.catalogue_product_id IS NOT NULL AND p.status = 'ACTIVE' AND (l.catalogue_variant_id IS NULL OR cv.status = 'ACTIVE'))
                 OR
                 (l.store_specific_product_id IS NOT NULL AND ssp.status = 'ACTIVE' AND (l.store_specific_variant_id IS NULL OR ssv.status = 'ACTIVE'))
               )
               AND COALESCE(p.category, ssp.category) NOT IN ('FRESH_PRODUCE', 'SNACKS')
               AND ($2::text IS NULL OR COALESCE(p.category, ssp.category) = $2)
             AND (
               $3::text IS NULL
               OR l.title ILIKE ('%' || $3 || '%') ESCAPE '\\'
               OR COALESCE(p.name, ssp.name) ILIKE ('%' || $3 || '%') ESCAPE '\\'
               OR COALESCE(p.brand, '') ILIKE ('%' || $3 || '%') ESCAPE '\\'
               OR COALESCE(cv.name, ssv.name, '') ILIKE ('%' || $3 || '%') ESCAPE '\\'
             )
         ),
         counted AS (
           SELECT COUNT(*)::int AS total_count FROM filtered
         ),
         paged AS (
           SELECT * FROM filtered
           ORDER BY created_at DESC, id ASC
           LIMIT $4 OFFSET $5
         )
         SELECT c.total_count, p.*
         FROM counted c
         LEFT JOIN paged p ON true
         ORDER BY p.created_at DESC NULLS LAST, p.id ASC NULLS LAST`,
        [storeId, category, q, limit, offset]
      );

      const totalCount = Number(r.rows[0]?.total_count ?? 0);
      const listings = r.rows
        .filter((row) => row.id !== null)
        .map(({ total_count: _tc, ...listing }) => listing);

      return res.json({
        success: true,
        store: publicStore,
        totalCount,
        limit,
        offset,
        listings
      });
    } catch (e) {
      return fail(res, e);
    }
  });

  const seller = Router({ mergeParams: true });
  seller.use(requireSellerJwt(config));
  seller.use(requireStoreMembership(pool, { requiredPermission: 'INVENTORY_WRITE', getStoreId: (r) => r.params.storeId }));

  seller.get('/listings', async (req: AuthenticatedRequest, res) => {
    try {
      const r = await pool.query(
        `SELECT l.id, l.merchant_id, l.catalogue_product_id, l.catalogue_variant_id,
                l.store_specific_product_id, l.store_specific_variant_id,
                l.title, l.description_override, l.price::float, l.images, l.is_available, l.status,
                l.created_at, l.updated_at,
                p.image_url AS global_image_url,
                COALESCE(
                  NULLIF(ssp.images, '[]'::jsonb),
                  CASE
                    WHEN p.image_url IS NOT NULL AND btrim(p.image_url) <> ''
                      THEN jsonb_build_array(p.image_url)
                    ELSE '[]'::jsonb
                  END
                ) AS product_images,
                COALESCE(p.name, ssp.name) AS product_name,
                COALESCE(p.category, ssp.category) AS category,
                COALESCE(cv.name, ssv.name) AS variant_name
         FROM store_product_listings l
         LEFT JOIN catalogue_products p ON p.id = l.catalogue_product_id
         LEFT JOIN catalogue_product_variants cv ON cv.id = l.catalogue_variant_id
         LEFT JOIN store_specific_products ssp ON ssp.id = l.store_specific_product_id
         LEFT JOIN store_specific_product_variants ssv ON ssv.id = l.store_specific_variant_id
         WHERE l.merchant_id = $1
         ORDER BY l.created_at DESC`,
        [req.storeAccess!.storeId]
      );
      return res.json({ success: true, listings: r.rows });
    } catch (e) {
      return fail(res, e);
    }
  });

  seller.post('/listings', async (req: AuthenticatedRequest, res) => {
    try {
      const b = req.body || {};
      const title = text(b.title, 200);
      const category = text(b.category, 80)?.toUpperCase();
      const price = Number(b.price);
      const globalId = text(b.catalogueProductId, 50);
      const globalVariantId = text(b.catalogueVariantId, 50);
      const storeProductId = text(b.storeSpecificProductId, 50);
      const storeVariantId = text(b.storeSpecificVariantId, 50);

      if (!title || !Number.isFinite(price) || price < 0 || Boolean(globalId) === Boolean(storeProductId)) {
        return res.status(400).json({ error: 'Valid title, price, and exactly one product source are required.', code: 'INVALID_LISTING' });
      }
      if ((globalId && storeVariantId) || (storeProductId && globalVariantId)) {
        return res.status(400).json({ error: 'Variant source must match the selected product source.', code: 'INVALID_LISTING' });
      }
      if (category && !GROCERY_CATEGORIES.has(category)) {
        return res.status(400).json({ error: 'Invalid grocery category.', code: 'INVALID_GROCERY_CATEGORY' });
      }

      let globalImageUrl: string | null = null;
      if (globalId) {
        const g = await pool.query(`SELECT id, image_url FROM catalogue_products WHERE id=$1 AND status='ACTIVE'`, [globalId]);
        if (!g.rows.length) {
          return res.status(404).json({ error: 'Catalogue product not found.', code: 'CATALOGUE_PRODUCT_NOT_FOUND' });
        }
        globalImageUrl = g.rows[0].image_url ? String(g.rows[0].image_url) : null;
        if (globalVariantId) {
          const gv = await pool.query(
            `SELECT id FROM catalogue_product_variants WHERE id=$1 AND product_id=$2 AND status='ACTIVE'`,
            [globalVariantId, globalId]
          );
          if (!gv.rows.length) {
            return res.status(404).json({ error: 'Catalogue variant not found.', code: 'VARIANT_NOT_FOUND' });
          }
        }
      }

      if (storeProductId) {
        const p = await pool.query(
          `SELECT id FROM store_specific_products WHERE id=$1 AND merchant_id=$2 AND status='ACTIVE'`,
          [storeProductId, req.storeAccess!.storeId]
        );
        if (!p.rows.length) {
          return res.status(404).json({ error: 'Store product not found.', code: 'STORE_PRODUCT_NOT_FOUND' });
        }
        if (storeVariantId) {
          const sv = await pool.query(
            `SELECT id FROM store_specific_product_variants WHERE id=$1 AND store_product_id=$2 AND status='ACTIVE'`,
            [storeVariantId, storeProductId]
          );
          if (!sv.rows.length) {
            return res.status(404).json({ error: 'Store variant not found.', code: 'STORE_VARIANT_NOT_FOUND' });
          }
        }
      }

      const r = await pool.query(
        `INSERT INTO store_product_listings(merchant_id,catalogue_product_id,catalogue_variant_id,store_specific_product_id,store_specific_variant_id,title,description_override,price,images,is_available,created_by_seller_account_id)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         RETURNING id,merchant_id,catalogue_product_id,catalogue_variant_id,store_specific_product_id,store_specific_variant_id,title,description_override,price::float,images,is_available,status,created_at,updated_at`,
        [
          req.storeAccess!.storeId,
          globalId || null,
          globalVariantId || null,
          storeProductId || null,
          storeVariantId || null,
          title,
          text(b.descriptionOverride, 2000),
          price,
          JSON.stringify(Array.isArray(b.images) ? b.images.slice(0, 6) : []),
          b.isAvailable !== false,
          req.auth!.sub
        ]
      );
      discoveryPublisher.emitMarketplaceDiscoveryInvalidated({
        storeId: req.storeAccess!.storeId,
        reason: 'LISTING_CREATED'
      });
      return res.status(201).json({
        success: true,
        listing: {
          ...r.rows[0],
          global_image_url: globalImageUrl,
          product_images: globalImageUrl ? [globalImageUrl] : []
        }
      });
    } catch (e: any) {
      if (e?.code === '23505') {
        return res.status(409).json({ error: 'An active listing for this product already exists in this store.', code: 'DUPLICATE_STORE_LISTING' });
      }
      return fail(res, e);
    }
  });

  seller.patch('/listings/:listingId', async (req: AuthenticatedRequest, res) => {
    try {
      const b = req.body || {};
      const title = b.title === undefined ? null : text(b.title, 200);
      if (b.title !== undefined && !title) {
        return res.status(400).json({ error: 'Invalid listing title.', code: 'INVALID_LISTING' });
      }
      const price = b.price === undefined ? null : Number(b.price);
      if (price !== null && (!Number.isFinite(price) || price < 0)) {
        return res.status(400).json({ error: 'Invalid price.', code: 'INVALID_PRICE' });
      }
      const images = b.images === undefined
        ? null
        : Array.isArray(b.images)
          ? JSON.stringify(b.images.slice(0, 6))
          : null;
      if (b.images !== undefined && !Array.isArray(b.images)) {
        return res.status(400).json({ error: 'Images must be an array.', code: 'INVALID_LISTING' });
      }

      const r = await pool.query(
        `UPDATE store_product_listings
         SET title = COALESCE($1, title),
             price = COALESCE($2, price),
             is_available = COALESCE($3, is_available),
             description_override = COALESCE($4, description_override),
             images = COALESCE($5::jsonb, images),
             status = COALESCE($6, status),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $7 AND merchant_id = $8 AND status = 'ACTIVE'
         RETURNING id, merchant_id, title, description_override, price::float, images, is_available, status, updated_at`,
        [
          title,
          price,
          typeof b.isAvailable === 'boolean' ? b.isAvailable : null,
          text(b.descriptionOverride, 2000),
          images,
          b.archive === true ? 'ARCHIVED' : null,
          req.params.listingId,
          req.storeAccess!.storeId
        ]
      );
      if (!r.rows.length) {
        return res.status(404).json({ error: 'Listing not found.', code: 'LISTING_NOT_FOUND' });
      }
      discoveryPublisher.emitMarketplaceDiscoveryInvalidated({
        storeId: req.storeAccess!.storeId,
        reason: 'LISTING_UPDATED'
      });
      return res.json({ success: true, listing: r.rows[0] });
    } catch (e) {
      return fail(res, e);
    }
  });

  seller.get('/products', async (req: AuthenticatedRequest, res) => {
    try {
      const r = await pool.query(
        `SELECT id,name,description,category,barcode,attributes,images,status,created_at
         FROM store_specific_products
         WHERE merchant_id=$1
         ORDER BY created_at DESC`,
        [req.storeAccess!.storeId]
      );
      return res.json({ success: true, products: r.rows });
    } catch (e) {
      return fail(res, e);
    }
  });

  seller.get('/products/:productId', async (req: AuthenticatedRequest, res) => {
    try {
      const r = await pool.query(
        `SELECT p.id, p.merchant_id, p.name, p.normalized_name, p.description, p.category, p.barcode, p.attributes, p.images, p.status, p.created_at, p.updated_at,
                COALESCE(
                  json_agg(
                    json_build_object('id', v.id, 'store_product_id', v.store_product_id, 'name', v.name, 'barcode', v.barcode, 'attributes', v.attributes, 'status', v.status, 'created_at', v.created_at)
                    ORDER BY v.created_at ASC, v.name ASC
                  ) FILTER (WHERE v.id IS NOT NULL),
                  '[]'::json
                ) AS variants
         FROM store_specific_products p
         LEFT JOIN store_specific_product_variants v ON v.store_product_id = p.id
         WHERE p.id = $1 AND p.merchant_id = $2
         GROUP BY p.id`,
        [req.params.productId, req.storeAccess!.storeId]
      );
      if (!r.rows.length) {
        return res.status(404).json({ error: 'Store product not found.', code: 'STORE_PRODUCT_NOT_FOUND' });
      }
      return res.json({ success: true, product: r.rows[0] });
    } catch (e) {
      return fail(res, e);
    }
  });

  seller.post('/products', async (req: AuthenticatedRequest, res) => {
    try {
      const b = req.body || {};
      const name = text(b.name, 200);
      const category = text(b.category, 80)?.toUpperCase();
      if (!name || !category || !GROCERY_CATEGORIES.has(category)) {
        return res.status(400).json({ error: 'Valid grocery name and category required.', code: 'INVALID_STORE_PRODUCT' });
      }
      const attributes = attrs(category, b.attributes ?? {});
      const product = await withPgTransaction(pool, async (c) => {
        const membership = await c.query(
          `SELECT sm.role FROM store_memberships sm JOIN seller_accounts sa ON sa.id=sm.seller_account_id WHERE sm.seller_account_id=$1 AND sm.merchant_id=$2 AND sm.status='ACTIVE' AND sa.status='ACTIVE' FOR UPDATE OF sm`,
          [req.auth!.sub, req.storeAccess!.storeId]
        );
        const role = membership.rows[0]?.role;
        if (!isValidStoreMembershipRole(role) || !hasStorePermission(role, 'INVENTORY_WRITE')) return null;
        const inserted = await c.query(
          `INSERT INTO store_specific_products(merchant_id,name,normalized_name,description,category,barcode,attributes,images,created_by_seller_account_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
          [req.storeAccess!.storeId, name, norm(name), text(b.description, 4000), category, text(b.barcode, 80), JSON.stringify(attributes), JSON.stringify(Array.isArray(b.images) ? b.images.slice(0, 6) : []), req.auth!.sub]
        );
        return inserted.rows[0];
      });
      if (!product) {
        return res.status(403).json({ error: 'Seller account does not have membership for this store.', code: 'STORE_ACCESS_DENIED' });
      }
      return res.status(201).json({ success: true, product });
    } catch (e: any) {
      if (e?.code === '23505') {
        return res.status(409).json({ error: 'Duplicate store product name or barcode.', code: 'DUPLICATE_STORE_PRODUCT' });
      }
      return fail(res, e);
    }
  });

  seller.patch('/products/:productId', async (req: AuthenticatedRequest, res) => {
    try {
      const b = req.body || {};
      const name = b.name === undefined ? null : text(b.name, 200);
      const requestedCategory = b.category === undefined ? null : text(b.category, 80)?.toUpperCase();
      if ((b.name !== undefined && !name) || (requestedCategory && !GROCERY_CATEGORIES.has(requestedCategory))) {
        return res.status(400).json({ error: 'Invalid product values.', code: 'INVALID_STORE_PRODUCT' });
      }
      const product = await withPgTransaction(pool, async (c) => {
        const existing = await c.query(
          `SELECT * FROM store_specific_products WHERE id=$1 AND merchant_id=$2 AND status='ACTIVE' FOR UPDATE`,
          [req.params.productId, req.storeAccess!.storeId]
        );
        if (!existing.rows.length) return null;
        const row = existing.rows[0];
        const category = requestedCategory || String(row.category);
        const validatedAttrs = mergeAndValidatePatchAttributes(category, row.attributes, b.attributes);
        const updated = await c.query(
          `UPDATE store_specific_products SET name=COALESCE($1,name),normalized_name=COALESCE($2,normalized_name),description=COALESCE($3,description),category=COALESCE($4,category),barcode=COALESCE($5,barcode),attributes=$6,images=COALESCE($7,images),status=CASE WHEN $8 THEN 'ARCHIVED' ELSE status END,updated_at=CURRENT_TIMESTAMP WHERE id=$9 RETURNING *`,
          [name, name ? norm(name) : null, text(b.description, 4000), requestedCategory, text(b.barcode, 80), JSON.stringify(validatedAttrs), b.images === undefined ? null : JSON.stringify(Array.isArray(b.images) ? b.images.slice(0, 6) : []), b.archive === true, req.params.productId]
        );
        return updated.rows[0];
      });
      if (!product) {
        return res.status(404).json({ error: 'Store product not found.', code: 'STORE_PRODUCT_NOT_FOUND' });
      }
      discoveryPublisher.emitMarketplaceDiscoveryInvalidated({
        storeId: req.storeAccess!.storeId,
        reason: 'STORE_PRODUCT_UPDATED'
      });
      return res.json({ success: true, product });
    } catch (e: any) {
      if (e?.code === '23505') {
        return res.status(409).json({ error: 'Duplicate store product name or barcode.', code: 'DUPLICATE_STORE_PRODUCT' });
      }
      return fail(res, e);
    }
  });

  seller.get('/products/:productId/variants', async (req: AuthenticatedRequest, res) => {
    try {
      const parent = await pool.query(
        `SELECT id FROM store_specific_products WHERE id=$1 AND merchant_id=$2`,
        [req.params.productId, req.storeAccess!.storeId]
      );
      if (!parent.rows.length) {
        return res.status(404).json({ error: 'Store product not found.', code: 'STORE_PRODUCT_NOT_FOUND' });
      }
      const variants = await pool.query(
        `SELECT id, store_product_id, name, normalized_name, barcode, attributes, status, created_at
         FROM store_specific_product_variants
         WHERE store_product_id=$1
         ORDER BY created_at ASC, name ASC`,
        [req.params.productId]
      );
      return res.json({ success: true, variants: variants.rows });
    } catch (e) {
      return fail(res, e);
    }
  });

  seller.post('/products/:productId/variants', async (req: AuthenticatedRequest, res) => {
    try {
      const b = req.body || {};
      const name = text(b.name, 160);
      if (!name) return res.status(400).json({ error: 'Variant name required.', code: 'INVALID_VARIANT' });
      const variant = await withPgTransaction(pool, async (c) => {
        const parent = await c.query(`SELECT id,category,merchant_id FROM store_specific_products WHERE id=$1 AND status='ACTIVE' FOR UPDATE`, [req.params.productId]);
        if (!parent.rows.length || String(parent.rows[0].merchant_id) !== req.storeAccess!.storeId) return null;
        const checked = validateCatalogueAttributes(String(parent.rows[0].category), b.attributes ?? {});
        if (!checked.ok) throw new CatalogueValidationError(checked.error);
        const inserted = await c.query(
          `INSERT INTO store_specific_product_variants(store_product_id,name,normalized_name,barcode,attributes) VALUES($1,$2,$3,$4,$5) RETURNING *`,
          [parent.rows[0].id, name, norm(name), text(b.barcode, 80), JSON.stringify(checked.value)]
        );
        return inserted.rows[0];
      });
      if (!variant) {
        return res.status(404).json({ error: 'Store product not found.', code: 'STORE_PRODUCT_NOT_FOUND' });
      }
      return res.status(201).json({ success: true, variant });
    } catch (e: any) {
      if (e?.code === '23505') {
        return res.status(409).json({ error: 'Duplicate store variant.', code: 'DUPLICATE_STORE_VARIANT' });
      }
      return fail(res, e);
    }
  });

  seller.patch('/products/:productId/variants/:variantId', async (req: AuthenticatedRequest, res) => {
    try {
      const b = req.body || {};
      const name = b.name === undefined ? null : text(b.name, 160);
      if (b.name !== undefined && !name) {
        return res.status(400).json({ error: 'Invalid variant name.', code: 'INVALID_VARIANT' });
      }
      const variant = await withPgTransaction(pool, async (c) => {
        const parent = await c.query(`SELECT id,category FROM store_specific_products WHERE id=$1 AND merchant_id=$2 AND status='ACTIVE' FOR UPDATE`, [req.params.productId, req.storeAccess!.storeId]);
        if (!parent.rows.length) return null;
        const existing = await c.query(`SELECT * FROM store_specific_product_variants WHERE id=$1 AND store_product_id=$2 AND status='ACTIVE' FOR UPDATE`, [req.params.variantId, req.params.productId]);
        if (!existing.rows.length) return null;
        const validatedAttrs = mergeAndValidatePatchAttributes(String(parent.rows[0].category), existing.rows[0].attributes, b.attributes);
        const updated = await c.query(
          `UPDATE store_specific_product_variants SET name=COALESCE($1,name),normalized_name=COALESCE($2,normalized_name),barcode=COALESCE($3,barcode),attributes=$4,status=CASE WHEN $5 THEN 'ARCHIVED' ELSE status END WHERE id=$6 RETURNING *`,
          [name, name ? norm(name) : null, text(b.barcode, 80), JSON.stringify(validatedAttrs), b.archive === true, req.params.variantId]
        );
        return updated.rows[0];
      });
      if (!variant) {
        return res.status(404).json({ error: 'Store variant not found.', code: 'STORE_VARIANT_NOT_FOUND' });
      }
      return res.json({ success: true, variant });
    } catch (e: any) {
      if (e?.code === '23505') {
        return res.status(409).json({ error: 'Duplicate store variant.', code: 'DUPLICATE_STORE_VARIANT' });
      }
      return fail(res, e);
    }
  });

  router.use('/seller/stores/:storeId/catalogue', seller);

  const admin = Router();
  admin.use(requireAdminJwt(pool, config));
  const canReadCatalogue = (req: AuthenticatedRequest, res: Response) => {
    if (!req.adminAuth?.permissions.includes('KYC_QUEUE_READ')) {
      res.status(403).json({ error: 'Administrative permission required.', code: 'ADMIN_PERMISSION_REQUIRED' });
      return false;
    }
    return true;
  };
  const canCurate = (req: AuthenticatedRequest, res: Response) => {
    if (!req.adminAuth?.permissions.includes('KYC_REVIEW_DECIDE')) {
      res.status(403).json({ error: 'Administrative permission required.', code: 'ADMIN_PERMISSION_REQUIRED' });
      return false;
    }
    return true;
  };

  admin.get('/products', async (req: AuthenticatedRequest, res) => {
    try {
      if (!canReadCatalogue(req, res)) return;
      const parsed = parseAdminCatalogueListQuery((req.query || {}) as Record<string, unknown>);
      if (!parsed.ok) {
        return res.status(400).json({ error: parsed.error, code: 'INVALID_CATALOGUE_FILTER' });
      }
      const { status, category, q, limit, offset } = parsed.value;
      const r = await pool.query(
        `WITH filtered AS (
           SELECT p.id, p.name, p.normalized_name, p.brand, p.category, p.description, p.barcode,
                  p.image_url, p.attributes, p.status, p.created_by_type, p.created_at, p.updated_at
           FROM catalogue_products p
           WHERE ($1::text IS NULL OR p.status = $1)
             AND ($2::text IS NULL OR p.category = $2)
             AND (
               $3::text IS NULL
               OR p.name ILIKE ('%' || $3 || '%') ESCAPE '\\'
               OR COALESCE(p.brand, '') ILIKE ('%' || $3 || '%') ESCAPE '\\'
               OR COALESCE(p.barcode, '') ILIKE ('%' || $3 || '%') ESCAPE '\\'
             )
         ),
         counted AS (
           SELECT COUNT(*)::int AS total_count FROM filtered
         ),
         paged AS (
           SELECT id, name, normalized_name, brand, category, description, barcode,
                  image_url, attributes, status, created_by_type, created_at, updated_at
           FROM filtered
           ORDER BY normalized_name ASC, created_at DESC, id ASC
           LIMIT $4 OFFSET $5
         )
         SELECT c.total_count,
                p.id, p.name, p.normalized_name, p.brand, p.category, p.description, p.barcode,
                p.image_url, p.attributes, p.status, p.created_by_type, p.created_at, p.updated_at,
                COUNT(v.id)::int AS variant_count,
                COUNT(v.id) FILTER (WHERE v.status = 'ACTIVE')::int AS active_variant_count,
                COALESCE(
                  json_agg(
                    json_build_object(
                      'id', v.id,
                      'name', v.name,
                      'barcode', v.barcode,
                      'attributes', v.attributes,
                      'status', v.status,
                      'created_at', v.created_at
                    )
                    ORDER BY v.created_at ASC, v.name ASC, v.id ASC
                  ) FILTER (WHERE v.id IS NOT NULL),
                  '[]'::json
                ) AS variants
         FROM counted c
         LEFT JOIN paged p ON true
         LEFT JOIN catalogue_product_variants v ON v.product_id = p.id
         GROUP BY c.total_count, p.id, p.name, p.normalized_name, p.brand, p.category, p.description,
                  p.barcode, p.image_url, p.attributes, p.status, p.created_by_type, p.created_at, p.updated_at
         ORDER BY p.normalized_name ASC NULLS LAST, p.created_at DESC NULLS LAST, p.id ASC NULLS LAST`,
        [status, category, q, limit, offset]
      );

      const totalCount = Number(r.rows[0]?.total_count ?? 0);
      const products = r.rows
        .filter((row) => row.id !== null)
        .map(({ total_count: _tc, ...product }) => product);

      return res.json({
        success: true,
        totalCount,
        limit,
        offset,
        products
      });
    } catch (e) {
      return fail(res, e);
    }
  });

  admin.post('/products', async (req: AuthenticatedRequest, res) => {
    try {
      if (!canCurate(req, res)) return;
      const b = req.body || {};
      const name = text(b.name, 200);
      const category = text(b.category, 80)?.toUpperCase();
      if (!name || !category || !GROCERY_CATEGORIES.has(category)) {
        return res.status(400).json({ error: 'Valid grocery name and category required.', code: 'INVALID_CATALOGUE_PRODUCT' });
      }
      const rawImageUrl = b.imageUrl !== undefined ? b.imageUrl : b.image_url;
      const imageCheck = validateCatalogueImageUrl(rawImageUrl);
      if (!imageCheck.ok) {
        return res.status(400).json({ error: imageCheck.error, code: 'INVALID_CATALOGUE_IMAGE_URL' });
      }
      const attributes = attrs(category, b.attributes ?? {});
      const r = await pool.query(
        `INSERT INTO catalogue_products(name,normalized_name,brand,category,description,barcode,image_url,attributes) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [name, norm(name), text(b.brand, 120), category, text(b.description, 4000), text(b.barcode, 80), imageCheck.value, JSON.stringify(attributes)]
      );
      return res.status(201).json({ success: true, product: r.rows[0] });
    } catch (e: any) {
      if (e?.code === '23505') {
        return res.status(409).json({ error: 'Barcode already belongs to a catalogue product.', code: 'DUPLICATE_BARCODE' });
      }
      return fail(res, e);
    }
  });

  admin.post('/products/:productId/variants', async (req: AuthenticatedRequest, res) => {
    try {
      if (!canCurate(req, res)) return;
      const b = req.body || {};
      const name = text(b.name, 160);
      if (!name) return res.status(400).json({ error: 'Variant name is required.', code: 'INVALID_VARIANT' });
      const variant = await withPgTransaction(pool, async (c) => {
        const product = await c.query(`SELECT id,category FROM catalogue_products WHERE id=$1 AND status='ACTIVE' FOR UPDATE`, [req.params.productId]);
        if (!product.rows.length) return null;
        const checked = validateCatalogueAttributes(String(product.rows[0].category), b.attributes ?? {});
        if (!checked.ok) throw new CatalogueValidationError(checked.error);
        const inserted = await c.query(
          `INSERT INTO catalogue_product_variants(product_id,name,normalized_name,barcode,attributes) VALUES($1,$2,$3,$4,$5) RETURNING *`,
          [product.rows[0].id, name, norm(name), text(b.barcode, 80), JSON.stringify(checked.value)]
        );
        return inserted.rows[0];
      });
      if (!variant) {
        return res.status(404).json({ error: 'Catalogue product not found.', code: 'CATALOGUE_PRODUCT_NOT_FOUND' });
      }
      return res.status(201).json({ success: true, variant });
    } catch (e: any) {
      if (e?.code === '23505') {
        return res.status(409).json({ error: 'Duplicate variant name or barcode.', code: 'DUPLICATE_VARIANT' });
      }
      return fail(res, e);
    }
  });

  admin.patch('/products/:productId', async (req: AuthenticatedRequest, res) => {
    try {
      if (!canCurate(req, res)) return;
      const b = req.body || {};
      const name = b.name === undefined ? null : text(b.name, 200);
      const requestedCategory = b.category === undefined ? null : text(b.category, 80)?.toUpperCase();
      if ((b.name !== undefined && !name) || (requestedCategory !== undefined && requestedCategory !== null && !GROCERY_CATEGORIES.has(requestedCategory)) || (b.category !== undefined && !requestedCategory)) {
        return res.status(400).json({ error: 'Invalid product values.', code: 'INVALID_CATALOGUE_PRODUCT' });
      }
      const hasImageUrlPatch = Object.prototype.hasOwnProperty.call(b, 'imageUrl') || Object.prototype.hasOwnProperty.call(b, 'image_url');
      let nextImageUrl: string | null = null;
      if (hasImageUrlPatch) {
        const rawImageUrl = Object.prototype.hasOwnProperty.call(b, 'imageUrl') ? b.imageUrl : b.image_url;
        const imageCheck = validateCatalogueImageUrl(rawImageUrl);
        if (!imageCheck.ok) {
          return res.status(400).json({ error: imageCheck.error, code: 'INVALID_CATALOGUE_IMAGE_URL' });
        }
        nextImageUrl = imageCheck.value;
      }
      const product = await withPgTransaction(pool, async (c) => {
        const existing = await c.query(`SELECT * FROM catalogue_products WHERE id=$1 AND status='ACTIVE' FOR UPDATE`, [req.params.productId]);
        if (!existing.rows.length) return null;
        const row = existing.rows[0];
        const category = requestedCategory || String(row.category);
        const validatedAttrs = mergeAndValidatePatchAttributes(category, row.attributes, b.attributes);
        const updated = await c.query(
          `UPDATE catalogue_products
           SET name = COALESCE($1, name),
               normalized_name = COALESCE($2, normalized_name),
               brand = COALESCE($3, brand),
               category = COALESCE($4, category),
               description = COALESCE($5, description),
               barcode = COALESCE($6, barcode),
               attributes = $7,
               status = CASE WHEN $8 THEN 'ARCHIVED' ELSE status END,
               image_url = CASE WHEN $10 THEN $11 ELSE image_url END,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $9
           RETURNING *`,
          [
            name,
            name ? norm(name) : null,
            text(b.brand, 120),
            requestedCategory,
            text(b.description, 4000),
            text(b.barcode, 80),
            JSON.stringify(validatedAttrs),
            b.archive === true,
            req.params.productId,
            hasImageUrlPatch,
            nextImageUrl
          ]
        );
        return updated.rows[0];
      });
      if (!product) {
        return res.status(404).json({ error: 'Catalogue product not found.', code: 'CATALOGUE_PRODUCT_NOT_FOUND' });
      }
      discoveryPublisher.emitMarketplaceDiscoveryInvalidated({
        productId: req.params.productId,
        reason: 'GLOBAL_PRODUCT_UPDATED'
      });
      return res.json({ success: true, product });
    } catch (e: any) {
      if (e?.code === '23505') {
        return res.status(409).json({ error: 'Barcode already belongs to a catalogue product.', code: 'DUPLICATE_BARCODE' });
      }
      return fail(res, e);
    }
  });

  admin.patch('/products/:productId/variants/:variantId', async (req: AuthenticatedRequest, res) => {
    try {
      if (!canCurate(req, res)) return;
      const b = req.body || {};
      const name = b.name === undefined ? null : text(b.name, 160);
      if (b.name !== undefined && !name) {
        return res.status(400).json({ error: 'Invalid variant name.', code: 'INVALID_VARIANT' });
      }
      const variant = await withPgTransaction(pool, async (c) => {
        const product = await c.query(`SELECT id,category FROM catalogue_products WHERE id=$1 AND status='ACTIVE' FOR UPDATE`, [req.params.productId]);
        if (!product.rows.length) return null;
        const existing = await c.query(`SELECT * FROM catalogue_product_variants WHERE id=$1 AND product_id=$2 AND status='ACTIVE' FOR UPDATE`, [req.params.variantId, req.params.productId]);
        if (!existing.rows.length) return null;
        const validatedAttrs = mergeAndValidatePatchAttributes(String(product.rows[0].category), existing.rows[0].attributes, b.attributes);
        const updated = await c.query(
          `UPDATE catalogue_product_variants SET name=COALESCE($1,name),normalized_name=COALESCE($2,normalized_name),barcode=COALESCE($3,barcode),attributes=$4,status=CASE WHEN $5 THEN 'ARCHIVED' ELSE status END WHERE id=$6 RETURNING *`,
          [name, name ? norm(name) : null, text(b.barcode, 80), JSON.stringify(validatedAttrs), b.archive === true, req.params.variantId]
        );
        return updated.rows[0];
      });
      if (!variant) {
        return res.status(404).json({ error: 'Variant not found.', code: 'VARIANT_NOT_FOUND' });
      }
      return res.json({ success: true, variant });
    } catch (e: any) {
      if (e?.code === '23505') {
        return res.status(409).json({ error: 'Duplicate variant name or barcode.', code: 'DUPLICATE_VARIANT' });
      }
      return fail(res, e);
    }
  });

  admin.post('/products/:sourceId/merge/:targetId', async (req: AuthenticatedRequest, res) => {
    if (!canCurate(req, res)) return;
    if (req.params.sourceId === req.params.targetId) {
      return res.status(400).json({ error: 'Products must differ.', code: 'INVALID_MERGE' });
    }
    try {
      await withPgTransaction(pool, async (c) => {
        const x = await c.query(
          `SELECT id, status FROM catalogue_products WHERE id IN ($1,$2) ORDER BY id ASC FOR UPDATE`,
          [req.params.sourceId, req.params.targetId]
        );
        if (x.rows.length !== 2 || x.rows.some((r) => r.status !== 'ACTIVE')) {
          throw Object.assign(new Error('Active source and target catalogue products required'), { code: 'CATALOGUE_NOT_FOUND' });
        }

        const collision = await c.query(
          `SELECT s.merchant_id, s.id AS source_listing_id, t.id AS target_listing_id
           FROM store_product_listings s
           JOIN store_product_listings t ON t.merchant_id=s.merchant_id AND t.catalogue_product_id=$2 AND t.status='ACTIVE'
           WHERE s.catalogue_product_id=$1 AND s.status='ACTIVE'
           LIMIT 1`,
          [req.params.sourceId, req.params.targetId]
        );
        if (collision.rows.length) {
          throw Object.assign(new Error('Listing collision'), { code: 'MERGE_LISTING_CONFLICT', details: collision.rows[0] });
        }

        const variantListing = await c.query(
          `SELECT id AS source_listing_id, merchant_id, catalogue_variant_id
           FROM store_product_listings
           WHERE catalogue_product_id=$1 AND catalogue_variant_id IS NOT NULL
           LIMIT 1`,
          [req.params.sourceId]
        );
        if (variantListing.rows.length) {
          throw Object.assign(new Error('Variant listing conflict'), { code: 'MERGE_LISTING_CONFLICT', details: variantListing.rows[0] });
        }

        await c.query(`UPDATE store_product_listings SET catalogue_product_id=$2 WHERE catalogue_product_id=$1`, [req.params.sourceId, req.params.targetId]);
        await c.query(`UPDATE catalogue_products SET status='MERGED',updated_at=CURRENT_TIMESTAMP WHERE id=$1`, [req.params.sourceId]);
        await c.query(`INSERT INTO catalogue_admin_audit_events(admin_id,event_type,source_product_id,target_product_id,metadata) VALUES($1,'PRODUCT_MERGED',$2,$3,'{}')`, [req.adminAuth!.adminAccountId, req.params.sourceId, req.params.targetId]);
      });
      return res.json({ success: true });
    } catch (e: any) {
      if (e?.code === 'CATALOGUE_NOT_FOUND') {
        return res.status(404).json({ error: 'Active source and target catalogue products not found.', code: 'CATALOGUE_NOT_FOUND' });
      }
      if (e?.code === 'MERGE_LISTING_CONFLICT') {
        return res.status(409).json({
          error: 'Merge requires listing reconciliation for this store.',
          code: 'MERGE_LISTING_CONFLICT',
          ...(e?.details ? { conflict: e.details } : {})
        });
      }
      return fail(res, e);
    }
  });

  router.use('/admin/catalogue', admin);
  return router;
}
