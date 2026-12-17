/**
 * clockTimezone.js
 *
 * Pure helpers for converting GridSight UTC/naive-UTC timestamps into the
 * viewer's native timezone (default) or an explicitly chosen IANA timezone,
 * always appending a crisp timezone abbreviation (e.g. "MST", "PST", "UTC")
 * so viewers immediately know what time zone the clock represents.
 */

export const CLOCK_TIMEZONE_PRESETS = [
  { value: 'local', label: 'Viewer Local' },
  { value: 'UTC', label: 'UTC' },
  { value: 'America/Los_Angeles', label: 'US Pacific (PT)' },
  { value: 'America/Denver', label: 'US Mountain (MT)' },
  { value: 'America/Chicago', label: 'US Central (CT)' },
  { value: 'America/New_York', label: 'US Eastern (ET)' },
];

/**
 * Return the viewer's native browser IANA timezone (e.g. "America/Denver"),
 * falling back cleanly to "UTC" if unavailable.
 */
export function getBrowserTimeZone() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return tz || 'UTC';
  } catch {
    return 'UTC';
  }
}

/**
 * Resolve a display timezone preference ('local', '', null, or IANA zone)
 * to a concrete IANA timezone string.
 */
export function resolveDisplayTimeZone(timeZone = 'local') {
  if (!timeZone || timeZone === 'local') {
    return getBrowserTimeZone();
  }
  return String(timeZone);
}

/**
 * Parse a GridSight timestamp (ISO string with or without Z/offset, space-
 * separated UTC string, or epoch ms) into epoch milliseconds.
 * Naive ISO/SQL strings without an explicit offset are treated as UTC.
 */
export function parseUtcTimestampMs(raw) {
  if (raw == null || raw === '') return NaN;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  if (raw instanceof Date) return Number.isFinite(raw.getTime()) ? raw.getTime() : NaN;

  const s = String(raw).trim();
  if (!s) return NaN;

  // Already has an explicit offset (Z, +HH:MM, -HH:MM, +HHMM, -HHMM)
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const ms = Date.parse(s.replace(' ', 'T'));
    return Number.isFinite(ms) ? ms : NaN;
  }

  // Naive "YYYY-MM-DD HH:MM[:SS[.fff]]" or "YYYY-MM-DDTHH:MM[:SS]" -> treat as UTC
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(s)) {
    const ms = Date.parse(`${s.replace(' ', 'T')}Z`);
    return Number.isFinite(ms) ? ms : NaN;
  }

  const fallback = Date.parse(s);
  return Number.isFinite(fallback) ? fallback : NaN;
}

/**
 * Format a UTC timestamp string into "YYYY-MM-DD HH:MM:SS TZ" in the target
 * timezone ('local' = viewer's native timezone, 'UTC', or any IANA zone).
 */
export function formatClockTimestamp(raw, timeZone = 'local') {
  if (raw == null || raw === '') return '';
  const ms = parseUtcTimestampMs(raw);
  if (!Number.isFinite(ms)) {
    return String(raw).replace('T', ' ').replace(/\.\d+Z?$/, '').replace(/Z$/, '');
  }

  const tz = resolveDisplayTimeZone(timeZone);
  const date = new Date(ms);

  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
      timeZoneName: 'short',
    }).formatToParts(date);

    const byType = {};
    for (const p of parts) {
      byType[p.type] = p.value;
    }
    // Guard against ICU emitting "24" for midnight in hour12: false
    const hh = byType.hour === '24' ? '00' : (byType.hour || '00');
    const tzName = byType.timeZoneName || (tz === 'UTC' ? 'UTC' : tz);
    return `${byType.year}-${byType.month}-${byType.day} ${hh}:${byType.minute}:${byType.second} ${tzName}`;
  } catch {
    // Fallback if an invalid IANA zone is ever stored in a perspective
    const iso = date.toISOString().replace('T', ' ').slice(0, 19);
    return `${iso} UTC`;
  }
}
