// The object keys and the format of a call's audio (E64.19, #1522; the worker's side is `apps/voice-worker/src/contract.ts`, keep the
// two in step). While the call records: `call-recordings/<userId>/<callId>/part-NNNNN.pcm`, each exactly `CALL_RECORDING_PART_BYTES`
// except the last; once it ended: `call-recordings/<userId>/<callId>/audio.wav`. Built with `buildObjectKey`, from ids only.
import { buildObjectKey } from '@marinoscar/platform-api/storage';

/** Raw PCM, signed 16-bit little-endian, 16 kHz, mono (the worker's `CALL_AUDIO`). */
export const CALL_AUDIO = { sampleRate: 16_000, channels: 1, bitsPerSample: 16, bytesPerSecond: 32_000 } as const;
/** Every part is exactly this long (10 seconds) except the last (the worker's `RECORDING_PART_BYTES`). */
export const CALL_RECORDING_PART_BYTES = 320_000;
export const CALL_RECORDING_FILE = 'audio.wav';
export const CALL_RECORDING_CONTENT_TYPE = 'audio/wav';
export const CALL_RECORDING_PART_CONTENT_TYPE = 'application/x-hexactra-call-audio';
/** The notes the worker may send (`RECORDING_NOTES`), plus the console's own. Short codes, never call content. */
export const CALL_RECORDING_NOTES = ['announcement_failed', 'not_available', 'recorder_error', 'upload_failed', 'max_length', 'joined', 'worker_lost', 'empty', 'no_storage'] as const;
export type CallRecordingNote = (typeof CALL_RECORDING_NOTES)[number];

export function callPartKey(userId: string, callId: string, n: number): string {
  return buildObjectKey('call-recordings', { userId }, callId, `part-${String(n).padStart(5, '0')}.pcm`);
}

export function callAudioKey(userId: string, callId: string): string {
  return buildObjectKey('call-recordings', { userId }, callId, CALL_RECORDING_FILE);
}

/** How many parts a recording that holds `bytes` of parts has stored. */
export const storedParts = (bytes: number): number => Math.ceil(bytes / CALL_RECORDING_PART_BYTES);

/** Every key a call recording may have: its parts while it records, and the finished file. */
export function callRecordingKeys(r: { userId: string; callId: string; status: string; bytes: bigint | number; objectKey: string | null }): string[] {
  const parts = r.status === 'recording' || r.status === 'processing' ? storedParts(Number(r.bytes)) : 0;
  const keys = Array.from({ length: parts }, (_, n) => callPartKey(r.userId, r.callId, n));
  return r.objectKey ? [...keys, r.objectKey] : keys;
}

export const WAV_HEADER_BYTES = 44;

/** A 44-byte WAV header for `dataBytes` of `CALL_AUDIO`. */
export function wavHeader(dataBytes: number): Buffer {
  const h = Buffer.alloc(44);
  const blockAlign = (CALL_AUDIO.channels * CALL_AUDIO.bitsPerSample) / 8;
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(36 + dataBytes, 4);
  h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(CALL_AUDIO.channels, 22);
  h.writeUInt32LE(CALL_AUDIO.sampleRate, 24);
  h.writeUInt32LE(CALL_AUDIO.sampleRate * blockAlign, 28);
  h.writeUInt16LE(blockAlign, 32);
  h.writeUInt16LE(CALL_AUDIO.bitsPerSample, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(dataBytes, 40);
  return h;
}
