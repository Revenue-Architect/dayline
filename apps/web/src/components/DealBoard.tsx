import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { LOST_REASONS, OPEN_DEAL_STAGES, WON_REASONS, type CloseReason, type Deal, type DealStage } from "@dayline/contracts";
import { cn, toast, useDrag } from "@dayline/ui";
import { api, ApiError } from "../lib/api";
import { newKey } from "../lib/key";
import { useSession } from "../lib/session";
import { money } from "./Widgets";

const STAGE_NAME: Record<DealStage, string> = { lead: "Lead", qualified: "Qualified", proposal: "Proposal", negotiation: "Negotiation", won: "Won", lost: "Lost" };
export const REASON_NAME: Record<CloseReason, string> = {
  price: "Price", timing: "Timing", competitor: "Competitor", no_budget: "No budget", no_decision: "No decision", not_a_fit: "Not a fit",
  fit: "Good fit", value: "Value", relationship: "Relationship", referral: "Referral", other: "Other",
};
const closedStage = (s: DealStage): s is "won" | "lost" => s === "won" || s === "lost";

/** The latest version of each deal this screen wrote, so Undo and a reason saved after a move never conflict with ourselves. */
const latest = new Map<string, number>();
export const versionOf = (d: { id: string; version: number }) => Math.max(d.version, latest.get(d.id) ?? 0);
export const wroteVersion = (id: string, version: number) => latest.set(id, Math.max(version, latest.get(id) ?? 0));

/**
 * Move a deal to a stage with an Undo toast for 5 seconds (ADR-050, K3). Moving back to where it was clears a close
 * reason as any reopening does. Used by the board's drop and by the stage stepper on the record.
 */
export function useMoveDeal(onMoved?: (d: Deal, to: DealStage, version: number) => void, onUndone?: (d: Deal) => void) {
  const { ws } = useSession();
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: ["crm", ws.id] });
  // Undo of a closed deal's reopen brings its reason and note back with it (Fable review, finding 3).
  const update = (d: Deal, stage: DealStage, restore?: Deal) => api.op(ws.id, "crm_deal_update", {
    deal_id: d.id, expected_version: versionOf(d), stage,
    ...(restore && closedStage(stage) ? { close_reason: restore.closeReason, close_note: restore.closeNote } : {}),
    idempotency_key: newKey(),
  });
  return useMutation({
    mutationFn: async ({ deal, to }: { deal: Deal; to: DealStage }) => (await update(deal, to)).deal,
    onSuccess: (next, { deal, to }) => {
      latest.set(deal.id, next.version);
      onMoved?.(deal, to, next.version);
      toast(`${deal.title} moved to ${STAGE_NAME[to]}`, {
        duration: 5000,
        action: {
          label: "Undo",
          onClick: () => void update({ ...deal, version: versionOf(deal) }, deal.stage, deal)
            .then((r) => { latest.set(deal.id, r.deal.version); onUndone?.(deal); refresh(); })
            .catch((e: Error) => toast.error(`Couldn't undo: ${e.message}`)),
        },
      });
    },
    onError: (e: Error, { deal }) => toast.error(e instanceof ApiError && e.code === "CONFLICT_STATE" ? `"${deal.title}" changed meanwhile (maybe your agent); it wasn't moved.` : `Couldn't move "${deal.title}": ${e.message}`),
    onSettled: refresh,
  });
}

/**
 * Why a deal closed, as one row of chips on the card itself (spec 2026-12-01 §3.1, K1): a pick saves the reason, Skip
 * leaves it for the weekly review. Optional, never a gate (D6).
 */
export function ReasonChips({ deal, stage, onDone }: { deal: Deal; stage: "won" | "lost"; onDone: () => void }) {
  const { ws } = useSession();
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: (reason: CloseReason) => api.op(ws.id, "crm_deal_update", { deal_id: deal.id, expected_version: versionOf(deal), close_reason: reason, idempotency_key: newKey() }),
    onSuccess: (r) => { latest.set(deal.id, r.deal.version); onDone(); },
    onError: (e: Error) => toast.error(`Couldn't save the reason: ${e.message}`),
    onSettled: () => qc.invalidateQueries({ queryKey: ["crm", ws.id] }),
  });
  const reasons = stage === "won" ? WON_REASONS : LOST_REASONS;
  return (
    <div className="flex flex-col gap-2" role="group" aria-label={`Why was ${deal.title} ${stage}?`}>
      <span className="text-[13px] font-semibold">{stage === "won" ? "Won" : "Lost"}: why?</span>
      <div className="flex flex-wrap gap-1.5">
        {reasons.map((r) => (
          <button key={r} type="button" disabled={save.isPending} onClick={() => save.mutate(r)}
            className="inline-flex h-8 items-center rounded-full bg-panel-sunk px-3 text-[13px] font-semibold text-ink hover:bg-line">
            {REASON_NAME[r]}
          </button>
        ))}
        <button type="button" onClick={onDone} className="inline-flex h-8 items-center rounded-full px-3 text-[13px] font-medium text-ink-muted hover:bg-panel-sunk hover:text-ink">Skip</button>
      </div>
    </div>
  );
}

function DealCard({ deal, selected, onOpen, onDrop, onMiss, board, pointer, setDragging }: {
  deal: Deal; selected: boolean; onOpen: () => void; onDrop: (to: DealStage) => void; /** Let go outside every column: draw the card where it was. */ onMiss: () => void;
  board: React.RefObject<HTMLDivElement | null>; pointer: React.RefObject<{ x: number; y: number } | null>; setDragging: (id: string | null) => void;
}) {
  // The snap points are the other columns and the two wells, as offsets from where the card rests; read when the
  // board lays out, and again on a resize (FluidKit Drag, D12).
  const targets = useRef<DealStage[]>([]);
  const drag = useDrag({
    axis: "both",
    // Where the pointer lets go decides the column: a flick does not carry on (final QA: a quick drag over Qualified
    // landed on Negotiation, and one toward Proposal on Won).
    deceleration: 0,
    snaps: ({ element }) => {
      const me = element.getBoundingClientRect();
      const drops = [...(board.current?.querySelectorAll<HTMLElement>("[data-drop]") ?? [])].filter((el) => el.dataset.drop !== deal.stage);
      targets.current = drops.map((el) => el.dataset.drop as DealStage);
      // A column's point is level with the card (inside the column), so a drag straight across lands; a well's is its middle.
      const cy = me.top + me.height / 2;
      return [{ x: 0, y: 0 }, ...drops.map((el) => {
        const r = el.getBoundingClientRect();
        const y = el.dataset.drop === "won" || el.dataset.drop === "lost" ? r.top + r.height / 2 : Math.min(Math.max(cy, r.top + 48), Math.max(r.top + 48, r.bottom - 48));
        return { x: r.left + r.width / 2 - (me.left + me.width / 2), y: y - cy };
      })];
    },
    onSnapChange: (i) => {
      const to = i > 0 ? targets.current[i - 1] : undefined;
      if (!to) return;
      // The library takes the nearest point however far off: let go outside the board and the card goes back.
      const at = pointer.current, box = board.current?.getBoundingClientRect(), col = board.current?.querySelector(`[data-drop="${to}"]`)?.getBoundingClientRect();
      if (at && box && col && (at.x < col.left - 12 || at.x > col.right + 12 || at.y < box.top - 24 || at.y > box.bottom + 24)) { onMiss(); return; }
      onDrop(to);
    },
  });
  // The wells show while any card is under a pointer.
  useEffect(() => { setDragging(drag.dragging ? deal.id : null); }, [drag.dragging]); // eslint-disable-line react-hooks/exhaustive-deps
  const value = deal.amountValue != null ? money(deal.amountValue, deal.currency) : null;
  return (
    <div ref={drag.element} className={cn("dl-board-card touch-none", drag.dragging && "is-dragging")} data-deal={deal.id}
      onPointerUp={() => setTimeout(() => setDragging(null), 0)}>
      <button type="button" aria-current={selected || undefined} onClick={onOpen} className={cn("flex w-full flex-col gap-0.5 rounded-[12px] bg-card px-3 py-2.5 text-left shadow-card", selected && "ring-2 ring-ink")}>
        <span className="text-[13.5px] font-semibold [overflow-wrap:anywhere]">{deal.title}</span>
        {(deal.companyName || value) && (
          <span className="flex min-w-0 items-baseline justify-between gap-2 text-xs text-ink-muted">
            <span className="truncate">{deal.companyName ?? ""}</span>{value && <span className="shrink-0 tabular-nums">{value}</span>}
          </span>
        )}
        <span className="text-xs text-ink-faint">{deal.daysInStage === 0 ? "In stage today" : `${deal.daysInStage} ${deal.daysInStage === 1 ? "day" : "days"} in stage`}</span>
      </button>
    </div>
  );
}

/**
 * The Deals board (spec 2026-12-01 §3.1, K3): one column per open stage with its count and total, and while a card is
 * dragged two wells at the right edge, Won and Lost. A drop moves the deal at once with Undo; on Won or Lost the card
 * itself becomes a row of reason chips. The stage stepper on the record does the same move from a keyboard.
 */
export function DealBoard({ deals, selected, onOpen }: { deals: Deal[]; selected: string | null; onOpen: (d: Deal) => void }) {
  const board = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [missed, setMissed] = useState(0);
  // Where the pointer is. The drag library settles a drop in its own window listener, before any element hears of it, so
  // this listens there too, from before a drag begins.
  const pointer = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => {
    const see = (e: PointerEvent) => { pointer.current = { x: e.clientX, y: e.clientY }; };
    const on = ["pointerdown", "pointermove", "pointerup"] as const;
    for (const t of on) window.addEventListener(t, see, { capture: true, passive: true });
    return () => { for (const t of on) window.removeEventListener(t, see, { capture: true }); };
  }, []);
  // Where a dropped deal shows until the list refetches, and the card that is asking why it closed.
  const [placed, setPlaced] = useState<Record<string, DealStage>>({});
  const [closing, setClosing] = useState<{ deal: Deal; stage: "won" | "lost"; from: DealStage } | null>(null);
  const move = useMoveDeal((deal, to, version) => { if (closedStage(to)) setClosing({ deal: { ...deal, version, stage: to }, stage: to, from: deal.stage }); },
    (deal) => setClosing((c) => (c?.deal.id === deal.id ? null : c)));
  const drop = (deal: Deal, to: DealStage) => {
    setDragging(null);
    setPlaced((p) => ({ ...p, [deal.id]: to }));
    move.mutate({ deal, to }, { onError: () => setPlaced((p) => { const n = { ...p }; delete n[deal.id]; return n; }) });
  };
  // A refetch is the truth again (a move, an Undo, the agent): what was placed by hand gives way to it.
  useEffect(() => { setPlaced((p) => Object.fromEntries(Object.entries(p).filter(([id, s]) => deals.find((d) => d.id === id)?.stage !== s))); }, [deals]);
  const stageOf = (d: Deal) => placed[d.id] ?? d.stage;
  return (
    <div ref={board} className={cn("dl-board", dragging && "is-dragging")} role="group" aria-label="Deals by stage">
      {OPEN_DEAL_STAGES.map((stage) => {
        const col = deals.filter((d) => stageOf(d) === stage || (closing?.deal.id === d.id && closing.from === stage));
        const totals = new Map<string, number>();
        for (const d of col) if (d.amountValue != null && d.currency && closing?.deal.id !== d.id) totals.set(d.currency, (totals.get(d.currency) ?? 0) + d.amountValue);
        return (
          <section key={stage} className="dl-board-col" data-drop={stage} aria-label={STAGE_NAME[stage]}>
            <h3 className="dl-board-head">
              <span>{STAGE_NAME[stage]}</span>
              <span className="tabular-nums text-ink-faint">{col.filter((d) => closing?.deal.id !== d.id).length}</span>
              <span className="ml-auto truncate tabular-nums text-ink-muted">{[...totals].map(([c, v]) => money(v, c)).join(" · ")}</span>
            </h3>
            <div className="flex flex-col gap-2">
              {col.map((d) => closing?.deal.id === d.id
                ? <div key={d.id} className="rounded-[12px] bg-card px-3 py-2.5 shadow-card"><ReasonChips deal={closing.deal} stage={closing.stage} onDone={() => setClosing(null)} /></div>
                : <DealCard key={`${d.id}:${stageOf(d)}:${missed}`} deal={d} onMiss={() => { setDragging(null); setMissed((n) => n + 1); }} selected={selected === `deal:${d.id}`} onOpen={() => onOpen(d)} onDrop={(to) => drop(d, to)} board={board} pointer={pointer} setDragging={setDragging} />)}
            </div>
          </section>
        );
      })}
      <div className="dl-board-wells" aria-hidden={!dragging}>
        {(["won", "lost"] as const).map((s) => <div key={s} className="dl-board-well" data-drop={s}>{STAGE_NAME[s]}</div>)}
      </div>
    </div>
  );
}
