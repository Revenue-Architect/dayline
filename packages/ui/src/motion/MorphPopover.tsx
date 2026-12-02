import { useCallback, useLayoutEffect, useReducer, useRef, type ButtonHTMLAttributes, type KeyboardEventHandler, type ReactNode, type Ref } from "react";
import { useMorphCard } from "./useMorphCard";

/**
 * A button that becomes its panel, as one shape (FluidKit Morph via useMorphCard; founder's references,
 * 2026-11-28): the panel grows from the button's own box where it is and folds back into it. It opens
 * toward the room there is: down from a button in the upper part of the screen, up from one near the
 * bottom (the phone bar, a composer), and lined up with the button's left or right edge by which half
 * it is in. The same on phones; no bottom sheet. Escape, an outside press and focus are useMorphCard's.
 *
 * Its props are the ones the menus, pickers and choices across the app already pass (Snooze, Dismiss
 * reasons, the kind filter, the model picker, tool calls, the chat pickers, More).
 */
export interface MorphPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Content of the trigger button. */
  trigger: ReactNode;
  triggerProps?: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick" | "children">;
  triggerRef?: Ref<HTMLButtonElement>;
  /** Replaces the trigger's default toggle. */
  onTriggerClick?: () => void;
  /** Classes for the wrapper that holds the button and its panel (it is what sits in the layout). */
  sceneClassName?: string;
  /** Panel width in px (narrowed to the screen). */
  panelWidth?: number;
  /** False while something in the panel saves: Escape and outside presses wait. */
  dismissible?: boolean;
  panelId?: string;
  panelLabel?: string;
  panelRole?: string;
  panelRef?: Ref<HTMLDivElement>;
  onPanelKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  /** After the panel has folded back into the button. */
  onDidClose?: () => void;
  children: ReactNode;
}

const assignRef = <T,>(ref: Ref<T> | undefined, value: T | null) => {
  if (typeof ref === "function") ref(value);
  else if (ref) (ref as { current: T | null }).current = value;
};

type Place = { v: "above" | "below"; h: "start" | "end"; maxW?: number; maxH?: number };

/** The box a popover must stay inside: the nearest ancestor that clips or scrolls, else the window. */
function frameOf(el: HTMLElement) {
  for (let a = el.parentElement; a && a !== document.body && a !== document.documentElement; a = a.parentElement) {
    const cs = getComputedStyle(a);
    if (cs.overflowX !== "visible" || cs.overflowY !== "visible") { const r = a.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; }
  }
  return { left: 0, right: window.innerWidth, top: 0, bottom: window.innerHeight };
}
function placeIn(button: HTMLElement, panelWidth: number): Place {
  const r = button.getBoundingClientRect();
  const f = frameOf(button);
  const gap = 8;
  const maxW = Math.max(160, Math.floor(f.right - f.left - 2 * gap));
  const w = Math.min(panelWidth, maxW);
  // Lined up with the button's left edge if it fits that way, else its right edge, else the side with more room.
  const h = r.left + w <= f.right - gap ? "start" : r.right - w >= f.left + gap ? "end" : (f.right - r.left >= r.right - f.left ? "start" : "end");
  // The panel starts over the button (top or bottom edge with it), so the room runs from the button's far edge.
  const below = f.bottom - r.top - gap, above = r.bottom - f.top - gap;
  const v = above > below && below < 320 ? "above" : "below";
  // Never wider than the room on its side, so it never reaches past the box.
  const room = h === "start" ? f.right - gap - r.left : r.right - f.left - gap;
  return { v, h, maxW: Math.max(160, Math.floor(Math.min(maxW, room))), maxH: Math.max(160, Math.floor(v === "below" ? below : above)) };
}

export function MorphPopover({ open, onOpenChange, trigger, triggerProps, triggerRef, onTriggerClick, sceneClassName, panelWidth = 240, dismissible = true, panelId, panelLabel, panelRole, panelRef, onPanelKeyDown, onDidClose, children }: MorphPopoverProps) {
  const value = open ? "panel" : "button";
  const card = useMorphCard({
    rest: "button", value, dismissible,
    onValueChange: (v) => onOpenChange(v === "panel"),
    onRest: (at) => { if (at === "button") onDidClose?.(); },
  });
  const button = useRef<HTMLButtonElement | null>(null);
  // Where it opens, read from the button as it opens (in render, before the morph measures the panel): inside the box
  // that scrolls around it, not the window, so a panel never sticks out of a sidebar or a message list and widens it
  // into a sideways scroll, nor is cut off by its edge (founder, 2026-11-30, Chat). It takes the side with room,
  // and at most the box's width and the height on that side.
  // A panel that has not opened yet rests upward: laid out (though transparent) below the last line of a conversation, it
  // made the scroll area taller than its content (founder, 2026-11-30); overflow upward never adds scroll. Opening places it.
  const place = useRef<Place>({ v: "above", h: "start" });
  const wasOpen = useRef(open);
  if (open && !wasOpen.current && button.current && typeof window !== "undefined") place.current = placeIn(button.current, panelWidth);
  wasOpen.current = open;
  // Before the first open, the closed panel (laid out, though transparent) waits on the side it will open
  // toward: lined up with a button near the right edge, it would stick out past a scrolling container and
  // let it scroll sideways (QA Maya, 2026-11-29: the Inbox's Dismiss moved the page 88 px).
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  useLayoutEffect(() => {
    if (!button.current || wasOpen.current) return;
    const next = placeIn(button.current, panelWidth);
    if (next.h !== place.current.h || next.maxW !== place.current.maxW) { place.current = { ...place.current, h: next.h, maxW: next.maxW }; rerender(); }
  }, []);
  const buttonProps = card.props("button");
  const panelProps = card.props("panel");
  // Stable refs: a new callback each render would detach and re-add the states in the morph.
  const outer = useRef({ triggerRef, panelRef, buttonRef: buttonProps.ref, panelStateRef: panelProps.ref });
  outer.current = { triggerRef, panelRef, buttonRef: buttonProps.ref, panelStateRef: panelProps.ref };
  const setButton = useCallback((node: HTMLButtonElement | null) => { button.current = node; outer.current.buttonRef(node); assignRef(outer.current.triggerRef, node); }, []);
  const setPanel = useCallback((node: HTMLDivElement | null) => { outer.current.panelStateRef(node); assignRef(outer.current.panelRef, node); }, []);
  return (
    <span className={`dl-morph-scene dl-pop-scene ${sceneClassName ?? ""}`.trim()}>
      <button
        type="button"
        aria-haspopup="dialog"
        {...triggerProps}
        ref={setButton}
        inert={buttonProps.inert}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => { if (onTriggerClick) onTriggerClick(); else onOpenChange(!open); }}
      >
        {trigger}
      </button>
      <div
        ref={setPanel}
        inert={panelProps.inert}
        id={panelId}
        role={panelRole ?? "dialog"}
        aria-label={panelLabel}
        onKeyDown={onPanelKeyDown}
        className={`dl-morph-card dl-pop dl-pop--${place.current.v} dl-pop--${place.current.h}`}
        style={{
          width: `min(${panelWidth}px, ${place.current.maxW ? `${place.current.maxW}px` : "calc(100vw - 24px)"})`,
          ...(place.current.maxH ? { maxHeight: `min(${place.current.maxH}px, 70vh, 520px)` } : {}),
        }}
      >
        <div className="dl-tray-body">{children}</div>
      </div>
    </span>
  );
}
