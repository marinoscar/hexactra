// The allowed-sites rule for the file tools (E57.12, #1146): a task's allowed sites bind `download_url`. Decided by the address alone,
// through the run's own predicate (`ctx.ext.files.sites`, the one the browser's site gate uses): this package does not import the browser
// toolset. The browser enforces the same list on its side when it starts the download.
import type { Gate, RefusalStep } from '@marinoscar/hexactra-agent';
import type { FilesContext } from '../context';

export const FILES_SITE_GATE = 'files_site';

/** What a file tool asks the gate: the address, and what to say and record when it is refused. */
export interface FilesSiteRequest {
  url: string;
  refusal: { text: string; step: RefusalStep };
}

export const filesSiteGate: Gate<FilesContext> = {
  name: FILES_SITE_GATE,
  async check(ctx, request) {
    const r = request as FilesSiteRequest | null;
    const sites = ctx.ext.files?.sites;
    if (!r || !sites || sites.allowed(r.url)) return { kind: 'allow' };
    return { kind: 'refuse', text: r.refusal.text, step: r.refusal.step };
  },
};
