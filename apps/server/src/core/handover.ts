import type { FinishedTask } from "@dayline/contracts";
import type { Db } from "../db/pool.js";

/**
 * Of these tasks, the ones a person gave the agent and the agent has finished (ADR-060), each with the card that holds
 * the result. The push and the toast both start here, so neither says "finished" about a task that isn't.
 */
export async function finishedHandovers(db: Db, workspaceId: string, taskIds: string[]): Promise<FinishedTask[]> {
  if (!taskIds.length) return [];
  const r = await db.query<{ id: string; title: string; at: string; card: string | null }>(
    `select t.id, t.title, t.completed_at as at,
            (select c.id from cards c where c.workspace_id=t.workspace_id and c.dedupe_key = 'task-done:' || t.id order by c.created_at desc limit 1) as card
       from tasks t
      where t.workspace_id=$1 and t.id = any($2::text[]) and t.status='done' and t.assignee='agent' and t.deleted_at is null
        and (select actor from actions where workspace_id=t.workspace_id and subject='tasks:task:' || t.id and verb='tasks.task.completed' order by at desc limit 1) like 'agent:%'
        and (select actor from actions where workspace_id=t.workspace_id and subject='tasks:task:' || t.id and verb='tasks.task.assigned' order by at desc limit 1) like 'human:%'`,
    [workspaceId, taskIds]);
  return r.rows.map((x) => ({ ref: `tasks:task:${x.id}`, title: x.title, at: x.at, cardId: x.card }));
}
