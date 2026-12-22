import type { DBCustomFieldDefinition } from '@/lib/db';

/**
 * Single source of truth for the display name of a field type, so no dropdown or
 * badge falls back to the raw `multi_select`-style enum value.
 */
export const FIELD_TYPE_LABEL_KEYS: Record<DBCustomFieldDefinition['type'], string> = {
  checkbox: 'customFields.fieldType.checkbox',
  date: 'customFields.fieldType.date',
  multi_select: 'customFields.fieldType.selectMultiple',
  number: 'customFields.fieldType.number',
  select: 'customFields.fieldType.selectSingle',
  text: 'customFields.fieldType.text',
  url: 'customFields.fieldType.url',
};
