import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, FileText, Paperclip, Search, X } from "lucide-react";
import type { RuntimeCommand } from "@dayline/contracts";
import { Input, MenuItem, MenuLabel, MorphPopover, buttonVariants, chipClass, cn } from "@dayline/ui";
import { api, type Attachment } from "../lib/api";
import { plainText } from "../lib/plain";
import { useSession } from "../lib/session";

/**
 * Standalone-client parity on the runtime's public API (report §3.3): files, model and effort, the
 * runtime's own / commands, and search. Each control is shown only when the runtime declares the
 * operation behind it.
 */

/** Pick files; each uploads to the runtime at once and waits as a chip until the message is sent. */
export function AttachButton({ onAdd, onError }: { onAdd: (a: Attachment) => void; onError: (msg: string) => void }) {
  const { ws } = useSession();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(0);
  const pick = async (files: FileList | null) => {
    for (const f of Array.from(files ?? [])) {
      setBusy((n) => n + 1);
      try { onAdd(await api.upload(ws.id, f)); } catch (e) { onError(`${f.name}: ${(e as Error).message}`); } finally { setBusy((n) => n - 1); }
    }
    if (input.current) input.current.value = "";
  };
  return (
    <>
      <input ref={input} type="file" multiple hidden onChange={(e) => void pick(e.target.files)} />
      <button type="button" className={buttonVariants({ variant: "ghost", size: "sm", className: "gap-1.5 px-2 text-ink-muted" })} onClick={() => input.current?.click()} disabled={busy > 0}>
        <Paperclip size={14} aria-hidden />{busy ? "Uploading…" : "Attach"}
      </button>
    </>
  );
}

export function AttachmentChips({ items, onRemove }: { items: Attachment[]; onRemove: (ref: string) => void }) {
  if (!items.length) return null;
  return (
    <ul className="flex basis-full flex-wrap gap-1.5" aria-label="Attached files">
      {items.map((a) => (
        <li key={a.ref} className={chipClass({ className: "gap-1.5 pr-1 text-ink" })}>
          <FileText size={12} aria-hidden /><span className="max-w-[220px] truncate">{a.name}</span>
          <button type="button" className="grid size-5 place-items-center rounded-full hover:bg-line" aria-label={`Remove ${a.name}`} onClick={() => onRemove(a.ref)}><X size={11} /></button>
        </li>
      ))}
    </ul>
  );
}

/** The session's model and reasoning effort, as the runtime offers them. */
export function ModelPicker({ sessionId, canModel, canEffort }: { sessionId: string; canModel: boolean; canEffort: boolean }) {
  const { ws } = useSession();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const q = useQuery({ queryKey: ["model", ws.id, sessionId], queryFn: () => api.model(ws.id, sessionId) });
  const set = useMutation({ mutationFn: (p: { model?: string; effort?: string }) => api.setModel(ws.id, sessionId, p), onSettled: () => qc.invalidateQueries({ queryKey: ["model", ws.id, sessionId] }) });
  const models = q.data?.models; const effort = q.data?.effort;
  if (!models?.models.length) return null;
  const err = set.error ? <span role="alert" className="text-xs text-danger-ink">{(set.error as Error).message}</span> : null;
  const active = models.models.find((m) => m.id === models.active);
  const label = (active?.name ?? models.active) + (effort?.active ? ` · ${effort.active}` : "");
  // A provider tag that is the same on every row tells the owner nothing (unslop review, 2026-11-30).
  const showProvider = new Set(models.models.map((m) => m.provider)).size > 1;
  return (
    <>
    <MorphPopover open={open} onOpenChange={setOpen} panelWidth={280} panelLabel="Model and reasoning"
      triggerProps={{ className: buttonVariants({ variant: "ghost", size: "sm", className: "max-w-[260px] gap-1 px-2 text-ink-muted" }), "aria-label": `Model: ${label}` }}
      trigger={<><span className="truncate" title={label}>{label}</span><ChevronDown size={13} aria-hidden className="shrink-0" /></>}>
      <MenuLabel>Model</MenuLabel>
      <div className="flex max-h-[40vh] flex-col overflow-auto">
        {models.models.map((m) => (
          <MenuItem key={m.id} aria-current={m.id === models.active || undefined} disabled={!canModel} onClick={() => { set.mutate({ model: m.id }); setOpen(false); }}>
            <span className="truncate">{m.name}</span>{showProvider && m.provider && <span className="ml-auto pl-3 text-xs text-ink-faint">{m.provider}</span>}
          </MenuItem>
        ))}
      </div>
      {canEffort && effort && effort.levels.length > 0 && (
        <>
          <MenuLabel>Reasoning</MenuLabel>
          {effort.levels.map((l) => <MenuItem key={l} aria-current={l === effort.active || undefined} onClick={() => { set.mutate({ effort: l }); setOpen(false); }}>{l}</MenuItem>)}
        </>
      )}
    </MorphPopover>
    {err}
    </>
  );
}

/**
 * The runtime's own slash commands (tier 3): typing "/" lists them; picking one fills the composer.
 * The command is sent as an ordinary message and the runtime answers it, as in its own client.
 */
export function useSlashMenu(text: string, setText: (t: string) => void, enabled: boolean) {
  const { ws } = useSession();
  const q = useQuery({ queryKey: ["commands", ws.id], queryFn: () => api.commands(ws.id), enabled, staleTime: 5 * 60_000 });
  const m = /^\/(\S*)$/.exec(text);
  const items: RuntimeCommand[] = m && enabled ? (q.data?.commands ?? []).filter((c) => !c.admin && c.name.toLowerCase().startsWith(m[1]!.toLowerCase())).slice(0, 8) : [];
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  useEffect(() => setActive(0), [text]);
  const id = useId();
  const listId = `slash-${id}`;
  const optId = (name: string) => `${listId}-${name}`;
  const open = items.length > 0 && dismissed !== text;
  const pick = (c: RuntimeCommand) => setText(`/${c.name} `);
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!open) return false;
    if (e.key === "ArrowDown") { e.preventDefault(); setActive((i) => (i + 1) % items.length); return true; }
    if (e.key === "ArrowUp") { e.preventDefault(); setActive((i) => (i - 1 + items.length) % items.length); return true; }
    if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); pick(items[active]!); return true; }
    if (e.key === "Escape") { e.preventDefault(); setDismissed(text); return true; }
    return false;
  };
  const inputProps = !enabled ? {} : { role: "combobox", "aria-autocomplete": "list" as const, "aria-expanded": open, "aria-controls": open ? listId : undefined, "aria-activedescendant": open && items[active] ? optId(items[active]!.name) : undefined };
  const menu = open ? (
    <ul id={listId} role="listbox" aria-label="Commands" className="absolute bottom-full left-4 right-4 z-20 mb-2 max-w-[480px] overflow-hidden rounded-card border border-line bg-card p-1 shadow-lift">
      {items.map((c, i) => (
        <li key={c.name} id={optId(c.name)} role="option" aria-selected={i === active}
          className={cn("flex cursor-pointer items-baseline gap-2 rounded-control px-2.5 py-1.5 text-sm", i === active && "bg-line")}
          onMouseDown={(e) => { e.preventDefault(); pick(c); }} onMouseEnter={() => setActive(i)}>
          <span className="font-semibold">/{c.name}</span>{c.args && <span className="hidden truncate font-mono text-xs text-ink-muted sm:inline">{c.args}</span>}
          <span className="ml-auto line-clamp-2 min-w-0 pl-3 text-right text-xs text-ink-muted">{c.description}</span>
        </li>
      ))}
    </ul>
  ) : null;
  return { menu, onKeyDown, inputProps };
}

/** Search across the runtime's conversations; picking a hit opens that conversation. */
export function ChatSearch({ onPick }: { onPick: (sessionId: string) => void }) {
  const { ws } = useSession();
  const [q, setQ] = useState(""); const [term, setTerm] = useState("");
  useEffect(() => { const t = setTimeout(() => setTerm(q.trim()), 250); return () => clearTimeout(t); }, [q]);
  const r = useQuery({ queryKey: ["chat-search", ws.id, term], queryFn: () => api.searchChats(ws.id, term), enabled: term.length >= 2 });
  return (
    <div className="mb-2 flex flex-col gap-1.5">
      <div className="relative">
        <Search size={14} aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint" />
        <Input aria-label="Search conversations" placeholder="Search conversations" className="pl-8" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") setQ(""); }} />
      </div>
      {term.length >= 2 && (
        <div role="list" aria-label="Search results" className="flex flex-col gap-0.5">
          {r.isLoading && <span className="px-2 text-xs text-ink-faint">Searching…</span>}
          {r.data && r.data.results.length === 0 && <span className="px-2 text-xs text-ink-faint">Nothing found.</span>}
          {/* One row per conversation (its first hit), so a chat with many matches doesn't fill the list. */}
          {r.data?.results.filter((h, i, all) => all.findIndex((x) => x.sessionId === h.sessionId) === i).slice(0, 12).map((h) => (
            <div role="listitem" key={`${h.sessionId}:${h.messageId}`}>
              <button type="button" className="chat-item w-full" onClick={() => { onPick(h.sessionId); setQ(""); }}>
                <span className="t">{h.sessionTitle || "Untitled"}</span>
                <span className="m">{plainText(h.text).slice(0, 120)}</span>
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
