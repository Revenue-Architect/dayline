import { useLayoutEffect, useRef, useState } from "react";

const EASE_DRAWER = "cubic-bezier(0.32, 0.72, 0, 1)";
const EASE_OUT = "cubic-bezier(0.23, 1, 0.32, 1)";
const reduced = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * A non-modal panel that grows out of the control that opened it and folds back into it
 * (docs/08-ui-system.md §2, the Assistant drawer). At the start the panel sits on the trigger's box:
 * scaled uniformly (never squashed), cropped to the trigger's shape and corners, faded. It then opens
 * to its own box. A close from rest is its own flight back, on an ease-out curve (never the opening
 * played backwards, which would accelerate out). A flight interrupted mid-way is turned around in
 * place, so open/close/open never jumps. Transform, clip-path and opacity only. Reduced motion: a fade.
 *
 * With no trigger (it returns null), the panel enters from its own `edge` instead: a short slide and
 * fade inside its own space, for a panel that must not cross the page to get there (the desktop
 * Assistant column).
 *
 * Returns `mounted` (render the panel while true) and a ref for the panel.
 */
export function useGrowFrom<E extends HTMLElement>(open: boolean, trigger: () => HTMLElement | null, { radius = 18, enterMs = 360, exitMs = 240, edge = "right" as "right" | "left" } = {}) {
  const [mounted, setMounted] = useState(open);
  const ref = useRef<E | null>(null);
  // The animation under way and which way its keyframes run ("in": closed -> open, "out": open -> closed).
  const anim = useRef<{ a: Animation; dir: "in" | "out" } | null>(null);
  if (open && !mounted) setMounted(true);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!mounted) return;
    // The panel left the page while closed (its owner stopped rendering it here): nothing to fold, so let go.
    if (!el) { if (!open) setMounted(false); return; }
    const cur = anim.current;
    if (cur && cur.a.playState !== "finished" && cur.a.playState !== "idle") {
      // Interrupted: point the flight under way at the new end. updatePlaybackRate (not reverse) so a
      // second interruption before the first takes effect still lands on the right direction.
      cur.a.updatePlaybackRate((cur.dir === "in") === open ? 1 : -1);
      cur.a.onfinish = open ? null : () => setMounted(false);
      return;
    }
    const dir = open ? "in" : "out";
    const a = play(el, trigger(), radius, open ? enterMs : exitMs, reduced(), edge, dir);
    if (!open) a.onfinish = () => setMounted(false);
    anim.current = { a, dir };
  }, [open, mounted]);

  return { mounted, ref };
}

function play(el: HTMLElement, from: HTMLElement | null, radius: number, ms: number, fadeOnly: boolean, edge: "right" | "left", dir: "in" | "out"): Animation {
  const kf = keyframes(el, from, radius, fadeOnly, edge);
  // "out" runs the same shapes from open to closed, on its own ease-out curve.
  const frames = dir === "in" ? kf.frames : [...kf.frames].reverse().map((f) => ({ ...f, offset: f.offset === undefined ? undefined : 1 - (f.offset as number) }));
  const duration = kf.fade ? Math.min(ms, 200) : ms;
  return el.animate(frames, { duration, easing: kf.fade ? "ease" : dir === "in" ? EASE_DRAWER : EASE_OUT, fill: dir === "in" ? "backwards" : "forwards" });
}

/** The closed -> open keyframes, and whether they are the plain fade (reduced motion, nothing to measure). */
function keyframes(el: HTMLElement, from: HTMLElement | null, radius: number, fadeOnly: boolean, edge: "right" | "left"): { frames: Keyframe[]; fade: boolean } {
  const box = el.getBoundingClientRect();
  const o = from?.getBoundingClientRect();
  if (fadeOnly || !box.width || !box.height) return { frames: [{ offset: 0, opacity: 0 }, { offset: 1, opacity: 1 }], fade: true };
  if (!o) {
    // From its own edge: 24 px in from the side, solid early (offsets are eased progress), no scale.
    return { frames: [{ offset: 0, transform: `translateX(${edge === "right" ? 24 : -24}px)`, opacity: 0 }, { offset: 0.4, opacity: 1 }, { offset: 1, transform: "none", opacity: 1 }], fade: false };
  }
  // Uniform scale that makes the panel at least as big as the trigger in both directions…
  const s = Math.min(1, Math.max(o.width / box.width, o.height / box.height));
  // …then crop it (in its own, unscaled coordinates) to the trigger's size and corners.
  const cropRight = Math.max(0, box.width - o.width / s), cropBottom = Math.max(0, box.height - o.height / s);
  const corner = Math.min(o.width, o.height) / 2 / s;
  return {
    fade: false,
    frames: [
      { offset: 0, transformOrigin: "0 0", transform: `translate(${o.left - box.left}px, ${o.top - box.top}px) scale(${s})`, clipPath: `inset(0px ${cropRight}px ${cropBottom}px 0px round ${corner}px)`, opacity: 0 },
      // Solid a quarter of the way in (eased progress), so the panel never reads as a grey ghost over the black shell.
      { offset: 0.25, opacity: 1 },
      { offset: 1, transformOrigin: "0 0", transform: "none", clipPath: `inset(0px 0px 0px 0px round ${radius}px)`, opacity: 1 },
    ],
  };
}
