import type { Card } from "@dayline/contracts";
import { Check, Clock, Minus, X, type LucideIcon } from "lucide-react";
import { Badge, cn } from "@dayline/ui";
import { relative } from "../lib/time";
import { CardIcon, kindLabel } from "./CardIcon";

/** How a finished card ended, as a word and a glyph. `converted` and `timeout` are never written, so they show nothing. */
const OUTCOME: Partial<Record<NonNullable<Card["resolution"]>, { word: string; Icon: LucideIcon }>> = {
  approved: { word: "Approved", Icon: Check }, done: { word: "Done", Icon: Check },
  denied: { word: "Denied", Icon: X }, dismissed: { word: "Dismissed", Icon: Minus }, expired: { word: "Expired", Icon: Clock },
};

/** A finished card's outcome in the surrounding text's own type: glyph and word, no badge or tint (design rule #1). */
export function CardOutcome({ card, className }: { card: Card; className?: string }) {
  const o = card.resolution ? OUTCOME[card.resolution] : undefined;
  if (!o) return null;
  const word = card.resolution === "approved" && card.kind === "commitment" ? "Tracked" : o.word;
  return <span data-outcome={card.resolution} className={cn("inline-flex items-center gap-1", className)}><o.Icon size={12} aria-hidden />{word}</span>;
}

/** The inside of an Inbox card row; the caller owns the element (button or link) and `listCardClass`. */
export function CardRowContent({ card, compact }: { card: Card; compact?: boolean }) {
  // A finished card is dated by when it ended: archiving later bumps updatedAt. A report or briefing by when it was written.
  const when = card.resolution && card.resolvedAt ? card.resolvedAt : (card.writtenAt ?? card.updatedAt);
  return (
    <>
      <span className="row-span-2 grid size-7 place-items-center rounded-lg bg-panel-sunk text-ink-muted"><CardIcon kind={card.kind} /></span>
      <span className="line-clamp-2 font-semibold tracking-[-0.01em]">{card.title}</span>
      <span data-row-meta className="text-xs tabular-nums text-ink-faint">{card.dueAt ? `Due ${relative(card.dueAt)}` : relative(when)}</span>
      <span data-row-meta className="col-start-2 col-end-4 flex items-center gap-2 overflow-hidden whitespace-nowrap text-[12.5px] text-ink-faint">
        <span>{kindLabel[card.kind]}</span>
        <CardOutcome card={card} className="text-ink-muted" />
        {!compact && card.priority === "urgent" && <Badge variant="urgent">Urgent</Badge>}
        {!compact && card.priority === "high" && <Badge variant="high">High</Badge>}
        {!compact && (card.executionOutcome === "unknown" || card.executionOutcome === "error") && <Badge variant="warn">Check outcome</Badge>}
        {!compact && card.state === "executing" && <Badge>Working…</Badge>}
        {card.summary && <span className="truncate">{card.summary}</span>}
      </span>
    </>
  );
}
