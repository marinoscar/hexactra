// A file or folder id the model copied wrong by one character (#1644). The owner names a file or folder with a link; its id is some 33
// random characters, and a model that retypes it can get one wrong and repeat the mistake on every try. The ids of the links in the owner's
// own text are known to the server, so an id one character away from exactly one of them is that one: it is put right before the gates and
// the tool see the call, and the model is told. Two real ids are never one character apart by chance, so nothing else is ever touched.
// It grants nothing: the owner gave the link, and the account's switches, the gates and the intent record apply as before.
import type { RunnerTool } from '@marinoscar/hexactra-agent';
import type { HostContext } from '../../context';

/** The shortest id that is put right: a shorter one may differ from another real one by a single character. */
const MIN_ID = 25;
const ID = new RegExp(`[A-Za-z0-9_-]{${MIN_ID - 1},}`, 'g');
const LINK = /https:\/\/[^\s<>"'`]+/gi;
/** The most ids kept of one run. */
const MAX_IDS = 200;

/** The random id a Google Drive, Docs or Sheets link, or a OneDrive or SharePoint sharing link, holds; null for any other address. */
function idOfLink(link: string): string | null {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  let id: string | null | undefined;
  if (host === 'drive.google.com' || host === 'docs.google.com') id = /\/(?:d|folders)\/([A-Za-z0-9_-]+)/.exec(url.pathname)?.[1] ?? url.searchParams.get('id');
  // A sharing link only (`/:f:/g/...`): any other SharePoint path holds names people wrote, which may differ by one character.
  else if (host === '1drv.ms' || (host.endsWith('.sharepoint.com') && url.pathname.startsWith('/:'))) id = /([A-Za-z0-9_-]+)\/?$/.exec(url.pathname)?.[1];
  return id && id.length >= MIN_ID && /^[A-Za-z0-9_-]+$/.test(id) ? id : null;
}

/** The ids of the file and folder links in the owner's own text. */
export function givenLinkIds(texts: readonly string[]): string[] {
  const ids = new Set<string>();
  for (const text of texts) {
    for (const [link] of text.matchAll(LINK)) {
      const id = idOfLink(link);
      if (id && ids.size < MAX_IDS) ids.add(id);
    }
  }
  return [...ids];
}

/** One character replaced, missing or added. */
function oneApart(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  const skipA = a.length >= b.length ? 1 : 0;
  const skipB = b.length >= a.length ? 1 : 0;
  return a.slice(start + skipA) === b.slice(start + skipB);
}

/** `value` with every id one character away from exactly one given id put right, in every string it holds, and the ids that were put right. */
export function repairLinkIds<T>(value: T, given: readonly string[]): { value: T; fixed: string[] } {
  const fixed = new Set<string>();
  if (given.length === 0) return { value, fixed: [] };
  const known = new Set(given);
  const text = (s: string): string =>
    s.replace(ID, (token) => {
      if (known.has(token)) return token;
      const near = given.filter((id) => oneApart(token, id));
      if (near.length !== 1) return token;
      fixed.add(near[0]!);
      return near[0]!;
    });
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return text(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  const out = walk(value) as T;
  return fixed.size > 0 ? { value: out, fixed: [...fixed] } : { value, fixed: [] };
}

/** What the model reads after a call whose id was put right, so it uses the right one from then on (in a link it writes, for example). */
export const fixedIdText = (ids: readonly string[]): string =>
  `Note: an id in this call was one character off from the link the owner gave, so the owner's was used: ${ids.join(', ')}. Copy it exactly from now on.`;

/** The tool with the ids of its arguments put right first, for its gates and for the work itself. Without a given link it is unchanged. */
export function withGivenLinks(tool: RunnerTool<HostContext>): RunnerTool<HostContext> {
  const given = (ctx: HostContext): readonly string[] => ctx.ext.connections.givenLinkIds ?? [];
  return {
    ...tool,
    ...(tool.gated ? { gated: Object.fromEntries(Object.entries(tool.gated).map(([gate, request]) => [gate, (ctx: HostContext, args: unknown) => request(ctx, repairLinkIds(args, given(ctx)).value)])) } : {}),
    execute: async (ctx, args, gate) => {
      const { value, fixed } = repairLinkIds(args, given(ctx));
      if (fixed.length === 0) return tool.execute(ctx, args, gate);
      // The trace says it: the step that follows shows the id that was used, not the one the model wrote.
      await ctx.note('note', 'link_id_fixed', `${tool.name}: an id one character off from the owner's link was put right`);
      return `${await tool.execute(ctx, value, gate)}\n${fixedIdText(fixed)}`;
    },
  };
}
