/**
 * Unsaved edits that are open somewhere (a note editor, a task card). Any way of leaving them, whether a link,
 * Back, Trash or a filter that hides the row, asks through here (Haiku QA round 2; Codex review).
 *
 * An editor is in the set while it is dirty and mounted; it leaves on save or unmount. A yes covers the one exit
 * it was asked for, which may pass two guards (a row's open, then another row's router blocker), so a second ask
 * within a moment is answered by the first. It never forgets an editor that stays open with its edits.
 */
const open = new Set<string>();
let yesAt = -Infinity;
const SAME_EXIT_MS = 1000;

export function setDraft(key: string, dirty: boolean) {
  if (dirty) open.add(key);
  else open.delete(key);
}
export const hasDraft = (key: string) => open.has(key);

/** True when nothing unsaved would be lost, or the person agrees to lose it. */
export function confirmDiscard(): boolean {
  if (open.size === 0) return true;
  if (performance.now() - yesAt < SAME_EXIT_MS) return true;
  if (!window.confirm("Leave without saving? Your unsaved changes will be lost.")) return false;
  yesAt = performance.now();
  return true;
}
