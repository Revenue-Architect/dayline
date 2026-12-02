import { useEffect, useState } from "react";

/** The time now, refreshed every `ms` (a minute by default), so progress glyphs move on their own. */
export function useNow(ms = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(t); }, [ms]);
  return now;
}

/**
 * A meeting's progress as a small ring (as reference apps do, never a colored border): empty before it starts, filling
 * while it runs, and a checkmark once it is over.
 */
export function EventProgress({ start, end, now, size = 14 }: { start: string; end: string; now: number; size?: number }) {
  const s = Date.parse(start), e = Date.parse(end);
  const done = now >= e;
  const p = done ? 1 : now <= s ? 0 : (now - s) / Math.max(1, e - s);
  const label = done ? "Over" : p > 0 ? `In progress, ${Math.round(p * 100)}%` : "Upcoming";
  const r = 5.25, c = 2 * Math.PI * r;
  return (
    <svg className="dl-progress" width={size} height={size} viewBox="0 0 14 14" role="img" aria-label={label}>
      {done ? (
        <>
          <circle cx="7" cy="7" r="6.25" className="dl-progress-done" />
          <path d="M4.4 7.2l1.8 1.8 3.5-3.7" className="dl-progress-check" />
        </>
      ) : (
        <>
          <circle cx="7" cy="7" r={r} className="dl-progress-track" />
          <circle cx="7" cy="7" r={r} className="dl-progress-fill" strokeDasharray={c} strokeDashoffset={c * (1 - p)} transform="rotate(-90 7 7)" />
        </>
      )}
    </svg>
  );
}
