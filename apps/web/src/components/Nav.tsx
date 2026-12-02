import { useRef, useState, type ButtonHTMLAttributes, type CSSProperties, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from "react";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { Ellipsis, PanelRight } from "lucide-react";
import { MorphPopover, StatusDot } from "@dayline/ui";
import { PLACES, type Place, type PlacePath } from "../lib/module-registry";
import { movedIds, useRailOrder } from "../lib/rail-order";
import { WorkingRing } from "./AgentState";

/**
 * The navigation rail (tablet and desktop) and, on phones, the bottom bar of FluidKit glass. Its places come from
 * the module registry.
 */
export function Nav({ bar, theme, sheet, phone, railOpen, moduleOn, count, busy, assistantBtn, drawer, toggleDrawer, live, workspaceName }: {
  bar: { className: string; style: CSSProperties } | null;
  theme: "light" | "dark";
  sheet: boolean;
  phone: boolean;
  railOpen: boolean;
  moduleOn: (id: string) => boolean;
  count: number;
  /** An agent turn is live: Chat, where the agent lives, shows a ring (ADR-060). */
  busy: boolean;
  assistantBtn: RefObject<HTMLButtonElement | null>;
  drawer: boolean;
  toggleDrawer: () => void;
  live: boolean;
  workspaceName: string;
}) {
  const { ordered, move, isPinned } = useRailOrder(PLACES.filter((p) => !p.foot && p.shown(moduleOn)));
  const dragger = useRailDrag(ordered.map((p) => p.id), move, isPinned, !bar);
  return (
    <nav id="main-nav" className={"rail" + (bar ? ` ${bar.className}` : "")} style={bar?.style} data-theme={bar ? (theme === "dark" ? "light" : "dark") : undefined} aria-label="Main" inert={sheet || (!phone && !railOpen) || undefined}>
      <div className="brand"><span className="brand-mark" aria-hidden /> <span className="label">Dayline</span></div>
      {ordered.map((p) => (
        <RailLink key={p.id} place={p} drag={dragger.props(p.id)}>{p.id === "inbox" && count > 0 && <span className="count" aria-label={`${count} need you`}>{count}</span>}{p.id === "chat" && busy && <span className="rail-busy" role="img" aria-label="Your agent is working" title="Your agent is working"><WorkingRing size={14} /></span>}</RailLink>
      ))}
      <div className="rail-spacer" />
      <button ref={assistantBtn} className="nav-item rail-phone-only" onClick={toggleDrawer} aria-pressed={drawer} aria-controls="assistant-drawer"><PanelRight size={17} aria-hidden /><span className="label">Assistant</span></button>
      {PLACES.filter((p) => p.foot && p.shown(moduleOn)).map((p) => <RailLink key={p.id} place={p} />)}
      <MoreMenu places={[...ordered.filter((p) => p.more), ...PLACES.filter((p) => p.foot && p.more && p.shown(moduleOn))]} />
      <div className="rail-foot" title={live ? "Live updates connected" : "Reconnecting…"}><StatusDot frame state={live ? "ok" : "bad"} /><span className="label">{workspaceName}</span></div>
    </nav>
  );
}

/**
 * Phones: the bar holds the four places used most (Today, Inbox, Chat, Assistant) and More, which opens
 * the rest, so nothing is pushed off a narrow screen (FR-SH-5). Hidden from 768 px up, where the rail
 * shows every item.
 */
function MoreMenu({ places }: { places: Place[] }) {
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  // The sheet pushes a history entry while open (so Back closes it) and pops it on close. Navigating
  // first would be undone by that pop, so close first and go once it has closed.
  const goTo = useRef<PlacePath | null>(null);
  const path = useRouterState({ select: (s) => s.location.pathname });
  const inside = PLACES.filter((p) => p.more).some((p) => path.startsWith(p.path));
  const item = (to: PlacePath, icon: ReactNode, label: string) => (
    <a key={to} href={to} className="flex min-h-11 items-center gap-2.5 rounded-control px-2.5 text-sm text-ink no-underline hover:bg-line" onClick={(e) => { e.preventDefault(); goTo.current = to; setOpen(false); }}>{icon}{label}</a>
  );
  return (
    <div className="rail-more">
      <MorphPopover open={open} onOpenChange={setOpen} panelWidth={220} panelLabel="More"
        onDidClose={() => { const to = goTo.current; goTo.current = null; if (to) void navigate({ to }); }}
        triggerProps={{ className: "nav-item", "data-status": inside ? "active" : undefined } as ButtonHTMLAttributes<HTMLButtonElement>}
        trigger={<><Ellipsis size={17} aria-hidden /><span className="label">More</span></>}>
        <div className="flex flex-col p-1">
          {places.map((p) => item(p.path, <p.icon size={16} aria-hidden data-mod={p.id} className="mod-glyph" />, p.label))}
        </div>
      </MorphPopover>
    </div>
  );
}

type DragProps = { "data-place": string; "data-pinned"?: true; title?: string; draggable?: false; onPointerDown?: (e: ReactPointerEvent<HTMLElement>) => void; onKeyDown?: (e: KeyboardEvent<HTMLElement>) => void };

/**
 * Drag a rail tab to a new place (founder, 2026-11-30), on the tablet and desktop rail; Today and Inbox stay put. The tab follows
 * the pointer and the others slide to where the drop would leave them, previewed with the same rule the drop uses
 * (movedIds), so what you see is what you get. Alt+Arrow Up or Down moves the focused tab from the keyboard.
 * A drag never opens the page; a plain click still does.
 */
function useRailDrag(ids: string[], move: (id: string, to: number) => void, isPinned: (id: string) => boolean, enabled: boolean) {
  const props = (id: string): DragProps => {
    if (!enabled) return { "data-place": id };
    if (isPinned(id)) return { "data-place": id, "data-pinned": true };
    return {
      "data-place": id,
      draggable: false, // the browser's own link drag would take over
      title: "Drag to move · Alt+Arrow keys from the keyboard",
      onKeyDown: (e) => {
        if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
        e.preventDefault();
        const from = ids.indexOf(id);
        let to = from + (e.key === "ArrowUp" ? -1 : 1);
        while (to >= 0 && to < ids.length && isPinned(ids[to]!)) to += e.key === "ArrowUp" ? -1 : 1;
        if (to < 0 || to >= ids.length) return;
        move(id, to);
        requestAnimationFrame(() => document.querySelector<HTMLElement>(`#main-nav [data-place="${id}"]`)?.focus());
      },
      onPointerDown: (e) => {
        if (e.button !== 0 || e.pointerType === "touch") return;
        const el = e.currentTarget;
        const nav = el.closest("nav")!;
        const items = ids.map((x) => nav.querySelector<HTMLElement>(`[data-place="${x}"]`)!);
        const tops = items.map((it) => it.getBoundingClientRect().top);
        const pitch = tops.length > 1 ? tops[1]! - tops[0]! : el.offsetHeight;
        const from = ids.indexOf(id);
        const startY = e.clientY;
        let to = from, dragging = false;
        const onMove = (ev: PointerEvent) => {
          const dy = ev.clientY - startY;
          if (!dragging && Math.abs(dy) < 5) return;
          if (!dragging) { dragging = true; el.setPointerCapture(e.pointerId); nav.dataset.dragging = ""; el.dataset.dragging = ""; }
          to = Math.max(0, Math.min(ids.length - 1, Math.round(from + dy / pitch)));
          const preview = movedIds(ids, id, to);
          items.forEach((it, i) => { if (it !== el) it.style.transform = `translateY(${(preview.indexOf(ids[i]!) - i) * pitch}px)`; });
          el.style.transform = `translateY(${dy}px)`;
        };
        const onUp = () => {
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onUp);
          if (!dragging) return;
          // The click that ends a drag must not open the page.
          window.addEventListener("click", (ev) => { ev.preventDefault(); ev.stopPropagation(); }, { capture: true, once: true });
          delete nav.dataset.dragging; delete el.dataset.dragging;
          items.forEach((it) => { it.style.transform = ""; });
          if (to !== from) move(id, to);
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
      },
    };
  };
  return { props };
}

/** One place in the rail, from the module registry. */
function RailLink({ place: p, children, drag }: { place: Place; children?: ReactNode; drag?: DragProps }) {
  // The registry's paths and search objects are the routes in main.tsx; the router can't check data against them.
  return (
    <Link to={p.path} {...(p.search ? { search: p.search as never } : {})} {...(p.activeOptions ? { activeOptions: p.activeOptions } : {})} data-mod={p.id} {...drag} className={"nav-item" + (p.more ? " rail-extra" : "")}>
      <p.icon size={17} aria-hidden /><span className="label">{p.label}</span>{children}
    </Link>
  );
}
