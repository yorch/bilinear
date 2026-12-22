export const CSV_FIELDS = ['title', 'description', 'priority', 'assignee', 'state'] as const;
export type CsvField = (typeof CSV_FIELDS)[number];
export type CsvMapping = Partial<Record<CsvField, string>>;

/**
 * Column names other trackers and spreadsheets give each field, most specific
 * first. They match literal file headers, so they are not translations; Spanish
 * is here because a file made in Spanish has Spanish headers.
 */
const ALIASES: Record<CsvField, readonly string[]> = {
  assignee: [
    'assignee email',
    'assignee',
    'assigned to',
    'assignees',
    'correo del responsable',
    'responsable',
    'asignado a',
    'asignado',
  ],
  description: ['description', 'body', 'details', 'notes', 'descripcion', 'detalles', 'notas'],
  priority: ['priority', 'prioridad'],
  state: ['status', 'state', 'status name', 'issue status', 'workflow state', 'estado'],
  title: [
    'title',
    'issue title',
    'summary',
    'subject',
    'name',
    'task name',
    'task',
    'titulo',
    'resumen',
    'asunto',
    'nombre',
    'tarea',
  ],
};

/** `Assignee (e-mail)`, `assignee_email` and `Assignee Email` are the same column. */
function normalize(header: string): string {
  return header
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/e-mail/g, 'email')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Best guess at which column holds which field. Each column is used once. */
export function guessCsvMapping(headers: string[]): CsvMapping {
  const names = headers.map(normalize);
  const mapping: CsvMapping = {};
  for (const field of CSV_FIELDS) {
    for (const alias of ALIASES[field]) {
      const at = names.indexOf(alias);
      if (at !== -1) {
        mapping[field] = headers[at];
        break;
      }
    }
  }
  return mapping;
}

/** Named columns no field takes. */
export function unusedCsvColumns(headers: string[], mapping: CsvMapping): string[] {
  const used = new Set(Object.values(mapping));
  return [...new Set(headers)].filter(h => h !== '' && !used.has(h));
}

/** An unused column that looks like the status, while the status has none. */
export function likelyStatusColumn(headers: string[], mapping: CsvMapping): string | null {
  if (mapping.state) {
    return null;
  }
  return (
    unusedCsvColumns(headers, mapping).find(h =>
      /(^| )(status|state|stage|estado|etapa)( |$)/.test(normalize(h)),
    ) ?? null
  );
}

/**
 * The text of a CSV file. Spreadsheets on Windows still save in a legacy
 * encoding, which reads as broken letters when taken for UTF-8; `guessed` says
 * that happened, since which legacy encoding it was can't be known.
 */
export function decodeCsv(bytes: ArrayBuffer): { guessed: boolean; text: string } {
  const [first, second] = new Uint8Array(bytes.slice(0, 2));
  if (first === 0xff && second === 0xfe) {
    return { guessed: false, text: new TextDecoder('utf-16le').decode(bytes) };
  }
  try {
    return { guessed: false, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    return { guessed: true, text: new TextDecoder('windows-1252').decode(bytes) };
  }
}
