/**
 * Dev only: fills a local workspace with synthetic data for a visual pass, covering every card kind and
 * state the UI draws, plus notes and tasks. Talks to a running local server through its MCP endpoint
 * (as a runtime agent) and its database. Never use it on a real workspace.
 * Usage: DATABASE_URL=… DAYLINE_PORT=… tsx scripts/seed-visual.ts
 */
import { createPool } from "../src/db/pool.js";
import { createMcpToken } from "../src/core/mcp-tokens.js";

const base = `http://127.0.0.1:${process.env.DAYLINE_PORT ?? 4400}`;
const db = createPool(process.env.DATABASE_URL ?? "postgres://dayline:dayline@127.0.0.1:54329/dayline");
const ws = (await db.query<{ id: string }>("select id from workspaces order by created_at limit 1")).rows[0]!.id;
const conn = "rtc_" + ws.slice(3);
await db.query("insert into secrets(workspace_id,id,kind,ciphertext,nonce,key_version) values ($1,$2,'placeholder',$3,$3,1) on conflict do nothing", [ws, "sec_placeholder_" + ws.slice(3, 11), Buffer.alloc(1)]);
await db.query("insert into runtime_connections(workspace_id,id,type,label,config,secret_ref,status) values ($1,$2,'talon','Talon','{}',$3,'disconnected') on conflict do nothing", [ws, conn, "sec_placeholder_" + ws.slice(3, 11)]);
const { token } = await createMcpToken(db, { workspaceId: ws, actorType: "runtime", actorLabel: "visual-seed", connectionId: conn, scopes: ["rw"] });

let n = 0;
async function call(name: string, args: unknown) {
  const r = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method: "tools/call", params: { name, arguments: args } }) });
  const j = (await r.json()) as { result?: { structuredContent?: any; isError?: boolean; content?: { text: string }[] } };
  if (j.result?.isError) throw new Error(`${name}: ${j.result.content?.[0]?.text}`);
  return j.result?.structuredContent;
}
const inH = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

// ---- notes and tasks
const kickoff = (await call("notes_create", { title: "Northwind kickoff", body: "Attendees: Dana (Northwind), me.\n\n## Decisions\n- Migration starts **Monday**.\n- We promised Dana the migration timeline by Friday.\n\n## Follow-ups\n- I'll send the staging link once the environment is up.\n- Dana shares their data export next week." }))?.note;
await call("notes_create", { title: "Reading list", body: "- The Pragmatic Programmer, chapter 3\n- An article on Postgres snapshots" });
await call("notes_create", { title: "A very long note title that keeps going to check wrapping in narrow columns and the list", body: "Line one.\n\n".repeat(30) });
await call("tasks_create", { title: "Send Dana the migration timeline", due_at: inH(20), links: kickoff ? [{ ref: kickoff.ref, kind: "source" }] : [] });
await call("tasks_create", { title: "Send the staging link to Dana", links: kickoff ? [{ ref: kickoff.ref, kind: "source" }] : [] });
await call("tasks_create", { title: "Renew the SSL certificate for staging", due_at: inH(-5) });
const done = (await call("tasks_create", { title: "Book the venue for the offsite" }))?.task;
if (done) await call("tasks_update", { task_id: done.id, expected_version: done.version, status: "done" });
await call("tasks_create", { title: "Research three shared-calendar tools and write a one-page comparison", assignee: "agent" });

// ---- every card kind and state
await call("inbox_publish", { dedupe_key: "approval:visual-wire", kind: "approval", priority: "urgent", title: "Approve sending the revised quote to Priya", summary: "Seat count reduced to 40; total $18,400/yr", due_at: inH(1),
  body: { format: "markdown", content: "Priya asked for a revised quote with the **reduced seat count**.", editable: { fields: [{ name: "body", label: "Email to Priya", type: "markdown", value: "Hi Priya,\n\nAttached is the revised quote for 40 seats. Total: $18,400/yr.\n\nThanks," }], channel: "email", recipients: ["priya@acme.example"] } },
  on_approve: { instruction: "Send the email to Priya exactly as written, with the revised quote attached." } });
await call("inbox_publish", { dedupe_key: "followup:visual-maya", kind: "draft", title: "Reply to Maya about the onboarding mockups", summary: "She asked for feedback 3 days ago",
  body: { format: "markdown", content: "Maya's question is in the design thread.", editable: { fields: [{ name: "body", label: "Reply", type: "markdown", value: "Hi Maya, the flow reads well. Two notes: …" }] } },
  on_approve: { instruction: "Post this reply in the design thread." } });
await call("inbox_publish", { dedupe_key: "meeting-prep:visual-acme", kind: "briefing", priority: "high", title: "Prep: Acme Q4 review at 2:00", summary: "Dana and Raj attending · renewal is the main topic", due_at: inH(2),
  body: { format: "markdown", content: "## What matters\n- Renewal: **$48k**, up for decision\n- Raj raised support response times last quarter\n\n## Ask\nConfirm the multi-year discount.\n\n[Last quarter's notes](https://example.com/acme)\n\n![tracking pixel](https://example.com/px.png)" } });
await call("inbox_publish", { dedupe_key: "commitment:visual-sow", kind: "commitment", title: "You promised Alex the updated SOW by Thursday 3pm", summary: "From yesterday's call notes", due_at: inH(46) });
await call("inbox_publish", { dedupe_key: "report:visual-pipeline", kind: "report", title: "Weekly pipeline: 3 deals moved, 1 stalled", summary: "Northwind stalled at proposal for 9 days",
  body: { format: "openui", content: [
    "root = Stack([h, f, t, c, row])",
    "h = Heading(\"Pipeline this week\")",
    "f = Facts([Fact(\"Moved\", \"3 deals\"), Fact(\"Stalled\", \"Northwind (9 days)\"), Fact(\"Won\", \"$12k\")])",
    "t = Table([Col(\"Deal\", [\"Northwind\", \"Acme\", \"Globex\"]), Col(\"Stage\", [\"Proposal\", \"Renewal\", \"Won\"]), Col(\"Value\", [\"$30k\", \"$48k\", \"$12k\"])])",
    "c = BarChart([\"Northwind\", \"Acme\", \"Globex\"], [Series(\"Value ($k)\", [30, 48, 12])])",
    "row = Row([ask, link])",
    "ask = AskButton(\"Draft a nudge to Northwind\", \"Draft a short nudge to Northwind about the proposal\")",
    "link = LinkButton(\"Open CRM\", \"https://example.com/crm\")",
  ].join("\n") } });
await call("inbox_publish", { dedupe_key: "alert:visual-mail", kind: "alert", title: "Mail sync is failing", summary: "The mail provider has not answered for 2 hours" });
const unk = await call("inbox_publish", { dedupe_key: "approval:visual-unknown", kind: "approval", title: "Post the release notes to the team channel", summary: "Approved an hour ago; no confirmation came back", on_approve: { instruction: "Post the release notes." } });
if (unk) await db.query("update cards set execution_outcome='unknown', approved_at=now() - interval '1 hour' where workspace_id=$1 and id=$2", [ws, unk.card_id]);
const snz = await call("inbox_publish", { dedupe_key: "followup:visual-snoozed", kind: "followup", title: "Check in with Sam about the job post", summary: "Snoozed until tomorrow" });
if (snz) await db.query("update cards set state='snoozed', snoozed_until=now() + interval '20 hours' where workspace_id=$1 and id=$2", [ws, snz.card_id]);
// ---- finished cards, one per outcome the Done list shows
for (const [key, title, resolution] of [["approved", "Approve the new support rota", "approved"], ["denied", "Approve a refund for order 1042", "denied"], ["dismissed", "Review the duplicate vendor invoice", "dismissed"]] as const) {
  const c = await call("inbox_publish", { dedupe_key: `approval:visual-${key}`, kind: "approval", title, summary: `Finished: ${resolution}` });
  if (c) await db.query("update cards set state='resolved', resolution=$3, resolved_at=now() - interval '2 days' where workspace_id=$1 and id=$2", [ws, c.card_id, resolution]);
}

console.log("visual seed done for workspace", ws);
await db.end();
