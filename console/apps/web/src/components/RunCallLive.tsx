// The live call on the run page (E64.18, #1521; epic E64 #1503): inside the call's card while the call lasts. The status line (where the
// call is, how long, the cost so far, and the hold timer), the call transcript as it is spoken (new turns within 2 seconds; the view
// follows the newest turn unless the owner scrolled up), and the controls: Hang up (the run's Stop, asked once), Join (when a transfer
// number is set and the engine can transfer), Listen in (when the engine offers it). A control the engine cannot do is not shown. On a
// phone, Hang up and Join are in the run's bar above the bottom bar (`RunDetailPage`), so the card keeps only Listen in.
import { useEffect, useRef, useState } from 'react';
import { Link as RouterLink } from 'react-router-dom';
import CallEndOutlinedIcon from '@mui/icons-material/CallEndOutlined';
import PhoneForwardedOutlinedIcon from '@mui/icons-material/PhoneForwardedOutlined';
import PhoneInTalkOutlinedIcon from '@mui/icons-material/PhoneInTalkOutlined';
import { Alert, Box, Button, Chip, Link, Stack, Typography } from '@mui/material';

import { ErrorBanner, formatCost } from '../ui';
import { ListenIn } from './ListenIn';
import { JOIN_PHASE_TEXT, LIVE_STATUS_TEXT, PAUSE_DURING_CALL, PHONE_SETTINGS_PATH, useLiveTurns, type LiveCallControls } from './liveCall';
import { SPEAKER_LABEL, turnOffset, type RunCallView } from './runCalls';

/** "0:07", "12:40", "1:02:03". */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const pad = (n: number) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

/** A clock that ticks every second while `on`. */
function useTick(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

/** What the page gives the live panel: the controls and the run's Stop. Absent: the panel shows the call and no control. */
export interface LiveCallPanelControls {
  controls: LiveCallControls;
  /** Hang up: asks once, then the run's Stop. Absent for a viewer who cannot stop the run. */
  onHangUp?: () => void;
  stopping?: boolean;
  /** A phone or tablet: Hang up and Join are in the run's bar instead. */
  compact?: boolean;
}

/** The status line: where the call is, for how long, what it cost so far; on hold, for how long. */
function StatusLine({ call, joined }: { call: RunCallView; joined: boolean }) {
  const now = useTick(true);
  const holdSince = useRef<number | null>(null);
  if (call.status === 'on_hold') holdSince.current ??= now;
  else holdSince.current = null;
  const elapsed = (now - Date.parse(call.startedAt)) / 1000;
  const cost = formatCost(call.costUsd, call.costKnown);
  const word = joined ? "You're on the call" : LIVE_STATUS_TEXT[call.status] ?? call.status;
  const hold = call.status === 'on_hold' && holdSince.current !== null ? ` ${clock((now - holdSince.current) / 1000)}` : '';
  return (
    <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 0.5, mt: 0.5 }}>
      <Chip size="small" color="info" icon={<PhoneInTalkOutlinedIcon />} label={`${word}${hold}`} data-testid="live-call-status" data-status={call.status} />
      <Typography variant="body2" color="text.secondary" sx={{ fontVariantNumeric: 'tabular-nums' }} data-testid="live-call-times">
        {Number.isFinite(elapsed) ? clock(elapsed) : ''}
        {cost ? ` · ${cost} so far` : ''}
      </Typography>
      {/* Read out only when the status changes, not every second. */}
      <Box component="span" role="status" aria-live="polite" sx={{ position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap' }}>
        {word}
      </Box>
    </Stack>
  );
}

/** The call transcript as it is spoken; follows the newest turn unless the owner scrolled up. */
function LiveTranscript({ runId, call }: { runId: string; call: RunCallView }) {
  const { turns, trimmed, error } = useLiveTurns(runId, call.id, true);
  const box = useRef<HTMLDivElement | null>(null);
  const follow = useRef(true);
  const count = turns.length;
  useEffect(() => {
    const el = box.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [count]);
  const onScroll = () => {
    const el = box.current;
    if (el) follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
  };
  return (
    <>
      <Typography variant="subtitle2" component="h4" sx={{ mt: 2, mb: 0.5 }}>
        Live transcript
      </Typography>
      {trimmed && (
        <Typography variant="caption" color="text.secondary" component="p">
          Only the newest turns are shown while the call lasts; the whole transcript is here once it ends.
        </Typography>
      )}
      <Box
        ref={box}
        onScroll={onScroll}
        role="log"
        aria-live="polite"
        aria-label={`Live transcript of the call to ${call.toMasked}`}
        tabIndex={0}
        data-testid="live-call-transcript"
        sx={{ maxHeight: 320, overflowY: 'auto', border: 1, borderColor: 'divider', borderRadius: 1, px: 1.5, py: 0.5, minWidth: 0 }}
      >
        {count === 0 ? (
          <Typography variant="body2" color="text.secondary" sx={{ py: 1 }}>
            Nothing has been said yet.
          </Typography>
        ) : (
          <Box component="ol" sx={{ m: 0, p: 0 }}>
            {turns.map((t) =>
              t.speaker === 'system' ? (
                <Box key={t.seq} component="li" data-testid="live-call-turn" data-speaker="system" sx={{ listStyle: 'none', py: 0.75 }}>
                  <Typography variant="caption" color="info.main">
                    {t.text}
                  </Typography>
                </Box>
              ) : (
                <Box key={t.seq} component="li" data-testid="live-call-turn" data-speaker={t.speaker} sx={{ listStyle: 'none', py: 0.75, minWidth: 0 }}>
                  <Stack direction="row" spacing={1} sx={{ alignItems: 'baseline' }}>
                    <Typography variant="caption" sx={{ fontWeight: 600, color: t.speaker === 'agent' ? 'primary.main' : 'text.primary' }}>
                      {SPEAKER_LABEL[t.speaker] ?? t.speaker}
                    </Typography>
                    <Typography variant="caption" color="text.secondary" sx={{ fontVariantNumeric: 'tabular-nums' }}>
                      {turnOffset(call.startedAt, t.at)}
                    </Typography>
                  </Stack>
                  <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                    {t.text}
                  </Typography>
                </Box>
              ),
            )}
          </Box>
        )}
      </Box>
      {error && <ErrorBanner error="Could not read the newest turns. Trying again." />}
    </>
  );
}

/** The live part of a call's card. */
export function LiveCallPanel({ runId, call, live }: { runId: string; call: RunCallView; live?: LiveCallPanelControls | null }) {
  const c = live && live.controls.callId === call.id ? live.controls : null;
  const phase = c?.phase ?? (call.joinedByOwner ? 'joined' : 'none');
  const joined = phase === 'joined';
  const showButtons = Boolean(live && !live.compact);
  return (
    <Box data-testid="live-call" sx={{ minWidth: 0 }}>
      <StatusLine call={call} joined={joined} />
      {phase !== 'none' && (
        <Alert severity={phase === 'no_answer' ? 'warning' : 'info'} sx={{ mt: 1.5 }} data-testid="live-call-join-phase" data-phase={phase}>
          {JOIN_PHASE_TEXT[phase]}
        </Alert>
      )}
      {c && (c.state || (showButtons && live?.onHangUp)) && (
        <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap', alignItems: 'center', mt: 1.5 }} data-testid="live-call-controls">
          {showButtons && live?.onHangUp && (
            <Button color="error" variant="contained" startIcon={<CallEndOutlinedIcon />} disabled={live.stopping} onClick={live.onHangUp} aria-label="Hang up: end the call and stop the run" sx={{ minHeight: 44 }}>
              {live.stopping ? 'Hanging up…' : 'Hang up'}
            </Button>
          )}
          {showButtons && c.joinShown && (
            <Button variant="outlined" startIcon={<PhoneForwardedOutlinedIcon />} onClick={() => void c.join()} aria-label="Join the call: we call your phone and connect you" sx={{ minHeight: 44 }}>
              Join the call
            </Button>
          )}
          <ListenIn runId={runId} callId={call.id} available={Boolean(c.state?.listen)} />
        </Stack>
      )}
      {c?.joinError && <ErrorBanner error={c.joinError} />}
      {c?.noTransferNumber && !joined && (
        <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }} data-testid="live-call-no-transfer">
          To join calls, add the number to call you at in{' '}
          <Link component={RouterLink} to={PHONE_SETTINGS_PATH}>
            Settings → Phone
          </Link>
          .
        </Typography>
      )}
      {c && live?.onHangUp && (
        <Typography variant="caption" color="text.secondary" component="p" sx={{ mt: 1 }} data-testid="live-call-pause-note">
          {PAUSE_DURING_CALL}
        </Typography>
      )}
      <LiveTranscript runId={runId} call={call} />
    </Box>
  );
}
