import { Temporal } from "temporal-polyfill";

export function resolveTimeZone(tz?: string | null): string {
  if (!tz) return "UTC";
  try {
    Temporal.Now.zonedDateTimeISO(tz);
    return tz;
  } catch {
    return "UTC";
  }
}

/** Parse a stored wall-clock time (HH:MM:SS), falling back to anchor instant(s) in `timeZone`. */
export function resolveDigestWallTime(
  storedWallTime: unknown,
  timeZone: string,
  fallbackInstants: (string | null | undefined)[],
  nowMs: number,
): string {
  if (typeof storedWallTime === "string") {
    try {
      return Temporal.PlainTime.from(storedWallTime).toString();
    } catch { /* fall through */ }
  }
  const tz = resolveTimeZone(timeZone);
  for (const iso of fallbackInstants) {
    if (!iso) continue;
    try {
      return Temporal.Instant.from(iso).toZonedDateTimeISO(tz).toPlainTime().toString();
    } catch { /* fall through */ }
  }
  return Temporal.Instant.fromEpochMilliseconds(nowMs).toZonedDateTimeISO(tz).toPlainTime().toString();
}

/** Next instant strictly after `nowMs` matching `wallTime` in `timeZone`, preserving wall time across DST transitions. */
export function nextDigestAt(wallTime: string, timeZone: string, nowMs: number): number {
  const tz = resolveTimeZone(timeZone);
  const plainTime = Temporal.PlainTime.from(wallTime);
  const today = Temporal.Instant.fromEpochMilliseconds(nowMs).toZonedDateTimeISO(tz).toPlainDate();
  const atToday = today.toZonedDateTime({ timeZone: tz, plainTime });
  if (atToday.epochMilliseconds > nowMs) return atToday.epochMilliseconds;
  return today.add({ days: 1 }).toZonedDateTime({ timeZone: tz, plainTime }).epochMilliseconds;
}

/** Place `wallTime` on the local date of `referenceIso` (read in `referenceTimeZone`) inside `targetTimeZone`. */
export function digestAtReferenceDate(
  wallTime: string,
  referenceIso: string,
  referenceTimeZone: string,
  targetTimeZone: string,
): number {
  const refTz = resolveTimeZone(referenceTimeZone);
  const dstTz = resolveTimeZone(targetTimeZone);
  const date = Temporal.Instant.from(referenceIso).toZonedDateTimeISO(refTz).toPlainDate();
  return date.toZonedDateTime({ timeZone: dstTz, plainTime: Temporal.PlainTime.from(wallTime) }).epochMilliseconds;
}
