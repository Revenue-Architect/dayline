/**
 * A unique idempotency key. crypto.randomUUID exists only on secure (https or localhost) pages, and
 * Dayline also runs on plain http on a LAN, where it is undefined and every write would fail (found in
 * the visual pass of the a home server copy, 2026-11-28). getRandomValues works everywhere.
 */
export function newKey(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}
