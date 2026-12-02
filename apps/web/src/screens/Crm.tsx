import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useWidth } from "../lib/media";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import { ArrowLeft, Building2, Check, ChevronDown, ExternalLink, Handshake, LayoutDashboard, Pencil, Plus, RotateCcw, Trash2, UserRound } from "lucide-react";
import { DEFAULT_CURRENCY, type Company, type CrmTimelineItem, type Deal, type DealStage, type Person, type Task } from "@dayline/contracts";
import type { StatusRole } from "../components/StatusPill";
import { Alert, Avatar, Badge, Button, DayGrid, EmptyState, Field, Input, MenuItem, MenuLabel, MorphPopover, SegmentedTabs, StageStepper, Switch, Textarea, buttonVariants, cn, listCardClass, toast } from "@dayline/ui";
import { api, ApiError } from "../lib/api";
import { newKey } from "../lib/key";
import { dateText, dueText, relative } from "../lib/time";
import { createdToast, trashedToast } from "../lib/created";
import { Stat, Stats, money as formatMoney } from "../components/Widgets";
import { useSession } from "../lib/session";
import { useModules } from "../lib/modules";
import { contextOf, recordOf } from "../lib/context";
import { RECORDS } from "../lib/module-registry";
import { PREF, readPref, writePref } from "../lib/prefs";
import { hrefOf } from "../genui/href";
import { ModuleOff } from "../components/LinkedRecords";
import { GenUI } from "../genui/Body";
import { PIPELINE_PROGRAM } from "../lib/crm-pipeline";
import { NewMenu } from "../components/NewMenu";
import { ConfirmButton } from "../components/ConfirmButton";
import { LinkPicker, kindMeta } from "../components/LinkPicker";
import { TaskForm, type TaskValues } from "../components/TaskForm";
import { CompanyChoice, candidatesOf } from "../components/CrmNewForms";
import { RecordActivityPanel, RecordAgentActions } from "../components/RecordAssist";
import { AgentRunLine } from "../components/AgentState";
import { DealBoard, REASON_NAME, ReasonChips, useMoveDeal, versionOf, wroteVersion } from "../components/DealBoard";
import { ACTIVITY, EngagementMark, LogActivity, engagementLabel } from "../components/ActivityLog";

export type CrmTab = "deals" | "people" | "companies";
type Kind = "deal" | "person" | "company";
type CrmRecord = Deal | Person | Company;
const KIND_OF: Record<CrmTab, Kind> = { deals: "deal", people: "person", companies: "company" };
const TAB_OF: Record<Kind, CrmTab> = { deal: "deals", person: "people", company: "companies" };
const TABS: { value: CrmTab; label: string }[] = [{ value: "deals", label: "Deals" }, { value: "people", label: "People" }, { value: "companies", label: "Companies" }];
const STAGES: DealStage[] = ["lead", "qualified", "proposal", "negotiation", "won", "lost"];
const STAGE_LABEL: Record<DealStage, string> = { lead: "Lead", qualified: "Qualified", proposal: "Proposal", negotiation: "Negotiation", won: "Won", lost: "Lost" };
/** Proposal and negotiation wait on the client (info), won is done (ok), the rest are not under way (spec 2026-11-30 §8). */
const STAGE_ROLE: Record<DealStage, StatusRole> = { lead: "neutral", qualified: "neutral", proposal: "info", negotiation: "info", won: "ok", lost: "neutral" };
const STAGE_DOT: Record<StatusRole, string> = { ok: "bg-ok", info: "bg-info", warn: "bg-warn", danger: "bg-danger-ink", neutral: "bg-ink-faint" };

const money = (amountValue: number | null | undefined, currency: string | null | undefined) =>
  amountValue == null || !currency ? null : formatMoney(amountValue, currency);
/** "deal:abc" (the route's `record`) to a ref, and back. */
const refOfRecord = (record: string) => `crm:${record}`;
const recordOfRef = (ref: string) => ref.replace(/^crm:/, "");

/** An element's width as it changes: the board is offered only where the list column has room for it. */
const DEAL_VIEW = "dayline.crm.dealView";
const readView = (): "list" | "board" => { try { return localStorage.getItem(DEAL_VIEW) === "board" ? "board" : "list"; } catch { return "list"; } };

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => { const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t); }, [value, ms]);
  return v;
}

/**
 * CRM (M9, ADR-041): deals by stage, people and companies, each record with its next step (a linked task)
 * and a timeline of what is linked to it. A record opens beside the list (the Inbox's list and detail), so
 * a link from a card, a search or another record opens it the same way.
 */
/** The page, or a calm note while the module is off (never its error text, E2E finding). */
export function CrmScreen() {
  const { on, loading } = useModules();
  if (loading) return null;
  if (!on("crm")) return <ModuleOff title="CRM" />;
  return <CrmScreenPage />;
}

function CrmScreenPage() {
  const { ws } = useSession();
  const qc = useQueryClient();
  const search = useSearch({ from: "/crm" });
  const nav = useNavigate({ from: "/crm" });
  const tab: CrmTab = search.tab ?? "deals";
  const kind = KIND_OF[tab];
  const [query, setQuery] = useState("");
  const term = useDebounced(query.trim(), 200);
  const [quiet, setQuiet] = useState(false);
  const [inTrash, setInTrash] = useState(false);
  // List or Board on Deals (spec 2026-12-01 §3.1), remembered in this browser. The board takes the whole width and
  // needs 760 px of it; an opened deal shows in its place, with a way back.
  const [dealView, setDealView] = useState(readView);
  const [listRef, listWidth] = useWidth();
  const board = tab === "deals" && dealView === "board" && listWidth >= 760 && !inTrash;

  const listQ = useQuery({
    queryKey: ["crm", ws.id, "list", kind, term, quiet],
    enabled: !inTrash,
    queryFn: () => api.op(ws.id, "crm_list", { kind, query: term || undefined, stale_days: quiet ? 14 : undefined, limit: 100 }),
  });
  const trashQ = useQuery({
    queryKey: ["crm", ws.id, "trash", kind],
    enabled: inTrash,
    queryFn: () => api.op(ws.id, "crm_list", { kind, in_trash: true, limit: 100 }),
  });
  const restore = useMutation({
    mutationFn: (r: CrmRecord) => api.op(ws.id, "crm_restore", { ref: r.ref, expected_version: r.version, idempotency_key: newKey() }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["crm", ws.id] }),
  });

  const items = listQ.data?.items ?? [];
  const selected = search.record ?? null;
  // A record opened by a link (a chip, Search, the same record again) shows its detail, even below the Deals
  // pipeline: it comes into view and stays there while the pipeline above loads (up to 10 s), until the person scrolls
  // (Haiku QA Lena; Codex review). A click in the list leaves the page where it is.
  const entry = (useLocation().state as { __TSR_key?: string } | undefined)?.__TSR_key;
  const clicked = useRef<string | null>(null);
  const open = (r: CrmRecord) => {
    // Only a new selection is a click to exempt: the same one commits no new entry (Codex review).
    if (recordOfRef(r.ref) !== selected) clicked.current = recordOfRef(r.ref);
    nav({ search: { tab, record: recordOfRef(r.ref) }, replace: true });
  };
  // Where an opened record takes the list's place (the board, one column), the focus goes with it, and comes back to
  // the row or card it was opened from.
  const before = useRef<string | null>(null);
  useEffect(() => {
    const was = before.current;
    before.current = selected;
    const at = document.activeElement as HTMLElement | null;
    if (was === selected || (at && at !== document.body && at.offsetParent !== null)) return; // the focus is somewhere that still shows
    const root = document.querySelector<HTMLElement>("#crm-panel .inbox.crm");
    if (selected) {
      if (root?.querySelector<HTMLElement>(".list-col")?.offsetParent === null) root.querySelector<HTMLElement>(".back-narrow")?.focus({ preventScroll: true });
    } else if (was) {
      (root?.querySelector<HTMLElement>(`[data-deal="${CSS.escape(was.split(":")[1] ?? "")}"] button`) ?? root?.querySelector<HTMLElement>(`[data-record="${CSS.escape(was)}"]`))?.focus({ preventScroll: true });
    }
  }, [selected]);
  useEffect(() => {
    const wasClick = clicked.current !== null && clicked.current === selected;
    clicked.current = null;
    if (!selected || wasClick) return;
    const panel = document.querySelector<HTMLElement>("#crm-panel");
    if (!panel) return;
    const reveal = () => {
      const el = panel.querySelector<HTMLElement>(".crm .detail-wrap");
      if (el && el.getBoundingClientRect().top > window.innerHeight - 120) el.scrollIntoView({ block: "start", behavior: "instant" });
    };
    // The panel is the scroll box (its own size never changes): watch what is inside it grow.
    const ro = new ResizeObserver(reveal);
    for (const child of Array.from(panel.children)) ro.observe(child);
    const stop = () => { ro.disconnect(); clearTimeout(timer); for (const t of ["wheel", "touchstart", "keydown", "pointerdown"]) panel.removeEventListener(t, stop); };
    for (const t of ["wheel", "touchstart", "keydown", "pointerdown"]) panel.addEventListener(t, stop, { passive: true });
    // Long enough for a slow device's pipeline to load above it; any input from the person ends it sooner.
    const timer = setTimeout(stop, 10_000);
    reveal();
    return stop;
  }, [selected, entry]);
  const setTab = (t: CrmTab) => { setInTrash(false); setQuery(""); nav({ search: { tab: t, record: undefined }, replace: true }); };
  const noun = tab === "deals" ? "deals" : tab === "people" ? "people" : "companies";

  return (
    <>
      <header className="page-head">
        <h1>{inTrash ? "Trash" : "CRM"}</h1>
        <div className="tools">
          <SegmentedTabs label="CRM records" idPrefix="crm-tab" panelId="crm-panel" value={tab} items={TABS} onChange={setTab} />
        </div>
        <div className="new"><NewMenu key={tab} start={tab === "deals" ? "deal" : tab === "people" ? "person" : "company"} /></div>
      </header>
      <div className="page-body flex flex-col gap-5" id="crm-panel" role="tabpanel" aria-labelledby={`crm-tab-${tab}`}>
        {tab === "deals" && !inTrash && <div className={selected ? "crm-pipeline-wrap has-record" : "crm-pipeline-wrap"}><Pipeline /></div>}
        <div ref={listRef} className={cn("inbox crm", board && "is-board")}>
          <div className={"list-col flex flex-col gap-3" + (selected ? " has-detail" : "")}>
            {inTrash ? (
              <>
                <button type="button" onClick={() => { restore.reset(); setInTrash(false); }} className="inline-flex min-h-9 items-center gap-1.5 self-start text-sm font-semibold text-ink-muted transition-colors hover:text-ink">
                  <ArrowLeft size={16} aria-hidden />Back to {noun}
                </button>
                {(trashQ.error || restore.error) && <Alert variant="error">{((trashQ.error ?? restore.error) as Error).message}</Alert>}
                {!trashQ.isLoading && (trashQ.data?.items ?? []).length === 0 ? (
                  <EmptyState>Trash is empty.</EmptyState>
                ) : (
                  <section aria-label={`Deleted ${noun}`} className="flex flex-col gap-2">
                    {(trashQ.data?.items ?? []).map((r) => (
                      <div key={r.id} className="flex items-center justify-between gap-3 rounded-[12px] bg-panel px-3 py-2.5 hover:bg-panel-sunk">
                        <div className="min-w-0 flex-1">
                          <div className="font-medium text-ink-muted line-through [overflow-wrap:anywhere]">{titleOf(r)}</div>
                          {/* The exact time too, so two records with one name can be told apart (unslop review). */}
                          {r.deletedAt && <div className="mt-0.5 text-xs text-ink-faint">Deleted {relative(r.deletedAt)} · {new Date(r.deletedAt).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</div>}
                        </div>
                        <Button size="sm" disabled={restore.isPending} onClick={() => restore.mutate(r)}><RotateCcw size={13} aria-hidden />Restore</Button>
                      </div>
                    ))}
                  </section>
                )}
              </>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-3">
                  <Input aria-label={`Search ${noun}`} placeholder={`Search ${noun}…`} value={query} onChange={(e) => setQuery(e.target.value)} className="h-9 min-w-0 flex-1 basis-48" />
                  <label className="flex items-center gap-2 text-sm text-ink-muted">
                    <Switch checked={quiet} onCheckedChange={setQuiet} aria-label="Only quiet for 14 days" />Quiet for 14 days
                  </label>
                  {tab === "deals" && listWidth >= 760 && (
                    <SegmentedTabs label="Deals view" idPrefix="crm-deal-view" value={dealView} items={[{ value: "list", label: "List" }, { value: "board", label: "Board" }]}
                      onChange={(v) => { setDealView(v); try { localStorage.setItem(DEAL_VIEW, v); } catch { /* private window: this visit only */ } }} />
                  )}
                </div>
                {listQ.error && <Alert variant="error">{(listQ.error as Error).message}</Alert>}
                {!listQ.isLoading && items.length === 0 ? (
                  term || quiet ? <EmptyState>{`No matching ${noun}.`}</EmptyState> : <DayGrid><EmptyState>{tab === "deals" ? "No deals yet." : `No ${noun} yet.`}</EmptyState></DayGrid>
                ) : board ? (
                  <DealBoard deals={items as Deal[]} selected={selected} onOpen={open} />
                ) : tab === "deals" ? (
                  <DealGroups deals={items as Deal[]} selected={selected} onOpen={open} />
                ) : (
                  <div className="flex flex-col gap-2" role="list" aria-label={noun}>
                    {items.map((r) => (
                      <div key={r.id} role="listitem">
                        <button type="button" data-record={recordOfRef(r.ref)} aria-current={selected === recordOfRef(r.ref) || undefined} className={cn(listCardClass({ selected: selected === recordOfRef(r.ref) }), "w-full text-left")} onClick={() => open(r)}>
                          {kind === "person" ? <PersonRowContent p={r as Person} /> : <CompanyRowContent c={r as Company} />}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                <button type="button" onClick={() => { restore.reset(); setInTrash(true); }} className="inline-flex min-h-9 items-center gap-1.5 self-start text-sm font-medium text-ink-muted transition-colors hover:text-ink"><Trash2 size={14} aria-hidden />Trash</button>
              </>
            )}
          </div>
          <div className={"detail-wrap" + (selected ? "" : " hidden-mobile")}>
            {selected && (
              <>
                <button type="button" className="back-narrow mb-2 min-h-11 items-center gap-1.5 text-sm font-semibold text-ink-muted" onClick={() => nav({ search: { tab, record: undefined }, replace: true })}>
                  <ArrowLeft size={16} aria-hidden />CRM
                </button>
                <RecordPane key={selected} record={selected} onClosed={() => nav({ search: { tab, record: undefined }, replace: true })} />
              </>
            )}
          </div>
        </div>
      </div>
    </>
  );
}

const titleOf = (r: CrmRecord) => ("title" in r ? r.title : r.name);

function NextStepLine({ r }: { r: CrmRecord }) {
  const { on } = useModules();
  const { ws } = useSession();
  if (!on("tasks")) return null;
  if ("stage" in r && (r.stage === "won" || r.stage === "lost") && !r.nextStep) return null;
  return r.nextStep
    ? <span className="truncate text-xs text-ink-muted">Next: {r.nextStep.title}{r.nextStep.dueAt ? ` · ${dueText(r.nextStep.dueAt, r.nextStep.dueAllDay, ws.timezone)}` : ""}</span>
    : <span className="text-xs font-medium text-warn">No next step</span>;
}

function DealRowContent({ d }: { d: Deal }) {
  const value = money(d.amountValue, d.currency);
  return (
    <div className="flex w-full min-w-0 flex-col gap-0.5">
      <div className="flex min-w-0 items-baseline justify-between gap-2">
        <span className="truncate font-medium">{d.title}</span>
        {value && <span className="shrink-0 text-sm tabular-nums text-ink-muted">{value}</span>}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink-muted">
        {d.companyName && <span className={cn(d.companyDeleted && "line-through")}>{d.companyName}</span>}
        {d.expectedClose && d.stage !== "won" && d.stage !== "lost" && <span>Closes {dateText(d.expectedClose)}</span>}
        {d.closedAt && (d.stage === "won" || d.stage === "lost") ? <span>{d.stage === "won" ? "Won" : "Lost"} {relative(d.closedAt)}</span> : <span>Active {relative(d.lastActivityAt)}</span>}
      </div>
      <NextStepLine r={d} />
    </div>
  );
}

function PersonRowContent({ p }: { p: Person }) {
  // An initials avatar (identity kit, spec 2026-12-01 §4.3): the tint comes from the name, so a person keeps theirs.
  return (
    <div className="flex min-w-0 items-start gap-2.5">
    <Avatar name={p.name} />
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="truncate font-medium">{p.name}</span>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink-muted">
        {p.jobTitle && <span>{p.jobTitle}</span>}
        {p.companyName && <span className={cn(p.companyDeleted && "line-through")}>{p.companyName}</span>}
        {p.email && <span className="truncate">{p.email}</span>}
        {p.engagement !== "none" ? <EngagementMark engagement={p.engagement} lastTouchAt={p.lastTouchAt} /> : <span>Active {relative(p.lastActivityAt)}</span>}
      </div>
      <NextStepLine r={p} />
    </div>
    </div>
  );
}

function CompanyRowContent({ c }: { c: Company }) {
  const open = c.openValue.map((m) => money(m.amountValue, m.currency)).filter(Boolean).join(" · ");
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="truncate font-medium">{c.name}</span>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink-muted">
        {c.domain && <span>{c.domain}</span>}
        <span>{c.openDeals} open {c.openDeals === 1 ? "deal" : "deals"}{open ? ` · ${open}` : ""}</span>
        {c.relationship && <span>{c.relationship === "customer" ? "Customer" : "Prospect"}</span>}
        {c.engagement !== "none" ? <EngagementMark engagement={c.engagement} lastTouchAt={c.lastTouchAt} /> : <span>Active {relative(c.lastActivityAt)}</span>}
      </div>
    </div>
  );
}

/** Deals grouped by stage in stage order; won and lost folded away at the end. Each row moves its deal from a stage menu. */
function DealGroups({ deals, selected, onOpen }: { deals: Deal[]; selected: string | null; onOpen: (d: Deal) => void }) {
  const [showClosed, setShowClosed] = useState(false);
  const closed = deals.filter((d) => d.stage === "won" || d.stage === "lost");
  return (
    <div className="flex flex-col gap-4">
      {STAGES.filter((s) => s !== "won" && s !== "lost").map((stage) => {
        const group = deals.filter((d) => d.stage === stage);
        if (!group.length) return null;
        return (
          <section key={stage} aria-label={STAGE_LABEL[stage]} className="flex flex-col gap-2">
            <h2 className="m-0 flex items-center gap-2 text-[12.5px] font-semibold text-ink-muted">{STAGE_LABEL[stage]}<span className="font-normal tabular-nums text-ink-faint">{group.length}</span></h2>
            {group.map((d) => <DealRow key={d.id} d={d} selected={selected === recordOfRef(d.ref)} onOpen={() => onOpen(d)} />)}
          </section>
        );
      })}
      {closed.length > 0 && (
        <section aria-label="Closed deals" className="flex flex-col gap-2">
          <button type="button" aria-expanded={showClosed} onClick={() => setShowClosed((v) => !v)} className="inline-flex items-center gap-1.5 self-start text-[12.5px] font-semibold text-ink-muted hover:text-ink">
            <ChevronDown size={14} aria-hidden className={cn("transition-transform", !showClosed && "-rotate-90")} />Won and lost<span className="font-normal tabular-nums text-ink-faint">{closed.length}</span>
          </button>
          {showClosed && closed.map((d) => <DealRow key={d.id} d={d} selected={selected === recordOfRef(d.ref)} onOpen={() => onOpen(d)} />)}
        </section>
      )}
    </div>
  );
}

function DealRow({ d, selected, onOpen }: { d: Deal; selected: boolean; onOpen: () => void }) {
  const { ws } = useSession();
  const [menu, setMenu] = useState(false);
  const move = useMoveDeal();
  return (
    <div className="flex items-stretch gap-2">
      <button type="button" aria-current={selected || undefined} className={cn(listCardClass({ selected }), "min-w-0 flex-1 text-left")} onClick={onOpen}>
        <DealRowContent d={d} />
      </button>
      <MorphPopover
        open={menu}
        onOpenChange={setMenu}
        panelWidth={180}
        panelLabel={`Stage of ${d.title}`}
        panelId={`deal-stage-${d.id}`}
        triggerProps={{ className: buttonVariants({ variant: "secondary", size: "sm", className: "h-auto self-center gap-1" }), "aria-label": `Stage: ${STAGE_LABEL[d.stage]}. Move ${d.title}`, disabled: move.isPending }}
        trigger={<><span aria-hidden className={cn("size-1.5 rounded-full", STAGE_DOT[STAGE_ROLE[d.stage]])} />{STAGE_LABEL[d.stage]}<ChevronDown size={13} aria-hidden className="text-ink-faint" /></>}
      >
        <MenuLabel>Move to</MenuLabel>
        {STAGES.map((s) => (
          <MenuItem key={s} aria-current={d.stage === s || undefined} hint={d.stage === s ? <Check size={14} aria-hidden /> : undefined} onClick={() => { setMenu(false); if (s !== d.stage) move.mutate({ deal: d, to: s }); }}>
            {STAGE_LABEL[s]}
          </MenuItem>
        ))}
      </MorphPopover>
    </div>
  );
}

/**
 * The live pipeline on the Deals tab: the fixed CRM program rendered in place, and "Save as dashboard",
 * which saves it once as a view (no lookup of earlier saves, so the person's own views are never touched).
 * It remounts whenever CRM data is refetched, so a stage move updates the totals without leaving the tab.
 */
function Pipeline() {
  const { ws } = useSession();
  const { on } = useModules();
  const router = useRouter();
  const tick = useQuery({ queryKey: ["crm", ws.id, "pipeline-tick"], queryFn: async () => Date.now() });
  const save = useMutation({
    mutationFn: () => api.op(ws.id, "views_create", { title: "Pipeline", program: PIPELINE_PROGRAM, idempotency_key: newKey() }),
    onSuccess: (r) => router.history.push(RECORDS.views.view.href(r.view.id)),
  });
  // Shown above the list, folded to one line on request (remembered in this browser).
  const [shown, setShown] = useState(() => readPref(PREF.crmPipeline) !== "hidden");
  const toggle = () => setShown((v) => { writePref(PREF.crmPipeline, v ? "hidden" : "shown"); return !v; });
  return (
    <section aria-label="Pipeline" className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <button type="button" aria-expanded={shown} onClick={toggle} className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-ink-muted hover:text-ink">
          <ChevronDown size={14} aria-hidden className={cn("transition-transform", !shown && "-rotate-90")} />Pipeline
        </button>
        {on("views") && <Button size="sm" variant="ghost" disabled={save.isPending} onClick={() => save.mutate()}><LayoutDashboard size={14} aria-hidden />Save as dashboard</Button>}
      </div>
      {save.error && <Alert variant="error">{(save.error as Error).message}</Alert>}
      {shown && <div className="crm-pipeline" key={tick.dataUpdatedAt}><GenUI program={PIPELINE_PROGRAM} /></div>}
    </section>
  );
}

/** One person, company or deal: its fields, next step, related records and timeline. */
/** A link to a record that isn't live: in trash, with Restore, or gone (spec 2026-12-02 §1.9). */
function MissingRecord({ kind, id }: { kind: Kind; id: string }) {
  const { ws } = useSession();
  const qc = useQueryClient();
  const trashQ = useQuery({ queryKey: ["crm", ws.id, "trash", kind], queryFn: () => api.op(ws.id, "crm_list", { kind, in_trash: true, limit: 100 }) });
  const t = trashQ.data?.items.find((x) => x.id === id);
  const restore = useMutation({
    mutationFn: () => api.op(ws.id, "crm_restore", { ref: t!.ref, expected_version: t!.version, idempotency_key: newKey() }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["crm", ws.id] }),
  });
  if (trashQ.isLoading) return null;
  if (trashQ.error) return <Alert variant="error">Couldn't check the trash: {(trashQ.error as Error).message}</Alert>;
  if (!t) return <EmptyState>This record isn't here any more.</EmptyState>;
  return (
    <div className="flex flex-col gap-3">
      <EmptyState action={<Button size="sm" variant="secondary" disabled={restore.isPending} onClick={() => restore.mutate()}><RotateCcw size={14} aria-hidden />Restore</Button>}>{`"${titleOf(t)}" is in trash.`}</EmptyState>
      {restore.error && <Alert variant="error">{(restore.error as Error).message}</Alert>}
    </div>
  );
}

function RecordPane({ record, onClosed }: { record: string; onClosed: () => void }) {
  const { ws } = useSession();
  const { on } = useModules();
  const qc = useQueryClient();
  const nav = useNavigate({ from: "/crm" });
  const router = useRouter();
  const ref = refOfRecord(record);
  const kind = record.split(":")[0] as Kind;
  const ctxQ = useQuery({
    queryKey: ["crm", ws.id, "record", ref],
    queryFn: () => contextOf(ws.id, `crm:${kind}`, record.slice(record.indexOf(":") + 1)),
  });
  const timelineQ = useQuery({
    queryKey: ["crm", ws.id, "timeline", ref],
    enabled: !!ctxQ.data?.found,
    queryFn: () => api.op(ws.id, "crm_timeline", { ref }),
  });
  const r = recordOf(ctxQ.data);
  const paneRef = useRef<HTMLElement | null>(null);
  const invalidate = () => { qc.invalidateQueries({ queryKey: ["crm", ws.id] }); qc.invalidateQueries({ queryKey: ["tasks", ws.id] }); };
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);

  const completeStep = useMutation({
    mutationFn: () => api.op(ws.id, "tasks_update", { task_id: r!.nextStep!.ref.split(":")[2]!, expected_version: r!.nextStep!.version, status: "done", idempotency_key: newKey() }),
    onSettled: invalidate,
  });
  const addStep = useMutation({
    mutationFn: (v: TaskValues) => api.op(ws.id, "tasks_create", {
      title: v.title, notes: v.notes.trim() || undefined, due_at: v.dueAt ?? undefined, due_all_day: v.dueAllDay || undefined, reminder_at: v.reminderAt ?? undefined,
      planned_at: v.plannedAt ?? undefined, estimate_minutes: v.plannedAt ? v.estimateMinutes ?? undefined : undefined, recurrence: v.recurrence ?? undefined, waiting_on: v.waitingOn ?? undefined,
      priority: v.priority ?? undefined, tags: v.tags.length ? v.tags : undefined, assignee: v.assignee,
      links: [{ ref, kind: "about" }], idempotency_key: newKey(),
    }),
    onSuccess: (res) => { setAdding(false); invalidate(); createdToast(ws.id, "Next step added", { kind: "task", id: res.task.id, version: res.task.version, forAgent: res.task.assignee === "agent" }, invalidate); },
  });
  const remove = useMutation({
    mutationFn: () => api.op(ws.id, "crm_delete", { ref, expected_version: r!.version, idempotency_key: newKey() }),
    onSuccess: (res) => {
      gone.current = true;
      qc.removeQueries({ queryKey: ["crm", ws.id, "record", ref] }); qc.removeQueries({ queryKey: ["crm", ws.id, "timeline", ref] });
      invalidate(); onClosed();
      trashedToast(`"${titleOf(res.record)}" moved to trash`, () => api.op(ws.id, "crm_restore", { ref, expected_version: res.record.version, idempotency_key: newKey() }), invalidate);
    },
  });
  // A record that goes away while open (Undo of its create, a delete elsewhere, the agent) closes its pane (§1.8).
  const found = useRef(false);
  const gone = useRef(false);
  useEffect(() => {
    if (ctxQ.data?.found) found.current = true;
    else if (ctxQ.data && found.current && !gone.current) { gone.current = true; onClosed(); }
  }, [ctxQ.data]); // eslint-disable-line react-hooks/exhaustive-deps

  if (ctxQ.isLoading) return <article className="detail" aria-busy="true" />;
  if (ctxQ.error) return <article className="detail"><Alert variant="error">{(ctxQ.error as Error).message}</Alert></article>;
  if (!r) return <article className="detail"><MissingRecord kind={kind} id={record.slice(record.indexOf(":") + 1)} /></article>;

  const icon = kind === "deal" ? <Handshake size={18} aria-hidden /> : kind === "person" ? <UserRound size={18} aria-hidden /> : <Building2 size={18} aria-hidden />;
  const items = timelineQ.data?.items ?? [];
  const goRecord = (rec: string) => nav({ search: { tab: TAB_OF[rec.split(":")[0] as Kind], record: rec }, replace: true });
  const err = completeStep.error ?? remove.error;

  return (
    <article ref={paneRef} className="detail flex scroll-mt-4 flex-col gap-5" aria-label={titleOf(r)}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 basis-56 items-center gap-2.5">
          <span className="shrink-0 text-ink-muted">{icon}</span>
          <h2 className="m-0 min-w-0 text-[20px] font-bold tracking-[-0.02em] [overflow-wrap:anywhere]">{titleOf(r)}</h2>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <LinkPicker from={ref} modules={["tasks", "notes", "inbox", "calendar", "projects", "finance"]} exclude={new Set(items.filter((i) => i.via.some((v) => v.ref === ref)).map((i) => i.ref))} panelId={`crm-link-${r.id}`} onLinked={invalidate} />
          <Button size="sm" onClick={() => setEditing((e) => !e)} aria-pressed={editing}><Pencil size={14} aria-hidden />Edit</Button>
          <ConfirmButton label="Delete" align="end" disabled={remove.isPending} question={`Move "${titleOf(r)}" to trash? You can restore it for 30 days.`} onConfirm={() => remove.mutate()} />
        </div>
      </div>
      {err && <Alert variant="error">{(err as Error).message}</Alert>}
      <AgentRunLine refStr={ref} from={kind} />
      <RecordAgentActions refStr={ref} title={titleOf(r)} />

      {editing ? (
        <RecordForm kind={kind} r={r} onDone={() => { setEditing(false); invalidate(); }} onCancel={() => setEditing(false)} />
      ) : (
        <RecordFacts kind={kind} r={r} onRecord={goRecord} onChanged={invalidate} />
      )}

      {on("tasks") && (
        <section aria-label="Next step" className="flex flex-col gap-2">
          <h3 className="m-0 text-[12.5px] font-semibold text-ink-muted">Next step</h3>
          {r.nextStep ? (
            <div className="flex items-center gap-2.5 rounded-[12px] bg-panel-sunk px-3 py-2.5">
              <button type="button" role="checkbox" aria-checked={false} aria-label={`Complete "${r.nextStep.title}"`} disabled={completeStep.isPending} onClick={() => completeStep.mutate()}
                className="relative grid size-[20px] shrink-0 place-items-center rounded-full border border-ink-faint bg-card text-transparent transition-[border-color,scale] duration-150 hover:border-ink-muted active:scale-[0.92] before:absolute before:-inset-3 before:content-['']">
                <Check size={12} strokeWidth={3} aria-hidden />
              </button>
              <span className="min-w-0 flex-1 font-medium [overflow-wrap:anywhere]">{r.nextStep.title}</span>
              {r.nextStep.dueAt && <span className="shrink-0 text-xs tabular-nums text-ink-muted">Due {dueText(r.nextStep.dueAt, r.nextStep.dueAllDay, ws.timezone)}</span>}
            </div>
          ) : adding ? (
            <div className="rounded-[14px] border border-line bg-card">
              <TaskForm heading={<span>Next step</span>} submitLabel="Add next step" busy={addStep.isPending} error={addStep.error ? (addStep.error as Error).message : null}
                onSubmit={(v) => addStep.mutate(v)} onCancel={() => setAdding(false)} />
            </div>
          ) : (
            <Button size="sm" className="self-start" onClick={() => { addStep.reset(); setAdding(true); }}><Plus size={14} aria-hidden />Add next step</Button>
          )}
        </section>
      )}

      {kind === "company" && <CompanyRelated companyId={r.id} onRecord={goRecord} />}

      <section aria-label="Timeline" className="flex flex-col gap-2">
        <h3 className="m-0 text-[12.5px] font-semibold text-ink-muted">Timeline</h3>
        <LogActivity about={ref} onLogged={invalidate} />
        {timelineQ.error && <Alert variant="error">{(timelineQ.error as Error).message}</Alert>}
        {!timelineQ.isLoading && items.length === 0 ? (
          <p className="m-0 text-sm text-ink-faint">Nothing linked yet.</p>
        ) : (
          <ol className="m-0 flex list-none flex-col gap-1 p-0">
            {items.map((it) => <TimelineRow key={it.ref} it={it} onOpen={(href) => router.history.push(href)} />)}
          </ol>
        )}
      </section>
      <RecordActivityPanel refStr={ref} />
    </article>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return <div className="flex min-w-0 flex-col gap-0.5"><dt className="text-xs text-ink-faint">{label}</dt><dd className="m-0 min-w-0 text-sm [overflow-wrap:break-word]">{children}</dd></div>;
}

/**
 * A fact that edits in place (K15): press the value, type, Enter saves, Escape cancels. Saved against the version the
 * record was read at, so a change meanwhile is a conflict, never an overwrite.
 */
/** An email or domain that may wrap after its @, dots and dashes, never mid-word (final QA: "exampl / e"). */
const breakable = (s: string) => s.split(/([@.-])/).flatMap((part, i) => (i % 2 ? [part, <wbr key={i} />] : [part]));

/** A server's field error in words ("email: Invalid email address" → "Invalid email address"). */
const plainError = (m: string) => m.replace(/^[a-z_]+: /, "");

function InlineFact({ label, value, display, shown, type = "text", placeholder, save }: {
  label: string; value: string; display?: ReactNode; shown?: string; type?: "text" | "email" | "tel" | "date"; placeholder?: string;
  save: (v: string | null) => Promise<unknown>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const commit = async () => {
    const v = draft.trim();
    if (v === value) { setEditing(false); return; }
    setBusy(true); setError(null);
    try { await save(v || null); setEditing(false); } catch (e) { setError(plainError((e as Error).message)); } finally { setBusy(false); }
  };
  return (
    <Fact label={label}>
      {editing ? (
        <>
          <Input autoFocus type={type} aria-label={label} value={draft} disabled={busy} placeholder={placeholder} className="h-8"
            onChange={(e) => setDraft(e.target.value)} onBlur={() => { if (!busy) void commit(); }}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void commit(); } if (e.key === "Escape") { e.preventDefault(); setEditing(false); } }} />
          {error && <span className="text-xs text-danger-ink">{error}</span>}
        </>
      ) : value && display ? (
        // A link stays a link; its edit is a button beside it (a link inside a button is neither).
        <span className="flex min-w-0 items-center gap-1">
          {display}
          <button type="button" aria-label={`Edit ${label.toLowerCase()}`} onClick={() => { setDraft(value); setError(null); setEditing(true); }}
            className="shrink-0 rounded-full p-1 text-ink-faint hover:bg-panel-sunk hover:text-ink"><Pencil size={12} aria-hidden /></button>
        </span>
      ) : (
        <button type="button" className="-mx-1 rounded-[6px] px-1 text-left hover:bg-panel-sunk" aria-label={`${label}: ${value ? (shown ?? value) : "not set"}. Edit`} onClick={() => { setDraft(value); setError(null); setEditing(true); }}>
          {value ? (shown ?? value) : <span className="text-ink-faint">{placeholder ?? "Add"}</span>}
        </button>
      )}
    </Fact>
  );
}

/** Keep in touch (K9): Off, 2 weeks, Monthly or Quarterly; per person, off by default (D8). */
const KEEP = [{ value: "off", label: "Off", days: null }, { value: "14", label: "2 weeks", days: 14 }, { value: "30", label: "Monthly", days: 30 }, { value: "90", label: "Quarterly", days: 90 }] as const;

function RecordFacts({ kind, r, onRecord, onChanged }: { kind: Kind; r: CrmRecord; onRecord: (rec: string) => void; onChanged: () => void }) {
  const { ws } = useSession();
  const [asking, setAsking] = useState<{ deal: Deal; stage: "won" | "lost" } | null>(null);
  const move = useMoveDeal((deal, to, version) => setAsking(to === "won" || to === "lost" ? { deal: { ...deal, version, stage: to }, stage: to } : null), () => setAsking(null));
  const update = async (input: Record<string, unknown>) => {
    const expected_version = versionOf(r);
    const res = kind === "deal" ? (await api.op(ws.id, "crm_deal_update", { deal_id: r.id, expected_version, ...input, idempotency_key: newKey() })).deal
      : kind === "person" ? (await api.op(ws.id, "crm_person_update", { person_id: r.id, expected_version, ...input, idempotency_key: newKey() })).person
      : (await api.op(ws.id, "crm_company_update", { company_id: r.id, expected_version, ...input, idempotency_key: newKey() })).company;
    wroteVersion(r.id, res.version);
    onChanged();
    return res;
  };
  const company = (id: string | null, name: string | null, deleted: boolean) => id && name
    ? <button type="button" className="text-left font-medium underline-offset-2 hover:underline" onClick={() => onRecord(`company:${id}`)}>{name}{deleted ? " (in trash)" : ""}</button>
    : null;
  const facts: ReactNode[] = [];
  let lead: ReactNode = null;
  if (kind === "deal") {
    const d = r as Deal;
    const closed = d.stage === "won" || d.stage === "lost";
    // The stage stepper replaces the stage select (spec 2026-12-01 §3.1): pressing a step moves the deal, with Undo;
    // on Won or Lost the reason chips follow, here in the same place.
    lead = (
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <StageStepper label="Stage" stages={STAGES.filter((s) => !closed || (s !== "won" && s !== "lost") || s === d.stage).map((s) => ({ value: s, label: STAGE_LABEL[s] }))} value={d.stage} disabled={move.isPending}
            onChange={(to) => move.mutate({ deal: d, to }, { onSettled: onChanged })} />
          {!closed && <span className="text-xs tabular-nums text-ink-muted">{d.daysInStage === 0 ? "Entered today" : `${d.daysInStage} ${d.daysInStage === 1 ? "day" : "days"} in stage`}</span>}
          {closed && d.closeReason && <Badge variant="neutral" className="font-normal">{d.stage === "won" ? "Won" : "Lost"}: {REASON_NAME[d.closeReason]}</Badge>}
        </div>
        {closed && asking && asking.deal.id === d.id && asking.stage === d.stage && <ReasonChips deal={asking.deal} stage={asking.stage} onDone={() => { setAsking(null); onChanged(); }} />}
        {closed && !asking && !d.closeReason && <button type="button" className="self-start text-xs font-medium text-ink-muted underline-offset-2 hover:underline" onClick={() => setAsking({ deal: d, stage: d.stage as "won" | "lost" })}>Add why it was {d.stage}</button>}
      </div>
    );
    const v = money(d.amountValue, d.currency);
    if (v) facts.push(<Fact key="amount" label="Amount"><span className="tabular-nums">{v}</span></Fact>);
    facts.push(<InlineFact key="close" label="Expected close" type="date" value={d.expectedClose ?? ""} shown={d.expectedClose ? dateText(d.expectedClose) : undefined} placeholder="Add a date" save={(x) => update({ expected_close: x })} />);
    if (d.closedAt) facts.push(<Fact key="closed" label="Closed">{relative(d.closedAt)}</Fact>);
    const c = company(d.companyId, d.companyName, d.companyDeleted);
    if (c) facts.push(<Fact key="company" label="Company">{c}</Fact>);
    if (d.personId && d.personName) facts.push(<Fact key="contact" label="Contact"><button type="button" className="text-left font-medium underline-offset-2 hover:underline" onClick={() => onRecord(`person:${d.personId}`)}>{d.personName}{d.personDeleted ? " (in trash)" : ""}</button></Fact>);
    facts.push(<InlineFact key="source" label="Source" value={d.source ?? ""} placeholder="Where it came from" save={(x) => update({ source: x })} />);
    if (d.referredBy) facts.push(<Fact key="ref" label="Referred by"><button type="button" className="text-left font-medium underline-offset-2 hover:underline" onClick={() => onRecord(d.referredBy!.ref.split(":").slice(1).join(":"))}>{d.referredBy.title}</button></Fact>);
    if (closed && d.closeNote) facts.push(<Fact key="note" label="Why">{d.closeNote}</Fact>);
  } else if (kind === "person") {
    const p = r as Person;
    facts.push(<InlineFact key="job" label="Role" value={p.jobTitle ?? ""} placeholder="Add a role" save={(x) => update({ job_title: x })} />);
    const c = company(p.companyId, p.companyName, p.companyDeleted);
    if (c) facts.push(<Fact key="company" label="Company">{c}</Fact>);
    facts.push(<InlineFact key="email" label="Email" type="email" value={p.email ?? ""} placeholder="Add an email" save={(x) => update({ email: x })}
      display={<a className="min-w-0 underline-offset-2 [overflow-wrap:break-word] hover:underline" href={`mailto:${p.email}`}>{breakable(p.email ?? "")}</a>} />);
    facts.push(<InlineFact key="phone" label="Phone" type="tel" value={p.phone ?? ""} placeholder="Add a phone" save={(x) => update({ phone: x })} />);
    facts.push(<Fact key="touch" label="Engagement">{engagementLabel(p.engagement)}{p.lastTouchAt ? ` · last touch ${relative(p.lastTouchAt)}` : ""}</Fact>);
    lead = (
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-ink-faint" id={`keep-${p.id}`}>Keep in touch</span>
        <SegmentedTabs label="Keep in touch" idPrefix={`keep-${p.id}`} value={p.keepInTouchDays === null ? "off" : String(p.keepInTouchDays)}
          items={[...KEEP.map(({ value, label }) => ({ value, label })), ...(p.keepInTouchDays && !KEEP.some((k) => k.days === p.keepInTouchDays) ? [{ value: String(p.keepInTouchDays), label: `Every ${p.keepInTouchDays} days` }] : [])]}
          onChange={(v) => void update({ keep_in_touch_days: v === "off" ? null : Number(v) }).catch((e: Error) => toast.error(e.message))} />
        {p.keepInTouchDue && <span className="text-xs tabular-nums text-ink-muted">Next by {dateText(p.keepInTouchDue)}</span>}
      </div>
    );
  } else {
    const c = r as Company;
    facts.push(<InlineFact key="domain" label="Website" value={c.domain ?? ""} placeholder="example.com" save={(x) => update({ domain: x })}
      display={<a className="inline-flex min-w-0 items-center gap-1 underline-offset-2 hover:underline" href={`https://${(c.domain ?? "").replace(/^https?:\/\//, "")}`} target="_blank" rel="noreferrer noopener"><span className="min-w-0">{breakable(c.domain ?? "")}</span><ExternalLink size={12} aria-hidden /></a>} />);
    const v = c.openValue.map((m) => money(m.amountValue, m.currency)).filter(Boolean).join(" · ");
    if (c.relationship) facts.push(<Fact key="rel" label="Relationship">{c.relationship === "customer" ? "Customer" : "Prospect"}</Fact>);
    facts.push(<Fact key="touch" label="Engagement">{engagementLabel(c.engagement)}{c.lastTouchAt ? ` · last touch ${relative(c.lastTouchAt)}` : ""}</Fact>);
  }
  facts.push(<Fact key="active" label="Last activity">{relative(r.lastActivityAt)}</Fact>);
  return (
    <div className="flex flex-col gap-3">
      {lead}
      <dl className="m-0 grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-x-4 gap-y-3">{facts}</dl>
      {r.notes && <p className="m-0 whitespace-pre-wrap text-sm text-ink-muted">{r.notes}</p>}
      {r.tags.length > 0 && <div className="flex flex-wrap gap-1.5">{r.tags.map((t) => <Badge key={t} variant="neutral" className="font-normal">{t}</Badge>)}</div>}
    </div>
  );
}

/** Edit in place; saved against the version it opened on, so a change by the agent meanwhile is a conflict, never overwritten. */
function RecordForm({ kind, r, onDone, onCancel }: { kind: Kind; r: CrmRecord; onDone: () => void; onCancel: () => void }) {
  const { ws } = useSession();
  // The version the draft started from: a newer change meanwhile (the agent, another tab) is a conflict, never overwritten (Codex review C2).
  const [baseVersion] = useState(r.version);
  // The company as it was when the draft opened: an untouched field never relinks the record (Codex review C2, round 2).
  const [baseCompany] = useState(() => ("companyName" in r ? r.companyName : null) ?? "");
  const [f, setF] = useState<Record<string, string>>((): Record<string, string> => {
    if (kind === "deal") { const d = r as Deal; return { title: d.title, amount: d.amount ?? "", currency: d.currency ?? "", expected_close: d.expectedClose ?? "", company_name: d.companyName ?? "", person_id: d.personId ?? "", notes: d.notes ?? "" }; }
    if (kind === "person") { const p = r as Person; return { name: p.name, email: p.email ?? "", phone: p.phone ?? "", job_title: p.jobTitle ?? "", company_name: p.companyName ?? "", notes: p.notes ?? "" }; }
    const c = r as Company; return { name: c.name, domain: c.domain ?? "", notes: c.notes ?? "" };
  });
  const set = (k: string) => (e: { target: { value: string } }) => { if (k === "company_name") save.reset(); setF((x) => ({ ...x, [k]: e.target.value })); };
  const nul = (v: string | undefined) => (v && v.trim() ? v.trim() : null);
  const save = useMutation({
    mutationFn: async (companyId?: string) => {
      const base = { expected_version: baseVersion, idempotency_key: newKey() };
      const companyName = (f.company_name ?? "").trim();
      const companyChange = (_cur: string | null) => (companyId ? { company_id: companyId } : companyName === baseCompany.trim() ? {} : companyName ? { company_name: companyName } : { company_id: null });
      if (kind === "deal") {
        const d = r as Deal;
        const amount = nul((f.amount ?? "").replace(/,/g, "")); const currency = amount ? (nul(f.currency) ?? DEFAULT_CURRENCY) : null;
        return api.op(ws.id, "crm_deal_update", { ...base, deal_id: d.id, title: (f.title ?? "").trim(), amount, currency, expected_close: nul(f.expected_close), notes: nul(f.notes), ...companyChange(d.companyName), ...((f.person_id ?? "") !== (d.personId ?? "") ? { person_id: f.person_id || null } : {}) });
      }
      if (kind === "person") {
        const p = r as Person;
        return api.op(ws.id, "crm_person_update", { ...base, person_id: p.id, name: (f.name ?? "").trim(), email: nul(f.email), phone: nul(f.phone), job_title: nul(f.job_title), notes: nul(f.notes), ...companyChange(p.companyName) });
      }
      return api.op(ws.id, "crm_company_update", { ...base, company_id: r.id, name: (f.name ?? "").trim(), domain: nul(f.domain), notes: nul(f.notes) });
    },
    onSuccess: onDone,
  });
  const conflict = save.error instanceof ApiError && save.error.code === "CONFLICT_STATE" && !candidatesOf(save.error).length;
  const contacts = useQuery({ queryKey: ["crm", ws.id, "list", "person", "contacts"], enabled: kind === "deal", queryFn: () => api.op(ws.id, "crm_list", { kind: "person", limit: 100 }) });
  const id = `crm-edit-${r.id}`;
  const field = (k: string, label: string, props: Record<string, unknown> = {}) => (
    <Field label={label} htmlFor={`${id}-${k}`}><Input id={`${id}-${k}`} value={f[k] ?? ""} onChange={set(k)} {...props} /></Field>
  );
  return (
    <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); if (!save.isPending) save.mutate(undefined); }}>
      {conflict && !(save.error as ApiError).details?.existing_ref
        ? <Alert variant="warn">This record changed while you were editing (maybe your agent). Cancel and open it again to see the latest.</Alert>
        : <CompanyChoice error={save.error} busy={save.isPending} onPick={(id) => save.mutate(id)} />}
      {kind === "deal" ? (
        <>
          {field("title", "Title", { required: true, maxLength: 200, "data-autofocus": true })}
          <div className="grid grid-cols-2 gap-3 max-sm:grid-cols-1">
            {field("expected_close", "Expected close", { type: "date" })}
            {field("amount", "Amount", { inputMode: "decimal", placeholder: "e.g. 12,000", pattern: "\\d{1,3}(,?\\d{3}){0,3}(\\.\\d{1,2})?", title: "An amount, like 12,500 or 12500.50" })}
            {field("currency", "Currency", { maxLength: 3, placeholder: DEFAULT_CURRENCY })}
          </div>
          {field("company_name", "Company", { maxLength: 200 })}
          <Field label="Contact" htmlFor={`${id}-person`}>
            <select id={`${id}-person`} value={f.person_id ?? ""} onChange={set("person_id")} className="h-9 rounded-control border border-field-line bg-card px-2.5 text-sm">
              <option value="">None</option>
              {(contacts.data?.kind === "person" ? contacts.data.items : []).map((p) => <option key={p.id} value={p.id}>{p.name}{p.companyName ? ` · ${p.companyName}` : ""}</option>)}
            </select>
          </Field>
        </>
      ) : kind === "person" ? (
        <>
          {field("name", "Name", { required: true, maxLength: 200, "data-autofocus": true })}
          <div className="grid grid-cols-2 gap-3 max-sm:grid-cols-1">
            {field("email", "Email", { type: "email", maxLength: 320 })}
            {field("phone", "Phone", { type: "tel", maxLength: 60 })}
            {field("job_title", "Role", { maxLength: 120 })}
            {field("company_name", "Company", { maxLength: 200 })}
          </div>
        </>
      ) : (
        <>
          {field("name", "Name", { required: true, maxLength: 200, "data-autofocus": true })}
          {field("domain", "Website", { maxLength: 255, placeholder: "example.com" })}
        </>
      )}
      <Field label="Notes" htmlFor={`${id}-notes`}><Textarea id={`${id}-notes`} className="min-h-20" value={f.notes ?? ""} onChange={set("notes")} /></Field>
      <div className="flex items-center gap-2">
        <Button type="submit" variant="primary" disabled={save.isPending}>{save.isPending ? "Saving…" : "Save"}</Button>
        <Button type="button" variant="ghost" onClick={onCancel} disabled={save.isPending}>Cancel</Button>
      </div>
    </form>
  );
}

function CompanyRelated({ companyId, onRecord }: { companyId: string; onRecord: (rec: string) => void }) {
  const { ws } = useSession();
  const people = useQuery({ queryKey: ["crm", ws.id, "list", "person", "company", companyId], queryFn: () => api.op(ws.id, "crm_list", { kind: "person", company_id: companyId, limit: 50 }) });
  const deals = useQuery({ queryKey: ["crm", ws.id, "list", "deal", "company", companyId], queryFn: () => api.op(ws.id, "crm_list", { kind: "deal", company_id: companyId, limit: 50 }) });
  const list = (title: string, rows: { key: string; label: string; meta: string | null; rec: string }[]) => (
    <section aria-label={title} className="flex flex-col gap-1.5">
      <h3 className="m-0 text-[12.5px] font-semibold text-ink-muted">{title}</h3>
      {rows.length === 0 ? <p className="m-0 text-sm text-ink-faint">None yet.</p> : rows.map((x) => (
        <button key={x.key} type="button" onClick={() => onRecord(x.rec)} className="flex items-baseline justify-between gap-2 rounded-[10px] px-2 py-1.5 text-left hover:bg-panel-sunk">
          <span className="truncate font-medium">{x.label}</span>{x.meta && <span className="shrink-0 text-xs text-ink-muted">{x.meta}</span>}
        </button>
      ))}
    </section>
  );
  // Where we stand with this company, as Stats (spec 2026-11-30 §7): open deals and their value per currency, and
  // deals won. Only from a complete list (under the page size), never a guess from a partial one.
  const dealItems = deals.data?.kind === "deal" ? deals.data.items : [];
  const complete = deals.isSuccess && dealItems.length < 50;
  const openDeals = dealItems.filter((d) => d.stage !== "won" && d.stage !== "lost");
  const won = dealItems.filter((d) => d.stage === "won").length;
  const cents = new Map<string, number>();
  for (const d of openDeals) if (d.amount && d.currency) cents.set(d.currency, (cents.get(d.currency) ?? 0) + Math.round(Number(d.amount) * 100));
  return (
    <div className="flex flex-col gap-4">
    {complete && dealItems.length > 0 && (
      <Stats lead>
        <Stat label="Open deals" value={openDeals.length} context={openDeals.length ? "In the pipeline now" : "None open"} tone={openDeals.length ? "info" : undefined} />
        {[...cents].map(([cur, c]) => <Stat key={cur} label={cents.size > 1 ? `Open value · ${cur}` : "Open value"} value={(c / 100).toFixed(2)} currency={cur} />)}
        <Stat label="Won" value={won} context={won ? "Deals closed and won" : "None yet"} tone={won ? "ok" : undefined} />
      </Stats>
    )}
    <div className="grid grid-cols-2 gap-4 max-sm:grid-cols-1">
      {list("People", (people.data?.kind === "person" ? people.data.items : []).map((p) => ({ key: p.id, label: p.name, meta: p.jobTitle, rec: `person:${p.id}` })))}
      {list("Deals", dealItems.map((d) => ({ key: d.id, label: d.title, meta: STAGE_LABEL[d.stage], rec: `deal:${d.id}` })))}
    </div>
    </div>
  );
}

/** A linked record on the timeline; it unfolds in place with its summary, read by ref (so an archived card shows too). */
function TimelineRow({ it, onOpen }: { it: CrmTimelineItem; onOpen: (href: string) => void }) {
  if (it.type === "crm:activity") return <ActivityRow it={it} />;
  return <LinkedRow it={it} onOpen={onOpen} />;
}

/** A logged call, meeting, email or note (K7): its kind's glyph, what was said, when; a person can remove it. */
function ActivityRow({ it }: { it: CrmTimelineItem }) {
  const { ws } = useSession();
  const qc = useQueryClient();
  const remove = useMutation({
    mutationFn: () => api.op(ws.id, "crm_activity_delete", { activity_id: it.ref.split(":")[2]!, idempotency_key: newKey() }),
    onSuccess: (res) => {
      const refresh = () => qc.invalidateQueries({ queryKey: ["crm", ws.id] });
      void refresh();
      const a = res.activity;
      if (a) trashedToast(`${ACTIVITY[a.kind].label} removed`, () => api.op(ws.id, "crm_log_activity", { about: a.about, kind: a.kind, summary: a.summary, occurred_at: a.occurredAt, direction: a.direction, idempotency_key: newKey() }), refresh);
    },
    onError: (e: Error) => toast.error(`Couldn't remove it: ${e.message}`),
  });
  const k = ACTIVITY[it.activityKind ?? "note"];
  return (
    <li className="group flex items-start gap-2.5 rounded-[10px] px-2 py-2 hover:bg-panel-sunk">
      <span className="mt-0.5 shrink-0 text-ink-muted" title={k.label}>{k.icon}<span className="sr-only">{k.label}: </span></span>
      <span className="min-w-0 flex-1 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{it.title}</span>
      <span className="shrink-0 text-xs tabular-nums text-ink-faint">{relative(it.at)}</span>
      <button type="button" aria-label={`Remove this ${k.label.toLowerCase()}`} disabled={remove.isPending} onClick={() => remove.mutate()}
        className="relative shrink-0 rounded-full p-1 text-ink-faint opacity-0 hover:bg-line hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100 before:absolute before:-inset-1.5 before:content-['']"><Trash2 size={13} aria-hidden /></button>
    </li>
  );
}

function LinkedRow({ it, onOpen }: { it: CrmTimelineItem; onOpen: (href: string) => void }) {
  const { ws } = useSession();
  const [open, setOpen] = useState(false);
  const m = kindMeta(it.ref);
  const isEvent = it.ref.startsWith("calendar:event:");
  const href = hrefOf(it.ref);
  const detail = useQuery({
    queryKey: ["crm", ws.id, "timeline-item", it.ref],
    enabled: open,
    queryFn: () => api.op(ws.id, "workspace_get_context", { ref: it.ref }),
  });
  const status = it.status === "done" ? "Done" : it.status === "cancelled" ? "Cancelled" : it.state ? it.state : null;
  const when = isEvent && it.start ? it.start : it.at;
  return (
    <li className="rounded-[10px] hover:bg-panel-sunk">
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="flex w-full items-center gap-2.5 px-2 py-2 text-left">
        <span className="shrink-0 text-ink-faint">{m.icon}</span>
        <span className={cn("min-w-0 flex-1 truncate text-sm font-medium", it.status === "done" && "text-ink-faint line-through")}>{it.title}</span>
        {status && <Badge variant="neutral" className="font-normal">{status}</Badge>}
        <span className="shrink-0 text-xs tabular-nums text-ink-faint">{relative(when)}</span>
      </button>
      {open && (
        <div className="flex flex-col gap-2 px-2 pb-2.5 pl-[30px]">
          {it.via.length > 1 && <span className="text-xs text-ink-faint">Through {it.via.map((v) => v.title).join(", ")}</span>}
          <p className="m-0 whitespace-pre-wrap text-sm text-ink-muted">{detail.isLoading ? "Loading…" : ((detail.data?.found ? detail.data.summary : undefined) ?? it.summary ?? "No summary.")}</p>
          {href ? (
            <Button size="sm" variant="secondary" className="self-start" onClick={() => onOpen(href)}>Open {m.label.toLowerCase()}</Button>
          ) : isEvent && it.url ? (
            <a className={buttonVariants({ size: "sm", variant: "secondary", className: "self-start gap-1.5" })} href={it.url} target="_blank" rel="noreferrer noopener">Open<ExternalLink size={12} aria-hidden /></a>
          ) : null}
        </div>
      )}
    </li>
  );
}
