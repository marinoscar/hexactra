// The cells of an Excel workbook (`.xlsx`) (E57.18, #1152): the sheet names, and one sheet's rows as lines with tab-separated cells.
//
// What is read: the workbook part (sheet names), its relationships (which part is which sheet), the styles (which number formats are
// dates), one sheet, and the shared strings that sheet uses. What is never read: a macro (`xl/vbaProject.bin`), a linked workbook
// (`xl/externalLinks`), a connection, a drawing, an embedded object, or any relationship to an address outside the file. A formula is
// never evaluated: a cell shows the value the workbook's writer cached for it (no cached value, an empty cell).
//
// Bounded by construction: the sheet is read as a stream and reading stops at the row limit (or a cell limit), so a sheet of a million
// rows costs what its first rows cost; the shared strings are then read as a stream and only the strings those rows use are kept.
import { ExtractError, PARSE_LIMITS, type ExtractRange, type ExtractResult } from './types';
import type { TextWindow } from './window';
import { mainPart } from './docx';
import { attr, readXml, relationshipTargets } from './xml';
import type { ZipArchive } from './zip';

type Cell = string | { shared: number };

/** Excel's built-in number formats that show a date or a time. */
const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);

/** Whether a custom number format shows a date or a time: it has a day, month, year, hour or second letter outside quotes and brackets. */
export function isDateFormat(code: string): boolean {
  const bare = code.replace(/"[^"]*"/g, '').replace(/\[[^\]]*\]/g, '').replace(/\\./g, '');
  return /[dmyhs]/i.test(bare) && !/^general$/i.test(bare.trim());
}

const pad = (n: number, w = 2): string => String(n).padStart(w, '0');

/** A date serial as text: a date, a time, or both. */
export function serialToText(serial: number, date1904: boolean): string {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2_958_465.999) return String(serial);
  const days = Math.floor(serial);
  const seconds = Math.round((serial - days) * 86_400);
  const time = `${pad(Math.floor(seconds / 3600) % 24)}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
  if (days === 0 && !date1904) return time;
  // The 1900 system counts a 29 February 1900 that never was: serials after it are one day ahead.
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, days >= 60 ? 30 : 31);
  const d = new Date(epoch + days * 86_400_000);
  const date = `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  return seconds === 0 ? date : `${date} ${time}`;
}

/** A stored number as a person reads it: no binary noise in the last digits. */
function numberText(raw: string): string {
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(n)) return raw;
  return String(Number(n.toPrecision(15)));
}

/** The column of a cell reference, from 0 ("A1" is 0, "AB7" is 27); -1 when it is not one. */
export function columnOf(ref: string | undefined): number {
  if (!ref) return -1;
  let col = 0;
  let i = 0;
  for (; i < ref.length; i++) {
    const c = ref.charCodeAt(i) & ~0x20;
    if (c < 65 || c > 90) break;
    col = col * 26 + (c - 64);
    if (col > 16_384) return -1;
  }
  return i === 0 ? -1 : col - 1;
}

const cellText = (s: string): string => (s.length > PARSE_LIMITS.cellChars ? s.slice(0, PARSE_LIMITS.cellChars) : s).replace(/[\t\r\n]+/g, ' ');

interface SheetRef {
  name: string;
  part: string | null;
}

async function readWorkbook(zip: ZipArchive, part: string): Promise<{ sheets: SheetRef[]; date1904: boolean; styles: string | null; strings: string | null }> {
  const dir = part.includes('/') ? part.slice(0, part.lastIndexOf('/')) : '';
  const file = part.slice(part.lastIndexOf('/') + 1);
  const rels = await relationshipTargets(zip, `${dir ? `${dir}/` : ''}_rels/${file}.rels`, dir);
  const byId = new Map(rels.map((r) => [r.id, r]));
  const sheets: SheetRef[] = [];
  let date1904 = false;
  await readXml(zip, part, {
    open(name, a) {
      if (name === 'workbookPr') date1904 = ['1', 'true'].includes((attr(a, 'date1904') ?? '').toLowerCase());
      if (name !== 'sheet' || sheets.length >= PARSE_LIMITS.maxSheets) return;
      const rel = byId.get(attr(a, 'id') ?? '');
      // A chart sheet or a macro sheet has no cells: it is listed, and reads as empty.
      const isWorksheet = rel !== undefined && /\/worksheet$/.test(rel.type) && zip.has(rel.target);
      sheets.push({ name: (attr(a, 'name') ?? '').slice(0, PARSE_LIMITS.sheetNameChars), part: isWorksheet ? rel.target : null });
    },
  });
  const find = (type: RegExp): string | null => rels.find((r) => type.test(r.type) && zip.has(r.target))?.target ?? null;
  return { sheets, date1904, styles: find(/\/styles$/), strings: find(/\/sharedStrings$/) };
}

/** For each cell style index, whether it shows a date. */
async function readDateStyles(zip: ZipArchive, part: string | null): Promise<boolean[]> {
  const out: boolean[] = [];
  if (!part) return out;
  const custom = new Map<number, boolean>();
  let inCellXfs = false;
  await readXml(zip, part, {
    open(name, a) {
      if (name === 'numFmt' && custom.size < PARSE_LIMITS.maxStyles) custom.set(Number(attr(a, 'numFmtId')), isDateFormat(attr(a, 'formatCode') ?? ''));
      else if (name === 'cellXfs') inCellXfs = true;
      else if (name === 'xf' && inCellXfs && out.length < PARSE_LIMITS.maxStyles) {
        const id = Number(attr(a, 'numFmtId') ?? 0);
        out.push(custom.get(id) ?? BUILTIN_DATE_FORMATS.has(id));
      }
    },
    close(name) {
      if (name === 'cellXfs') inCellXfs = false;
    },
  });
  return out;
}

async function readRows(zip: ZipArchive, part: string, maxRows: number, dateStyles: boolean[], date1904: boolean): Promise<{ rows: Cell[][]; moreRows: boolean }> {
  const rows: Cell[][] = [];
  let cells = 0;
  let chars = 0;
  let moreRows = false;
  let row: Cell[] | null = null;
  let cell: { col: number; type: string; style: number; value: string; inline: string } | null = null;
  let capture: 'v' | 'is' | null = null;
  let phonetic = 0;
  let stop = false;

  const finishCell = (): void => {
    if (!row || !cell) return;
    let value: Cell = '';
    const raw = cell.value;
    switch (cell.type) {
      case 's':
        value = /^\d+$/.test(raw.trim()) ? { shared: Number(raw) } : '';
        break;
      case 'inlineStr':
        value = cellText(cell.inline);
        break;
      case 'b':
        value = raw.trim() === '1' ? 'TRUE' : raw.trim() === '0' ? 'FALSE' : '';
        break;
      case 'str':
      case 'e':
      case 'd':
        value = cellText(raw);
        break;
      default:
        value = raw.trim() === '' ? '' : dateStyles[cell.style] ? serialToText(Number(raw), date1904) : numberText(raw);
    }
    const col = cell.col >= 0 ? cell.col : row.length;
    // Cells are written in column order; one that points backwards is put after the last.
    while (row.length < col) row.push('');
    row.push(value);
    cells += 1;
    if (typeof value === 'string') chars += value.length;
    cell = null;
  };

  await readXml(zip, part, {
    open(name, a) {
      if (stop) return;
      if (name === 'row') {
        if (rows.length >= maxRows || cells >= PARSE_LIMITS.maxCells || chars >= PARSE_LIMITS.maxCollectedChars) {
          moreRows = true;
          stop = true;
          return;
        }
        row = [];
      } else if (name === 'c' && row) {
        cell = { col: columnOf(attr(a, 'r')), type: attr(a, 't') ?? 'n', style: Number(attr(a, 's') ?? 0) || 0, value: '', inline: '' };
      } else if (name === 'v' && cell) capture = 'v';
      else if (name === 'is' && cell) capture = 'is';
      else if (name === 'rPh' || name === 'phoneticPr') phonetic += 1;
    },
    text(text) {
      if (!cell || phonetic > 0) return;
      if (capture === 'v' && cell.value.length < PARSE_LIMITS.cellChars) cell.value += text;
      else if (capture === 'is' && cell.inline.length < PARSE_LIMITS.cellChars) cell.inline += text;
    },
    close(name) {
      if (name === 'rPh' || name === 'phoneticPr') phonetic = Math.max(0, phonetic - 1);
      else if (name === 'v' || name === 'is') capture = null;
      else if (name === 'c') finishCell();
      else if (name === 'row' && row) {
        // Trailing empty cells say nothing; a row with no value at all is left out.
        while (row.length && row[row.length - 1] === '') row.pop();
        if (row.length) rows.push(row);
        row = null;
      }
    },
    done: () => stop,
  });
  return { rows, moreRows };
}

async function readSharedStrings(zip: ZipArchive, part: string | null, wanted: Set<number>): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (!part || wanted.size === 0) return out;
  let last = -1;
  for (const i of wanted) if (i > last) last = i;
  let index = -1;
  let text = '';
  let inT = 0;
  let phonetic = 0;
  let keep = false;
  let kept = 0;
  await readXml(zip, part, {
    open(name) {
      if (name === 'si') {
        index += 1;
        text = '';
        keep = wanted.has(index) && kept < PARSE_LIMITS.maxCollectedChars;
      } else if (name === 't') inT += 1;
      else if (name === 'rPh') phonetic += 1;
    },
    text(t) {
      if (keep && inT > 0 && phonetic === 0 && text.length < PARSE_LIMITS.cellChars) text += t;
    },
    close(name) {
      if (name === 't') inT = Math.max(0, inT - 1);
      else if (name === 'rPh') phonetic = Math.max(0, phonetic - 1);
      else if (name === 'si' && keep) {
        out.set(index, cellText(text));
        kept += text.length;
      }
    },
    done: () => index > last,
  });
  return out;
}

export async function extractXlsx(zip: ZipArchive, range: ExtractRange, window: TextWindow): Promise<NonNullable<ExtractResult['sheet']>> {
  const workbook = await readWorkbook(zip, await mainPart(zip, 'xl/workbook.xml'));
  if (workbook.sheets.length === 0) throw new ExtractError('PARSE_FAILED');
  const names = workbook.sheets.slice(0, PARSE_LIMITS.sheetNames).map((s) => s.name);
  let chosen = workbook.sheets[0]!;
  if (range.sheet !== null) {
    const asked = range.sheet.trim();
    const byName = workbook.sheets.find((s) => s.name === asked) ?? workbook.sheets.find((s) => s.name.toLowerCase() === asked.toLowerCase());
    const byNumber = /^\d{1,5}$/.test(asked) ? workbook.sheets[Number(asked) - 1] : undefined;
    const found = byName ?? byNumber;
    if (!found) return { name: null, names, moreRows: false };
    chosen = found;
  }
  if (!chosen.part) return { name: chosen.name, names, moreRows: false };
  const dateStyles = await readDateStyles(zip, workbook.styles);
  const { rows, moreRows } = await readRows(zip, chosen.part, Math.max(1, range.maxRows ?? PARSE_LIMITS.defaultRows), dateStyles, workbook.date1904);
  const wanted = new Set<number>();
  for (const row of rows) for (const c of row) if (typeof c !== 'string') wanted.add(c.shared);
  const strings = await readSharedStrings(zip, workbook.strings, wanted);
  for (const row of rows) {
    if (window.full) break;
    window.push(`${row.map((c) => (typeof c === 'string' ? c : (strings.get(c.shared) ?? ''))).join('\t')}\n`);
  }
  return { name: chosen.name, names, moreRows };
}
