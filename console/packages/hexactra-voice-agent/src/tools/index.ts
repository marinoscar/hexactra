// The voice toolset's tools, in the order the model is offered them (the order is part of the cached prompt prefix: never sorted). A host
// registers them with `phoneFamily` and the `phoneNumberGate` (E64.10 does it in the console's runner).
import type { RunnerTool } from '@marinoscar/hexactra-agent';
import type { VoiceContext } from '../context';
import { phoneCall } from './phone-call';

export { VOICE_SPAN_ATTRS } from './phone-call';
export { phoneCall };

export const voiceTools: readonly RunnerTool<VoiceContext>[] = [phoneCall] as unknown as RunnerTool<VoiceContext>[];
