import type { IssueTemplate, PrismaClient } from '../../generated/prisma';

export interface IssueTemplateCreateInput {
  description?: string;
  isDefault?: boolean;
  name: string;
  teamId: string;
  templateData?: object;
}

export interface IssueTemplateUpdateInput {
  description?: string | null;
  isDefault?: boolean;
  name?: string;
  templateData?: object;
}

export interface IssueTemplateWriteResult {
  template: IssueTemplate;
  /** Siblings that lost `isDefault` to this write; each needs its own SyncAction. */
  undefaulted: IssueTemplate[];
}

export class IssueTemplateNotFoundError extends Error {
  constructor() {
    super('Issue template not found');
    this.name = 'IssueTemplateNotFoundError';
  }
}

export class IssueTemplateService {
  constructor(private prisma: PrismaClient) {}

  async create(
    input: IssueTemplateCreateInput,
    creatorId: string,
  ): Promise<IssueTemplateWriteResult> {
    const { teamId, name, description, templateData, isDefault } = input;

    return this.prisma.$transaction(async tx => {
      const undefaulted = isDefault ? await this.clearDefaults(tx, teamId) : [];

      const template = await tx.issueTemplate.create({
        data: {
          creatorId,
          description: description ?? null,
          isDefault: isDefault ?? false,
          name,
          teamId,
          templateData: templateData ?? {},
        },
      });
      return { template, undefaulted };
    });
  }

  /** Clear `isDefault` on the team's other templates, returning the changed rows. */
  private async clearDefaults(
    tx: Pick<PrismaClient, 'issueTemplate'>,
    teamId: string,
    exceptId?: string,
  ): Promise<IssueTemplate[]> {
    const current = await tx.issueTemplate.findMany({
      select: { id: true },
      where: {
        archivedAt: null,
        isDefault: true,
        teamId,
        ...(exceptId ? { id: { not: exceptId } } : {}),
      },
    });
    const cleared: IssueTemplate[] = [];
    for (const { id } of current) {
      cleared.push(await tx.issueTemplate.update({ data: { isDefault: false }, where: { id } }));
    }
    return cleared;
  }

  async update(id: string, input: IssueTemplateUpdateInput): Promise<IssueTemplateWriteResult> {
    const existing = await this.prisma.issueTemplate.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new IssueTemplateNotFoundError();
    }

    const data: Record<string, unknown> = {};

    if ('name' in input && input.name !== undefined) {
      data.name = input.name;
    }
    if ('description' in input) {
      data.description = input.description;
    }
    if ('templateData' in input && input.templateData !== undefined) {
      data.templateData = input.templateData;
    }
    if ('isDefault' in input && input.isDefault !== undefined) {
      data.isDefault = input.isDefault;
    }

    if (data.isDefault === true) {
      return this.prisma.$transaction(async tx => {
        const undefaulted = await this.clearDefaults(tx, existing.teamId, id);
        const template = await tx.issueTemplate.update({ data, where: { id } });
        return { template, undefaulted };
      });
    }

    const template = await this.prisma.issueTemplate.update({ data, where: { id } });
    return { template, undefaulted: [] };
  }

  async archive(id: string): Promise<IssueTemplate> {
    const existing = await this.prisma.issueTemplate.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new IssueTemplateNotFoundError();
    }
    return this.prisma.issueTemplate.update({
      data: { archivedAt: new Date() },
      where: { id },
    });
  }

  async delete(id: string): Promise<IssueTemplate> {
    const existing = await this.prisma.issueTemplate.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new IssueTemplateNotFoundError();
    }
    return this.prisma.issueTemplate.delete({ where: { id } });
  }

  async findById(id: string): Promise<IssueTemplate | null> {
    return this.prisma.issueTemplate.findUnique({ where: { id } });
  }

  async findByTeamId(teamId: string, includeArchived = false): Promise<IssueTemplate[]> {
    return this.prisma.issueTemplate.findMany({
      orderBy: [{ isDefault: 'desc' }, { name: 'asc' }],
      where: {
        ...(includeArchived ? {} : { archivedAt: null }),
        teamId,
      },
    });
  }
}
