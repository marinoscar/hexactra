// `Benchmark.config` as stored (E44.3, #741): what was asked for with every value resolved, plus the organization the benchmark was
// started in (its jobs and runs carry it). The API returns the config without the organization.
import { z } from 'zod';

import { benchmarkConfigSchema, type BenchmarkConfig } from './benchmarks.schemas';
import { benchmarkArmModeSchema, type BenchmarkArmMode } from '../decision-model/benchmark-arm-mode';
import { benchmarkFilesSettingsSchema } from './policy-settings';

/** `files`: the agent files settings in force at the start (#1159), for the report's settings block; null when files were off or for an older benchmark. */
export const storedBenchmarkConfigSchema = benchmarkConfigSchema.extend({
  orgId: z.string().nullable().default(null),
  files: benchmarkFilesSettingsSchema.nullable().default(null),
  /** E61.7 (#1392): the chosen node types and clicks with its own keyboard and mouse (`os_input`), so `input:` checks are graded. */
  osInput: z.boolean().default(false),
  /** `captureRounds` (E62.3, #1398): the trials keep the masked round record for the offline replay of a decision backend. Absent: off. Not in the API's config. */
  captureRounds: z.boolean().optional(),
  /**
   * E62.17 (#1460): the agent mode of each arm whose policy asks for something other than Standard, read when the benchmark was created and
   * frozen here; a trial's run takes its mode from this and never from the owner's settings at run time. Absent (every arm Standard, or a
   * benchmark stored before it): every trial is Standard. Not in the API's config: the scorecard and the report show it per policy.
   */
  agentModes: z.array(benchmarkArmModeSchema).optional(),
});
export type StoredBenchmarkConfig = z.infer<typeof storedBenchmarkConfigSchema>;

const EMPTY: StoredBenchmarkConfig = { challengeIds: [], policies: [], trials: 1, hostId: null, profile: 'default', capUsd: 0, trialTimeoutMinutes: 15, recordVideo: false, useLearned: false, orgId: null, files: null, osInput: false };

/** The stored config, read defensively: a row this code cannot read behaves as an empty benchmark with no budget. */
export function readBenchmarkConfig(value: unknown): StoredBenchmarkConfig {
  const parsed = storedBenchmarkConfigSchema.safeParse(value);
  return parsed.success ? withRecordings(parsed.data) : EMPTY;
}

/**
 * Which policies record a video (#845), made consistent: the benchmark-wide `recordVideo: true` (the start request's, or a config
 * stored by #841 before the per-policy choice) records every policy; the benchmark-wide flag then reads true only when every policy
 * is recorded.
 */
export function withRecordings<T extends Pick<BenchmarkConfig, 'policies' | 'recordVideo'>>(config: T): T {
  const policies = config.policies.map((p) => ({ ...p, recordVideo: config.recordVideo || p.recordVideo === true }));
  return { ...config, policies, recordVideo: policies.length > 0 && policies.every((p) => p.recordVideo) };
}

/** Whether a trial of this policy records a video (#845). */
export function recordsVideo(config: Pick<BenchmarkConfig, 'policies' | 'recordVideo'>, policyRef: string): boolean {
  return config.recordVideo || config.policies.some((p) => p.ref === policyRef && p.recordVideo);
}

export function publicConfig(config: StoredBenchmarkConfig): BenchmarkConfig {
  const { orgId: _orgId, files: _files, osInput: _osInput, captureRounds: _captureRounds, agentModes: _agentModes, ...rest } = config;
  return rest;
}

/**
 * The order trials run in: attempt by attempt, challenge by challenge, and within a challenge and attempt the policies by their stored
 * slot (#1461: a seeded, balanced order, `arm-order.ts`). A benchmark started before slots has none: its policies run in the order they
 * are listed, as they always did. The policies alternate, so a drift in the node or the provider over an hour is spread over all of
 * them instead of landing on the last one.
 */
export function trialRank(config: { challengeIds: readonly string[]; policies: readonly { ref: string }[] }, t: { challengeId: string; policyRef: string; trialIndex: number; slot?: number | null }): [number, number, number] {
  const at = (i: number) => (i < 0 ? Number.MAX_SAFE_INTEGER : i);
  const arm = typeof t.slot === 'number' ? t.slot : config.policies.findIndex((p) => p.ref === t.policyRef);
  return [t.trialIndex, at(config.challengeIds.indexOf(t.challengeId)), at(arm)];
}

export function inRunOrder<T extends { challengeId: string; policyRef: string; trialIndex: number; slot?: number | null }>(config: { challengeIds: readonly string[]; policies: readonly { ref: string }[] }, trials: readonly T[]): T[] {
  return [...trials].sort((a, b) => {
    const [x, y] = [trialRank(config, a), trialRank(config, b)];
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
  });
}

/** The frozen mode of one arm (E62.17), or null when the arm is plain Standard. */
export function armModeOf(config: Pick<StoredBenchmarkConfig, 'agentModes'>, policyRef: string): BenchmarkArmMode | null {
  return config.agentModes?.find((a) => a.ref === policyRef) ?? null;
}
