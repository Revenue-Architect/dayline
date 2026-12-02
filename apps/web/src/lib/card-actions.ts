import type { Card } from "@dayline/contracts";
import { api } from "./api";

/**
 * What a person can do with an Inbox card, shared by the Inbox and Today's work (one set of rules, two surfaces).
 * The server approves only `open` cards, and an unknown outcome must be retried or marked done.
 */
export type Act = { action: "approve" | "deny" | "snooze" | "dismiss" | "done" | "retry" | "reopen"; until?: string; confirm_checked?: boolean; reason?: string };
export type Values = Record<string, string>;

export const isDecision = (c: Card) => c.kind === "draft" || c.kind === "approval" || c.kind === "followup" || c.kind === "commitment";
export const isOpen = (c: Card) => c.state === "open" || c.state === "snoozed";
export const fieldValues = (card: Card): Values => Object.fromEntries((card.body?.editable?.fields ?? []).map((f) => [f.name, f.value]));
/** What the person set, without a pick the agent no longer offers. */
export const keepPicks = (card: Card, set: Values): Values => Object.fromEntries(Object.entries(set).filter(([k, v]) => {
  const f = card.body?.editable?.fields.find((x) => x.name === k);
  return !!f && (f.type !== "choice" || !!f.options?.some((o) => o.value === v));
}));
export const differs = (card: Card, draft: Values) => (card.body?.editable?.fields ?? []).some((f) => draft[f.name] !== undefined && draft[f.name] !== f.value);
/** An approved action that ended unconfirmed or failed: it may already have run, so the human checks first. */
export const uncertain = (c: Card) => c.executionOutcome === "unknown" || c.executionOutcome === "error";

/** The card's one primary action, used by the button, the A shortcut and a swipe right (FR-IN-9). */
export function primaryOf(c: Card): { act: "approve" | "done" | "retry"; label: string; done: string } | null {
  if (!isOpen(c)) return null;
  // The server retries only an open card with an on-approve action whose outcome is unknown or error.
  if (uncertain(c)) return c.state === "open" && c.onApprove ? { act: "retry", label: "Retry", done: "Retrying" } : null;
  // An alert or a report with something to run on approve (a clash with new times) is approved, not put away.
  if (isDecision(c) || c.onApprove) return c.state === "open" ? { act: "approve", label: c.actions.find((a) => a.kind === "approve")?.label ?? (c.kind === "commitment" ? "Track" : "Approve"), done: c.kind === "commitment" ? "Tracked" : "Approved" } : null;
  return { act: "done", label: c.actions.find((a) => a.kind === "done")?.label ?? "Done", done: "Marked done" };
}

/**
 * Save the person's edits first when there are any, then act, so an approval (or a pick marked done) always carries
 * what they see.
 */
export async function submit(ws: string, card: Card, a: Act, draft?: Values) {
  let version = card.version;
  if ((a.action === "approve" || a.action === "done") && draft && differs(card, draft)) version = (await api.editDraft(ws, card.id, draft, version)).card.version;
  return api.act(ws, card.id, { ...a, expected_version: version });
}
