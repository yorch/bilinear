import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStubConfig } from '../../test/config-mock';
import { TEST_ORG, TEST_TEAM, TEST_USER } from '../../test/fixtures';
import { createMockPrisma, type MockPrismaClient } from '../../test/prisma-mock';
import {
  descriptionCellToHtml,
  ImportService,
  MAX_EXPORT_ROWS,
  MAX_IMPORT_ROWS,
  parseCsv,
} from './import.service';
import { IssueValidationError } from './issue.service';

describe('parseCsv', () => {
  it('parses headers and rows', () => {
    const { headers, rows } = parseCsv('Title,Priority\nFix bug,High\nAdd feature,Low');
    expect(headers).toEqual(['Title', 'Priority']);
    expect(rows).toEqual([
      ['Fix bug', 'High'],
      ['Add feature', 'Low'],
    ]);
  });

  it('handles quoted fields with commas, newlines, and escaped quotes', () => {
    const csv = 'Title,Desc\n"Fix, urgently","line1\nline2"\n"He said ""hi""",ok';
    const { rows } = parseCsv(csv);
    expect(rows[0]).toEqual(['Fix, urgently', 'line1\nline2']);
    expect(rows[1]).toEqual(['He said "hi"', 'ok']);
  });

  it.each([';', '\t'])('splits a file separated by %j', delimiter => {
    const { headers, rows } = parseCsv(`Title${delimiter}Status\nA, b${delimiter}Todo`);
    expect(headers).toEqual(['Title', 'Status']);
    expect(rows).toEqual([['A, b', 'Todo']]);
  });

  it('ignores trailing blank lines and CRLF', () => {
    const { rows } = parseCsv('Title\r\nA\r\n\r\n');
    expect(rows).toEqual([['A']]);
  });
});

describe('quotes inside unquoted fields', () => {
  it('keeps a mid-field quote as text instead of swallowing the rows below', () => {
    const { rows, unterminated } = parseCsv('Title,Desc\nBuy 5" screws,desc\nNext,ok');
    expect(unterminated).toBe(false);
    expect(rows).toEqual([
      ['Buy 5" screws', 'desc'],
      ['Next', 'ok'],
    ]);
  });

  it('does not let a stray quote in the header hide the delimiter', () => {
    const { headers } = parseCsv('Size 5";Title;Status\na;b;c');
    expect(headers).toEqual(['Size 5"', 'Title', 'Status']);
  });
});

describe('descriptionCellToHtml', () => {
  it('escapes plain text and keeps its line structure', () => {
    expect(descriptionCellToHtml('Use Map<string> & co\nsecond\n\nnew para')).toBe(
      '<p>Use Map&lt;string&gt; &amp; co<br>second</p><p>new para</p>',
    );
  });

  it('keeps stored editor HTML as it is', () => {
    const html = '<p>Hello <strong>there</strong></p><ul><li><p>x</p></li></ul>';
    expect(descriptionCellToHtml(html)).toBe(html);
  });

  it('treats text that only mentions a tag as text', () => {
    expect(descriptionCellToHtml('<p> tags are broken')).toBe('<p>&lt;p&gt; tags are broken</p>');
  });

  it('round-trips an exported description through a CSV import', async () => {
    const stored = '<h2>Steps</h2><p>a, "b"</p>';
    const prisma = createMockPrisma();
    const issueService = { create: vi.fn().mockResolvedValue({ id: 'i' }) };
    const svc = new ImportService(prisma as never, issueService as never);
    const quote = (v: string) => `"${v.replaceAll('"', '""')}"`;

    await svc.importIssues(
      TEST_ORG.id,
      TEST_USER.id,
      TEST_TEAM.id,
      `Title,Description\nOne,${quote(stored)}\nTwo,${quote('if a<b\nstop')}`,
      { description: 'Description', title: 'Title' },
    );

    expect(issueService.create.mock.calls.map(c => c[2].description)).toEqual([
      stored,
      '<p>if a&lt;b<br>stop</p>',
    ]);
  });
});

describe('ImportService.importIssues', () => {
  let prisma: MockPrismaClient;
  let issueService: { create: ReturnType<typeof vi.fn> };
  let svc: ImportService;

  beforeEach(() => {
    prisma = createMockPrisma();
    issueService = { create: vi.fn() };
    svc = new ImportService(prisma as never, issueService as never);
  });

  it('creates issues, resolving assignee email and state name', async () => {
    prisma.organizationMember.findMany.mockResolvedValue([
      { user: { email: 'Dev@Example.com', id: 'user-1' } },
    ]);
    prisma.workflowState.findMany.mockResolvedValue([{ id: 'state-todo', name: 'Todo' }]);
    issueService.create.mockImplementation(async (_o, _u, input) => ({
      id: `issue-${input.title}`,
      ...input,
    }));

    // Row 2 has an empty title (but a non-empty cell so it isn't dropped as blank).
    const csv =
      'Name,Owner,Status,Prio\nFix login,dev@example.com,Todo,Urgent\n,someone@example.com,Todo,Low';
    const result = await svc.importIssues(TEST_ORG.id, TEST_USER.id, TEST_TEAM.id, csv, {
      assignee: 'Owner',
      priority: 'Prio',
      state: 'Status',
      title: 'Name',
    });

    expect(result.created).toBe(1);
    // Second row has an empty title → skipped.
    expect(result.skipped).toBe(1);
    expect(result.errors).toEqual([{ code: 'MISSING_TITLE', message: null, row: 3 }]);
    expect(issueService.create).toHaveBeenCalledWith(
      TEST_ORG.id,
      TEST_USER.id,
      expect.objectContaining({
        assigneeId: 'user-1', // email matched case-insensitively
        priority: 1, // "Urgent" → 1
        stateId: 'state-todo',
        teamId: TEST_TEAM.id,
        title: 'Fix login',
      }),
    );
  });

  it('records a row error and keeps going when create throws', async () => {
    prisma.organizationMember.findMany.mockResolvedValue([]);
    prisma.workflowState.findMany.mockResolvedValue([]);
    issueService.create
      .mockRejectedValueOnce(new Error('bad state'))
      .mockResolvedValueOnce({ id: 'issue-2' });

    const result = await svc.importIssues(TEST_ORG.id, TEST_USER.id, TEST_TEAM.id, 'Title\nA\nB', {
      title: 'Title',
    });

    expect(result.created).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.errors).toEqual([{ code: 'FAILED', message: null, row: 2 }]);
  });

  it("passes the issue service's own validation message through", async () => {
    issueService.create.mockRejectedValueOnce(new IssueValidationError('title is too long'));
    const result = await svc.importIssues(TEST_ORG.id, TEST_USER.id, TEST_TEAM.id, 'Title\nA', {
      title: 'Title',
    });
    expect(result.errors).toEqual([{ code: 'REJECTED', message: 'title is too long', row: 2 }]);
  });

  it('numbers rows as a spreadsheet does, counting blank and multi-line rows', async () => {
    const result = await svc.importIssues(
      TEST_ORG.id,
      TEST_USER.id,
      TEST_TEAM.id,
      'Title,Note\n"a\nb",x\n\n,lost',
      { title: 'Title' },
    );
    expect(result.errors).toEqual([{ code: 'MISSING_TITLE', message: null, row: 4 }]);
  });

  it('lists every value an import would replace with a default', async () => {
    prisma.organizationMember.findMany.mockResolvedValue([
      { user: { email: 'dev@example.com', id: 'user-1' } },
    ]);
    prisma.workflowState.findMany.mockResolvedValue([{ id: 'state-todo', name: 'Todo' }]);
    const csv = [
      'Title;Priority;Who;Status',
      'a;Superurgent;nobody@example.com;Nope',
      'b;superurgent;dev@example.com;todo',
      'c;3abc;;',
      ';Urgent;;',
    ].join('\n');

    const check = await svc.check(TEST_ORG.id, TEST_TEAM.id, csv, {
      assignee: 'Who',
      priority: 'Priority',
      state: 'Status',
      title: 'Title',
    });

    expect(check).toEqual({
      missingTitle: 1,
      unmatched: [
        { field: 'priority', rows: 2, value: 'Superurgent' },
        { field: 'assignee', rows: 1, value: 'nobody@example.com' },
        { field: 'state', rows: 1, value: 'Nope' },
        { field: 'priority', rows: 1, value: '3abc' },
      ],
    });
    expect(issueService.create).not.toHaveBeenCalled();
  });

  it.each([
    ['', 'EMPTY'],
    ['Title\n', 'NO_ROWS'],
    ['Title\n"never closed\nb', 'UNTERMINATED_QUOTE'],
    ['Title\n\u0000PNG', 'BINARY'],
  ])('refuses %j as %s', async (csv, reason) => {
    await expect(
      svc.importIssues(TEST_ORG.id, TEST_USER.id, TEST_TEAM.id, csv, { title: 'Title' }),
    ).rejects.toMatchObject({ reason });
    expect(issueService.create).not.toHaveBeenCalled();
  });

  it('throws when the title column is missing', async () => {
    await expect(
      svc.importIssues(TEST_ORG.id, TEST_USER.id, TEST_TEAM.id, 'A,B\n1,2', { title: 'Nope' }),
    ).rejects.toThrow(/not found/);
  });

  it('rejects files over the row cap', async () => {
    const rows = Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, i) => `Issue ${i}`).join('\n');
    await expect(
      svc.importIssues(TEST_ORG.id, TEST_USER.id, TEST_TEAM.id, `Title\n${rows}`, {
        title: 'Title',
      }),
    ).rejects.toThrow(/Too many rows/);
  });
});

describe('ImportService.exportData', () => {
  let prisma: MockPrismaClient;
  let svc: ImportService;

  beforeEach(() => {
    prisma = createMockPrisma();
    svc = new ImportService(prisma as never, { create: vi.fn() } as never);
    // exportData resolves the org's plan-tier cap through the config chain
    // (`limits.maxExportRows`); with no stub it gets the registry default.
    prisma.organization.findUnique.mockResolvedValue(TEST_ORG);
    prisma.comment.findMany.mockResolvedValue([]);
  });

  it('exports names, labels and comments beside the ids', async () => {
    prisma.issue.findMany.mockResolvedValue([
      {
        id: 'i1',
        labelAssignments: [{ label: { name: 'bug' } }],
        project: { name: 'Launch' },
        state: { name: 'Todo' },
        team: { key: 'ENG', name: 'Engineering' },
        title: 'A',
      },
    ]);
    prisma.comment.findMany.mockResolvedValue([
      { author: { name: 'Ada' }, body: 'hi', createdAt: new Date(0), issueId: 'i1' },
    ]);

    const result = (await svc.exportData(TEST_ORG.id)) as {
      commentsTruncated: boolean;
      issues: Record<string, unknown>[];
    };

    expect(result.commentsTruncated).toBe(false);
    expect(result.issues[0]).toMatchObject({
      comments: [{ author: { name: 'Ada' }, body: 'hi' }],
      labels: ['bug'],
      projectName: 'Launch',
      stateName: 'Todo',
      teamKey: 'ENG',
      title: 'A',
    });
  });

  it('caps the query at MAX_EXPORT_ROWS and reports truncated when hit', async () => {
    const rows = Array.from({ length: MAX_EXPORT_ROWS }, (_, i) => ({
      identifier: `ENG-${i}`,
      labelAssignments: [],
      title: `Issue ${i}`,
    }));
    prisma.issue.findMany.mockResolvedValue(rows);

    const result = (await svc.exportData(TEST_ORG.id)) as {
      issueCount: number;
      truncated: boolean;
    };

    expect(prisma.issue.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: MAX_EXPORT_ROWS }),
    );
    expect(result.issueCount).toBe(MAX_EXPORT_ROWS);
    expect(result.truncated).toBe(true);
  });

  it('honours an org-configured maxExportRows override', async () => {
    svc = new ImportService(
      prisma as never,
      { create: vi.fn() } as never,
      createStubConfig({ 'limits.maxExportRows': 3 }),
    );
    const rows = Array.from({ length: 3 }, (_, i) => ({
      identifier: `ENG-${i}`,
      labelAssignments: [],
      title: `Issue ${i}`,
    }));
    prisma.issue.findMany.mockResolvedValue(rows);

    const result = (await svc.exportData(TEST_ORG.id)) as {
      issueCount: number;
      truncated: boolean;
    };

    expect(prisma.issue.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 3 }));
    expect(result.truncated).toBe(true);
  });

  it('reports truncated=false when under the cap', async () => {
    prisma.issue.findMany.mockResolvedValue([
      { identifier: 'ENG-1', labelAssignments: [], title: 'Only issue' },
    ]);

    const result = (await svc.exportData(TEST_ORG.id)) as { truncated: boolean };

    expect(result.truncated).toBe(false);
  });

  it('scopes to a single team when teamId is provided', async () => {
    prisma.issue.findMany.mockResolvedValue([]);

    await svc.exportData(TEST_ORG.id, TEST_TEAM.id);

    expect(prisma.issue.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ organizationId: TEST_ORG.id, teamId: TEST_TEAM.id }),
      }),
    );
  });
});
