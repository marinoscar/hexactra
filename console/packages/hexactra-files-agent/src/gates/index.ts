// The gates of the files toolset. EXTENSION POINT: a new gate is a new file here, one export line and one entry in `filesGates`.
import { filesSiteGate } from './files-site-gate';

export * from './files-site-gate';

/** Every gate of this toolset, for a host to add to its pipeline. */
export const filesGates = [filesSiteGate] as const;
