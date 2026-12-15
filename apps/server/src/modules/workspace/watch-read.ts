import { createHash } from "node:crypto";
import type { WatchConfig } from "@dayline/contracts";
import { canonicalJson } from "../../core/idempotency.js";
import type { CountWatchRequest, McpApps } from "../../core/mcp-apps.js";
interface IntegrationsService {
  read(ws: string, slug: string, args: Record<string, unknown>, accountId?: string, count?: CountWatchRequest): Promise<{ data: unknown }>;
}

interface Snapshot {
  cursor?: string;
  seen?: string[];
  hash?: string;
  deadline?: string;
  replied?: boolean;
  event?: string;
  wallTime?: string;
}
export interface WatchRow {
  id: string; workspace_id: string; task_id: string | null; title: string; source: string;
  config: WatchConfig; revision: number; snapshot: Snapshot; next_check_at: string | null;
  last_error: string | null; last_checked_at: string | null; lease_id: string | null; state: string;
}
export type ReadResult = { snapshot: Snapshot; reason?: string; evidence?: unknown };
export type WatchRead = (w: WatchRow, count: CountWatchRequest) => Promise<ReadResult>;
const object = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const digest = (v: unknown) => createHash("sha256").update(canonicalJson(v)).digest("hex");
const address = (s: string) => (s.match(/<([^>]+)>/)?.[1] ?? s).trim().toLowerCase();

export function watchReader(apps: McpApps, integrations: IntegrationsService): WatchRead {
  return async (w, count) => {
    const c = w.config, snapshot = { ...w.snapshot };
    const ws = w.workspace_id;
    if (w.source === "mcp" && c.resourceUri) {
      if (!c.serverId || !c.fields?.length) throw new Error("Choose the resource fields to compare");
      const value = object(await apps.watchRead(ws, c.serverId, c, {}, count));
      if (!c.fields.every(k => Object.hasOwn(value, k))) throw new Error("A watched field is missing");
      const selected = Object.fromEntries(c.fields.map(k => [k, value[k]]));
      const hash = digest(selected), changed = !!snapshot.hash && snapshot.hash !== hash;
      return { snapshot: { ...snapshot, hash }, ...(changed ? { reason: "Watched fields changed", evidence: selected } : {}) };
    }
    const seen = new Set(snapshot.seen), pages = new Set<string>();
    const additions: { id: string; author: string; snippet: string }[] = [];
    let cursor = snapshot.cursor, page: string | undefined, retrying = false;
    do {
      const stepCount: CountWatchRequest = (kind) => {
        if (kind === "discovery") { count("discovery"); return; }
        if (page || kind === "pagination") { count("pagination"); return; }
        if (retrying || kind === "retry") { count("retry"); return; }
        count(kind ?? "read");
      };
      let result: unknown;
      if (w.source === "mcp" && c.serverId && c.tool) {
        result = await apps.watchRead(ws, c.serverId, c, { ...c.arguments, thread: c.subject, ...(cursor && { after: cursor }), ...(page && { page }) }, stepCount);
      } else if (w.source === "composio" && c.accountId && c.tool) {
        const query = c.tool === "GMAIL_FETCH_EMAILS";
        const args = { ...c.arguments, ...(query ? { query: c.subject } : { thread_id: c.subject }), ...(page && { page_token: page }) };
        result = (await integrations.read(ws, c.tool, args, c.accountId, stepCount)).data;
      } else throw new Error("Choose a connected account and read tool");
      const data = object(result);
      if (data.cursorExpired || data.cursor_expired) {
        if (!cursor) throw new Error("Couldn't rebuild the thread");
        cursor = undefined; page = undefined; pages.clear(); delete snapshot.cursor; retrying = true;
        continue;
      }
      retrying = false;
      const messages = data.messages ?? data.items ?? data.replies ?? object(data.thread).messages;
      if (!Array.isArray(messages)) throw new Error("Incomplete thread read");
      for (const item of messages) {
        const m = object(item);
        const id = String(m.id ?? m.messageId ?? m.message_id ?? "");
        if (!id) throw new Error("Missing message identifier");
        if (m.threadId && c.tool !== "GMAIL_FETCH_EMAILS" && m.threadId !== c.subject) continue;
        const key = digest([id, m.revision ?? m.version ?? ""]);
        if (seen.has(key)) continue;
        seen.add(key);
        const headers = object(m.payload).headers;
        const header = (name: string) => Array.isArray(headers) ? headers.find(h => String(h.name).toLowerCase() === name)?.value : undefined;
        const author = String(m.author ?? m.sender ?? m.from ?? header("from") ?? "");
        const labels = m.labelIds ?? m.labels;
        if (m.self || m.sent || m.automatic || m.autoReply || m.bounce ||
            (Array.isArray(labels) && (labels.includes("SENT") || labels.includes("DRAFT"))) ||
            c.aliases?.some(alias => address(alias) === address(author)) ||
            /mailer-daemon|postmaster@/i.test(author) || /^auto-/i.test(header("auto-submitted") ?? "") ||
            /^(out of office|automatic reply|undeliverable):/i.test(m.subject ?? header("subject") ?? "")) continue;
        additions.push({ id, author, snippet: String(m.snippet ?? m.preview ?? m.text ?? m.subject ?? "").slice(0, 500) });
      }
      page = String(data.nextPageToken ?? data.next_page_token ?? data.nextPage ?? "") || undefined;
      if ((data.hasMore || data.has_more || data.partial) && !page) throw new Error("Incomplete page");
      if (page && pages.has(page)) throw new Error("Repeated page token");
      if (page) pages.add(page);
      const next = data.nextCursor ?? data.cursor;
      if (next != null) snapshot.cursor = String(next);
    } while (page);
    snapshot.seen = [...seen];
    // Bind existing history once. An existing response in a specifically watched thread
    // still needs review before the first no-reply reminder can be drafted.
    if (additions.length && (w.last_checked_at || c.deadline && c.tool !== "GMAIL_FETCH_EMAILS")) {
      snapshot.replied = true;
      return { snapshot, reason: w.last_checked_at ? "New message" : "Check the existing thread before following up", evidence: additions };
    }
    return { snapshot };
  };
}
