import { cloneElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { z } from "zod";
import { defineComponent, type DefinedComponent } from "@openuidev/react-lang";
import { openuiLibrary } from "@openuidev/react-ui/genui-lib";

/**
 * The generated-UI vocabulary (ADR-031, amended 2026-11-28): OpenUI's whole standard library (82
 * components: layout, text, every chart, tables, forms and inputs, tabs, steps, modal, cards, metrics),
 * extended with Dayline's own pieces. No UI imports of Dayline's here, so the spec script builds the same
 * library in Node; the browser passes the real renderers (library.tsx). One definition, two consumers.
 *
 * Dayline adds what OpenUI has no equivalent for (a record link and the three button kinds) and keeps
 * Heading, Facts, Fact and Row so cards published before the switch still render. Where a name is in
 * both (Stack, Text, Table, Tag, BarChart), OpenUI's wins.
 *
 * Stored blocks have no prop names, so props are positional: add new props only at the end.
 */
// The renderer receives the evaluated props and renderNode for child slots.
export type Render = (p: { props: any; renderNode: (n: unknown) => ReactNode }) => ReactNode;
export const NAMES = ["Heading", "Facts", "Fact", "Row", "RecordLink", "ActionButton", "AskButton", "LinkButton", "McpApp", "Stats", "Stat", "Split", "SplitPart", "Attention", "AttentionItem", "Meter", "Ring", "StatStrip", "Stage", "StageBar", "Phase", "PhaseTrack"] as const;
export type Renderers = Record<(typeof NAMES)[number], Render>;
/** OpenUI components that load an image from a URL: the browser wraps them (no remote images, ADR-032). */
const IMAGE_NAMES = ["Image", "ImageBlock", "ImageGallery", "ImageText", "ImageTextLarge"] as const;
/** OpenUI components the browser wraps around OpenUI's own renderer. */
export type Wrap = (name: string, original: DefinedComponent<any>["component"]) => Render;

/** Containers whose children may be any block, so Dayline's blocks join them. */
const BLOCK_SLOTS = ["Card.children", "TabItem.content", "AccordionItem.content", "Modal.children"];

export function buildLibrary(r: Renderers, wrapImage?: Wrap, wrapButton?: Wrap) {
  const Heading = defineComponent({ name: "Heading", description: "A short section title.", props: z.object({ text: z.string() }), component: r.Heading });
  const Fact = defineComponent({ name: "Fact", description: "One label and its value, e.g. Fact(\"Due\", \"Friday\"). Only inside Facts.", props: z.object({ label: z.string(), value: z.string() }), component: r.Fact });
  const Facts = defineComponent({ name: "Facts", description: "A list of label/value pairs: the key facts of a record at a glance.", props: z.object({ items: z.array(Fact.ref) }), component: r.Facts });
  const RecordLink = defineComponent({ name: "RecordLink", description: "A link to a Dayline record by its ref (<module>:<type>:<id>, e.g. tasks:task:tsk_…), with a short label.", props: z.object({ ref: z.string(), label: z.string() }), component: r.RecordLink });
  const ActionButton = defineComponent({
    name: "ActionButton",
    description: "A button that runs one Dayline operation as the person who clicks it, e.g. ActionButton(\"Mark done\", \"tasks_update\", {task_id: \"tsk_…\", expected_version: 2, status: \"done\"}). Only Dayline operations; never anything outside Dayline.",
    props: z.object({ label: z.string(), operation: z.string().regex(/^[a-z]+_[a-z_]+$/), input: z.record(z.string(), z.unknown()) }),
    component: r.ActionButton,
  });
  const AskButton = defineComponent({ name: "AskButton", description: "A button that sends a request to the agent at once, as the person, with this card as context, e.g. AskButton(\"Draft the reply\", \"Draft a reply to Dana's question about the timeline\"). Use it for work the agent should start on; anything outward still comes back as an approval card.", props: z.object({ label: z.string(), question: z.string() }), component: r.AskButton });
  const LinkButton = defineComponent({ name: "LinkButton", description: "A button that opens a web page in a new tab. https links only.", props: z.object({ label: z.string(), url: z.string().url().startsWith("https://") }), component: r.LinkButton });
  const McpApp = defineComponent({
    name: "McpApp",
    description: "A widget from another MCP server the person added (apps_list shows them): McpApp(\"<server label>\", \"<tool>\", {args}). It runs that tool and shows its own interface, sandboxed.",
    props: z.object({ server: z.string(), tool: z.string(), args: z.record(z.string(), z.unknown()).optional() }),
    component: r.McpApp,
  });
  // Dashboard widgets (spec 2026-11-30 §7; components/Widgets.tsx). A tone is a status role: ok done or healthy,
  // info under way, warn needs a look, danger late or broken, neutral parked.
  const Tone = z.enum(["ok", "info", "warn", "danger", "neutral"]);
  const Stat = defineComponent({
    name: "Stat",
    description: "One number that matters, as a tile: Stat(label, value, context?, tone?, currency?), e.g. Stat(\"Open value\", t.amount, \"14 open deals\", \"info\", t.currency). With a currency the value is shown as money. Put several in Stats([...]).",
    props: z.object({ label: z.string(), value: z.union([z.string(), z.number()]), context: z.string().optional(), tone: Tone.optional(), currency: z.string().optional() }),
    component: r.Stat,
  });
  const Stats = defineComponent({ name: "Stats", description: "A row of Stat tiles sharing the width (two per row on a phone).", props: z.object({ items: z.array(Stat.ref) }), component: r.Stats });
  const SplitPart = defineComponent({ name: "SplitPart", description: "One part of a Split: SplitPart(label, count, tone?). Only inside Split.", props: z.object({ label: z.string(), count: z.number(), tone: Tone.optional() }), component: r.SplitPart });
  const Split = defineComponent({
    name: "Split",
    description: "One bar split into parts with a legend, e.g. deals by stage or projects by health: Split([SplitPart(\"On track\", 4, \"ok\"), SplitPart(\"At risk\", 1, \"warn\")], title?). Give tones when the parts are states; leave them out for categories.",
    props: z.object({ parts: z.array(SplitPart.ref), title: z.string().optional() }),
    component: r.Split,
  });
  const AttentionItem = defineComponent({ name: "AttentionItem", description: "One row of an Attention list: AttentionItem(title, reason?, value?, tone?, ref?, currency?). ref is a Dayline record ref to open; with a currency the value is shown as money. Only inside Attention.", props: z.object({ title: z.string(), reason: z.string().optional(), value: z.union([z.string(), z.number()]).optional(), tone: Tone.optional(), ref: z.string().optional(), currency: z.string().optional() }), component: r.AttentionItem });
  const Attention = defineComponent({
    name: "Attention",
    description: "Up to five things that need a look, each with a status glyph, why, and a value: Attention([AttentionItem(...)], emptyText?).",
    props: z.object({ items: z.array(AttentionItem.ref), empty: z.string().optional() }),
    component: r.Attention,
  });
  const Meter = defineComponent({ name: "Meter", description: "Progress as a bar: Meter(label, value, max, tone?, caption?), e.g. Meter(\"Paid\", 400, 1200, \"info\").", props: z.object({ label: z.string(), value: z.number(), max: z.number(), tone: Tone.optional(), caption: z.string().optional() }), component: r.Meter });
  const Ring = defineComponent({ name: "Ring", description: "Progress as a ring with the percentage inside, a check when complete: Ring(label, value, max, tone?).", props: z.object({ label: z.string(), value: z.number(), max: z.number(), tone: Tone.optional() }), component: r.Ring });
  // The identity kit (spec 2026-12-01 §4.3): one lead tile per view, stages and phases in ink strengths.
  const StatStrip = defineComponent({
    name: "StatStrip",
    description: "A row of Stat tiles led by the one number the view is about, drawn larger and inverted: StatStrip(lead, [others]), e.g. StatStrip(Stat(\"Open value\", t.amount, \"\", \"neutral\", t.currency), [Stat(\"Open deals\", 14)]). At most one per view; use Stats for any other row.",
    props: z.object({ lead: Stat.ref, items: z.array(Stat.ref).optional() }),
    component: r.StatStrip,
  });
  const Stage = defineComponent({ name: "Stage", description: "One stage of a StageBar, in order: Stage(label, count, amount?, currency?). Only inside StageBar.", props: z.object({ label: z.string(), count: z.number(), amount: z.union([z.string(), z.number()]).optional(), currency: z.string().optional() }), component: r.Stage });
  const StageBar = defineComponent({
    name: "StageBar",
    description: "Stages in order (a pipeline, a funnel) as one bar from light grey to full ink, with each stage's name, count and amount under it: StageBar([Stage(\"Lead\", 5, 12000, \"USD\"), Stage(\"Proposal\", 2, 30000, \"USD\")], title?). Sized by amount when every stage has one in one currency, else by count.",
    props: z.object({ stages: z.array(Stage.ref), title: z.string().optional() }),
    component: r.StageBar,
  });
  const PhaseState = z.enum(["done", "current", "upcoming"]);
  const Phase = defineComponent({ name: "Phase", description: "One phase of a PhaseTrack: Phase(label, state, start?, end?), state done, current or upcoming, dates as YYYY-MM-DD. Only inside PhaseTrack.", props: z.object({ label: z.string(), state: PhaseState, start: z.string().optional(), end: z.string().optional() }), component: r.Phase });
  const PhaseTrack = defineComponent({
    name: "PhaseTrack",
    description: "A project's phases in order on one track, with a line at today when the phases have dates: PhaseTrack([Phase(\"Design\", \"done\", \"2026-11-02\", \"2026-11-20\"), Phase(\"Build\", \"current\", \"2026-11-23\", \"2026-12-18\")], late?). late is a short reason the current phase is behind.",
    props: z.object({ phases: z.array(Phase.ref), late: z.string().optional() }),
    component: r.PhaseTrack,
  });
  const Row = defineComponent({ name: "Row", description: "Lays items side by side (wrapping on phones). Use for a group of Dayline buttons or record links.", props: z.object({ items: z.array(z.union([ActionButton.ref, AskButton.ref, LinkButton.ref, RecordLink.ref])) }), component: r.Row });

  const images = wrapImage
    ? IMAGE_NAMES.map((n) => {
        const c = openuiLibrary.components[n]!;
        return defineComponent({ name: n, description: c.description, props: c.props as z.ZodObject<any>, component: wrapImage(n, c.component) as never }) as DefinedComponent<any>;
      })
    : [];

  // A Button whose action runs a Mutation says which Dayline change it makes, like ActionButton (ADR-031).
  if (wrapButton) {
    const b = openuiLibrary.components.Button!;
    images.push(defineComponent({ name: "Button", description: b.description, props: b.props as z.ZodObject<any>, component: wrapButton("Button", b.component) as never }) as DefinedComponent<any>);
  }
  // OpenUI caps each bar at 16 px, so a single-series chart drew slivers in a wide card (visual pass,
  // 2026-11-29). Same component, name, props and description for the agent; only a wider cap, and without the
  // centre hairline, which read as a crack on a wide bar (seen on staging).
  const bar = openuiLibrary.components.BarChart!;
  const BarRender = bar.component as (a: unknown) => ReactNode;
  images.push(defineComponent({
    name: "BarChart", description: bar.description, props: bar.props as z.ZodObject<any>,
    component: ((a: unknown) => { const el = BarRender(a); return isValidElement(el) ? cloneElement(el as ReactElement<Record<string, unknown>>, { maxBarWidth: 48, internalLine: false }) : el; }) as never,
  }) as DefinedComponent<any>);
  // Agent tables often pass Dayline's ISO timestamps straight through (dueAt, updatedAt): show them as a short
  // local date and time, never "2026-11-28T00:41:39.353Z" (visual pass, 2026-11-29). Other values are untouched.
  const table = openuiLibrary.components.Table!;
  const TableRender = table.component as (a: unknown) => ReactNode;
  images.push(defineComponent({
    name: "Table", description: table.description, props: table.props as z.ZodObject<any>,
    component: ((a: { props?: { columns?: { props?: { data?: unknown } }[] } }) => {
      const columns = a.props?.columns?.map((c) => (c?.props && Array.isArray(c.props.data) ? { ...c, props: { ...c.props, data: c.props.data.map(readableWhen) } } : c));
      return TableRender({ ...a, props: { ...a.props, columns } });
    }) as never,
  }) as DefinedComponent<any>);
  return openuiLibrary.extend({
    components: {
      add: [
        { component: Heading, slots: BLOCK_SLOTS },
        Fact,
        { component: Facts, slots: BLOCK_SLOTS },
        { component: RecordLink, slots: BLOCK_SLOTS },
        { component: ActionButton, slots: BLOCK_SLOTS },
        { component: AskButton, slots: BLOCK_SLOTS },
        { component: LinkButton, slots: BLOCK_SLOTS },
        { component: Row, slots: BLOCK_SLOTS },
        { component: McpApp, slots: BLOCK_SLOTS },
        Stat,
        { component: Stats, slots: BLOCK_SLOTS },
        SplitPart,
        { component: Split, slots: BLOCK_SLOTS },
        AttentionItem,
        { component: Attention, slots: BLOCK_SLOTS },
        { component: Meter, slots: BLOCK_SLOTS },
        { component: Ring, slots: BLOCK_SLOTS },
        { component: StatStrip, slots: BLOCK_SLOTS },
        Stage,
        { component: StageBar, slots: BLOCK_SLOTS },
        Phase,
        { component: PhaseTrack, slots: BLOCK_SLOTS },
      ],
      override: images,
    },
  });
}

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
/** An ISO instant as "Sat 28 Nov, 8:41 pm" in the viewer's time zone; anything else as it was. */
function readableWhen(v: unknown): unknown {
  // A calendar date (an invoice's due date) as "Sat, 28 Nov 2026", read as that date, never shifted by a time zone.
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
    const d = new Date(`${v}T12:00:00Z`);
    return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v ? v
      : d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  }
  if (typeof v !== "string" || !ISO_INSTANT.test(v)) return v;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return v;
  // Local midnight is an all-day due (a task due "Wed 25 Nov"), not "12:00 AM" (visual QA, Open work dashboard).
  if (d.getHours() === 0 && d.getMinutes() === 0) return d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
  return d.toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
}
