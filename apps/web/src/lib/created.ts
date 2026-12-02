import { toast } from "@dayline/ui";
import { api } from "./api";
import { newKey } from "./key";

/**
 * What was just created, enough to take it back: its kind, id or ref, and the version the create returned.
 * Tasks, notes, CRM records and projects go to trash (restorable for 30 days); a draft invoice or an expense is
 * deleted, since Finance has no trash (founder, 2026-11-30, Q4).
 */
export interface MadeTask { id: string; version: number }
/** `tasks`: the ones made with it (a deal's follow-up, a copied plan), which go when it does. */
export type Created =
  | { kind: "task"; id: string; version: number; forAgent?: boolean }
  | { kind: "note"; id: string; version: number }
  | { kind: "crm"; ref: string; version: number; tasks?: MadeTask[] }
  | { kind: "project"; id: string; version: number; tasks?: MadeTask[] }
  | { kind: "invoice"; id: string; version: number }
  | { kind: "expense"; id: string; version: number };

function undoOp(ws: string, c: Created) {
  const k = { expected_version: c.version, idempotency_key: newKey() };
  switch (c.kind) {
    case "task": return api.op(ws, "tasks_delete", { task_id: c.id, ...k });
    case "note": return api.op(ws, "notes_delete", { note_id: c.id, ...k });
    case "crm": return api.op(ws, "crm_delete", { ref: c.ref, ...k });
    case "project": return api.op(ws, "projects_delete", { project_id: c.id, ...k });
    case "invoice": return api.op(ws, "finance_invoice_delete", { invoice_id: c.id, ...k });
    case "expense": return api.op(ws, "finance_expense_delete", { expense_id: c.id, ...k });
  }
}

let shown: string | number | undefined;

/**
 * "'Acme' moved to trash · Undo" for 5 seconds after a delete or a removal (spec 2026-12-02 §1): Undo runs `restore`,
 * says "Restored", then runs `then`. It shares the one slot with createdToast: a newer toast replaces it.
 */
export function trashedToast(label: string, restore: () => Promise<unknown>, then?: () => void) {
  if (shown !== undefined) toast.dismiss(shown);
  const id = toast(label, {
    duration: 5000,
    action: {
      label: "Undo",
      onClick: () => { restore().then(() => { toast("Restored"); then?.(); }).catch((e: Error) => toast.error(`Couldn't undo: ${e.message}`)); },
    },
    onDismiss: () => { if (shown === id) shown = undefined; },
    onAutoClose: () => { if (shown === id) shown = undefined; },
  });
  shown = id;
}

/** "Given to your agent · Undo" after a task that was the person's is handed over; Undo takes it back before it starts. */
export function handedOverToast(ws: string, task: { id: string; version: number }, then?: () => void) {
  if (shown !== undefined) toast.dismiss(shown);
  const id = toast("Given to your agent", {
    duration: 5000,
    action: {
      label: "Undo",
      onClick: () => {
        api.op(ws, "tasks_update", { task_id: task.id, expected_version: task.version, assignee: "person", idempotency_key: newKey() })
          .then(() => { toast("It's yours again"); then?.(); }).catch((e: Error) => toast.error(`Couldn't undo: ${e.message}`));
      },
    },
    onDismiss: () => { if (shown === id) shown = undefined; },
    onAutoClose: () => { if (shown === id) shown = undefined; },
  });
  shown = id;
}

/**
 * "Task added · Undo" for 5 seconds after every create (founder, 2026-11-30: "they all need an undo"; spec §6a).
 * One at a time: a newer create replaces the older toast, and the older record simply stays. `then` runs after
 * an Undo goes through (refresh the lists, leave a page that showed the record).
 */
export function createdToast(ws: string, label: string, created: Created, then?: () => void) {
  if (shown !== undefined) toast.dismiss(shown);
  // The agent starts 8 seconds after a handover, so an Undo here always comes first (runtime/wake.ts).
  const id = toast(created.kind === "task" && created.forAgent ? "Given to your agent" : label, {
    duration: 5000,
    action: {
      label: "Undo",
      onClick: () => {
        undoOp(ws, created)
          .then(() => Promise.allSettled(("tasks" in created ? created.tasks ?? [] : []).map((t) => undoOp(ws, { kind: "task", ...t }))))
          .then((with_) => {
            const stayed = with_.filter((x) => x.status === "rejected").length;
            toast(created.kind === "invoice" || created.kind === "expense" ? "Removed" : stayed ? `Moved to trash. ${stayed === 1 ? "A task made with it has changed since and stays" : `${stayed} tasks made with it have changed since and stay`} in Tasks.` : "Moved to trash");
            then?.();
          })
          .catch((e: Error) => toast.error(`Couldn't undo: ${e.message}`));
      },
    },
    onDismiss: () => { if (shown === id) shown = undefined; },
    onAutoClose: () => { if (shown === id) shown = undefined; },
  });
  shown = id;
}
