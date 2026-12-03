/**
 * Grocery Catalogue UI constants & category attribute metadata aligned 1:1 with
 * `services/api-gateway/src/services/catalogueValidation.ts`.
 *
 * Backend APIs remain the sole validation authority.
 */

export interface GroceryCategoryOption {
  value: string;
  label: string;
}

export type OptionalAttributeDescriptor =
  | { key: 'vegetarian'; label: string; type: 'boolean'; hint: string }
  | { key: 'organic'; label: string; type: 'boolean'; hint: string }
  | { key: 'flavour'; label: string; type: 'string'; placeholder: string; hint: string }
  | { key: 'packSize'; label: string; type: 'number'; placeholder: string; hint: string }
  | { key: 'skinType'; label: string; type: 'string'; placeholder: string; hint: string };

export interface GroceryCategoryRule {
  units: readonly string[];
  optionalAttribute: OptionalAttributeDescriptor;
}

export const GROCERY_CATEGORY_OPTIONS: ReadonlyArray<GroceryCategoryOption> = [
  { value: 'GROCERY', label: 'Grocery & Staples' },
  { value: 'BEVERAGES', label: 'Beverages' },
  { value: 'PANTRY', label: 'Pantry & Cooking' },
  { value: 'DAIRY', label: 'Dairy & Refrigerated' },
  { value: 'HOUSEHOLD', label: 'Household Care' },
  { value: 'PERSONAL_CARE', label: 'Personal Care' }
];

export const GROCERY_CATEGORY_RULES: Record<string, GroceryCategoryRule> = {
  GROCERY: {
    units: ['PCS', 'G', 'KG', 'ML', 'L', 'BOX'],
    optionalAttribute: { key: 'vegetarian', label: 'Vegetarian', type: 'boolean', hint: 'Optional dietary indicator.' }
  },
  BEVERAGES: {
    units: ['ML', 'L', 'BOX'],
    optionalAttribute: { key: 'flavour', label: 'Flavour', type: 'string', placeholder: 'e.g. Mango, Lemon', hint: 'Optional flavour descriptor.' }
  },
  PANTRY: {
    units: ['G', 'KG', 'ML', 'L', 'BOX'],
    optionalAttribute: { key: 'vegetarian', label: 'Vegetarian', type: 'boolean', hint: 'Optional dietary indicator.' }
  },
  DAIRY: {
    units: ['G', 'KG', 'ML', 'L', 'BOX'],
    optionalAttribute: { key: 'vegetarian', label: 'Vegetarian', type: 'boolean', hint: 'Optional dietary indicator.' }
  },
  HOUSEHOLD: {
    units: ['PCS', 'ML', 'L', 'BOX'],
    optionalAttribute: { key: 'packSize', label: 'Pack Size', type: 'number', placeholder: 'e.g. 6', hint: 'Optional numeric count per pack.' }
  },
  PERSONAL_CARE: {
    units: ['PCS', 'ML', 'L', 'BOX'],
    optionalAttribute: { key: 'skinType', label: 'Skin Type', type: 'string', placeholder: 'e.g. dry, oily, sensitive', hint: 'Optional skin type suitability.' }
  }
};

export function validateCatalogueImageUrlClient(
  raw: string | null | undefined
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (!raw || !raw.trim()) return { ok: true, value: null };
  const trimmed = raw.trim();
  if (trimmed.length > 1000) {
    return { ok: false, error: 'Image URL must not exceed 1000 characters.' };
  }
  if (/\s/.test(trimmed)) {
    return { ok: false, error: 'Image URL must not contain spaces.' };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || !parsed.hostname) {
      return { ok: false, error: 'Image URL must start with https:// and a valid domain.' };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, error: 'Image URL must not include embedded credentials.' };
    }
    return { ok: true, value: trimmed };
  } catch {
    return { ok: false, error: 'Image URL must be a valid https:// URL.' };
  }
}

export interface AttributeDraftState {
  unit: string;
  quantity?: string;
  itemsPerBox?: string;
  booleanChoice: '' | 'true' | 'false';
  textValue: string;
  numberValue: string;
}

export function createAttributeDraft(
  category: string,
  existingAttributes?: Record<string, unknown> | null
): AttributeDraftState {
  const rule = GROCERY_CATEGORY_RULES[category] || GROCERY_CATEGORY_RULES.GROCERY;
  const attrs = existingAttributes || {};
  const existingUnit = typeof attrs.unit === 'string' ? attrs.unit.toUpperCase() : '';
  const unit = rule.units.includes(existingUnit) ? existingUnit : rule.units[0];
  const quantity =
    typeof attrs.quantity === 'number' && Number.isFinite(attrs.quantity) && attrs.quantity > 0
      ? String(attrs.quantity)
      : '';
  const itemsPerBox =
    unit === 'BOX' && typeof attrs.itemsPerBox === 'number' && Number.isFinite(attrs.itemsPerBox) && attrs.itemsPerBox > 0
      ? String(attrs.itemsPerBox)
      : '';
  const opt = rule.optionalAttribute;

  let booleanChoice: '' | 'true' | 'false' = '';
  let textValue = '';
  let numberValue = '';

  const rawOpt = attrs[opt.key];
  if (opt.type === 'boolean' && typeof rawOpt === 'boolean') {
    booleanChoice = rawOpt ? 'true' : 'false';
  } else if (opt.type === 'string' && typeof rawOpt === 'string') {
    textValue = rawOpt;
  } else if (opt.type === 'number' && typeof rawOpt === 'number' && Number.isFinite(rawOpt)) {
    numberValue = String(rawOpt);
  }

  return { unit, quantity, itemsPerBox, booleanChoice, textValue, numberValue };
}

export function buildAttributesPayloadFromDraft(
  category: string,
  draft: AttributeDraftState
): { ok: true; attributes: Record<string, unknown> } | { ok: false; error: string } {
  const rule = GROCERY_CATEGORY_RULES[category];
  if (!rule) {
    return { ok: false, error: 'Unsupported grocery category.' };
  }
  const unit = String(draft.unit || '').trim().toUpperCase();
  if (!unit || !rule.units.includes(unit)) {
    return { ok: false, error: `Select a valid unit (${rule.units.join(', ')}).` };
  }

  const attributes: Record<string, unknown> = { unit };

  const rawQuantity = typeof draft.quantity === 'string' ? draft.quantity.trim() : '';
  if (rawQuantity) {
    const parsedQty = Number(rawQuantity);
    if (!Number.isFinite(parsedQty) || parsedQty <= 0) {
      return { ok: false, error: 'Quantity must be a positive number.' };
    }
    attributes.quantity = parsedQty;
  }

  if (unit === 'BOX') {
    const rawItemsPerBox = typeof draft.itemsPerBox === 'string' ? draft.itemsPerBox.trim() : '';
    if (rawItemsPerBox) {
      const parsedItems = Number(rawItemsPerBox);
      if (!Number.isFinite(parsedItems) || parsedItems <= 0) {
        return { ok: false, error: 'Quantity in each box must be a positive number.' };
      }
      attributes.itemsPerBox = parsedItems;
    }
  }
  const opt = rule.optionalAttribute;
  if (opt.type === 'boolean') {
    if (draft.booleanChoice === 'true') attributes[opt.key] = true;
    else if (draft.booleanChoice === 'false') attributes[opt.key] = false;
  } else if (opt.type === 'string') {
    const trimmed = draft.textValue.trim();
    if (trimmed) attributes[opt.key] = trimmed;
  } else if (opt.type === 'number') {
    const trimmed = draft.numberValue.trim();
    if (trimmed) {
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        return { ok: false, error: `${opt.label} must be a positive number.` };
      }
      attributes[opt.key] = parsed;
    }
  }

  return { ok: true, attributes };
}

export function getGroceryCategoryLabel(category: string | null | undefined): string {
  const normalized = String(category || '').toUpperCase();
  const match = GROCERY_CATEGORY_OPTIONS.find((c) => c.value === normalized);
  return match ? match.label : normalized || 'Unspecified';
}

export function getCatalogueStatusMeta(status: string | null | undefined): {
  label: string;
  toneClass: string;
} {
  switch (String(status || '').toUpperCase()) {
    case 'ACTIVE':
      return { label: 'ACTIVE', toneClass: 'bg-secondary-container text-on-secondary-container' };
    case 'ARCHIVED':
      return { label: 'ARCHIVED', toneClass: 'bg-surface-container-high text-on-surface-variant' };
    case 'MERGED':
      return { label: 'MERGED', toneClass: 'bg-amber-500/15 text-amber-800 dark:text-amber-200' };
    default:
      return { label: String(status || 'UNKNOWN'), toneClass: 'bg-surface-container text-on-surface-variant' };
  }
}

export function formatAttributesSummary(attributes: Record<string, unknown> | null | undefined): string {
  if (!attributes || typeof attributes !== 'object') return '—';
  const unit = typeof attributes.unit === 'string' ? attributes.unit.toUpperCase() : '';
  const qty = typeof attributes.quantity === 'number' && Number.isFinite(attributes.quantity) ? attributes.quantity : null;
  const itemsPerBox =
    unit === 'BOX' && typeof attributes.itemsPerBox === 'number' && Number.isFinite(attributes.itemsPerBox)
      ? attributes.itemsPerBox
      : null;

  const parts: string[] = [];
  if (qty !== null && unit) {
    parts.push(itemsPerBox !== null ? `${qty} ${unit} (${itemsPerBox} per box)` : `${qty} ${unit}`);
  } else if (unit) {
    parts.push(itemsPerBox !== null ? `${unit} (${itemsPerBox} per box)` : unit);
  }

  for (const [k, v] of Object.entries(attributes)) {
    if (k === 'unit' || k === 'quantity' || k === 'itemsPerBox') continue;
    if (v === undefined || v === null || v === '') continue;
    parts.push(`${k}: ${typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v)}`);
  }
  return parts.length > 0 ? parts.join(' • ') : '—';
}
