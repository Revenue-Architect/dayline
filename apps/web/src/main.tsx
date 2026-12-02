import "./lib/no-openui-devtools"; // first: before anything loads @openuidev/react-lang
import { StrictMode, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { RouterProvider, createRootRoute, createRoute, createRouter, Outlet, redirect, useNavigate } from "@tanstack/react-router";
import { PanelLeft, PanelRight } from "lucide-react";
import { CardKind } from "@dayline/contracts";
import { api, ApiError } from "./lib/api";
import { SessionCtx, useSession as useSessionLocal, type Session } from "./lib/session";
import { useLiveSync } from "./lib/live-sync";
import { useAgentBusy } from "./lib/agent-run";
import { InboxScreen } from "./screens/Inbox";
import { TodayScreen } from "./screens/Today";
import { ChatScreen, ChatPane, type ContextChip } from "./screens/Chat";
import { Link, useRouterState } from "@tanstack/react-router";
import { SettingsScreen } from "./screens/Settings";
import { TasksScreen } from "./screens/Tasks";
import { NotesScreen } from "./screens/Notes";
import { ViewsScreen } from "./screens/Views";
import { CrmScreen, type CrmTab } from "./screens/Crm";
import { ProjectsScreen } from "./screens/Projects";
import { CalendarScreen, type CalendarView } from "./screens/Calendar";
import { FinanceScreen, type FinanceTab } from "./screens/Finance";
import { AgentPanel, agentSearch, type AgentTab } from "./screens/Agent";
import { UniversalSearch } from "./components/UniversalSearch";
import { Nav } from "./components/Nav";
import { Login } from "./screens/Login";
import { Alert, Button, Toaster, buttonVariants } from "@dayline/ui";

import { useShellLayout } from "./lib/shell-layout";
import { useModulesOf } from "./lib/modules";
import { PLACES, nounOf, selectedOn } from "./lib/module-registry";
import { initTheme } from "./lib/theme";
import { localDate } from "./lib/time";
import "@dayline/ui/styles.css";
import "./markdown.css";
import "./styles.css";
import { onAsk } from "./lib/ask";
import { closeHandledNotifications, registerServiceWorker } from "./lib/push";


const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 15_000, refetchOnWindowFocus: true, retry: (n, e) => !(e instanceof ApiError && e.status < 500) && n < 2 } } });


function Shell() {
  const meQ = useQuery({ queryKey: ["me"], queryFn: api.me, retry: false });
  const qc = useQueryClient();
  const [live, setLive] = useState(false);
  const [drawer, setDrawer] = useState(false);
  // The Assistant's chat, for its "Open in Chat" link.
  const [drawerChat, setDrawerChat] = useState<string | null>(null);
  const [drawerOpenSeq, setDrawerOpenSeq] = useState(0);
  // The Agent opens from Chat in the same panel (docs/plans/2026-12-01-agent-panel-in-chat.md); the URL names it.
  // Only the panel's two params, as one string: the shell doesn't re-render on every other router change.
  const agentKey = useRouterState({ select: (s) => { if (s.location.pathname !== "/chat") return ""; const a = agentSearch(s.location.search as Record<string, unknown>); return a.agent ? `${a.agent}|${a.item ?? ""}` : ""; } });
  // The phone keyboard is up when a text field has focus and the page got shorter than it was (it resizes the page,
  // index.html interactive-widget): data-keyboard lets the bottom bar step aside (spec 2026-12-02 §4).
  useEffect(() => {
    let tallest = window.innerHeight;
    const typing = () => {
      const el = document.activeElement as HTMLElement | null;
      if (!el) return false;
      if (el.isContentEditable || el.tagName === "TEXTAREA") return true;
      return el.tagName === "INPUT" && !["checkbox", "radio", "date", "datetime-local", "file", "button", "submit"].includes((el as HTMLInputElement).type);
    };
    const touch = window.matchMedia("(pointer: coarse)");
    const check = () => {
      tallest = Math.max(tallest, window.innerHeight);
      document.documentElement.toggleAttribute("data-keyboard", touch.matches && typing() && window.innerHeight < tallest - 120);
    };
    // After a turn the page settles at its new height first, then that is the tallest.
    const turned = () => setTimeout(() => { tallest = window.innerHeight; check(); }, 300);
    const later = () => setTimeout(check, 0);
    window.addEventListener("resize", check);
    window.addEventListener("orientationchange", turned);
    document.addEventListener("focusin", check);
    document.addEventListener("focusout", later);
    return () => { window.removeEventListener("resize", check); window.removeEventListener("orientationchange", turned); document.removeEventListener("focusin", check); document.removeEventListener("focusout", later); };
  }, []);
  // Each place names its browser tab ("Tasks · Dayline"), so tabs and history can be told apart (final visual QA).
  const place = useRouterState({ select: (s) => s.location.pathname });
  useEffect(() => { const p = PLACES.find((x) => x.path === place); document.title = p ? `${p.label} · Dayline` : "Dayline"; }, [place]);
  const navigate = useNavigate();
  const [agentTab, ...agentItem] = agentKey ? agentKey.split("|") : [];
  const agentWant: { agent?: AgentTab; item?: string } = agentTab ? { agent: agentTab as AgentTab, item: agentItem.join("|") || undefined } : {};
  const agentOpen = !!agentWant.agent;
  const shown: "assistant" | "agent" | null = agentOpen ? "agent" : drawer ? "assistant" : null;
  const open = shown !== null;
  // What the panel shows, kept while it closes so its content doesn't change mid-slide.
  const panel = useRef<{ kind: "assistant" | "agent"; tab: AgentTab; item: string | null }>({ kind: "assistant", tab: "overview", item: null });
  if (shown) panel.current = { kind: shown, tab: agentWant.agent ?? panel.current.tab, item: shown === "agent" ? agentWant.item ?? null : panel.current.item };
  const setAgent = (next: { agent?: AgentTab; item?: string }) => void navigate({ to: "/chat", search: (s: Record<string, unknown>) => ({ ...s, ...next }), replace: true });
  const closeAgent = () => setAgent({ agent: undefined, item: undefined });
  const agentRef = useRef({ agentOpen, closeAgent });
  agentRef.current = { agentOpen, closeAgent };
  // One panel: the Agent takes the Assistant's place, and an ask takes the Agent's.
  useEffect(() => { if (agentOpen) setDrawer(false); }, [agentOpen]);
  const showAssistant = () => { if (agentRef.current.agentOpen) agentRef.current.closeAgent(); setDrawer(true); };
  // "Ask the agent" from a generated card opens the Assistant (lib/ask.ts).
  useEffect(() => onAsk(() => { showAssistant(); setDrawerOpenSeq((n) => n + 1); }), []); // eslint-disable-line react-hooks/exhaustive-deps
  const ws = meQ.data?.workspaces[0];
  // This device: the service worker, and notifications closed once their card is dealt with (ADR-034).
  useEffect(() => { registerServiceWorker(); }, []);
  useEffect(() => {
    if (!ws) return;
    const close = () => void closeHandledNotifications(ws.id).catch(() => {});
    close(); window.addEventListener("focus", close);
    return () => window.removeEventListener("focus", close);
  }, [ws?.id]);

  useLiveSync(ws, qc, setLive, (href) => router.history.push(href));

  const { phone, bar, theme, assistantBtn, assistantTopBtn, grow, shellRef, railOpen, railMoving, toggleRail, drawerMounted, resizing, narrow, workspaceRef, sheet } =
    useShellLayout(open, () => (panel.current.kind === "agent" ? closeAgent() : setDrawer(false)), panel.current.kind);

  // Navigation follows the modules that are on (GET /modules); the server enforces it.
  const { on: moduleOn } = useModulesOf(ws?.id);

  const needsMe = useQuery({ queryKey: ["inbox", ws?.id, "needs_me"], queryFn: () => api.inbox(ws!.id, "needs_me"), enabled: !!ws });

  const busy = useAgentBusy(ws?.id);

  // `drawer` is true while either panel is open, so search folds away under either phone sheet.
  const session = useMemo<Session | null>(() => (meQ.data && ws ? {
    me: meQ.data, ws, live, drawer: open,
    toggleDrawer: () => { if (agentRef.current.agentOpen) showAssistant(); else setDrawer((d) => !d); },
    openDrawer: () => { showAssistant(); setDrawerOpenSeq((n) => n + 1); },
  } : null), [meQ.data, ws, live, open]); // eslint-disable-line react-hooks/exhaustive-deps

  if (meQ.isLoading) return <div className="login" aria-busy="true" />;
  if (meQ.error instanceof ApiError && meQ.error.status === 401) return <Login onDone={() => meQ.refetch()} />;
  if (!session) return <div className="login"><Alert variant="error" className="max-w-sm">Couldn't load your workspace. Is the Dayline server running?</Alert></div>;

  const count = needsMe.data?.cards.length ?? 0;
  return (
    <SessionCtx.Provider value={session}>
      <div ref={shellRef} className={"shell" + (!phone && open ? " drawer-open" : "") + (!phone && !railOpen ? " rail-closed" : "") + (!phone && railMoving ? " rail-moving" : "") + (resizing ? " resizing" : "") + (phone && grow.mounted ? " with-drawer" : "") + (phone && open ? " sheet-open" : "")}>
        <header className="topbar" inert={sheet || undefined}>
          <div className="topbar-left">
            <button type="button" className="top-btn" onClick={toggleRail} aria-expanded={railOpen} aria-controls="main-nav" aria-label={railOpen ? "Hide navigation" : "Show navigation"} title={railOpen ? "Hide navigation" : "Show navigation"}><PanelLeft size={17} aria-hidden /></button>
            <button ref={assistantTopBtn} type="button" className="top-btn" onClick={session.toggleDrawer} aria-pressed={shown === "assistant"} aria-controls="assistant-drawer" aria-label="Assistant" title="Assistant"><PanelRight size={17} aria-hidden /></button>
          </div>
          <div className="topbar-mid"><UniversalSearch /></div>
        </header>
        <Nav bar={bar} theme={theme} sheet={sheet} phone={phone} railOpen={railOpen} moduleOn={moduleOn} count={count} busy={busy} assistantBtn={assistantBtn} drawer={shown === "assistant"} toggleDrawer={session.toggleDrawer} live={live} workspaceName={session.ws.name} />
        <main ref={workspaceRef} className="workspace" data-narrow={narrow || undefined} inert={sheet || undefined}><Outlet /></main>
        <div className="drawer-slot">
          {drawerMounted && (
            <aside ref={phone ? grow.ref : undefined} id={panel.current.kind === "agent" ? "agent-drawer" : "assistant-drawer"} className="drawer"
              aria-label={panel.current.kind === "agent" ? "Agent" : "Assistant"} role={sheet ? "dialog" : undefined} aria-modal={sheet || undefined} inert={!open || undefined}>
              {panel.current.kind === "agent" ? (
                <AgentPanel tab={panel.current.tab} item={panel.current.item} onClose={closeAgent}
                  onTab={(t) => setAgent({ agent: t, item: undefined })} onItem={(id) => setAgent({ item: id ?? undefined })} />
              ) : (<>
              <div className="drawer-head">Assistant
                <span className="flex items-center gap-1">
                  {/* The Assistant's chat, full size on the Chat page (chat gaps doc, K4). */}
                  {drawerChat && <Link to="/chat" search={{ c: drawerChat }} className={buttonVariants({ variant: "ghost", size: "sm" })} onClick={() => { if (phone) session.toggleDrawer(); }}>Open in Chat</Link>}
                  <Button variant="ghost" size="sm" onClick={session.toggleDrawer} aria-label="Close assistant">Close</Button>
                </span>
              </div>
              <div className="drawer-body"><DrawerChat openSeq={drawerOpenSeq} onSession={setDrawerChat} /></div>
              </>)}
            </aside>
          )}
        </div>
      </div>
      <Toaster />
    </SessionCtx.Provider>
  );
}

/** The title of a record the app has already loaded (any list or detail query), so the chip can name it. */
function cachedTitle(qc: QueryClient, id: string): string | null {
  const find = (v: unknown, depth = 0): string | null => {
    if (!v || typeof v !== "object" || depth > 6) return null;
    if (Array.isArray(v)) { for (const x of v) { const t = find(x, depth + 1); if (t) return t; } return null; }
    const o = v as Record<string, unknown>;
    if (o.id === id && typeof o.title === "string") return o.title;
    for (const k of Object.keys(o)) { const t = find(o[k], depth + 1); if (t) return t; }
    return null;
  };
  for (const [, data] of qc.getQueriesData({})) { const t = find(data); if (t) return t; }
  return null;
}

function DrawerChat({ openSeq, onSession }: { openSeq: number; onSession: (id: string) => void }) {
  const { ws, me } = useSessionLocal();
  const loc = useRouterState({ select: (s) => s.location });
  const surface = loc.pathname === "/" ? "today" : loc.pathname.slice(1).split("/")[0] || "today";
  const date = localDate(ws.timezone);
  // The selected record, as a registered entity type (`<module>:<type>`); the agent resolves it with workspace_get_context.
  const selected = selectedOn(surface, loc.search as Record<string, unknown>);
  const qc = useQueryClient();
  const title = selected ? cachedTitle(qc, selected.id) : null;
  const ctx: ContextChip = {
    label: selected ? (title ? `Looking at: ${title}` : `Looking at: this ${nounOf(selected.kind)}`) : `Looking at: ${surface[0]!.toUpperCase()}${surface.slice(1)}`,
    value: { v: 1, workspace: ws.name, surface, ...(selected ? { selected } : {}), date, timezone: ws.timezone, user: me.user.name || undefined },
  };
  return <ChatPane compact context={ctx} contextReset={openSeq} onSession={onSession} />;
}

const VALID_KINDS = new Set<string>(CardKind.options);
function parseKindSearch(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const kinds = [...new Set(raw.split(",").map((s) => s.trim()).filter((s) => VALID_KINDS.has(s)))];
  return kinds.length ? kinds.join(",") : undefined;
}

/** A `?day=` value only when it is a real calendar date (2026-13-01 or 2026-02-30 is ignored). */
function realDay(v: unknown): string | undefined {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return undefined;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v ? v : undefined;
}

const root = createRootRoute({ component: Shell });
const routes = [
  createRoute({ getParentRoute: () => root, path: "/", component: TodayScreen, validateSearch: (s: Record<string, unknown>): { day?: string } => ({ day: realDay(s.day) }) }),
  createRoute({ getParentRoute: () => root, path: "/inbox", component: InboxScreen, validateSearch: (s: Record<string, unknown>): { card?: string; view: "needs_me" | "ready" | "archive" | "all"; kind?: string } => ({ card: typeof s.card === "string" ? s.card : undefined, view: (["needs_me", "ready", "archive", "all"].includes(s.view as string) ? s.view : "needs_me") as "needs_me" | "ready" | "archive" | "all", kind: parseKindSearch(s.kind) }) }),
  createRoute({ getParentRoute: () => root, path: "/tasks", component: TasksScreen, validateSearch: (s: Record<string, unknown>) => ({ task: typeof s.task === "string" ? s.task : undefined }) }),
  createRoute({ getParentRoute: () => root, path: "/notes", component: NotesScreen, validateSearch: (s: Record<string, unknown>) => ({ note: typeof s.note === "string" ? s.note : undefined }) }),
  createRoute({ getParentRoute: () => root, path: "/crm", component: CrmScreen, validateSearch: (s: Record<string, unknown>): { tab?: CrmTab; record?: string } => ({
    tab: s.tab === "deals" || s.tab === "people" || s.tab === "companies" ? s.tab : undefined,
    record: typeof s.record === "string" && /^(person|company|deal):./.test(s.record) ? s.record : undefined,
  }) }),
  createRoute({ getParentRoute: () => root, path: "/calendar", component: CalendarScreen, validateSearch: (s: Record<string, unknown>): { view?: CalendarView; date?: string; event?: string } => ({
    view: s.view === "day" || s.view === "3day" || s.view === "week" || s.view === "month" || s.view === "agenda" ? s.view : undefined,
    date: realDay(s.date),
    event: typeof s.event === "string" ? s.event : undefined,
  }) }),
  createRoute({ getParentRoute: () => root, path: "/projects", component: ProjectsScreen, validateSearch: (s: Record<string, unknown>): { project?: string } => ({ project: typeof s.project === "string" ? s.project : undefined }) }),
  createRoute({ getParentRoute: () => root, path: "/finance", component: FinanceScreen, validateSearch: (s: Record<string, unknown>): { tab?: FinanceTab; invoice?: string } => ({
    tab: s.tab === "invoices" || s.tab === "expenses" ? s.tab : undefined,
    invoice: typeof s.invoice === "string" ? s.invoice : undefined,
  }) }),
  createRoute({ getParentRoute: () => root, path: "/views", component: ViewsScreen, validateSearch: (s: Record<string, unknown>) => ({ view: typeof s.view === "string" ? s.view : undefined }) }),
  // `agent` and `item` open the Agent panel beside the chat (2026-12-01).
  createRoute({ getParentRoute: () => root, path: "/chat", component: ChatScreen, validateSearch: (s: Record<string, unknown>): { c?: string; agent?: AgentTab; item?: string } => ({ c: typeof s.c === "string" && s.c ? s.c : undefined, ...agentSearch(s) }) }),
  createRoute({
    getParentRoute: () => root,
    path: "/settings",
    component: SettingsScreen,
    validateSearch: (s: Record<string, unknown>): { calendar?: "connected" | "error"; reason?: string; integration?: string; status?: string } => ({
      calendar: s.calendar === "connected" || s.calendar === "error" ? s.calendar : undefined,
      reason: typeof s.reason === "string" && s.reason.trim() ? s.reason : undefined,
      // Composio's hosted connect page sends the person back with the toolkit we named and its own status (ADR-063).
      integration: typeof s.integration === "string" && /^[a-z0-9_-]{1,80}$/i.test(s.integration) ? s.integration : undefined,
      status: typeof s.status === "string" ? s.status.slice(0, 40) : undefined,
    }),
  }),
  // Any other address goes to Today ("$" is the router's catch-all; "*" only matched a literal "*"). The Agent place
  // moved into Chat as a panel (2026-12-01): its old addresses still open it, on the same tab and row.
  createRoute({ getParentRoute: () => root, path: "$", beforeLoad: ({ location }) => {
    if (location.pathname === "/agent" || location.pathname === "/agent/") {
      const s = location.search as Record<string, unknown>;
      const { agent, item } = agentSearch({ agent: s.tab ?? "overview", item: s.item });
      throw redirect({ to: "/chat", search: { agent: agent ?? "overview", item }, replace: true });
    }
    throw redirect({ to: "/" });
  } }),
];
const router = createRouter({ routeTree: root.addChildren(routes) });
declare module "@tanstack/react-router" { interface Register { router: typeof router } }

initTheme();
createRoot(document.getElementById("root")!).render(
  <StrictMode><QueryClientProvider client={queryClient}><RouterProvider router={router} /></QueryClientProvider></StrictMode>,
);
