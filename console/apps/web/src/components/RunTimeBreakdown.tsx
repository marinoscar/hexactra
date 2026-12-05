// Where a run's time went (E58.27, #1278): the model thinking, the browser and tools, the site, the owner, and the rest, as totals and one
// bar, and the slowest model the run used with its seconds per call. The owner sees at a glance that a still browser was waiting, not stuck.
// Live (#1355): the stream refreshes it every 10 s; between refreshes the total ticks, and before the first measure a "Measuring…" card
// shows, so a working run never looks stuck.
import { Box, LinearProgress, Paper, Stack, Typography } from '@mui/material';
import { useEffect, useState } from 'react';

import { durationWords } from './taskDetail';
import type { RunTiming } from '../types/runs';

const TIER_WORDS: Record<string, string> = { fast: 'Fast', standard: 'Standard', frontier: 'Frontier' };

/** The parts in the order the bar draws them, with their words and colours. */
export function timingParts(t: RunTiming): { key: string; label: string; ms: number; color: string }[] {
  const p = t.parts;
  return [
    { key: 'model', label: 'Model thinking', ms: p.modelMs ?? 0, color: 'primary.main' },
    { key: 'tools', label: 'Browser and tools', ms: p.toolsMs, color: 'success.main' },
    { key: 'site', label: 'Waiting for the site', ms: p.siteMs, color: 'warning.main' },
    { key: 'owner', label: 'Waiting for you', ms: p.ownerMs, color: 'secondary.main' },
    { key: 'other', label: 'Other', ms: p.otherMs, color: 'grey.500' },
  ];
}

/** "Standard tier (openai:gpt-6-luna): 2.2 s per call over 45 calls". */
export function slowestText(t: RunTiming): string | null {
  const s = t.slowest;
  if (!s) return null;
  const tiers = s.tiers.length ? `${s.tiers.map((x) => TIER_WORDS[x] ?? x).join(' and ')} tier (${s.model})` : s.model;
  return `Slowest model: ${tiers}, ${(s.avgMs / 1000).toFixed(1)} s per call over ${s.calls} ${s.calls === 1 ? 'call' : 'calls'}${s.slow ? '. Runs on this model feel slow: choose a faster model for this tier in the policy.' : '.'}`;
}

/** How often the stream refreshes a live run's timing (the API's `TIMING_MS`). */
export const LIVE_TIMING_SECONDS = 10;

/** A small pulsing dot and "Live": the panel is updating on its own. The pulse stops for reduced motion. */
export function LiveMark({ text = 'Live' }: { text?: string }) {
  return (
    <Box component="span" data-testid="live-mark" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75, color: 'text.secondary', typography: 'caption', whiteSpace: 'nowrap' }}>
      <Box
        component="span"
        aria-hidden
        sx={{
          width: 8,
          height: 8,
          borderRadius: '50%',
          bgcolor: 'success.main',
          '@keyframes hxLivePulse': { '0%': { boxShadow: '0 0 0 0 rgba(76,175,80,0.6)' }, '70%': { boxShadow: '0 0 0 6px rgba(76,175,80,0)' }, '100%': { boxShadow: '0 0 0 0 rgba(76,175,80,0)' } },
          animation: 'hxLivePulse 1.6s ease-out infinite',
          '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
        }}
      />
      {text}
    </Box>
  );
}

/** The seconds since `timing` arrived, ticking every second while `live`, so the total moves between refreshes. */
function useSinceArrival(timing: RunTiming | null | undefined, live: boolean): number {
  const [arrived, setArrived] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = Date.now();
    setArrived(t);
    setNow(t);
  }, [timing]);
  useEffect(() => {
    if (!live) return;
    const h = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(h);
  }, [live]);
  return live ? Math.max(0, now - arrived) : 0;
}

export function RunTimeBreakdown({ timing, live }: { timing: RunTiming | null | undefined; live: boolean }) {
  const since = useSinceArrival(timing, live);
  if (live && (!timing || timing.totalMs <= 0)) {
    return (
      <Paper variant="outlined" sx={{ p: 2, my: 2 }} component="section" aria-labelledby="run-time-heading" aria-busy="true" data-testid="time-measuring">
        <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 1 }}>
          <Typography id="run-time-heading" variant="subtitle1" sx={{ fontWeight: 600 }}>
            Where the time is going: measuring…
          </Typography>
          <LiveMark />
        </Stack>
        <LinearProgress aria-label="Measuring where the time is going" sx={{ my: 1.5, height: 12, borderRadius: 1 }} />
        <Typography variant="body2" color="text.secondary">
          The first measure arrives within {LIVE_TIMING_SECONDS} seconds, then every {LIVE_TIMING_SECONDS} seconds while the run works.
        </Typography>
      </Paper>
    );
  }
  if (!timing || timing.totalMs <= 0) return null;
  const parts = timingParts(timing);
  const sum = parts.reduce((a, b) => a + b.ms, 0) || 1;
  const slowest = slowestText(timing);
  return (
    <Paper variant="outlined" sx={{ p: 2, my: 2 }} component="section" aria-labelledby="run-time-heading">
      <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 1, flexWrap: 'wrap' }}>
        <Typography id="run-time-heading" variant="subtitle1" sx={{ fontWeight: 600 }} data-testid="time-total">
          Where the time went{live ? ' so far' : ''}: {durationWords(Math.round((timing.totalMs + since) / 1000))}
        </Typography>
        {live && <LiveMark text={`Live · updates every ${LIVE_TIMING_SECONDS} s`} />}
      </Stack>
      <Box aria-hidden sx={{ display: 'flex', height: 12, borderRadius: 1, overflow: 'hidden', my: 1.5, bgcolor: 'action.hover' }}>
        {parts.map((p) => (p.ms > 0 ? <Box key={p.key} data-testid={`time-bar-${p.key}`} sx={{ width: `${(p.ms / sum) * 100}%`, bgcolor: p.color }} /> : null))}
      </Box>
      <Box component="ul" sx={{ listStyle: 'none', m: 0, p: 0, display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' }, gap: 0.5 }}>
        {parts.map((p) => (
          <Stack key={p.key} component="li" direction="row" spacing={1} sx={{ alignItems: 'center', minWidth: 0 }} data-testid={`time-${p.key}`}>
            <Box aria-hidden sx={{ width: 10, height: 10, borderRadius: '2px', bgcolor: p.color, flexShrink: 0 }} />
            <Typography variant="body2" sx={{ minWidth: 0 }}>
              {p.label}: {p.key === 'model' && timing.parts.modelMs === null ? 'not measured' : `${durationWords(p.ms / 1000)} (${Math.round((p.ms / sum) * 100)} %)`}
            </Typography>
          </Stack>
        ))}
      </Box>
      {slowest && (
        <Typography variant="body2" color={timing.slowest?.slow ? 'warning.main' : 'text.secondary'} sx={{ mt: 1 }} data-testid="time-slowest">
          {slowest}
        </Typography>
      )}
    </Paper>
  );
}
