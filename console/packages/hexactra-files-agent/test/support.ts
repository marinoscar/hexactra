// What the tool specs share: a call through the harness's `executeTool` and the files gates, as a run makes it.
import { GatePipeline, type RunnerTool } from '@marinoscar/hexactra-agent';
import { executeTool } from '@marinoscar/hexactra-agent/engine';
import type { FakeFilesRun } from '../src/testing';

export const call = (run: FakeFilesRun, tool: unknown, args: unknown): Promise<string> => executeTool(run.ctx, tool as RunnerTool<never> as never, args, new GatePipeline(run.gates as never) as never);

/** The span attributes the run's tool calls set, in order. */
export const spanAttrs = (run: FakeFilesRun): Record<string, unknown>[] => run.telemetry.calls.filter((c) => c.startsWith('attrs:')).map((c) => JSON.parse(c.slice('attrs:'.length)) as Record<string, unknown>);

export const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));
