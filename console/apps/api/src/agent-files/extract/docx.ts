// The text of a Word document (`.docx`) (E57.18, #1152): the paragraphs and tables of the main document part, in order. Nothing else of
// the package is read: not a macro (`vbaProject.bin`), not an embedded object, not an image, not a relationship to an address outside
// the file (a remote template, a linked picture, a hyperlink). The part is tokenised as XML and its text runs are read; a field's code,
// tracked deletions and the fallback copy of a drawing's text are left out.
//
// A paragraph is a line. A table row is a line with its cells separated by tabs.
import { ExtractError, PARSE_LIMITS } from './types';
import type { TextWindow } from './window';
import { attr, readXml, relationshipTargets } from './xml';
import type { ZipArchive } from './zip';

const MAIN_TYPE = /\/officeDocument$/;

export async function mainPart(zip: ZipArchive, fallback: string): Promise<string> {
  const rels = await relationshipTargets(zip, '_rels/.rels', '');
  const named = rels.find((r) => MAIN_TYPE.test(r.type))?.target;
  const part = named && zip.has(named) ? named : fallback;
  if (!zip.has(part)) throw new ExtractError('PARSE_FAILED');
  return part;
}

export async function extractDocx(zip: ZipArchive, window: TextWindow): Promise<void> {
  const part = await mainPart(zip, 'word/document.xml');
  let inText = 0;
  /** Inside elements whose text is not the document's: a deleted run, a field's code, the fallback of an alternate content. */
  let skip = 0;
  let line = '';
  // One entry per open table: the cells of its current row, and the text of its current cell.
  const tables: { row: string[]; cell: string }[] = [];
  let sawBody = false;

  const endParagraph = (): void => {
    const table = tables[tables.length - 1];
    if (table) {
      // Paragraphs of one cell are joined on one line: a row stays a row.
      if (table.cell.length < PARSE_LIMITS.cellChars) table.cell = table.cell ? `${table.cell} ${line.trim()}`.trim() : line.trim();
    } else {
      window.push(`${line.replace(/\s+$/, '')}\n`);
    }
    line = '';
  };

  await readXml(zip, part, {
    open(name, a) {
      if (skip > 0) {
        skip += 1;
        return;
      }
      switch (name) {
        case 'body':
          sawBody = true;
          return;
        case 'Fallback':
        case 'delText':
        case 'instrText':
        case 'del':
          skip = 1;
          return;
        case 't':
          inText += 1;
          return;
        case 'tab':
          line += '\t';
          return;
        case 'br':
        case 'cr':
          // A line break inside a cell would split its row.
          line += tables.length ? ' ' : attr(a, 'type') === 'page' ? '\n\n' : '\n';
          return;
        case 'noBreakHyphen':
          line += '-';
          return;
        case 'tbl':
          if (line.trim() !== '' && tables.length === 0) endParagraph();
          tables.push({ row: [], cell: '' });
          return;
        default:
      }
    },
    text(text) {
      if (skip !== 0 || inText === 0) return;
      line += text;
      if (line.length <= PARSE_LIMITS.lineChars) return;
      // A paragraph without end is given out in pieces; a cell keeps only its first part.
      const table = tables[tables.length - 1];
      if (!table) window.push(line);
      else if (table.cell.length < PARSE_LIMITS.cellChars) table.cell += line;
      line = '';
    },
    close(name) {
      if (skip > 0) {
        skip -= 1;
        return;
      }
      switch (name) {
        case 't':
          inText = Math.max(0, inText - 1);
          return;
        case 'p':
          endParagraph();
          return;
        case 'tc': {
          const table = tables[tables.length - 1];
          if (!table) return;
          if (line.trim() !== '') endParagraph();
          table.row.push(table.cell.replace(/[\t\n]+/g, ' '));
          table.cell = '';
          return;
        }
        case 'tr': {
          const table = tables[tables.length - 1];
          if (!table) return;
          const row = table.row.join('\t');
          table.row = [];
          if (tables.length > 1) {
            // A table inside a cell: its rows become part of that cell's text.
            const outer = tables[tables.length - 2]!;
            outer.cell = outer.cell ? `${outer.cell} | ${row}` : row;
          } else window.push(`${row}\n`);
          return;
        }
        case 'tbl':
          tables.pop();
          return;
        default:
      }
    },
    done: () => window.full,
  });
  if (line !== '') endParagraph();
  if (!sawBody && !window.anyText) throw new ExtractError('PARSE_FAILED');
}
