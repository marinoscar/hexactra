// web_fetch (E50.4): read one public page as text through the host's WebFetchPort, on the server, with no sign-in and no scripts. The web
// site gate checks the requested address against the run's allowed sites; the port checks every redirect (E50.6) and this tool checks the
// final address once more. An address that holds secret material is never sent.
//
// Keeping a file (E57.22, #1156): when the host bound a `WebSavePort` (`ctx.ext.web.save`), the tool takes one more parameter, `save`, and
// the body of a response can be kept as a file in agent storage instead of being read: the model gets a handle, a name, a type and a size,
// never a byte. `save: true` keeps the body whatever it is; `save: null` keeps it only when it cannot be read as text; `save: false` never
// keeps it. Without the port the tool is exactly what it was: same parameters, same steps, same text.
import { z } from 'zod';

import { defineRunnerTool, digest, redactUrl, sanitizeText } from '@marinoscar/hexactra-agent';
import { callPort, holdsSecret } from '../call';
import type { WebContext } from '../context';
import { WEB_SITE_GATE, type WebSiteRequest } from '../gates/web-site-gate';
import type { WebSaveRequest } from '../ports';
import { cleanPageText, cleanUrl, fetchErrorText, formatPage, formatSavedFile, siteRefusal, WEB_SENTENCES } from '../results';

const DEFAULT_MAX_CHARS = 12_000;
/** A file name in a step, in characters (as the file tools clip it). */
const FILE_NAME_MAX = 120;

const parameters = z.object({
  url: z.string().min(1).max(8000),
  max_chars: z.number().int().min(1_000).max(50_000).nullable(),
});

/** The description of `save`: the model reads it only when saving is offered. */
export const SAVE_DESCRIPTION =
  'true: keep the response as a file in agent storage instead of reading it (a PDF, a spreadsheet, an archive, an image), and get its file handle. null: read it as text; a response that cannot be read as text is kept as a file. false: never keep it.';

/** What the model is offered when the host can keep a file: the same two parameters, then `save`. */
const parametersWithSave = parameters.extend({ save: z.boolean().nullable().describe(SAVE_DESCRIPTION) });

const savePort = (ctx: WebContext) => ctx.ext.web?.save ?? null;

/** What a step says about an address: host and path, never the query or the fragment. */
function hostAndPath(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.host}${u.pathname}`;
  } catch {
    return '[invalid address]';
  }
}

export const webFetch = defineRunnerTool({
  name: 'web_fetch',
  group: 'web',
  family: 'web',
  description: 'Read a public web page as text, without the browser. It cannot sign in, run scripts, click or fill a form. If a page needs any of that, open it in the browser.',
  parameters,
  // A pure function of the run's own facts: the port is bound, or not, for the whole run.
  parametersFor: (ctx: WebContext) => (savePort(ctx) ? parametersWithSave : parameters),
  available: (ctx: WebContext) => ctx.ext.web?.fetch != null,
  gated: {
    [WEB_SITE_GATE]: (ctx: WebContext, { url }): WebSiteRequest => ({
      url,
      refusal: {
        text: siteRefusal(ctx.ext.web?.sites?.hosts() ?? []),
        step: { action: 'web_fetch', args: { url: ctx.ports.policy.mask(url) }, summary: 'refused by policy: site not allowed' },
      },
    }),
  },
  async execute(ctx: WebContext, input) {
    const { url, max_chars } = input;
    const started = Date.now();
    const web = ctx.ext.web;
    const sink = savePort(ctx);
    // `save` is in the step only when the parameter is offered: without the port a step is what it always was.
    const save = sink ? ((input as { save?: boolean | null }).save ?? null) : null;
    const args: Record<string, unknown> = sink ? { url: ctx.ports.policy.mask(url), max_chars, save } : { url: ctx.ports.policy.mask(url), max_chars };
    const keep: WebSaveRequest | null = sink && save !== false ? { when: save === true ? 'always' : 'not_text', to: sink } : null;
    const hosts = web?.sites?.hosts() ?? [];
    let parsed: URL | null = null;
    try {
      parsed = new URL(url);
    } catch {
      parsed = null;
    }
    if (!parsed) {
      await ctx.record('action', 'web_fetch', args, false, 'refused: not a web address', started);
      return WEB_SENTENCES.notAUrl;
    }
    if (parsed.protocol !== 'https:') {
      await ctx.record('action', 'web_fetch', args, false, 'refused: only https addresses are read', started);
      return WEB_SENTENCES.notHttps;
    }
    // An address that holds secret material (a token in the query, a code) is never sent.
    if (holdsSecret(ctx, url)) {
      await ctx.record('action', 'web_fetch', args, false, 'refused: the address looks like it holds secret material', started);
      return WEB_SENTENCES.sensitiveUrl;
    }
    const port = web?.fetch;
    const where = `read ${hostAndPath(url)}`;
    if (!port) {
      await ctx.record('action', 'web_fetch', args, false, `${where}: failed (NOT_CONFIGURED)`, started);
      return WEB_SENTENCES.fetchNotConfigured;
    }
    const max = Math.min(max_chars ?? DEFAULT_MAX_CHARS, web.limits.maxFetchChars);
    const href = parsed.href;
    const out = await callPort(ctx, 'web_fetch', (signal) => port.fetch(keep ? { url: href, maxChars: max, signal, save: keep } : { url: href, maxChars: max, signal }));
    if (!out.ok) {
      if ('refused' in out) return out.refused;
      if ('stopped' in out) {
        await ctx.record('action', 'web_fetch', args, false, 'Stopped by the owner while this was running.', started);
        return out.stopped;
      }
      await ctx.record('action', 'web_fetch', args, false, `${where}: failed (${out.code})`, started);
      return fetchErrorText(out.code, hosts);
    }
    const page = out.value;
    const finalUrl = cleanUrl(page.finalUrl) ?? href;
    // The port checked each redirect; a final address outside the list is refused here too, and nothing of the page is shown.
    if (web.sites && !web.sites.allowed(finalUrl)) {
      if (page.file && sink) await sink.discard(page.file.id).catch(() => undefined);
      await ctx.record('action', 'web_fetch', args, false, `${where}: refused by policy: redirected to a site not allowed`, started);
      return siteRefusal(hosts);
    }
    if (page.file) {
      // Kept as a file: the model reads the file's line and where it came from. The step keeps the handle, the masked name and the size.
      const file = page.file;
      const stored = formatSavedFile(file.line, finalUrl);
      const files = [{ handle: file.handle, id: file.id, name: ctx.ports.policy.mask(sanitizeText(file.name, FILE_NAME_MAX)), size: file.size }];
      await ctx.record('action', 'web_fetch', { ...args, files }, true, `saved ${hostAndPath(url)} as a file`, started, undefined, { url: redactUrl(finalUrl), contentHash: digest(stored) });
      return stored;
    }
    const { text, cut } = cleanPageText(typeof page.text === 'string' ? page.text : '', max);
    const forModel = formatPage(page.title, finalUrl, text, cut || page.truncated ? max : null);
    await ctx.record('action', 'web_fetch', args, true, where, started, undefined, { url: redactUrl(finalUrl), contentHash: digest(forModel) });
    return forModel;
  },
});
