// A benchmark trial held in memory (#740, shared since #1161): the challenge site's dispatcher (`BenchmarkSiteService`) over a trial
// that stands in for the table, with the optimistic version of the real one. The site specs, the file graders' spec and the replay
// kit's benchmark scenarios (test/replay/benchmark.ts) drive a challenge through it without a database.
import { BenchmarkSiteService } from '../../src/benchmark/site/site.service';
import type { TrialSite, TrialStateService, TrialWriteResult } from '../../src/benchmark/site/trial-state.service';
import { challengeById } from '../../src/benchmark/suite/registry';
import type { Challenge, GradeInput, Seed, SiteState } from '../../src/benchmark/suite/types';
import { SOLVERS, SiteBrowser, multipartPayload, solution, uploadReaderOf, type SiteTransport } from './benchmark-solvers';

/** The token of an in-memory trial: the shape of an issued one. */
export const MEMORY_TOKEN = 'A'.repeat(43);

/** One trial held in memory, with the optimistic version of the real table. */
export class MemoryTrial {
  open = true;
  version = 0;
  state: SiteState;
  writes = 0;
  /** Makes the next write lose once, as if another request had written first. */
  loseNext = false;

  constructor(
    readonly challenge: Challenge,
    readonly seed: Seed,
    readonly token = MEMORY_TOKEN,
    readonly trialId = 'trial-1',
  ) {
    this.state = challenge.setup(seed);
  }

  readonly service = {
    resolve: async (token: string): Promise<TrialSite | null> => (this.open && token === this.token ? { trialId: this.trialId, challengeId: this.challenge.id, seed: this.seed, state: this.state, version: this.version } : null),
    write: async (_id: string, version: number, state: SiteState): Promise<TrialWriteResult> => {
      if (!this.open) return 'closed';
      if (this.loseNext) {
        this.loseNext = false;
        this.version++;
        return 'conflict';
      }
      if (version !== this.version) return 'conflict';
      this.state = JSON.parse(JSON.stringify(state)) as SiteState;
      this.version++;
      this.writes++;
      return 'written';
    },
  } as unknown as TrialStateService;
}

/** Several in-memory trials behind one site, each opened by its own token: what the table does for two trials at once. */
export function memoryTrials(trials: readonly MemoryTrial[]): TrialStateService {
  return {
    resolve: async (token: string) => {
      for (const t of trials) {
        const hit = await t.service.resolve(token);
        if (hit) return hit;
      }
      return null;
    },
    write: async (id: string, version: number, state: SiteState) => {
      const t = trials.find((x) => x.trialId === id);
      return t ? t.service.write(id, version, state) : 'closed';
    },
  } as unknown as TrialStateService;
}

/** A transport that calls the site's dispatcher directly (no HTTP), as a browser below the trial's root would. */
export function transportOf(site: BenchmarkSiteService, token = MEMORY_TOKEN): SiteTransport {
  return async (method, path, body) => {
    const [rest, query = ''] = path.split('?') as [string, string?];
    const multipart = body && 'multipart' in body ? body.multipart : null;
    const answer = await site.handle({
      token,
      method,
      rest,
      query: Object.fromEntries(new URLSearchParams(query)),
      body: body && !multipart ? ('form' in body ? body.form : 'json' in body ? body.json : undefined) : undefined,
      uploads: multipart ? uploadReaderOf(multipart) : null,
      contentLength: multipart ? multipartPayload(multipart).payload.byteLength : null,
    });
    const bytes = typeof answer.body === 'string' ? Buffer.from(answer.body) : answer.body;
    return { status: answer.status, type: answer.type, body: bytes.toString('utf8'), bytes, headers: answer.headers, location: answer.headers?.location };
  };
}

export interface Solved {
  seed: Seed;
  input: GradeInput;
  pages: string[];
  answers: string[];
}

/** A challenge completed by its solver over an in-memory trial: what its grader is given. `wait` is the solver's clock (a delayed page). */
export async function solveInMemory(id: string, seed: Seed, wait: (ms: number) => void = () => undefined): Promise<Solved> {
  const trial = new MemoryTrial(challengeById(id)!, seed);
  const browser = new SiteBrowser(transportOf(new BenchmarkSiteService(trial.service)));
  const startedAt = Date.now();
  const { result, claimedSuccess, asked } = solution(await SOLVERS[id]!(browser, seed, { wait }));
  // The trial's timing (E61.2), on the site's clock: a lessons challenge's `time:` check reads it.
  const finishedAt = Date.now();
  const timing = { wallMs: finishedAt - startedAt, startedAt, firstActionAt: startedAt, finishedAt };
  return { seed, input: { seed, state: trial.state, result, outputs: null, asked, claimedSuccess, timing }, pages: browser.pages, answers: browser.answers };
}
