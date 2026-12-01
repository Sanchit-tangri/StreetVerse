import React from 'react';
import {
  AttributeDraftState,
  GROCERY_CATEGORY_RULES
} from '../../utils/catalogueConstants';

export interface AdminCatalogueAttributesFieldsProps {
  category: string;
  draft: AttributeDraftState;
  onChange: (next: AttributeDraftState) => void;
  disabled?: boolean;
  idPrefix: string;
}

export const AdminCatalogueAttributesFields: React.FC<AdminCatalogueAttributesFieldsProps> = ({
  category,
  draft,
  onChange,
  disabled = false,
  idPrefix
}) => {
  const rule = GROCERY_CATEGORY_RULES[category] || GROCERY_CATEGORY_RULES.GROCERY;
  const opt = rule.optionalAttribute;

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3 rounded-xl bg-surface-container-low border border-surface-container">
      <div className="flex flex-col gap-1">
        <label htmlFor={`${idPrefix}-unit`} className="text-[11px] font-bold text-on-surface">
          Measurement Unit <span className="text-error">*</span>
        </label>
        <select
          id={`${idPrefix}-unit`}
          disabled={disabled}
          value={draft.unit}
          onChange={(e) => onChange({ ...draft, unit: e.target.value })}
          className="bg-surface-container-lowest border border-surface-container rounded-lg px-2.5 py-2 text-xs disabled:opacity-60"
        >
          {rule.units.map((u) => (
            <option key={u} value={u}>
              {u}
            </option>
          ))}
        </select>
        <span className="text-[10px] text-outline">
          Allowed units for {category}: {rule.units.join(', ')}
        </span>
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor={`${idPrefix}-opt`} className="text-[11px] font-bold text-on-surface">
          {opt.label} <span className="text-outline font-normal">(Optional)</span>
        </label>
        {opt.type === 'boolean' ? (
          <select
            id={`${idPrefix}-opt`}
            disabled={disabled}
            value={draft.booleanChoice}
            onChange={(e) =>
              onChange({ ...draft, booleanChoice: e.target.value as '' | 'true' | 'false' })
            }
            className="bg-surface-container-lowest border border-surface-container rounded-lg px-2.5 py-2 text-xs disabled:opacity-60"
          >
            <option value="">Not specified</option>
            <option value="true">Yes</option>
            <option value="false">No</option>
          </select>
        ) : opt.type === 'number' ? (
          <input
            id={`${idPrefix}-opt`}
            type="number"
            min="1"
            step="any"
            disabled={disabled}
            value={draft.numberValue}
            onChange={(e) => onChange({ ...draft, numberValue: e.target.value })}
            placeholder={opt.placeholder}
            className="bg-surface-container-lowest border border-surface-container rounded-lg px-2.5 py-2 text-xs disabled:opacity-60"
          />
        ) : (
          <input
            id={`${idPrefix}-opt`}
            type="text"
            disabled={disabled}
            value={draft.textValue}
            onChange={(e) => onChange({ ...draft, textValue: e.target.value })}
            placeholder={opt.placeholder}
            className="bg-surface-container-lowest border border-surface-container rounded-lg px-2.5 py-2 text-xs disabled:opacity-60"
          />
        )}
        <span className="text-[10px] text-outline">{opt.hint}</span>
      </div>
    </div>
  );
};
