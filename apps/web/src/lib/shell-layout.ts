import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { glass, useGrowFrom } from "@dayline/ui";
import { useMedia } from "./media";
import { PREF, readPref, writePref } from "./prefs";
import { useTheme } from "./theme";

/** The workspace card switches to one column at or below this width (styles.css, `data-narrow`). */
const NARROW_WORKSPACE = 560;

/**
 * The Shell's layout: the phone bar, the navigation rail opening and closing, the side panel as a column beside the
 * page or a sheet on phones, the workspace's narrow layout while columns move, and focus as the panel opens and
 * closes. The panel is the Assistant or the Agent (`kind`, 2026-12-01); `drawer` is whether it is open.
 */
/** The Agent button that is on screen: Chat's list and its phone picker each have one, and CSS shows one. */
const agentBtn = () => [...document.querySelectorAll<HTMLElement>('button[aria-controls="agent-drawer"]')].find((b) => b.offsetParent !== null) ?? null;

export function useShellLayout(drawer: boolean, close: () => void, kind: "assistant" | "agent") {
  const closeRef = useRef(close);
  closeRef.current = close;
  const kindRef = useRef(kind);
  kindRef.current = kind;
  // Phones: the rail becomes a floating bar of FluidKit glass over the page (ADR-024): dark glass over the light
  // workspace, and in dark mode light glass over the dark workspace, so the frame stays one colour (plan D4).
  const phone = useMedia("(max-width: 767px)");
  const bar = phone ? glass({ depth: 0.6, transparency: 0.15 }) : null;
  const { theme } = useTheme();

  // The Assistant (non-modal). On phones it is a sheet that grows out of the bar button. Beside the
  // page it is a column of the shell grid: the column's width animates (CSS), so the workspace narrows
  // and the Assistant slides in from the right edge in one motion, never on top of the page.
  const assistantBtn = useRef<HTMLButtonElement>(null);
  /** The Assistant button at the top left (tablet and desktop); phones keep theirs in the bottom bar. */
  const assistantTopBtn = useRef<HTMLButtonElement>(null);
  const grow = useGrowFrom<HTMLElement>(phone && drawer, () => (kindRef.current === "agent" ? agentBtn() : assistantBtn.current), { enterMs: 320, exitMs: 200 });
  const shellRef = useRef<HTMLDivElement>(null);
  // The navigation rail opens and closes from the top left (tablet and desktop), remembered in this browser.
  const [railOpen, setRailOpen] = useState(() => readPref(PREF.rail) !== "closed");
  const [railMoving, setRailMoving] = useState(false);
  const toggleRail = () => {
    setRailOpen((o) => { const next = !o; writePref(PREF.rail, next ? "open" : "closed"); return next; });
    setRailMoving(true);
  };
  useEffect(() => { if (!railMoving) return; const t = setTimeout(() => setRailMoving(false), 560); return () => clearTimeout(t); }, [railMoving, railOpen]);
  const [deskMounted, setDeskMounted] = useState(false);
  if (!phone && drawer && !deskMounted) setDeskMounted(true);
  // Crossing to a phone width: the desktop column's panel goes; the phone sheet takes over (Gemini QA 1).
  if (phone && deskMounted) setDeskMounted(false);
  // Closing: keep the Assistant mounted until its column has closed (the shell's transition time).
  useEffect(() => {
    if (phone || drawer || !deskMounted) return;
    const ms = shellRef.current ? parseFloat(getComputedStyle(shellRef.current).transitionDuration) * 1000 : 0;
    if (!ms) { setDeskMounted(false); return; }
    const t = setTimeout(() => setDeskMounted(false), ms + 40);
    return () => clearTimeout(t);
  }, [phone, drawer, deskMounted]);
  const drawerMounted = phone ? grow.mounted : deskMounted;
  // While the column moves, the workspace's narrow layouts may switch: `resizing` turns off their entrance
  // animation so nothing replays mid-slide (Gemini QA round 1, finding 4).
  const [resizing, setResizing] = useState(false);
  // The workspace's narrow layout (one column, Back button) follows its width, but while the column moves it is
  // decided once, from the width the card is heading to, so it never switches mid-slide (review, 2026-11-28).
  const [narrow, setNarrow] = useState(false);
  const wsEl = useRef<HTMLElement | null>(null);
  const moving = useRef(false);
  const wsObs = useRef<ResizeObserver | null>(null);
  const workspaceRef = useCallback((el: HTMLElement | null) => {
    wsObs.current?.disconnect();
    wsEl.current = el;
    if (!el) return;
    const measure = () => { if (!moving.current) setNarrow(el.clientWidth <= NARROW_WORKSPACE); };
    wsObs.current = new ResizeObserver(measure);
    wsObs.current.observe(el);
    measure();
  }, []);
  const firstDrawer = useRef(true);
  const prevCols = useRef({ drawer, railOpen });
  useLayoutEffect(() => {
    const prev = prevCols.current;
    prevCols.current = { drawer, railOpen };
    if (firstDrawer.current) { firstDrawer.current = false; return; }
    const el = wsEl.current, shell = shellRef.current;
    if (phone || !el || !shell) return;
    // Runs before the first frame of the slide, so the card still has its old width here.
    // The width the card is heading to, from the shell and the target columns, not from the in-flight width,
    // so reversing mid-move never decides twice (Codex QA Q6).
    const css = getComputedStyle(shell);
    const inner = shell.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight);
    const drawerCol = drawer ? parseFloat(css.getPropertyValue("--drawer-col")) || 0 : 0;
    const railCol = railOpen ? parseFloat(css.getPropertyValue("--rail-open")) || 0 : 10;
    moving.current = true;
    setNarrow(inner - railCol - drawerCol <= NARROW_WORKSPACE);
    setResizing(true);
    const t = setTimeout(() => {
      moving.current = false;
      setResizing(false);
      if (wsEl.current) setNarrow(wsEl.current.clientWidth <= NARROW_WORKSPACE);
    }, prev.railOpen !== railOpen || shell.classList.contains("rail-moving") ? 560 : 460);
    return () => { clearTimeout(t); moving.current = false; };
  }, [drawer, phone, railOpen]);
  // On phones the Assistant is a sheet over everything: modal while open (the page behind is inert).
  const sheet = phone && drawer;
  useEffect(() => {
    if (!sheet) return;
    // A key a field already used (the heartbeat's "Other…" cancels on Escape) doesn't close the sheet too.
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented && !document.querySelector(".morphlet-layer")) closeRef.current(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [sheet]);
  // Focus: on phones the sheet covers the page, so focus moves into it; closing hands focus back to
  // the rail button (the Close button that had it is about to unmount).
  useEffect(() => {
    const panel = document.querySelector(".drawer-slot .drawer");
    if (drawer && phone) requestAnimationFrame(() => grow.ref.current?.querySelector<HTMLElement>("textarea, button")?.focus());
    if (!drawer) {
      const at = document.activeElement;
      if (!at || at === document.body || panel?.contains(at)) (kindRef.current === "agent" ? agentBtn() : (phone ? assistantBtn : assistantTopBtn).current)?.focus();
    }
  }, [drawer]);

  return { phone, bar, theme, assistantBtn, assistantTopBtn, grow, shellRef, railOpen, railMoving, toggleRail, drawerMounted, resizing, narrow, workspaceRef, sheet };
}
