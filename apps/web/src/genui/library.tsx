import { useContext, useState, type ReactNode } from "react";
import { ArrowUpRight, Check, MessageSquare } from "lucide-react";
import { MANIFESTS } from "@dayline/contracts";
import { Button, PhaseTrack, StageBar, buttonVariants, chipClass } from "@dayline/ui";
import { buildLibrary, type Render } from "./define";
import { hrefOf } from "./href";
import { MutationNamesCtx, useGenUIHost } from "./host";
import { McpAppView } from "./McpAppView";
import { Attention, Meter, Ring, Split, Stat, Stats, money } from "../components/Widgets";
import { dateText, localDate } from "../lib/time";
import { newKey } from "../lib/key";

/**
 * How Dayline's own generated-UI components render (ADR-031); OpenUI's standard components render as
 * OpenUI draws them, themed with Dayline's tokens (Render.tsx). No HTML, no scripts.
 * Buttons do one of three things only: run a Dayline operation as the person who clicked (runOperation's
 * rules apply), ask the agent, or open a link. The vocabulary itself is in define.ts.
 */

function RecordLinkView({ refId, label }: { refId: string; label: string }) {
  const host = useGenUIHost();
  const href = hrefOf(refId);
  if (!href) return <span className={chipClass()}>{label}</span>;
  return <a href={href} className={chipClass({ className: "gap-1 text-ink hover:bg-line" })} onClick={(e) => { e.preventDefault(); host.openRecord(href); }}>{label}<ArrowUpRight size={11} aria-hidden /></a>;
}

/** A Dayline operation name, and nothing else: it becomes one path segment of /ops/:name. */
const OP_NAME = /^[a-z]+_[a-z_]+$/;
/** Fields that identify the record rather than change it: left out of the caption. */
const QUIET = new Set(["expected_version", "idempotency_key", "task_id", "note_id", "card_id", "links"]);

/**
 * What a button really does, from the module manifest and the input it sends, shown under the agent's
 * label so a label can't hide what it changes (ADR-031): e.g. "Tasks: update · status done".
 */
const opCaption = (op: string, input: Record<string, unknown>) => {
  const [mod, ...verb] = op.split("_");
  const title = MANIFESTS.find((m) => m.id === mod)?.title ?? mod;
  const fields = Object.entries(input).filter(([k, v]) => !QUIET.has(k) && v !== undefined).slice(0, 3)
    .map(([k, v]) => `${k.replace(/_/g, " ")} ${typeof v === "string" ? (v.length > 24 ? v.slice(0, 24) + "…" : v) : JSON.stringify(v)}`);
  return [`${title}: ${verb.join(" ")}`, ...fields].join(" · ");
};

function ActionButtonView({ label, operation, input }: { label: string; operation: string; input: Record<string, unknown> }) {
  const host = useGenUIHost();
  const [state, setState] = useState<{ s: "idle" | "busy" | "done" } | { s: "error"; msg: string }>({ s: "idle" });
  if (!OP_NAME.test(operation)) return null;
  const mod = operation.split("_")[0]!;
  const off = mod === "workspace" ? null : host.moduleOff?.(mod) ?? null;
  const run = async () => {
    setState({ s: "busy" });
    try { await host.run(operation, { ...input, idempotency_key: newKey() }); setState({ s: "done" }); }
    catch (e) { setState({ s: "error", msg: e instanceof Error ? e.message : "It didn't work." }); }
  };
  return (
    <span className="inline-flex flex-col items-start gap-0.5">
      <Button size="sm" variant={state.s === "done" ? "ghost" : "primary"} disabled={!!off || state.s === "busy" || state.s === "done"} onClick={() => void run()}>
        {state.s === "done" ? "Done" : state.s === "busy" ? "Working…" : label}
      </Button>
      <span className="text-[11.5px] text-ink-faint">{off ? `Unavailable: the ${off} module is off` : opCaption(operation, input)}</span>
      {state.s === "error" && <span role="alert" className="text-[12px] text-danger-ink">{state.msg}</span>}
    </span>
  );
}

/** A child node's evaluated props (Split's parts, Attention's rows), as the Table override reads its columns. */
const childProps = (list: unknown): Record<string, any>[] => (Array.isArray(list) ? list : []).map((c) => (c && typeof c === "object" && "props" in c ? (c as { props: Record<string, any> }).props : {})).filter(Boolean);
/** A Stage list: sized by amount only when every stage with deals has a numeric amount, all in one currency. */
const stagesOf = (list: unknown) => {
  const ps = childProps(list);
  const currencies = new Set(ps.filter((p) => p.currency).map((p) => p.currency));
  return ps.map((p) => {
    const amount = p.amount === "" || p.amount == null ? null : Number(p.amount);
    return { label: String(p.label ?? ""), count: Number(p.count) || 0, value: amount !== null && Number.isFinite(amount) && currencies.size <= 1 ? amount : undefined, detail: amount ? money(p.amount, p.currency || null) : undefined };
  });
};
const phasesOf = (list: unknown) => childProps(list).map((p) => ({ label: String(p.label ?? ""), state: (["done", "current", "upcoming"].includes(p.state) ? p.state : "upcoming") as "done" | "current" | "upcoming", start: p.start || null, end: p.end || null }));
const partsOf = (list: unknown) => childProps(list).map((p) => ({ label: String(p.label ?? ""), count: Number(p.count) || 0, tone: p.tone }));
function AttentionView({ items, empty }: { items: unknown; empty?: string }) {
  const host = useGenUIHost();
  const rows = childProps(items).map((p) => ({ title: String(p.title ?? ""), reason: typeof p.reason === "string" ? p.reason.replace(/\b\d{4}-\d{2}-\d{2}\b/g, (d) => dateText(d)) : p.reason, value: p.value == null || p.value === "" ? undefined : money(p.value, p.currency), tone: p.tone, href: typeof p.ref === "string" ? hrefOf(p.ref) : null }));
  return <Attention items={rows} empty={empty} onOpen={host.openRecord} />;
}

/** Same-origin, data or blob images only: agent content never loads an image from the web (ADR-032). */
const localSrc = (src: unknown) => {
  if (typeof src !== "string" || !src) return true;
  try { const u = new URL(src, location.href); return u.origin === location.origin || u.protocol === "data:" || u.protocol === "blob:"; } catch { return false; }
};
const hidden = (alt: unknown) => <span className="text-xs text-ink-faint">(image not shown{typeof alt === "string" && alt ? `: ${alt}` : ""})</span>;
/** OpenUI's image components, drawn only when every image is Dayline's own; otherwise their text. */
const wrapImage = (name: string, Original: (p: any) => ReactNode): Render => ({ props, renderNode }) => {
  if (name === "ImageGallery") {
    const imgs = (props.images ?? []) as { src: string; alt?: string }[];
    if (imgs.every((i) => localSrc(i.src))) return <Original props={props} renderNode={renderNode} />;
    return <span className="flex flex-col gap-1">{imgs.map((i, k) => <span key={k}>{hidden(i.alt)}</span>)}</span>;
  }
  if (localSrc(props.src)) return <Original props={props} renderNode={renderNode} />;
  if (name === "ImageText" || name === "ImageTextLarge") {
    return <span className="flex flex-col"><span className="text-sm font-[650] text-ink">{props.title}</span>{props.subtitle && <span className="text-xs text-ink-muted">{props.subtitle}</span>}{hidden(props.alt)}</span>;
  }
  return hidden(props.alt);
};

/** OpenUI's Button, with what its Mutation changes underneath (ADR-031; Gemini QA M3e). */
function MutationCaption({ action }: { action: unknown }) {
  const names = useContext(MutationNamesCtx);
  const steps = (action as { steps?: { type?: string; refType?: string; statementId?: string }[] } | undefined)?.steps ?? [];
  const ops = steps.filter((s) => s.type === "run" && s.refType === "mutation" && s.statementId).map((s) => names.get(s.statementId!)).filter((n): n is string => !!n);
  if (!ops.length) return null;
  return <span className="mt-0.5 block text-[11.5px] text-ink-faint">{ops.map((o) => opCaption(o, {})).join(" · ")}</span>;
}
const wrapButton = (_name: string, Original: (p: any) => ReactNode): Render => ({ props, renderNode }) => (
  <span className="inline-flex flex-col items-start"><Original props={props} renderNode={renderNode} /><MutationCaption action={props.action} /></span>
);

export const library = buildLibrary({
  Heading: ({ props }) => <h3 className="m-0 text-[15px] font-[650] text-ink">{props.text}</h3>,
  Facts: ({ props, renderNode }) => <dl className="m-0 grid grid-cols-[minmax(90px,auto)_1fr] items-baseline gap-x-4 gap-y-1.5">{renderNode(props.items)}</dl>,
  Fact: ({ props }) => (
    <div className="contents">
      <dt className="text-[12.5px] text-ink-faint">{props.label}</dt>
      <dd className="m-0 text-sm text-ink [overflow-wrap:anywhere]">{props.value}</dd>
    </div>
  ),
  Row: ({ props, renderNode }) => <div className="flex flex-wrap items-start gap-2">{renderNode(props.items)}</div>,
  RecordLink: ({ props }) => <RecordLinkView refId={props.ref} label={props.label} />,
  Stats: ({ props, renderNode }) => <Stats>{renderNode(props.items)}</Stats>,
  Stat: ({ props }) => <Stat label={props.label} value={props.value ?? ""} context={props.context} tone={props.tone} currency={props.currency} />,
  Split: ({ props }) => <Split title={props.title} parts={partsOf(props.parts)} />,
  SplitPart: () => null,
  Attention: ({ props }) => <AttentionView items={props.items} empty={props.empty} />,
  AttentionItem: () => null,
  Meter: ({ props }) => <Meter label={props.label} value={Number(props.value) || 0} max={Number(props.max) || 0} tone={props.tone} caption={props.caption} />,
  Ring: ({ props }) => <Ring label={props.label} value={Number(props.value) || 0} max={Number(props.max) || 0} tone={props.tone} />,
  StatStrip: ({ props, renderNode }) => <Stats lead>{renderNode([props.lead, ...(props.items ?? [])])}</Stats>,
  Stage: () => null,
  StageBar: ({ props }) => <StageBar title={props.title} stages={stagesOf(props.stages)} />,
  Phase: () => null,
  PhaseTrack: ({ props }) => <PhaseTrack phases={phasesOf(props.phases)} today={localDate(Intl.DateTimeFormat().resolvedOptions().timeZone)} late={props.late || null} />,
  McpApp: ({ props }) => <McpAppView server={props.server} tool={props.tool} args={props.args ?? {}} />,
  ActionButton: ({ props }) => <ActionButtonView label={props.label} operation={props.operation} input={props.input ?? {}} />,
  AskButton: ({ props }) => <AskButtonView label={props.label} question={props.question} />,
  LinkButton: ({ props }) => {
    let host = ""; try { const u = new URL(props.url); if (u.protocol !== "https:") return null; host = u.host; } catch { return null; }
    return <a href={props.url} target="_blank" rel="noopener noreferrer" className={buttonVariants({ variant: "ghost", size: "sm", className: "gap-1" })}>{props.label}<span className="text-xs text-ink-faint">{host}</span><ArrowUpRight size={12} aria-hidden /></a>;
  },
}, wrapImage as never, wrapButton as never);

/**
 * Sends its request to the agent (lib/ask.ts) and says what happened: "Sending…" until the agent has it, then
 * "Sent to your agent". If it could not be sent, the button comes back with the reason, so nothing is lost silently.
 */
function AskButtonView({ label, question }: { label: string; question: string }) {
  const host = useGenUIHost();
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);
  const go = () => {
    setState("sending"); setError(null);
    host.ask(question).then(() => setState("sent"), (e: Error) => { setState("idle"); setError(e.message); });
  };
  return (
    <span className="inline-flex flex-col gap-1">
      <button type="button" disabled={state !== "idle"} aria-busy={state === "sending" || undefined} className={buttonVariants({ variant: "secondary", size: "sm", className: "gap-1.5" })} onClick={go}>
        {state === "sent" ? <><Check size={13} aria-hidden />Sent to your agent</> : state === "sending" ? <><MessageSquare size={13} aria-hidden />Sending…</> : <><MessageSquare size={13} aria-hidden />{label}</>}
      </button>
      {error && <span role="alert" className="text-xs text-danger-ink">Not sent: {error}</span>}
    </span>
  );
}
