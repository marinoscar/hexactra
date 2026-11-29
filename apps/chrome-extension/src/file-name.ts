// The name of a file the agent holds, on the node (E57.10, #1144).
//
// A download's name is text a page controls. Before it becomes part of a
// path under `Hexactra/<session>/<download id>/` it is sanitised with the
// same rules the console applies (console/packages/shared/file-name.js,
// #1135). The rules are not copied by hand: the extension reads the
// generated `packages/contracts/file-name-rules.json`, which the build
// copies next to the service worker, and the test runs the file's own
// `cases` through this code.
//
// Pure: `sanitiseFileName` does no I/O and reads no clock.

/** One character class of the rule file, as a regular expression. */
export interface FileNamePattern {
  source: string;
  flags: string;
}

/** The fields of `file-name-rules.json` this module reads. */
export interface FileNameRules {
  version: number;
  maxLength: number;
  maxExtensionLength: number;
  defaultName: string;
  replacement: string;
  reservedDeviceNames: string[];
  steps: string[];
  patterns: Record<PatternKey, FileNamePattern>;
}

const PATTERN_KEYS = ['separator', 'control', 'bidi', 'invisible', 'forbidden', 'whitespace', 'leading', 'trailing', 'extension'] as const;
type PatternKey = (typeof PATTERN_KEYS)[number];

/** The rule version this code implements. A newer file is refused, never half-applied. */
export const FILE_NAME_RULES_VERSION = 1;

/** The steps this code runs, in order. The file must name exactly these. */
export const FILE_NAME_STEPS = ['normalise', 'last_segment', 'whitespace', 'strip', 'replace', 'whitespace', 'trim', 'device_name', 'clip', 'default'] as const;

/** Check a parsed rule file and return it typed. Throws on a file this code does not implement. */
export function parseFileNameRules(raw: unknown): FileNameRules {
  const r = raw as Partial<FileNameRules> | null;
  if (!r || typeof r !== 'object') throw new Error('file-name rules: not an object');
  if (r.version !== FILE_NAME_RULES_VERSION) throw new Error(`file-name rules: version ${String(r.version)} is not ${FILE_NAME_RULES_VERSION}`);
  if (!Array.isArray(r.steps) || r.steps.length !== FILE_NAME_STEPS.length || r.steps.some((s, i) => s !== FILE_NAME_STEPS[i])) {
    throw new Error('file-name rules: the steps are not the ones this extension implements');
  }
  if (!Number.isInteger(r.maxLength) || r.maxLength! < 8 || r.maxLength! > 255) throw new Error('file-name rules: bad maxLength');
  if (typeof r.defaultName !== 'string' || r.defaultName === '' || typeof r.replacement !== 'string') throw new Error('file-name rules: bad defaults');
  if (!Array.isArray(r.reservedDeviceNames) || r.reservedDeviceNames.some((n) => typeof n !== 'string')) throw new Error('file-name rules: bad device names');
  const patterns = r.patterns as Record<string, FileNamePattern> | undefined;
  for (const key of PATTERN_KEYS) {
    const p = patterns?.[key];
    if (!p || typeof p.source !== 'string' || typeof p.flags !== 'string') throw new Error(`file-name rules: no pattern ${key}`);
    new RegExp(p.source, p.flags); // throws on a pattern this engine cannot read
  }
  return r as FileNameRules;
}

/** `text` cut to at most `max` UTF-16 code units, never through the middle of a surrogate pair. */
function clipUnits(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut;
}

/**
 * The name a file is routed and reported under: 1 to `maxLength` characters,
 * no path, control or bidirectional character, no leading dot and no
 * reserved device name. The same answer as the console's `sanitiseFileName`.
 */
export function sanitiseFileName(input: unknown, rules: FileNameRules): string {
  const re = (key: PatternKey) => new RegExp(rules.patterns[key].source, rules.patterns[key].flags);
  let name = typeof input === 'string' ? input : '';
  try {
    name = name.normalize('NFC');
  } catch {
    // A lone surrogate cannot be normalised; the remaining steps still apply.
  }
  const segments = name.split(re('separator'));
  name = segments[segments.length - 1] || '';
  name = name.replace(re('whitespace'), ' ');
  name = name.replace(re('control'), '').replace(re('bidi'), '').replace(re('invisible'), '');
  name = name.replace(re('forbidden'), rules.replacement);
  name = name.replace(re('whitespace'), ' ');
  name = name.replace(re('leading'), '').replace(re('trailing'), '');
  const stem = name.split('.')[0].trim().toUpperCase();
  if (rules.reservedDeviceNames.includes(stem)) name = `${rules.replacement}${name}`;
  if (name.length > rules.maxLength) {
    const ext = (name.match(re('extension')) || [''])[0];
    const base = clipUnits(name.slice(0, name.length - ext.length), rules.maxLength - ext.length).replace(re('trailing'), '');
    name = `${base}${ext}`.replace(re('leading'), '');
  }
  return name || rules.defaultName;
}

/**
 * The name used when the rule file cannot be read: `file`, with the name's
 * own extension when that is plain letters and digits. Nothing else of the
 * page's text is kept.
 */
export function fallbackFileName(input: unknown): string {
  const ext = typeof input === 'string' ? /\.[A-Za-z0-9]{1,16}$/.exec(input) : null;
  return `file${ext ? ext[0] : ''}`;
}

let cached: FileNameRules | null = null;

/** The shipped rule file, read once per service worker lifetime. */
export async function loadFileNameRules(): Promise<FileNameRules> {
  if (cached) return cached;
  const res = await fetch(chrome.runtime.getURL('file-name-rules.json'));
  if (!res.ok) throw new Error(`cannot read the file-name rules (${res.status})`);
  cached = parseFileNameRules(await res.json());
  return cached;
}

/** Forget the cached rules (tests). */
export function resetFileNameRulesCache(): void {
  cached = null;
}
