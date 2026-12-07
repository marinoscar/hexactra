// The capability matrix (E39.4, #602): for each method of the capability interfaces, whether each kind of account can do it.
// ONE table in code that three things read:
//   * the Microsoft adapter, which answers NOT_SUPPORTED for a method the matrix marks `unsupported` for the account's kind;
//   * `GET /api/connections/providers`, so the Connect dialog and the task UI never offer an unsupported choice;
//   * the docs: the table in docs/connections.md is generated from this and a test fails when they differ
//     (`UPDATE_CAPABILITY_MATRIX_DOC=1 npx jest capability-matrix` rewrites it; review the diff).
// The Google column follows the decision record (docs/decisions/connections-auth.md) and the Google chapter of docs/connections.md:
// with the full `drive` permission (the default since E58.4, #1211; read per connection with `driveScopeOf`) the app finds and opens
// the whole Drive; with the narrow `drive.file` permission (an administrator's opt-in) only the files it created or the owner picked
// (search, metadata, folders). Either way a document or spreadsheet given by id or link is read and changed through the Docs and Sheets permissions without
// a pick. PROVISIONAL like the record: nothing here was tried on a real account.
import { CAPABILITY_METHODS, type CapabilityService, type Effect } from './capabilities';
import type { Capability } from './connections.constants';

export const MATRIX_COLUMNS = ['google', 'microsoft_work', 'microsoft_personal'] as const;
export type MatrixColumn = (typeof MATRIX_COLUMNS)[number];

export const MATRIX_COLUMN_LABEL: Record<MatrixColumn, string> = {
  google: 'Google',
  microsoft_work: 'Microsoft work or school',
  microsoft_personal: 'Microsoft personal',
};

export type Support = 'supported' | 'limited' | 'unsupported';
export interface MatrixCell {
  support: Support;
  /** Plain words: how it is limited, or why it is not supported. */
  note?: string;
}

type MethodKeyOf<S extends CapabilityService> = `${S}.${Extract<keyof (typeof CAPABILITY_METHODS)[S], string>}`;
export type MatrixMethod = MethodKeyOf<'mail'> | MethodKeyOf<'calendar'> | MethodKeyOf<'documents'> | MethodKeyOf<'contacts'>;

const ok: MatrixCell = { support: 'supported' };
const limited = (note: string): MatrixCell => ({ support: 'limited', note });
const no = (note: string): MatrixCell => ({ support: 'unsupported', note });
const row = (google: MatrixCell, work: MatrixCell, personal: MatrixCell = work): Record<MatrixColumn, MatrixCell> => ({ google, microsoft_work: work, microsoft_personal: personal });

const PICKED = 'The whole Drive with the full Drive permission (the default, E58.4); a connection made with the narrow permission (an administrator\'s opt-in, or connected before) sees only files the app created or you picked until it is reconnected.';
const PICKED_FOLDER = 'Any folder with the full Drive permission (the default); with the narrow permission, only a folder the app created or you picked, otherwise the root.';
const NOTIFY = 'Changing an event that has attendees emails them at Microsoft, which cannot be turned off: it is refused unless notifying is allowed.';
const WORKBOOK_PERSONAL = 'Excel workbook calls are not confirmed to work on personal OneDrive; refused until an experiment shows they do.';

export const CAPABILITY_MATRIX: Record<MatrixMethod, Record<MatrixColumn, MatrixCell>> = {
  'mail.search': row(ok, limited('Free text goes through Microsoft search; the other filters are applied to each page, so a page can be short: follow the next page.')),
  'mail.get': row(ok, ok),
  'mail.getAttachment': row(ok, limited('File attachments only; an attached message or a link is not downloadable.')),
  'mail.createDraft': row(ok, ok),
  'mail.send': row(ok, limited('With send-only permission there is no message id in the answer and attachments must be under 3 MB; with the modify switch on, larger ones are sent through a draft.')),
  'mail.modify': row(ok, limited('Microsoft has folders and categories, not labels: archive moves to Archive, labels map to categories (`category:<name>`) and a system label (`SPAM`) or folder (`folder:<id>`) moves the message.')),
  'mail.listLabels': row(ok, limited('Returns folders and categories, with the kind.')),
  'calendar.listCalendars': row(ok, ok),
  'calendar.listEvents': row(ok, limited('Text matches the event title.')),
  'calendar.freeBusy': row(ok, ok, limited('Personal accounts have no free/busy service: computed from the events of the calendar.')),
  'calendar.createEvent': row(ok, limited(`${NOTIFY} A video conference is a Teams meeting.`), limited(`${NOTIFY} No video conference.`)),
  'calendar.updateEvent': row(ok, limited(NOTIFY)),
  'calendar.deleteEvent': row(ok, limited(NOTIFY)),
  'documents.searchFiles': row(limited(PICKED), ok),
  'documents.getFile': row(limited(PICKED), ok),
  'documents.registerPickedFile': row(ok, ok),
  'documents.readDocument': row(ok, limited('Word (.docx) and plain-text files; a PDF or an older .doc is not read.')),
  'documents.createDocument': row(limited(PICKED_FOLDER), limited('Creates a plain Word (.docx) file of paragraphs.')),
  'documents.appendToDocument': row(ok, limited('Rewrites the whole .docx file as a new version; a concurrent edit is detected and refused (conflict).')),
  'documents.readSheet': row(ok, ok, no(WORKBOOK_PERSONAL)),
  'documents.appendRows': row(ok, limited('Rows go into the first table of the sheet, or below the used range when there is none. A failure that leaves it unknown is reported, not retried.'), no(WORKBOOK_PERSONAL)),
  'documents.updateCells': row(ok, limited('Writes the values over the cells from the first cell of the range; null leaves a cell as it is. A failure that leaves it unknown is reported, not retried.'), no(WORKBOOK_PERSONAL)),
  'documents.createSpreadsheet': row(limited(PICKED_FOLDER), limited('Creates an Excel (.xlsx) file with the header row as text.')),
  'documents.uploadFile': row(limited(PICKED_FOLDER), ok),
  'documents.createFolder': row(limited(PICKED_FOLDER), ok),
  'documents.trashFile': row(ok, limited('Moves the file to the recycle bin, where the owner can restore it.')),
  'contacts.search': row(
    limited('Google\'s contact search: names, nicknames, email addresses, phone numbers and organizations, by the start of a word; at most 25 matches. "Other contacts" (people you only emailed) are not searched.'),
    limited('Matches names, nicknames, email addresses, phone digits and the company in the default Contacts folder, read up to 1,000 contacts; sub-folders are not searched.'),
  ),
};

/**
 * The connection file port (E57.19, #1153; connections/files/connection-file-port.ts): which kinds of account move a file's bytes
 * to and from agent storage. THIS is where a provider declares the port: a provider whose cell is `unsupported` is not offered
 * the file tools (`fileTransferSupported`), whatever its adapter can do. The rows are printed in the same table of
 * docs/connections.md; they are not part of `matrixRows()` (the shape of `GET /api/connections/providers` does not change).
 */
export const FILE_TRANSFER_METHODS = {
  getFile: { effect: 'read', capability: 'docs_read' },
  putFile: { effect: 'write', capability: 'docs_write' },
} as const satisfies Record<string, { effect: Effect; capability: Capability }>;
export type FileTransferMethod = keyof typeof FILE_TRANSFER_METHODS;

const PUT_RESUMABLE = 'Up to 500 MB, through a resumable upload session (a failed part is sent again).';

export const FILE_TRANSFER_MATRIX: Record<FileTransferMethod, Record<MatrixColumn, MatrixCell>> = {
  getFile: row(limited(`${PICKED} A Google document, spreadsheet or presentation is exported (PDF unless another format is asked), up to the 10 MB Google exports.`), limited('The file as it is stored; no export to another format.')),
  putFile: row(limited(`${PICKED_FOLDER} ${PUT_RESUMABLE}`), limited(PUT_RESUMABLE)),
};

/** Whether accounts of this provider offer a file transfer method: some column of the provider is not `unsupported`. An unknown provider (an MCP server) offers none. */
export function fileTransferSupported(provider: string, method: FileTransferMethod): boolean {
  const columns = (COLUMNS_OF_PROVIDER as Record<string, readonly MatrixColumn[] | undefined>)[provider];
  return columns !== undefined && columns.some((c) => FILE_TRANSFER_MATRIX[method][c].support !== 'unsupported');
}

export interface MatrixRow {
  method: MatrixMethod;
  service: CapabilityService;
  effect: Effect;
  capability: Capability;
  support: Partial<Record<MatrixColumn, MatrixCell>>;
}

/** The columns that exist for a provider's accounts. */
export const COLUMNS_OF_PROVIDER: Record<'google' | 'microsoft', readonly MatrixColumn[]> = {
  google: ['google'],
  microsoft: ['microsoft_work', 'microsoft_personal'],
};

/** Every method with its tag and the support of the given columns. Order: the order of the interfaces. */
export function matrixRows(columns: readonly MatrixColumn[] = MATRIX_COLUMNS): MatrixRow[] {
  const rows: MatrixRow[] = [];
  for (const [service, methods] of Object.entries(CAPABILITY_METHODS) as [CapabilityService, Record<string, { effect: Effect; capability: Capability }>][]) {
    for (const [name, spec] of Object.entries(methods)) {
      const method = `${service}.${name}` as MatrixMethod;
      const cells = CAPABILITY_MATRIX[method];
      rows.push({ method, service, effect: spec.effect, capability: spec.capability, support: Object.fromEntries(columns.map((c) => [c, cells[c]])) as MatrixRow['support'] });
    }
  }
  return rows;
}

export const matrixCell = (method: MatrixMethod, column: MatrixColumn): MatrixCell => CAPABILITY_MATRIX[method][column];

const SYMBOL: Record<Support, string> = { supported: 'Yes', limited: 'Limited', unsupported: 'No' };

/** The Markdown table of docs/connections.md. Generated, never hand-edited. */
export function matrixMarkdown(): string {
  const head = `| Method | Needs | ${MATRIX_COLUMNS.map((c) => MATRIX_COLUMN_LABEL[c]).join(' | ')} |`;
  const sep = `|---|---|${MATRIX_COLUMNS.map(() => '---').join('|')}|`;
  const text = (cell: MatrixCell): string => (cell.note ? `${SYMBOL[cell.support]}: ${cell.note}` : SYMBOL[cell.support]);
  const body = matrixRows().map((r) => `| \`${r.method}\` | \`${r.capability}\` | ${MATRIX_COLUMNS.map((c) => text(r.support[c]!)).join(' | ')} |`);
  // The connection file port's rows (E57.19), after the three interfaces.
  const files = (Object.keys(FILE_TRANSFER_METHODS) as FileTransferMethod[]).map((m) => `| \`files.${m}\` | \`${FILE_TRANSFER_METHODS[m].capability}\` | ${MATRIX_COLUMNS.map((c) => text(FILE_TRANSFER_MATRIX[m][c])).join(' | ')} |`);
  return [head, sep, ...body, ...files].join('\n');
}
