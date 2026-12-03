import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Alert, Button, buttonVariants } from "@dayline/ui";
import { api } from "../lib/api";
import { useSession } from "../lib/session";

/**
 * The one step that makes Dayline work: an agent to propose. With Talon on this server it is one tap here; otherwise
 * it opens Settings, where pairing lives. Renders nothing once an agent is connected.
 */
export function ConnectAgent({ className }: { className?: string }) {
  const { ws } = useSession();
  const qc = useQueryClient();
  const rt = useQuery({ queryKey: ["runtime", ws.id], queryFn: () => api.runtime(ws.id), refetchInterval: 30_000 });
  const local = useMutation({
    mutationFn: () => api.connectRuntime(ws.id, { mode: "local" }),
    onSettled: () => { void qc.invalidateQueries({ queryKey: ["runtime", ws.id] }); void qc.invalidateQueries({ queryKey: ["agent-profile", ws.id] }); },
  });
  if (rt.error && !rt.data) return <Alert variant="error" className={className}>Couldn't check your agent. It will try again.</Alert>;
  // Connecting is an owner's or admin's step (the server requires it): a member sees nothing to press.
  if (!rt.data || rt.data.configured || !(ws.role === "owner" || ws.role === "admin")) return null;
  return (
    <div className={"flex flex-col items-start gap-2" + (className ? ` ${className}` : "")}>
      {rt.data.canConnectLocal
        ? <Button variant="primary" disabled={local.isPending} onClick={() => local.mutate()}>{local.isPending ? "Connecting…" : "Connect your agent"}</Button>
        : <Link to="/settings" className={buttonVariants({ variant: "primary" })}>Connect your agent</Link>}
      {local.error && <Alert variant="error">{(local.error as Error).message}</Alert>}
    </div>
  );
}
