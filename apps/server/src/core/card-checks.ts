import type { Card } from "@dayline/contracts";

/**
 * Grades an Inbox card against the writing rules in the Inbox guide (modules/inbox/module.ts), one rule per failure
 * a review has recorded (docs/plans/2026-12-01-card-evals.md §4). Used by tests and scripts/check-cards.ts only:
 * publishing does not call it (decision D3), and programProblems stays the only refusal.
 * Pure: the caller runs programProblems for an openui body and passes its result in.
 */
export type CardRule = "relative-time" | "internals" | "title-state" | "missing-unlisted" | "live-count" | "program" | "needs-in-prose" | "long-result";
export interface CardProblem { rule: CardRule; field: string; match: string; message: string }
/** Fits a stored card and a publish input (which has no state yet). */
export type CheckableCard = Pick<Card, "kind" | "title"> & { state?: Card["state"]; summary?: string | null; body?: Card["body"] | null; dedupeKey?: string };

/** Removes what a person did not write as a claim: code, quoted lines, link targets, addresses, quoted titles. */
const strip = (s: string) => s
  .replace(/```[\s\S]*?```/g, " ")
  .replace(/`[^`\n]*`/g, " ")
  .replace(/^\s*>.*$/gm, " ")
  .replace(/\]\([^)]*\)/g, "]")
  .replace(/https?:\/\/\S+/g, " ")
  .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, " ")
  .replace(/"[^"\n]{0,200}"|“[^”\n]{0,200}”/g, " ");

/** R1: a time that is only true when written ("due 20:41 tonight", "(due in ~14h)"). */
const RELATIVE_TIME = [
  /\b(?:tonight|tomorrow)\b(?!\.\w)/gi,
  /\b(?:due|by|until|before|after|later|earlier|end of)\s+today\b/gi,
  /\bthis (?:morning|afternoon|evening)\b/gi,
  /\bin\s+(?:~\s?|about\s+|around\s+)?(?:an?|\d+(?:\.\d+)?)\s?(?:h|hrs?|hours?|min(?:ute)?s?|days?|weeks?)\b/gi,
];

/** R2: ids, tool and field names, paths, run details ("execution turn … outcome unknown", "uploads/ is empty"). */
const INTERNALS = [
  /\b[a-z]{3,}:[a-z_]+:[\w:.-]+/g,
  /\b(?:acc|act|cmp|crd|del|exp|inv|lin|mas|mct|mls|not|pay|per|prj|psb|rcp|rtc|sec|ses|tsk|usr|viw|ws)_[0-9a-z]{6,}/g,
  /\b[a-z]+(?:_[a-z0-9]+)+\b/g,
  /(?:^|\s)(?:~|\.{1,2})?\/(?:[\w.-]+\/)+[\w.-]*|\b[A-Za-z]:\\\w|\b[a-z][\w-]{2,}\/(?=\s|$|[.,;:)])/g,
  // Not "MCP": it is a product term people see (Settings, MCP Apps), and staging's briefings use it correctly.
  /\bexecution turn\b|\boutcome unknown\b|\b(?:e-?mail|mail|calendar|dayline)\s+plugin\b/gi,
];

/** R3: the title says ready while something is still missing. */
const SAYS_READY = /\bready to (?:send|go|post|publish|approve)\b|\bready for (?:approval|review|sign-?off)\b/i;

/** R4: the body says something is missing, or holds a placeholder, with nothing in body.missing. */
const SAYS_MISSING = /\[(?![ xX]\]|\d+\])[^\]\n]{2,40}\](?!\()|\{\{[^}]+\}\}|\bTBD\b|\bis missing\b|\bare missing\b|\bmissing (?:the|an?|her|his|their)\b|\b(?:need|needs) (?:the|an?|her|his|their) [^.\n]{0,40}\b(?:address|e-?mail|sign-off|figure|amount)\b/i;

/** R5: dates, times, quarters and record numbers are not counts; what is left of a digit is. */
const undate = (s: string) => s
  .replace(/\b\d{4}-\d{2}-\d{2}\b/g, " ")
  .replace(/\b\d{1,2}:\d{2}(?:\s?[ap]\.?m\.?)?/gi, " ")
  .replace(/\b\d{1,2}\s?[ap]m\b/gi, " ")
  .replace(/\b\d{1,2}(?:st|nd|rd|th)?\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\b|\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\s+\d{1,2}(?:st|nd|rd|th)?\b/gi, " ")
  .replace(/\b20\d{2}\b/g, " ")
  .replace(/\bQ[1-4]\b/g, " ")
  .replace(/\b[A-Z]{2,}-?\d+\b/g, " ");

/** R7: a part of the body whose label asks the person for something. It grades a card; it never changes how one is drawn. */
const ASKS = /^\s*(?:#{1,3}\s+|\*\*)((?:fill in|still missing|missing|(?:(?:one|two|three|\d+) )?gaps?|needed from you|to confirm|confirm|check before)\b[^*\n:]{0,40})/gim;
/** R8: the report on a finished task stays short; its note holds the work. */
const RESULT_WORDS = 120;

const MESSAGES: Record<CardRule, string> = {
  "relative-time": "a relative time is only true when written: give the date (\"by Thu 3 Dec, 9:00 AM\")",
  internals: "ids, tool names, paths and run details mean nothing to the person: name the record or say what happened",
  "title-state": "the card says ready while body.missing lists what the person must still supply",
  "missing-unlisted": "the card says something is missing, or holds a placeholder, but body.missing is empty",
  "live-count": "the body reads live data, so a count in the title or summary goes stale: name the subject, not the figure",
  program: "the openui body does not pass programProblems",
  "needs-in-prose": "a part of the body asks the person for something: list it in body.missing, so it shows as Needed from you",
  "long-result": "the report on a finished task repeats the work: say in a few short parts what you found, and link the note",
};

export function checkCard(card: CheckableCard, programProblems: string[] = []): CardProblem[] {
  const out: CardProblem[] = [];
  const add = (rule: CardRule, field: string, match: string) => out.push({ rule, field, match: match.trim(), message: MESSAGES[rule] });
  const body = card.body ?? null;
  const missing = body?.missing ?? [];
  const markdown = body && body.format !== "openui" ? body.content : null;

  // R1 and R2 read what the card claims: title, summary, each missing item, Markdown prose.
  const prose: [string, string][] = [["title", card.title], ["summary", card.summary ?? ""], ...missing.map((m, i): [string, string] => [`body.missing[${i}]`, m])];
  if (markdown) prose.push(["body", markdown]);
  for (const [field, raw] of prose) {
    const text = strip(raw);
    for (const [rule, patterns] of [["relative-time", RELATIVE_TIME], ["internals", INTERNALS]] as const) {
      const seen = new Set<string>();
      for (const p of patterns) for (const m of text.matchAll(p)) {
        const hit = m[0].trim();
        if (hit && !seen.has(hit)) { seen.add(hit); add(rule, field, hit); }
      }
    }
  }

  // R3: "ready" in the title or summary while something is missing.
  if (missing.length) for (const field of ["title", "summary"] as const) {
    const m = strip(card[field] ?? "").match(SAYS_READY);
    if (m) add("title-state", field, m[0]);
  }

  // R4: a live draft or approval that says something is missing, unlisted. Read unstripped, so a [placeholder] survives.
  const live = !card.state || card.state === "open" || card.state === "snoozed";
  if ((card.kind === "draft" || card.kind === "approval") && live && !missing.length) {
    const fields: [string, string][] = [...(markdown ? [["body", markdown] as [string, string]] : []), ...(body?.editable?.fields ?? []).map((f): [string, string] => [`body.editable.${f.name}`, f.value])];
    for (const [field, text] of fields) { const m = text.match(SAYS_MISSING); if (m) add("missing-unlisted", field, m[0]); }
  }

  // R5: a report or briefing that reads live data, with a figure in its title or summary.
  if ((card.kind === "report" || card.kind === "briefing") && body?.format === "openui" && body.content.includes("Query(")) {
    for (const field of ["title", "summary"] as const) {
      const m = undate(strip(card[field] ?? "")).match(/\d[\d,.]*/);
      if (m) add("live-count", field, m[0]);
    }
  }

  // R7: a label that asks for something, with nothing in body.missing. The text a draft would send is not the card talking.
  if (markdown && live && !missing.length) {
    const said = (card.kind === "draft" ? markdown.replace(/\*\*(?:To|Subject):[\s\S]*?\n---\n[\s\S]*?(?:\n---\n|$)/, "\n\n") : markdown).replace(/```[\s\S]*?```/g, "\n");
    for (const m of said.matchAll(ASKS)) add("needs-in-prose", "body", m[1]!);
  }

  // R8: the report on a finished task.
  if (card.kind === "report" && card.dedupeKey?.startsWith("task-done:") && markdown) {
    const n = markdown.split(/\s+/).filter(Boolean).length;
    if (n > RESULT_WORDS) add("long-result", "body", `${n} words`);
  }

  // R6: the program's own problems, from the caller.
  for (const p of programProblems) add("program", "body", p);
  return out;
}
