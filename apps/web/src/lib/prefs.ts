/**
 * Per-browser conveniences kept in localStorage. Storage can be blocked (private windows, site settings), so a
 * read gives null and a write does nothing then. `theme` must match public/theme-init.js, which reads it before the
 * app loads (tests/first-paint.spec.ts checks).
 */
export const PREF = { theme: "dayline.theme", rail: "dayline.rail", railOrder: "dayline.rail.order", crmPipeline: "dayline.crm.pipeline", todayView: "dayline.today.view" } as const;

type PrefKey = (typeof PREF)[keyof typeof PREF];

export function readPref(key: PrefKey): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}

/** Stores `value`, or removes the key for null. */
export function writePref(key: PrefKey, value: string | null) {
  try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch { /* per-browser convenience only */ }
}
