#!/usr/bin/env node
// E57.1 spike (#1134): how files leave and enter real, headful Chrome.
//
//   xvfb-run -a node tests/e2e/spikes/files/run.mjs [--phase=<name>[,<name>]] [--out=<file.json>]
//
// Each phase starts Chrome the way the host agent does (crates/hexactra-agent/src/launcher.rs: a profile
// directory, --load-extension, --silent-debugger-extension-api; no remote debugging port, never headless) with the
// spike extension in ./extension. The extension runs the experiment and posts what it saw to this process.
// Not wired into CI: it answers questions, it does not guard behaviour. See README.md for the results.
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import crypto from 'node:crypto';
import { cpSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const chrome = process.env.CHROMIUM_PATH ?? '/usr/bin/google-chrome';
const arg = (name, dflt) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=') ?? dflt;
const ALL = ['downloads', 'prefs', 'prompt', 'extras', 'uploads', 'uploads_no_file_access', 'uploads_force_installed'];
const wanted = arg('phase', ALL.join(',')).split(',');
const inNamespace = process.argv.includes('--in-namespace');
if (!process.env.DISPLAY) throw new Error('no display: run under xvfb-run -a (Hexactra never runs a headless browser)');
if (!existsSync(chrome)) throw new Error(`no Chrome at ${chrome}; set CHROMIUM_PATH`);

const work = mkdtempSync(join(tmpdir(), 'hexactra-files-spike-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const version = execFileSync(chrome, ['--version'], { encoding: 'utf8' }).trim();

// --- files the upload cases use (a staging directory, as the host agent would build it) ----------------------
const staging = join(work, 'staging', 'sessA', 'u1');
mkdirSync(staging, { recursive: true });
const files = {
  small: join(staging, 'hello-upload.txt'),
  second: join(staging, 'second file.csv'),
  accent: join(staging, 'año résumé.txt'),
  emoji: join(staging, 'report 📄.txt'),
  cjk: join(staging, '報告書.txt'),
  big: join(staging, 'big-64mb.bin'),
  saveTarget: join(work, 'staging', 'sessA', 'native-1', 'picked.txt'),
};
writeFileSync(files.small, 'hello from the node\n');
writeFileSync(files.second, 'a,b\n1,2\n');
writeFileSync(files.accent, 'accents in the name\n');
writeFileSync(files.emoji, 'an emoji in the name\n');
writeFileSync(files.cjk, 'CJK in the name\n');
writeFileSync(files.big, crypto.randomBytes(64 << 20));
mkdirSync(dirname(files.saveTarget), { recursive: true });
const expected = Object.fromEntries(Object.entries(files).filter(([k]) => k !== 'saveTarget').map(([k, p]) => [k, { size: statSync(p).size, sha256: sha256(readFileSync(p)) }]));

// --- X helper (python-xlib): list windows, type into the native chooser -------------------------------------
function x(...args) {
  const r = spawnSync('python3', [join(here, 'xhelper.py'), ...args], { encoding: 'utf8', env: { ...process.env, PYTHONPATH: [process.env.PYTHONPATH, '/opt/pyxlib'].filter(Boolean).join(':') } });
  try {
    return JSON.parse(r.stdout);
  } catch {
    return { unavailable: (r.stderr || r.stdout || 'python-xlib missing').trim().split('\n').slice(-1)[0] };
  }
}

// --- the fixture site (two origins) and the control endpoints ------------------------------------------------
const state = { uploads: [], cookies: {}, report: null, crx: null, updates: null, phase: null, chromePid: null };
const shots = arg('shots', join(work, 'shots'));
mkdirSync(shots, { recursive: true });
const PDF = Buffer.from('%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
let A = '';
let B = '';
function body(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const json = (v) => res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }).end(JSON.stringify(v));
  const attachment = (name, type, data) => res.writeHead(200, { 'content-type': type, 'content-disposition': `attachment; filename="${name}"` }).end(data);
  if (p.startsWith('/ctl/')) {
    const what = p.slice(5);
    if (what === 'bytes') {
      // A deterministic stream of `size` bytes, for the in-page DataTransfer case.
      let left = Number(url.searchParams.get('size'));
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': left, 'access-control-allow-origin': '*' });
      const chunk = Buffer.alloc(1 << 20, 7);
      const pump = () => {
        while (left > 0) {
          const n = Math.min(left, chunk.length);
          left -= n;
          if (!res.write(n === chunk.length ? chunk : chunk.subarray(0, n))) return res.once('drain', pump);
        }
        res.end();
      };
      return pump();
    }
    if (what === 'ext.crx') return res.writeHead(200, { 'content-type': 'application/x-chrome-extension' }).end(state.crx);
    if (what === 'updates.xml') return res.writeHead(200, { 'content-type': 'text/xml' }).end(state.updates);
    const b = JSON.parse((await body(req)).toString() || '{}');
    if (what === 'phase') return json({ phase: state.phase ?? null });
    if (what === 'xshot') {
      const file = join(shots, `${b.name}.png`);
      const r = spawnSync('import', ['-window', 'root', file]);
      return json(r.status === 0 ? { file } : { unavailable: 'ImageMagick import is not installed' });
    }
    if (what === 'report') {
      state.report = b;
      return json({});
    }
    if (what === 'stat') {
      if (!existsSync(b.path)) return json({ exists: false });
      const s = statSync(b.path);
      return json({ exists: true, size: s.size, mode: (s.mode & 0o777).toString(8) });
    }
    if (what === 'cookies') return json({ cookies: state.cookies[b.kind] ?? null });
    if (what === 'uploads_reset') {
      state.uploads = [];
      rmSync(files.saveTarget, { force: true });
      return json({});
    }
    if (what === 'uploads') return json({ uploads: state.uploads.filter((u) => u.case === b.case) });
    if (what === 'xwindows') return json({ ...x('list'), chromePid: state.chromePid });
    if (what === 'xtype') return json(x(b.save ? 'save' : 'type', b.path));
    if (what === 'xenter') return json(x('enter'));
    if (what === 'xdismiss') return json(x('dismiss'));
    return json({ error: 'unknown control call' });
  }
  if (p === '/upload') {
    const h = crypto.createHash('sha256');
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      h.update(c);
    });
    req.on('end', () => {
      const q = Object.fromEntries(url.searchParams);
      const sum = h.digest('hex');
      const known = Object.entries(expected).find(([, e]) => e.sha256 === sum)?.[0] ?? null;
      state.uploads.push({ case: q.case, name: q.name, size, matchesStagedFile: known, eventTrusted: q.trusted, index: Number(q.i), of: Number(q.n) });
      res.writeHead(200).end('ok');
    });
    return;
  }
  if (p === '/file/attachment') return attachment('report.csv', 'text/csv', `a,b\n1,2\n${url.search}\n`);
  if (p === '/file/unicode') return res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent('año 報告 📄.csv')}` }).end('unicode,name\n');
  if (p === '/file/plain') return res.writeHead(200, { 'content-type': 'text/csv' }).end('plain,csv\n');
  if (p === '/file/post') return attachment('posted.csv', 'text/csv', 'posted\n');
  if (p.startsWith('/file/danger.')) return attachment(p.slice(6), 'application/octet-stream', 'MZ not really a program\n');
  if (p === '/redir1') return res.writeHead(302, { location: '/redir2' }).end();
  if (p === '/redir2') return res.writeHead(302, { location: `${B}/file/attachment?signed=1` }).end();
  if (p === '/setcookie') return res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': ['sid=lax-default; Path=/', 'strict=1; Path=/; SameSite=Strict', 'httponly=1; Path=/; HttpOnly'] }).end('<p>cookies set</p>');
  if (p.startsWith('/inline/')) {
    const kind = p.slice(8);
    state.cookies[kind] = req.headers.cookie ?? '';
    if (!/sid=/.test(req.headers.cookie ?? '')) return res.writeHead(403).end('no session cookie');
    const [type, data] = { pdf: ['application/pdf', PDF], png: ['image/png', PNG], txt: ['text/plain', 'inline text\n'] }[kind];
    return res.writeHead(200, { 'content-type': type }).end(data);
  }
  const page = join(here, 'fixtures', p.replace(/^\/+/, ''));
  if (/^\/[a-z]+\.html$/.test(p) && existsSync(page)) return res.writeHead(200, { 'content-type': 'text/html' }).end(readFileSync(page, 'utf8').replaceAll('__B__', B));
  res.writeHead(404).end('not found');
}
const listen = (host) => new Promise((r) => {
  const s = createServer((req, res) => handle(req, res).catch((e) => res.writeHead(500).end(String(e))));
  s.listen(0, '127.0.0.1', () => r([s, `http://${host}:${s.address().port}`]));
});
const [serverA, a] = await listen('127.0.0.1');
const [serverB, b] = await listen('localhost');
A = a;
B = b;

// --- Chrome ---------------------------------------------------------------------------------------------------
function prefsPath(profile) {
  return join(profile, 'Default', 'Preferences');
}
/** A JSON merge into a profile's Preferences while Chrome is not running: every other key is kept. */
function mergePrefs(profile, patch) {
  const file = prefsPath(profile);
  mkdirSync(dirname(file), { recursive: true });
  const cur = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const merge = (into, from) => {
    for (const [k, v] of Object.entries(from)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) merge((into[k] ??= {}), v);
      else into[k] = v;
    }
    return into;
  };
  writeFileSync(file, JSON.stringify(merge(cur, patch)));
  return Object.keys(cur).length;
}
const pick = (o, path) => path.split('.').reduce((v, k) => v?.[k], o);
function tree(dir, base = dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? tree(join(dir, e.name), base) : [join(dir, e.name).slice(base.length + 1)]));
}
async function launch({ phase, profile, extension, loadUnpacked = true, timeout = 300_000 }) {
  state.report = null;
  state.uploads = [];
  const args = [`--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-dev-shm-usage', '--start-maximized', '--password-store=basic', '--silent-debugger-extension-api'];
  if (loadUnpacked) args.push(`--disable-extensions-except=${extension}`, `--load-extension=${extension}`);
  if (process.getuid?.() === 0) args.push('--no-sandbox');
  args.push('about:blank');
  const child = spawn(chrome, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  state.chromePid = child.pid;
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  const end = Date.now() + timeout;
  while (!state.report && Date.now() < end && child.exitCode === null) await sleep(200);
  const report = state.report ?? { out: { phase, fatal: `no report within ${timeout / 1000} s (Chrome exit code ${child.exitCode})`, chromeStderr: stderr.split('\n').filter((l) => /extension|policy|ERROR/i.test(l)).slice(-8) } };
  x('dismiss');
  child.kill('SIGTERM');
  for (let i = 0; i < 50 && child.exitCode === null; i++) await sleep(100);
  if (child.exitCode === null) child.kill('SIGKILL');
  await sleep(500);
  return report.out;
}
function stageExtension(dir, phase) {
  cpSync(join(here, 'extension'), dir, { recursive: true });
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ phase, server: A, a: A, b: B, files, locale: process.env.LC_ALL ?? process.env.LANG ?? '(unset: C)' }));
  return dir;
}

const results = { chrome: version, locale: process.env.LC_ALL ?? process.env.LANG ?? '(unset: C)', platform: `${process.platform} ${process.arch}`, display: process.env.DISPLAY, date: new Date().toISOString(), command: `xvfb-run -a node tests/e2e/spikes/files/run.mjs ${process.argv.slice(2).join(' ')}`.trim(), expectedUploads: expected, phases: {} };
const run = {
  async downloads() {
    const profile = join(work, 'profile-downloads');
    const dl = join(work, 'dl-root');
    mkdirSync(dl, { recursive: true });
    mergePrefs(profile, { download: { default_directory: dl, prompt_for_download: false } });
    const out = await launch({ phase: 'downloads', profile, extension: stageExtension(join(work, 'ext-downloads'), 'downloads') });
    const after = JSON.parse(readFileSync(prefsPath(profile), 'utf8'));
    out.q7_written_before_first_launch = { wrote: { default_directory: dl, prompt_for_download: false }, afterExit: after.download, topLevelKeysAfter: Object.keys(after).length };
    out.q2_filesUnderDownloadRoot = tree(dl);
    return out;
  },
  /** Runs on the profile the `downloads` phase left (an existing, full Preferences file). */
  async prefs() {
    const profile = join(work, 'profile-downloads');
    const dl = join(work, 'dl-root-2');
    mkdirSync(dl, { recursive: true });
    const keysBefore = mergePrefs(profile, { download: { default_directory: dl, prompt_for_download: false }, profile: { default_content_setting_values: { automatic_downloads: 1 } } });
    const out = await launch({ phase: 'prefs', profile, extension: stageExtension(join(work, 'ext-prefs'), 'prefs') });
    const after = JSON.parse(readFileSync(prefsPath(profile), 'utf8'));
    out.q7_merged_into_existing_profile = { topLevelKeysBefore: keysBefore, topLevelKeysAfter: Object.keys(after).length, download: after.download, automatic_downloads: pick(after, 'profile.default_content_setting_values.automatic_downloads'), signinKeysStillThere: { account_info: 'account_info' in after, gaia_cookie: 'gaia_cookie' in after } };
    out.filesUnderDownloadRoot = tree(dl);
    return out;
  },
  async prompt() {
    const profile = join(work, 'profile-prompt');
    const dl = join(work, 'dl-root-prompt');
    mkdirSync(dl, { recursive: true });
    mergePrefs(profile, { download: { default_directory: dl, prompt_for_download: true } });
    const out = await launch({ phase: 'prompt', profile, extension: stageExtension(join(work, 'ext-prompt'), 'prompt'), timeout: 90_000 });
    out.filesUnderDownloadRoot = tree(dl);
    return out;
  },
  async extras() {
    const profile = join(work, 'profile-extras');
    mergePrefs(profile, { download: { default_directory: join(work, 'dl-root-extras'), prompt_for_download: false } });
    return launch({ phase: 'extras', profile, extension: stageExtension(join(work, 'ext-extras'), 'extras'), timeout: 60_000 });
  },
  async uploads() {
    const out = await launch({ phase: 'uploads', profile: join(work, 'profile-uploads'), extension: stageExtension(join(work, 'ext-uploads'), 'uploads') });
    out.savePickerFileOnDisk = tree(join(work, 'staging')).filter((f) => f.includes('native-'));
    return out;
  },
  /** The same upload cases with "Allow access to file URLs" switched off for the extension. */
  async uploads_no_file_access() {
    const profile = join(work, 'profile-nofile');
    const extension = stageExtension(join(work, 'ext-nofile'), 'noop');
    const first = await launch({ phase: 'noop', profile, extension, timeout: 30_000 });
    const edited = [];
    for (const name of ['Secure Preferences', 'Preferences']) {
      const file = join(profile, 'Default', name);
      if (!existsSync(file)) continue;
      const j = JSON.parse(readFileSync(file, 'utf8'));
      const s = j.extensions?.settings?.[first.extensionId];
      if (!s) continue;
      edited.push({ file: name, was: s.newAllowFileAccess });
      s.newAllowFileAccess = false;
      writeFileSync(file, JSON.stringify(j));
    }
    stageExtension(extension, 'uploads_no_file_access');
    const out = await launch({ phase: 'uploads_no_file_access', profile, extension });
    out.howFileAccessWasSwitchedOff = edited;
    return out;
  },
  /** The same upload cases with the extension force-installed by policy (the product's install on a node). */
  async uploads_force_installed() {
    if (!inNamespace) {
      // The policy directory is machine-wide. A private mount namespace keeps it away from every other Chrome here.
      const policyDir = '/etc/opt/chrome_for_testing/policies/managed';
      const r = spawnSync('unshare', ['-m', 'sh', '-c', `mkdir -p ${work}/policy && cp -a ${policyDir}/. ${work}/policy/ 2>/dev/null; mount --bind ${work}/policy ${policyDir} && exec "$0" "$@"`, process.execPath, fileURLToPath(import.meta.url), '--phase=uploads_force_installed', '--in-namespace', `--out=${join(work, 'forced.json')}`, `--shots=${shots}`, `--variants=${arg('variants', '')}`], { encoding: 'utf8', env: process.env });
      if (!existsSync(join(work, 'forced.json'))) return { fatal: `not verified here: no private mount namespace for the policy directory (${(r.stderr || '').trim().split('\n').slice(-1)[0]})` };
      return JSON.parse(readFileSync(join(work, 'forced.json'), 'utf8')).phases.uploads_force_installed;
    }
    const policyDir = '/etc/opt/chrome_for_testing/policies/managed';
    const out = {};
    for (const variant of ['force_installed', 'force_installed_file_url_navigation_allowed', 'force_installed_pref_written_after_install', 'force_installed_pref_written_before_first_launch'].filter((v) => !arg('variants') || arg('variants').split(',').includes(v))) {
      const dir = stageExtension(join(work, `ext-${variant}`), 'uploads_force_installed');
      const pem = join(work, `${variant}.pem`);
      const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      writeFileSync(pem, privateKey.export({ type: 'pkcs8', format: 'pem' }));
      const id = [...crypto.createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 32)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
      const pack = spawnSync(chrome, [`--pack-extension=${dir}`, `--pack-extension-key=${pem}`, `--user-data-dir=${join(work, 'profile-pack')}`, ...(process.getuid?.() === 0 ? ['--no-sandbox'] : [])], { encoding: 'utf8' });
      if (!existsSync(`${dir}.crx`)) {
        out[variant] = { fatal: `could not pack the extension: ${pack.stderr.trim().split('\n').slice(-1)[0]}` };
        continue;
      }
      state.crx = readFileSync(`${dir}.crx`);
      state.updates = `<?xml version='1.0' encoding='UTF-8'?><gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'><app appid='${id}'><updatecheck codebase='${A}/ctl/ext.crx' version='0.0.1'/></app></gupdate>`;
      const setting = { installation_mode: 'force_installed', update_url: `${A}/ctl/updates.xml`, override_update_url: true };
      if (variant.endsWith('navigation_allowed')) setting.file_url_navigation_allowed = true;
      writeFileSync(join(policyDir, 'hexactra-files-spike.json'), JSON.stringify({ ExtensionSettings: { [id]: setting } }));
      const profile = join(work, `profile-${variant}`);
      const wrote = [];
      const grant = () => {
        // The switch "Allow access to file URLs" is the extension pref newAllowFileAccess.
        for (const name of ['Secure Preferences', 'Preferences']) {
          const file = join(profile, 'Default', name);
          const j = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
          const entry = j?.extensions?.settings?.[id];
          if (entry) {
            wrote.push({ file: name, was: entry.newAllowFileAccess ?? null });
            entry.newAllowFileAccess = true;
            writeFileSync(file, JSON.stringify(j));
          }
        }
      };
      if (variant.endsWith('after_install')) {
        state.phase = 'noop';
        await launch({ phase: 'noop', profile, loadUnpacked: false, timeout: 60_000 });
        grant();
      }
      if (variant.endsWith('before_first_launch')) {
        mergePrefs(profile, { extensions: { settings: { [id]: { newAllowFileAccess: true } } } });
        wrote.push({ file: 'Preferences', was: 'no entry: written before the extension was installed' });
      }
      state.phase = null;
      const r = await launch({ phase: 'uploads_force_installed', profile, loadUnpacked: false, timeout: 240_000 });
      out[variant] = { policy: setting, expectedId: id, prefWrites: wrote, ...r };
    }
    return out;
  },
};

for (const phase of wanted) {
  if (!run[phase]) throw new Error(`unknown phase ${phase}; one of ${ALL.join(', ')}`);
  console.error(`[spike] ${phase} …`);
  results.phases[phase] = await run[phase]();
}
serverA.close();
serverB.close();
// An extension id here is a throwaway one (it comes from a temporary path or key). It is replaced so that nothing in a
// tracked results file looks like the product's extension id (scripts/extension-id.mjs --check).
const text = JSON.stringify(results, null, 1).replace(/\b[a-p]{32}\b/g, '(spike extension id)');
const outFile = arg('out');
if (outFile) writeFileSync(outFile, text);
console.log(text);
if (process.env.HEXACTRA_SPIKE_KEEP !== '1') rmSync(work, { recursive: true, force: true });
process.exit(0);
