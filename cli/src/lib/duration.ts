const UNIT_SECONDS: Record<string, number> = {
  s: 1, sec: 1, secs: 1,
  m: 60, min: 60, mins: 60,
  h: 3600, hr: 3600, hrs: 3600,
  d: 86400, day: 86400, days: 86400,
  w: 604800, wk: 604800, wks: 604800, week: 604800, weeks: 604800,
};

export function parseDuration(d: number | string | undefined): number | null {
  if (d == null) return null;
  if (typeof d === 'number') return Number.isFinite(d) && d > 0 ? Math.floor(d) : null;
  const text = d.trim().toLowerCase();
  if (/^\d+$/.test(text)) {
    const value = parseInt(text, 10);
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  const parts = [...text.matchAll(/(\d+)\s*([a-z]+)\s*/g)];
  if (parts.length === 0 || parts.map((p) => p[0]).join('') !== text) return null;
  let total = 0;
  for (const [, value, unit] of parts) {
    const factor = UNIT_SECONDS[unit];
    if (!factor) return null;
    total += parseInt(value, 10) * factor;
  }
  return Number.isFinite(total) && total > 0 ? total : null;
}

const MAX_TIMEOUT_SECONDS = 7 * 24 * 60 * 60;

export function parseTimeout(timeout: string): number {
  const seconds = parseDuration(timeout);
  if (seconds == null || seconds > MAX_TIMEOUT_SECONDS) {
    throw new Error(`Invalid --timeout ${JSON.stringify(timeout)}: use a positive duration up to 1w, such as 90s, 30m, 2h30m or 1d (a bare number is seconds).`);
  }
  return seconds * 1000;
}
