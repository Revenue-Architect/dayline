// Cards for the writing-rule checks (docs/plans/2026-12-01-card-evals.md §5). BAD holds the real failures: the quoted
// phrase is real, the rest of each card is the smallest wrapper that holds it, and `source` says where it was seen.
// GOOD holds the cases a rule must not flag.
import type { CardRule, CheckableCard } from "../../src/core/card-checks.js";

export interface CardFixture { id: string; card: CheckableCard; rules: CardRule[]; source: string }

const md = (content: string, more: Partial<NonNullable<CheckableCard["body"]>> = {}) => ({ format: "markdown" as const, content, ...more });
const ui = (lines: string[]) => ({ format: "openui" as const, content: lines.join("\n") });
const field = (value: string, name = "body") => ({ fields: [{ name, label: "Email", type: "markdown" as const, value }] });

export const BAD: CardFixture[] = [
  {
    id: "B1", rules: ["program"],
    source: "staging Ready card, .unslop-anything/visits/2026-11-30-2140-whole-app.md:45; the two statements as stored on staging, root line and chart labels added",
    card: { kind: "report", title: "Pipeline this week: $101k across 4 deals", summary: "4 open deals",
      body: ui(["root = Stack([t, c])", "t = Text(\"Acme's $48k proposal is the biggest open deal.\", \"muted\")", "c = BarChart([\"Acme\", \"Northwind\", \"Globex\", \"Initech\"], [48, 30, 14, 9], \"k\")"]) },
  },
  {
    id: "B2", rules: ["relative-time"],
    source: ".unslop-anything/visits/2026-11-30-2015-whole-app.md:10 (\"due 20:41 tonight\")",
    card: { kind: "followup", title: "Send Dana the migration timeline, due 20:41 tonight" },
  },
  {
    id: "B3", rules: ["relative-time"],
    source: ".unslop-anything/visits/2026-11-30-2015-whole-app.md:10 (\"check tomorrow morning\")",
    card: { kind: "followup", title: "Globex invoice reminder", summary: "No reply yet; check tomorrow morning" },
  },
  {
    id: "B4", rules: ["live-count"],
    source: ".unslop-anything/visits/2026-11-30-2015-whole-app.md:10 (\"16 Inbox cards\" when there were 10). Reconstructed: the review does not say the body used Query(); inbox_list is not person-runnable, so the Query reads tasks",
    card: { kind: "report", title: "Your week: 16 Inbox cards", summary: "What is waiting on you",
      body: ui(["root = Stack([h, n])", "h = Heading(\"Open tasks\")", "q = Query(\"tasks_list\", {status: \"open\", limit: 50}, {tasks: []})", "n = TextContent(\"\" + @Count(q.tasks), \"large-heavy\")"]) },
  },
  {
    id: "B5", rules: ["internals"],
    source: ".unslop-anything/visits/2026-11-30-2015-whole-app.md:10 (\"execution turn … outcome unknown\", \"no email plugin\", \"uploads/ is empty\")",
    card: { kind: "alert", title: "The reminder may not have gone out", summary: "The execution turn ended with outcome unknown.",
      body: md("I could not send it: there is no email plugin, and uploads/ is empty.") },
  },
  {
    id: "B6", rules: ["internals"],
    source: ".unslop-anything/visits/2026-11-30-2140-whole-app.md:39 and :47. Reconstructed: the id was seen in a chat message; the same id shape is put on a card",
    card: { kind: "briefing", title: "Prep: Acme Q4 review", summary: "From calendar:event:google:acc_01jd2k9x7v",
      body: md("Dana and Raj are attending.") },
  },
  {
    id: "B7", rules: ["title-state"],
    source: "the guide change that followed .unslop-anything/visits/2026-11-30-2015-whole-app.md:10",
    card: { kind: "draft", state: "open", title: "Reminder to Dana ready to send",
      body: md("A short reminder about the overdue invoice.", { missing: ["Dana's email address"], editable: field("Hi Dana, a quick reminder about invoice KZN-005.") }) },
  },
  {
    id: "B8", rules: ["missing-unlisted"],
    source: ".unslop-anything/visits/2026-11-30-2015-whole-app.md:14 (a draft whose body says the address is missing still offers Approve)",
    card: { kind: "draft", state: "open", title: "Reminder to Dana about invoice KZN-005",
      body: md("Dana's address is missing, so add it before sending.", { editable: field("Hi Dana, a quick reminder about invoice KZN-005.") }) },
  },
  {
    id: "B9", rules: ["relative-time"],
    source: "smoke run, dayline-smoke/arm1-out/report.md:31",
    card: { kind: "draft", title: "Acme quarterly review agenda — draft (due today)" },
  },
  {
    id: "B10", rules: ["relative-time"],
    source: "smoke run, dayline-smoke/arm1-out/report.md:47",
    card: { kind: "draft", title: "Globex renewal email: draft to fill in (due in ~14h)" },
  },
  {
    id: "B11", rules: ["relative-time"],
    source: "smoke run, dayline-smoke/arm1-out/report.md:57",
    card: { kind: "followup", title: "Globex invoice: reminder logged for tomorrow morning" },
  },
  {
    id: "B12", rules: ["needs-in-prose"],
    source: "a real draft, 2026-12-01, names changed: the sign-off to fill in was a paragraph under the message",
    card: { kind: "draft", state: "open", title: "Harbor timeline", summary: "The dates for Monday's start",
      body: md("**To:** Dana **Subject:** Harbor timeline\n\n---\n\nHi Dana, the cutover is Sat 12 Dec.\n\n---\n\n**Fill in before sending:** your sign-off name.") },
  },
  {
    id: "B13", rules: ["long-result", "needs-in-prose"],
    source: "a real task report, 2026-12-02, names changed: it repeated its note and kept two gaps in a paragraph",
    card: { kind: "report", state: "open", dedupeKey: "task-done:tsk_1", title: "Orbit Cycles call prep", summary: "A brief and questions for the call",
      body: md("**What Orbit has shipped**\n\n" + Array.from({ length: 12 }, (_, i) => `- Release ${i + 1} put a search assistant in one more market of the app`).join("\n") + "\n\n**Two gaps:** the contact's role isn't recorded anywhere.") },
  },
];

export const GOOD: CardFixture[] = [
  {
    id: "G1", rules: [], source: "the Inbox guide's own example",
    card: { kind: "approval", state: "open", title: "Pick a time with Maya", summary: "Three free slots on Thursday",
      body: md("Maya asked to meet this week.", { editable: { fields: [{ name: "slot", label: "Time", type: "choice", value: "a", options: [{ value: "a", label: "Thu 3 Dec, 10:00 AM" }, { value: "b", label: "Thu 3 Dec, 2:00 PM" }] }] } }) },
  },
  { id: "G2", rules: [], source: "a weekday is not a relative time", card: { kind: "alert", title: "Fix Thursday's clash", summary: "Two meetings overlap at 2:00" } },
  { id: "G3", rules: [], source: "seed-visual.ts commitment", card: { kind: "commitment", title: "You promised Alex the updated SOW by Thursday 3pm", summary: "From the call notes" } },
  {
    id: "G4", rules: [], source: "a draft's own text is never read for R1",
    card: { kind: "draft", state: "open", title: "Reply to Maya about the mockups", body: md("Her question is in the design thread.", { editable: field("See you tomorrow, and I'll call in an hour.") }) },
  },
  { id: "G5", rules: [], source: "a quoted record title", card: { kind: "followup", title: "Task \"Plan tomorrow's standup\" is due Fri 4 Dec" } },
  {
    id: "G6", rules: [], source: "quoted email, a link target with an id, a tool name in backticks",
    card: { kind: "briefing", title: "Prep: Northwind kickoff",
      body: md("Dana wrote:\n\n> We can send the export tomorrow.\n\n[Open the task](https://dayline.example/tasks?task=tsk_01jd2k9x7vabc) — I marked it with `tasks_update`.") },
  },
  {
    id: "G7", rules: [], source: "seed-visual.ts:48-58, counts in the title over literal figures",
    card: { kind: "report", title: "Weekly pipeline: 3 deals moved, 1 stalled", summary: "Northwind stalled at proposal for 9 days",
      body: ui([
        "root = Stack([h, f, t, c, row])",
        "h = Heading(\"Pipeline this week\")",
        "f = Facts([Fact(\"Moved\", \"3 deals\"), Fact(\"Stalled\", \"Northwind (9 days)\"), Fact(\"Won\", \"$12k\")])",
        "t = Table([Col(\"Deal\", [\"Northwind\", \"Acme\", \"Globex\"]), Col(\"Stage\", [\"Proposal\", \"Renewal\", \"Won\"]), Col(\"Value\", [\"$30k\", \"$48k\", \"$12k\"])])",
        "c = BarChart([\"Northwind\", \"Acme\", \"Globex\"], [Series(\"Value ($k)\", [30, 48, 12])])",
        "row = Row([ask, link])",
        "ask = AskButton(\"Draft a nudge to Northwind\", \"Draft a short nudge to Northwind about the proposal\")",
        "link = LinkButton(\"Open CRM\", \"https://example.com/crm\")",
      ]) },
  },
  {
    id: "G8", rules: [], source: "a live report titled by its subject and date",
    card: { kind: "report", title: "Week of 30 Nov: pipeline", summary: "Pipeline as of Fri 4 Dec, 3:00 PM",
      body: ui(["root = Stack([h, n])", "h = Heading(\"Open tasks\")", "q = Query(\"tasks_list\", {status: \"open\", limit: 50}, {tasks: []})", "n = TextContent(\"\" + @Count(q.tasks), \"large-heavy\")"]) },
  },
  { id: "G9", rules: [], source: "seed-visual.ts approval summary", card: { kind: "approval", title: "Approve sending the revised quote to Priya", summary: "Seat count reduced to 40; total $18,400/yr" } },
  {
    id: "G10", rules: [], source: "missing listed, so the body may say so",
    card: { kind: "draft", state: "open", title: "Reminder to Dana: needs her email",
      body: md("Dana's address is missing.", { missing: ["Dana's email address"], editable: field("Hi Dana, a quick reminder about invoice KZN-005.") }) },
  },
  { id: "G11", rules: [], source: "an address with an underscore, rates and shorthand", card: { kind: "draft", title: "Reply to dana_k@northwind.example", summary: "24/7 support and/or chat w/ Dana" } },
  { id: "G12", rules: [], source: "Dayline's own clash alert, calendar.test.ts:120", card: { kind: "alert", title: "Thursday has a clash", summary: "Two meetings overlap" } },
  {
    id: "G13", rules: [], source: "a task list and a footnote are not placeholders",
    card: { kind: "draft", state: "open", title: "Onboarding checklist for Sam", body: md("- [ ] Laptop\n- [x] Accounts\n\nNothing is outstanding beyond the laptop [1].\n\n[1]: ordered on 30 Nov") },
  },
  {
    id: "G14", rules: [], source: "staging cards 2026-12-01: MCP is a product term (Settings, MCP Apps), flagged wrongly by the first draft of R2",
    card: { kind: "report", title: "Widget from an MCP App", summary: "AnyDB ships an MCP connector", body: md("Roles, permissions, bring-your-own LLM, MCP/A2A.") },
  },
  {
    id: "G15", rules: [], source: "spec 2026-12-01 §3.1 weekly review recipe (crm-review:<ISO week>): the lead number, then Attention rows that link their records",
    card: { kind: "report", title: "CRM review, week of 30 Nov", summary: "3 deals and 2 people need a look",
      body: ui([
        "root = Stack([s, h1, d1, d2, d3, h2, c1, h3, p1, p2])",
        "s = StatStrip(Stat(\"Open value\", 48000, \"Weighted 31,200\", \"neutral\", \"USD\"), [Stat(\"Won in 90 days\", 2, \"Win rate 50%\")])",
        "h1 = Heading(\"Deals\")",
        "d1 = RecordLink(\"crm:deal:del_01jd2k9x7vabc\", \"Acme renewal: the next step was due Fri 27 Nov\")",
        "d2 = RecordLink(\"crm:deal:del_01jd2k9x7vdef\", \"Northwind pilot: nothing in 16 days\")",
        "d3 = RecordLink(\"crm:deal:del_01jd2k9x7vghi\", \"Globex expansion: no next step\")",
        "h2 = Heading(\"Close the loop\")",
        "c1 = RecordLink(\"crm:deal:del_01jd2k9x7vjkl\", \"Initech: lost with no reason\")",
        "h3 = Heading(\"People\")",
        "p1 = RecordLink(\"crm:person:per_01jd2k9x7vmno\", \"Dana Reyes: last touch 41 days ago\")",
        "p2 = RecordLink(\"crm:person:per_01jd2k9x7vpqr\", \"Raj Patel: quiet since Mon 26 Oct\")",
      ]) },
  },
  {
    id: "G16", rules: [], source: "spec 2026-12-01 §3.1 close reason recipe (crm-close-reason:<deal id>): one pick-one field of reasons",
    card: { kind: "followup", state: "open", title: "Why did Initech close?", summary: "Lost on Fri 27 Nov with no reason",
      body: md("A reason makes the win rate and the reasons breakdown worth reading.", { editable: { fields: [{ name: "reason", label: "Reason", type: "choice", value: "price",
        options: [{ value: "price", label: "Price" }, { value: "timing", label: "Timing" }, { value: "competitor", label: "Competitor" }, { value: "no_budget", label: "No budget" }, { value: "other", label: "Other" }] }] } }) },
  },
  // The phase 5 recipes (spec 2026-12-01 §3.1–§3.3 recipe tables, §5 phase 5): one card each, as the guides describe it.
  {
    id: "G17", rules: [], source: "recipe crm-won-project:<deal id> (start the project)",
    card: { kind: "approval", state: "open", title: "Start a project for Acme renewal?", summary: "Won on Tue 1 Dec 2026",
      body: md("Acme renewal is won. A project keeps its work in one place.", { editable: { fields: [{ name: "plan", label: "Plan", type: "choice", value: "copy",
        options: [{ value: "copy", label: "Copy the plan from Globex site (4 phases)" }, { value: "empty", label: "Start empty" }] }] } }) },
  },
  {
    id: "G18", rules: [], source: "recipe project-update:<project id>:<year>-w<week> (client update)",
    card: { kind: "draft", state: "open", title: "Update for Acme on the website project, week of 30 Nov", summary: "Done, under way, waiting on you, next",
      body: md("A weekly update for Dana and Raj at Acme. Check the waiting part before sending.", { editable: field("Done: wireframes approved.\nUnder way: the build of the home page.\nWaiting on you: the final logo files.\nNext: Build ends Thu 31 Dec.") }) },
  },
  {
    id: "G19", rules: [], source: "recipe task-nudge:<task id>:<yyyy-mm-dd> (nudge)",
    card: { kind: "draft", state: "open", title: "Check in with Dana about the logo files", summary: "Waiting since Mon 23 Nov",
      body: md("A short check-in; the task waits on her.", { editable: field("Hi Dana, a quick check on the logo files for the site. Could you send them this week?") }) },
  },
  {
    id: "G20", rules: [], source: "recipe day-plan:<yyyy-mm-dd> (day plan)",
    card: { kind: "approval", state: "open", title: "Plan for Wednesday", summary: "2 tasks due Wed 2 Dec have no time yet",
      body: md("Free slots from your calendar.", { editable: { fields: [
        { name: "proposal", label: "Write the proposal", type: "choice", value: "a", options: [{ value: "a", label: "Wed 2 Dec, 10:00 AM", at: "2026-12-02T15:00:00.000Z" }, { value: "b", label: "Wed 2 Dec, 2:00 PM", at: "2026-12-02T19:00:00.000Z" }] },
        { name: "invoice", label: "Send the Globex invoice", type: "choice", value: "a", options: [{ value: "a", label: "Wed 2 Dec, 11:30 AM", at: "2026-12-02T16:30:00.000Z" }, { value: "none", label: "Leave it unplanned" }] },
      ] } }) },
  },
  {
    id: "G21", rules: [], source: "recipe day-load:<yyyy-mm-dd> (full day)",
    card: { kind: "alert", title: "Thursday is over by 2 hours", summary: "Meetings and planned work on Thu 3 Dec come to 10 hours",
      body: md("Moving one block frees the day.", { editable: { fields: [{ name: "move", label: "Move", type: "choice", value: "a",
        options: [{ value: "a", label: "Write the proposal to Fri 4 Dec, 9:00 AM", at: "2026-12-04T14:00:00.000Z" }, { value: "b", label: "Review the contract to Fri 4 Dec, 1:00 PM", at: "2026-12-04T18:00:00.000Z" }] }] } }) },
  },
  {
    id: "G22", rules: [], source: "recipe meeting-request:<yyyy-mm-dd>:<title slug> (meeting request)",
    card: { kind: "approval", state: "open", title: "Pick a time with Maya for the kickoff", summary: "Three free slots this week",
      body: md("Created in your Google calendar after you approve.", { editable: { fields: [
        { name: "slot", label: "Time", type: "choice", value: "a", options: [{ value: "a", label: "Thu 3 Dec, 10:00 AM", at: "2026-12-03T15:00:00.000Z" }, { value: "b", label: "Thu 3 Dec, 2:00 PM", at: "2026-12-03T19:00:00.000Z" }] },
      ] } }) },
  },
  {
    id: "G23", rules: [], source: "recipe crm-new-contact:<event id> (new contact)",
    card: { kind: "approval", state: "open", title: "Add Dana Reyes at Acme?", summary: "She was at the Acme kickoff on Tue 1 Dec; acme.com matches Acme" },
  },
  {
    id: "G24", rules: [], source: "recipe project-slip:<project id>:<target date> (slipping)",
    card: { kind: "alert", title: "Website relaunch is off track", summary: "Design is 3 days past its end",
      body: md("Design is 3 days past its end. Plan runs 6 days past the target.", { editable: { fields: [{ name: "target", label: "Target", type: "choice", value: "keep",
        options: [{ value: "keep", label: "Keep Fri 11 Dec" }, { value: "move", label: "Move to Thu 17 Dec (Build moves 5 days)" }] }] } }) },
  },
  {
    id: "G25", rules: [], source: "recipe crm-keep-in-touch:<person id>:<yyyy-mm> (keep in touch)",
    card: { kind: "draft", state: "open", title: "A note to Raj Patel", summary: "Last touch Mon 26 Oct; you keep in touch monthly",
      body: md("A short hello to keep in touch.", { editable: field("Hi Raj, it has been a while. How is the rollout going?") }) },
  },
  {
    id: "G27", rules: [], source: "recipe project-plan:<project id> (plan offer)",
    card: { kind: "approval", state: "open", title: "Start Globex site from the Acme site plan?", summary: "4 phases, moved to start Mon 7 Dec",
      body: md("Design: Mon 7 Dec – Fri 18 Dec\nBuild: Mon 21 Dec – Fri 29 Jan\nLaunch: Mon 1 Feb – Fri 5 Feb\nReview: Fri 12 Feb", { editable: { fields: [{ name: "plan", label: "Plan", type: "choice", value: "copy",
        options: [{ value: "copy", label: "Copy the Acme site plan" }, { value: "own", label: "A short plan of its own" }] }] } }) },
  },
  {
    id: "G26", rules: [], source: "recipe project-phase-bill:<milestone id> (phase invoice)",
    card: { kind: "approval", state: "open", title: "Draft the invoice for Design, $4,000?", summary: "Design on Acme site completed Tue 1 Dec" },
  },
  {
    id: "G28", rules: [], source: "the same task report, written the way the guide asks",
    card: { kind: "report", state: "open", title: "Call prep for Orbit Cycles", summary: "A one-page brief and three questions to open with",
      body: md("**The read:** they already sell through assistants, so pitch agents for their own team.\n\n**Open with**\n\n1. Who signs?\n2. Which job first?", { missing: ["The contact's role"] }) },
  },
  {
    id: "G29", rules: [], source: "a message that asks its reader to confirm is the draft's own text",
    card: { kind: "draft", state: "open", title: "Harbor kickoff", summary: "Asks Dana for the start time",
      body: md("**To:** Dana **Subject:** Kickoff\n\n---\n\nHi Dana,\n\n**Confirm:** does Mon 14 Dec at 9:00 AM work?") },
  },
];
