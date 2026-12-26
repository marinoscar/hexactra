// The connection tools of a run, in the order the model is offered them (E39.7): the list, then mail, calendar and documents, then the files
// that move between an account and agent storage (E57.19). A composer: the
// one file that imports the tool files of this family. A tool is offered only when the run has a connection with the capability switched on
// and, for a tool that changes something, read and write access (`available`).
import type { RunnerTool, ToolFamily } from '@marinoscar/hexactra-agent';
import type { HostContext } from '../../context';
import { calendarTools } from './calendar';
import { contactsSearch } from './contacts';
import { docsTools } from './docs';
import { docsCreateFormatted } from './docs-formatted';
import { accountFileTools } from './files';
import { withGivenLinks } from './given-links';
import { abilities, connectionsList } from './list';
import { refOf } from './support';
import { mailTools } from './mail';

export const connectionTools: RunnerTool<HostContext>[] = [connectionsList, ...mailTools, ...calendarTools, ...withAfter(docsTools, 'docs_create', docsCreateFormatted), ...accountFileTools, contactsSearch].map(withGivenLinks);

/** `list` with `tool` placed right after the tool named `name` (E57.31: `docs_create_formatted` beside `docs_create`). */
function withAfter(list: RunnerTool<HostContext>[], name: string, tool: RunnerTool<HostContext>): RunnerTool<HostContext>[] {
  const at = list.findIndex((t) => t.name === name);
  return at < 0 ? [...list, tool] : [...list.slice(0, at + 1), tool, ...list.slice(at + 1)];
}

export { CONNECTION_USAGE } from './list';

const PROVIDER_NAMES: Record<string, string> = { google: 'Google', microsoft: 'Microsoft' };

/** How results travel to the owner's accounts (E41.4): pictures and reports by reference, never described instead. */
export const ATTACH_BY_REFERENCE =
  'To send or save a picture or the report, attach it by reference (a saved screenshot\'s step, or the report). Use save_screenshot first when you need a picture of the page as it is now. Never describe a picture instead of attaching it when the owner asked for one.';

/**
 * The owner's accounts as a tool family (E41.2): Google and Microsoft mail, calendar and documents. The toolbox names each account the run
 * lists with what it may do, from the run's own snapshot (identical in every round): `c1 "Work" (Google, read and change: read mail, ...)`.
 * Nothing beyond what `connections_list` shows: no address, no token.
 */
export const accountsFamily: ToolFamily<HostContext> = {
  id: 'accounts',
  title: "The owner's accounts",
  whenToUse: 'Their Google and Microsoft mail, calendar, files and contacts, through tools that read and act directly. Faster and more reliable than a web page: use them for anything about mail, calendar, documents, spreadsheets, files and contacts.',
  rank: 10,
  sections: [ATTACH_BY_REFERENCE],
  toolbox: (ctx) => {
    const accounts = ctx.ext.connections.list.filter((c) => c.provider !== 'mcp');
    if (accounts.length === 0) return null;
    return accounts
      .map((c) => {
        const write = c.access === 'read_write';
        const can = abilities(c.capabilities, write);
        return `${refOf(ctx, c)} "${c.label}" (${PROVIDER_NAMES[c.provider] ?? c.provider}, ${write ? 'read and change' : 'read only'}${can.length ? `: ${can.join(', ')}` : ''})`;
      })
      .join('; ');
  },
};
