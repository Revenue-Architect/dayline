import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import { AlarmClock, ArrowLeft, ArrowUpRight, Check, ChevronDown, Circle, CircleCheck, LayoutDashboard, MessageSquare, X } from "lucide-react";
import { CardKind, type Card } from "@dayline/contracts";
import { Alert, Badge, Button, EmptyState, Field, Kbd, MenuItem, MenuLabel, MorphButton, MorphPopover, SegmentedTabs, SwipeRow, Textarea, buttonVariants, chipClass, cn, listCardClass, toast } from "@dayline/ui";
import { api, ApiError } from "../lib/api";
import { relative, inHours, shortWhen, snoozePresets, whenText } from "../lib/time";
import { useSession } from "../lib/session";
import { useMedia } from "../lib/media";
import { CardOutcome, CardRowContent } from "../components/CardRow";
import { ConfirmButton } from "../components/ConfirmButton";
import { markReadySeen, tookText, useReadyNew } from "../lib/agent-run";
import { RecordActivityPanel, RecordAgentActions } from "../components/RecordAssist";
import { CardIcon, kindLabel } from "../components/CardIcon";
import { CardBody } from "../genui/Body";
import { kindMeta } from "../components/LinkPicker";
import { hrefOf } from "../genui/href";
import { useModules } from "../lib/modules";
import { linkedOf } from "../lib/context";
import { LinkedRecords } from "../components/LinkedRecords";
import { newKey } from "../lib/key";
import { draftForAgent } from "../lib/ask";
import { StatusPill } from "../components/StatusPill";
import { differs, fieldValues, isDecision, isOpen, keepPicks, primaryOf, submit, uncertain, type Act as CardAct, type Values } from "../lib/card-actions";

interface LinkView { key: string; web: boolean; href: string; label: string; ref?: string }
/** A short name for a linked Dayline record when the link has no title. */
const recordLabel = (ref: string) => ({ "tasks:task": "Task", "notes:note": "Note", "inbox:card": "Card" } as Record<string, string>)[ref.split(":").slice(0, 2).join(":")] ?? "Record";


type View = "needs_me" | "ready" | "archive" | "all";
const views: { value: View; label: string }[] = [{ value: "needs_me", label: "Needs you" }, { value: "ready", label: "Ready" }, { value: "all", label: "All open" }, { value: "archive", label: "Done" }];

type Act = CardAct;
/** Dismissal reasons, in words the agent can read back and learn from (FR-IN-11). */
const DISMISS_REASONS = ["Not useful", "Already handled", "Wrong or out of date", "Don't want cards like this"] as const;
/** Unsaved edits, kept per card so they survive the detail unmounting (a swipe, Undo, switching cards). */
type Kept = { version: number; base: Values; draft: Values };
type DraftStore = Map<string, Kept>;

/** Kept edits on top of the card as it is now: fields the person changed win, the rest (and new ones) are the agent's latest. */
function rebase(card: Card, kept: Kept): Values {
  const latest = fieldValues(card);
  const draft = keepPicks(card, kept.draft);
  return Object.fromEntries(Object.keys(latest).map((k) => [k, draft[k] !== undefined && draft[k] !== kept.base[k] ? draft[k]! : latest[k]!]));
}

/**
 * Single-letter triage shortcuts (FR-IN-8) act only while focus is on the Inbox itself (WCAG 2.1.4),
 * never with a modifier (Ctrl+A is select-all) and never while typing.
 */
function triageKey(e: KeyboardEvent): boolean {
  if (e.ctrlKey || e.metaKey || e.altKey) return false;
  const t = e.target as HTMLElement;
  if (t.closest("input, textarea, select, [contenteditable]")) return false;
  return t === document.body || !!t.closest("#inbox-panel, .page-head");
}

/** The card rules (primary action, submit with edits) are shared with Today's work: lib/card-actions.ts. */

const UNDO_MS = 5000;

export function InboxScreen() {
  const { ws, openDrawer } = useSession();
  const qc = useQueryClient();
  const search = useSearch({ from: "/inbox" });
  const nav = useNavigate({ from: "/inbox" });
  const view = search.view;
  const kind = search.kind;
  const activeKinds = useMemo(() => (kind ? kind.split(",") as Card["kind"][] : []), [kind]);
  const [kindOpen, setKindOpen] = useState(false);
  const phone = useMedia("(max-width: 767px)");
  const q = useInfiniteQuery({
    queryKey: ["inbox", ws.id, view, kind ?? ""],
    queryFn: ({ pageParam }) => api.inbox(ws.id, view, { kind, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  // Ready says how many results came since it was last shown here; showing the list clears it (ADR-060).
  const readyNew = useReadyNew();
  const tabs = views.map((v) => (v.value === "ready" && readyNew > 0 && view !== "ready" ? { ...v, badge: `${readyNew} new` } : v));
  // On a phone an open card covers the list, so a notification for one result doesn't clear the others.
  const listShown = !(phone && search.card);
  useEffect(() => { if (view === "ready" && !kind && listShown && q.data) markReadySeen(ws.id, q.data.pages.flatMap((p) => p.cards)); }, [view, kind, listShown, q.data, ws.id]);
  const drafts = useRef<DraftStore>(new Map());
  // Swiped cards are hidden while their Undo toast is up; the action is sent only when it closes.
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const allCards = useMemo(() => {
    const seen = new Set<string>();
    const out: Card[] = [];
    for (const page of q.data?.pages ?? []) {
      for (const c of page.cards) {
        if (!seen.has(c.id)) { seen.add(c.id); out.push(c); }
      }
    }
    return out;
  }, [q.data?.pages]);
  const cards = allCards.filter((c) => !pending.has(c.id));
  // A card asked for by link (search, a record's timeline) that this view never listed, such as a finished
  // one or one on a later page, is read by id; a card that left the list after an action falls back to the
  // first one as before (Codex QA Q3).
  // The card this screen selected itself (a row, the keys, the next card after an action); any other card id in
  // the address came from outside (search, a record's timeline) and is read by id even if it was listed before.
  const selfPicked = useRef<string | null>(null);
  const listed = cards.find((c) => c.id === search.card);
  const neverListed = !!search.card && !listed && search.card !== selfPicked.current && !pending.has(search.card);
  const asked = useQuery({
    queryKey: ["inbox", ws.id, "card", search.card],
    enabled: neverListed && !q.isLoading,
    retry: false,
    queryFn: () => api.card(ws.id, search.card!),
  });
  const selected = listed ?? (neverListed ? asked.data?.card ?? null : cards[0] ?? null);

  const select = (c: Card | undefined) => { if (c) { selfPicked.current = c.id; void nav({ search: { view, kind, card: c.id }, replace: true }); } };
  // MorphPopover pushes a history entry while open (so Back closes it) and pops it on close.
  // Navigating first would be undone by that pop, so close first and update search params in onDidClose.
  const pendingKind = useRef<{ value: Card["kind"] | undefined } | null>(null);
  const pickKind = (next: Card["kind"] | undefined) => { pendingKind.current = { value: next }; setKindOpen(false); };
  const openInChat = (cardId: string) => {
    if (search.card !== cardId) nav({ search: { view, kind, card: cardId }, replace: true });
    openDrawer();
  };

  const swipe = (card: Card, dir: "right" | "left") => {
    const p = dir === "right" ? primaryOf(card) : { act: "snooze" as const, done: "Snoozed for 3 hours" };
    if (!p || (dir === "right" && card.onApprove)) return; // proposals: approve only from the open card (ADR-019)
    if (dir === "right" && p.act === "approve" && (card.body?.missing?.length ?? 0) > 0) return; // waiting for what is missing (Fable QA)
    // The Assistant's context follows the URL: don't leave it pointing at a card that is gone.
    if (search.card === card.id) nav({ search: { view, kind, card: undefined }, replace: true });
    setPending((s) => new Set(s).add(card.id));
    const release = () => setPending((s) => { const n = new Set(s); n.delete(card.id); return n; });
    let settled = false;
    const commit = async () => {
      if (settled) return;
      settled = true;
      const a: Act = p.act === "snooze" ? { action: "snooze", until: inHours(3) } : { action: p.act };
      const kept = drafts.current.get(card.id);
      try {
        await submit(ws.id, card, a, kept ? rebase(card, kept) : undefined);
        if (a.action !== "snooze") drafts.current.delete(card.id); // a snoozed card comes back with its edits
      } catch (e) {
        toast(e instanceof ApiError && e.code === "CONFLICT_STATE" ? "That card changed, so nothing was done. Check it again." : `Couldn't do that: ${(e as Error).message}`);
      }
      await qc.invalidateQueries({ queryKey: ["inbox", ws.id] });
      release();
    };
    const undo = () => { if (!settled) { settled = true; release(); } };
    // One deadline: sonner's own timer (it pauses while the toast is touched or the tab is hidden). The
    // toast can't be swiped away, so nothing goes out before the five seconds are up; Undo is the way out.
    toast(p.done, { duration: UNDO_MS, dismissible: false, onAutoClose: commit, action: { label: "Undo", onClick: undo } });
  };

  // Arriving from the rail, put focus on the Inbox so its shortcuts work at once.
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const at = document.activeElement;
    if (!at || at === document.body || at.closest(".rail")) panel.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!triageKey(e)) return;
      const i = selected ? cards.findIndex((c) => c.id === selected.id) : -1;
      if (e.key === "j" || e.key === "ArrowDown") { e.preventDefault(); select(cards[Math.min(i + 1, cards.length - 1)]); }
      if (e.key === "k" || e.key === "ArrowUp") { e.preventDefault(); select(cards[Math.max(i - 1, 0)]); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [cards, selected?.id]);

  const kindTriggerLabel = activeKinds.length === 0 ? "All kinds" : activeKinds.length === 1 ? kindLabel[activeKinds[0]!] : `${activeKinds.length} kinds`;

  return (
    <>
      <header className={"page-head" + (search.card ? " has-detail" : "")}>
        <h1>Inbox</h1>
        <div className="tools">
          <SegmentedTabs label="Inbox views" idPrefix="inbox-view" panelId="inbox-panel" value={view} items={tabs} onChange={(v) => nav({ search: { view: v, kind, card: undefined } })} />
          <MorphPopover
            open={kindOpen}
            onOpenChange={setKindOpen}
            panelWidth={220}
            panelLabel="Filter by kind"
            panelId="inbox-kind-filter"
            onDidClose={() => { const p = pendingKind.current; pendingKind.current = null; if (p) void nav({ search: { view, kind: p.value, card: undefined } }); }}
            triggerProps={{
              className: buttonVariants({
                variant: "secondary",
                className: cn("gap-1.5 text-[13px]", kind ? "border-ink text-ink" : "text-ink-muted"),
              }),
              "aria-label": kind ? `Filter by kind: ${kindTriggerLabel}` : "Filter by kind",
            }}
            trigger={<>{kindTriggerLabel}<ChevronDown size={14} aria-hidden className="-mr-0.5 text-ink-faint" /></>}
          >
            <MenuLabel>Kind</MenuLabel>
            <MenuItem aria-current={!kind || undefined} hint={!kind ? <Check size={14} aria-hidden /> : undefined} onClick={() => pickKind(undefined)}>All kinds</MenuItem>
            {CardKind.options.map((k) => {
              const active = activeKinds.includes(k);
              return (
                <MenuItem key={k} aria-current={active || undefined} hint={active ? <Check size={14} aria-hidden /> : undefined} onClick={() => pickKind(k)}>
                  <span className="inline-flex items-center gap-2"><CardIcon kind={k} />{kindLabel[k]}</span>
                </MenuItem>
              );
            })}
          </MorphPopover>
        </div>
      </header>
      <div className="page-body outline-none" id="inbox-panel" ref={panel} tabIndex={-1} role="tabpanel" aria-labelledby={`inbox-view-${view}`}>
        {q.error && <Alert variant="error" className="mb-3.5">Couldn't load the Inbox. {(q.error as Error).message}</Alert>}
        {!q.isLoading && cards.length === 0 && !selected ? (
          <EmptyState action={kind ? <Button size="sm" variant="ghost" onClick={() => pickKind(undefined)}>Show all kinds</Button> : undefined}>{kind ? "No matching cards." : view === "needs_me" ? "Nothing needs you right now." : view === "archive" ? "Nothing finished yet." : "No cards here yet."}</EmptyState>
        ) : (
          <div className="inbox">
            <div className={"list-col flex flex-col gap-2" + (search.card ? " has-detail" : "")}>
              <div className="flex flex-col gap-2" role="listbox" aria-label="Cards">
                {cards.map((c) => {
                  const primary = primaryOf(c);
                  const row = (
                    <button role="option" aria-selected={selected?.id === c.id} aria-current={selected?.id === c.id} className={listCardClass({ selected: !phone && selected?.id === c.id })} onClick={() => select(c)}>
                      <CardRowContent card={c} />
                    </button>
                  );
                  return phone && isOpen(c) && !uncertain(c) ? (
                    <SwipeRow key={c.id} onSwipe={(d) => swipe(c, d)}
                      // A proposal is never approved from the list: the person sees the payload and the agent's
                      // instruction first (ADR-019). Its row offers snooze only; approve in the open card.
                      right={primary && primary.act !== "retry" && !c.onApprove ? { label: primary.label, icon: <Check size={16} aria-hidden />, className: "bg-ink" } : undefined}
                      left={{ label: "Snooze 3h", icon: <AlarmClock size={16} aria-hidden />, className: "bg-ink-muted" }}>
                      {row}
                    </SwipeRow>
                  ) : <div key={c.id}>{row}</div>;
                })}
              </div>
              {q.hasNextPage && (
                <Button variant="secondary" className="w-full" disabled={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
                  {q.isFetchingNextPage ? "Loading…" : "Show more"}
                </Button>
              )}
            </div>
            <div className={"detail-wrap" + (search.card ? "" : " hidden-mobile")}>
              {search.card && <button type="button" className="back-narrow mb-2 min-h-11 items-center gap-1.5 text-sm font-semibold text-ink-muted" onClick={() => nav({ search: { view, kind, card: undefined }, replace: true })}><ArrowLeft size={16} aria-hidden />Inbox</button>}
              {selected && <CardDetail key={selected.id} card={selected} drafts={drafts.current} onOpenChat={() => openInChat(selected.id)} />}
            </div>
          </div>
        )}
      </div>
    </>
  );
}

function CardDetail({ card, drafts, onOpenChat }: { card: Card; drafts: DraftStore; onOpenChat: () => void }) {
  const { ws } = useSession();
  const qc = useQueryClient();
  const { on: moduleOn } = useModules();
  // Records linked to this card from their side (a project's or invoice's Link item); its own links show as chips.
  const ctx = useQuery({ queryKey: ["inbox", ws.id, "context", card.id], queryFn: () => api.op(ws.id, "workspace_get_context", { ref: `inbox:card:${card.id}` }) });
  const incoming = linkedOf(ctx.data).filter((l) => l.direction === "in");
  // The result of a task you gave the agent says how long it took (ADR-060); the task is the one its key names.
  const forTask = card.kind === "report" && card.dedupeKey.startsWith("task-done:") ? card.dedupeKey.slice("task-done:".length) : null;
  const doneTask = useQuery({ queryKey: ["tasks", ws.id, "linked", `inbox:card:${card.id}`], enabled: !!forTask && moduleOn("tasks"), queryFn: () => api.op(ws.id, "tasks_list", { linked_to: `inbox:card:${card.id}`, include_cancelled: true }) }).data?.tasks.find((t) => t.id === forTask);
  const fields = card.body?.editable?.fields ?? [];
  const kept = drafts.get(card.id);
  const [draft, setDraftState] = useState<Values>(() => kept?.draft ?? fieldValues(card));
  // What the draft was edited against, so a republish can be merged field by field.
  const [seen, setSeen] = useState(() => kept ? { version: kept.version, values: kept.base } : { version: card.version, values: fieldValues(card) });
  const setDraft = setDraftState;
  // Set when a republish arrived over unsaved edits, so the person knows the card moved under them (QA Maya, 2026-11-29).
  const [keptOverUpdate, setKeptOverUpdate] = useState(false);
  if (seen.version !== card.version) {
    // Republished: keep the fields the person changed, take the agent's latest for the rest (and new ones).
    const next = rebase(card, { version: seen.version, base: seen.values, draft });
    setDraftState(next);
    setSeen({ version: card.version, values: fieldValues(card) });
    setKeptOverUpdate(differs(card, next));
  }
  // Keep unsaved edits in the Inbox's store, so they outlive this detail (swipe, Undo, switching cards).
  useEffect(() => {
    if (differs(card, draft)) drafts.set(card.id, { version: seen.version, base: seen.values, draft });
    else drafts.delete(card.id);
  }, [draft, seen]);
  const dirty = differs(card, draft);
  useEffect(() => { if (!dirty) setKeptOverUpdate(false); }, [dirty]);
  const [msg, setMsg] = useState<string | null>(null);
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const [dismissOpen, setDismissOpen] = useState(false);
  const [retryAsk, setRetryAsk] = useState(false);
  const [fromKey, setFromKey] = useState(false);
  const open = isOpen(card);
  const working = card.state === "executing";
  const unknown = uncertain(card);
  const primary = primaryOf(card);
  // The agent said something is missing: Approve waits, by button, key and swipe alike (Fable QA).
  const missingN = card.body?.missing?.length ?? 0;
  const blocked = primary?.act === "approve" && missingN > 0;

  const done = (r: { card: Card }, a?: Act) => { setMsg(null); if (a?.action !== "snooze") drafts.delete(card.id); qc.invalidateQueries({ queryKey: ["inbox", ws.id] }); return r; };
  const onErr = (e: unknown) => setMsg(e instanceof ApiError && e.code === "CONFLICT_STATE" ? "This card changed while you were looking at it. It has been refreshed; check it again." : (e as Error).message);

  const save = useMutation({ mutationFn: () => api.editDraft(ws.id, card.id, draft, card.version), onSuccess: (r) => done(r), onError: onErr });
  const act = useMutation({
    mutationFn: (a: Act) => submit(ws.id, card, a, draft),
    onSuccess: (r, a) => {
      done(r, a);
      // Not for an action that may have run: opening that card again would forget it did.
      if (a.action === "done" || a.action === "dismiss") toast(a.action === "done" ? "Marked done" : "Dismissed", unknown ? { duration: 3000 } : { duration: UNDO_MS, action: { label: "Undo", onClick: () => void
        api.act(ws.id, card.id, { action: "reopen", expected_version: r.card.version })
          .then(() => qc.invalidateQueries({ queryKey: ["inbox", ws.id] })).catch((e: Error) => toast.error(`Couldn't undo: ${e.message}`)) } });
    },
    onError: (e) => { onErr(e); qc.invalidateQueries({ queryKey: ["inbox", ws.id] }); },
  });
  const articleRef = useRef<HTMLElement>(null);
  // Keyboard actions never animate (docs/08-ui-system.md §4).
  const run = (a: Act, viaKey = false) => { setFromKey(viaKey); act.mutate(a); };
  /** The primary action, from the button or the A key: the same rules either way. */
  const runPrimary = (viaKey = false) => {
    if (!primary) return;
    // Retry asks first, in a card that grows from the Retry button (never the browser's confirm()).
    if (primary.act === "retry") { setFromKey(viaKey); setRetryAsk(true); }
    else run({ action: primary.act }, viaKey);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // In the Dismiss card, D is its plain Dismiss, as the card shows.
      if (dismissOpen) { if (e.key === "d" && !e.ctrlKey && !e.metaKey && !e.altKey && (e.target as HTMLElement).closest?.(`#dismiss-${CSS.escape(card.id)}`)) { setDismissOpen(false); run({ action: "dismiss" }, true); } return; }
      // In one column the first card is mounted behind the list: a key must not act on a card nobody sees.
      if (!articleRef.current?.offsetParent) return;
      if (!triageKey(e) || !open || act.isPending || snoozeOpen || retryAsk) return;
      if (e.key === "a" && primary && primary.act !== "done" && !blocked) runPrimary(true);
      if (e.key === "s") run({ action: "snooze", until: inHours(3) }, true);
      if (e.key === "d" && !unknown) run({ action: "dismiss" }, true);
      if (e.key === "e") (document.querySelector("[data-draft-field]") as HTMLTextAreaElement | null)?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const decision = isDecision(card) || !!card.onApprove; // as primaryOf: an alert with something to run is approved
  // Web links (http(s) only, parsed safely) and links to Dayline records (opened in the app).
  const router = useRouter();
  const links = useMemo(() => card.links.flatMap<LinkView>((l) => {
    if ("url" in l) { try { const u = new URL(l.url); return u.protocol === "https:" || u.protocol === "http:" ? [{ key: `${l.kind}:${u.href}`, web: true, href: u.href, label: l.title || u.hostname }] : []; } catch { return []; } }
    const href = hrefOf(l.ref);
    if (!moduleOn(l.ref.split(":")[0]!)) return [];
    // The record's own title as it is now; the one stored with the link, then its type, stand in until it is read.
    const title = linkedOf(ctx.data).find((x) => x.ref === l.ref && x.direction === "out")?.title;
    return href ? [{ key: `${l.kind}:${l.ref}`, web: false, href, ref: l.ref, label: title || (l.meta?.title as string) || recordLabel(l.ref) }] : [];
  }), [card.links, moduleOn, ctx.data]);
  const firstWebLink = links.find((l) => l.web) ?? null;
  const actions = card.actions ?? [];
  const extraActions = actions.filter((a) => a.kind === "open_chat" || (a.kind === "open_url" && firstWebLink));
  const approving = act.isPending && act.variables?.action === "approve";
  const morphState = unknown ? "unknown" : working || approving ? "working" : "idle";
  const approveLabel = actions.find((a) => a.kind === "approve")?.label ?? (card.kind === "commitment" ? "Track it" : "Approve");
  const doneLabel = actions.find((a) => a.kind === "done")?.label ?? "Done";
  const presets = snoozeOpen ? snoozePresets(ws.timezone) : [];
  const [, refresh] = useReducer((n: number) => n + 1, 0);

  return (
    <article ref={articleRef} className="detail" aria-labelledby="card-title">
      {unknown && <Alert className="mb-3.5">{card.executionOutcome === "error" ? "Your agent hit an error while doing this. It may have partly run." : "The agent didn't confirm whether this was done."} Check the external system first, then retry or mark it done.</Alert>}
      {card.state === "snoozed" && decision && !unknown && <Alert variant="note" className="mb-3.5">Snoozed until {card.snoozedUntil ? shortWhen(card.snoozedUntil, ws.timezone) : "later"}. It can be approved once it's back in the Inbox.</Alert>}
      {msg && <Alert variant="error" className="mb-3.5">{msg}</Alert>}
      {keptOverUpdate && dirty && <Alert variant="note" className="mb-3.5">This card changed while you were editing. Your changes are kept; the parts you didn't touch show the latest version.</Alert>}
      <div className="mb-2.5 flex flex-wrap items-center gap-x-2.5 gap-y-1">
        <Badge><CardIcon kind={card.kind} /> {kindLabel[card.kind]}{card.dueAt ? ` · due ${relative(card.dueAt)}` : ""}</Badge>
        {/* A report or briefing is a snapshot: it says when the agent wrote it (unslop follow-up, 2026-11-30). */}
        {card.writtenAt && <span className="text-[12.5px] text-ink-muted">As of {whenText(card.writtenAt, ws.timezone)}</span>}
        <CardOutcome card={card} className="text-[12.5px] text-ink-muted" />
      </div>
      <h2 id="card-title" className="mb-1.5 text-lg font-[650] tracking-[-0.015em]">{card.title}</h2>
      {card.summary && <p className="mb-4 text-ink-muted">{card.summary}</p>}
      {/* What it is about or made, by name; for a task you handed over, that it is done and how long it took (ADR-060). */}
      {(links.some((l) => !l.web) || doneTask) && (
        <div className="dl-strip mb-2" role="group" aria-label={forTask ? "Result" : "About"}>
          {forTask && <span className="inline-flex items-center gap-1.5 font-semibold"><CircleCheck size={15} aria-hidden className="text-ok" />Done{doneTask?.agent?.seconds != null ? ` in ${tookText(doneTask.agent.seconds)}` : ""}</span>}
          {links.filter((l) => !l.web).map((l) => (
            <a key={l.key} href={l.href} className="dl-strip-chip" onClick={(e) => { e.preventDefault(); router.history.push(l.href); }}>{kindMeta(l.ref!).icon}<span>{l.label}</span></a>
          ))}
        </div>
      )}
      {card.body?.content && <CardBody format={card.body.format} content={card.body.content} card={card} />}
      {/* What the agent says is missing: Approve waits for it (unslop review, founder's call 2026-11-30). */}
      {(card.body?.missing?.length ?? 0) > 0 && open && (
        <div className="mt-2 flex flex-col gap-2 rounded-[12px] bg-well px-3.5 py-3 text-sm" role="note">
          <span className="text-[12.5px] font-semibold text-ink-faint">Needed from you</span>
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">{card.body!.missing!.map((m) => <li key={m} className="flex items-start gap-2"><Circle size={15} aria-hidden className="mt-[3px] shrink-0 text-warn" />{m}</li>)}</ul>
          <button type="button" className="self-start text-[13px] font-semibold text-ink underline decoration-line-strong underline-offset-[3px]"
            onClick={() => void draftForAgent(`For "${card.title}": ${card.body!.missing!.map((m) => `${m}: `).join("; ")}`)}>Tell your agent</button>
        </div>
      )}
      {card.body?.format === "openui" && <SaveAsDashboard title={card.title} program={card.body.content} />}
      {fields.map((f) => f.type === "choice" && f.options ? (
        // A pick-one field is a choice of the agent's options, never free text (the server takes only those; Fable QA).
        <fieldset key={f.name} className="mt-4 flex flex-col gap-1.5 border-0 p-0">
          <legend className="mb-1.5 text-[13px] font-semibold text-ink-muted">{f.label}</legend>
          {f.options.map((o) => {
            const on = (draft[f.name] ?? f.value) === o.value;
            return (
              <label key={o.value} className={cn("flex min-h-11 cursor-pointer items-center gap-3 rounded-control px-3 py-2 text-sm", on ? "bg-panel-sunk font-semibold" : "hover:bg-panel-sunk/60")}>
                <input type="radio" name={`f-${card.id}-${f.name}`} value={o.value} checked={on} disabled={!open} onChange={() => setDraft({ ...draft, [f.name]: o.value })} className="accent-[var(--dl-ink)]" />
                <span className="min-w-0 flex-1">{o.label}</span>
                {o.detail && <span className="text-[12.5px] font-normal text-ink-muted">{o.detail}</span>}
              </label>
            );
          })}
        </fieldset>
      ) : (
        <Field key={f.name} label={f.label} htmlFor={`f-${f.name}`} className="mt-4">
          <Textarea id={`f-${f.name}`} data-draft-field className="max-h-[60vh] min-h-24 pb-3 [field-sizing:content]" value={draft[f.name] ?? ""} onChange={(e) => setDraft({ ...draft, [f.name]: e.target.value })} disabled={!open} />
        </Field>
      ))}
      {card.onApprove && open && (
        <div className="mt-4 rounded-control bg-panel-sunk px-3.5 py-3 text-[13px]">
          <strong className="mb-1 block text-[12.5px] font-semibold text-ink-muted">{unknown ? "What the agent was asked to do" : "What the agent will do on Approve"}</strong>{card.onApprove.instruction}
        </div>
      )}
      {links.some((l) => l.web) && <div className="mt-3.5 flex flex-wrap gap-x-3 gap-y-1.5">{links.filter((l) => l.web).map((l) => (
        <a key={l.key} className="font-[550] text-brand-strong no-underline hover:underline" href={l.href} target="_blank" rel="noreferrer noopener">{l.label} ↗</a>))}</div>}
      <div className="mt-4 flex flex-col gap-2.5">
        <RecordAgentActions refStr={`inbox:card:${card.id}`} title={card.title} />
        <LinkedRecords linked={incoming} />
        <RecordActivityPanel refStr={`inbox:card:${card.id}`} />
      </div>
      {(open || working || extraActions.length > 0) && (
        <div className="detail-actions mt-5 flex flex-wrap gap-2">
          {(open || working) && (unknown && !working ? (
            <ConfirmButton
              label="Retry"
              open={retryAsk}
              onOpenChange={setRetryAsk}
              disabled={act.isPending || !primary}
              triggerClassName={buttonVariants({ variant: "primary" })}
              question="Did you check the external system? Retry will run the action again."
              onConfirm={() => run({ action: "retry", confirm_checked: true }, fromKey)}
            />
          ) : decision || working ? (
            <MorphButton
              className={buttonVariants({ variant: "primary" })}
              data-variant="primary"
              state={morphState}
              instant={fromKey}
              disabled={act.isPending || working || !primary || blocked}
              aria-busy={morphState === "working" || undefined}
              onClick={() => runPrimary()}
              labels={unknown ? { unknown: "Retry" } : blocked ? { idle: missingN === 1 ? `Waiting for ${card.body!.missing![0]}` : `Waiting for ${missingN} things`, working: "Working…" } : { idle: <>{approveLabel}<Kbd>A</Kbd></>, working: "Working…" }}
            />
          ) : (
            <Button variant="primary" disabled={act.isPending} onClick={() => run({ action: "done" })}>{doneLabel}</Button>
          ))}
          {open && unknown && <Button disabled={act.isPending} onClick={() => run({ action: "done" })}>Mark done</Button>}
          {open && !unknown && decision && dirty && <Button disabled={save.isPending} onClick={() => save.mutate()}>Save edit</Button>}
          {card.state === "open" && !unknown && card.kind === "approval" && <Button disabled={act.isPending} onClick={() => run({ action: "deny" })}>Deny</Button>}
          {open && (
            <MorphPopover
              open={snoozeOpen}
              onOpenChange={setSnoozeOpen}
              panelWidth={248}
              panelLabel="Snooze until"
              panelId={`snooze-${card.id}`}
              triggerProps={{ className: buttonVariants(), disabled: act.isPending }}
              trigger={<><AlarmClock size={15} aria-hidden />Snooze<ChevronDown size={14} aria-hidden className="-ml-0.5 text-ink-faint" /></>}
            >
              <MenuLabel>Snooze until</MenuLabel>
              {presets.map((p) => (
                <MenuItem key={p.id} hint={<>{shortWhen(p.until, ws.timezone)}{p.id === "3h" && <Kbd>S</Kbd>}</>} onClick={() => {
                  // "In 3 hours" counts from now; a fixed time is kept as shown while it is still ahead.
                  // If it has passed while the card was open, show fresh choices instead of guessing.
                  const until = p.id === "3h" ? inHours(3) : Date.parse(p.until) > Date.now() ? p.until : null;
                  if (!until) { refresh(); return; }
                  setSnoozeOpen(false);
                  run({ action: "snooze", until });
                }}>
                  {p.label}
                </MenuItem>
              ))}
            </MorphPopover>
          )}
          {extraActions.map((a) => a.kind === "open_chat" ? (
            <Button key={a.id} onClick={onOpenChat}>
              <MessageSquare size={14} aria-hidden />
              {a.label}
            </Button>
          ) : (
            <Button key={a.id} asChild className="no-underline">
              <a href={firstWebLink!.href} target="_blank" rel="noopener noreferrer">
                {a.label}
                <ArrowUpRight size={14} aria-hidden />
              </a>
            </Button>
          ))}
          {open && !unknown && (
            <MorphPopover
              open={dismissOpen}
              onOpenChange={setDismissOpen}
              panelWidth={248}
              panelLabel="Dismiss this card"
              panelId={`dismiss-${card.id}`}
              sceneClassName="ml-auto"
              triggerProps={{ className: buttonVariants({ variant: "ghost" }), disabled: act.isPending }}
              trigger={<>Dismiss<Kbd>D</Kbd></>}
            >
              <MenuItem hint={<Kbd>D</Kbd>} onClick={() => { setDismissOpen(false); run({ action: "dismiss" }); }}><span className="flex items-center gap-2"><X size={14} aria-hidden />Dismiss</span></MenuItem>
              <MenuLabel>Dismiss because…</MenuLabel>
              {DISMISS_REASONS.map((r) => (
                <MenuItem key={r} onClick={() => { setDismissOpen(false); run({ action: "dismiss", reason: r }); }}>{r}</MenuItem>
              ))}
            </MorphPopover>
          )}
        </div>
      )}
    </article>
  );
}

/** Keep a generated card body open as a dashboard (ADR-042): its queries then run live every time it opens. */
function SaveAsDashboard({ title, program }: { title: string; program: string }) {
  const { ws } = useSession();
  const { on } = useModules();
  const qc = useQueryClient();
  const nav = useNavigate();
  const save = useMutation({
    mutationFn: () => api.op(ws.id, "views_create", { title, program, idempotency_key: newKey() }),
    onSuccess: (r) => { void qc.invalidateQueries({ queryKey: ["views", ws.id] }); void nav({ to: "/views", search: { view: r.view.id } }); },
  });
  if (!on("views")) return null;
  return (
    <div className="mt-2 flex flex-col items-start gap-1">
      <Button size="sm" variant="ghost" onClick={() => save.mutate()} disabled={save.isPending}><LayoutDashboard size={14} aria-hidden />Save as dashboard</Button>
      {save.error && <span role="alert" className="text-xs text-danger-ink">{save.error instanceof ApiError ? save.error.message : "It didn't save."}</span>}
    </div>
  );
}
