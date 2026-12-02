import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { useSession } from "./session";

/**
 * Which modules are on in a workspace (GET /modules), waiting until there is a workspace id. The Shell calls this
 * with its own id, since it provides the session that `useModules` reads.
 */
export function useModulesOf(wsId: string | undefined) {
  const q = useQuery({ queryKey: ["modules", wsId], queryFn: () => api.modules(wsId!), enabled: !!wsId, staleTime: 60_000 });
  const on = (id: string) => q.data?.modules?.find((m) => m.id === id)?.enabled ?? false;
  return { modules: q.data?.modules ?? [], on, loading: q.isLoading };
}

/** Which modules are on in this workspace (GET /modules). Navigation and sections follow it; the server enforces it. */
export function useModules() {
  const { ws } = useSession();
  return useModulesOf(ws.id);
}
