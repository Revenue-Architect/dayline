/**
 * Grades every card in a workspace against the writing rules (core/card-checks.ts) and prints what each breaks.
 * Read-only, and always exits 0: it is a report (docs/plans/2026-12-01-card-evals.md §7).
 * Usage: pnpm check:cards [--all] [--workspace ws_…] [--json]   (DATABASE_URL picks the database)
 *   --all adds finished cards; without --workspace it reads the oldest workspace.
 */
import type { Card } from "@dayline/contracts";
import { createPool } from "../src/db/pool.js";
import { InboxService } from "../src/modules/inbox/service.js";
import { createPlatform } from "../src/modules/index.js";
import { programProblems } from "../src/core/genui.js";
import { checkCard } from "../src/core/card-checks.js";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const value = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

const db = createPool(process.env.DATABASE_URL ?? "postgres://dayline:dayline@127.0.0.1:54329/dayline");
try {
  const inbox = new InboxService(db);
  createPlatform(db, inbox); // sets the operation lists programProblems checks buttons and queries against
  const ws = value("--workspace") ?? (await db.query<{ id: string }>("select id from workspaces order by created_at limit 1")).rows[0]?.id;
  if (!ws) { console.log("no workspace in this database"); process.exit(0); }

  const states = flag("--all") ? ["open", "snoozed", "executing", "resolved", "archived"] : undefined;
  const cards: Card[] = [];
  let cursor: string | undefined;
  do {
    const page = await inbox.list(ws, { view: "all", states, limit: 100, cursor });
    cards.push(...page.cards);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);

  const graded = cards.map((card) => {
    const program = card.body?.format === "openui" ? programProblems(card.body.content, inbox.buttonOperations, inbox.operationEffect) : [];
    return { id: card.id, kind: card.kind, state: card.state, title: card.title, writtenAt: card.writtenAt ?? card.updatedAt, problems: checkCard(card, program) };
  });

  if (flag("--json")) console.log(JSON.stringify(graded, null, 2));
  else {
    const totals = new Map<string, number>();
    for (const g of graded.filter((x) => x.problems.length)) {
      console.log(`${g.kind} ${g.state} "${g.title}" (${g.id}, written ${g.writtenAt.slice(0, 10)})`);
      for (const p of g.problems) {
        console.log(`  ${p.rule} in ${p.field}: ${p.match}`);
        totals.set(p.rule, (totals.get(p.rule) ?? 0) + 1);
      }
    }
    const bad = graded.filter((x) => x.problems.length).length;
    console.log(`\n${graded.length} cards in ${ws}, ${bad} with problems${totals.size ? ": " + [...totals].map(([r, n]) => `${r} ${n}`).join(", ") : ""}`);
  }
} finally {
  await db.end();
}
