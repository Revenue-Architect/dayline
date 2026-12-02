import { useCallback, useState } from "react";
import { PREF, readPref, writePref } from "./prefs";

/**
 * The rail's order, per browser (founder, 2026-11-30: "let the navbar tabs be draggable to easily reposition them
 * however we want"; Today and Inbox can't be moved). The pinned places keep their own slots; every other place can
 * move around them. Places added later (a module turned on) take their default spot; places no longer shown are left out.
 */
const PINNED = ["today", "inbox"];
const pinned = (id: string) => PINNED.includes(id);

/** Put the pinned places back into their default slots in `movable`. */
function withPinned<T extends { id: string }>(places: T[], movable: T[]): T[] {
  const out = [...movable];
  places.forEach((p, i) => { if (pinned(p.id)) out.splice(Math.min(i, out.length), 0, p); });
  return out;
}

function orderPlaces<T extends { id: string }>(places: T[], saved: string[] | null): T[] {
  const byId = new Map(places.map((p) => [p.id, p]));
  const movable = places.filter((p) => !pinned(p.id));
  const known = (saved ?? []).filter((id) => !pinned(id) && byId.has(id));
  // Saved ones in their saved order, each new one inserted after the place before it in the default order.
  const out: T[] = known.map((id) => byId.get(id)!);
  movable.forEach((p, i) => {
    if (known.includes(p.id)) return;
    const prev = movable.slice(0, i).reverse().find((q) => out.includes(q));
    out.splice(prev ? out.indexOf(prev) + 1 : 0, 0, p);
  });
  return withPinned(places, out);
}

/**
 * The shown order after moving `id` to slot `to` (slots count the pinned places), with the pinned places back in their
 * own slots. A drop on a pinned slot lands on the nearest movable slot.
 */
export function movedIds(ids: string[], id: string, to: number): string[] {
  if (pinned(id) || !ids.includes(id)) return ids;
  const rest = ids.filter((x) => !pinned(x) && x !== id);
  // Where it lands among the movable places: after every movable place up to and including slot `to` when it moves
  // down, before the one at `to` when it moves up.
  const from = ids.indexOf(id);
  const upTo = to > from ? to + 1 : to;
  const target = Math.max(0, Math.min(rest.length, ids.slice(0, Math.max(0, upTo)).filter((x) => !pinned(x) && x !== id).length));
  rest.splice(target, 0, id);
  const out = [...rest];
  ids.forEach((x, i) => { if (pinned(x)) out.splice(Math.min(i, out.length), 0, x); });
  return out;
}

const read = (): string[] | null => {
  try { const v = JSON.parse(readPref(PREF.railOrder) ?? "null"); return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : null; } catch { return null; }
};

export function useRailOrder<T extends { id: string }>(places: T[]) {
  const [saved, setSaved] = useState<string[] | null>(read);
  const ordered = orderPlaces(places, saved);
  /** Move a place to a slot in the shown order; Today and Inbox stay where they are. */
  const move = useCallback((id: string, to: number) => {
    const next = movedIds(orderPlaces(places, saved).map((p) => p.id), id, to).filter((x) => !pinned(x));
    setSaved(next);
    writePref(PREF.railOrder, JSON.stringify(next));
  }, [places, saved]);
  return { ordered, move, isPinned: pinned };
}
