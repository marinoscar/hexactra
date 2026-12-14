// Task parameters (E36.6, #552): `{{Name}}` placeholders in a task's goal,
// their definitions and the rules a value must meet. Framework-free and
// dependency-free, so the API (apps/api/src/tasks/task-params.ts), the web
// task form and the CLI parse, check and fill a goal with one copy.
//
// Syntax:
// - A placeholder is `{{Name}}`: letters, digits, spaces, `_` and `-`, 1 to 40
//   characters once trimmed. Its key is the name lower-cased with runs of
//   spaces, `_` and `-` collapsed to one `_` (`Phone Number` -> `phone_number`).
//   The same key may appear more than once.
// - Anything else between braces is plain text. `\{{` is a literal `{{`. A `$`
//   before a placeholder is plain text: `${{Amount}}` with 25 reads `$25`.
// - A `{{` that is never closed, an empty `{{ }}` and a name longer than 40
//   characters are errors with their position.
// - At most 20 distinct parameters.
//
// Filling (`render`) is one pass over the parsed goal: an inserted value is
// text, never read again as a placeholder, and the data markers ⟦ ⟧ are
// removed from a value so it cannot close its own marker.

/**
 * The saved identity fields a parameter's default may name (E37.6): the fields of the provider's identity type. The value is never
 * stored or shown: the goal holds `[provided: <label>]` and the fabric fills the field.
 */
const IDENTITY_DEFAULT_FIELDS = ['full_name', 'date_of_birth', 'id_type', 'id_number', 'id_issuing_country', 'address_line1', 'address_line2', 'city', 'region', 'postal_code', 'country', 'phone', 'email'];

const MAX_PARAMETERS = 20;
const MAX_NAME_LENGTH = 40;
const PARAMETER_TYPES = Object.freeze(['text', 'number', 'money', 'date', 'choice', 'phone', 'email', 'file', 'call_number']);

// ---- United States numbers to call (E64.16, #1519) ----
//
// A `call_number` parameter holds a number the agent may call: a United States number, stored in E.164. The rule is the phone number
// gate's (`@marinoscar/hexactra-voice-agent/numbers`, `normalizeUsNumber`), copied here because this file is dependency-free (the web form,
// the API and the CLI read it); `apps/api/test/phone-number-rules.spec.ts` pins the two to the same answers, area code by area code.
// `phone` stays what it was: any phone number of any country (a form field), not a number to call.

/** Area codes of the North American Numbering Plan that are not the United States (Canada, the Caribbean and the Atlantic). */
const NON_US_AREA_CODES = Object.freeze([
  // Canada.
  '204', '226', '236', '249', '250', '257', '263', '289', '306', '343', '354', '365', '367', '368', '382', '403', '416', '418', '428', '431', '437', '438',
  '450', '460', '468', '474', '506', '514', '519', '548', '579', '581', '584', '587', '600', '604', '613', '622', '633', '639', '644', '647', '655', '672',
  '677', '683', '688', '705', '709', '742', '753', '778', '780', '782', '807', '819', '825', '851', '867', '873', '879', '902', '905', '942',
  // The Caribbean and the Atlantic.
  '242', '246', '264', '268', '284', '345', '441', '473', '649', '658', '664', '721', '758', '767', '784', '809', '829', '849', '868', '869', '876',
]);
const NON_US = new Set(NON_US_AREA_CODES);
/** Premium-rate area codes (1-900, 1-976); the 976 exchange in any area code is refused too. */
const PREMIUM_AREA_CODES = Object.freeze(['900', '976']);
const isServiceCode = (digits) => /^[2-9]11$/.test(digits) || digits === '988';

/** Why a number cannot be called, in words a person acts on. */
const US_PHONE_PROBLEMS = Object.freeze({
  not_a_number: 'Enter a United States phone number, such as (555) 010-0199',
  not_us: 'Only United States numbers can be called',
  emergency: 'Emergency and service numbers (911, 988 and the other N11 codes) are never called',
  premium: 'Premium-rate numbers (1-900, 1-976) are never called',
});

/**
 * A written United States number in E.164 (`{ ok: true, e164 }`), or why it cannot be called (`{ ok: false, problem }`: `not_a_number`,
 * `not_us`, `emergency`, `premium`). The same answers as the gate's `normalizeUsNumber`.
 */
function normalizeUsPhone(raw) {
  if (typeof raw !== 'string') return { ok: false, problem: 'not_a_number' };
  const text = raw.trim();
  if (text.length === 0 || text.length > 40 || !/^[+\d\s().-]+$/.test(text)) return { ok: false, problem: 'not_a_number' };
  const plus = text.startsWith('+');
  if (text.indexOf('+', 1) !== -1) return { ok: false, problem: 'not_a_number' };
  const digits = text.replace(/\D/g, '');
  if (isServiceCode(digits) || (digits.length === 4 && digits.startsWith('1') && isServiceCode(digits.slice(1)))) return { ok: false, problem: 'emergency' };
  let national;
  if (plus) {
    if (!digits.startsWith('1')) return { ok: false, problem: digits.length >= 7 ? 'not_us' : 'not_a_number' };
    national = digits.slice(1);
  } else if (digits.startsWith('011') && digits.length > 10) {
    return { ok: false, problem: 'not_us' };
  } else if (digits.length === 11 && digits.startsWith('1')) {
    national = digits.slice(1);
  } else {
    national = digits;
  }
  if (national.length !== 10) return { ok: false, problem: 'not_a_number' };
  const area = national.slice(0, 3);
  const exchange = national.slice(3, 6);
  if (!/^[2-9]/.test(area)) return { ok: false, problem: 'not_a_number' };
  if (isServiceCode(area)) return { ok: false, problem: 'emergency' };
  if (PREMIUM_AREA_CODES.includes(area) || exchange === '976') return { ok: false, problem: 'premium' };
  if (NON_US.has(area)) return { ok: false, problem: 'not_us' };
  return { ok: true, e164: `+1${national}` };
}

/**
 * A `file` parameter's value (E57.6, #1140): a file of the owner's agent storage, by its handle (`file_` and ten hex digits) or its id.
 * Whether the file exists, is the caller's and is still there is the server's check when a run starts, never this one.
 */
const FILE_VALUE_RE = /^(?:file_[0-9a-f]{10}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
function isFileValue(v) {
  return typeof v === 'string' && FILE_VALUE_RE.test(v.trim());
}
/** The longest value a parameter takes (a goal is at most 4000 characters). */
const MAX_VALUE_LENGTH = 500;
/** The data markers around an inserted value in the goal the model reads. */
const MARK_OPEN = '⟦';
const MARK_CLOSE = '⟧';
/** The longest `constraints.pattern`. */
const MAX_PATTERN_LENGTH = 200;

const NAME_CHARS = /^[\p{L}\p{N} _-]+$/u;

/** The key of a placeholder name: `Phone Number` -> `phone_number`. Empty when the name has no letter or digit. */
function paramKey(name) {
  return String(name)
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/**
 * The goal as segments: plain text and placeholders, with the problems found.
 * `segments`: `{ text }` or `{ key, name, start, end }` (`start`/`end` index the goal).
 * `params`: `{ key, name }` per distinct key, in order of first appearance.
 * `errors`: `{ position, message }`.
 */
function parseGoal(goal) {
  const text = String(goal ?? '');
  const segments = [];
  const params = [];
  const seen = new Map();
  const errors = [];
  let buf = '';
  let i = 0;
  const flush = () => {
    if (buf) segments.push({ text: buf });
    buf = '';
  };
  while (i < text.length) {
    if (text.startsWith('\\{{', i)) {
      buf += '{{';
      i += 3;
      continue;
    }
    if (text.startsWith('{{', i)) {
      const close = text.indexOf('}}', i + 2);
      if (close === -1) {
        errors.push({ position: i, message: `The "{{" at position ${i} is not closed with "}}" (write \\{{ for a literal "{{")` });
        buf += '{{';
        i += 2;
        continue;
      }
      const inner = text.slice(i + 2, close);
      const name = inner.trim();
      if (name === '' && !/[\r\n]/.test(inner)) {
        errors.push({ position: i, message: `The placeholder at position ${i} has no name` });
        buf += text.slice(i, close + 2);
        i = close + 2;
        continue;
      }
      if (!NAME_CHARS.test(inner) || /[\r\n\t]/.test(inner)) {
        // Anything else between braces is plain text.
        buf += '{{';
        i += 2;
        continue;
      }
      if (name.length > MAX_NAME_LENGTH) {
        errors.push({ position: i, message: `The parameter name at position ${i} is longer than ${MAX_NAME_LENGTH} characters` });
        buf += text.slice(i, close + 2);
        i = close + 2;
        continue;
      }
      const key = paramKey(name);
      if (!key) {
        errors.push({ position: i, message: `The parameter name at position ${i} needs a letter or a digit` });
        buf += text.slice(i, close + 2);
        i = close + 2;
        continue;
      }
      if (!seen.has(key)) {
        if (seen.size >= MAX_PARAMETERS) {
          errors.push({ position: i, message: `At most ${MAX_PARAMETERS} parameters per task (the one at position ${i} is the ${MAX_PARAMETERS + 1}st)` });
          buf += text.slice(i, close + 2);
          i = close + 2;
          continue;
        }
        seen.set(key, name);
        params.push({ key, name });
      }
      flush();
      segments.push({ key, name, start: i, end: close + 2 });
      i = close + 2;
      continue;
    }
    buf += text[i];
    i += 1;
  }
  flush();
  return { segments, params, errors };
}

/** The keys of a goal's placeholders in order of first appearance, with their display names, and its errors. */
function parsePlaceholders(goal) {
  const { params, errors } = parseGoal(goal);
  return { params, errors };
}

/** A value as it may be inserted: the data markers removed. */
function cleanValue(v) {
  return String(v).split(MARK_OPEN).join('').split(MARK_CLOSE).join('');
}

/**
 * The goal with `values` (by key) filled in. A placeholder without a value is
 * left as written (`{{Name}}`), or replaced by `opts.missing(param)` when given.
 * `opts.mark`: wrap each inserted value in ⟦ ⟧ (what the runner gives the model).
 * `opts.display(key, value)`: the text inserted for a value (a date in words).
 */
function render(goal, values, opts) {
  const o = opts || {};
  const vals = values || {};
  let out = '';
  for (const s of parseGoal(goal).segments) {
    if (s.text !== undefined) {
      out += s.text;
      continue;
    }
    const has = Object.prototype.hasOwnProperty.call(vals, s.key) && vals[s.key] !== undefined && vals[s.key] !== null;
    if (!has) {
      out += o.missing ? o.missing({ key: s.key, name: s.name }) : `{{${s.name}}}`;
      continue;
    }
    const shown = cleanValue(o.display ? o.display(s.key, vals[s.key]) : vals[s.key]);
    out += o.mark ? `${MARK_OPEN}${shown}${MARK_CLOSE}` : shown;
  }
  return out;
}

/** Why a `constraints.pattern` cannot be used, or null: too long, invalid, a back-reference or a nested quantifier. */
function patternProblem(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0) return 'The pattern is empty';
  if (pattern.length > MAX_PATTERN_LENGTH) return `The pattern is longer than ${MAX_PATTERN_LENGTH} characters`;
  try {
    new RegExp(pattern, 'u');
  } catch {
    return 'The pattern is not a valid regular expression';
  }
  if (/\\[1-9]|\\k</.test(pattern)) return 'The pattern may not use back-references';
  // A quantified group that holds a quantifier ((a+)+, (\d{2})*, (a|b*){3}) can take exponential time.
  if (/\((?:[^()\\]|\\.)*(?:[+*]|\{\d+(?:,\d*)?\})(?:[^()\\]|\\.)*\)\s*(?:[+*?]|\{\d)/.test(pattern)) return 'The pattern may not repeat a group that repeats (nested quantifiers)';
  return null;
}

function pad(n) {
  return String(n).padStart(2, '0');
}

/** Today's date (`YYYY-MM-DD`) in a time zone (UTC when the zone is unknown). */
function todayIn(timeZone, now) {
  const d = now instanceof Date ? now : new Date(now === undefined ? Date.now() : now);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timeZone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d);
    const get = (t) => parts.find((p) => p.type === t).value;
    return `${get('year')}-${get('month')}-${get('day')}`;
  } catch {
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  }
}

function addDays(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function validIsoDate(v) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** A date (`YYYY-MM-DD`) in words: "Wednesday, November 18, 2026". */
function formatDate(iso) {
  if (!validIsoDate(iso)) return iso;
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }).format(new Date(`${iso}T00:00:00Z`));
}

/** The text a value reads as in the goal (a date in words; everything else as stored). */
function displayValue(def, value) {
  if (def && def.type === 'date') return formatDate(String(value));
  return String(value);
}

function rangeError(n, c) {
  if (c && typeof c.min === 'number' && n < c.min) return `At least ${c.min}`;
  if (c && typeof c.max === 'number' && n > c.max) return `At most ${c.max}`;
  return null;
}

/**
 * A value checked against its parameter and normalised: `{ value }`, or
 * `{ error }` with a sentence the person can act on. An empty value is
 * `{ error: 'Enter a value' }` (the caller decides whether it is missing).
 * `opts.timeZone` and `opts.now` resolve `today` and `tomorrow`.
 */
function normalizeValue(def, raw, opts) {
  const o = opts || {};
  const c = (def && def.constraints) || {};
  const v = raw === undefined || raw === null ? '' : String(raw).trim();
  if (v === '') return { error: 'Enter a value' };
  if (v.length > MAX_VALUE_LENGTH) return { error: `At most ${MAX_VALUE_LENGTH} characters` };
  if (typeof c.maxLength === 'number' && v.length > c.maxLength) return { error: `At most ${c.maxLength} characters` };
  if (/[\r\n]/.test(v)) return { error: 'One line only' };
  const withPattern = (value) => {
    if (c.pattern && (def.type === 'text' || def.type === 'phone' || def.type === 'email')) {
      if (patternProblem(c.pattern)) return { error: 'This parameter has an invalid pattern' };
      if (!new RegExp(`^(?:${c.pattern})$`, 'u').test(value)) return { error: 'This does not have the expected format' };
    }
    return { value };
  };
  switch (def && def.type) {
    case 'number': {
      if (!/^-?\d+(\.\d+)?$/.test(v)) return { error: 'Enter a number' };
      const e = rangeError(Number(v), c);
      return e ? { error: e } : { value: v };
    }
    case 'money': {
      const s = v.replace(/^[$€£¥₡]\s*/u, '').replace(/^([A-Z]{3})\s+/, '');
      if (!/^\d+(\.\d{1,2})?$/.test(s)) return { error: 'Enter an amount such as 25 or 25.50' };
      const e = rangeError(Number(s), c);
      return e ? { error: e } : { value: s };
    }
    case 'date': {
      const w = v.toLowerCase();
      const today = todayIn(o.timeZone, o.now);
      const iso = w === 'today' ? today : w === 'tomorrow' ? addDays(today, 1) : v;
      if (!validIsoDate(iso)) return { error: 'Enter a date as YYYY-MM-DD, or today or tomorrow' };
      return { value: iso };
    }
    case 'choice': {
      const options = Array.isArray(def.options) ? def.options : [];
      const hit = options.find((x) => x === v) || options.find((x) => x.toLowerCase() === v.toLowerCase());
      return hit ? { value: hit } : { error: `Choose one of: ${options.join(', ')}` };
    }
    case 'phone': {
      const digits = v.replace(/\D/g, '');
      if (!/^\+?[\d\s().-]+$/.test(v) || digits.length < 7 || digits.length > 15) return { error: 'Enter a phone number' };
      return withPattern(v);
    }
    case 'call_number': {
      // E64.16: a number the agent may call, stored in E.164. No pattern: the rule is the gate's.
      const n = normalizeUsPhone(v);
      return n.ok ? { value: n.e164 } : { error: US_PHONE_PROBLEMS[n.problem] };
    }
    case 'email':
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return { error: 'Enter an email address' };
      return withPattern(v);
    case 'file':
      return isFileValue(v) ? { value: v.toLowerCase() } : { error: 'Choose a file' };
    case 'text':
    default:
      return withPattern(v);
  }
}

/**
 * Problems with a definition that zod's shape cannot say, as `{ key, message }`:
 * options only for `choice` (2 to 50), a usable pattern, min not above max, a
 * valid fixed default, and no default on a sensitive parameter.
 */
function definitionProblems(def) {
  const out = [];
  const add = (message) => out.push({ key: def.key, message });
  if (!PARAMETER_TYPES.includes(def.type)) add(`Unknown type ${def.type}`);
  if (def.type === 'choice') {
    const n = Array.isArray(def.options) ? def.options.length : 0;
    if (n < 2 || n > 50) add('A choice needs 2 to 50 options');
    else if (new Set(def.options).size !== n) add('The options must be different');
  } else if (def.options && def.options.length) add('Options are only for a choice');
  const c = def.constraints || {};
  if (c.pattern !== undefined) {
    const p = patternProblem(c.pattern);
    if (p) add(p);
  }
  if (typeof c.min === 'number' && typeof c.max === 'number' && c.min > c.max) add('The minimum is above the maximum');
  if (def.sensitive && def.default) add('A sensitive parameter cannot have a default: it is asked for every time');
  // A file (E57.6): given when the task runs. Files are deleted after a day, so a saved one would soon name nothing.
  if (def.type === 'file') {
    if (def.default) add('A file parameter cannot have a saved value: files are deleted after a day, so the file is given each time the task runs');
    if (def.sensitive) add('A file parameter cannot be sensitive');
    if (Object.keys(c).length) add('A file parameter has no limits');
    return out;
  }
  // A number to call (E64.16): the agent must read the number to call it, so it is never sensitive and never a saved detail it cannot see.
  if (def.type === 'call_number') {
    if (def.sensitive) add('A number to call cannot be sensitive: the agent reads the number to call it');
    if (def.default && def.default.identity !== undefined) add('A number to call cannot come from your saved details: the agent reads the number to call it');
    if (c.pattern !== undefined || typeof c.min === 'number' || typeof c.max === 'number' || typeof c.maxLength === 'number') add('A number to call has no limits: it is a United States number');
  }
  if (def.default && def.default.identity !== undefined) {
    const f = def.default.identity && def.default.identity.field;
    if (!IDENTITY_DEFAULT_FIELDS.includes(f)) add(`The default: choose one of the saved detail fields (${IDENTITY_DEFAULT_FIELDS.join(', ')})`);
    if (def.options && def.options.length) add('A parameter taken from your saved details has no options');
  }
  if (def.default && def.default.value !== undefined) {
    const r = normalizeValue(def, def.default.value, {});
    // `today` and `tomorrow` are good defaults for a date: they are resolved at run time.
    if (r.error && !(def.type === 'date' && /^(today|tomorrow)$/i.test(String(def.default.value).trim()))) add(`The default: ${r.error}`);
  }
  return out;
}

/**
 * The definitions a goal has: one per placeholder, in order of first
 * appearance. A placeholder without a definition gets one (text, required,
 * labelled with its name); a definition without a placeholder is dropped.
 * A definition's own `key` is taken from the placeholder.
 */
function reconcileParameters(goal, defs) {
  const { params, errors } = parsePlaceholders(goal);
  const byKey = new Map();
  for (const d of defs || []) {
    if (d && typeof d.key === 'string') byKey.set(paramKey(d.key) || d.key, d);
  }
  const parameters = params.map((p) => {
    const d = byKey.get(p.key);
    if (!d) return { key: p.key, label: p.name, type: 'text', required: true };
    return { ...d, key: p.key, label: d.label || p.name, type: d.type || 'text', required: d.required !== false };
  });
  return { parameters, errors };
}

/** The key an input names: a key, a placeholder or display name, or a label (case and spacing do not matter). Null when none matches. */
function matchInputKey(parameters, name) {
  const k = paramKey(name);
  for (const p of parameters || []) {
    if (p.key === name || p.key === k) return p.key;
  }
  for (const p of parameters || []) {
    if (p.label && paramKey(p.label) === k) return p.key;
  }
  return null;
}

exports.IDENTITY_DEFAULT_FIELDS = IDENTITY_DEFAULT_FIELDS;
exports.MAX_PARAMETERS = MAX_PARAMETERS;
exports.MAX_NAME_LENGTH = MAX_NAME_LENGTH;
exports.MAX_VALUE_LENGTH = MAX_VALUE_LENGTH;
exports.MAX_PATTERN_LENGTH = MAX_PATTERN_LENGTH;
exports.PARAMETER_TYPES = PARAMETER_TYPES;
exports.isFileValue = isFileValue;
exports.NON_US_AREA_CODES = NON_US_AREA_CODES;
exports.PREMIUM_AREA_CODES = PREMIUM_AREA_CODES;
exports.US_PHONE_PROBLEMS = US_PHONE_PROBLEMS;
exports.normalizeUsPhone = normalizeUsPhone;
exports.MARK_OPEN = MARK_OPEN;
exports.MARK_CLOSE = MARK_CLOSE;
exports.paramKey = paramKey;
exports.parseGoal = parseGoal;
exports.parsePlaceholders = parsePlaceholders;
exports.render = render;
exports.cleanValue = cleanValue;
exports.patternProblem = patternProblem;
exports.todayIn = todayIn;
exports.formatDate = formatDate;
exports.displayValue = displayValue;
exports.normalizeValue = normalizeValue;
exports.definitionProblems = definitionProblems;
exports.reconcileParameters = reconcileParameters;
exports.matchInputKey = matchInputKey;
