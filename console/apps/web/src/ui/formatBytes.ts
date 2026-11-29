const UNITS = ['KB', 'MB', 'GB', 'TB'] as const;

/**
 * A size in bytes as a person reads it: `0 B`, `812 B`, `3.4 MB`, `5 GB`. Binary units (1 MB is 1,048,576 bytes, as the files
 * settings count them), one decimal below 10 and none from 10 up, and never a trailing `.0`.
 */
export function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const text = value < 10 ? value.toFixed(1).replace(/\.0$/, '') : String(Math.round(value));
  // 1023.6 KB rounds to 1024: say it in the next unit.
  if (text === '1024' && unit < UNITS.length - 1) return `1 ${UNITS[unit + 1]}`;
  return `${text} ${UNITS[unit]}`;
}
