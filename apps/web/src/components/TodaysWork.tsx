import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useRouter } from "@tanstack/react-router";
import { AlarmClock, CalendarDays, CalendarX2, Check, Clock, Files, Mail, PenLine, Receipt, Users, X } from "lucide-react";
import type { Card, ChoiceOption } from "@dayline/contracts";
import { Alert, Button, Indicator, Textarea, cn, toast, useMorphCard } from "@dayline/ui";
import { api, type AgentStatus } from "../lib/api";
import { useSession } from "../lib/session";
import { dateText, relative, inHours, whenText } from "../lib/time";
import { money } from "./Widgets";
import { differs, fieldValues, isDecision, keepPicks, uncertain, submit, type Act, type Values } from "../lib/card-actions";
import { draftForAgent } from "../lib/ask";
import { CardIcon, kindLabel } from "./CardIcon";
import { CardBody } from "../genui/Body";
import { hrefOf } from "../genui/href";
import { StatusPill } from "./StatusPill";

/**
 * Today's work (docs/plans/2026-11-30-todays-work-deck-brainstorm.md): the cards that need you, one at a time. Each
 * is drawn as a small object made from its own facts, with one action that grows into a sheet, the outcome shown on
 * the object, then the next. Founder, 2026-11-30: above the "Needs you" list, five at most, the pick-one field, and
 * the page blurs behind the sheet. Approving stays the person's tap (ADR-019).
 */
const DECK_SIZE = 5;
/** The last step: what is ready to read (briefings, reports), as one folder, as in the reference ("3 summaries to read"). */
const READING = "tw-reading";
function readingCard(reading: Card[]): Card {
  const first = reading[0]!;
  return {
    ...first, id: READING, kind: "report", state: "open", actions: [], onApprove: null, body: null, executionOutcome: null,
    title: reading.length === 1 ? first.title : `${reading.length} things to read`,
    summary: reading.length === 1 ? first.summary : reading.map((c) => c.title).join(" · "),
    links: reading.map((c) => ({ ref: `inbox:card:${c.id}`, kind: "read", meta: { title: c.title } })),
    dueAt: null,
  };
}

type Shape = "slots" | "choice" | "clash" | "letter" | "invoice" | "folder" | "tile";

const choicesOf = (c: Card) => (c.body?.editable?.fields ?? []).filter((f) => f.type === "choice" && (f.options?.length ?? 0) > 1);
const choiceOf = (c: Card) => choicesOf(c)[0] ?? null;
const textFieldsOf = (c: Card) => (c.body?.editable?.fields ?? []).filter((f) => f.type !== "choice");
const refsOf = (c: Card, prefix: string) => c.links.flatMap((l) => ("ref" in l && l.ref.startsWith(prefix) ? [l] : []));

/** Which object a card is drawn as: from its kind, its links and its fields, so nothing new is asked of the agent. */
function shapeOf(c: Card): Shape {
  if (c.kind === "alert" && refsOf(c, "calendar:event:").length >= 2) return "clash";
  const choice = choiceOf(c);
  if (choice) return choice.options!.some((o) => o.at) ? "slots" : "choice";
  if (refsOf(c, "finance:invoice:").length) return "invoice";
  if (c.kind === "draft" || (textFieldsOf(c).length && (c.body?.editable?.channel || c.body?.editable?.recipients?.length))) return "letter";
  if (c.kind === "briefing" || c.kind === "report") return "folder";
  return "tile";
}

/** The step's name in the strip, and the noun the header sentence uses. */
const STEP: Record<Shape, { chip: string; noun: (c: Card) => string }> = {
  slots: { chip: "Time", noun: () => "a time to pick" },
  choice: { chip: "Choice", noun: () => "a choice to make" },
  clash: { chip: "Clash", noun: (c) => c.title },
  letter: { chip: "Draft", noun: () => "a draft to send" },
  invoice: { chip: "Invoice", noun: () => "an invoice" },
  folder: { chip: "Read", noun: (c) => (c.links.length > 1 ? `${c.links.length} things to read` : "something to read") },
  tile: { chip: "", noun: (c) => ({ approval: "an approval", followup: "a follow-up", commitment: "a commitment", alert: c.title, briefing: "something to read", report: "something to read", draft: "a draft" } as Record<Card["kind"], string>)[c.kind] },
};
/** A sentence that is already one (a clash, an alert's title) is not prefixed. */
const sentenceLike = (s: Shape, c: Card) => s === "clash" || (s === "tile" && c.kind === "alert");

function headerLine(c: Card, i: number, n: number) {
  const s = shapeOf(c);
  const noun = STEP[s].noun(c);
  // "Thursday has a clash" is already a sentence, as in the reference: no "Then", and a name keeps its capital.
  if (sentenceLike(s, c)) return noun;
  const overdue = c.dueAt && Date.parse(c.dueAt) < Date.now() ? ", overdue" : "";
  return `${i === 0 ? "Start with" : i === n - 1 && n > 1 ? "Last," : "Then"} ${noun}${overdue}`;
}

/** The one button's words: what tapping it leads to. */
function actionLabel(c: Card) {
  const s = shapeOf(c);
  if (uncertain(c)) return "Check it in the Inbox";
  if (c.state === "executing") return "Your agent is on it";
  if (s === "slots" || s === "choice") return c.title;
  if (s === "clash") return choiceOf(c) ? "Fix the clash" : "See the clash";
  if (s === "letter") return "Review the draft";
  if (s === "invoice") return "Review the invoice";
  if (s === "folder") return "Read it";
  return isDecision(c) ? (c.kind === "approval" ? "Review and approve" : "Review it") : "Open it";
}

const STEP_ICON: Record<Shape, ReactNode> = {
  slots: <CalendarDays size={15} aria-hidden />, choice: <Check size={15} aria-hidden />, clash: <CalendarX2 size={15} aria-hidden />,
  letter: <PenLine size={15} aria-hidden />, invoice: <Receipt size={15} aria-hidden />, folder: <Files size={15} aria-hidden />, tile: null,
};
const stepIcon = (c: Card) => STEP_ICON[shapeOf(c)] ?? <CardIcon kind={c.kind} />;

/** Words swapped in place: the new ones blur in (the reference's label and header changes). */
function SwapText({ text, className }: { text: string; className?: string }) {
  return <span key={text} className={cn("tw-swap", className)}>{text}</span>;
}

// ------------------------------------------------------------------------------------------------ objects

const fmtDay = (iso: string, tz: string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(undefined, { ...o, timeZone: tz }).format(new Date(iso));
const clock = (iso: string, tz: string) => fmtDay(iso, tz, { hour: "numeric", minute: "2-digit" });

/** A desk calendar with up to three slots; the picked one fills ink. */
function SlotsObject({ options, picked, tz }: { options: ChoiceOption[]; picked: string; tz: string }) {
  const shown = options.filter((o) => o.at).slice(0, 3);
  return (
    <div className="tw-obj tw-desk" role="img" aria-label={`Times: ${shown.map((o) => `${fmtDay(o.at!, tz, { weekday: "long", month: "long", day: "numeric" })} at ${clock(o.at!, tz)}${picked === o.value ? ", picked" : ""}`).join("; ")}`}>
      <span className="tw-rings"><i /><i /></span>
      <div className="tw-desk-head"><span>{fmtDay(shown[0]!.at!, tz, { month: "short" })}</span><span>{options[0]?.detail ?? `${options.length} times`}</span></div>
      <div className="tw-desk-days">
        {shown.map((o) => (
          <div key={o.value} className="tw-desk-day">
            <span className="tw-desk-wd">{fmtDay(o.at!, tz, { weekday: "short" })}</span>
            <span className="tw-desk-num">{fmtDay(o.at!, tz, { day: "numeric" })}</span>
            <span className={cn("tw-slot", picked === o.value && "is-picked")}>{clock(o.at!, tz)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function ChoiceObject({ options, picked }: { options: ChoiceOption[]; picked: string }) {
  return (
    <div className="tw-obj tw-choices" role="img" aria-label={`Options: ${options.slice(0, 4).map((o) => `${o.label}${picked === o.value ? ", picked" : ""}`).join("; ")}`}>
      {options.slice(0, 4).map((o) => <span key={o.value} className={cn("tw-choice", picked === o.value && "is-picked")}>{o.label}</span>)}
    </div>
  );
}

/** The day around two overlapping events; a picked new time moves the later one there. */
function ClashObject({ card, tz, moveTo }: { card: Card; tz: string; moveTo: string | null }) {
  const { ws } = useSession();
  const refs = refsOf(card, "calendar:event:").slice(0, 2).map((l) => l.ref);
  const [anchor] = useState(() => card.dueAt ?? choiceOf(card)?.options?.find((o) => o.at)?.at ?? new Date().toISOString());
  const from = new Date(Date.parse(anchor) - 12 * 3_600_000).toISOString();
  const to = new Date(Date.parse(anchor) + 36 * 3_600_000).toISOString();
  const q = useQuery({ queryKey: ["calendar", ws.id, "clash", from, to], queryFn: () => api.op(ws.id, "calendar_list_events", { from, to }), staleTime: 60_000 });
  const evs = refs.map((r) => q.data?.events.find((e) => e.ref === r)).filter((e): e is NonNullable<typeof e> => !!e);
  if (evs.length < 2) {
    const names = refsOf(card, "calendar:event:").map((l) => (l.meta?.title as string | undefined) ?? "").filter(Boolean).join(" · ") || "Two events overlap";
    return <div className="tw-obj tw-tile" role="img" aria-label={`Clash: ${names}`}><CalendarX2 size={30} strokeWidth={1.6} aria-hidden /><span aria-hidden>{names}</span></div>;
  }
  const dur1 = Date.parse(evs[1]!.end) - Date.parse(evs[1]!.start);
  const ymd = (iso: string) => fmtDay(iso, tz, { year: "numeric", month: "numeric", day: "numeric" });
  // A move within the clash's own day and hours shows on the grid; any other leaves its old place and is named under it.
  const span0 = new Date(Math.min(...evs.map((e) => Date.parse(e.start)))).setMinutes(0, 0, 0); // the grid's first hour, as below
  const inGrid = !!moveTo && ymd(moveTo) === ymd(evs[1]!.start) && Date.parse(moveTo) >= span0 - 3_600_000 && Date.parse(moveTo) + dur1 <= span0 + 7 * 3_600_000;
  const away = !!moveTo && !inGrid && Math.abs(Date.parse(moveTo) - Date.parse(evs[1]!.start)) > 60_000 ? moveTo : null;
  const gridMove = inGrid ? moveTo : null;
  const starts = [...evs.map((e) => Date.parse(e.start)), ...(gridMove ? [Date.parse(gridMove)] : [])];
  const ends = [...evs.map((e) => Date.parse(e.end)), ...(gridMove ? [Date.parse(gridMove) + dur1] : [])];
  const hour0 = new Date(Math.min(...starts)); hour0.setMinutes(0, 0, 0);
  const t0 = hour0.getTime() - 3_600_000;
  // Four hours around the clash, more when the new time is later the same day; a move to another day shows its own label.
  const rows = Math.min(8, Math.max(4, Math.ceil((Math.max(...ends) - t0) / 3_600_000)));
  const at = (ms: number) => Math.max(0, Math.min(rows, (ms - t0) / 3_600_000)) * 100 / rows;
  const blocks = evs.map((e, i) => {
    const dur = Date.parse(e.end) - Date.parse(e.start);
    const s = i === 1 && gridMove ? Date.parse(gridMove) : Date.parse(e.start);
    const moved = i === 1 && !!gridMove && Math.abs(Date.parse(gridMove) - Date.parse(e.start)) > 60_000;
    return { e, top: at(s), height: Math.max(9, at(s + dur) - at(s)), moved, gone: i === 1 && !!away, when: moved && gridMove ? gridMove : e.start };
  });
  return (
    <div className="tw-obj tw-day" role="img" aria-label={`${fmtDay(evs[0]!.start, tz, { weekday: "long" })}: ${evs[0]!.title} at ${clock(evs[0]!.start, tz)} overlaps ${evs[1]!.title} at ${clock(evs[1]!.start, tz)}${away ? `. ${evs[1]!.title} moves to ${fmtDay(away, tz, { weekday: "long", month: "long", day: "numeric" })} at ${clock(away, tz)}` : blocks[1]!.moved ? `. ${evs[1]!.title} moves to ${clock(blocks[1]!.when, tz)}` : ""}`}>
      <div className="tw-day-head" aria-hidden>{fmtDay(evs[0]!.start, tz, { weekday: "long" })}</div>
      <div className="tw-day-grid" aria-hidden>
        {Array.from({ length: rows }, (_, i) => <span key={i} className="tw-hour" style={{ top: `${(i * 100) / rows}%` }}>{fmtDay(new Date(t0 + i * 3_600_000).toISOString(), tz, { hour: "numeric" })}</span>)}
        {blocks.map((b, i) => (
          <span key={b.e.id} className={cn("tw-ev", i === 0 ? "tw-ev-a" : "tw-ev-b", b.moved && "is-moved", b.gone && "is-gone")} style={{ top: `${b.top}%`, height: `${b.height}%` }}>
            <b>{b.e.title}</b><small>{clock(b.when, tz)}</small>
          </span>
        ))}
      </div>
      {away && <div className="tw-day-away" aria-hidden><b>{evs[1]!.title}</b><span>{fmtDay(away, tz, { weekday: "short", month: "short", day: "numeric" })}, {clock(away, tz)}</span></div>}
    </div>
  );
}

/** A letter: who it is to and how it starts. */
function LetterObject({ card, values }: { card: Card; values: Values }) {
  const field = textFieldsOf(card)[0];
  const to = recipientsText(card.body?.editable?.recipients ?? []);
  const text = field ? (values[field.name] ?? field.value) : (card.body?.content ?? card.summary ?? "");
  const head = to ? to : (card.body?.editable?.channel ?? "Draft");
  const start = text.replace(/^\s*\*\*(?:To|Subject):[\s\S]*?\n---+\n/, "").replace(/^\s*---+\s*$/gm, "").replace(/[#*_>`|]/g, "").replace(/\s+/g, " ").slice(0, 220);
  return (
    <div className="tw-obj tw-letter" role="img" aria-label={`Draft. ${head}. ${start}`}>
      <div className="tw-letter-to" aria-hidden><Mail size={13} />{head}</div>
      <div className="tw-letter-subject" aria-hidden>{card.title}</div>
      <p className="tw-letter-text" aria-hidden>{start}</p>
    </div>
  );
}

function InvoiceObject({ card }: { card: Card }) {
  const { ws } = useSession();
  const ref = refsOf(card, "finance:invoice:")[0]!.ref;
  const q = useQuery({ queryKey: ["context", ws.id, ref], queryFn: () => api.op(ws.id, "workspace_get_context", { ref }), staleTime: 60_000 });
  const inv = q.data?.found ? (q.data.record as { number?: string; billTo?: string | null; total?: { amount: string }; currency?: string; dueDate?: string | null; status?: string; overdue?: boolean }) : null;
  return (
    <div className="tw-obj tw-invoice" role="img" aria-label={[inv?.number ? `Invoice ${inv.number}` : "Invoice", inv?.billTo, inv?.total ? money(inv.total.amount, inv.currency) : null, inv?.overdue ? "Overdue" : inv?.dueDate ? `Due ${dateText(inv.dueDate)}` : inv?.status].filter(Boolean).join(", ")}>
      <div className="tw-invoice-head"><Receipt size={13} />{inv?.number ? `Invoice ${inv.number}` : "Invoice"}</div>
      <div className="tw-invoice-who">{inv?.billTo ?? (q.isLoading ? "…" : "")}</div>
      <div className="tw-invoice-total">{inv?.total ? money(inv.total.amount, inv.currency) : "—"}</div>
      {inv?.overdue ? <StatusPill role="danger">Overdue</StatusPill> : <div className="tw-invoice-due">{inv?.dueDate ? `Due ${dateText(inv.dueDate)}` : inv?.status ?? ""}</div>}
    </div>
  );
}

/** A folder with one sheet per thing to read. */
function FolderObject({ card }: { card: Card }) {
  const names = card.links.map((l) => ("url" in l ? l.title : (l.meta?.title as string | undefined)) || "").filter(Boolean).slice(0, 3);
  const sheets = names.length ? names : [kindLabel[card.kind]];
  return (
    <div className="tw-obj tw-folder" role="img" aria-label={`To read: ${sheets.join("; ")}`}>
      <div className="tw-folder-back" />
      <div className="tw-papers">{sheets.map((s, i) => { const k = i - (sheets.length - 1) / 2; return <span key={i} className="tw-paper" style={{ ["--i" as string]: k, ["--d" as string]: Math.abs(k) }}><b>{s.slice(0, 18)}</b><i /><i /><i /></span>; })}</div>
      <div className="tw-folder-front" />
    </div>
  );
}

function TileObject({ card }: { card: Card }) {
  return <div className="tw-obj tw-tile" role="img" aria-label={kindLabel[card.kind]}><span className="tw-tile-icon" aria-hidden><CardIcon kind={card.kind} /></span><span aria-hidden>{kindLabel[card.kind]}</span></div>;
}

function CardObject({ card, values, tz, done }: { card: Card; values: Values; tz: string; done: boolean }) {
  const s = shapeOf(card);
  const choice = choiceOf(card);
  const picked = choice ? (values[choice.name] ?? choice.value) : "";
  if (s === "slots") return <SlotsObject options={choice!.options!} picked={picked} tz={tz} />;
  if (s === "choice") return <ChoiceObject options={choice!.options!} picked={picked} />;
  const chose = !!choice && (picked !== choice.value || done);
  if (s === "clash") return <ClashObject card={card} tz={tz} moveTo={chose ? (choice?.options?.find((o) => o.value === picked)?.at ?? null) : null} />;
  if (s === "letter") return <LetterObject card={card} values={values} />;
  if (s === "invoice") return <InvoiceObject card={card} />;
  if (s === "folder") return <FolderObject card={card} />;
  return <TileObject card={card} />;
}

/** Who a draft goes to, short enough for a phone: names up to three, addresses up to two. */
function recipientsText(to: string[]) {
  if (!to.length) return "";
  return to.length <= (to.some((r) => r.includes("@")) ? 2 : 3) ? `To ${to.join(", ")}` : `To ${to[0]} and ${to.length - 1} more`;
}

/** Up to three facts under the caption, each from the card itself. */
function factsOf(card: Card, tz: string): { icon: ReactNode; text: string }[] {
  const s = shapeOf(card);
  const out: { icon: ReactNode; text: string }[] = [];
  const due = card.dueAt ? { icon: <Clock size={13} aria-hidden />, text: Date.parse(card.dueAt) < Date.now() ? `Was due ${relative(card.dueAt)}` : `Due ${relative(card.dueAt)}` } : null;
  const choice = choiceOf(card);
  if (choice) out.push({ icon: <CalendarDays size={13} aria-hidden />, text: `${choice.options!.length} ${s === "slots" || s === "clash" ? "times" : "options"} to choose from` });
  if (s === "clash") {
    if (card.dueAt) out.push({ icon: <Clock size={13} aria-hidden />, text: `${Date.parse(card.dueAt) < Date.now() ? "Started" : "Starts"} ${fmtDay(card.dueAt, tz, { weekday: "short" })} ${clock(card.dueAt, tz)}` });
  }
  const to = recipientsText(card.body?.editable?.recipients ?? []);
  if (to) out.push({ icon: <Users size={13} aria-hidden />, text: to });
  if (s === "letter") {
    const f = textFieldsOf(card)[0];
    const words = f ? f.value.trim().split(/\s+/).filter(Boolean).length : 0;
    if (words) out.push({ icon: <PenLine size={13} aria-hidden />, text: `${words} words` });
  }
  if (s === "folder") {
    const n = Math.max(1, card.links.length);
    out.push({ icon: <Files size={13} aria-hidden />, text: n === 1 ? "1 document" : `${n} documents` });
  }
  if (due && s !== "clash") out.push(due);
  if (!out.length) out.push({ icon: <CardIcon kind={card.kind} />, text: kindLabel[card.kind] });
  return out.slice(0, 3);
}

// ------------------------------------------------------------------------------------------------ the deck

/** The words for a finished step, and whether it can be undone (a reopened card is open again). */
const OUTCOME: Record<Act["action"], { word: string; undo: boolean }> = {
  approve: { word: "Approved", undo: false }, deny: { word: "Denied", undo: false }, done: { word: "Done", undo: true }, dismiss: { word: "Dismissed", undo: true },
  snooze: { word: "Snoozed", undo: false }, retry: { word: "Retrying", undo: false }, reopen: { word: "Reopened", undo: false },
};

export function TodaysWork({ cards, reading, onList, hasAgenda }: { cards: Card[]; reading: Card[]; onList: () => void; hasAgenda: boolean }) {
  const { ws } = useSession();
  const qc = useQueryClient();
  const tz = ws.timezone;
  // The deck is the first five when Today opened: cards arriving later wait in the list, so nothing moves under a thumb.
  const [ids, setIds] = useState<string[] | null>(null);
  useEffect(() => {
    if (ids || (!cards.length && !reading.length)) return;
    setIds([...cards.slice(0, reading.length ? DECK_SIZE - 1 : DECK_SIZE).map((c) => c.id), ...(reading.length ? [READING] : [])]);
  }, [cards, reading, ids]);
  const seen = useRef(new Map<string, Card>());
  for (const c of cards) seen.current.set(c.id, c);
  // The folder keeps the cards it opened with, so "Done" settles exactly what the person saw.
  const readingAt = useRef<Card[] | null>(null);
  /** The next deck: what still needs you once this one is done. */
  const dealAgain = () => { readingAt.current = null; setHandled({}); setValues({}); setAt(0); setIds(null); };
  if (!readingAt.current && reading.length) readingAt.current = reading.slice(0, 8);
  if (readingAt.current) seen.current.set(READING, readingCard(readingAt.current));
  const deck = (ids ?? []).map((id) => seen.current.get(id)).filter((c): c is Card => !!c);
  const [handled, setHandled] = useState<Record<string, string>>({});
  // A card that left "needs you" without a tap here (handled in the Inbox, by the agent, expired) is done here too.
  const live = new Set([...cards.map((c) => c.id), ...(readingAt.current?.some((c) => reading.some((r) => r.id === c.id)) ? [READING] : [])]);
  // An approved call that came back failed needs the person again, whatever was tapped here.
  const outcome = (c: Card) => (live.has(c.id) && c.state === "open" && c.executionOutcome === "error" ? null : handled[c.id] ?? (live.has(c.id) ? null : "Handled"));
  const [at, setAt] = useState(0);
  const cur = deck[Math.min(at, deck.length - 1)];
  const remaining = deck.filter((c) => !outcome(c));
  const allDone = !!ids && deck.length > 0 && remaining.length === 0;
  const [values, setValues] = useState<Record<string, Values>>({});
  // Only what the person set is kept, over the card as it is now: a republish brings its new choices into an open sheet.
  const valuesOf = (c: Card) => ({ ...fieldValues(c), ...keepPicks(c, values[c.id] ?? {}) });
  const setValue = (c: Card, name: string, v: string) => setValues((all) => ({ ...all, [c.id]: { ...all[c.id], [name]: v } }));

  const [view, setView] = useState<"button" | "sheet">("button");
  const advance = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(advance.current), []);
  const sheetId = useId();
  const card = useMorphCard({ rest: "button", value: view, onValueChange: setView });
  // The page behind the sheet blurs (founder, 2026-11-30), as it does behind "+ New".
  useEffect(() => {
    if (!card.open) return;
    const root = document.documentElement;
    root.dataset.deckOpen = "";
    return () => { delete root.dataset.deckOpen; };
  }, [card.open]);

  // A step chosen by hand wins over the pending auto-advance (Fable QA 6).
  const go = (i: number) => { if (view === "button" && i >= 0 && i < deck.length) { clearTimeout(advance.current); setAt(i); } };
  const nextOpen = (from: number) => { for (let k = 1; k <= deck.length; k++) { const j = (from + k) % deck.length; if (!outcome(deck[j]!)) return j; } return -1; };


  const act = useMutation({
    mutationFn: async ({ c, a }: { c: Card; a: Act }) => {
      if (c.id !== READING) return submit(ws.id, c, a, valuesOf(c));
      // The folder: each card in it, as the person saw it.
      // One the agent has rewritten since stays, and the folder shows it as it is now.
      const inside = (readingAt.current ?? []).filter((r) => reading.some((x) => x.id === r.id));
      const did = await Promise.allSettled(inside.map((r) => api.act(ws.id, r.id, { action: a.action, expected_version: r.version, ...(a.until ? { until: a.until } : {}) })));
      const left = inside.filter((_, i) => did[i]!.status === "rejected");
      if (left.length) {
        const fresh = (await qc.fetchQuery({ queryKey: ["inbox", ws.id, "reading-again", Date.now()], queryFn: () => api.inbox(ws.id, "ready"), gcTime: 0 })).cards;
        readingAt.current = left.map((r) => fresh.find((x) => x.id === r.id) ?? r);
        const did1 = did.flatMap((x) => (x.status === "fulfilled" ? [{ id: x.value.card.id, version: x.value.card.version }] : []));
        throw Object.assign(new Error(`${left.length === 1 ? `"${left[0]!.title}" changed` : `${left.length} of these changed`} since you opened this. Have another look.`), { back: did1 });
      }
      return { card: c, also: did.flatMap((x) => (x.status === "fulfilled" ? [{ id: x.value.card.id, version: x.value.card.version }] : [])) };
    },
    onSuccess: (r, { c, a }) => {
      const o = OUTCOME[a.action];
      setHandled((h) => ({ ...h, [c.id]: o.word }));
      setView("button");
      qc.invalidateQueries({ queryKey: ["inbox", ws.id] });
      const back = "also" in r ? r.also : [{ id: c.id, version: r.card.version }]; // the folder brings back every card in it
      toast(o.word, o.undo ? { duration: 5000, action: { label: "Undo", onClick: () => {
        Promise.all(back.map((x) => api.act(ws.id, x.id, { action: "reopen", expected_version: x.version })))
          .then(() => { setHandled((h) => { const n = { ...h }; delete n[c.id]; return n; }); qc.invalidateQueries({ queryKey: ["inbox", ws.id] }); })
          .catch((e: Error) => toast.error(`Couldn't undo: ${e.message}`));
      } } } : { duration: 3000 });
      // The sheet folds, the object shows the outcome, then the next one comes in.
      const i = deck.indexOf(c);
      clearTimeout(advance.current);
      advance.current = setTimeout(() => { const j = nextOpen(i); if (j >= 0) setAt(j); }, 900);
    },
    onError: (e: Error & { back?: { id: string; version: number }[] }) => {
      // Some of the folder went before one didn't: those can still be brought back.
      const back = e.back ?? [];
      toast.error(e.message, back.length ? { duration: 8000, action: { label: `Undo the other${back.length === 1 ? "" : ` ${back.length}`}`, onClick: () => void
        Promise.all(back.map((x) => api.act(ws.id, x.id, { action: "reopen", expected_version: x.version })))
          .then(() => qc.invalidateQueries({ queryKey: ["inbox", ws.id] })).catch((err: Error) => toast.error(`Couldn't undo: ${err.message}`)) } } : undefined);
      qc.invalidateQueries({ queryKey: ["inbox", ws.id] });
    },
  });

  const rt = useQuery({ queryKey: ["runtime", ws.id], queryFn: () => api.runtime(ws.id) });
  const status = useQuery({ queryKey: ["agent-status", ws.id], queryFn: () => api.agentStatus(ws.id), enabled: !!rt.data?.configured && allDone });

  // ← and → move between steps; on the step strip the focus moves with them (WAI-ARIA tabs).
  const onKey = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement;
    if (view !== "button" || t.closest("input, textarea, select, [contenteditable]")) return;
    const to = e.key === "ArrowRight" ? at + 1 : e.key === "ArrowLeft" ? at - 1 : e.key === "Home" ? 0 : e.key === "End" ? deck.length - 1 : null;
    if (to === null || to < 0 || to >= deck.length) return;
    e.preventDefault();
    go(to);
    if (t.getAttribute("role") === "tab") document.getElementById(`tw-step-${deck[to]!.id}`)?.focus();
  };
  // A swipe across the stage moves between steps (phones).
  const swipe = useRef<{ x: number; y: number } | null>(null);

  if (!ids || !deck.length || !cur) return null;
  const n = deck.length;
  const more = cards.filter((c) => !ids.includes(c.id)).length;
  // The folder shows at most eight items. A later report also waits outside this deck.
  const moreToRead = reading.some((r) => !ids.includes(READING) || !readingAt.current?.some((item) => item.id === r.id));
  const finish = more || moreToRead ? "More to review" : "All done";
  const announce = allDone ? `${finish}, ${n} handled` : `${at + 1} of ${n}: ${cur.title}`;

  return (
    <section className="tw" aria-labelledby="tw-title" onKeyDown={onKey}>
      <div className="tw-head">
        <div className="min-w-0">
          <h2 id="tw-title" className="tw-title"><SwapText text={allDone ? finish : "Today's work"} /></h2>
          <p className="tw-sub"><SwapText text={allDone ? `${deck.length} ${deck.length === 1 ? "thing" : "things"} handled` : headerLine(cur, at, n)} /></p>
        </div>
        {!allDone && <span className="tw-count">{at + 1} of {n}</span>}
      </div>

      <Indicator.Root role="tablist" aria-label="Today's work" trigger="press" value={allDone ? "" : cur.id} onValueChange={(v) => go(deck.findIndex((c) => c.id === v))} className="tw-steps">
        <Indicator.Thumb className="tw-steps-thumb" />
        {deck.map((c, i) => {
          const active = !allDone && i === at;
          return (
            <Indicator.Item key={c.id} id={`tw-step-${c.id}`} value={c.id} role="tab" aria-selected={active} aria-label={`${i + 1}: ${c.title}${outcome(c) ? ` (${outcome(c)})` : ""}`}
              aria-controls="tw-stage" tabIndex={active || (allDone && i === 0) ? 0 : -1} className={cn("tw-step dl-hit", active && "is-active", outcome(c) && "is-done")}>
              {stepIcon(c)}
              <span className="tw-step-label" aria-hidden={!active}><span>{STEP[shapeOf(c)].chip || kindLabel[c.kind]}</span></span>
              {outcome(c) && <span className="tw-step-check" aria-hidden><Check size={9} strokeWidth={3} /></span>}
            </Indicator.Item>
          );
        })}
      </Indicator.Root>

      {/* The panel holds the drawing (described for screen readers) and its caption and facts. */}
      <div id="tw-stage" className="tw-panel" role="tabpanel" tabIndex={0} aria-labelledby={allDone ? "tw-title" : `tw-step-${cur.id}`}>
      <div className="tw-stage" onPointerDown={(e) => { swipe.current = { x: e.clientX, y: e.clientY }; }}
        onPointerUp={(e) => { const s = swipe.current; swipe.current = null; if (!s) return; const dx = e.clientX - s.x; if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(e.clientY - s.y)) go(at + (dx < 0 ? 1 : -1)); }}>
        {allDone ? (
          <div className="tw-slot-wrap is-current"><div className="tw-obj tw-tile tw-alldone" role="img" aria-label={finish}><Check size={30} strokeWidth={2.2} aria-hidden /></div></div>
        ) : deck.map((c, i) => {
          const off = i - at;
          if (Math.abs(off) > 1) return null;
          // A tap on a peeking neighbour goes to it; the step tabs are the keyboard and screen-reader path to the same.
          return (
            // unslop-anything-ignore clickable-div
            <div key={c.id} className={cn("tw-slot-wrap", off === 0 && "is-current")} style={{ ["--off" as string]: off }}
              onClick={off !== 0 ? () => go(i) : undefined} aria-hidden={off !== 0}>
              <CardObject card={c} values={valuesOf(c)} tz={tz} done={!!outcome(c)} />
              {outcome(c) && <span className="tw-done-badge"><StatusPill role="ok">{outcome(c)}</StatusPill></span>}
            </div>
          );
        })}
      </div>

      <div className="tw-caption">
        <span className="sr-only" role="status">{announce}</span>
        {allDone ? (
          <>
            <p className="tw-cap-title"><SwapText text={more ? `${more} more ${more === 1 ? "needs" : "need"} you` : moreToRead ? "There's more to read in your Inbox." : "Nothing else needs you"} /></p>
            {!more && !moreToRead && <p className="tw-cap-sub">{nextWakeLine(status.data, tz, !!rt.data?.configured)}</p>}
          </>
        ) : (
          <>
            <p className="tw-cap-title"><SwapText text={cur.title} /></p>
            {cur.summary && <p className="tw-cap-sub"><SwapText text={cur.summary} /></p>}
            <ul className="tw-facts">{factsOf(cur, tz).map((f, i) => <li key={i}>{f.icon}<SwapText text={f.text} /></li>)}</ul>
          </>
        )}
      </div>
      </div>

      <div className="tw-act">
        {allDone ? (more ? (
          <Button variant="primary" className="tw-main" onClick={dealAgain}>Take the next {Math.min(more, DECK_SIZE)}</Button>
        ) : moreToRead ? (
          <Button asChild variant="primary" className="tw-main"><Link to="/inbox" search={{ view: "ready", card: undefined }}>Open Ready</Link></Button>
        ) : hasAgenda ? (
          <Button variant="primary" className="tw-main" onClick={() => document.getElementById("agenda")?.scrollIntoView({ behavior: "smooth", block: "start" })}>
            <CalendarDays size={15} aria-hidden />See today's agenda
          </Button>
        ) : null) : (() => {
          const nextI = outcome(cur) ? nextOpen(at) : at;
          const shown = deck[nextI] ?? cur;
          return (
            <div className="dl-morph-scene tw-scene">
              <button {...card.props("button")} type="button" className="tw-main tw-main-btn" aria-haspopup={outcome(cur) ? undefined : "dialog"} aria-expanded={outcome(cur) ? undefined : card.open}
                aria-controls={card.open ? sheetId : undefined}
                onClick={() => { clearTimeout(advance.current); if (outcome(cur)) { if (nextI >= 0) setAt(nextI); } else setView("sheet"); }}>
                {stepIcon(shown)}<SwapText text={actionLabel(shown)} />
              </button>
              <div {...card.props("sheet")} id={sheetId} role="dialog" aria-label={actionLabel(cur)} className="dl-morph-card tw-sheet">
                <Sheet key={cur.id} card={cur} inside={cur.id === READING ? readingAt.current ?? [] : null} values={valuesOf(cur)} onValue={(k, v) => setValue(cur, k, v)} busy={act.isPending}
                  onClose={() => setView("button")} onAct={(a) => act.mutate({ c: cur, a })} />
              </div>
            </div>
          );
        })()}
      </div>

      <div className="tw-foot">
        <button type="button" className="tw-link" onClick={onList}>See all as a list</button>
        {more > 0 && <><span aria-hidden>·</span><Link to="/inbox" search={{ view: "needs_me", card: undefined }} className="tw-link">and {more} more in the Inbox</Link></>}
      </div>
    </section>
  );
}

function nextWakeLine(s: AgentStatus | undefined, tz: string, configured: boolean) {
  if (!configured || !s) return "";
  const w = s.nextWake;
  if (!w || w.reason === "off") return "Your agent checks in when you ask.";
  if (w.reason === "running") return "Your agent is checking now.";
  if (w.at && Date.parse(w.at) > Date.now()) return `Your agent looks again at ${clock(w.at, tz)}.`;
  return "";
}

type ChoiceFieldDef = ReturnType<typeof choicesOf>[number];
/** One choice as a radio group; the arrow keys move and pick. */
function ChoiceField({ field, picked, first, onPick }: { field: ChoiceFieldDef; picked: string; first: boolean; onPick: (v: string) => void }) {
  const options = field.options!;
  return (
    <Indicator.Root role="radiogroup" aria-label={field.label} trigger="press" value={picked} onValueChange={onPick} className="tw-options">
      <Indicator.Thumb className="tw-options-thumb" />
      {options.map((o) => (
        <Indicator.Item key={o.value} value={o.value} role="radio" aria-checked={o.value === picked} className="tw-option" tabIndex={o.value === picked ? 0 : -1} data-autofocus={first && o.value === picked ? true : undefined}
          onKeyDown={(e) => {
            const i = options.findIndex((x) => x.value === picked);
            const to = e.key === "ArrowDown" || e.key === "ArrowRight" ? i + 1 : e.key === "ArrowUp" || e.key === "ArrowLeft" ? i - 1 : null;
            if (to === null) return;
            e.preventDefault();
            const next = options[(to + options.length) % options.length]!;
            onPick(next.value);
            (e.currentTarget.parentElement?.querySelector(`[data-value="${CSS.escape(next.value)}"]`) as HTMLElement | null)?.focus();
          }} data-value={o.value}>
          {o.detail && <small>{o.detail}</small>}<span>{o.label}</span>
        </Indicator.Item>
      ))}
    </Indicator.Root>
  );
}

/** What the action button grows into: the choice, the draft, or the card to read, and the one confirming tap. */
function Sheet({ card, inside, values, onValue, busy, onClose, onAct }: {
  card: Card; inside: Card[] | null; values: Values; onValue: (name: string, v: string) => void; busy: boolean; onClose: () => void; onAct: (a: Act) => void;
}) {
  const choices = choicesOf(card);
  const choice = choices[0] ?? null;
  const texts = textFieldsOf(card);
  const approveLabel = card.actions.find((a) => a.kind === "approve")?.label;
  const router = useRouter();
  const { ws } = useSession();
  const decision = isDecision(card) || !!card.onApprove || !!choice;
  const working = card.state === "executing" && !uncertain(card);
  const stuck = uncertain(card) || working;
  const picked = choice ? (values[choice.name] ?? choice.value) : "";
  const pickedLabel = choice?.options?.find((o) => o.value === picked)?.label ?? "";
  // The agent said something is missing (body.missing): Approve waits, and the gap goes back to the agent in one tap.
  const missing = card.body?.missing ?? [];
  const confirm = stuck ? null
    : choice ? `${approveLabel ?? (card.onApprove || isDecision(card) ? "Approve" : "Choose")}${choices.length > 1 ? "" : `: ${pickedLabel}`}`
    : decision ? (approveLabel ?? (card.kind === "commitment" ? "Track it" : "Approve"))
    : (card.actions.find((a) => a.kind === "done")?.label ?? "Done");
  return (
    <div className="tw-sheet-inner">
      <div className="tw-sheet-head">
        <span className="tw-sheet-chip">{stepIcon(card)}{actionLabel(card)}</span>
        <button type="button" className="tw-x dl-hit" aria-label="Close" onClick={onClose}><X size={15} aria-hidden /></button>
      </div>
      <div className="tw-sheet-body">
        {missing.length > 0 && (
          <div className="tw-missing" role="note">
            <StatusPill role="warn">Missing</StatusPill>
            <ul>{missing.map((m) => <li key={m}>{m}</li>)}</ul>
            <button type="button" className="tw-link" onClick={() => void draftForAgent(`For "${card.title}": ${missing.map((m) => `${m}: `).join("; ")}`)}>Tell your agent</button>
          </div>
        )}
        {working ? <Alert variant="note">Your agent is doing this now. It shows here as done when it reports back.</Alert>
          : stuck && <Alert variant="note">Your agent may already have done this. Check it in the Inbox before doing anything else.</Alert>}
        {/* Every choice the approval carries, each named when there is more than one (a day plan has one per task). */}
        {choices.map((c, k) => (
          <div key={c.name} className="tw-choice-set">
            {choices.length > 1 && <span className="tw-choice-label">{c.label}</span>}
            <ChoiceField field={c} picked={values[c.name] ?? c.value} first={k === 0} onPick={(v) => onValue(c.name, v)} />
          </div>
        ))}
        {/* A clash with a new time to pick still names its meetings, so they can be checked before approving. */}
        {choice && shapeOf(card) === "clash" && (
          <ul className="tw-rows">
            {refsOf(card, "calendar:event:").flatMap((l) => { const href = hrefOf(l.ref); return href ? [{ l, href }] : []; }).map(({ l, href }) => (
              <li key={l.ref}><a href={href} className="tw-row" onClick={(e) => { e.preventDefault(); router.history.push(href); }}><span className="tw-row-icon"><CalendarDays size={15} aria-hidden /></span><span className="min-w-0"><b>{(l.meta?.title as string | undefined) ?? l.ref}</b></span></a></li>
            ))}
          </ul>
        )}
        {texts.map((f) => (
          <label key={f.name} className="tw-field">
            <span>{f.label}</span>
            <Textarea value={values[f.name] ?? f.value} onChange={(e) => onValue(f.name, e.target.value)} className="max-h-[40vh] min-h-24 [field-sizing:content]" disabled={stuck} />
          </label>
        ))}
        {inside && (
          <ul className="tw-rows">
            {inside.map((r) => (
              <li key={r.id}>
                <Link to="/inbox" search={{ view: "all", card: r.id }} className="tw-row">
                  <span className="tw-row-icon"><CardIcon kind={r.kind} /></span>
                  <span className="min-w-0"><b>{r.title}</b>{r.summary && <small>{r.summary}</small>}</span>
                  {r.dueAt && <span className="tw-row-when">{relative(r.dueAt)}</span>}
                </Link>
              </li>
            ))}
          </ul>
        )}
        {(card.kind === "report" || card.kind === "briefing") && card.writtenAt && <p className="m-0 text-[12.5px] text-ink-muted">As of {whenText(card.writtenAt, ws.timezone)}</p>}
        {/* An integration call's body lists what it sends besides the fields: it is always shown before Approve (Codex review). */}
        {!inside && !choice && (!texts.length || card.onApprove?.integration) && (card.body?.content ? <div className="tw-read"><CardBody format={card.body.format} content={card.body.content} card={card} /></div> : (
          <>
            {card.summary && <p className="m-0 text-sm text-ink-muted">{card.summary}</p>}
            {refsOf(card, "").some((l) => hrefOf(l.ref)) && (
              <ul className="tw-rows">
                {refsOf(card, "").flatMap((l) => { const href = hrefOf(l.ref); return href ? [{ l, href }] : []; }).map(({ l, href }) => (
                  <li key={l.ref}><a href={href} className="tw-row" onClick={(e) => { e.preventDefault(); router.history.push(href); }}><span className="tw-row-icon"><CalendarDays size={15} aria-hidden /></span><span className="min-w-0"><b>{(l.meta?.title as string | undefined) ?? l.ref}</b></span></a></li>
                ))}
              </ul>
            )}
          </>
        ))}
        {card.onApprove && !stuck && (card.onApprove.integration
          ? <p className="tw-will"><strong>On approve,</strong> {card.onApprove.instruction}</p>
          : <p className="tw-will"><strong>On approve, your agent will</strong> {card.onApprove.instruction[0]!.toLowerCase() + card.onApprove.instruction.slice(1)}</p>)}
        {differs(card, values) && texts.length > 0 && <p className="tw-will">Your edits are saved when you {decision ? "approve" : "mark it done"}.</p>}
      </div>
      <div className="tw-sheet-foot">
        {confirm ? (
          <Button variant="primary" className="tw-confirm" disabled={busy || (decision && missing.length > 0)} data-autofocus={choice ? undefined : true}
            onClick={() => onAct({ action: decision ? "approve" : "done" })}>
            {busy ? "Working…" : decision && missing.length ? `Waiting for ${missing.length === 1 ? missing[0] : `${missing.length} things`}` : <SwapText text={confirm} />}
          </Button>
        ) : (
          <Link to="/inbox" search={{ view: "all", card: card.id }} className="tw-confirm tw-confirm-link">Open it in the Inbox</Link>
        )}
        <div className="tw-sheet-more">
          {!stuck && <button type="button" className="tw-link" disabled={busy} onClick={() => onAct({ action: "snooze", until: inHours(3) })}><AlarmClock size={13} aria-hidden />Not now</button>}
          {!stuck && card.kind === "approval" && card.state === "open" && <button type="button" className="tw-link" disabled={busy} onClick={() => onAct({ action: "deny" })}>Deny</button>}
          {!stuck && <button type="button" className="tw-link" disabled={busy} onClick={() => onAct({ action: "dismiss" })}>Dismiss</button>}
          {!stuck && !inside && <Link to="/inbox" search={{ view: "all", card: card.id }} className="tw-link ml-auto">Open in Inbox</Link>}
        </div>
      </div>
    </div>
  );
}

