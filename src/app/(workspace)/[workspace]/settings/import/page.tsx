'use client';

import { observer } from 'mobx-react-lite';
import { useRef, useState } from 'react';
import { GithubImportSection } from '@/components/settings/github-import-section';
import { Button } from '@/components/ui/button';
import { PageHeader } from '@/components/ui/page-header';
import { ScrollX } from '@/components/ui/scroll-x';
import { SimpleSelect } from '@/components/ui/select';
import { RowsSkeleton } from '@/components/ui/skeleton';
import { useDocumentTitle } from '@/hooks/use-document-title';
import { useRetryableFetch } from '@/hooks/use-retryable-fetch';
import { useTranslations } from '@/hooks/use-translations';
import { GqlError, gqlMutate, gqlQuery } from '@/lib/graphql';
import { toast } from '@/lib/toast';
import { getErrorMessage } from '@/lib/utils';
import { canWriteToTeam } from '@/lib/viewer-team-roles';
import { useStore } from '@/providers/store-provider';

const PREVIEW_QUERY = `
  query CsvImportPreview($csv: String!) {
    csvImportPreview(csv: $csv) { headers rowCount sampleRows }
  }
`;

const CHECK_QUERY = `
  query CsvImportCheck($input: CsvImportInput!) {
    csvImportCheck(input: $input) { missingTitle unmatched { field value rows } }
  }
`;

const IMPORT_MUTATION = `
  mutation CsvImportIssues($input: CsvImportInput!) {
    csvImportIssues(input: $input) { success created skipped errors { row code message } }
  }
`;

const EXPORT_QUERY = `
  query OrganizationExport($teamId: ID) { organizationExport(teamId: $teamId) }
`;

// Mappable issue fields → label. `title` is required; the rest optional.
const MAPPABLE_FIELDS = [
  { key: 'title', labelKey: 'settings.import.fieldTitle', required: true },
  { key: 'description', labelKey: 'settings.import.fieldDescription', required: false },
  { key: 'priority', labelKey: 'settings.import.fieldPriority', required: false },
  { key: 'assignee', labelKey: 'settings.import.fieldAssignee', required: false },
  { key: 'state', labelKey: 'settings.import.fieldState', required: false },
] as const;

type FieldKey = (typeof MAPPABLE_FIELDS)[number]['key'];

// English header names used for best-effort auto-mapping against CSV headers.
// Not translated — this matches literal CSV column names, not display text.
const MAPPABLE_FIELD_MATCH_LABELS: Record<FieldKey, string> = {
  assignee: 'Assignee (email)',
  description: 'Description',
  priority: 'Priority',
  state: 'Status (name)',
  title: 'Title',
};

interface ImportResult {
  created: number;
  errors: Array<{ code: string; message: string | null; row: number }>;
  skipped: number;
}

interface ImportCheck {
  missingTitle: number;
  unmatched: Array<{ field: 'assignee' | 'priority' | 'state'; rows: number; value: string }>;
}

const UNMATCHED_KEYS = {
  assignee: 'settings.import.unmatchedAssignee',
  priority: 'settings.import.unmatchedPriority',
  state: 'settings.import.unmatchedState',
} as const;

/** Wording for each `reason` the server refuses a file with. */
const REFUSAL_KEYS: Record<string, string> = {
  BINARY: 'settings.import.binaryFile',
  EMPTY: 'settings.import.emptyFile',
  NO_ROWS: 'settings.import.noRows',
  UNTERMINATED_QUOTE: 'settings.import.unterminatedQuote',
};

const ImportSettingsPage = observer(function ImportSettingsPage() {
  const t = useTranslations();
  useDocumentTitle(t('settings.import.title'));
  const { organizationMemberStore, teamStore, userStore } = useStore();
  const viewerRole = userStore.currentUser
    ? organizationMemberStore.rolesByUserId[userStore.currentUser.id]
    : undefined;
  const isAdmin = viewerRole === 'owner' || viewerRole === 'admin';
  // Importing takes team membership (not as a guest), for admins too.
  const teams = teamStore.all.filter(team => canWriteToTeam(team.id));

  const [csv, setCsv] = useState('');
  // Import has NO default team: silently filing a CSV into whichever team
  // happens to be first is how issues end up in the wrong place.
  const [teamId, setTeamId] = useState('');
  const [fileName, setFileName] = useState('');
  const [exportTeamId, setExportTeamId] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [headers, setHeaders] = useState<string[]>([]);
  const [rowCount, setRowCount] = useState(0);
  const [sampleRows, setSampleRows] = useState<string[][]>([]);
  const [mapping, setMapping] = useState<Partial<Record<FieldKey, string>>>({});
  const [importing, setImporting] = useState(false);
  // The preview parses the whole CSV server-side; on a large file that is
  // long enough that a silent gap read as "the picker did nothing".
  const [previewing, setPreviewing] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);

  const activeTeamId = teamId;

  // Best-effort auto-map by case-insensitive header name match.
  function autoMap(hdrs: string[]) {
    const next: Partial<Record<FieldKey, string>> = {};
    for (const f of MAPPABLE_FIELDS) {
      const hit = hdrs.find(
        h =>
          h.toLowerCase() === f.key ||
          h.toLowerCase() === MAPPABLE_FIELD_MATCH_LABELS[f.key].toLowerCase(),
      );
      if (hit) {
        next[f.key] = hit;
      }
    }
    return next;
  }

  function downloadTemplate() {
    const header = MAPPABLE_FIELDS.map(f => MAPPABLE_FIELD_MATCH_LABELS[f.key]).join(',');
    const blob = new Blob([`${header}\n`], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.download = 'bilinear-import-template.csv';
    a.href = url;
    a.click();
    URL.revokeObjectURL(url);
  }

  const refusal = (err: unknown, fallback: string): string => {
    const reason = err instanceof GqlError ? err.extensions?.reason : undefined;
    const key = typeof reason === 'string' ? REFUSAL_KEYS[reason] : undefined;
    return key ? t(key) : getErrorMessage(err, fallback);
  };

  /** Forget the chosen file, so a second click cannot import it again. */
  function clearFile() {
    setCsv('');
    setFileName('');
    setHeaders([]);
    setRowCount(0);
    setSampleRows([]);
    setMapping({});
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  }

  const check = useRetryableFetch<ImportCheck | null>(
    async () =>
      csv && activeTeamId && mapping.title
        ? await gqlQuery<ImportCheck | null>(
            CHECK_QUERY,
            { input: { csv, mapping, teamId: activeTeamId } },
            'csvImportCheck',
          )
        : null,
    [csv, activeTeamId, JSON.stringify(mapping)],
    null,
  );

  async function handleFile(file: File) {
    clearFile();
    setResult(null);
    setFileName(file.name);
    const text = await file.text();
    await runPreview(text);
  }

  async function runPreview(text: string) {
    if (!text.trim()) {
      toast.error(t('settings.import.emptyFile'));
      return;
    }
    setPreviewing(true);
    try {
      const data = await gqlQuery<{
        headers: string[];
        rowCount: number;
        sampleRows: string[][];
      } | null>(PREVIEW_QUERY, { csv: text }, 'csvImportPreview');
      if (!data) {
        toast.error(t('settings.import.couldNotParseCsv'));
        return;
      }
      if (data.rowCount === 0) {
        toast.error(t('settings.import.noRows'));
        return;
      }
      setCsv(text);
      setHeaders(data.headers);
      setRowCount(data.rowCount);
      setSampleRows(data.sampleRows);
      setMapping(autoMap(data.headers));
    } catch (err) {
      toast.error(refusal(err, t('settings.import.couldNotParseCsv')));
    } finally {
      setPreviewing(false);
    }
  }

  async function runImport() {
    if (!activeTeamId) {
      toast.error(t('settings.import.selectTeam'));
      return;
    }
    if (!mapping.title) {
      toast.error(t('settings.import.mapTitleColumn'));
      return;
    }
    setImporting(true);
    try {
      const data = (
        (await gqlMutate(IMPORT_MUTATION, {
          input: { csv, mapping, teamId: activeTeamId },
        })) as { csvImportIssues?: ImportResult }
      ).csvImportIssues;
      if (!data) {
        toast.error(t('settings.import.importFailed'));
        return;
      }
      setResult(data);
      clearFile();
      toast.success(t('settings.import.importedCount', { count: data.created }));
    } catch (err) {
      toast.error(refusal(err, t('settings.import.importFailed')));
    } finally {
      setImporting(false);
    }
  }

  async function runExport() {
    try {
      // `organizationExport` is org-admin only: a non-admin gets HTTP 200 with a
      // FORBIDDEN error, which used to bail out silently (no download, no toast).
      const json = await gqlQuery<string | null>(
        EXPORT_QUERY,
        { teamId: exportTeamId || null },
        'organizationExport',
      );
      if (!json) {
        toast.error(t('settings.import.exportFailed'));
        return;
      }
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.download = 'bilinear-export.json';
      a.href = url;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      toast.error(getErrorMessage(err, t('settings.import.exportFailed')));
    }
  }

  return (
    <div className="flex flex-1 flex-col overflow-y-auto">
      <PageHeader
        description={t('settings.import.description')}
        title={t('settings.import.title')}
      />
      <div className="mx-auto w-full max-w-2xl space-y-8 px-4 py-6 md:p-8">
        {viewerRole !== undefined && teams.length === 0 && (
          <p className="rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground">
            {t('settings.import.needTeam')}
          </p>
        )}

        {/* Import */}
        <section className="space-y-4 rounded-lg border border-border bg-card p-4 md:p-6">
          <h2 className="font-medium">{t('settings.import.importHeading')}</h2>
          <p className="text-xs text-muted-foreground">{t('settings.import.columnsHint')}</p>

          <div className="space-y-3">
            <div>
              <span className="mb-1 block text-sm font-medium">
                {t('settings.import.importIntoTeam')} <span className="text-danger">*</span>
              </span>
              <SimpleSelect
                ariaLabel={t('settings.import.importIntoTeam')}
                onChange={setTeamId}
                options={teams.map(team => ({ label: team.name, value: team.id }))}
                placeholder={
                  teams.length === 0
                    ? t('settings.import.noTeams')
                    : t('settings.import.chooseTeam')
                }
                value={activeTeamId}
              />
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <input
                accept=".csv,text/csv"
                aria-label={t('settings.import.csvFile')}
                className="sr-only"
                onChange={e => {
                  const f = e.target.files?.[0];
                  if (f) {
                    void handleFile(f);
                  }
                }}
                ref={fileInputRef}
                tabIndex={-1}
                type="file"
              />
              <Button
                onClick={() => fileInputRef.current?.click()}
                size="sm"
                type="button"
                variant="outline"
              >
                {t('settings.import.chooseCsv')}
              </Button>
              <span className="min-w-0 truncate text-sm text-muted-foreground">
                {fileName || t('settings.import.noFileChosen')}
              </span>
              <Button
                className="ml-auto"
                onClick={downloadTemplate}
                size="sm"
                type="button"
                variant="ghost"
              >
                {t('settings.import.downloadTemplate')}
              </Button>
            </div>
          </div>

          {previewing && <RowsSkeleton count={3} />}

          {!previewing && headers.length > 0 && (
            <>
              <p className="text-xs text-muted-foreground">
                {t('settings.import.rowsDetected', { count: rowCount })}
              </p>
              <div className="space-y-2">
                {MAPPABLE_FIELDS.map(f => (
                  <div className="flex items-center justify-between gap-3" key={f.key}>
                    <span className="text-sm">
                      {t(f.labelKey)}
                      {f.required && <span className="text-danger"> *</span>}
                    </span>
                    <SimpleSelect
                      ariaLabel={t(f.labelKey)}
                      className="w-48 max-w-[55%]"
                      onChange={value => setMapping(m => ({ ...m, [f.key]: value || undefined }))}
                      options={[
                        { label: t('settings.import.noneOption'), value: '' },
                        ...headers.map(h => ({ label: h, value: h })),
                      ]}
                      value={mapping[f.key] ?? ''}
                    />
                  </div>
                ))}
              </div>
              <div>
                <p className="mb-1 text-xs font-medium text-muted-foreground">
                  {t('settings.import.firstRows')}
                </p>
                <ScrollX className="rounded border border-border">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="border-b border-border bg-muted text-left">
                        {headers.map((h, i) => (
                          // biome-ignore lint/suspicious/noArrayIndexKey: columns can repeat a name and never reorder
                          <th className="whitespace-nowrap px-2 py-1 font-medium" key={i}>
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {sampleRows.map((cells, r) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: a static preview
                        <tr key={r}>
                          {headers.map((_h, i) => (
                            // biome-ignore lint/suspicious/noArrayIndexKey: a static preview
                            <td className="max-w-48 truncate px-2 py-1" key={i}>
                              {cells[i]}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </ScrollX>
              </div>
              {check.error && (
                <p className="text-xs text-danger-subtle-foreground">
                  {refusal(check.cause, t('settings.import.checkFailed'))}
                </p>
              )}
              {!check.loading &&
                check.data &&
                (check.data.missingTitle > 0 || check.data.unmatched.length > 0) && (
                  <ul
                    className="max-h-40 list-disc overflow-auto rounded-md bg-warning-subtle py-2 pr-3 pl-7 text-xs text-warning-subtle-foreground"
                    role="status"
                  >
                    {check.data.missingTitle > 0 && (
                      <li>{t('settings.import.willSkip', { count: check.data.missingTitle })}</li>
                    )}
                    {check.data.unmatched.map(u => (
                      <li key={`${u.field}:${u.value}`}>
                        {t(UNMATCHED_KEYS[u.field], { count: u.rows, value: u.value })}
                      </li>
                    ))}
                  </ul>
                )}
              <Button
                disabled={importing || check.loading || !mapping.title || !activeTeamId}
                onClick={() => void runImport()}
                size="sm"
                type="button"
              >
                {importing
                  ? t('settings.import.importingEllipsis')
                  : t('settings.import.importCount', { count: rowCount })}
              </Button>
            </>
          )}

          {result && (
            <div className="rounded-md bg-muted/50 p-3 text-sm">
              <p>
                {t('settings.import.createdSkipped', {
                  created: result.created,
                  skipped: result.skipped,
                })}
              </p>
              {result.errors.length > 0 && (
                <ul className="mt-2 max-h-40 list-disc overflow-auto pl-5 text-xs text-danger-subtle-foreground">
                  {result.errors.map(e => (
                    <li key={e.row}>
                      {t('settings.import.rowSkipped', {
                        reason:
                          e.code === 'MISSING_TITLE'
                            ? t('settings.import.reasonMissingTitle')
                            : (e.message ?? t('settings.import.reasonFailed')),
                        row: e.row,
                      })}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </section>

        <GithubImportSection teams={teams.map(team => ({ id: team.id, name: team.name }))} />

        {/* Export */}
        <section className="space-y-3 rounded-lg border border-border bg-card p-4 md:p-6">
          <h2 className="font-medium">{t('settings.import.exportHeading')}</h2>
          {viewerRole === undefined ? (
            <RowsSkeleton count={2} />
          ) : isAdmin ? (
            <>
              <p className="text-sm text-muted-foreground">
                {t('settings.import.exportDescription')}
              </p>
              <div>
                <span className="mb-1 block text-sm font-medium">
                  {t('settings.import.exportTeam')}
                </span>
                <SimpleSelect
                  ariaLabel={t('settings.import.exportTeam')}
                  onChange={setExportTeamId}
                  options={[
                    { label: t('settings.import.allTeams'), value: '' },
                    ...teamStore.all.map(team => ({ label: team.name, value: team.id })),
                  ]}
                  value={exportTeamId}
                />
              </div>
              <Button onClick={() => void runExport()} size="sm" type="button" variant="outline">
                {t('settings.import.exportJson')}
              </Button>
            </>
          ) : (
            <p className="text-sm text-muted-foreground">{t('settings.import.exportForbidden')}</p>
          )}
        </section>
      </div>
    </div>
  );
});

export default ImportSettingsPage;
