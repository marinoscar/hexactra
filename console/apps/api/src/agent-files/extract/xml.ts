// Reading one XML part of an Office file as a stream of tags and text (E57.18, #1152). The tokeniser is htmlparser2 in XML mode: it has
// no DTD processor, so it defines and expands no entity of the document's own and fetches nothing (no external entity, no schema, no
// stylesheet). An Office part never carries a DOCTYPE; one that does is refused outright.
import { Parser } from 'htmlparser2';

import { ExtractError } from './types';
import type { ZipArchive } from './zip';

export interface XmlHandler {
  open?(name: string, attribs: Record<string, string>): void;
  text?(text: string): void;
  close?(name: string): void;
  /** Checked between pieces: true ends the read. */
  done?(): boolean;
}

/** A tag's name without its namespace prefix: prefixes are the writer's choice (`w:t`, `x:t`, `t`). */
export const local = (name: string): string => {
  const i = name.indexOf(':');
  return i < 0 ? name : name.slice(i + 1);
};

/** An attribute by its local name. */
export function attr(attribs: Record<string, string>, name: string): string | undefined {
  if (name in attribs) return attribs[name];
  for (const k of Object.keys(attribs)) if (local(k) === name) return attribs[k];
  return undefined;
}

export async function readXml(zip: ZipArchive, entry: string, handler: XmlHandler): Promise<void> {
  let refused = false;
  const parser = new Parser(
    {
      onopentag: (name, attribs) => handler.open?.(local(name), attribs),
      ontext: (text) => handler.text?.(text),
      onclosetag: (name) => handler.close?.(local(name)),
      onprocessinginstruction: (name) => {
        if (name.toLowerCase().startsWith('!doctype') || name.toLowerCase().startsWith('!entity')) refused = true;
      },
    },
    { xmlMode: true, decodeEntities: true },
  );
  let decoder: TextDecoder | null = null;
  for await (const chunk of zip.open(entry)) {
    if (!decoder) {
      const utf16 = (chunk[0] === 0xff && chunk[1] === 0xfe) || (chunk[0] === 0xfe && chunk[1] === 0xff);
      decoder = new TextDecoder(utf16 ? (chunk[0] === 0xff ? 'utf-16le' : 'utf-16be') : 'utf-8');
    }
    parser.write(decoder.decode(chunk, { stream: true }));
    if (refused) throw new ExtractError('PARSE_FAILED');
    if (handler.done?.()) break;
  }
  parser.end();
  if (refused) throw new ExtractError('PARSE_FAILED');
}

/** The part a package's or a part's relationships name for a relationship type, as an entry name; null when none (or it is external). */
export async function relationshipTargets(zip: ZipArchive, relsEntry: string, baseDir: string): Promise<{ id: string; type: string; target: string }[]> {
  const out: { id: string; type: string; target: string }[] = [];
  if (!zip.has(relsEntry)) return out;
  await readXml(zip, relsEntry, {
    open(name, a) {
      if (name !== 'Relationship' || out.length >= 10_000) return;
      // An external target (a link, a remote template, a linked workbook) is never followed: it is not even listed.
      if ((attr(a, 'TargetMode') ?? '').toLowerCase() === 'external') return;
      const target = attr(a, 'Target') ?? '';
      const resolved = resolvePart(baseDir, target);
      if (resolved) out.push({ id: attr(a, 'Id') ?? '', type: attr(a, 'Type') ?? '', target: resolved });
    },
  });
  return out;
}

/** A relationship target as an entry name inside the archive; null when it leaves the archive or is not a plain part name. */
export function resolvePart(baseDir: string, target: string): string | null {
  if (target === '' || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.includes('\\') || target.includes('?') || target.includes('#')) return null;
  const parts = target.startsWith('/') ? [] : baseDir.split('/').filter(Boolean);
  for (const seg of target.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.length ? parts.join('/') : null;
}
