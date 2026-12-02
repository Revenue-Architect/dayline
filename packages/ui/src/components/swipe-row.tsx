import type { ReactNode } from "react";
import { useDrag } from "@fluidkit/react";
import { cn } from "../lib/utils";

export interface SwipeAction { label: string; icon?: ReactNode; className?: string }

/**
 * A list row that can be swiped sideways to act on it (FR-IN-9). FluidKit's Drag owns the motion:
 * it follows the finger, rubber-bands past the ends, and a flick or a drag past half the width
 * settles on an action. The row is uncontrolled: the parent hides it when `onSwipe` fires and mounts
 * it again (back at rest) if the person undoes.
 */
export function SwipeRow({ right, left, onSwipe, disabled, className, children }: {
  /** Revealed when the row is dragged to the right. */
  right?: SwipeAction;
  /** Revealed when the row is dragged to the left. */
  left?: SwipeAction;
  onSwipe: (direction: "right" | "left") => void;
  disabled?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const drag = useDrag({
    axis: "x",
    disabled,
    snaps: ({ width }) => [0, right ? width : 0, left ? -width : 0],
    onSnapChange: (snap) => { if (snap === 1 && right) onSwipe("right"); if (snap === 2 && left) onSwipe("left"); },
  });
  return (
    <div className={cn("relative isolate overflow-hidden rounded-card", className)}>
      {!disabled && (
        // Shown only while a swipe is under way, so its colour never rims the row's rounded corners at rest.
        <div aria-hidden className={cn("absolute inset-0 -z-10 flex items-center justify-between text-[13px] font-semibold text-on-primary transition-opacity duration-300", drag.dragging || drag.snap !== 0 ? "opacity-100" : "opacity-0")}>
          <span className={cn("flex h-full flex-1 items-center gap-2 pl-5", right ? right.className ?? "bg-ink" : "")}>{right?.icon}{right?.label}</span>
          <span className={cn("flex h-full flex-1 items-center justify-end gap-2 pr-5", left ? left.className ?? "bg-ink-muted" : "")}>{left?.label}{left?.icon}</span>
        </div>
      )}
      {/* The sliding layer carries the page colour, so the actions underneath show only while it moves. */}
      <div ref={drag.element} className="touch-pan-y bg-panel">{children}</div>
    </div>
  );
}
