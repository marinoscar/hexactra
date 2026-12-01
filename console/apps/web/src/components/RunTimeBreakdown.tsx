// Where a run's time went (E58.27, #1278): the model thinking, the browser and tools, the site, the owner, and the rest, as totals and one
// bar, and the slowest model the run used with its seconds per call. The owner sees at a glance that a still browser was waiting, not stuck.
import { Box, Paper, Stack, Typography } from '@mui/material';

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

export function RunTimeBreakdown({ timing, live }: { timing: RunTiming | null | undefined; live: boolean }) {
  if (!timing || timing.totalMs <= 0) return null;
  const parts = timingParts(timing);
  const sum = parts.reduce((a, b) => a + b.ms, 0) || 1;
  const slowest = slowestText(timing);
  return (
    <Paper variant="outlined" sx={{ p: 2, my: 2 }} component="section" aria-labelledby="run-time-heading">
      <Typography id="run-time-heading" variant="subtitle1" sx={{ fontWeight: 600 }}>
        Where the time went{live ? ' so far' : ''}: {durationWords(timing.totalMs / 1000)}
      </Typography>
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
