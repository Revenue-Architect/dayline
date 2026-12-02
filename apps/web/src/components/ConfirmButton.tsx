import { useId, useState, type ReactNode } from "react";
import { Button, Morph, buttonVariants, useMorphCard } from "@dayline/ui";

/**
 * A button that asks first: it grows in place into a small card with the question and the choice,
 * its label flying into the card's confirm button (FluidKit Morph, the same one-surface morph as
 * "+ New"), instead of the browser's own confirm() dialog, which stops the page and can't be styled.
 * The card opens from the button's own side: `align="end"` for a button at the right of a row.
 */
export function ConfirmButton({ label, question, confirmLabel, onConfirm, disabled, align = "start", open: openProp, onOpenChange, triggerClassName, trigger }: {
  label: string;
  question: ReactNode;
  /** The card's confirm button; `label` unless given. */
  confirmLabel?: string;
  onConfirm: () => void;
  disabled?: boolean;
  align?: "start" | "end";
  /** Controlled open state, for a keyboard shortcut that asks too (Inbox's A on Retry). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** The trigger's classes and content, when it isn't the default quiet button. */
  triggerClassName?: string;
  trigger?: ReactNode;
}) {
  const [own, setOwn] = useState<"button" | "ask">("button");
  const view = openProp === undefined ? own : openProp ? "ask" : "button";
  const setView = (v: "button" | "ask") => { if (openProp === undefined) setOwn(v); onOpenChange?.(v === "ask"); };
  const questionId = useId();
  const cardId = useId();
  const card = useMorphCard({ rest: "button", value: view, onValueChange: setView });
  return (
    <div className="dl-morph-scene shrink-0">
      {/* An opaque ground: the card grows out of the button, and a see-through start shows the page through it. */}
      <button {...card.props("button")} type="button" disabled={disabled} aria-haspopup="dialog" aria-expanded={card.open} aria-controls={card.open ? cardId : undefined} aria-label={trigger ? label : undefined}
        className={triggerClassName ?? buttonVariants({ variant: "ghost", size: "sm", className: "bg-card" })} onClick={() => setView("ask")}>
        {trigger ?? <Morph.Match name="confirm">{label}</Morph.Match>}
      </button>
      <div {...card.props("ask")} id={cardId} role="alertdialog" aria-label={confirmLabel ?? label} aria-describedby={questionId}
        className="dl-morph-card w-[min(280px,calc(100vw-32px))] p-3.5" style={{ top: -6, [align === "end" ? "right" : "left"]: -6 }}>
        <p id={questionId} className="m-0 mb-3 text-sm leading-snug">{question}</p>
        <div className="flex items-center justify-end gap-2">
          {/* Focus starts on the safe choice (WAI-ARIA alert dialog pattern, for a destructive action). */}
          <Button type="button" variant="ghost" size="sm" data-autofocus onClick={() => setView("button")}>Cancel</Button>
          {/* In Dark the primary is red too, so the destructive choice takes the danger wash, not a second red fill. */}
          <Button type="button" variant="brand" size="sm" className="dark:border-transparent dark:bg-danger-wash dark:text-danger-ink dark:hover:not-disabled:bg-danger-wash dark:hover:not-disabled:text-ink" onClick={() => { setView("button"); onConfirm(); }}>
            <Morph.Match name="confirm">{confirmLabel ?? label}</Morph.Match>
          </Button>
        </div>
      </div>
    </div>
  );
}
