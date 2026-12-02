import { useState, type ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Building2, CalendarDays, FileText, FolderKanban, Handshake, Inbox as InboxIcon, Link2, ListChecks, Receipt, UserRound, Wallet } from "lucide-react";
import { Input, MenuItem, MorphPopover, buttonVariants } from "@dayline/ui";
import { api } from "../lib/api";
import { useSession } from "../lib/session";
import { useModules } from "../lib/modules";

/** A record's kind, for chips and pickers: a label and a small icon. */
export function kindMeta(ref: string): { label: string; icon: ReactNode } {
  if (ref.startsWith("tasks:task:")) return { label: "Task", icon: <ListChecks size={13} aria-hidden /> };
  if (ref.startsWith("inbox:card:")) return { label: "Card", icon: <InboxIcon size={13} aria-hidden /> };
  if (ref.startsWith("calendar:event:")) return { label: "Event", icon: <CalendarDays size={13} aria-hidden /> };
  if (ref.startsWith("crm:person:")) return { label: "Person", icon: <UserRound size={13} aria-hidden /> };
  if (ref.startsWith("crm:company:")) return { label: "Company", icon: <Building2 size={13} aria-hidden /> };
  if (ref.startsWith("crm:deal:")) return { label: "Deal", icon: <Handshake size={13} aria-hidden /> };
  if (ref.startsWith("projects:project:")) return { label: "Project", icon: <FolderKanban size={13} aria-hidden /> };
  if (ref.startsWith("finance:invoice:")) return { label: "Invoice", icon: <Receipt size={13} aria-hidden /> };
  if (ref.startsWith("finance:expense:")) return { label: "Expense", icon: <Wallet size={13} aria-hidden /> };
  if (ref.startsWith("views:view:")) return { label: "Dashboard", icon: <FileText size={13} aria-hidden /> };
  return { label: "Note", icon: <FileText size={13} aria-hidden /> };
}

const NAMES: Record<string, string> = { tasks: "tasks", notes: "notes", inbox: "cards", calendar: "events", crm: "people and deals", projects: "projects", finance: "invoices and expenses" };

/**
 * "Link item": a search over the given modules (workspace_search) that links the chosen record to `from`
 * with workspace_link. Shared by a note and a CRM record (M9 plan, Part 2.4); the module filter is part of
 * the query key, so two pickers never share results.
 */
export function LinkPicker({ from, modules, exclude, panelId, onLinked }: {
  from: string; modules: string[]; exclude: Set<string>; panelId: string; onLinked: () => void;
}) {
  const { ws } = useSession();
  const { on } = useModules();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const term = query.trim();
  const what = modules.map((m) => NAMES[m] ?? m).join(", ");

  const searchQ = useQuery({
    queryKey: ["workspace_search", ws.id, "link-picker", modules.join(","), term],
    enabled: open && term.length > 0,
    queryFn: () => api.op(ws.id, "workspace_search", { query: term, modules, limit: 12 }),
  });
  const addLink = useMutation({
    mutationFn: (to: string) => api.op(ws.id, "workspace_link", { from, to, kind: "related" }),
    onSuccess: () => { setOpen(false); setQuery(""); onLinked(); },
  });
  const candidates = (searchQ.data?.results ?? []).filter((h) => h.ref !== from && !exclude.has(h.ref) && on(h.module));

  return (
    <MorphPopover
      open={open}
      onOpenChange={(o) => { setOpen(o); if (!o) { setQuery(""); addLink.reset(); } }}
      panelWidth={310}
      panelLabel="Link item"
      panelId={panelId}
      triggerProps={{ className: buttonVariants({ variant: "secondary", size: "sm", className: "gap-1.5" }) }}
      trigger={<><Link2 size={14} aria-hidden />Link item</>}
    >
      <div className="p-2">
        <Input aria-label={`Search ${what}`} placeholder="Search…" value={query} onChange={(e) => setQuery(e.target.value)} className="h-9" />
      </div>
      {addLink.error ? (
        <p role="alert" className="m-0 px-3 pb-2.5 text-xs text-danger-ink">{(addLink.error as Error).message}</p>
      ) : term.length === 0 ? (
        null
      ) : searchQ.isLoading ? (
        <p className="m-0 px-3 pb-2.5 text-xs text-ink-faint">Searching…</p>
      ) : searchQ.isError ? (
        <p role="alert" className="m-0 px-3 pb-2.5 text-xs text-danger-ink">Couldn't search: {(searchQ.error as Error).message}</p>
      ) : candidates.length === 0 ? (
        <p className="m-0 px-3 pb-2.5 text-xs text-ink-faint">No matching items.</p>
      ) : (
        <div className="flex max-h-56 flex-col overflow-y-auto px-1 pb-1">
          {candidates.map((hit) => {
            const m = kindMeta(hit.ref);
            return (
              <MenuItem key={hit.ref} hint={m.label} disabled={addLink.isPending} onClick={() => addLink.mutate(hit.ref)} className="w-full min-w-0 [&>span:first-child]:min-w-0">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 text-ink-faint">{m.icon}</span>
                  <span className="truncate">{hit.title}</span>
                </span>
              </MenuItem>
            );
          })}
        </div>
      )}
    </MorphPopover>
  );
}
