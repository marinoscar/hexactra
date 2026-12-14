// The app's object-storage key prefixes. Declare every prefix a writer of this
// app uses, or `npm run storage:purge` (and the factory reset) leaves its
// objects in the bucket. A prefix is lowercase segments with exactly one
// trailing `/`, and must not overlap another registered prefix.
import type { StorageKeyPrefixDef } from '@marinoscar/platform-api/storage';

/** The masked trace screenshots of a run (#541), `runs/<userId>/<runId>/<seq>-<moment>.jpg`. Removed with the run. */
export const RUN_TRACE_KEY_PREFIX: StorageKeyPrefixDef = {
  id: 'run-traces',
  prefix: 'runs/',
  owner: 'runs',
  scope: 'user',
  description: 'Masked screenshots of the key moments of a run, under runs/<userId>/<runId>/',
};

/**
 * The video recordings of runs (epic #755), `run-recordings/<userId>/<runId>/part-NNNNN.hxr` while recording, then
 * `run-recordings/<userId>/<runId>/recording.webm`. NOT masked. Removed with the run and by the recordings retention job.
 */
export const RUN_RECORDING_KEY_PREFIX: StorageKeyPrefixDef = {
  id: 'run-recordings',
  prefix: 'run-recordings/',
  owner: 'recordings',
  scope: 'user',
  description: 'Video recordings of runs the owner chose to record (not masked), under run-recordings/<userId>/<runId>/',
};

/**
 * The files the agent holds (epic E57, #1133; E57.2, #1135), `agent-files/<userId>/<fileId>`: ids only, never a file's name.
 * Removed by the agent files retention job, with the user, and by the storage purge and the factory reset.
 */
export const AGENT_FILES_KEY_PREFIX: StorageKeyPrefixDef = {
  id: 'agent-files',
  prefix: 'agent-files/',
  owner: 'agent-files',
  scope: 'user',
  description: 'Files the agent holds for its owner (downloads, the owner\'s own files, files from connected accounts), under agent-files/<userId>/',
};

/**
 * The audio of phone calls the owner chose to record (E64.19, #1522), `call-recordings/<userId>/<callId>/part-NNNNN.pcm` while the call
 * records, then `call-recordings/<userId>/<callId>/audio.wav`. NOT masked. Removed with the run, the call, the user and by the recordings
 * retention job.
 */
export const CALL_RECORDING_KEY_PREFIX: StorageKeyPrefixDef = {
  id: 'call-recordings',
  prefix: 'call-recordings/',
  owner: 'recordings',
  scope: 'user',
  description: 'Audio of phone calls the owner chose to record (not masked), under call-recordings/<userId>/<callId>/',
};

/** Every prefix this app adds. Append here. */
export const APP_STORAGE_KEY_PREFIXES: readonly StorageKeyPrefixDef[] = [RUN_TRACE_KEY_PREFIX, RUN_RECORDING_KEY_PREFIX, AGENT_FILES_KEY_PREFIX, CALL_RECORDING_KEY_PREFIX];
