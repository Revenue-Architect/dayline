import { useQuery } from "@tanstack/react-query";
import type { View } from "@dayline/contracts";
import { api } from "../lib/api";
import { useSession } from "../lib/session";
import { GenUI } from "../genui/Body";

/** Dashboards (ADR-042), as Today and the Dashboards page both show them. */
export const viewsKey = (ws: string) => ["views", ws] as const;

export function useViews(pinned?: boolean) {
  const { ws } = useSession();
  return useQuery({
    queryKey: [...viewsKey(ws.id), pinned ? "pinned" : "all"],
    queryFn: () => api.op(ws.id, "views_list", pinned ? { pinned: true } : {}),
  });
}

/** One dashboard's live body. `round` remounts it, so Refresh runs every query again. */
export function ViewBody({ view, round = 0 }: { view: View; round?: number }) {
  return <div className="view-body" key={`${view.id}:${view.version}:${round}`}><GenUI program={view.program} /></div>;
}
