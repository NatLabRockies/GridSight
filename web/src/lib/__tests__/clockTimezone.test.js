import { describe, it, expect } from 'vitest';
import {
  parseUtcTimestampMs,
  formatClockTimestamp,
  resolveDisplayTimeZone,
  getBrowserTimeZone,
} from '../clockTimezone.js';

describe('clockTimezone', () => {
  it('parses naive and Z-suffixed ISO strings identically as UTC', () => {
    const a = parseUtcTimestampMs('2019-02-14 19:30:00');
    const b = parseUtcTimestampMs('2019-02-14T19:30:00Z');
    const c = parseUtcTimestampMs('2019-02-14T19:30:00.000Z');
    expect(a).toBe(b);
    expect(b).toBe(c);
  });

  it('converts UTC timestamps to explicit IANA timezones with timezone abbreviation', () => {
    // Feb 14, 2019 19:30 UTC -> 11:30 PST (America/Los_Angeles) and 12:30 MST (America/Denver)
    const pt = formatClockTimestamp('2019-02-14 19:30:00', 'America/Los_Angeles');
    expect(pt).toMatch(/^2019-02-14 11:30:00 (PST|GMT-8)$/);

    const mt = formatClockTimestamp('2019-02-14 19:30:00', 'America/Denver');
    expect(mt).toMatch(/^2019-02-14 12:30:00 (MST|GMT-7)$/);

    const utc = formatClockTimestamp('2019-02-14 19:30:00', 'UTC');
    expect(utc).toBe('2019-02-14 19:30:00 UTC');
  });

  it('handles DST summer dates accurately', () => {
    // Aug 15, 2019 23:00 UTC -> 16:00 PDT in California
    const ptSummer = formatClockTimestamp('2019-08-15T23:00:00Z', 'America/Los_Angeles');
    expect(ptSummer).toMatch(/^2019-08-15 16:00:00 (PDT|GMT-7)$/);
  });

  it('defaults to the viewer browser timezone when timeZone is local or omitted', () => {
    const browserTz = getBrowserTimeZone();
    expect(resolveDisplayTimeZone('local')).toBe(browserTz);
    expect(resolveDisplayTimeZone('')).toBe(browserTz);
    const localStr = formatClockTimestamp('2019-02-14 19:30:00');
    expect(localStr).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \S+$/);
  });

  it('falls back cleanly to UTC if an invalid timezone string is supplied', () => {
    expect(formatClockTimestamp('2019-02-14 19:30:00', 'Invalid/Zone')).toBe('2019-02-14 19:30:00 UTC');
  });
});
