// download_url (E57.12, #1146): asks the browser to download an address, with the owner's cookies for that site, and then behaves like
// wait_for_download for that one file. It covers what Chrome shows inline instead of downloading (a PDF, an image, text). The files site
// gate checks the address against the run's allowed sites, and the browser checks it again on its side.
import { z } from 'zod';

import { defineRunnerTool } from '@marinoscar/hexactra-agent';
import { callPort, spanOutcome } from '../call';
import type { FilesContext } from '../context';
import { fileErrorText } from '../errors';
import { FILES_SITE_GATE, type FilesSiteRequest } from '../gates/files-site-gate';
import { FILE_SENTENCES, siteRefusal } from '../results';
import { runWait } from '../wait';

const parameters = z.object({
  url: z.string().min(1).max(8000),
});

export const downloadUrl = defineRunnerTool({
  name: 'download_url',
  group: 'files',
  family: 'files',
  description:
    'Download a file from a web address with the browser, signed in as the owner is on that site, and store it in agent storage. Use it for a file the browser would show instead of download (a PDF, an image, a text page), or to fetch a file by its link. It waits for the file like wait_for_download.',
  parameters,
  available: (ctx: FilesContext) => ctx.ext.files?.downloads != null,
  gated: {
    [FILES_SITE_GATE]: (ctx: FilesContext, { url }): FilesSiteRequest => ({
      url,
      refusal: {
        text: siteRefusal(ctx.ext.files?.sites?.hosts() ?? []),
        step: { action: 'download_url', args: { url }, summary: 'refused by policy: site not allowed' },
      },
    }),
  },
  async execute(ctx: FilesContext, { url }) {
    const started = Date.now();
    const files = ctx.ext.files!;
    const port = files.downloads!;
    // The step keeps the address without its query or fragment, which is where a link carries a token (the harness's redaction of `url`,
    // as for `navigate`). The address is not masked first: a masked address is no longer one, and the redaction would mangle it.
    const args = { url };
    let parsed: URL | null = null;
    try {
      parsed = new URL(url.trim());
    } catch {
      parsed = null;
    }
    if (!parsed) {
      await ctx.record('action', 'download_url', args, false, 'refused: not a web address', started);
      return FILE_SENTENCES.notAUrl;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      await ctx.record('action', 'download_url', args, false, 'refused: only http and https addresses are downloaded', started);
      return FILE_SENTENCES.notHttp;
    }
    const href = parsed.href;
    const out = await callPort(ctx, 'download_url', (signal) => port.startUrl({ url: href, signal }));
    if (!out.ok) {
      if ('refused' in out) return out.refused;
      if ('stopped' in out) {
        await ctx.record('action', 'download_url', args, false, 'Stopped by the owner while this was running.', started);
        return out.stopped;
      }
      spanOutcome(ctx, out.code.toLowerCase());
      if (out.code === 'NOT_ALLOWED') {
        // The browser refused it under the run's allowed sites (a redirect the gate could not see).
        await ctx.record('action', 'download_url', args, false, 'refused by policy: site not allowed', started);
        const hosts = files.sites?.hosts() ?? [];
        return hosts.length ? siteRefusal(hosts) : fileErrorText('NOT_ALLOWED');
      }
      const summary = out.code === 'NODE_OUTDATED' ? 'node_outdated: the machine that runs the browser needs an update (hexactra agent update)' : `failed (${out.code})`;
      await ctx.record('action', 'download_url', args, false, summary, started);
      return fileErrorText(out.code);
    }
    return runWait(ctx, 'download_url', port, { timeoutMs: files.limits.waitDefaultSeconds * 1_000, only: out.value.downloadId }, args, started);
  },
});
