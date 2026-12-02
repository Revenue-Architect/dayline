import { WAKE_PREFIX } from "@dayline/contracts";
import { agentStatus } from "../lib/agent-status";
import { useEffect, useRef, useState } from "react";
import { firstPlainLine } from "../lib/plain";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { ArrowDown, Bot, Check, ChevronDown, ChevronRight, Copy, Ellipsis, FileText, Plus, RotateCcw, Square, SquarePen, ArrowUp, Wrench, X } from "lucide-react";
import { Alert, Button, EmptyState, Input, MenuItem, MenuLabel, MorphPopover, Textarea, buttonVariants, chipClass, cn, toast } from "@dayline/ui";
import { api, ApiError, can, type Attachment, type ChatMessage, type ChatSession, type ChatTool } from "../lib/api";
import { AttachButton, AttachmentChips, ChatSearch, ModelPicker, useSlashMenu } from "../components/ChatTools";
import { ChatText } from "../genui/Body";
import { onAsk, takePendingAsk, type Ask, type AskRecord } from "../lib/ask";
import { relative } from "../lib/time";
import { useSession } from "../lib/session";
import { liveToolPayload, useLiveTurn, useTurnCount } from "../lib/chat-live";

/** Conversations by when they were last active, as the history reads in GrokBot: Today, Yesterday, Previous 7 days, Older. */
function byDay<T extends { lastActivityAt: string | null }>(items: T[]): [string, T[]][] {
  const start = new Date(); start.setHours(0, 0, 0, 0);
  const day = 86_400_000, t0 = start.getTime();
  const label = (at: string | null) => { const t = at ? Date.parse(at) : 0; return t >= t0 ? "Today" : t >= t0 - day ? "Yesterday" : t >= t0 - 7 * day ? "Previous 7 days" : "Older"; };
  const groups = new Map<string, T[]>();
  for (const it of items) { const k = label(it.lastActivityAt); groups.set(k, [...(groups.get(k) ?? []), it]); }
  return [...groups];
}

/** Dayline's own tools in words ("Read an Inbox card", "Reading an Inbox card…", "Couldn't read an Inbox card"); anything
 *  else keeps its name without the server prefix (unslop review: "Used dayline · inbox_get"). */
type Tense = "done" | "running" | "failed";
const NOUN: Record<string, string> = { inbox: "Inbox card", tasks: "task", notes: "note", crm: "CRM record", calendar: "calendar event", finance: "invoice", projects: "project", views: "dashboard" };
const VERB: Record<string, [string, string, string]> = {
  get: ["Read", "Reading", "read"], list: ["Listed", "Listing", "list"], search: ["Searched", "Searching", "search"], create: ["Created", "Creating", "create"],
  update: ["Updated", "Updating", "update"], delete: ["Deleted", "Deleting", "delete"], publish: ["Posted", "Posting", "post"], act: ["Acted on", "Acting on", "act on"],
  restore: ["Restored", "Restoring", "restore"], pin: ["Pinned", "Pinning", "pin"], add: ["Added", "Adding", "add"], edit: ["Edited", "Editing", "edit"],
  record: ["Recorded", "Recording", "record"], void: ["Voided", "Voiding", "void"], link: ["Linked", "Linking", "link"], unlink: ["Unlinked", "Unlinking", "unlink"],
  move: ["Moved", "Moving", "move"], status: ["Changed the status of", "Changing the status of", "change the status of"],
};
const WORKSPACE: Record<string, [string, string, string]> = {
  guide: ["Read the workspace guide", "Reading the workspace guide", "read the workspace guide"], get_context: ["Looked up a record", "Looking up a record", "look up a record"],
  search: ["Searched the workspace", "Searching the workspace", "search the workspace"], changes: ["Checked what changed", "Checking what changed", "check what changed"],
  activity: ["Read a record's activity", "Reading a record's activity", "read a record's activity"], link: ["Linked two records", "Linking two records", "link two records"],
  unlink: ["Unlinked two records", "Unlinking two records", "unlink two records"],
};
const pick = (v: [string, string, string], tense: Tense, rest: string) => tense === "done" ? `${v[0]}${rest}` : tense === "running" ? `${v[1]}${rest}…` : `Couldn't ${v[2]}${rest}`;
function toolLabel(n: string, tense: Tense = "done") {
  const bare = n.replace(/^mcp_+([a-z0-9-]+?)(_tools)?__/i, "");
  const plain = (bare === n ? n : bare.replace(/_/g, " "));
  if (bare.startsWith("workspace_") && WORKSPACE[bare.slice(10)]) return pick(WORKSPACE[bare.slice(10)]!, tense, "");
  if (bare === "calendar_today") return pick(["Read today's calendar", "Reading today's calendar", "read today's calendar"], tense, "");
  const m = /^(inbox|tasks|notes|crm|calendar|finance|projects|views)_([a-z_]+)$/.exec(bare);
  if (m) {
    const parts = m[2]!.split("_");
    const first = VERB[parts[0]!], last = VERB[parts.at(-1)!];
    const verb = first ?? last;
    if (verb) {
      const words = (first ? parts.slice(1) : parts.slice(0, -1)).filter((w) => w !== "record");
      const many = verb === VERB.list || verb === VERB.search;
      const noun = words.length ? words.join(" ") : NOUN[m[1]!]!;
      const phrase = many ? ` ${noun.endsWith("s") ? noun : `${noun}s`}` : ` ${/^[aeiou]/i.test(noun) ? "an" : "a"} ${noun}`;
      return pick(verb, tense, phrase);
    }
  }
  return tense === "done" ? `Used ${plain}` : tense === "running" ? `Using ${plain}…` : `Failed: ${plain}`;
}
/** A conversation the agent started by itself (a wake, Dayline's events chat): kept apart from the person's own. */
const isBackground = (s: { title: string | null }) => !!s.title && (s.title.startsWith(WAKE_PREFIX.slice(0, 26)) || s.title === "Dayline events");

/** What was last sent in each chat (its files and context too), so Try again sends that and not an earlier text. */
interface Sent { t: string; att: Attachment[]; ctx: Record<string, unknown> | undefined }
const lastSent = new Map<string, Sent>();

export interface ContextChip { label: string; value: Record<string, unknown> }

const show = (v: unknown) => { const t = typeof v === "string" ? v : JSON.stringify(v, null, 2); return t.length > 4000 ? t.slice(0, 4000) + "\n…" : t; };

/**
 * A finished tool call as a line that unfolds in place to what went in and what came out (FR-CH-2), like GrokBot's
 * and other agents' tool steps (founder, 2026-11-30: "no sense to morph open a modal"; a collapsible toggle).
 */
function ToolPill({ tool, open, onOpenChange }: { tool: ChatTool; open: boolean; onOpenChange: (open: boolean) => void }) {
  const failed = !!tool.error;
  const detailId = `tool-${tool.toolId}`;
  const label = (t: string) => <div className="mb-1 text-[12px] font-semibold text-ink-muted">{t}</div>;
  return (
    <div className="tool-call">
      <button type="button" className={cn("tool-line", failed && "is-failed")} aria-expanded={open} aria-controls={detailId} onClick={() => onOpenChange(!open)}>
        <Wrench size={12} aria-hidden className="shrink-0" /><span className="truncate">{toolLabel(tool.name, failed ? "failed" : "done")}</span>
        <ChevronRight size={12} aria-hidden className={cn("shrink-0 opacity-60 transition-transform duration-150 ease-out", open && "rotate-90")} />
      </button>
      {open && (
        <div id={detailId} role="region" aria-label={`Tool call: ${toolLabel(tool.name)}`} className="tool-detail">
          {tool.input !== undefined && <section>{label("Input")}<pre className="tool-pre">{show(tool.input)}</pre></section>}
          {(tool.error ?? tool.output) !== undefined && <section>{label(failed ? "Error" : "Output")}<pre className={cn("tool-pre", failed && "text-danger-ink")}>{show(tool.error ?? tool.output)}</pre></section>}
          {tool.output === undefined && !failed && <p className="m-0 text-[13px] text-ink-faint">{tool.input === undefined ? "Your agent didn't report this call's input or output." : "Your agent didn't report this call's output."}</p>}
        </div>
      )}
    </div>
  );
}

/** The Chat page; its URL names the chat open in it (`/chat?c=<id>`), so a chat can be linked to and comes back on reload. */
export function ChatScreen() {
  const search = useSearch({ from: "/chat" });
  const nav = useNavigate({ from: "/chat" });
  return (
    <>
      <h1 className="sr-only">Chat</h1>
      {/* Writing `c` keeps the other params, so an open Agent panel (`agent`, `item`) stays open. */}
      <div className="page-body chat-body"><ChatPane sessionId={search.c} onSession={(c) => { if (c !== search.c) void nav({ search: (s) => ({ ...s, c }), replace: true }); }}
        agentOpen={!!search.agent} onAgent={() => void nav({ search: (s) => ({ ...s, agent: s.agent ? undefined : ("overview" as const), item: undefined }), replace: true })} /></div>
    </>
  );
}

export function ChatPane({ compact = false, context, contextReset = 0, sessionId, onSession, agentOpen, onAgent }: {
  compact?: boolean; context?: ContextChip | null; contextReset?: number;
  /** The chat to show (a link to it: chat gaps doc, slice 3), and where to report the one shown as it changes. */
  sessionId?: string; onSession?: (id: string) => void;
  /** The Agent's panel, opened from the conversation list (2026-12-01): whether it is open, and its button. */
  agentOpen?: boolean; onAgent?: () => void;
}) {
  const { ws } = useSession();
  const qc = useQueryClient();
  const rt = useQuery({ queryKey: ["runtime", ws.id], queryFn: () => api.runtime(ws.id), refetchInterval: 30_000 });
  const up = agentStatus(rt.data).usable;
  const sessions = useQuery({ queryKey: ["sessions", ws.id], queryFn: () => api.sessions(ws.id), enabled: up });
  const [active, setActive] = useState<string | null>(sessionId ?? null);
  useEffect(() => { if (sessionId) setActive(sessionId); }, [sessionId]);
  // The drawer keeps its own "Assistant" chat so it never inherits another conversation's instructions.
  // Full size, the person's own latest chat, not one the agent started by itself (Fable QA).
  const fallback = compact ? sessions.data?.items.find((s) => s.title === "Assistant")?.id ?? null : sessions.data?.items.find((s) => !isBackground(s))?.id ?? sessions.data?.items[0]?.id ?? null;
  const current = active ?? fallback;
  useEffect(() => { if (current) onSession?.(current); }, [current]); // eslint-disable-line react-hooks/exhaustive-deps
  const history = useQuery({ queryKey: ["history", ws.id, current], queryFn: () => api.history(ws.id, current!), enabled: up && !!current });
  const live = useLiveTurn(current);
  const turnCount = useTurnCount(current);
  const canRename = !compact && can(rt.data, "chat.sessions", "rename");
  const canDelete = !compact && can(rt.data, "chat.sessions", "delete");
  // The Assistant queues while a reply runs too; Enter there did nothing (chat gaps doc, defect 2).
  const canQueue = can(rt.data, "chat.turn_control", "queue.single_coalesced");
  const [text, setText] = useState("");
  const [files, setFiles] = useState<Attachment[]>([]);
  const [fileError, setFileError] = useState<string | null>(null);
  const [queuedBySession, setQueuedBySession] = useState<Record<string, { text: string; turn: number }>>({});
  const slash = useSlashMenu(text, setText, can(rt.data, "chat.messaging", "commands.list"));
  const [useCtx, setUseCtx] = useState(true);
  // Which tool calls are unfolded, by tool id: a call stays open when the live line hands over to history.
  const [openTools, setOpenTools] = useState<Set<string>>(() => new Set());
  const toggleTool = (id: string, open: boolean) => setOpenTools((prev) => { const next = new Set(prev); if (open) next.add(id); else next.delete(id); return next; });
  const scroller = useRef<HTMLDivElement>(null);
  // Only the conversation scrolls to the newest turn; scrollIntoView also moved the page around it (founder, 2026-11-30).
  // Follow the newest turn only while the reader is at the bottom: scrolling up to read back stays put while a reply
  // streams (it jumped to the bottom on every word; chat gaps doc, defect 1), and "Latest" brings you back.
  const pinned = useRef(true);
  const [below, setBelow] = useState(false);
  const toBottom = (smooth = false) => { const el = scroller.current; if (el) el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" }); pinned.current = true; setBelow(false); };
  const onScroll = () => { const el = scroller.current; if (!el) return; pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64; setBelow(!pinned.current); }; // away from the end: a way back (a11y QA)
  useEffect(() => { if (pinned.current) toBottom(); else setBelow(true); }, [history.data, live?.text, live?.reasoning, live?.tools.length, live?.failed]); // eslint-disable-line react-hooks/exhaustive-deps
  // Another chat, or the reader's own message: start from the bottom.
  useEffect(() => { pinned.current = true; toBottom(); }, [current]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!current || !queuedBySession[current] || queuedBySession[current]!.turn === turnCount) return;
    setQueuedBySession((prev) => { const next = { ...prev }; delete next[current]; return next; });
  }, [current, queuedBySession, turnCount]);
  const selectedId = (context?.value as { selected?: { id?: string } } | undefined)?.selected?.id;
  useEffect(() => setUseCtx(true), [context?.label, selectedId, contextReset]);
  // A generated card's "Ask" button lands here, in the Assistant, and goes to the agent at once (ADR-031).
  const [asked, setAsked] = useState<Ask[]>([]);
  useEffect(() => { if (!compact) return; const t = takePendingAsk(); if (t) setAsked((a) => [...a, t]); return onAsk((q) => { takePendingAsk(); setAsked((a) => [...a, q]); }); }, [compact]);
  // Closing the Assistant before a request went out: its button learns it was not sent (nothing is dropped silently).
  const waiting = useRef<Ask[]>([]);
  waiting.current = asked;
  useEffect(() => () => { for (const a of waiting.current) a.done("The Assistant closed before it was sent."); }, []);

  const create = useMutation({ mutationFn: () => api.createSession(ws.id, compact ? "Assistant" : "New chat"), onSuccess: (r) => { setActive(r.session.id); qc.invalidateQueries({ queryKey: ["sessions", ws.id] }); } });
  const rename = useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) => api.renameSession(ws.id, id, title),
    onMutate: async ({ id, title }) => {
      await qc.cancelQueries({ queryKey: ["sessions", ws.id] });
      const prev = qc.getQueryData<{ items: ChatSession[] }>(["sessions", ws.id]);
      qc.setQueryData<{ items: ChatSession[] }>(["sessions", ws.id], (old) =>
        old ? { ...old, items: old.items.map((s) => (s.id === id ? { ...s, title } : s)) } : old,
      );
      return { prev };
    },
    onError: (_err, _vars, ctx) => { if (ctx?.prev) qc.setQueryData(["sessions", ws.id], ctx.prev); },
    onSettled: () => { qc.invalidateQueries({ queryKey: ["sessions", ws.id] }); },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.deleteSession(ws.id, id),
    onMutate: async (id) => {
      await qc.cancelQueries({ queryKey: ["sessions", ws.id] });
      const prev = qc.getQueryData<{ items: ChatSession[] }>(["sessions", ws.id]);
      const nextItems = (prev?.items ?? []).filter((s) => s.id !== id);
      qc.setQueryData<{ items: ChatSession[] }>(["sessions", ws.id], (old) => (old ? { ...old, items: nextItems } : old));
      if (current === id) setActive(nextItems[0]?.id ?? null);
      return { prev, wasActive: active };
    },
    onError: (_err, _id, ctx) => {
      if (ctx?.prev) qc.setQueryData(["sessions", ws.id], ctx.prev);
      if (ctx) setActive(ctx.wasActive);
    },
    onSuccess: (_res, id) => { qc.removeQueries({ queryKey: ["history", ws.id, id] }); },
    onSettled: () => { qc.invalidateQueries({ queryKey: ["sessions", ws.id] }); },
  });
  const queueTurn = useMutation({
    mutationFn: ({ id, text: qText }: { id: string; text: string }) => { if (qText) lastSent.delete(id); return api.queue(ws.id, id, qText); },
  });
  const send = useMutation({
    mutationFn: async ({ t, att, record, again }: { t: string; att: Attachment[]; record?: AskRecord; again?: Sent }) => {
      let id = current;
      if (!id) id = (await api.createSession(ws.id, compact ? "Assistant" : (t || att[0]?.name || "New chat").slice(0, 48))).session.id;
      setActive(id);
      // An ask about a record names that record as the selected one, whatever is on screen.
      const ctx = again ? again.ctx : record && context ? { ...context.value, selected: record } : useCtx && context ? context.value : undefined;
      lastSent.set(id, { t, att, ctx });
      await api.send(ws.id, id, t, ctx, att);
      qc.invalidateQueries({ queryKey: ["sessions", ws.id] });
    },
  });
  // Sent once the Assistant's own conversation is known and no reply is streaming, so an ask never opens a
  // second chat or talks over the agent. If it fails, the request waits in the composer with the error.
  useEffect(() => {
    if (!asked.length) return;
    // No agent to send to: say so on the button now, rather than holding the request.
    // A draft goes into the composer for the person to send (the Agent screen's "ask your agent to forget this").
    const drafts = asked.filter((a) => a.draft);
    // Added after anything already typed there, never over it (Fable QA).
    if (drafts.length) { setText((cur) => [cur.trimEnd(), ...drafts.map((a) => a.text)].filter(Boolean).join("\n")); for (const a of drafts) a.done(); setAsked(asked.filter((a) => !a.draft)); return; }
    if (rt.data && !up) { for (const a of asked) a.done(rt.data.configured ? "Your agent isn't reachable right now." : "No agent is connected yet."); setAsked([]); return; }
    if (!up || !sessions.isSuccess || send.isPending || live?.streaming) return;
    const [q, ...rest] = asked;
    setAsked(rest);
    send.mutate({ t: q!.text, att: [], record: q!.record }, {
      onSuccess: () => q!.done(),
      onError: (e) => { setText((cur) => cur || q!.text); q!.done(e instanceof ApiError ? e.message : "Couldn't send."); },
    });
  }, [asked, rt.data, up, sessions.isSuccess, send.isPending, live?.streaming]);

  if (!rt.data) return <EmptyState className="m-[18px] flex-1 self-start">Checking your agent…</EmptyState>;
  if (!rt.data.configured) return <EmptyState className="m-[18px] flex-1 self-start">No agent is connected to Dayline yet. Whoever runs this server connects one (see the setup guide); chat works as soon as it is.</EmptyState>;
  if (!up) return <EmptyState className="m-[18px] flex-1 self-start">Your agent isn't reachable right now. Dayline reconnects by itself as soon as it's back.</EmptyState>;

  const msgs: ChatMessage[] = history.data?.items ?? [];
  const lastAsk = [...msgs].reverse().find((x) => x.role === "user" && x.text && !x.text.startsWith(WAKE_PREFIX))?.text;
  const failedAsk = current ? lastSent.get(current) : undefined;
  const activeQueued = current && queuedBySession[current]?.turn === turnCount ? queuedBySession[current]!.text : null;
  const mutError = send.error ?? rename.error ?? remove.error ?? queueTurn.error;
  const cancelQueued = () => {
    if (!current) return;
    const prev = queuedBySession[current];
    setQueuedBySession((q) => { const next = { ...q }; delete next[current]; return next; });
    queueTurn.mutate({ id: current, text: "" }, {
      onError: () => { if (prev) setQueuedBySession((q) => ({ ...q, [current]: prev })); },
    });
  };
  return (
    <div className={"chat" + (compact ? " compact" : "")}>
      {!compact && (
        <aside className="chat-list" aria-label="Conversations">
          <button type="button" className="chat-new" onClick={() => create.mutate()} disabled={create.isPending}><SquarePen size={16} aria-hidden />New chat</button>
          {onAgent && <button type="button" className="chat-new chat-agent" onClick={onAgent} aria-pressed={!!agentOpen} aria-controls="agent-drawer"><Bot size={16} aria-hidden />Agent</button>}
          {can(rt.data, "chat.history", "search") && <ChatSearch onPick={setActive} />}
          {byDay((sessions.data?.items ?? []).filter((s) => !isBackground(s))).map(([day, items]) => (
            <section key={day} aria-label={day} className="chat-day">
              <h2 className="chat-day-label">{day}</h2>
              {items.map((s) => (
                <SessionRow
                  key={s.id}
                  session={s}
                  active={s.id === current}
                  canRename={canRename}
                  canDelete={canDelete}
                  onSelect={() => setActive(s.id)}
                  onRename={(title) => rename.mutate({ id: s.id, title })}
                  onDelete={() => remove.mutate(s.id)}
                />
              ))}
            </section>
          ))}
          {(() => {
            const bg = (sessions.data?.items ?? []).filter(isBackground);
            if (!bg.length) return null;
            return (
              <details className="chat-day chat-background" open={bg.some((s) => s.id === current) || undefined}>
                <summary className="chat-day-label">Background · {bg.length}</summary>
                {bg.map((s) => (
                  <SessionRow key={s.id} session={s} active={s.id === current} canRename={canRename} canDelete={canDelete}
                    onSelect={() => setActive(s.id)} onRename={(title) => rename.mutate({ id: s.id, title })} onDelete={() => remove.mutate(s.id)} />
                ))}
              </details>
            );
          })()}
        </aside>
      )}
      <section className={"chat-main" + (!compact && msgs.length === 0 && !live ? " is-empty" : "")}>
        {!compact && <ChatSwitcher sessions={sessions.data?.items ?? []} current={current} onPick={setActive} onNew={() => create.mutate()} creating={create.isPending} search={can(rt.data, "chat.history", "search")} canRename={canRename} canDelete={canDelete} onRename={(id, title) => rename.mutate({ id, title })} onDelete={(id) => remove.mutate(id)} agentOpen={agentOpen} onAgent={onAgent} />}
        <div className="chat-scroll" ref={scroller} onScroll={onScroll}>
        <div className={"messages" + (msgs.length === 0 && !live ? " is-empty" : "")} aria-live="polite">
          {msgs.length === 0 && !live && (compact ? <EmptyState>Ask your agent anything.</EmptyState> : <p className="chat-hello">What can I help with?</p>)}
          {msgs.map((m) => m.role === "user" && m.text?.startsWith(WAKE_PREFIX) ? (
            <div key={m.id} className="msg wake"><span className="wake-note">Dayline woke your agent: something changed in your workspace</span></div>
          ) : (
            <div key={m.id} className={"msg " + m.role} title={m.createdAt ? new Date(m.createdAt).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : undefined}>
              {m.tools?.length ? <ToolGroup id={m.id} names={m.tools.map((t) => ({ id: t.toolId, name: t.name, failed: !!t.error }))} openTools={openTools}>{m.tools.map((t) => { const seen = liveToolPayload(t.toolId); return <ToolPill key={t.toolId} tool={{ ...t, input: t.input ?? seen?.input, output: t.output ?? (t.error ? undefined : seen?.output) }} open={openTools.has(t.toolId)} onOpenChange={(o) => toggleTool(t.toolId, o)} />; })}</ToolGroup> : null}
              {m.attachments?.length ? <div className="flex flex-wrap gap-1.5">{m.attachments.map((a) => /^image\/(png|jpeg|webp|gif)$/.test(a.mime)
                ? <a key={a.ref} href={api.mediaUrl(ws.id, a.ref)} target="_blank" rel="noreferrer" className="block overflow-hidden rounded-control border border-line"><img src={api.mediaUrl(ws.id, a.ref)} alt={a.name} className="block max-h-40 max-w-[240px] object-cover" loading="lazy" /></a>
                : <a key={a.ref} href={api.mediaUrl(ws.id, a.ref)} download={a.name} className={chipClass({ className: "gap-1.5 text-ink hover:bg-line" })}><FileText size={12} aria-hidden />{a.name}</a>)}</div> : null}
              {m.text && <div className="bubble">{m.role === "assistant" ? <ChatText text={m.text} /> : m.text}</div>}
              {m.role === "assistant" && m.text && (
                <ReplyActions text={m.text} busy={!!live?.streaming || send.isPending}
                  onAgain={(() => { const i = msgs.indexOf(m); const q = [...msgs.slice(0, i)].reverse().find((x) => x.role === "user" && x.text && !x.text.startsWith(WAKE_PREFIX)); return q ? () => { pinned.current = true; send.mutate({ t: q.text, att: [] }); } : undefined; })()} />
              )}
            </div>
          ))}
          {live && (
            <div className="msg assistant">
              {/* While the turn runs, the finished calls fold as in history; the ones still running stay in view. */}
              {live.tools.some((t) => t.done) && <ToolGroup id="live" names={live.tools.filter((t) => t.done).map((t) => ({ id: t.id, name: t.name, failed: !!t.error }))} openTools={openTools}>{live.tools.filter((t) => t.done).map((t) =>
                <ToolPill key={t.id} tool={{ toolId: t.id, name: t.name, input: t.input, output: t.error ? undefined : t.output, error: t.error ? String(t.output ?? "The tool failed.") : undefined }} open={openTools.has(t.id)} onOpenChange={(o) => toggleTool(t.id, o)} />)}</ToolGroup>}
              {live.tools.some((t) => !t.done) && <div className="tool-lines">{live.tools.filter((t) => !t.done).map((t) =>
                <span key={t.id} className="tool-line is-running"><Wrench size={12} aria-hidden className="shrink-0" /><span className="truncate">{toolLabel(t.name, "running")}</span></span>)}</div>}
              {live.reasoning && <ReasoningDisclosure text={live.reasoning} streaming={live.streaming && !live.reasoningDone} />}
              {live.failed ? (
                <Alert variant="error" className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="min-w-0 flex-1">The model didn't answer: {live.failed}</span>
                  {(failedAsk || lastAsk) && <Button size="sm" disabled={send.isPending} onClick={() => { pinned.current = true; send.mutate(failedAsk ? { t: failedAsk.t, att: failedAsk.att, again: failedAsk } : { t: lastAsk!, att: [] }); }}><RotateCcw size={14} aria-hidden />Try again</Button>}
                </Alert>
              ) : (live.text || !live.reasoning) && (
                <div className="bubble">{live.text ? <ChatText text={live.text} streaming={live.streaming} /> : <span className="typing">Thinking…</span>}</div>
              )}
            </div>
          )}
        </div>
        </div>
        {below && <button type="button" className="chat-latest" onClick={() => toBottom(true)}><ArrowDown size={14} aria-hidden />Latest</button>}
        {mutError && <Alert variant="error" className="mx-auto w-[calc(100%-32px)] max-w-[776px]">{mutError instanceof ApiError ? mutError.message : "Couldn't complete that action."}</Alert>}
        {fileError && <Alert variant="error" className="mx-auto w-[calc(100%-32px)] max-w-[776px]">{fileError}</Alert>}
        {activeQueued && (
          <div className="mx-auto mb-1 flex w-[calc(100%-32px)] max-w-[776px] items-center justify-between gap-3 rounded-control bg-panel-sunk px-3 py-1.5 text-[13px] text-ink">
            <span className="min-w-0 flex-1 truncate">Queued: {activeQueued}</span>
            <Button variant="ghost" size="sm" disabled={queueTurn.isPending} onClick={cancelQueued}>Cancel</Button>
          </div>
        )}
        <div className="composer-dock">
        <form
          className="composer relative"
          onSubmit={(e) => {
            e.preventDefault();
            const t = text.trim();
            if (live?.streaming) {
              if (!canQueue || !current || !t) return;
              const atTurn = turnCount;
              setText("");
              setQueuedBySession((prev) => ({ ...prev, [current]: { text: t, turn: atTurn } }));
              queueTurn.mutate({ id: current, text: t }, {
                onError: () => {
                  setText((cur) => cur || t);
                  setQueuedBySession((prev) => { const next = { ...prev }; if (next[current]?.text === t) delete next[current]; return next; });
                },
              });
              return;
            }
            if (t || files.length) {
              const att = files;
              pinned.current = true;
              send.mutate({ t, att }, { onError: () => { setText((cur) => cur || t); setFiles((cur) => (cur.length ? cur : att)); } });
              setText("");
              setFiles([]);
            }
          }}
        >
          {slash.menu}
          {context && useCtx && <span className="ctx-chip" title={`${context.label}. The agent will be told what you have open.`}><span className="ctx-chip-text">{context.label}</span><button type="button" aria-label="Don't send this context" onClick={() => setUseCtx(false)}><X size={12} /></button></span>}
          <AttachmentChips items={files} onRemove={(ref) => setFiles((f) => f.filter((x) => x.ref !== ref))} />
          <Textarea aria-label="Message your agent" className="composer-field" value={text} placeholder={can(rt.data, "chat.messaging", "commands.list") ? "Message your agent, or / for commands" : "Message your agent"} rows={compact ? 1 : 2} onChange={(e) => setText(e.target.value)}
            {...slash.inputProps}
            onKeyDown={(e) => { if (slash.onKeyDown(e)) return; if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); (e.currentTarget.form as HTMLFormElement).requestSubmit(); } }} />
          <div className="composer-bar">
          <div className="flex min-w-0 flex-1 items-center gap-1">
            {can(rt.data, "files", "upload.binary") && <AttachButton onAdd={(a) => { setFileError(null); setFiles((f) => [...f, a]); }} onError={setFileError} />}
            {current && can(rt.data, "models", "list") && <ModelPicker sessionId={current} canModel={can(rt.data, "models", "switch.session")} canEffort={can(rt.data, "models", "effort.session")} />}
          </div>
          {live?.streaming ? (
            <>
              {canQueue && current && (
                <Button variant="primary" type="submit" disabled={!text.trim() || queueTurn.isPending}>Queue</Button>
              )}
              <Button size="icon" onClick={() => { if (!current) return; const sid = current; api.interrupt(ws.id, sid).then(() => setQueuedBySession((q) => { const next = { ...q }; delete next[sid]; return next; }), (e: unknown) => toast.error(`Couldn't stop the agent: ${(e as Error).message}`)); }} aria-label="Stop"><Square size={14} /></Button>
            </>
          ) : (
            <Button variant="primary" size="icon" type="submit" className="composer-send" disabled={(!text.trim() && !files.length) || send.isPending} aria-label="Send"><ArrowUp size={16} /></Button>
          )}
          </div>
        </form>
        </div>
      </section>
    </div>
  );
}

/** How many tool calls show one per line before they fold into "Used N tools" (founder, 2026-11-30: 76 lines stacked). */
const FOLD_AT = 4;

/**
 * A turn's tool calls. Up to three show as their own lines; more fold into one line, "Used 12 tools", naming the first
 * few and saying how many failed, that opens in place to the lines (each still opens its card). GrokBot does the
 * same; Watermelon UI has no such component, so this follows the "Thought" disclosure next to it.
 */
function ToolGroup({ id, names, openTools, children }: { id: string; names: { id: string; name: string; failed: boolean }[]; openTools: Set<string>; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const listId = `tools-${id}`;
  if (names.length < FOLD_AT) return <div className="tool-lines">{children}</div>;
  const failed = names.filter((n) => n.failed).length;
  const distinct = [...new Set(names.map((n) => toolLabel(n.name).split(" · ").pop()!))];
  // Open, or holding the card that is open (a live call keeps its card when the turn hands over to history).
  const shown = open || names.some((n) => openTools.has(n.id));
  return (
    <div className="tool-group">
      <button type="button" className={cn("tool-line", failed > 0 && "has-failed")} aria-expanded={shown} aria-controls={listId} onClick={() => setOpen((o) => !o)}>
        <Wrench size={12} aria-hidden className="shrink-0" />
        <span className="truncate">Used {names.length} tools<span className="tool-group-names"> · {distinct.slice(0, 3).join(", ")}{distinct.length > 3 ? ` +${distinct.length - 3}` : ""}</span></span>
        {failed > 0 && <span className="shrink-0 text-danger-ink">· {failed} failed</span>}
        <ChevronRight size={12} aria-hidden className={cn("shrink-0 opacity-60 transition-transform duration-150 ease-out", shown && "rotate-90")} />
      </button>
      {shown && <div id={listId} className="tool-lines tool-group-list">{children}</div>}
    </div>
  );
}

/**
 * Under a finished reply (chat gaps doc, slice 1): copy it, or ask the same question again (a new turn; Talon has no
 * rewind, so the earlier answer stays above). Quiet until hovered or focused; always shown on touch screens.
 */
function ReplyActions({ text, busy, onAgain }: { text: string; busy: boolean; onAgain?: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = () => void navigator.clipboard.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }, () => toast.error("Couldn't copy it."));
  return (
    <div className="reply-actions">
      <button type="button" className="reply-action" onClick={copy} aria-label={copied ? "Copied" : "Copy reply"}>{copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}<span>{copied ? "Copied" : "Copy"}</span></button>
      {onAgain && <button type="button" className="reply-action" onClick={onAgain} disabled={busy} aria-label="Ask again"><RotateCcw size={14} aria-hidden /><span>Ask again</span></button>}
    </div>
  );
}

function ReasoningDisclosure({ text, streaming }: { text: string; streaming: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col items-start">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="inline-flex items-center gap-1 rounded-control px-1.5 py-0.5 text-xs font-medium text-ink-muted hover:bg-panel-sunk hover:text-ink"
      >
        <ChevronRight size={13} aria-hidden className={cn("transition-transform duration-150 ease-out", open && "rotate-90")} />
        {streaming ? "Thinking" : "Thought"}
      </button>
      {open && (
        <div className="mt-1 max-w-full whitespace-pre-wrap rounded-control bg-panel-sunk px-3 py-2 text-xs leading-relaxed text-ink-muted">
          {text}
        </div>
      )}
    </div>
  );
}

function SessionRow({ session, active, canRename, canDelete, onSelect, onRename, onDelete }: {
  session: ChatSession;
  active: boolean;
  canRename: boolean;
  canDelete: boolean;
  onSelect: () => void;
  onRename: (title: string) => void;
  onDelete: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(session.title ?? "");
  const inputRef = useRef<HTMLInputElement>(null);
  const pending = useRef<"rename" | "delete" | null>(null);
  const title = session.title || "Untitled";
  const hasMenu = canRename || canDelete;

  useEffect(() => {
    if (editing) { inputRef.current?.focus(); inputRef.current?.select(); }
  }, [editing]);

  if (editing) {
    return (
      <div className={"chat-row" + (active ? " active" : "")}>
        <div className="chat-item w-full">
          <Input
            ref={inputRef}
            aria-label="Chat title"
            value={draft}
            maxLength={120}
            className="h-8 text-sm"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                const next = draft.trim();
                setEditing(false);
                if (next && next !== (session.title ?? "")) onRename(next);
              } else if (e.key === "Escape") {
                e.preventDefault();
                setEditing(false);
              }
            }}
          />
        </div>
      </div>
    );
  }

  return (
    <div className={"chat-row" + (active ? " active" : "")}>
      <button type="button" className="chat-item min-w-0 flex-1" onClick={onSelect} aria-current={active || undefined}
        title={session.preview ? `${title}\n${relative(session.lastActivityAt)} · ${firstPlainLine(session.preview)}` : title}>
        <span className="t">{title}</span>
      </button>
      {hasMenu && (
        <MorphPopover
          open={menuOpen}
          onOpenChange={(next) => { setMenuOpen(next); if (!next) setConfirmDelete(false); }}
          panelWidth={240}
          panelLabel={`Actions for ${title}`}
          panelId={`chat-menu-${session.id}`}
          onDidClose={() => {
            const act = pending.current;
            pending.current = null;
            if (act === "rename") { setDraft(session.title ?? ""); setEditing(true); }
            else if (act === "delete") onDelete();
          }}
          triggerProps={{
            className: buttonVariants({ variant: "ghost", size: "icon-sm", className: "mr-1 text-ink-faint hover:text-ink" }),
            "aria-label": `Chat actions for ${title}`,
          }}
          trigger={<Ellipsis size={15} aria-hidden />}
        >
          {confirmDelete ? (
            <div className="flex w-60 max-w-full flex-col gap-2.5 p-2">
              <p className="m-0 text-[13px] leading-snug text-ink [overflow-wrap:anywhere]">Delete “{title}”? This deletes the chat in your agent too.</p>
              <div className="flex justify-end gap-1.5">
                <Button size="sm" variant="ghost" onClick={() => setMenuOpen(false)}>Cancel</Button>
                <Button size="sm" variant="brand" onClick={() => { pending.current = "delete"; setMenuOpen(false); }}>Delete</Button>
              </div>
            </div>
          ) : (
            <>
              <MenuLabel>{title}</MenuLabel>
              {canRename && <MenuItem onClick={() => { pending.current = "rename"; setMenuOpen(false); }}>Rename</MenuItem>}
              {canDelete && <MenuItem className="text-danger-ink" onClick={() => setConfirmDelete(true)}>Delete</MenuItem>}
            </>
          )}
        </MorphPopover>
      )}
    </div>
  );
}

/**
 * Conversation picker shown in place of the sidebar when the workspace is narrow (for example with
 * the Assistant open beside it), so switching and New chat stay reachable. Hidden by CSS otherwise.
 * Rename and delete live in the same card, one view at a time (live pass finding 3, 2026-11-28).
 */
type SwitchView = { kind: "list" } | { kind: "actions" | "rename" | "delete"; id: string; title: string };
function ChatSwitcher({ sessions, current, onPick, onNew, creating, search, canRename, canDelete, onRename, onDelete, agentOpen, onAgent }: {
  sessions: { id: string; title: string | null }[]; current: string | null; onPick: (id: string) => void; onNew: () => void; creating: boolean; search: boolean;
  canRename: boolean; canDelete: boolean; onRename: (id: string, title: string) => void; onDelete: (id: string) => void;
  agentOpen?: boolean; onAgent?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<SwitchView>({ kind: "list" });
  const [draft, setDraft] = useState("");
  const pendingDelete = useRef<string | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  // A view swap unmounts the button that had focus: hand it to the new view's first control.
  useEffect(() => {
    if (open && view.kind !== "list") panel.current?.querySelector<HTMLElement>("[data-autofocus]")?.focus();
  }, [open, view.kind]);
  const title = sessions.find((s) => s.id === current)?.title || "New chat";
  const hasMenu = canRename || canDelete;
  const close = () => setOpen(false);
  const saveRename = (id: string, was: string) => {
    const next = draft.trim();
    if (next && next !== was) onRename(id, next);
    close();
  };
  return (
    <div className="chat-switch">
      {/* The wrapper takes the row's free space and the scene stays as wide as its button, up to that: the title truncates
          against the row (a % cap on the shrink-to-fit scene left one letter) and the panel still anchors to the button. */}
      <div className="min-w-0 flex-1">
      <MorphPopover open={open} onOpenChange={(next) => { setOpen(next); if (next) setView({ kind: "list" }); }} panelWidth={300} panelLabel="Conversations" panelRef={panel}
        onDidClose={() => { const id = pendingDelete.current; pendingDelete.current = null; setView({ kind: "list" }); if (id) onDelete(id); }}
        sceneClassName="max-w-full"
        triggerProps={{ className: buttonVariants({ variant: "ghost", className: "max-w-full justify-start px-2 text-ink" }) }}
        trigger={<><span className="truncate">{title}</span><ChevronDown size={14} aria-hidden className="shrink-0 text-ink-faint" /></>}>
        {view.kind === "list" && <>
          {search && <div className="px-1 pt-1"><ChatSearch onPick={(id) => { onPick(id); close(); }} /></div>}
          <MenuLabel>Conversations</MenuLabel>
          <div className="flex max-h-[50vh] flex-col overflow-y-auto overflow-x-hidden">
            {sessions.map((s) => {
              const t = s.title || "Untitled";
              return (
                <div key={s.id} className="flex min-w-0 items-center">
                  <MenuItem className="min-w-0 flex-1" aria-current={s.id === current || undefined} onClick={() => { onPick(s.id); close(); }}><span className="truncate">{t}</span></MenuItem>
                  {hasMenu && (
                    <Button variant="ghost" size="icon-sm" className="shrink-0 text-ink-faint hover:text-ink max-md:size-11" aria-label={`Chat actions for ${t}`}
                      onClick={() => setView({ kind: "actions", id: s.id, title: t })}>
                      <Ellipsis size={15} aria-hidden />
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        </>}
        {view.kind === "actions" && <>
          <MenuLabel>{view.title}</MenuLabel>
          {canRename && <MenuItem data-autofocus onClick={() => { setDraft(sessions.find((s) => s.id === view.id)?.title ?? ""); setView({ ...view, kind: "rename" }); }}>Rename</MenuItem>}
          {canDelete && <MenuItem className="text-danger-ink" onClick={() => setView({ ...view, kind: "delete" })}>Delete</MenuItem>}
        </>}
        {view.kind === "rename" && (() => {
          const was = sessions.find((s) => s.id === view.id)?.title ?? "";
          return (
            <form className="flex w-full flex-col gap-2.5 p-2" onSubmit={(e) => { e.preventDefault(); saveRename(view.id, was); }}>
              <MenuLabel className="px-0">Rename chat</MenuLabel>
              <Input data-autofocus aria-label="Chat title" value={draft} maxLength={120} className="h-9 text-sm" onChange={(e) => setDraft(e.target.value)} />
              <div className="flex justify-end gap-1.5">
                <Button type="button" size="sm" variant="ghost" onClick={close}>Cancel</Button>
                <Button type="submit" size="sm" variant="primary">Save</Button>
              </div>
            </form>
          );
        })()}
        {view.kind === "delete" && (
          <div role="group" aria-label={`Delete ${view.title}`} className="flex w-full flex-col gap-2.5 p-2">
            <p className="m-0 text-[13px] leading-snug text-ink [overflow-wrap:anywhere]">Delete “{view.title}”? This deletes the chat in your agent too.</p>
            <div className="flex justify-end gap-1.5">
              <Button size="sm" variant="ghost" data-autofocus onClick={close}>Cancel</Button>
              <Button size="sm" variant="brand" onClick={() => { pendingDelete.current = view.id; close(); }}>Delete</Button>
            </div>
          </div>
        )}
      </MorphPopover>
      </div>
      {onAgent && <Button variant="ghost" size="icon-sm" className="shrink-0 text-ink-muted hover:text-ink max-md:size-11" onClick={onAgent}
        aria-pressed={!!agentOpen} aria-controls="agent-drawer" aria-label="Agent" title="Agent"><Bot size={16} aria-hidden /></Button>}
      <Button size="sm" onClick={onNew} disabled={creating}><Plus size={14} aria-hidden /> New chat</Button>
    </div>
  );
}
