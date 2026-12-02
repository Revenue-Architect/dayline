import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { ArrowLeft, LayoutDashboard, Pencil, Pin, PinOff, RefreshCw } from "lucide-react";
import type { View } from "@dayline/contracts";
import { Alert, Button, EmptyState, Textarea, buttonVariants, cn, listCardClass } from "@dayline/ui";
import { api, ApiError } from "../lib/api";
import { newKey } from "../lib/key";
import { relative } from "../lib/time";
import { useSession } from "../lib/session";
import { askAgent } from "../lib/ask";
import { ConfirmButton } from "../components/ConfirmButton";
import { ViewBody, useViews, viewsKey } from "../components/ViewBody";

/**
 * Dashboards (ADR-042): saved OpenUI programs whose queries read Dayline live each time they open, as
 * the person viewing them. No model call to view or refresh; the agent builds and edits them.
 */
export function ViewsScreen() {
  const search = useSearch({ from: "/views" });
  const nav = useNavigate({ from: "/views" });
  const { ws } = useSession();
  const list = useViews();
  const listed = list.data?.views.find((v) => v.id === search.view) ?? null;
  // A dashboard opened by link that isn't in the list's first page is read by id (Codex QA Q11).
  const asked = useQuery({
    queryKey: ["views", ws.id, "one", search.view],
    enabled: !!search.view && !!list.data && !listed,
    retry: false,
    queryFn: () => api.op(ws.id, "views_get", { view_id: search.view! }),
  });
  const open = listed ?? asked.data?.view ?? null;
  return (
    <>
      <header className="page-head">
        <h1>Dashboards</h1>
      </header>
      <div className="page-body">
        {list.error && <Alert variant="error">{list.error instanceof ApiError ? list.error.message : "Couldn't load dashboards."}</Alert>}
        {list.isLoading || (search.view && !open && asked.isLoading) ? <div className="h-24 animate-pulse rounded-card bg-panel-sunk motion-reduce:animate-none" aria-busy="true" aria-label="Loading dashboards" /> : search.view && !open ? (
          <Alert variant="error">That dashboard no longer exists. <button type="button" className="underline" onClick={() => nav({ search: { view: undefined } })}>See all dashboards</button></Alert>
        ) : open ? (
          <ViewPage key={open.id} view={open} onBack={() => nav({ search: { view: undefined } })} />
        ) : list.data && list.data.views.length === 0 ? (
          <EmptyState action={<Button size="sm" onClick={() => void askAgent("Build me a dashboard of my open tasks: how many, by priority, and the ones due this week.").catch(() => {})}>Ask for a dashboard</Button>}>
            No dashboards yet.
          </EmptyState>
        ) : (
          <div className="flex flex-col gap-2" role="list" aria-label="Dashboards">
            {list.data?.views.map((v) => (
              <div key={v.id} role="listitem"><button type="button" className={cn(listCardClass(), "flex w-full items-center gap-3 text-left")} onClick={() => nav({ search: { view: v.id } })}>
                <LayoutDashboard size={16} aria-hidden className="shrink-0 text-ink-faint" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-[650] text-ink">{v.title}</span>
                  <span className="block text-xs text-ink-faint">Updated {relative(v.updatedAt)}{v.createdBy.startsWith("agent") ? " · by your agent" : ""}</span>
                </span>
                {v.pinned && <Pin size={14} aria-label="Pinned" className="text-ink-faint" />}
              </button></div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

function ViewPage({ view, onBack }: { view: View; onBack: () => void }) {
  const { ws } = useSession();
  const qc = useQueryClient();
  const [round, setRound] = useState(0);
  // The draft keeps the version it was copied from, so a save after the agent changed the dashboard is a
  // conflict, not an overwrite of the newer program (Codex audit 2026-11-29). On a conflict the draft stays.
  const [editing, setEditing] = useState<{ program: string; version: number } | null>(null);
  const done = () => qc.invalidateQueries({ queryKey: viewsKey(ws.id) });
  const save = useMutation({
    mutationFn: (d: { program: string; version: number }) => api.op(ws.id, "views_update", { view_id: view.id, expected_version: d.version, program: d.program, idempotency_key: newKey() }),
    onSuccess: () => { setEditing(null); void done(); },
  });
  const pin = useMutation({ mutationFn: () => api.op(ws.id, "views_pin", { view_id: view.id, expected_version: view.version, pinned: !view.pinned, idempotency_key: newKey() }), onSuccess: done });
  const del = useMutation({ mutationFn: () => api.op(ws.id, "views_delete", { view_id: view.id, expected_version: view.version, idempotency_key: newKey() }), onSuccess: () => { onBack(); void done(); } });
  const err = pin.error ?? del.error;
  return (
    <article className="flex flex-col gap-3" aria-label={view.title}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-3">
        <button type="button" className={buttonVariants({ variant: "ghost", size: "sm", className: "dl-hit gap-1.5" })} onClick={onBack}><ArrowLeft size={15} aria-hidden />Dashboards</button>
        <h2 className="m-0 min-w-[min(12rem,100%)] flex-1 truncate text-lg font-[700] text-ink">{view.title}</h2>
        <Button size="sm" variant="ghost" className="dl-hit" onClick={() => setRound((n) => n + 1)}><RefreshCw size={14} aria-hidden />Refresh</Button>
        <Button size="sm" variant="ghost" className="dl-hit" onClick={() => pin.mutate()} disabled={pin.isPending}>{view.pinned ? <><PinOff size={14} aria-hidden />Unpin</> : <><Pin size={14} aria-hidden />Pin to Today</>}</Button>
        <ConfirmButton label="Delete" align="end" triggerClassName={buttonVariants({ variant: "ghost", size: "sm", className: "bg-card dl-hit" })} question={`Delete “${view.title}”? This can't be undone.`} onConfirm={() => del.mutate()} disabled={del.isPending} />
      </div>
      {err && <Alert variant="error"><span className="whitespace-pre-wrap">{err instanceof ApiError ? err.message : "It didn't work."}</span></Alert>}
      <ViewBody view={view} round={round} />
      {/* The program is the agent's to write; editing it by hand is a power-user job, so it waits behind Advanced
          (founder's call, unslop review 2026-11-30). One way out: close it. */}
      <details className="dash-advanced" open={editing !== null}
        onToggle={(e) => { const o = (e.currentTarget as HTMLDetailsElement).open; if (o && editing === null) setEditing({ program: view.program, version: view.version }); if (!o && editing !== null) setEditing(null); }}>
        <summary><Pencil size={13} aria-hidden />Advanced: edit the program</summary>
        {editing !== null && (
          <form className="mt-2 flex flex-col gap-2" onSubmit={(e) => { e.preventDefault(); save.mutate(editing); }}>
            {save.error && <Alert variant="error"><span className="whitespace-pre-wrap">{save.error instanceof ApiError ? save.error.message : "It didn't save."}</span></Alert>}
            <Textarea aria-label="Dashboard program (OpenUI Lang)" value={editing.program} onChange={(e) => setEditing({ ...editing, program: e.target.value })} rows={12} className="font-mono text-xs" />
            <div className="flex justify-end gap-2">
              <Button type="submit" size="sm" disabled={save.isPending}>Save the program</Button>
            </div>
          </form>
        )}
      </details>
    </article>
  );
}
