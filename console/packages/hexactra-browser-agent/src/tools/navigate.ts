import { z } from 'zod';

import { defineRunnerTool } from '@marinoscar/hexactra-agent';
import { accountAppText, accountHostOf, goalAsksForBrowser } from '../account-hosts';
import { act } from '../act';
import type { BrowserContext } from '../context';
import { SITE_GATE, type SiteRequest } from '../gates/site-gate';

export const navigate = defineRunnerTool({
  name: 'navigate',
  group: 'browser',
  family: 'browser',
  description: 'Open any URL in the current tab.',
  parameters: z.object({ url: z.string().max(8000), reason: z.string().max(500) }),
  gated: {
    [SITE_GATE]: (ctx: BrowserContext, { url, reason }): SiteRequest => ({
      url,
      refusal: {
        text: `Refused: ${url.startsWith('javascript:') ? 'use run_javascript instead of a javascript: URL' : `that site is not allowed for this task (${ctx.ext.sites.text})`}.`,
        step: { action: 'navigate', args: { url }, summary: 'refused by policy: site not allowed', reasoning: reason },
      },
    }),
  },
  execute: async (ctx: BrowserContext, { url, reason }) => {
    const instead = await accountInstead(ctx, 'navigate', url, reason);
    return instead ?? act(ctx, { type: 'navigate', url }, reason);
  },
});

/**
 * E58.20 (#1254): an account site (Google Drive, Sheets, Gmail, Outlook, OneDrive...) that a connected account of the run covers is not
 * opened: the answer names the account tools. A step records it. The goal can still ask for the browser.
 */
async function accountInstead(ctx: BrowserContext, action: 'navigate' | 'new_tab', url: string, reason?: string): Promise<string | null> {
  const site = accountHostOf(url);
  if (!site || !ctx.ext.hooks.accountFor) return null;
  const label = ctx.ext.hooks.accountFor(site);
  if (!label || goalAsksForBrowser(ctx.run.goal, url)) return null;
  await ctx.record('action', action, { url }, false, `not opened: ${site.name} is connected as "${label}"; the account tools do this`, Date.now(), reason);
  return accountAppText(site, label);
}

export const goBack = defineRunnerTool({
  name: 'go_back',
  group: 'browser',
  family: 'browser',
  description: 'Go back one page.',
  parameters: z.object({}),
  execute: (ctx: BrowserContext) => act(ctx, { type: 'back' }),
});

export const tabs = defineRunnerTool({
  name: 'tabs',
  group: 'browser',
  family: 'browser',
  // E54.1: leaves the page where it is, so a reply that carries several actions may go on after it.
  batch: 'fill',
  description: 'List the open tabs (id, title, URL, which is active).',
  parameters: z.object({}),
  execute: (ctx: BrowserContext) => act(ctx, { type: 'tabs' }),
});

export const switchTab = defineRunnerTool({
  name: 'switch_tab',
  group: 'browser',
  family: 'browser',
  description: 'Make a tab (by id from tabs) the active one; later actions use it.',
  parameters: z.object({ tab_id: z.number().int() }),
  execute: (ctx: BrowserContext, { tab_id }) => act(ctx, { type: 'activate_tab', tab_id }),
});

export const newTab = defineRunnerTool({
  name: 'new_tab',
  group: 'browser',
  family: 'browser',
  description: 'Open a new tab, optionally at a URL, and make it active.',
  parameters: z.object({ url: z.string().max(8000).nullable() }),
  gated: {
    // A tab with no URL opens a blank page: nothing to check.
    [SITE_GATE]: (ctx: BrowserContext, { url }): SiteRequest | null =>
      url
        ? {
            url,
            refusal: {
              text: `Refused: that site is not allowed for this task (${ctx.ext.sites.text}).`,
              step: { action: 'new_tab', args: { url }, summary: 'refused by policy: site not allowed' },
            },
          }
        : null,
  },
  execute: async (ctx: BrowserContext, { url }) => (url ? await accountInstead(ctx, 'new_tab', url) : null) ?? act(ctx, { type: 'new_tab', ...(url ? { url } : {}) }),
});
