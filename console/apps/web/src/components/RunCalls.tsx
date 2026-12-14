// "Phone calls" on the run page (E64.17, #1520; epic E64, #1503): one card per call the run placed, after the call. Its masked number,
// language, outcome, talk and hold time and cost; the summary and what the agent reported; the call transcript, collapsed when long,
// with the point where the owner joined. Nothing for a run without a call. The live view and its buttons are E64.18; the audio E64.19.
import { useEffect, useRef, useState, type ElementType } from 'react';
import BlockIcon from '@mui/icons-material/Block';
import CheckCircleOutlineIcon from '@mui/icons-material/CheckCircleOutlined';
import ErrorOutlineIcon from '@mui/icons-material/ErrorOutlined';
import HelpOutlineIcon from '@mui/icons-material/HelpOutlineOutlined';
import PhoneDisabledOutlinedIcon from '@mui/icons-material/PhoneDisabledOutlined';
import PhoneForwardedOutlinedIcon from '@mui/icons-material/PhoneForwardedOutlined';
import PhoneInTalkOutlinedIcon from '@mui/icons-material/PhoneInTalkOutlined';
import PhoneMissedOutlinedIcon from '@mui/icons-material/PhoneMissedOutlined';
import VoicemailOutlinedIcon from '@mui/icons-material/VoicemailOutlined';
import { Alert, Box, Button, Chip, Divider, Paper, Stack, Typography } from '@mui/material';

import { CallRecordingPlayer } from './CallRecordingPlayer';
import { ErrorBanner, formatCost, formatDateTime, type StatusColor } from '../ui';
import { LiveCallPanel, type LiveCallPanelControls } from './RunCallLive';
import {
  OUTCOME_LABEL,
  OUTCOME_TEXT,
  SPEAKER_LABEL,
  STATUS_LABEL,
  callAnchor,
  formatCallSeconds,
  isCallLive,
  languageLabel,
  turnOffset,
  useCallTurns,
  type CallOutcome,
  type RunCallTurn,
  type RunCallView,
} from './runCalls';

/** How many turns a long call transcript shows before "Show all". */
export const TRANSCRIPT_PREVIEW = 6;

/** Each outcome's chip colour and icon, so colour is never the only signal (as the run status chip). */
export const OUTCOME_CHIP: Record<CallOutcome, { color: StatusColor; Icon: ElementType }> = {
  completed: { color: 'success', Icon: CheckCircleOutlineIcon },
  no_answer: { color: 'default', Icon: PhoneMissedOutlinedIcon },
  busy: { color: 'warning', Icon: PhoneDisabledOutlinedIcon },
  voicemail: { color: 'info', Icon: VoicemailOutlinedIcon },
  failed: { color: 'error', Icon: ErrorOutlineIcon },
  transferred: { color: 'info', Icon: PhoneForwardedOutlinedIcon },
  stopped: { color: 'default', Icon: BlockIcon },
  unknown: { color: 'warning', Icon: HelpOutlineIcon },
};

/** A call's outcome chip; a call not over yet reads as where it is. */
export function CallOutcomeChip({ call }: { call: Pick<RunCallView, 'outcome' | 'status'> }) {
  if (!call.outcome) return <Chip size="small" color="info" variant="outlined" icon={<PhoneInTalkOutlinedIcon />} label={STATUS_LABEL[call.status] ?? call.status} data-testid="call-outcome" data-outcome="" />;
  const { color, Icon } = OUTCOME_CHIP[call.outcome] ?? OUTCOME_CHIP.unknown;
  return <Chip size="small" color={color} variant="outlined" icon={<Icon />} label={OUTCOME_LABEL[call.outcome] ?? call.outcome} data-testid="call-outcome" data-outcome={call.outcome} />;
}

/** The line that marks where the owner joined (a `system` turn, or the end of a transcript the owner joined). */
function JoinedLine({ text }: { text: string }) {
  return (
    <Box component="li" role="separator" aria-label={text} data-testid="call-joined" sx={{ listStyle: 'none', py: 1 }}>
      <Divider textAlign="center" sx={{ '&::before, &::after': { borderColor: 'info.main' } }}>
        <Typography variant="caption" color="info.main" sx={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
          {text}
        </Typography>
      </Divider>
    </Box>
  );
}

const JOINED_TEXT = 'You joined the call here. What was said after this point is not kept.';

function Turn({ turn, startedAt }: { turn: RunCallTurn; startedAt: string }) {
  if (turn.speaker === 'system') return <JoinedLine text={turn.text || JOINED_TEXT} />;
  const own = turn.speaker === 'agent';
  return (
    <Box component="li" data-testid="call-turn" data-speaker={turn.speaker} sx={{ listStyle: 'none', py: 0.75, minWidth: 0 }}>
      <Stack direction="row" spacing={1} sx={{ alignItems: 'baseline' }}>
        <Typography variant="caption" sx={{ fontWeight: 600, color: own ? 'primary.main' : turn.speaker === 'owner' ? 'info.main' : 'text.primary' }}>
          {SPEAKER_LABEL[turn.speaker] ?? turn.speaker}
        </Typography>
        <Typography variant="caption" color="text.secondary" sx={{ fontVariantNumeric: 'tabular-nums' }}>
          {turnOffset(startedAt, turn.at)}
        </Typography>
      </Stack>
      <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
        {turn.text}
      </Typography>
    </Box>
  );
}

/** The call transcript: in order, the first few turns of a long one until "Show all". */
function CallTranscript({ runId, call }: { runId: string; call: RunCallView }) {
  const { turns, hasMore, loading, error, more, retry } = useCallTurns(runId, call);
  const [open, setOpen] = useState(false);
  const heading = (
    <Typography variant="subtitle2" component="h4" sx={{ mt: 2, mb: 0.5 }}>
      Transcript
    </Typography>
  );
  if (call.turnCount === 0) {
    return (
      <>
        {heading}
        <Typography variant="body2" color="text.secondary" data-testid="call-no-transcript">
          {call.joinedByOwner ? JOINED_TEXT : 'Nothing was said on this call, so there is no transcript.'}
        </Typography>
      </>
    );
  }
  if (error && turns.length === 0) {
    return (
      <>
        {heading}
        <ErrorBanner error="Could not load the transcript of this call." onRetry={retry} />
      </>
    );
  }
  const long = call.turnCount > TRANSCRIPT_PREVIEW;
  const shown = long && !open ? turns.slice(0, TRANSCRIPT_PREVIEW) : turns;
  const hasJoinMark = turns.some((t) => t.speaker === 'system');
  const atEnd = !hasMore && shown.length === turns.length;
  return (
    <>
      {heading}
      {loading && turns.length === 0 ? (
        <Typography variant="body2" color="text.secondary">
          Loading the transcript…
        </Typography>
      ) : (
        <Box component="ol" aria-label={`Transcript of the call to ${call.toMasked}`} data-testid="call-transcript" sx={{ m: 0, p: 0, minWidth: 0 }}>
          {shown.map((t) => (
            <Turn key={t.seq} turn={t} startedAt={call.startedAt} />
          ))}
          {call.joinedByOwner && !hasJoinMark && atEnd && <JoinedLine text={JOINED_TEXT} />}
        </Box>
      )}
      {error && turns.length > 0 && <ErrorBanner error="Could not load the rest of the transcript." onRetry={retry} />}
      <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap', mt: 0.5 }}>
        {long && (
          <Button size="small" onClick={() => setOpen((o) => !o)} aria-expanded={open} sx={{ minHeight: 44 }}>
            {open ? 'Show fewer' : `Show all ${call.turnCount} turns`}
          </Button>
        )}
        {(open || !long) && hasMore && (
          <Button size="small" onClick={more} disabled={loading} sx={{ minHeight: 44 }}>
            {loading ? 'Loading…' : 'Load more turns'}
          </Button>
        )}
      </Stack>
    </>
  );
}

/** One call's card, at `#call-<id>`. While the call lasts it is the live view (E64.18, `RunCallLive.tsx`). */
export function RunCallCard({ runId, call, live }: { runId: string; call: RunCallView; live?: LiveCallPanelControls | null }) {
  const facts = Object.entries(call.reported ?? {});
  const cost = formatCost(call.costUsd, call.costKnown);
  const times = [`Talk ${formatCallSeconds(call.talkSeconds)}`, call.holdSeconds > 0 ? `on hold ${formatCallSeconds(call.holdSeconds)}` : null, cost].filter(Boolean).join(' · ');
  const titleId = `${callAnchor(call.id)}-title`;
  return (
    <Paper id={callAnchor(call.id)} variant="outlined" component="article" aria-labelledby={titleId} data-testid="run-call" data-call={call.id} sx={{ p: 2, mt: 1.5, scrollMarginTop: 80, minWidth: 0 }}>
      <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 0.5 }}>
        <Typography variant="subtitle1" component="h3" id={titleId} sx={{ mr: 'auto', overflowWrap: 'anywhere' }}>
          Call to {call.toMasked}
        </Typography>
        <Chip size="small" variant="outlined" label={languageLabel(call.language)} data-testid="call-language" />
        {/* A call under way shows where it is in its status line instead (E64.18). */}
        {!isCallLive(call) && <CallOutcomeChip call={call} />}
      </Stack>
      {isCallLive(call) ? (
        <LiveCallPanel runId={runId} call={call} live={live} />
      ) : (
      <>
      <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5, fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }} data-testid="call-times">
        {formatDateTime(call.startedAt)} · {times}
      </Typography>
      {call.outcome === 'unknown' ? (
        <Alert severity="warning" sx={{ mt: 1.5 }} data-testid="call-outcome-text">
          {OUTCOME_TEXT.unknown}
        </Alert>
      ) : call.outcome ? (
        <Typography variant="body2" sx={{ mt: 1 }} data-testid="call-outcome-text">
          {OUTCOME_TEXT[call.outcome]}
        </Typography>
      ) : null}
      {call.summary && (
        <Typography variant="body2" sx={{ mt: 1, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }} data-testid="call-summary">
          {call.summary}
        </Typography>
      )}
      {facts.length > 0 && (
        <Box component="dl" data-testid="call-reported" sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: 'minmax(0, max-content) minmax(0, 1fr)' }, columnGap: 2, rowGap: { xs: 0, sm: 0.5 }, mt: 1.5, mb: 0 }}>
          {facts.map(([k, v]) => (
            <Box key={k} sx={{ display: 'contents' }}>
              <Typography component="dt" variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere', mt: { xs: 0.5, sm: 0 } }}>
                {k}
              </Typography>
              <Typography component="dd" variant="body2" sx={{ m: 0, fontWeight: 500, overflowWrap: 'anywhere' }}>
                {v}
              </Typography>
            </Box>
          ))}
        </Box>
      )}
      {call.recorded && <CallRecordingPlayer runId={runId} callId={call.id} />}
      <CallTranscript runId={runId} call={call} />
      </>
      )}
    </Paper>
  );
}

export interface RunCallsProps {
  runId: string;
  calls: RunCallView[];
  /** The calls could not be read. */
  error?: string | null;
  onRetry?: () => void;
  /** The live call's controls (E64.18): the page's Join state, Listen in and the run's Stop as Hang up. */
  live?: LiveCallPanelControls | null;
}

/**
 * The run's calls, oldest first. Nothing at all for a run without a call. Opened at `/runs/:id#call-<id>` (the timeline's link), the page
 * brings that card into view once.
 */
export function RunCalls({ runId, calls, error = null, onRetry, live = null }: RunCallsProps) {
  const scrolled = useRef(false);
  const count = calls.length;
  useEffect(() => {
    if (!count || scrolled.current || !window.location.hash.startsWith('#call-')) return;
    scrolled.current = true;
    document.getElementById(window.location.hash.slice(1))?.scrollIntoView?.({ block: 'start' });
  }, [count]);
  if (!count && !error) return null;
  return (
    <Box component="section" aria-labelledby={`calls-${runId}`} data-testid="run-calls" sx={{ my: 2, minWidth: 0 }}>
      <Typography variant="subtitle1" component="h2" id={`calls-${runId}`}>
        {count === 1 ? 'Phone call' : 'Phone calls'}
      </Typography>
      <ErrorBanner error={error} onRetry={onRetry} />
      {calls.map((c) => (
        <RunCallCard key={c.id} runId={runId} call={c} live={live} />
      ))}
    </Box>
  );
}
