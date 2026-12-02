/**
 * Remembers the control the operator just activated, so a surface opened by it
 * can appear to grow out of it.
 *
 * Reading `document.activeElement` when the modal mounts does not work, and the
 * reasons are worth stating because they are all invisible until you try it:
 *
 *  - A form with an autofocused first field has already moved focus into the
 *    modal by the time layout effects run, so the "trigger" is the modal's own
 *    input.
 *  - Safari does not focus a button when you click it, so there is often no
 *    active element to read at all.
 *  - A trigger that unmounts when the surface opens measures 0×0 afterwards.
 *
 * Capturing at press time avoids all three: the control is taken while it
 * is still on screen and still the thing the operator is pointing at.
 */

/** Prefer the interactive ancestor's box over whatever text node was hit. */
const TRIGGER_SELECTOR = "button, a, summary, [role='button'], [role='link'], [data-morph-origin]";

/** Older than this and the surface almost certainly did not come from it. */
const DEFAULT_MAX_AGE_MS = 1500;

let recorded: { element: HTMLElement; at: number } | null = null;

function record(target: EventTarget | null): void {
  if (!(target instanceof Element)) return;
  const trigger = target.closest(TRIGGER_SELECTOR) ?? target;
  if (!(trigger instanceof HTMLElement)) return;
  const rect = trigger.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  recorded = { element: trigger, at: Date.now() };
}

/** Idempotent so hot reloads and repeated imports cannot stack listeners. */
let listening = false;

export function startMorphOriginTracking(): void {
  if (listening || typeof document === "undefined") return;
  listening = true;
  // Capture phase: record before any handler can unmount the trigger.
  document.addEventListener("pointerdown", (event) => record(event.target), true);
  document.addEventListener(
    "keydown",
    (event) => {
      // Keyboard activation has no pointer, so the focused control is the origin.
      if (event.key === "Enter" || event.key === " ") record(document.activeElement);
    },
    true,
  );
}

startMorphOriginTracking();

/**
 * Take the control the surface should grow out of (the morphlet tray clones
 * and hides it while open), clearing it so a later surface opened without a
 * click cannot inherit an unrelated one.
 */
export function consumeMorphOrigin(maxAgeMs = DEFAULT_MAX_AGE_MS): HTMLElement | null {
  const pending = recorded;
  recorded = null;
  if (!pending || !pending.element.isConnected) return null;
  return Date.now() - pending.at > maxAgeMs ? null : pending.element;
}
