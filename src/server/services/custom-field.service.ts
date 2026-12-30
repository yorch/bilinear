import { numericSettingDefault } from '@/lib/config';
import { isValidCurrencyCode } from '@/lib/custom-field-format';
import type {
  CustomFieldDefinition,
  CustomFieldType,
  CustomFieldValue,
  PrismaClient,
} from '../../generated/prisma';
import { Prisma } from '../../generated/prisma';
import { type ConfigReader, DEFAULTS_ONLY_CONFIG } from '../config/reader';
import { MAX_BULK_OPERATION, MAX_RICH_TEXT_LENGTH } from '../lib/limits';

const MAX_CUSTOM_FIELDS_PER_TEAM_KEY = 'limits.maxCustomFieldsPerTeam';
const MAX_CUSTOM_FIELDS_PER_ORG_KEY = 'limits.maxCustomFieldsPerOrg';

// Defaults only — the enforced cap is resolved through the config chain (see
// `createDefinition`). Re-exported from the registry rather than re-declared,
// so there is one number to change and no way for the two to drift.
export const MAX_CUSTOM_FIELDS_PER_TEAM = numericSettingDefault(MAX_CUSTOM_FIELDS_PER_TEAM_KEY);

export interface CustomFieldOption {
  color?: string;
  label: string;
  value: string;
}

/**
 * Display format of a number field. Stored in the definition's `options` JSON
 * as `{ numberFormat }` (no column, no migration) so it is a workspace-wide
 * property of the field that syncs with the definition.
 */
export interface CustomFieldNumberFormat {
  /** ISO 4217 code, upper-case; required for `currency`, rejected otherwise. */
  currency?: string | null;
  /** Max fraction digits, integer 0-6. */
  decimals?: number | null;
  kind: 'compact' | 'currency' | 'duration' | 'percent' | 'plain';
}

export interface CustomFieldDefinitionCreateInput {
  description?: string;
  name: string;
  numberFormat?: CustomFieldNumberFormat | null;
  options?: CustomFieldOption[];
  organizationId: string;
  required?: boolean;
  sortOrder?: number;
  /**
   * Team to attach the definition to. `null` creates a workspace-scoped
   * definition that surfaces on every team in `organizationId`.
   */
  teamId: string | null;
  type: CustomFieldType;
}

export interface CustomFieldDefinitionUpdateInput {
  description?: string | null;
  name?: string;
  /** Omit to leave the format alone; `null` clears it back to plain. */
  numberFormat?: CustomFieldNumberFormat | null;
  options?: CustomFieldOption[] | null;
  required?: boolean;
  sortOrder?: number;
}

export interface CustomFieldValueInput {
  definitionId: string;
  value: unknown;
}

export class CustomFieldDefinitionNotFoundError extends Error {
  constructor() {
    super('Custom field definition not found');
    this.name = 'CustomFieldDefinitionNotFoundError';
  }
}

export class CustomFieldLimitExceededError extends Error {
  constructor(cap: number = MAX_CUSTOM_FIELDS_PER_TEAM, scope: 'org' | 'team' = 'team') {
    super(`${scope === 'org' ? 'Workspace' : 'Team'} has reached the ${cap}-field limit`);
    this.name = 'CustomFieldLimitExceededError';
  }
}

export class CustomFieldInvalidValueError extends Error {
  constructor(reason: string) {
    super(`Invalid custom field value: ${reason}`);
    this.name = 'CustomFieldInvalidValueError';
  }
}

export class CustomFieldInvalidOptionsError extends Error {
  constructor(reason: string) {
    super(`Invalid custom field options: ${reason}`);
    this.name = 'CustomFieldInvalidOptionsError';
  }
}

export class CustomFieldInvalidFormatError extends Error {
  constructor(reason: string) {
    super(`Invalid custom field number format: ${reason}`);
    this.name = 'CustomFieldInvalidFormatError';
  }
}

const NUMBER_FORMAT_KINDS = new Set(['compact', 'currency', 'duration', 'percent', 'plain']);

/**
 * Strictly validate a number format for a field of `type` and return the
 * normalised object to store (only the keys that mean something for its kind).
 * Rejects non-number fields, unknown kinds, a non-ISO currency, and decimals
 * that are not integers in 0-6.
 */
export function validateNumberFormat(
  type: CustomFieldType,
  format: CustomFieldNumberFormat,
): { currency?: string; decimals?: number; kind: CustomFieldNumberFormat['kind'] } {
  if (type !== 'number') {
    throw new CustomFieldInvalidFormatError(`${type} fields do not accept a number format`);
  }
  if (!NUMBER_FORMAT_KINDS.has(format.kind)) {
    throw new CustomFieldInvalidFormatError(`unknown kind "${String(format.kind)}"`);
  }
  const out: { currency?: string; decimals?: number; kind: CustomFieldNumberFormat['kind'] } = {
    kind: format.kind,
  };
  if (format.kind === 'currency') {
    if (
      typeof format.currency !== 'string' ||
      format.currency !== format.currency.toUpperCase() ||
      !isValidCurrencyCode(format.currency)
    ) {
      throw new CustomFieldInvalidFormatError(
        'currency must be a recognised upper-case ISO 4217 code',
      );
    }
    out.currency = format.currency;
  } else if (format.currency !== undefined && format.currency !== null) {
    throw new CustomFieldInvalidFormatError('currency is only allowed for the currency kind');
  }
  if (format.decimals !== undefined && format.decimals !== null) {
    if (!Number.isInteger(format.decimals) || format.decimals < 0 || format.decimals > 6) {
      throw new CustomFieldInvalidFormatError('decimals must be an integer from 0 to 6');
    }
    if (format.kind === 'duration') {
      throw new CustomFieldInvalidFormatError('decimals do not apply to the duration kind');
    }
    out.decimals = format.decimals;
  }
  return out;
}

const SELECT_TYPES = new Set<CustomFieldType>(['select', 'multi_select']);

export function validateValueForType(
  type: CustomFieldType,
  value: unknown,
  options: CustomFieldOption[] | null,
): void {
  // null/undefined clears the value; always allowed at this layer (required
  // enforcement happens at the issue-save boundary, not here).
  if (value === null || value === undefined) {
    return;
  }

  switch (type) {
    case 'text':
    case 'url':
      if (typeof value !== 'string') {
        throw new CustomFieldInvalidValueError(`expected string, got ${typeof value}`);
      }
      if (value.length > MAX_RICH_TEXT_LENGTH) {
        throw new CustomFieldInvalidValueError(
          `must be ${MAX_RICH_TEXT_LENGTH} characters or fewer`,
        );
      }
      if (type === 'url' && value.length > 0) {
        try {
          new URL(value);
        } catch {
          throw new CustomFieldInvalidValueError('not a valid URL');
        }
      }
      break;
    case 'number':
      if (typeof value !== 'number' || Number.isNaN(value)) {
        throw new CustomFieldInvalidValueError(`expected number, got ${typeof value}`);
      }
      break;
    case 'date':
      if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
        throw new CustomFieldInvalidValueError('expected ISO date string');
      }
      break;
    case 'checkbox':
      if (typeof value !== 'boolean') {
        throw new CustomFieldInvalidValueError(`expected boolean, got ${typeof value}`);
      }
      break;
    case 'select': {
      if (typeof value !== 'string') {
        throw new CustomFieldInvalidValueError(`expected option string, got ${typeof value}`);
      }
      const allowed = (options ?? []).map(o => o.value);
      if (!allowed.includes(value)) {
        throw new CustomFieldInvalidValueError(`"${value}" is not a valid option`);
      }
      break;
    }
    case 'multi_select': {
      if (!Array.isArray(value)) {
        throw new CustomFieldInvalidValueError('expected array of option strings');
      }
      const allowed = new Set((options ?? []).map(o => o.value));
      for (const v of value) {
        if (typeof v !== 'string' || !allowed.has(v)) {
          throw new CustomFieldInvalidValueError(`"${String(v)}" is not a valid option`);
        }
      }
      break;
    }
  }
}

function validateOptionsForType(
  type: CustomFieldType,
  options: CustomFieldOption[] | null | undefined,
): void {
  if (SELECT_TYPES.has(type)) {
    if (!options || options.length === 0) {
      throw new CustomFieldInvalidOptionsError('select types require at least one option');
    }
    const seen = new Set<string>();
    for (const o of options) {
      if (!o.value || !o.label) {
        throw new CustomFieldInvalidOptionsError('each option needs a value and a label');
      }
      if (seen.has(o.value)) {
        throw new CustomFieldInvalidOptionsError(`duplicate option value "${o.value}"`);
      }
      seen.add(o.value);
    }
  } else if (options && options.length > 0) {
    throw new CustomFieldInvalidOptionsError(`${type} fields do not accept options`);
  }
}

export class CustomFieldService {
  constructor(
    private prisma: PrismaClient,
    private config: ConfigReader = DEFAULTS_ONLY_CONFIG,
  ) {}

  async createDefinition(input: CustomFieldDefinitionCreateInput): Promise<CustomFieldDefinition> {
    validateOptionsForType(input.type, input.options);
    const numberFormat = input.numberFormat
      ? validateNumberFormat(input.type, input.numberFormat)
      : null;

    // Per-scope active-fields cap, read through the config registry rather than
    // a hardcoded constant, so an admin can raise or lower it without a deploy.
    // Team-scoped honours the per-team limit; workspace-scoped uses a separate
    // per-org cap because those fields apply to every team and dominate the
    // picker UI density.
    //
    // Resolved BEFORE the transaction opens. `this.config` reads on
    // `this.prisma`, a different pool connection, so a cache miss inside the
    // transaction would need a second connection while this one is held — with
    // the pool's default of 10, enough concurrent creates deadlock until every
    // transaction times out. The cap is not transactional data anyway; the
    // TOCTOU guard is the sibling count below, which does stay inside.
    const cap = await this.config.getInt(
      input.teamId === null ? MAX_CUSTOM_FIELDS_PER_ORG_KEY : MAX_CUSTOM_FIELDS_PER_TEAM_KEY,
      { orgId: input.organizationId },
    );

    return this.prisma.$transaction(async tx => {
      const activeCount = await tx.customFieldDefinition.count({
        where:
          input.teamId === null
            ? {
                archivedAt: null,
                organizationId: input.organizationId,
                teamId: null,
              }
            : { archivedAt: null, teamId: input.teamId },
      });
      if (activeCount >= cap) {
        throw new CustomFieldLimitExceededError(cap, input.teamId === null ? 'org' : 'team');
      }

      return tx.customFieldDefinition.create({
        data: {
          description: input.description ?? null,
          name: input.name,
          options: numberFormat
            ? ({ numberFormat } as Prisma.InputJsonValue)
            : input.options?.length
              ? (input.options as unknown as Prisma.InputJsonValue)
              : Prisma.JsonNull,
          organizationId: input.organizationId,
          required: input.required ?? false,
          sortOrder: input.sortOrder ?? activeCount,
          teamId: input.teamId,
          type: input.type,
        },
      });
    });
  }

  async updateDefinition(
    id: string,
    input: CustomFieldDefinitionUpdateInput,
  ): Promise<CustomFieldDefinition> {
    const existing = await this.prisma.customFieldDefinition.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new CustomFieldDefinitionNotFoundError();
    }

    if ('options' in input && input.options !== undefined) {
      validateOptionsForType(existing.type, input.options);
    }

    const numberFormat = input.numberFormat
      ? validateNumberFormat(existing.type, input.numberFormat)
      : null;

    const data: Prisma.CustomFieldDefinitionUpdateInput = {};
    if (input.name !== undefined) {
      data.name = input.name;
    }
    if ('description' in input) {
      data.description = input.description;
    }
    if (input.required !== undefined) {
      data.required = input.required;
    }
    if (existing.type === 'number') {
      // A number field's `options` column holds only its format, so an
      // `options` key (validated empty above) must not clobber it.
      if (numberFormat) {
        data.options = { numberFormat } as Prisma.InputJsonValue;
      } else if (input.numberFormat === null) {
        data.options = Prisma.JsonNull;
      }
    } else if ('options' in input) {
      data.options = input.options
        ? (input.options as unknown as Prisma.InputJsonValue)
        : Prisma.JsonNull;
    }
    if (input.sortOrder !== undefined) {
      data.sortOrder = input.sortOrder;
    }

    return this.prisma.customFieldDefinition.update({ data, where: { id } });
  }

  async archiveDefinition(id: string): Promise<CustomFieldDefinition> {
    const existing = await this.prisma.customFieldDefinition.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new CustomFieldDefinitionNotFoundError();
    }
    return this.prisma.customFieldDefinition.update({
      data: { archivedAt: new Date() },
      where: { id },
    });
  }

  async deleteDefinition(id: string): Promise<CustomFieldDefinition> {
    const existing = await this.prisma.customFieldDefinition.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new CustomFieldDefinitionNotFoundError();
    }
    return this.prisma.customFieldDefinition.delete({ where: { id } });
  }

  async findDefinitionById(id: string): Promise<CustomFieldDefinition | null> {
    return this.prisma.customFieldDefinition.findUnique({ where: { id } });
  }

  /**
   * Definitions visible on `teamId`'s issues: team-scoped (teamId match) +
   * workspace-scoped (teamId IS NULL && organizationId matches the team's org).
   * Ordered so workspace fields render at the top, team fields below — matches
   * Linear's "shared fields first" convention in the issue properties panel.
   */
  async findDefinitionsByTeamId(
    teamId: string,
    includeArchived = false,
  ): Promise<CustomFieldDefinition[]> {
    const team = await this.prisma.team.findUnique({
      select: { organizationId: true },
      where: { id: teamId },
    });
    if (!team) {
      return [];
    }
    return this.prisma.customFieldDefinition.findMany({
      orderBy: [{ teamId: 'asc' }, { sortOrder: 'asc' }, { name: 'asc' }],
      where: {
        ...(includeArchived ? {} : { archivedAt: null }),
        OR: [{ teamId }, { organizationId: team.organizationId, teamId: null }],
      },
    });
  }

  /**
   * All workspace-scoped definitions in an org (teamId IS NULL). Used by
   * the workspace settings UI to manage cross-team fields.
   */
  async findWorkspaceDefinitions(
    organizationId: string,
    includeArchived = false,
  ): Promise<CustomFieldDefinition[]> {
    return this.prisma.customFieldDefinition.findMany({
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      where: {
        ...(includeArchived ? {} : { archivedAt: null }),
        organizationId,
        teamId: null,
      },
    });
  }

  async findDefinitionsByOrgId(organizationId: string): Promise<CustomFieldDefinition[]> {
    return this.prisma.customFieldDefinition.findMany({
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      where: {
        archivedAt: null,
        organizationId,
      },
    });
  }

  async findValuesByIssueIds(issueIds: string[]): Promise<CustomFieldValue[]> {
    if (issueIds.length === 0) {
      return [];
    }
    return this.prisma.customFieldValue.findMany({
      where: { issueId: { in: issueIds } },
    });
  }

  async findValuesByOrgId(organizationId: string): Promise<CustomFieldValue[]> {
    return this.prisma.customFieldValue.findMany({
      where: { issue: { organizationId } },
    });
  }

  /**
   * Set a list of custom field values for an issue. Null/undefined value for
   * a definition removes the row. Caller is responsible for verifying the
   * issue belongs to the caller's org/team.
   *
   * The definition lookup is scoped to the issue's org and to definitions
   * visible to the issue's team (team-scoped match `teamId`; workspace-scoped
   * have `teamId IS NULL`). Without this scope a caller could attach a value
   * referencing another org's (or another team's) definition by id.
   */
  async setValuesForIssue(
    issue: { id: string; organizationId: string; teamId: string },
    values: CustomFieldValueInput[],
  ): Promise<void> {
    if (values.length === 0) {
      return;
    }
    // Every entry is a row write in one transaction; no issue has anywhere
    // near this many fields (see the per-team and per-workspace field caps).
    if (values.length > MAX_BULK_OPERATION) {
      throw new CustomFieldInvalidValueError(
        `at most ${MAX_BULK_OPERATION} values can be set at once`,
      );
    }

    const issueId = issue.id;
    const definitions = await this.prisma.customFieldDefinition.findMany({
      where: {
        id: { in: values.map(v => v.definitionId) },
        OR: [{ teamId: issue.teamId }, { teamId: null }],
        organizationId: issue.organizationId,
      },
    });
    const defById = new Map(definitions.map(d => [d.id, d]));

    for (const v of values) {
      const def = defById.get(v.definitionId);
      if (!def) {
        throw new CustomFieldDefinitionNotFoundError();
      }
      validateValueForType(def.type, v.value, (def.options as CustomFieldOption[] | null) ?? null);
    }

    await this.prisma.$transaction(async tx => {
      for (const v of values) {
        if (v.value === null || v.value === undefined) {
          await tx.customFieldValue.deleteMany({
            where: { definitionId: v.definitionId, issueId },
          });
          continue;
        }
        await tx.customFieldValue.upsert({
          create: {
            definitionId: v.definitionId,
            issueId,
            value: v.value as never,
          },
          update: { value: v.value as never },
          where: {
            issueId_definitionId: { definitionId: v.definitionId, issueId },
          },
        });
      }
    });
  }
}
