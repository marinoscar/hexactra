// Listen in (E64.13, #1516; epic E64 #1503): the owner hears a live call in the browser, without being heard and without the other party
// noticing. One small control: "Listen in" asks the API for a listen-only access (`POST /api/runs/{id}/calls/{callId}/listen`, valid 2
// minutes to connect), connects with it (`listenConnector.ts`) and plays the call; "Stop listening" leaves. No microphone permission
// is ever asked. Listening records nothing; it ends by itself when the call ends or when the owner joins it (the call is his then).
//
// The live call controls on the run page (E64.18, #1521) place it, with `available` = the `listen` of
// `GET /api/runs/{id}/calls/{callId}/live`. When Listen in is not offered (the call engine cannot, the call is not live, the owner joined),
// it renders nothing: the UI shows no control.
import { useCallback, useEffect, useRef, useState } from 'react';
import HeadphonesOutlinedIcon from '@mui/icons-material/HeadphonesOutlined';
import StopCircleOutlinedIcon from '@mui/icons-material/StopCircleOutlined';
import VolumeUpOutlinedIcon from '@mui/icons-material/VolumeUpOutlined';
import { Box, Button, Stack, Typography } from '@mui/material';
import { isPlatformApiError, usePlatformHost } from '@marinoscar/platform-web/core';

import { connectListener, type ListenAccess, type ListenConnector, type ListenSession } from './listenConnector';

export type ListenPhase = 'idle' | 'connecting' | 'listening' | 'ended' | 'error';

/** What the owner reads when Listen in could not start, by the API's code. */
export const LISTEN_ERRORS: Record<string, string> = {
  CALL_NOT_LIVE: 'The call has ended.',
  CALL_LISTEN_UNAVAILABLE: 'Listen in is not available for this call.',
  CALL_NOT_FOUND: 'This call was not found.',
  RUN_NOT_FOUND: 'This call was not found.',
};
const CONNECT_FAILED = 'Could not connect to the call. Try again.';

export function listenPath(runId: string, callId: string): string {
  return `/runs/${runId}/calls/${callId}/listen`;
}

export interface ListenInProps {
  runId: string;
  callId: string;
  /** Listen in is offered now: the `listen` of `GET /api/runs/{id}/calls/{callId}/live`. False renders nothing. */
  available: boolean;
  /** The listening state changed (the live call panel may show it). */
  onPhaseChange?: (phase: ListenPhase) => void;
  /** Tests only: the connector (the real one loads `livekit-client`). */
  connector?: ListenConnector;
}

/** The Listen in control and its player. */
export function ListenIn({ runId, callId, available, onPhaseChange, connector = connectListener }: ListenInProps) {
  const { api } = usePlatformHost();
  const [phase, setPhaseState] = useState<ListenPhase>('idle');
  const [error, setError] = useState<string | null>(null);
  const [blocked, setBlocked] = useState(false);
  const session = useRef<ListenSession | null>(null);
  const sink = useRef<HTMLDivElement | null>(null);
  const mounted = useRef(true);
  const onPhase = useRef(onPhaseChange);
  onPhase.current = onPhaseChange;

  const setPhase = useCallback((p: ListenPhase) => {
    if (!mounted.current) return;
    setPhaseState(p);
    onPhase.current?.(p);
  }, []);

  const stop = useCallback(async () => {
    const s = session.current;
    session.current = null;
    await s?.stop().catch(() => undefined);
  }, []);

  // Leaving the page (or the call no longer offering Listen in) leaves the call's room.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      void stop();
    };
  }, [stop]);
  useEffect(() => {
    if (!available && session.current) {
      void stop();
      setPhase('ended');
    }
  }, [available, stop, setPhase]);

  const start = async () => {
    setError(null);
    setBlocked(false);
    setPhase('connecting');
    let access: ListenAccess;
    try {
      access = await api.post<ListenAccess>(listenPath(runId, callId), {});
    } catch (e) {
      setError((isPlatformApiError(e) && e.code && LISTEN_ERRORS[e.code]) || CONNECT_FAILED);
      setPhase('error');
      return;
    }
    try {
      const s = await connector(access, sink.current ?? document.body, {
        onEnded: () => {
          session.current = null;
          setPhase('ended');
        },
        onBlocked: (b) => mounted.current && setBlocked(b),
      });
      if (!mounted.current) {
        void s.stop();
        return;
      }
      session.current = s;
      setPhase('listening');
    } catch {
      setError(CONNECT_FAILED);
      setPhase('error');
    }
  };

  const leave = async () => {
    await stop();
    setPhase('idle');
  };

  if (!available && phase !== 'listening' && phase !== 'ended') return null;

  return (
    <Box data-testid="listen-in" sx={{ minWidth: 0 }}>
      <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap', alignItems: 'center' }}>
        {phase === 'listening' ? (
          <Button size="small" variant="outlined" startIcon={<StopCircleOutlinedIcon />} onClick={() => void leave()} aria-label="Stop listening to the call">
            Stop listening
          </Button>
        ) : available ? (
          <Button size="small" variant="outlined" startIcon={<HeadphonesOutlinedIcon />} disabled={phase === 'connecting'} onClick={() => void start()} aria-label="Listen in to the call">
            {phase === 'connecting' ? 'Connecting…' : 'Listen in'}
          </Button>
        ) : null}
        {phase === 'listening' && blocked ? (
          <Button size="small" startIcon={<VolumeUpOutlinedIcon />} onClick={() => void session.current?.resume().then(() => setBlocked(false)).catch(() => undefined)}>
            Play audio
          </Button>
        ) : null}
        <Typography variant="body2" color={phase === 'error' ? 'error' : 'text.secondary'} role="status" aria-live="polite" sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
          {phase === 'listening' ? 'Listening. The other party cannot hear you.' : phase === 'ended' ? 'Listening ended.' : phase === 'error' ? error : ''}
        </Typography>
      </Stack>
      {/* The call's audio elements go here; nothing visible. */}
      <div ref={sink} hidden data-testid="listen-in-audio" />
    </Box>
  );
}
