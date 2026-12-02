/**
 * Writes the generated-UI library's spec for the server (ADR-031): the JSON Schema the server parses
 * blocks against at publish, and the prompt `workspace_guide({topic: "ui"})` serves to the agent.
 * Both come from the same library the browser renders with (OpenUI's standard library plus Dayline's
 * pieces, src/genui/define.ts). Every example is parsed here first, so a wrong example fails the build
 * instead of teaching the model a mistake.
 *
 * Run after changing src/genui/define.ts: pnpm --filter @dayline/web openui:spec
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createParser } from "@openuidev/react-lang";
import { openuiPromptOptions } from "@openuidev/react-ui/genui-lib/prompt-options";
import { NAMES, buildLibrary, type Renderers } from "../src/genui/define";

// Same vocabulary as the browser's library, with no renderers: the schema and prompt are identical.
const library = buildLibrary(Object.fromEntries(NAMES.map((n) => [n, () => null])) as unknown as Renderers);

const examples = [
  `root = Stack([title, facts, actions])
title = Heading("Northwind kickoff: 2 follow-ups")
facts = Facts([Fact("Meeting", "Northwind kickoff"), Fact("Owner", "You"), Fact("First due", "Friday")])
actions = Row([open1, done1, ask])
open1 = RecordLink("tasks:task:tsk_123", "Send Dana the migration timeline")
done1 = ActionButton("Mark done", "tasks_update", {task_id: "tsk_123", expected_version: 1, status: "done"})
ask = AskButton("Draft the email", "Draft the email to Dana with the migration timeline")`,
  `root = Stack([h, hours, split, note])
h = Heading("Time by client this week")
hours = BarChart(["Mon", "Tue", "Wed", "Thu", "Fri"], [Series("Northwind", [4, 5, 3, 2, 4]), Series("Acme", [2, 1, 2, 0, 1])], "stacked", "Day", "Hours")
split = PieChart(["Northwind", "Acme"], [18, 6], "donut")
note = TextContent("Acme is behind by about 3 hours.", "small")`,
];
// Live data: Query reads, Mutation writes, both Dayline operations run as the person (ADR-031, 042).
const toolExamples = [
  `root = Stack([head, list, form])
head = Heading("Open tasks")
tasks = Query("tasks_list", {status: "open", limit: 20}, {tasks: []})
list = Table([Col("Task", tasks.tasks.title), Col("Due", tasks.tasks.dueAt)])
form = Form("new_task", Buttons([addBtn]), [titleField])
titleField = FormControl("Title", Input("title", "What needs doing?", "text", {required: true}, $title))
add = Mutation("tasks_create", {title: $title})
addBtn = Button("Add task", Action([@Run(add), @Run(tasks), @Reset($title)]), "primary")`,
  `root = Stack([head, tiles, trend])
head = Heading("This week")
open = Query("tasks_list", {status: "open", limit: 100}, {tasks: []})
done = Query("tasks_list", {status: "done", limit: 100}, {tasks: []})
tiles = Stack([a, b], "row", "m", "start", "start", true)
a = Card([CardHeader("Open"), TextContent("" + @Count(open.tasks), "large-heavy")])
b = Card([CardHeader("Done"), TextContent("" + @Count(done.tasks), "large-heavy")])
trend = RadialChart(["Open", "Done"], [@Count(open.tasks), @Count(done.tasks)])`,
];

// OpenUI's own rules, without the one that tells a model to make data up: Dayline data comes from tools.
const openuiRules = (openuiPromptOptions.additionalRules ?? []).filter((r) => !/realistic|plausible/i.test(r));
const promptOptions = {
  preamble:
    "Dayline cards, chat answers and dashboards can carry a structured body written in OpenUI Lang. Use it when structure helps the person decide faster: key facts, a table, a chart, a form, or buttons. Otherwise write plain Markdown. In a chat reply, put the program in a fenced block that opens with ```openui and closes with ```; Markdown before and after it is fine. On a card, put the program in inbox_publish as body: {format: \"openui\", content: \"<program>\"} and always give the card a plain-text summary. A dashboard is a views_create program with live Query() data.",
  additionalRules: [
    "Only use the components listed. Never write HTML.",
    "Never invent data. Show what Dayline's tools returned, or read it live with Query().",
    "Query(op, args, defaults) may name only a Dayline operation that reads (tasks_list, notes_list, calendar_list_events, views_list, views_get, crm_list, crm_pipeline, projects_list, finance_list, finance_summary…). It runs as the person viewing it, every time the view opens.",
    "Mutation(op, args) runs a Dayline operation that changes Dayline, only when the person clicks a Button with @Run. ActionButton does the same in one line. Anything that sends, posts, pays or deletes outside Dayline stays an approval card with on_approve.",
    "Use real ids and versions from tools you called (tasks_list, workspace_get_context); never invent them.",
    "Images from the web are not shown; use them only with Dayline media.",
    "Arguments are positional. To leave out an optional argument that comes before one you need, pass \"\" in its place: Stat(\"Open value\", 4200, \"\", \"info\"). A word in the wrong position is shown to the person as text. Tones are only ok, info, warn, danger and neutral. A sentence is TextContent(text), not Text(variant, value); chart values go in Series(name, values).",
    "Keep it short: what the person needs to decide, not everything you know.",
    ...openuiRules,
  ],
  examples: [...examples, ...(openuiPromptOptions.examples ?? [])],
  toolExamples,
  toolCalls: true,
  bindings: true,
  editMode: true,
};

const schema = library.toJSONSchema();
for (const [i, ex] of [...examples, ...toolExamples].entries()) {
  const r = createParser(schema, "Stack").parse(ex);
  const problems = [...r.meta.errors.map((e) => `${e.code}: ${e.message}`), ...r.meta.unresolved.map((u) => `unresolved ${u}`), ...r.meta.orphaned.map((o) => `orphaned ${o}`)];
  if (!r.root || r.meta.incomplete || problems.length) throw new Error(`example ${i + 1} is invalid:\n${problems.join("\n")}`);
}

const out = fileURLToPath(new URL("../../../packages/contracts/src/openui-spec.json", import.meta.url));
writeFileSync(out, JSON.stringify({ root: "Stack", schema, prompt: library.prompt(promptOptions) }, null, 2) + "\n");
console.log("openui spec written:", out, "components:", Object.keys(library.components).length);
