// Layer 1 card evals (docs/plans/2026-12-01-card-evals.md §5.3): every real failure returns its rule, every good card
// returns nothing. openui bodies go through the real programProblems with the platform's operation lists.
import { describe, it, expect, beforeAll } from "vitest";
import { InboxPublishInput } from "@dayline/contracts";
import { checkCard } from "../src/core/card-checks.js";
import { programProblems } from "../src/core/genui.js";
import { BAD, GOOD, type CardFixture } from "./fixtures/cards.js";
import { testDb, inboxOps } from "./helpers.js";

let grade: (f: CardFixture) => string[];
beforeAll(async () => {
  const { svc } = inboxOps(await testDb());
  grade = ({ card }) => {
    const program = card.body?.format === "openui" ? programProblems(card.body.content, svc.buttonOperations, svc.operationEffect) : [];
    return [...new Set(checkCard(card, program).map((p) => p.rule))].sort();
  };
});

describe("card writing rules", () => {
  it.each(BAD.map((f) => [f.id, f] as const))("%s, a recorded failure, returns its rule", (_id, f) => {
    expect(grade(f)).toEqual([...f.rules].sort());
  });

  it.each(GOOD.map((f) => [f.id, f] as const))("%s returns nothing", (_id, f) => {
    expect(grade(f)).toEqual([]);
  });

  // A good card is also one the agent could publish: the card contract accepts it (Fable review of phase 5).
  it.each(GOOD.map((f) => [f.id, f] as const))("%s is a card inbox_publish accepts", (id, f) => {
    const { state: _state, ...card } = f.card as typeof f.card & { state?: string };
    const parsed = InboxPublishInput.safeParse({ ...card, dedupe_key: `fixture:${id.toLowerCase()}` });
    expect(parsed.success ? [] : parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`)).toEqual([]);
  });

  it("names each internal detail on the card (B5)", () => {
    const b5 = BAD.find((f) => f.id === "B5")!;
    expect(checkCard(b5.card).map((p) => p.match)).toEqual(["execution turn", "outcome unknown", "uploads/", "email plugin"]);
  });
});
