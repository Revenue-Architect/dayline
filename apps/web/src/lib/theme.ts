import { useSyncExternalStore } from "react";
import { PREF, readPref, writePref } from "./prefs";

/**
 * Theme (dark mode plan 2026-11-29, D2 and D5). The choice is per browser: System (default, follows the device
 * live), Light or Dark. public/theme-init.js applies it before first paint with the same key and rules; this module
 * owns every change after that. The switch is KaizenOS's circular reveal: the new theme grows as a circle from the
 * control that was pressed (a View Transition), with every other transition suppressed while the palette lands.
 */
export type ThemePref = "system" | "light" | "dark";
export type Theme = "light" | "dark";

const SHELL: Record<Theme, string> = { light: "#101012", dark: "#f1f1ee" };
const media = typeof window !== "undefined" && window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

function savedPref(): ThemePref {
  const v = readPref(PREF.theme);
  return v === "light" || v === "dark" ? v : "system";
}

const resolve = (pref: ThemePref): Theme => (pref === "system" ? (media?.matches ? "dark" : "light") : pref);

// Resolved now, not read back from the root: the device may have changed since theme-init.js ran.
let state = { pref: savedPref(), theme: resolve(savedPref()) };
const listeners = new Set<() => void>();
const emit = () => { for (const l of listeners) l(); };

function paint(theme: Theme) {
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.style.backgroundColor = SHELL[theme];
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", SHELL[theme]);
}


// The last pointer press: where a theme reveal grows from (KaizenOS interactionEffects).
let lastPointer: { x: number; y: number } | null = null;

type ViewTransitionDocument = Document & { startViewTransition?: (update: () => void) => { ready: Promise<void> } };
const reducedMotion = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/** KaizenOS's reveal (kaizenos-app src/lib/interactionEffects.ts revealThemeChange), ported as is. */
function reveal(apply: () => void, fromPointer: boolean) {
  const doc = document as ViewTransitionDocument;
  if (!fromPointer || !doc.startViewTransition || reducedMotion()) { apply(); return; }
  const origin = lastPointer ?? { x: window.innerWidth - 40, y: 40 };
  const radius = Math.hypot(Math.max(origin.x, window.innerWidth - origin.x), Math.max(origin.y, window.innerHeight - origin.y));
  document.documentElement.classList.add("theme-revealing");
  const t = doc.startViewTransition(apply);
  t.ready
    .then(() => document.documentElement.animate(
      { clipPath: [`circle(0px at ${origin.x}px ${origin.y}px)`, `circle(${radius}px at ${origin.x}px ${origin.y}px)`] },
      { duration: 620 / 1.15, easing: "cubic-bezier(0.22, 1, 0.36, 1)", pseudoElement: "::view-transition-new(root)" },
    ).finished.finally(() => document.documentElement.classList.remove("theme-revealing")))
    .catch(() => document.documentElement.classList.remove("theme-revealing"));
}

// The theme last asked for. A reveal applies it late (inside the View Transition), so a newer change while one is
// pending wins: every apply paints and publishes this, never the theme it was started with.
let wanted: Theme = state.theme;
// Only the latest change releases the transition suppression, so an earlier one can't release it mid-switch.
let release = 0;
function commit() {
  const root = document.documentElement;
  root.classList.add("theme-switching");
  void root.offsetHeight;
  if (root.dataset.theme !== wanted) paint(wanted);
  // The root and every subscriber (the phone glass bar, BlockNote, OpenUI, MCP Apps) change in the same frame.
  if (state.theme !== wanted) { state = { ...state, theme: wanted }; emit(); }
  const mine = ++release;
  requestAnimationFrame(() => requestAnimationFrame(() => { if (mine === release) root.classList.remove("theme-switching"); }));
}

/** Moves to `theme`; `fromPointer` reveals it from the press that asked for it (Settings), else it lands at once. */
function switchTo(theme: Theme, fromPointer: boolean) {
  if (theme === wanted) return;
  wanted = theme;
  const root = document.documentElement;
  // KaizenOS Shell.toggleTheme: suppress every transition, flush, change the palette, release two frames later.
  root.classList.add("theme-switching");
  void root.offsetHeight;
  reveal(commit, fromPointer);
}

/** Settings › Appearance. */
export function setThemePref(pref: ThemePref) {
  writePref(PREF.theme, pref === "system" ? null : pref);
  state = { ...state, pref };
  switchTo(resolve(pref), true);
  emit();
}

/**
 * Called once by the app's entry (main.tsx), never by the MCP Apps widget, which shares the renderer but takes its
 * theme from its host only (Codex review).
 */
export function initTheme() {
  // theme-init.js normally paints first; if it didn't run (an offline shell cached without it), or the device changed
  // before this module ran, paint now.
  if (document.documentElement.dataset.theme !== state.theme) paint(state.theme);
  window.addEventListener("pointerdown", (e) => { lastPointer = { x: e.clientX, y: e.clientY }; }, { capture: true, passive: true });
  // The device changing (sunset, a system toggle) moves the app only while it follows the device; no pointer, no reveal.
  media?.addEventListener("change", () => { if (state.pref === "system") switchTo(resolve("system"), false); });
}

const subscribe = (l: () => void) => { listeners.add(l); return () => listeners.delete(l); };
/** The choice and the theme in effect, live. */
export function useTheme(): { pref: ThemePref; theme: Theme } {
  return useSyncExternalStore(subscribe, () => state, () => state);
}
/** The theme in effect, for code outside React (MCP App host context). */
export const currentTheme = (): Theme => state.theme;
export const onThemeChange = subscribe;
