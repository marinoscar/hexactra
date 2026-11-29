// The file store's metrics (E57.2, #1135), exported through OTLP like the platform's own. Labels are bounded enums: never a
// user, a file name, a domain or a handle.
//
// The issue names them `agent_files_bytes_total{source}`, `agent_files_count{state}` and `agent_files_rejected_total{reason}`;
// app metrics here are dotted and start with `app.` (the platform's registry refuses anything else), and the exporter adds the
// `_total` of a counter, so they are `app.agent_files.bytes`, `app.agent_files.count` and `app.agent_files.rejected`.
import { Injectable, Optional } from '@nestjs/common';
import { AppMetricsService } from '@marinoscar/platform-api/host';
import { registerAppMetrics, type AppMetricDef } from '@marinoscar/platform-api/otel-core';

/** Where a file came from. The closed list of `agent_files.source`. */
export const AGENT_FILE_SOURCES = ['download', 'owner', 'account', 'mail', 'mcp', 'web', 'generated', 'benchmark'] as const;
export type AgentFileSource = (typeof AGENT_FILE_SOURCES)[number];

/** The states a file is counted in when it reaches them. */
export const AGENT_FILE_COUNTED_STATES = ['ready', 'failed', 'deleted'] as const;
export type AgentFileCountedState = (typeof AGENT_FILE_COUNTED_STATES)[number];

/** Why a file was refused: the store's codes in lowercase, and `source_failed` (the stream being stored broke off). */
export const AGENT_FILE_REJECT_REASONS = ['file_too_large', 'quota_exceeded', 'files_off', 'storage_unavailable', 'source_failed'] as const;
export type AgentFileRejectReason = (typeof AGENT_FILE_REJECT_REASONS)[number];

/** Names are permanent once dashboards read them. */
export const AGENT_FILE_METRICS: readonly AppMetricDef[] = [
  {
    key: 'agentFilesBytes',
    name: 'app.agent_files.bytes',
    kind: 'counter',
    unit: 'By',
    description: 'Bytes stored in agent file storage, by where the file came from.',
    attributes: { source: { kind: 'enum', values: AGENT_FILE_SOURCES } },
  },
  {
    key: 'agentFilesCount',
    name: 'app.agent_files.count',
    kind: 'counter',
    unit: '{file}',
    description: 'Agent files that reached a state: ready (stored), failed (the write was refused or broke off) or deleted.',
    attributes: { state: { kind: 'enum', values: AGENT_FILE_COUNTED_STATES } },
  },
  {
    key: 'agentFilesRejected',
    name: 'app.agent_files.rejected',
    kind: 'counter',
    unit: '{file}',
    description: 'Agent files refused, by reason: too large, over the owner quota, files switched off, storage unavailable, or the source stream broke off.',
    attributes: { reason: { kind: 'enum', values: AGENT_FILE_REJECT_REASONS } },
  },
];
registerAppMetrics(AGENT_FILE_METRICS);

/** Records the file store's metrics; a no-op where the host has no metrics service (unit tests). A metric never fails a write. */
@Injectable()
export class AgentFileMetrics {
  constructor(@Optional() private readonly metrics?: AppMetricsService) {}

  stored(source: AgentFileSource, bytes: number): void {
    this.safe(() => {
      this.metrics?.add('agentFilesBytes', bytes, { source });
      this.metrics?.add('agentFilesCount', 1, { state: 'ready' });
    });
  }

  counted(state: Exclude<AgentFileCountedState, 'ready'>, files = 1): void {
    if (files <= 0) return;
    this.safe(() => this.metrics?.add('agentFilesCount', files, { state }));
  }

  rejected(reason: AgentFileRejectReason): void {
    this.safe(() => this.metrics?.add('agentFilesRejected', 1, { reason }));
  }

  private safe(fn: () => void): void {
    try {
      fn();
    } catch {
      // A metric never fails a file operation.
    }
  }
}
