// The play control of a recorded call in its Call card (E64.19, #1522; console docs/recordings.md, "Call audio"). Shown only for a call
// the owner chose to record. The audio is NOT masked: it is fetched only when the owner presses Play, through a 15-minute signed link
// (`GET /api/runs/{id}/calls/{callId}/recording`), and never kept by the page.
import { useState } from 'react';
import { Alert, Box, Button, Typography } from '@mui/material';
import PlayArrowOutlinedIcon from '@mui/icons-material/PlayArrowOutlined';
import { isPlatformApiError, usePlatformHost } from '@marinoscar/platform-web/core';

/** `GET /api/runs/{id}/calls/{callId}/recording`. */
export interface CallRecordingView {
  status: 'recording' | 'processing' | 'ready' | 'failed';
  durationMs: number;
  note: string | null;
  expiresAt: string | null;
  url: string | null;
}

/** Why a recording holds nothing (or ended early), in the owner's words. */
export const RECORDING_NOTE_TEXT: Record<string, string> = {
  announcement_failed: 'The call could not say that it was recorded, so nothing was recorded.',
  not_available: 'The call could not be recorded.',
  recorder_error: 'The recording stopped because of an error. The call went on.',
  upload_failed: 'Part of the recording could not be saved. The call went on.',
  max_length: 'The recording stopped at the longest length allowed. The call went on.',
  joined: 'The recording stopped when you joined the call.',
  worker_lost: 'The recording ended early.',
  empty: 'Nothing was recorded.',
};

export function CallRecordingPlayer({ runId, callId }: { runId: string; callId: string }) {
  const { api } = usePlatformHost();
  const [view, setView] = useState<CallRecordingView | null>(null);
  const [state, setState] = useState<'idle' | 'loading' | 'missing' | 'error'>('idle');

  const open = async () => {
    setState('loading');
    try {
      setView(await api.get<CallRecordingView>(`/runs/${runId}/calls/${callId}/recording`));
      setState('idle');
    } catch (e) {
      setState(isPlatformApiError(e) && e.status === 404 ? 'missing' : 'error');
    }
  };

  const note = view?.note ? (RECORDING_NOTE_TEXT[view.note] ?? null) : null;
  return (
    <Box sx={{ mt: 1.5 }} data-testid="call-recording">
      {!view && state !== 'missing' && (
        <Button size="small" variant="outlined" startIcon={<PlayArrowOutlinedIcon />} onClick={() => void open()} disabled={state === 'loading'}>
          Play recording
        </Button>
      )}
      {state === 'missing' && <Typography variant="body2" color="text.secondary">No recording of this call is kept.</Typography>}
      {state === 'error' && <Alert severity="error" sx={{ mt: 1 }}>Could not load the recording.</Alert>}
      {view?.status === 'ready' && view.url && <Box component="audio" controls src={view.url} preload="metadata" aria-label="Recording of the call" sx={{ width: '100%', maxWidth: 480, display: 'block' }} />}
      {view && (view.status === 'recording' || view.status === 'processing') && (
        <Typography variant="body2" color="text.secondary">The recording is being saved. Try again in a moment.</Typography>
      )}
      {view?.status === 'failed' && !note && <Typography variant="body2" color="text.secondary">Nothing was recorded.</Typography>}
      {note && (
        <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }} data-testid="call-recording-note">
          {note}
        </Typography>
      )}
      {view && (
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.5 }}>
          Not masked. Only you can play it.{view.expiresAt ? ` Deleted on ${new Date(view.expiresAt).toLocaleDateString()}.` : ''}
        </Typography>
      )}
    </Box>
  );
}
