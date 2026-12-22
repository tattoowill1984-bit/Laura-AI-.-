// Layer 0 pure calendar & timezone math utilities (zero internal dependencies).
// Extracted from temporal_context.ts to eliminate the reminders_engine <-> temporal_context cycle.

export interface LocalDateParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number; // 0-59
  second: number; // 0-59
  weekdayIndex: number; // 0=Sun..6=Sat
}

const MONTH_MAP: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12
};

export function getDefaultLocalTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return tz && tz.trim() ? tz : 'UTC';
  } catch {
    return 'UTC';
  }
}

export function isValidIanaTimezone(timezone?: string): boolean {
  if (!timezone || !timezone.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone.trim() }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

/**
 * Extracts exact calendar + wall-clock components for epochMs in the user's
 * IANA timezone (or utcOffsetMinutes if timezone is unavailable/custom).
 * Avoids host process timezone leaks on Cloud Run (which runs in UTC).
 */
export function getLocalDateParts(
  epochMs: number,
  timezone?: string,
  utcOffsetMinutes?: number
): LocalDateParts {
  if (typeof utcOffsetMinutes === 'number' && Number.isFinite(utcOffsetMinutes)) {
    const offsetMs = utcOffsetMinutes * 60_000;
    const shifted = new Date(epochMs - offsetMs);
    return {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
      hour: shifted.getUTCHours(),
      minute: shifted.getUTCMinutes(),
      second: shifted.getUTCSeconds(),
      weekdayIndex: shifted.getUTCDay()
    };
  }

  const tz = timezone && timezone.trim() ? timezone.trim() : '';
  if (tz && isValidIanaTimezone(tz)) {
    try {
      const fmt = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        weekday: 'short',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
      });
      const parts = fmt.formatToParts(new Date(epochMs));
      const map: Record<string, string> = {};
      for (const p of parts) {
        map[p.type] = p.value;
      }
      const weekdayShort = (map.weekday || '').toLowerCase();
      const wdMap: Record<string, number> = {
        sun: 0,
        mon: 1,
        tue: 2,
        wed: 3,
        thu: 4,
        fri: 5,
        sat: 6
      };
      let hour = parseInt(map.hour || '0', 10);
      if (hour === 24) hour = 0;
      return {
        year: parseInt(map.year || '1970', 10),
        month: parseInt(map.month || '1', 10),
        day: parseInt(map.day || '1', 10),
        hour,
        minute: parseInt(map.minute || '0', 10),
        second: parseInt(map.second || '0', 10),
        weekdayIndex: wdMap[weekdayShort.slice(0, 3)] ?? new Date(epochMs).getUTCDay()
      };
    } catch {
      // fallback below
    }
  }

  const d = new Date(epochMs);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
    weekdayIndex: d.getUTCDay()
  };
}

/**
 * Resolves a local calendar date (year, month 1..12, day 1..31, hour, minute)
 * in the target timezone or utcOffsetMinutes back to exact UTC epoch milliseconds.
 */
export function resolveLocalCalendarToUtcMs(
  target: { year: number; month: number; day: number; hour: number; minute: number; second?: number },
  timezone?: string,
  utcOffsetMinutes?: number
): number {
  const sec = target.second ?? 0;
  const approxUtc = Date.UTC(target.year, target.month - 1, target.day, target.hour, target.minute, sec);

  if (typeof utcOffsetMinutes === 'number' && Number.isFinite(utcOffsetMinutes)) {
    return approxUtc + utcOffsetMinutes * 60_000;
  }

  if (timezone && timezone !== 'UTC' && isValidIanaTimezone(timezone)) {
    // Two-pass fixed-point iteration resolves DST transitions cleanly
    let guess = approxUtc;
    for (let i = 0; i < 3; i++) {
      const p = getLocalDateParts(guess, timezone);
      const localAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
      const diff = approxUtc - localAsUtc;
      if (diff === 0) break;
      guess += diff;
    }
    return guess;
  }

  return approxUtc;
}

export function resolveLocalDayOffsetToUtcMs(
  anchorMs: number,
  daysAhead: number,
  hour: number,
  minute: number,
  timezone?: string,
  utcOffsetMinutes?: number
): number {
  const anchorParts = getLocalDateParts(anchorMs, timezone, utcOffsetMinutes);
  const shiftedDate = new Date(Date.UTC(anchorParts.year, anchorParts.month - 1, anchorParts.day + daysAhead));
  return resolveLocalCalendarToUtcMs(
    {
      year: shiftedDate.getUTCFullYear(),
      month: shiftedDate.getUTCMonth() + 1,
      day: shiftedDate.getUTCDate(),
      hour,
      minute,
      second: 0
    },
    timezone,
    utcOffsetMinutes
  );
}

/**
 * Parses an explicit calendar date (e.g., "Dec 5", "December 5th", "12/5", "2026-12-05")
 * anchored to referenceMs in the target timezone.
 */
export function parseExplicitCalendarDate(
  text: string,
  referenceMs = Date.now(),
  timezone = getDefaultLocalTimezone(),
  utcOffsetMinutes?: number
): { year: number; month: number; day: number; phrase: string } | null {
  if (!text) return null;
  const refParts = getLocalDateParts(referenceMs, timezone, utcOffsetMinutes);

  // ISO YYYY-MM-DD
  const isoMatch = text.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (isoMatch) {
    const y = parseInt(isoMatch[1], 10);
    const m = parseInt(isoMatch[2], 10);
    const d = parseInt(isoMatch[3], 10);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return { year: y, month: m, day: d, phrase: isoMatch[0] };
    }
  }

  // Month name + day: "Dec 5", "December 14th"
  const monthNameMatch = text.match(
    /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?\b/i
  );
  if (monthNameMatch) {
    const m = MONTH_MAP[monthNameMatch[1].toLowerCase()];
    const d = parseInt(monthNameMatch[2], 10);
    let y = monthNameMatch[3] ? parseInt(monthNameMatch[3], 10) : refParts.year;
    if (m && d >= 1 && d <= 31) {
      if (!monthNameMatch[3]) {
        // Roll to next year only if > 6 months in the past
        const candidateUtc = Date.UTC(y, m - 1, d);
        const refUtc = Date.UTC(refParts.year, refParts.month - 1, refParts.day);
        if (candidateUtc < refUtc - 180 * 86_400_000) {
          y += 1;
        }
      }
      return { year: y, month: m, day: d, phrase: monthNameMatch[0] };
    }
  }

  // Numeric M/D[/YYYY]
  const slashMatch = text.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
  if (slashMatch) {
    const m = parseInt(slashMatch[1], 10);
    const d = parseInt(slashMatch[2], 10);
    let y = refParts.year;
    if (slashMatch[3]) {
      const rawY = parseInt(slashMatch[3], 10);
      y = rawY < 100 ? 2000 + rawY : rawY;
    }
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      if (!slashMatch[3]) {
        const candidateUtc = Date.UTC(y, m - 1, d);
        const refUtc = Date.UTC(refParts.year, refParts.month - 1, refParts.day);
        if (candidateUtc < refUtc - 180 * 86_400_000) {
          y += 1;
        }
      }
      return { year: y, month: m, day: d, phrase: slashMatch[0] };
    }
  }

  return null;
}
