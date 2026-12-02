/**
 * Dev only: publishes synthetic demo cards through the real /mcp endpoint, like an agent would.
 * Usage: tsx --env-file=../../.env scripts/seed-demo.ts   (server must be running)
 */
import { createPool } from "../src/db/pool.js";
import { createMcpToken } from "../src/core/mcp-tokens.js";

const base = `http://127.0.0.1:${process.env.DAYLINE_PORT ?? 4400}`;
const db = createPool(process.env.DATABASE_URL ?? "postgres://dayline:dayline@127.0.0.1:54329/dayline");
const ws = (await db.query<{ id: string }>("select id from workspaces order by created_at limit 1")).rows[0]!.id;
const { token } = await createMcpToken(db, { workspaceId: ws, actorType: "external_client", actorLabel: "demo-seed", scopes: ["publish"] });

let id = 0;
async function call(name: string, args: unknown) {
  const r = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }) });
  const j = await r.json(); console.log(name, JSON.stringify(j.result?.structuredContent ?? j));
}
const inH = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();

await call("inbox_publish", { dedupe_key: "meeting-prep:demo-acme-q4", kind: "briefing", title: "Prep: Acme Q4 review at 2:00", summary: "Dana and Raj attending · renewal is the main topic", priority: "high", due_at: inH(2),
  body: { format: "markdown", content: "Attendees: Dana Ruiz (VP Ops), Raj Patel (IT)\n\nWhat changed since last call:\n• Their POS migration slipped two weeks\n• Open invoice KZN-114 is 12 days overdue\n\nSuggested agenda:\n1. Migration timeline and the new cutover date\n2. Renewal terms for 2027\n3. Invoice follow-up" },
  links: [{ url: "https://calendar.google.com/", title: "Calendar event" }] });
await call("inbox_publish", { dedupe_key: "followup:demo-thread-778", kind: "draft", title: "Reply to Maya about the Shopify Plus quote", summary: "Waiting on you for 3 days", priority: "normal",
  body: { format: "markdown", content: "Maya asked whether the quote includes the B2B catalog setup.", editable: { fields: [{ name: "body", label: "Email reply", type: "markdown", value: "Hi Maya,\n\nYes — the quote includes B2B catalog setup for up to two price lists. If you need a third, it's a small add-on; happy to walk through it on Thursday.\n\nBest,\nthe founder" }], channel: "email", recipients: ["maya@example.com"] } } });
await call("inbox_publish", { dedupe_key: "commitment:demo-sow-alex", kind: "commitment", title: "You promised Alex the updated SOW by Thursday 3pm", summary: "From yesterday's call notes", due_at: inH(46) });
await call("inbox_publish", { dedupe_key: "report:demo-weekly", kind: "report", title: "Weekly pipeline: 3 deals moved, 1 stalled", summary: "Northwind stalled at proposal for 9 days" });
await db.end();
