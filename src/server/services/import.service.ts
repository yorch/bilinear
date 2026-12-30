import { numericSettingDefault } from '@/lib/config';
import type { Issue, PrismaClient } from '../../generated/prisma';
import { type ConfigReader, DEFAULTS_ONLY_CONFIG } from '../config/reader';
import { MAX_PRIORITY, MIN_PRIORITY } from '../lib/limits';
import { childLogger } from '../lib/logger';
import { escapeHtml } from '../lib/markdown-to-html';
import type { IssueService } from './issue.service';

const log = childLogger({ module: 'import' });

const MAX_IMPORT_ROWS_KEY = 'limits.maxImportRows';
const MAX_EXPORT_ROWS_KEY = 'limits.maxExportRows';

// Defaults only — both caps are now resolved through the config chain. The
// import cap was the sibling that never got a per-org column while the export
// cap did; on the registry they are symmetric.
export const MAX_IMPORT_ROWS = numericSettingDefault(MAX_IMPORT_ROWS_KEY);
export const MAX_EXPORT_ROWS = numericSettingDefault(MAX_EXPORT_ROWS_KEY);

export type ImportInputReason =
  | 'BINARY'
  | 'EMPTY'
  | 'NO_ROWS'
  | 'NO_TITLE_COLUMN'
  | 'TOO_MANY_ROWS'
  | 'UNTERMINATED_QUOTE';

/** The file or its column mapping can't be imported as given; the message is for the caller. */
export class ImportInputError extends Error {
  constructor(
    message: string,
    readonly reason: ImportInputReason,
  ) {
    super(message);
    this.name = 'ImportInputError';
  }
}

/** `issueService.create` refusals whose message is written for the caller. */
const REPORTABLE_ROW_ERRORS = new Set([
  'IssueInvalidReferenceError',
  'IssueInvalidStateError',
  'IssueStateRequiredError',
  'IssueValidationError',
  'LabelNotFoundError',
]);

/**
 * What to tell the importer about one failed row. Anything we did not write
 * ourselves (a Prisma error names tables and columns) is only logged: row
 * errors travel in `data`, where GraphQL's error masking never sees them.
 */
export function importRowErrorMessage(err: unknown): string | null {
  return err instanceof Error && REPORTABLE_ROW_ERRORS.has(err.name) ? err.message : null;
}

const DELIMITERS = [',', ';', '\t'] as const;

/** Whichever of the delimiters the header line has most of; comma when in doubt. */
function detectDelimiter(src: string): (typeof DELIMITERS)[number] {
  const counts = { ',': 0, ';': 0, '\t': 0 };
  let inQuotes = false;
  // As in `parseCsv`, a quote opens a quoted field only where a field starts.
  let atFieldStart = true;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          i++;
        } else {
          inQuotes = false;
        }
      }
      continue;
    }
    if (ch === '\n') {
      break;
    }
    if (ch === '"' && atFieldStart) {
      inQuotes = true;
    } else if (ch === ',' || ch === ';' || ch === '\t') {
      counts[ch]++;
    }
    atFieldStart = ch === ',' || ch === ';' || ch === '\t';
  }
  return DELIMITERS.reduce((best, d) => (counts[d] > counts[best] ? d : best));
}

export interface ParsedCsv {
  headers: string[];
  /** For each row, its line in a spreadsheet: the header is 1. */
  rowNumbers: number[];
  rows: string[][];
  /** A quoted field was never closed, so it swallowed the rest of the file. */
  unterminated: boolean;
}

/**
 * Parse CSV text into headers + rows. Handles quoted fields, escaped quotes
 * (""), delimiters/newlines inside quotes, and files separated by
 * semicolons or tabs.
 * Intentionally dependency-free.
 */
export function parseCsv(text: string): ParsedCsv {
  const rows: string[][] = [];
  let field = '';
  let row: string[] = [];
  let inQuotes = false;
  // Normalise CRLF/CR to LF so newline handling is uniform.
  const src = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const delimiter = detectDelimiter(src);

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"' && field === '') {
      // RFC 4180: anywhere else a quote is ordinary text (`Buy 5" screws`).
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  // Flush the trailing field/row unless the input ended on a clean newline.
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  const headers = rows.shift()?.map(h => h.trim()) ?? [];
  const dataRows: string[][] = [];
  const rowNumbers: number[] = [];
  rows.forEach((r, i) => {
    // Drop fully-empty rows (trailing blank lines), keeping the numbering.
    if (r.some(c => c.trim() !== '')) {
      dataRows.push(r);
      rowNumbers.push(i + 2);
    }
  });
  return { headers, rowNumbers, rows: dataRows, unterminated: inQuotes };
}

// Block tags the editor stores a description under, so what our export emits.
const HTML_OPEN = /^<(?:p|h[1-6]|ul|ol|blockquote|pre|table|div|hr|img)(?:\s[^<>]*)?\/?>/i;
const HTML_CLOSE =
  /(?:<\/(?:p|h[1-6]|ul|ol|blockquote|pre|table|div)|<(?:hr|img|br)(?:\s[^<>]*)?\/?)>$/i;

/**
 * A description cell as editor HTML. A cell that already is HTML (it starts and
 * ends with block markup) is kept, so an export re-imports unchanged; anything
 * else is plain text, where `Map<string>` is words and a newline is a line break.
 */
export function descriptionCellToHtml(cell: string): string {
  const text = cell.trim();
  if (!text || (HTML_OPEN.test(text) && HTML_CLOSE.test(text))) {
    return text;
  }
  return text
    .split(/\n\s*\n/)
    .map(paragraph => `<p>${escapeHtml(paragraph.trim()).replace(/\r\n?|\n/g, '<br>')}</p>`)
    .join('');
}

/** {@link parseCsv}, refusing a file that would import as something else than it is. */
function readCsv(text: string): ParsedCsv {
  if (text.includes('\u0000')) {
    throw new ImportInputError('This is not a text file', 'BINARY');
  }
  if (!text.trim()) {
    throw new ImportInputError('The file is empty', 'EMPTY');
  }
  const parsed = parseCsv(text);
  if (parsed.unterminated) {
    throw new ImportInputError('A quoted field is never closed', 'UNTERMINATED_QUOTE');
  }
  return parsed;
}

/** Column → issue field mapping. Values are CSV header names. */
export interface ImportMapping {
  /** Header holding an assignee email. */
  assignee?: string;
  description?: string;
  priority?: string;
  /** Header holding a workflow-state name. */
  state?: string;
  title: string;
}

export interface ImportPreview {
  headers: string[];
  rowCount: number;
  sampleRows: string[][];
}

export interface ImportRowError {
  /** `REJECTED` carries a message written for the caller. */
  code: 'FAILED' | 'MISSING_TITLE' | 'REJECTED';
  message: string | null;
  row: number;
}

export interface ImportResult {
  created: number;
  createdIssues: Issue[];
  errors: ImportRowError[];
  skipped: number;
}

/** A value the import would silently replace with the field's default. */
export interface ImportUnmatchedValue {
  field: 'assignee' | 'priority' | 'state';
  rows: number;
  value: string;
}

export interface ImportCheck {
  missingTitle: number;
  unmatched: ImportUnmatchedValue[];
}

/** Distinct unmatched values listed by {@link ImportService.check}. */
const MAX_UNMATCHED = 50;

// Linear-style priority names → numeric priority (0 none … 4 low).
const PRIORITY_BY_NAME: Record<string, number> = {
  '': 0,
  high: 2,
  low: 4,
  medium: 3,
  'no priority': 0,
  none: 0,
  urgent: 1,
};

/** Null for a value that names no priority. */
function parsePriority(raw: string | undefined): number | null {
  const trimmed = raw?.trim().toLowerCase() ?? '';
  if (Object.hasOwn(PRIORITY_BY_NAME, trimmed)) {
    return PRIORITY_BY_NAME[trimmed];
  }
  const n = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  return Number.isInteger(n) && n >= MIN_PRIORITY && n <= MAX_PRIORITY ? n : null;
}

export class ImportService {
  constructor(
    private prisma: PrismaClient,
    private issueService: IssueService,
    private config: ConfigReader = DEFAULTS_ONLY_CONFIG,
  ) {}

  /** Parse without writing — for the mapping UI. */
  preview(csv: string): ImportPreview {
    const { headers, rows } = readCsv(csv);
    return { headers, rowCount: rows.length, sampleRows: rows.slice(0, 5) };
  }

  /** The parsed file, the mapped column positions and the values they can resolve to. */
  private async prepare(orgId: string, teamId: string, csv: string, mapping: ImportMapping) {
    const parsed = readCsv(csv);
    const { headers, rows } = parsed;
    const maxImportRows = await this.config.getInt(MAX_IMPORT_ROWS_KEY, { orgId });
    if (rows.length > maxImportRows) {
      throw new ImportInputError(
        `Too many rows: ${rows.length}. Maximum is ${maxImportRows}.`,
        'TOO_MANY_ROWS',
      );
    }
    if (rows.length === 0) {
      throw new ImportInputError('The file has no rows below the header', 'NO_ROWS');
    }
    const col = (name: string | undefined): number => (name ? headers.indexOf(name) : -1);
    const columns = {
      assignee: col(mapping.assignee),
      description: col(mapping.description),
      priority: col(mapping.priority),
      state: col(mapping.state),
      title: col(mapping.title),
    };
    if (columns.title === -1) {
      throw new ImportInputError(
        `Title column "${mapping.title}" not found in CSV headers`,
        'NO_TITLE_COLUMN',
      );
    }

    // Preload lookups once (avoid N queries inside the row loop).
    const emailToUserId = new Map<string, string>();
    if (columns.assignee !== -1) {
      const members = await this.prisma.organizationMember.findMany({
        select: { user: { select: { email: true, id: true } } },
        where: { organizationId: orgId },
      });
      for (const m of members) {
        emailToUserId.set(m.user.email.toLowerCase(), m.user.id);
      }
    }
    const stateNameToId = new Map<string, string>();
    if (columns.state !== -1) {
      const states = await this.prisma.workflowState.findMany({
        select: { id: true, name: true },
        where: { archivedAt: null, teamId },
      });
      for (const s of states) {
        stateNameToId.set(s.name.trim().toLowerCase(), s.id);
      }
    }
    return { ...parsed, columns, emailToUserId, stateNameToId };
  }

  /** What an import of this file would skip or replace with a default. */
  async check(
    orgId: string,
    teamId: string,
    csv: string,
    mapping: ImportMapping,
  ): Promise<ImportCheck> {
    const { columns, emailToUserId, rows, stateNameToId } = await this.prepare(
      orgId,
      teamId,
      csv,
      mapping,
    );
    const unmatched = new Map<string, ImportUnmatchedValue>();
    const note = (field: ImportUnmatchedValue['field'], value: string) => {
      const key = `${field}:${value.toLowerCase()}`;
      const entry = unmatched.get(key) ?? { field, rows: 0, value };
      entry.rows++;
      unmatched.set(key, entry);
    };
    let missingTitle = 0;
    for (const cells of rows) {
      if (!cells[columns.title]?.trim()) {
        missingTitle++;
        continue;
      }
      const priority = cells[columns.priority]?.trim();
      if (priority && parsePriority(priority) === null) {
        note('priority', priority);
      }
      const email = cells[columns.assignee]?.trim();
      if (email && !emailToUserId.has(email.toLowerCase())) {
        note('assignee', email);
      }
      const state = cells[columns.state]?.trim();
      if (state && !stateNameToId.has(state.toLowerCase())) {
        note('state', state);
      }
    }
    return { missingTitle, unmatched: [...unmatched.values()].slice(0, MAX_UNMATCHED) };
  }

  /**
   * Create issues from CSV. `title` is required; rows missing a title are
   * skipped. Assignee emails and state names are resolved against the org/team
   * (unknown values fall back to unassigned / the team default state).
   * Returns the created issues so the resolver can emit one SyncAction each.
   */
  async importIssues(
    orgId: string,
    userId: string,
    teamId: string,
    csv: string,
    mapping: ImportMapping,
  ): Promise<ImportResult> {
    const { columns, emailToUserId, rowNumbers, rows, stateNameToId } = await this.prepare(
      orgId,
      teamId,
      csv,
      mapping,
    );

    const result: ImportResult = { created: 0, createdIssues: [], errors: [], skipped: 0 };
    for (let r = 0; r < rows.length; r++) {
      const cells = rows[r];
      const row = rowNumbers[r];
      // A title is one line everywhere it is shown.
      const title = cells[columns.title]?.replace(/\s+/g, ' ').trim();
      if (!title) {
        result.errors.push({ code: 'MISSING_TITLE', message: null, row });
        result.skipped++;
        continue;
      }
      const assigneeEmail = cells[columns.assignee]?.trim().toLowerCase();
      const stateName = cells[columns.state]?.trim().toLowerCase();
      try {
        const issue = await this.issueService.create(orgId, userId, {
          assigneeId: assigneeEmail ? emailToUserId.get(assigneeEmail) : undefined,
          description: descriptionCellToHtml(cells[columns.description] ?? '') || undefined,
          priority:
            columns.priority !== -1 ? (parsePriority(cells[columns.priority]) ?? 0) : undefined,
          stateId: stateName ? stateNameToId.get(stateName) : undefined,
          teamId,
          title,
        });
        result.created++;
        result.createdIssues.push(issue);
      } catch (err) {
        log.warn({ err, row }, 'import row failed');
        const message = importRowErrorMessage(err);
        result.errors.push(
          message === null
            ? { code: 'FAILED', message: null, row }
            : { code: 'REJECTED', message, row },
        );
        result.skipped++;
      }
    }
    return result;
  }

  /**
   * Full JSON export of a team's issues (or the whole org when teamId is
   * omitted), with the names a reader needs to make sense of the ids. Returns a
   * serialisable object; the resolver stringifies it.
   *
   * `take: MAX_EXPORT_ROWS` bounds the response size — without it, a large
   * org's export is an unbounded synchronous query + a potentially huge
   * JSON string built and returned in a single GraphQL response. Comments are
   * bounded by the same cap across the whole export. This is a basic guard,
   * not real pagination.
   */
  async exportData(orgId: string, teamId?: string): Promise<object> {
    const maxRows = await this.config.getInt(MAX_EXPORT_ROWS_KEY, { orgId });
    const person = { select: { email: true, name: true } } as const;

    const issues = await this.prisma.issue.findMany({
      orderBy: { createdAt: 'asc' },
      select: {
        assignee: person,
        assigneeId: true,
        createdAt: true,
        creator: person,
        description: true,
        dueDate: true,
        estimate: true,
        id: true,
        identifier: true,
        labelAssignments: { select: { label: { select: { name: true } } } },
        priority: true,
        project: { select: { name: true } },
        state: { select: { name: true } },
        stateId: true,
        team: { select: { key: true, name: true } },
        teamId: true,
        title: true,
      },
      take: maxRows,
      where: {
        archivedAt: null,
        organizationId: orgId,
        trashed: false,
        ...(teamId ? { teamId } : {}),
      },
    });

    const comments = issues.length
      ? await this.prisma.comment.findMany({
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: { author: person, body: true, createdAt: true, issueId: true },
          take: maxRows + 1,
          where: {
            archivedAt: null,
            issue: {
              archivedAt: null,
              organizationId: orgId,
              trashed: false,
              ...(teamId ? { teamId } : {}),
            },
          },
        })
      : [];
    const commentsByIssue = new Map<string, object[]>();
    for (const { issueId, ...comment } of comments.slice(0, maxRows)) {
      const list = commentsByIssue.get(issueId) ?? [];
      list.push(comment);
      commentsByIssue.set(issueId, list);
    }

    return {
      commentsTruncated: comments.length > maxRows,
      exportedAt: new Date().toISOString(),
      issueCount: issues.length,
      issues: issues.map(({ id, labelAssignments, project, state, team, ...issue }) => ({
        ...issue,
        comments: commentsByIssue.get(id) ?? [],
        labels: labelAssignments.map(a => a.label.name),
        projectName: project?.name ?? null,
        stateName: state?.name ?? null,
        teamKey: team?.key ?? null,
        teamName: team?.name ?? null,
      })),
      truncated: issues.length === maxRows,
    };
  }
}
