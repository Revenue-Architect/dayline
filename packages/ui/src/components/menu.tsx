import type { ComponentProps, ReactNode } from "react";
import { cn } from "../lib/utils";

/** Small uppercase heading inside a MorphPopover card. Decorative: the card's title names it. */
export function MenuLabel({ className, ...props }: ComponentProps<"div">) {
  return <div aria-hidden className={cn("px-2.5 pt-2 pb-1 text-[11.5px] font-[650] uppercase tracking-[0.06em] text-ink-faint", className)} {...props} />;
}

/** One choice in a MorphPopover card: label on the left, an optional hint (time, shortcut) on the right. */
export function MenuItem({ hint, className, children, ...props }: ComponentProps<"button"> & { hint?: ReactNode }) {
  return (
    <button
      type="button"
      className={cn(
        "flex h-[38px] items-center justify-between gap-3 rounded-[9px] border-0 bg-transparent px-2.5 text-left font-[550] text-ink transition-[background-color,scale] duration-[160ms] ease-out hover:bg-panel-sunk active:scale-[0.97] motion-reduce:active:scale-100 focus-visible:outline-offset-[-2px] max-md:h-11",
        className,
      )}
      {...props}
    >
      <span className="min-w-0 truncate">{children}</span>
      {hint && <span className="text-[12.5px] tabular-nums text-ink-muted">{hint}</span>}
    </button>
  );
}
