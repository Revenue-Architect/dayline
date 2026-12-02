import type { RuntimeInfo } from "./api";

/** The agent connection as every screen names it. Degraded still answers, so it is usable. */
export function agentStatus(rt: RuntimeInfo | undefined): { label: string; usable: boolean } {
  if (!rt) return { label: "Checking…", usable: false };
  if (!rt.configured) return { label: "Not connected", usable: false };
  const s = rt.health?.state;
  if (s === "up") return { label: "Connected", usable: true };
  if (s === "degraded") return { label: "Connected, with problems", usable: true };
  if (s === "down") return { label: "Unreachable", usable: false };
  return { label: "Checking…", usable: false };
}
