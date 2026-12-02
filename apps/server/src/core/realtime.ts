import type { StreamEvent } from "@dayline/contracts";

interface Buffered { id: number; at: number; ev: StreamEvent }
type Sub = (id: number, ev: StreamEvent) => void;

/**
 * In-memory fan-out with a 2-minute replay buffer (spec §4). Event ids start at this process's start
 * time in microseconds, so ids from an earlier process are always lower than any id this one issues
 * and are recognised after a restart, even once the new process has issued as many events.
 */
export class RealtimeHub {
  private readonly start: number;
  private seq: number;
  constructor(start = Date.now() * 1000) { this.start = start; this.seq = start; }
  private buf: Buffered[] = [];
  private subs = new Map<string, Set<Sub>>();

  publish(ev: StreamEvent) {
    const id = ++this.seq;
    const now = Date.now();
    this.buf.push({ id, at: now, ev });
    while (this.buf.length && now - this.buf[0]!.at > 120_000) this.buf.shift();
    for (const s of this.subs.get(ev.workspaceId) ?? []) s(id, ev);
  }

  /** Returns events after `lastId` for these workspaces, or null when the buffer no longer covers it. */
  replay(workspaces: string[], lastId: number): { id: number; ev: StreamEvent }[] | null {
    // A browser whose id this process never issued was talking to an earlier process (a restart):
    // its missed events are gone, so tell it to refetch (stream.reset).
    if (lastId > this.seq || lastId < this.start) return null;
    if (lastId === this.seq) return [];
    const first = this.buf[0];
    if (!first || first.id > lastId + 1) return null;
    return this.buf.filter((b) => b.id > lastId && workspaces.includes(b.ev.workspaceId)).map((b) => ({ id: b.id, ev: b.ev }));
  }

  subscribe(workspaces: string[], s: Sub): () => void {
    for (const w of workspaces) { if (!this.subs.has(w)) this.subs.set(w, new Set()); this.subs.get(w)!.add(s); }
    return () => { for (const w of workspaces) this.subs.get(w)?.delete(s); };
  }
  get lastId() { return this.seq; }
}
