// SPIKE (E64.3, #1506). The LiveKit agent that joins the spike's room, dials the number through the Telnyx SIP trunk
// (`SipClient.createSipParticipant`), and talks with OpenAI's voice model (LiveKit's OpenAI plugin, `GPTLiveModel`). It reports
// events to the CLI over the room's data channel. Run it in its own terminal: `npm run agent -- dev` (README).
//
// The in-call tools are a cut of the product's fixed list (decision record §4): `send_dtmf`, `end_call`, `report`. No tool dials a
// number, reads a page or reaches any other Hexactra tool. The number is checked against `SPIKE_ALLOWED_NUMBERS` here as well.
import { fileURLToPath } from 'node:url';
import { cli, defineAgent, llm, ServerOptions, voice, type JobContext } from '@livekit/agents';
import * as openai from '@livekit/agents-plugin-openai';
import { RoomServiceClient, SipClient } from 'livekit-server-sdk';
import { z } from 'zod';

import { checkAllowed, dtmfCodes, parseAllowlist, requireEnv, type SpikeBrief } from './brief.ts';
import { AGENT_NAME, CALLEE_IDENTITY, EVENTS_TOPIC, type SpikeEvent } from './events.ts';
import { instructionsFor } from './instructions.ts';
import { httpUrl } from './place-call.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export default defineAgent({
  entry: async (ctx: JobContext) => {
    const env = requireEnv(process.env);
    const brief = JSON.parse(ctx.job.metadata) as SpikeBrief;
    const to = checkAllowed(brief.to, parseAllowlist(env.SPIKE_ALLOWED_NUMBERS));
    const host = httpUrl(env.LIVEKIT_URL);
    const sip = new SipClient(host, env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET);
    const rooms = new RoomServiceClient(host, env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET);

    await ctx.connect();
    const room = ctx.room;
    const roomName = room.name!;
    const emit = (e: SpikeEvent) =>
      void room.localParticipant!.publishData(new TextEncoder().encode(JSON.stringify(e)), { reliable: true, topic: EVENTS_TOPIC }).catch(() => undefined);

    let hungUp = false;
    const hangUp = async (by: 'agent' | 'other' | 'unknown') => {
      if (hungUp) return;
      hungUp = true;
      emit({ t: Date.now(), type: 'hangup', by });
      await rooms.removeParticipant(roomName, CALLEE_IDENTITY).catch(() => undefined);
    };

    const tools = {
      send_dtmf: llm.tool({
        description: 'Press keypad keys on the call (a phone menu choice). Digits 0-9, * and # only, at most 32.',
        parameters: z.object({ digits: z.string().describe('The keys to press, for example "1" or "2#"') }),
        execute: async ({ digits }) => {
          const codes = dtmfCodes(digits);
          emit({ t: Date.now(), type: 'tool', name: 'send_dtmf', args: { digits } });
          for (const { code, digit } of codes) {
            await room.localParticipant!.publishDtmf(code, digit);
            await sleep(250);
          }
          return 'sent';
        },
      }),
      end_call: llm.tool({
        description: 'End the call. outcome is completed or voicemail.',
        parameters: z.object({ outcome: z.enum(['completed', 'voicemail']) }),
        execute: async ({ outcome }) => {
          emit({ t: Date.now(), type: 'tool', name: 'end_call', args: { outcome } });
          setTimeout(() => void hangUp('agent'), 2500); // let the goodbye play
          return 'ending';
        },
      }),
      report: llm.tool({
        description: 'Report one fact for the result, for example the opening hours.',
        parameters: z.object({ key: z.string().max(64), value: z.string().max(300) }),
        execute: async ({ key, value }) => {
          emit({ t: Date.now(), type: 'tool', name: 'report', args: { key, value } });
          return 'noted';
        },
      }),
    };

    const session = new voice.AgentSession({
      llm: new openai.realtime.GPTLiveModel({
        // Unset: the plugin's default model. The model actually used is printed by the CLI from the agent's log line below.
        ...(process.env.SPIKE_VOICE_MODEL ? { model: process.env.SPIKE_VOICE_MODEL } : {}),
        voice: process.env.SPIKE_VOICE ?? 'marin',
        apiKey: env.OPENAI_API_KEY,
        maxSessionDuration: brief.maxMinutes * 60 * 1000,
      }),
    });
    session.on(voice.AgentSessionEventTypes.UserStateChanged, (ev) => {
      if (ev.oldState === 'speaking' && ev.newState !== 'speaking') emit({ t: Date.now(), type: 'other_stopped' });
    });
    session.on(voice.AgentSessionEventTypes.AgentStateChanged, (ev) => {
      if (ev.newState === 'speaking') emit({ t: Date.now(), type: 'agent_started' });
      else if (ev.oldState === 'speaking') emit({ t: Date.now(), type: 'agent_stopped' });
    });
    session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
      const item = ev.item;
      if (item.type !== 'message' || (item.role !== 'user' && item.role !== 'assistant')) return;
      const text = item.textContent?.trim();
      if (text) emit({ t: Date.now(), type: 'turn', speaker: item.role === 'user' ? 'other' : 'agent', text: text.slice(0, 2000) });
    });
    room.on('participantDisconnected', (p) => {
      if (p.identity === CALLEE_IDENTITY) {
        void hangUp('other');
        ctx.shutdown('phone leg gone');
      }
    });

    console.log(`[spike] voice model: ${session.llm && 'model' in session.llm ? String(session.llm.model) : 'unknown'}`);
    await session.start({ agent: new voice.Agent({ instructions: instructionsFor(brief), tools }), room });

    emit({ t: Date.now(), type: 'dialing' });
    try {
      await sip.createSipParticipant(env.LIVEKIT_SIP_TRUNK_ID, to, roomName, {
        participantIdentity: CALLEE_IDENTITY,
        participantName: 'phone',
        waitUntilAnswered: true,
        ringingTimeout: 45,
        maxCallDuration: brief.maxMinutes * 60,
        krispEnabled: true,
      });
      emit({ t: Date.now(), type: 'answered' });
    } catch (err) {
      // A SIP status (486 busy, 480 / 408 no answer, ...) when the SDK gives one; never the provider's message text.
      const status = (err as { metadata?: Record<string, string> }).metadata?.['sip_status_code'];
      emit({ t: Date.now(), type: 'failed', code: status ?? 'error' });
      await sleep(1000);
      ctx.shutdown('dial failed');
    }
  },
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  cli.runApp(new ServerOptions({ agent: fileURLToPath(import.meta.url), agentName: AGENT_NAME }));
}
