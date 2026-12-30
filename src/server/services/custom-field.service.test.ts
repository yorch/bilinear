import { beforeEach, describe, expect, it } from 'vitest';
import { TEST_ORG, TEST_TEAM } from '../../test/fixtures';
import { createMockPrisma, type MockPrismaClient } from '../../test/prisma-mock';
import {
  CustomFieldDefinitionNotFoundError,
  CustomFieldInvalidFormatError,
  CustomFieldInvalidOptionsError,
  CustomFieldInvalidValueError,
  CustomFieldLimitExceededError,
  CustomFieldService,
  MAX_CUSTOM_FIELDS_PER_TEAM,
  validateValueForType,
} from './custom-field.service';

const TEST_DEF = {
  archivedAt: null,
  createdAt: new Date('2026-04-01T00:00:00Z'),
  description: null,
  id: '00000000-0000-0000-0000-000000000900',
  name: 'Severity',
  options: [
    { label: 'Low', value: 'low' },
    { label: 'High', value: 'high' },
  ],
  required: false,
  sortOrder: 0,
  teamId: TEST_TEAM.id,
  type: 'select' as const,
  updatedAt: new Date('2026-04-01T00:00:00Z'),
};

const TEST_TEXT_DEF = {
  ...TEST_DEF,
  id: '00000000-0000-0000-0000-000000000901',
  name: 'External Link',
  options: null,
  type: 'url' as const,
};

const NUMBER_DEF = {
  ...TEST_DEF,
  id: '00000000-0000-0000-0000-000000000902',
  name: 'Budget',
  options: null,
  type: 'number' as const,
};

describe('CustomFieldService', () => {
  let prisma: MockPrismaClient;
  let service: CustomFieldService;

  beforeEach(() => {
    prisma = createMockPrisma();
    service = new CustomFieldService(prisma as never);
    // `createDefinition` resolves its cap through `ConfigReader`
    // (`limits.maxCustomFieldsPerTeam` / `…PerOrg`), not from a column — the
    // `Organization.max*` fields those used to live in are gone. With no reader
    // injected the service falls back to `DEFAULTS_ONLY_CONFIG`, so these tests
    // exercise the registry defaults, which match the old constants.
    prisma.organization.findUnique.mockResolvedValue(TEST_ORG);
  });

  describe('createDefinition', () => {
    it('creates a select field with options', async () => {
      prisma.customFieldDefinition.count.mockResolvedValue(3);
      prisma.customFieldDefinition.create.mockResolvedValue(TEST_DEF);

      const result = await service.createDefinition({
        name: 'Severity',
        options: [
          { label: 'Low', value: 'low' },
          { label: 'High', value: 'high' },
        ],
        organizationId: TEST_TEAM.organizationId,
        teamId: TEST_TEAM.id,
        type: 'select',
      });

      expect(result).toEqual(TEST_DEF);
      expect(prisma.customFieldDefinition.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          name: 'Severity',
          organizationId: TEST_TEAM.organizationId,
          sortOrder: 3,
          teamId: TEST_TEAM.id,
          type: 'select',
        }),
      });
    });

    it('rejects select field without options', async () => {
      prisma.customFieldDefinition.count.mockResolvedValue(0);
      await expect(
        service.createDefinition({
          name: 'X',
          organizationId: TEST_TEAM.organizationId,
          teamId: TEST_TEAM.id,
          type: 'select',
        }),
      ).rejects.toBeInstanceOf(CustomFieldInvalidOptionsError);
    });

    it('rejects text field with options', async () => {
      await expect(
        service.createDefinition({
          name: 'X',
          options: [{ label: 'A', value: 'a' }],
          organizationId: TEST_TEAM.organizationId,
          teamId: TEST_TEAM.id,
          type: 'text',
        }),
      ).rejects.toBeInstanceOf(CustomFieldInvalidOptionsError);
    });

    it('rejects duplicate option values', async () => {
      await expect(
        service.createDefinition({
          name: 'X',
          options: [
            { label: 'A', value: 'a' },
            { label: 'Also A', value: 'a' },
          ],
          organizationId: TEST_TEAM.organizationId,
          teamId: TEST_TEAM.id,
          type: 'select',
        }),
      ).rejects.toBeInstanceOf(CustomFieldInvalidOptionsError);
    });

    it('throws when team already has max fields', async () => {
      prisma.customFieldDefinition.count.mockResolvedValue(MAX_CUSTOM_FIELDS_PER_TEAM);
      await expect(
        service.createDefinition({
          name: 'X',
          organizationId: TEST_TEAM.organizationId,
          teamId: TEST_TEAM.id,
          type: 'text',
        }),
      ).rejects.toBeInstanceOf(CustomFieldLimitExceededError);
    });
  });

  describe('number format', () => {
    const base = {
      name: 'Budget',
      organizationId: TEST_TEAM.organizationId,
      teamId: TEST_TEAM.id,
    };

    it('stores the format in the options JSON on create', async () => {
      prisma.customFieldDefinition.count.mockResolvedValue(0);
      prisma.customFieldDefinition.create.mockResolvedValue(NUMBER_DEF);

      await service.createDefinition({
        ...base,
        numberFormat: { currency: 'EUR', decimals: 2, kind: 'currency' },
        type: 'number',
      });

      expect(prisma.customFieldDefinition.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          options: { numberFormat: { currency: 'EUR', decimals: 2, kind: 'currency' } },
        }),
      });
    });

    it.each([
      ['a non-number field', { numberFormat: { kind: 'percent' as const }, type: 'text' as const }],
      ['an unknown kind', { numberFormat: { kind: 'bogus' as never }, type: 'number' as const }],
      [
        'a currency kind without a code',
        { numberFormat: { kind: 'currency' as const }, type: 'number' as const },
      ],
      [
        'a lower-case currency',
        { numberFormat: { currency: 'usd', kind: 'currency' as const }, type: 'number' as const },
      ],
      [
        'a 2-letter currency',
        { numberFormat: { currency: 'US', kind: 'currency' as const }, type: 'number' as const },
      ],
      [
        'a 4-letter currency',
        { numberFormat: { currency: 'USDX', kind: 'currency' as const }, type: 'number' as const },
      ],
      [
        'an unassigned 3-letter currency (QQQ)',
        { numberFormat: { currency: 'QQQ', kind: 'currency' as const }, type: 'number' as const },
      ],
      [
        'the test-only currency XXX',
        { numberFormat: { currency: 'XXX', kind: 'currency' as const }, type: 'number' as const },
      ],
      [
        'a currency on a percent kind',
        { numberFormat: { currency: 'USD', kind: 'percent' as const }, type: 'number' as const },
      ],
      [
        'decimals above 6',
        { numberFormat: { decimals: 7, kind: 'plain' as const }, type: 'number' as const },
      ],
      [
        'negative decimals',
        { numberFormat: { decimals: -1, kind: 'plain' as const }, type: 'number' as const },
      ],
      [
        'fractional decimals',
        { numberFormat: { decimals: 1.5, kind: 'plain' as const }, type: 'number' as const },
      ],
    ])('rejects %s on create', async (_label, extra) => {
      await expect(service.createDefinition({ ...base, ...extra })).rejects.toBeInstanceOf(
        CustomFieldInvalidFormatError,
      );
      expect(prisma.customFieldDefinition.create).not.toHaveBeenCalled();
    });

    it.each(['USD', 'EUR', 'MXN', 'JPY'])('accepts the real currency %s', async code => {
      prisma.customFieldDefinition.count.mockResolvedValue(0);
      prisma.customFieldDefinition.create.mockResolvedValue(NUMBER_DEF);
      await service.createDefinition({
        ...base,
        numberFormat: { currency: code, kind: 'currency' },
        type: 'number',
      });
      expect(prisma.customFieldDefinition.create).toHaveBeenCalled();
    });

    it('accepts the decimals bounds 0 and 6', async () => {
      prisma.customFieldDefinition.count.mockResolvedValue(0);
      prisma.customFieldDefinition.create.mockResolvedValue(NUMBER_DEF);
      for (const decimals of [0, 6]) {
        await service.createDefinition({
          ...base,
          numberFormat: { decimals, kind: 'plain' },
          type: 'number',
        });
      }
      expect(prisma.customFieldDefinition.create).toHaveBeenCalledTimes(2);
    });

    it('sets, leaves alone, and clears the format on update', async () => {
      prisma.customFieldDefinition.findUnique.mockResolvedValue(NUMBER_DEF);
      prisma.customFieldDefinition.update.mockResolvedValue(NUMBER_DEF);

      await service.updateDefinition(NUMBER_DEF.id, { numberFormat: { kind: 'percent' } });
      expect(prisma.customFieldDefinition.update).toHaveBeenLastCalledWith({
        data: { options: { numberFormat: { kind: 'percent' } } },
        where: { id: NUMBER_DEF.id },
      });

      await service.updateDefinition(NUMBER_DEF.id, { name: 'Spend' });
      expect(prisma.customFieldDefinition.update).toHaveBeenLastCalledWith({
        data: { name: 'Spend' },
        where: { id: NUMBER_DEF.id },
      });

      await service.updateDefinition(NUMBER_DEF.id, { numberFormat: null });
      const lastData = prisma.customFieldDefinition.update.mock.calls.at(-1)?.[0].data;
      expect(lastData).toHaveProperty('options');
      expect(lastData.options).not.toEqual({ numberFormat: expect.anything() });
    });

    it('does not let an empty options array clobber a stored format', async () => {
      prisma.customFieldDefinition.findUnique.mockResolvedValue(NUMBER_DEF);
      prisma.customFieldDefinition.update.mockResolvedValue(NUMBER_DEF);

      await service.updateDefinition(NUMBER_DEF.id, { name: 'Spend', options: [] });

      expect(prisma.customFieldDefinition.update).toHaveBeenCalledWith({
        data: { name: 'Spend' },
        where: { id: NUMBER_DEF.id },
      });
    });

    it('rejects a format on update for a non-number field', async () => {
      prisma.customFieldDefinition.findUnique.mockResolvedValue(TEST_DEF);
      await expect(
        service.updateDefinition(TEST_DEF.id, { numberFormat: { kind: 'compact' } }),
      ).rejects.toBeInstanceOf(CustomFieldInvalidFormatError);
      expect(prisma.customFieldDefinition.update).not.toHaveBeenCalled();
    });

    it('rejects an invalid currency on update', async () => {
      prisma.customFieldDefinition.findUnique.mockResolvedValue(NUMBER_DEF);
      await expect(
        service.updateDefinition(NUMBER_DEF.id, {
          numberFormat: { currency: 'xx', kind: 'currency' },
        }),
      ).rejects.toBeInstanceOf(CustomFieldInvalidFormatError);
    });
  });

  describe('updateDefinition', () => {
    it('updates name', async () => {
      prisma.customFieldDefinition.findUnique.mockResolvedValue(TEST_DEF);
      prisma.customFieldDefinition.update.mockResolvedValue({
        ...TEST_DEF,
        name: 'Urgency',
      });

      const result = await service.updateDefinition(TEST_DEF.id, {
        name: 'Urgency',
      });

      expect(result.name).toBe('Urgency');
      expect(prisma.customFieldDefinition.update).toHaveBeenCalledWith({
        data: { name: 'Urgency' },
        where: { id: TEST_DEF.id },
      });
    });

    it('throws NotFound when missing', async () => {
      prisma.customFieldDefinition.findUnique.mockResolvedValue(null);
      await expect(service.updateDefinition('missing', { name: 'X' })).rejects.toBeInstanceOf(
        CustomFieldDefinitionNotFoundError,
      );
    });

    it('validates options against existing type on update', async () => {
      prisma.customFieldDefinition.findUnique.mockResolvedValue(TEST_TEXT_DEF);
      await expect(
        service.updateDefinition(TEST_TEXT_DEF.id, {
          options: [{ label: 'A', value: 'a' }],
        }),
      ).rejects.toBeInstanceOf(CustomFieldInvalidOptionsError);
    });
  });

  describe('archiveDefinition', () => {
    it('sets archivedAt', async () => {
      prisma.customFieldDefinition.findUnique.mockResolvedValue(TEST_DEF);
      prisma.customFieldDefinition.update.mockResolvedValue({
        ...TEST_DEF,
        archivedAt: new Date(),
      });

      const result = await service.archiveDefinition(TEST_DEF.id);
      expect(result.archivedAt).not.toBeNull();
    });
  });

  describe('findDefinitionsByTeamId', () => {
    it('orders by sortOrder then name, excludes archived, includes workspace-scoped', async () => {
      prisma.team.findUnique.mockResolvedValue({ organizationId: TEST_TEAM.organizationId });
      prisma.customFieldDefinition.findMany.mockResolvedValue([TEST_DEF]);

      const result = await service.findDefinitionsByTeamId(TEST_TEAM.id);

      expect(result).toEqual([TEST_DEF]);
      expect(prisma.customFieldDefinition.findMany).toHaveBeenCalledWith({
        orderBy: [{ teamId: 'asc' }, { sortOrder: 'asc' }, { name: 'asc' }],
        where: {
          archivedAt: null,
          OR: [
            { teamId: TEST_TEAM.id },
            { organizationId: TEST_TEAM.organizationId, teamId: null },
          ],
        },
      });
    });
  });

  describe('setValuesForIssue', () => {
    const ISSUE = {
      id: 'issue-1',
      organizationId: TEST_TEAM.organizationId,
      teamId: TEST_TEAM.id,
    };

    it('refuses more values than one bulk operation allows, before reading anything', async () => {
      const values = Array.from({ length: 201 }, () => ({
        definitionId: TEST_DEF.id,
        value: null,
      }));
      await expect(service.setValuesForIssue(ISSUE, values)).rejects.toBeInstanceOf(
        CustomFieldInvalidValueError,
      );
      expect(prisma.customFieldDefinition.findMany).not.toHaveBeenCalled();

      prisma.customFieldDefinition.findMany.mockResolvedValue([TEST_DEF]);
      await expect(service.setValuesForIssue(ISSUE, values.slice(0, 200))).resolves.toBeUndefined();
    });

    it('scopes the definition lookup to the issue org and team', async () => {
      prisma.customFieldDefinition.findMany.mockResolvedValue([TEST_DEF]);
      prisma.customFieldValue.upsert.mockResolvedValue({});

      await service.setValuesForIssue(ISSUE, [{ definitionId: TEST_DEF.id, value: 'low' }]);

      expect(prisma.customFieldDefinition.findMany).toHaveBeenCalledWith({
        where: {
          id: { in: [TEST_DEF.id] },
          OR: [{ teamId: TEST_TEAM.id }, { teamId: null }],
          organizationId: TEST_TEAM.organizationId,
        },
      });
    });

    it('upserts each value after type validation', async () => {
      prisma.customFieldDefinition.findMany.mockResolvedValue([TEST_DEF]);
      prisma.customFieldValue.upsert.mockResolvedValue({});

      await service.setValuesForIssue(ISSUE, [{ definitionId: TEST_DEF.id, value: 'low' }]);

      expect(prisma.customFieldValue.upsert).toHaveBeenCalledWith({
        create: {
          definitionId: TEST_DEF.id,
          issueId: 'issue-1',
          value: 'low',
        },
        update: { value: 'low' },
        where: {
          issueId_definitionId: {
            definitionId: TEST_DEF.id,
            issueId: 'issue-1',
          },
        },
      });
    });

    it('deletes value when null provided', async () => {
      prisma.customFieldDefinition.findMany.mockResolvedValue([TEST_DEF]);
      prisma.customFieldValue.deleteMany.mockResolvedValue({ count: 1 });

      await service.setValuesForIssue(ISSUE, [{ definitionId: TEST_DEF.id, value: null }]);

      expect(prisma.customFieldValue.deleteMany).toHaveBeenCalledWith({
        where: { definitionId: TEST_DEF.id, issueId: 'issue-1' },
      });
    });

    it('rejects invalid select value', async () => {
      prisma.customFieldDefinition.findMany.mockResolvedValue([TEST_DEF]);
      await expect(
        service.setValuesForIssue(ISSUE, [{ definitionId: TEST_DEF.id, value: 'not-an-option' }]),
      ).rejects.toBeInstanceOf(CustomFieldInvalidValueError);
    });

    it('rejects unknown or out-of-scope definition', async () => {
      // A definition from another org/team is filtered out by the scoped
      // query, so it resolves the same as a genuinely unknown id.
      prisma.customFieldDefinition.findMany.mockResolvedValue([]);
      await expect(
        service.setValuesForIssue(ISSUE, [{ definitionId: 'nope', value: 'x' }]),
      ).rejects.toBeInstanceOf(CustomFieldDefinitionNotFoundError);
    });
  });

  describe('validateValueForType', () => {
    it.each(['text', 'url'] as const)('caps a %s value at the rich-text limit', type => {
      const base = 'https://example.com/';
      const atCap = base + 'a'.repeat(100_000 - base.length);
      expect(() => validateValueForType(type, atCap, null)).not.toThrow();
      expect(() => validateValueForType(type, `${atCap}a`, null)).toThrow(
        CustomFieldInvalidValueError,
      );
    });

    it('accepts valid URL', () => {
      expect(() => validateValueForType('url', 'https://example.com', null)).not.toThrow();
    });

    it('rejects non-URL string for url type', () => {
      expect(() => validateValueForType('url', 'not a url', null)).toThrow(
        CustomFieldInvalidValueError,
      );
    });

    it('accepts ISO date', () => {
      expect(() => validateValueForType('date', '2026-04-16', null)).not.toThrow();
    });

    it('rejects bad date string', () => {
      expect(() => validateValueForType('date', 'not-a-date', null)).toThrow(
        CustomFieldInvalidValueError,
      );
    });

    it('validates multi_select elements against allowed options', () => {
      const opts = [
        { label: 'A', value: 'a' },
        { label: 'B', value: 'b' },
      ];
      expect(() => validateValueForType('multi_select', ['a', 'b'], opts)).not.toThrow();
      expect(() => validateValueForType('multi_select', ['a', 'c'], opts)).toThrow(
        CustomFieldInvalidValueError,
      );
    });

    it('accepts boolean for checkbox', () => {
      expect(() => validateValueForType('checkbox', true, null)).not.toThrow();
      expect(() => validateValueForType('checkbox', 'yes', null)).toThrow(
        CustomFieldInvalidValueError,
      );
    });
  });
});
