/** Invoice maths shared by the Finance screen and the new-invoice card: exact, from decimal strings, never floats. */
/** Exact line amount, as PostgreSQL rounds it (half away from zero, two places), from decimal strings. */
export function lineCents(quantity: string, unitPrice: string): bigint {
  const scaled = (v: string) => { const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(v.trim()); return m ? BigInt(m[1]!) * 100n + BigInt((m[2] ?? "").padEnd(2, "0")) : null; };
  const q = scaled(quantity), u = scaled(unitPrice);
  return q === null || u === null ? 0n : (q * u + 50n) / 100n;
}
/** Tax shown as a percent ("13.5") and stored as a fraction ("0.135"), shifted as text so nothing rounds. */
export function fractionToPercent(f: string): string {
  const frac = (f.split(".")[1] ?? "").padEnd(2, "0");
  const whole = String(Number(frac.slice(0, 2)));
  const rest = frac.slice(2).replace(/0+$/, "");
  return rest ? `${whole}.${rest}` : whole;
}
/** "13.5" → "0.135"; null when it isn't a percent below 100 with at most two decimals (trailing zeros don't count). */
export function percentToFraction(p: string): string | null {
  const t = p.trim();
  if (!t) return "0";
  const m = /^(\d{1,2})(?:\.(\d*))?$/.exec(t);
  if (!m) return null;
  const dec = (m[2] ?? "").replace(/0+$/, "");
  if (dec.length > 2) return null;
  return `0.${`${m[1]}${dec}`.padStart(dec.length + 2, "0")}`;
}
export const centsText = (c: bigint) => `${c / 100n}.${String(c % 100n).padStart(2, "0")}`;
