import type { ComponentProps, ReactNode } from "react";
import { cn } from "../lib/utils";

/** A keyboard shortcut hint. Inside a primary button it switches to light-on-dark. */
export function Kbd({ className, ...props }: ComponentProps<"kbd">) {
  return (
    <kbd
      className={cn(
        "ml-1 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[5px] border border-line px-1 font-sans text-[11px] font-medium text-ink-faint",
        "in-data-[variant=primary]:border-primary-fill-hover in-data-[variant=primary]:text-kbd-on-primary",
        "max-md:hidden",
        className,
      )}
      {...props}
    />
  );
}

/** A quiet sentence-case label over a group of rows (Today's sections); aligned with the rows' text. */
export function SectionTitle({ className, ...props }: ComponentProps<"h2">) {
  return <h2 className={cn("mb-1 px-3 text-[13px] font-semibold tracking-[-0.005em] text-ink-faint", className)} {...props} />;
}

/** What a list or panel shows when it has nothing yet: one calm sentence, an optional next step. */
export function EmptyState({ className, action, children, ...props }: ComponentProps<"div"> & { action?: ReactNode }) {
  return (
    <div className={cn("flex flex-col items-start gap-3 px-3 py-2 text-[14px] text-ink-faint", className)} {...props}>
      <div>{children}</div>
      {action}
    </div>
  );
}

/** A small rounded chip (Chat tool calls): neutral, or `failed` in the danger colours. */
export function chipClass({ failed, className }: { failed?: boolean; className?: string } = {}) {
  return cn(
    "inline-flex h-[22px] items-center gap-[5px] rounded-full border-0 px-[9px] text-xs font-[550]",
    failed ? "bg-danger-wash text-danger-ink" : "bg-panel-sunk text-ink-muted",
    className,
  );
}

/** Live/health dot. */
export function StatusDot({ state, frame, className, ...props }: ComponentProps<"span"> & { state: "ok" | "bad" | "idle"; frame?: boolean }) {
  // `frame`: on the rail, which stays light in dark mode, so it takes the frame's status colours (dark mode plan D3).
  const fill = frame
    ? (state === "ok" ? "bg-[var(--dl-shell-ok)]" : state === "bad" ? "bg-shell-accent" : "bg-shell-muted")
    : (state === "ok" ? "bg-ok" : state === "bad" ? "bg-brand" : "bg-shell-muted dark:bg-ink-faint");
  return (
    <span
      aria-hidden
      className={cn("inline-block size-[7px] shrink-0 rounded-full", fill, className)}
      {...props}
    />
  );
}

/** A label + control + optional hint, wired for screen readers. Pass the control's id as `htmlFor`. */
export function Field({ label, htmlFor, hint, className, children }: { label: ReactNode; htmlFor: string; hint?: ReactNode; className?: string; children: ReactNode }) {
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      <label htmlFor={htmlFor} className="text-[12.5px] font-semibold text-ink-muted">{label}</label>
      {children}
      {hint && <p className="m-0 text-xs text-ink-faint">{hint}</p>}
    </div>
  );
}

/**
 * Classes for a list row (Inbox cards, Today's sections, notes), for a button or a link: a plain line on
 * the page, not a boxed card, so a list reads as one calm column. Hover tints it; the selected row is lifted
 * onto white with an ink outline, as a selected task is; vermilion stays for urgency.
 */
export function listCardClass({ selected, className }: { selected?: boolean; className?: string } = {}) {
  return cn(
    "grid w-full grid-cols-[auto_1fr_auto] gap-x-2.5 gap-y-0.5 rounded-[12px] border border-transparent px-3 py-2.5 text-left text-ink no-underline",
    "transition-[border-color,box-shadow,background-color] duration-150 ease-out",
    selected ? "border-ink bg-card shadow-card" : "hover:bg-panel-sunk",
    className,
  );
}
