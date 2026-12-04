import { useCallback, useEffect, useRef } from "react";
import { useMorph } from "@fluidkit/react";

/**
 * A control that grows into its card, and a card that reshapes into its other states, as one shape
 * with shared pieces (FluidKit Morph, founder's references 2026-11-28: the trigger is the surface; the
 * shape grows from the trigger's own box and stays on its side of the screen; pieces marked
 * `<Morph.Match name>` (FluidKit's `data-fk-match`) fly to their match in the next state).
 *
 * FluidKit leaves Escape, outside presses and focus to the app (its docs, "Get started"); this adds
 * them: Escape or a press outside the open state goes back to `rest`; opening moves focus into the
 * state (its `[data-autofocus]`, else the first menu item, field or button); coming back to rest from
 * inside hands focus to the trigger (its `[data-morph-return]` element when it has several controls).
 *
 * Lay states out where they should appear: `rest` in the flow, the others absolutely positioned over
 * it with the `dl-morph-card` class (hidden by CSS until current, as FluidKit requires).
 */
/**
 * One spring for the shape's center and its size, so the edge or corner a card grows from stays put.
 * FluidKit's defaults send the center ahead of the size on a bouncier spring (further vertically), so a
 * card anchored top-right slid 31 px down and back while it opened, and a task card 77 px (founder,
 * 2026-11-28: "a weird jump when they get opened"; frame trace in tests/probe-jump.spec.ts).
 */
const grow = { duration: 0.32, bounce: 0.08 };
const shrink = { duration: 0.26, bounce: 0 };
const SPRINGS = {
  grow: { x: grow, y: grow, width: grow, height: grow },
  shrink: { x: shrink, y: shrink, width: shrink, height: shrink },
};

export function useMorphCard<V extends string>({ rest, value, onValueChange, onRest, dismissible = true, keepFor, scrollAtRest = true, onProgress }: {
  /** The trigger's state, the one it folds back into. */
  rest: V;
  value: V;
  onValueChange: (next: V) => void;
  /** It came to rest in a state (after the fold back into `rest`, for follow-ups like navigating). */
  onRest?: (at: V) => void;
  /** False while the card saves: Escape and outside presses wait. */
  dismissible?: boolean;
  /** Presses inside elements matching this stay with the card (opt-in: a task editor keeps its edits while the
   *  search opened over it is used). Menus, popovers and confirmations leave it unset and dismiss as usual. */
  keepFor?: string;
  /** Bring the open card into view once it rests. A card that makes room before it opens (a task row) turns this
   *  off: a second movement after the flight reads as a jump (founder, 2026-11-30; spec §1). */
  scrollAtRest?: boolean;
  /** Every frame of a flight, how far along it is (0 to 1, past 1 on a bounce): to move something with the shape. */
  onProgress?: (progress: number, to: V, from: V | null) => void;
}) {
  const els = useRef(new Map<V, HTMLElement>());
  const latest = useRef({ rest, value, onValueChange, onRest, dismissible, scrollAtRest, onProgress });
  latest.current = { rest, value, onValueChange, onRest, dismissible, scrollAtRest, onProgress };
  // In order of preference, not document order: a card's close button comes first in the markup.
  const focusIn = (el: HTMLElement | undefined) => {
    for (const sel of ["[data-autofocus]:not(:disabled)", "[role=menuitem]", "input:not([type=hidden]):not(:disabled), textarea:not(:disabled), select:not(:disabled)", "button:not(:disabled)"]) {
      const target = el?.querySelector<HTMLElement>(sel);
      if (target) { target.focus({ preventScroll: true }); return; }
    }
  };
  const morph = useMorph<V>({
    value,
    spring: SPRINGS,
    onValueChange: (v) => latest.current.onValueChange(v),
    onProgress: (p, to, from) => latest.current.onProgress?.(p, to, from),
    // Only if the card asked for is still this one by the next frame (a quick close or reduced motion).
    onStart: (to) => { if (to !== latest.current.rest) requestAnimationFrame(() => { if (latest.current.value === to) focusIn(els.current.get(to)); }); },
    onRest: (at) => {
      // The state is hidden until it arrives, so focus that couldn't land at the start lands now.
      if (at !== latest.current.rest) {
        const el = els.current.get(at);
        if (!el?.contains(document.activeElement)) focusIn(el);
        // A card opened low on the page (a task near the end of a list) is brought into view whole.
        if (latest.current.scrollAtRest) el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }
      if (at === latest.current.rest) {
        const active = document.activeElement;
        const insideCard = [...els.current.entries()].some(([v, el]) => v !== latest.current.rest && el.contains(active));
        if (insideCard || active === document.body) {
          const trigger = els.current.get(latest.current.rest);
          const back = trigger?.querySelector<HTMLElement>("[data-morph-return]")
            ?? (trigger?.matches("button, a, [tabindex]") ? trigger : trigger?.querySelector<HTMLElement>("button, a, [tabindex]"));
          back?.focus({ preventScroll: true });
        }
      }
      latest.current.onRest?.(at);
    },
  });
  // One ref per state for the hook's life: a new function each render would detach and re-add the state.
  const refs = useRef(new Map<V, (el: HTMLElement | null) => void>());
  const state = useCallback((v: V) => {
    let ref = refs.current.get(v);
    if (!ref) {
      const engineRef = morph.state(v);
      ref = (el: HTMLElement | null) => {
        if (el) els.current.set(v, el); else els.current.delete(v);
        engineRef(el);
      };
      refs.current.set(v, ref);
    }
    return ref;
  }, [morph.state]);

  /**
   * A state's ref and its `inert`: FluidKit leaves states it isn't at transparent but laid out, so the
   * ones away are taken out of focus, presses and the accessibility tree (a state that is fading out is
   * already away). Spread on each state: `<div {...card.props("menu")} />`.
   */
  const props = useCallback((v: V) => ({ ref: state(v), inert: v !== value ? true : undefined }), [state, value]);

  const open = value !== rest;
  useEffect(() => {
    if (!open) return;
    const back = () => { if (latest.current.dismissible) latest.current.onValueChange(latest.current.rest); };
    // A morphlet card or nested morph card (ConfirmButton inside a task card) takes its own Escape first (Gemini QA round 2, 8).
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      // Escape in a surface this card keeps for (the Assistant sheet over a task) belongs to that surface, whatever
      // inside it has focus. Only a named toggle whose surface is closed (focus back on it) is not one (Codex review).
      const active = document.activeElement as Element | null;
      const closedToggle = !!keepFor && !!active?.matches?.(keepFor) && active.matches('[aria-pressed="false"], [aria-expanded="false"]');
      if (keepFor && active?.closest?.(keepFor) && !closedToggle) return;
      // A kept surface that is open as a modal (the phone Assistant sheet) owns Escape wherever focus is, even on the
      // page body after a tap on its text (Codex review).
      if (keepFor && document.querySelector(`:is(${keepFor})[aria-modal="true"]:not([inert])`)) return;
      // With focus inside an open morph card, that card takes Escape, not an older one also open (Codex QA Q1);
      // a morphlet layer elsewhere still goes first when focus is in none.
      const el = els.current.get(value);
      const focusCard = (document.activeElement as Element | null)?.closest?.(".dl-morph-card:not([inert])");
      if (focusCard && el && focusCard !== el && !el.contains(focusCard)) return;
      if (!focusCard && document.querySelector(".morphlet-layer")) return;
      if (els.current.get(value)?.querySelector(".dl-morph-card:not([inert])")) return;
      e.preventDefault(); back();
    };
    const onDown = (e: PointerEvent) => {
      const card = els.current.get(value);
      const t = e.target as Node | null;
      // A press inside another layer (a toast, a menu opened from the card) isn't outside the card.
      if (!card || !t || card.contains(t) || (t as Element).closest?.("[data-sonner-toaster], .morphlet-layer")) return;
      // Nor, for a card that opts in, a press inside the surfaces it names (Codex review, 2026-11-29).
      if (keepFor && (t as Element).closest?.(keepFor)) return;
      // FluidKit's flying shape is the card mid-flight, a sibling of the states (Gemini QA round 2, 2).
      if (card.parentElement?.contains(t) && (t as Element).closest?.("[data-fk-part]")) return;
      // A press on what opens another card folds this one on its click, not on the press: folding first moved the
      // other row out from under the pointer, so the click missed it (Fable review, 2026-12-04).
      const opener = (t as Element).closest?.("[data-opens-card]");
      if (opener) {
        // Only that opener's click folds this card: a press dragged off, or a touch that became a scroll, folds nothing.
        disarm();
        const onClick = (c: MouseEvent) => { disarm(); if (opener.contains(c.target as Node)) back(); };
        const onCancel = () => disarm();
        disarm = () => { document.removeEventListener("click", onClick, true); document.removeEventListener("pointercancel", onCancel, true); disarm = () => {}; };
        document.addEventListener("click", onClick, true);
        document.addEventListener("pointercancel", onCancel, true);
        return;
      }
      back();
    };
    let disarm = () => {};
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown, true);
    return () => { disarm(); document.removeEventListener("keydown", onKey); document.removeEventListener("pointerdown", onDown, true); };
  }, [open, value, keepFor]);

  return { state, props, moving: morph.moving, open };
}
