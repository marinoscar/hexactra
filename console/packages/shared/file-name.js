'use strict';
// The one rule list for the name of a file the agent holds (E57.2, #1135; epic #1133). A file's name is text a page, a
// provider or a sender controls, so it is sanitised before it is stored, shown or used on a node. The console API applies it
// (apps/api/src/agent-files/file-name.ts) and the Chrome extension applies the same rules from a generated copy
// (packages/contracts/file-name-rules.json, written by scripts/gen-file-name-rules.mjs; #1144). Nobody hand-copies the rules.
//
// Pure: no I/O, no clock, no dependency. The original name is never kept.
//
// The steps, in order (FILE_NAME_STEPS names them; the generated copy carries the same list):
//   1. normalise      Unicode NFC.
//   2. last_segment   keep what follows the last path separator (`/` or `\`): `../../etc/passwd` is `passwd`.
//   3. whitespace     runs of whitespace (tabs and line breaks included) become one space.
//   4. strip          remove control characters, bidirectional controls and invisible characters.
//   5. replace        each character a file system refuses (`< > : " | ? *`) becomes `_`.
//   6. whitespace     again, for the spaces a removed character left side by side.
//   7. trim           remove leading dots and spaces, and trailing dots and spaces.
//   8. device_name    a reserved device name (`CON`, `NUL`, `COM1` ...) before the first dot gets a leading `_`.
//   9. clip           at most 200 characters, keeping the extension.
//  10. default        an empty result is `file`.

/** Bumped when a rule changes what a name becomes. */
const FILE_NAME_RULES_VERSION = 1;
/** The longest name, in UTF-16 code units (so also in characters). */
const MAX_FILE_NAME_LENGTH = 200;
/** What an empty name becomes. */
const DEFAULT_FILE_NAME = 'file';
/** The longest extension kept when a name is clipped, without the dot. */
const MAX_EXTENSION_LENGTH = 16;
/** What a refused character becomes. */
const REPLACEMENT = '_';

/** Names Windows reserves for devices, compared without case against what stands before the first dot. */
const RESERVED_DEVICE_NAMES = Object.freeze([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

/** The character classes, as regex sources so the generated copy can carry them. */
const FILE_NAME_PATTERNS = Object.freeze({
  /** A path separator. */
  separator: Object.freeze({ source: '[\\\\/]', flags: 'g' }),
  /** C0 and C1 control characters and DEL. */
  control: Object.freeze({ source: '[\\u0000-\\u001f\\u007f-\\u009f]', flags: 'g' }),
  /** Bidirectional controls: they can make `gpj.exe` read as `exe.jpg`. */
  bidi: Object.freeze({ source: '[\\u061c\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]', flags: 'g' }),
  /** Characters that draw nothing: the soft hyphen, zero-width spaces and joiners, the word joiner, the byte order mark. */
  invisible: Object.freeze({ source: '[\\u00ad\\u200b-\\u200d\\u2060\\ufeff]', flags: 'g' }),
  /** Characters a file system refuses in a name. */
  forbidden: Object.freeze({ source: '[<>:"|?*]', flags: 'g' }),
  /** A run of whitespace: tabs, line breaks and every Unicode space (listed, because `\\s` also matches the byte order mark). */
  whitespace: Object.freeze({ source: '[\\t\\n\\u000b\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]+', flags: 'g' }),
  /** Leading dots and spaces. */
  leading: Object.freeze({ source: '^[. ]+', flags: '' }),
  /** Trailing dots and spaces. */
  trailing: Object.freeze({ source: '[. ]+$', flags: '' }),
  /** An extension worth keeping when a name is clipped: a dot and 1 to 16 letters or digits at the end. */
  extension: Object.freeze({ source: '\\.[A-Za-z0-9]{1,16}$', flags: '' }),
});

const FILE_NAME_STEPS = Object.freeze(['normalise', 'last_segment', 'whitespace', 'strip', 'replace', 'whitespace', 'trim', 'device_name', 'clip', 'default']);

const re = (key) => new RegExp(FILE_NAME_PATTERNS[key].source, FILE_NAME_PATTERNS[key].flags);

/** `text` cut to at most `max` UTF-16 code units, never through the middle of a surrogate pair. */
function clipUnits(text, max) {
  if (text.length <= max) return text;
  let cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut;
}

/**
 * The name a file is stored and shown under. Always 1 to 200 characters, with no path, control or bidirectional character,
 * no leading dot and no reserved device name.
 */
function sanitiseFileName(input) {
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
  name = name.replace(re('forbidden'), REPLACEMENT);
  name = name.replace(re('whitespace'), ' ');
  name = name.replace(re('leading'), '').replace(re('trailing'), '');
  const stem = name.split('.')[0].trim().toUpperCase();
  if (RESERVED_DEVICE_NAMES.includes(stem)) name = `${REPLACEMENT}${name}`;
  if (name.length > MAX_FILE_NAME_LENGTH) {
    const ext = (name.match(re('extension')) || [''])[0];
    const base = clipUnits(name.slice(0, name.length - ext.length), MAX_FILE_NAME_LENGTH - ext.length).replace(re('trailing'), '');
    name = `${base}${ext}`.replace(re('leading'), '');
  }
  return name || DEFAULT_FILE_NAME;
}

/** The extension of a (sanitised) name, lowercase and without the dot; '' when it has none. */
function fileExtension(name) {
  const m = String(name ?? '').match(re('extension'));
  return m ? m[0].slice(1).toLowerCase() : '';
}

/** What every implementation of the rules must turn each input into. The generated copy carries them for the extension's test. */
const FILE_NAME_CASES = Object.freeze([
  Object.freeze({ input: 'statement.pdf', output: 'statement.pdf' }),
  Object.freeze({ input: '../../etc/passwd', output: 'passwd' }),
  Object.freeze({ input: 'C:\\Users\\me\\report.xlsx', output: 'report.xlsx' }),
  Object.freeze({ input: 'agnp.exe', output: 'agnp.exe' }),
  Object.freeze({ input: 'CON.txt', output: '_CON.txt' }),
  Object.freeze({ input: 'nul', output: '_nul' }),
  Object.freeze({ input: 'com1.tar.gz', output: '_com1.tar.gz' }),
  Object.freeze({ input: 'console.log', output: 'console.log' }),
  Object.freeze({ input: '', output: 'file' }),
  Object.freeze({ input: '...', output: 'file' }),
  Object.freeze({ input: '.env', output: 'env' }),
  Object.freeze({ input: '  my   bank\tstatement .pdf ', output: 'my bank statement .pdf' }),
  Object.freeze({ input: 'invoice\u202egpj.exe', output: 'invoicegpj.exe' }),
  Object.freeze({ input: 'a\u0000b\r\nc.txt', output: 'ab c.txt' }),
  Object.freeze({ input: 'what?<is>:"this"|*.txt', output: 'what__is___this___.txt' }),
  Object.freeze({ input: 'a \u200b b.txt', output: 'a b.txt' }),
  Object.freeze({ input: 'trailing.dots...', output: 'trailing.dots' }),
  Object.freeze({ input: 'Relev\u00e9 de compte \u2013 mars.pdf', output: 'Relev\u00e9 de compte \u2013 mars.pdf' }),
  Object.freeze({ input: '\u8acb\u6c42\u66f8 \ud83d\udcc4.pdf', output: '\u8acb\u6c42\u66f8 \ud83d\udcc4.pdf' }),
  Object.freeze({ input: 'e\u0301.txt', output: '\u00e9.txt' }),
  Object.freeze({ input: `${'a'.repeat(600)}.pdf`, output: `${'a'.repeat(196)}.pdf` }),
  Object.freeze({ input: 'b'.repeat(600), output: 'b'.repeat(200) }),
]);

module.exports = {
  FILE_NAME_RULES_VERSION,
  MAX_FILE_NAME_LENGTH,
  DEFAULT_FILE_NAME,
  MAX_EXTENSION_LENGTH,
  REPLACEMENT,
  RESERVED_DEVICE_NAMES,
  FILE_NAME_PATTERNS,
  FILE_NAME_STEPS,
  FILE_NAME_CASES,
  sanitiseFileName,
  fileExtension,
};
