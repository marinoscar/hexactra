// The run plan as the API returns it (E60.4, #1336): read from the run's memory (`runs.transcript.plan`, written by the harness's `plan`
// tool, E60.1), masked, never the rest of the transcript. Item start and end are the server's step `seq`, so a client links an item to its
// steps. Data the agent wrote: never an instruction or a permission.
import { maskSensitive } from './mask';

export type RunPlanStatus = 'pending' | 'doing' | 'done' | 'blocked';
export interface RunPlanItemView {
  id: string;
  text: string;
  status: RunPlanStatus;
  note: string | null;
  startSeq: number | null;
  endSeq: number | null;
}
export interface RunPlanView {
  version: number;
  items: RunPlanItemView[];
  done: number;
  total: number;
}

const STATUSES = new Set<RunPlanStatus>(['pending', 'doing', 'done', 'blocked']);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null);
const text = (v: unknown, max: number): string => maskSensitive(typeof v === 'string' ? v.slice(0, max) : '').text;

/** The plan of a run's stored memory, or null when it has none (or the stored shape is not one). */
export function runPlanView(transcript: unknown): RunPlanView | null {
  const plan = (transcript as { plan?: unknown } | null)?.plan as { version?: unknown; items?: unknown } | undefined;
  if (!plan || !Array.isArray(plan.items) || plan.items.length === 0) return null;
  const items: RunPlanItemView[] = [];
  for (const raw of plan.items.slice(0, 30) as Record<string, unknown>[]) {
    if (!raw || typeof raw.id !== 'string' || !STATUSES.has(raw.status as RunPlanStatus)) continue;
    items.push({ id: raw.id.slice(0, 8), text: text(raw.text, 200), status: raw.status as RunPlanStatus, note: typeof raw.note === 'string' ? text(raw.note, 200) : null, startSeq: int(raw.startSeq), endSeq: int(raw.endSeq) });
  }
  if (items.length === 0) return null;
  return { version: int(plan.version) ?? 1, items, done: items.filter((i) => i.status === 'done').length, total: items.length };
}
