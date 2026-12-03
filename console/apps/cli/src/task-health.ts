// `hexactra tasks health` (E59.2, #1293): the health checks of the owner's tasks, as lines.

/** One task as `GET /tasks/health` returns it. */
export interface CliTaskHealth {
  taskId: string;
  taskName: string;
  on: boolean;
  source: 'owner' | 'default';
  site: string | null;
  status: 'ok' | 'failed' | null;
  problem: string | null;
  reason: string | null;
  fix: string | null;
  lastRunId: string | null;
  checkedAt: string | null;
  signedInAt: string | null;
}

/** What `GET /tasks/health` returns. */
export interface CliTaskHealthList {
  items: CliTaskHealth[];
  sites: { site: string; signedInAt: string | null; status: 'ok' | 'failed' | null }[];
}

const day = (iso: string | null) => (iso ? iso.slice(0, 16).replace('T', ' ') : 'never');

/** One task's line: "FAILED  Marriott keep-alive  marriott.com asked for the password ... -> Update ... (2026-12-02 06:00, run 1a2b3c4d)". */
export function healthLine(i: CliTaskHealth): string {
  const state = !i.on ? 'off' : i.status === 'failed' ? 'FAILED' : i.status === 'ok' ? 'ok' : 'not run';
  const what = i.status === 'failed' ? `  ${i.reason ?? ''}${i.fix ? ` -> ${i.fix}` : ''}` : '';
  const when = i.on && i.checkedAt ? ` (${day(i.checkedAt)}${i.lastRunId ? `, run ${i.lastRunId.slice(0, 8)}` : ''})` : '';
  return `${state.padEnd(7)} ${i.taskName}${i.site ? ` [${i.site}]` : ''}${what}${when}${i.source === 'owner' ? '' : i.on ? ' (keep-alive default)' : ''}`;
}

/** The lines of `tasks health`: the checked tasks, then "signed in as of" per site. */
export function healthLines(list: CliTaskHealthList, all = false): string[] {
  const shown = list.items.filter((i) => all || i.on);
  if (!shown.length) return ['No task is a health check. Turn one on with `hexactra tasks health <task> --on` (a keep-alive task is on by default).'];
  return [...shown.map(healthLine), ...(list.sites.length ? ['', ...list.sites.map((s) => `${s.site}: signed in as of ${day(s.signedInAt)}${s.status === 'failed' ? ' (last check failed)' : ''}`)] : [])];
}
