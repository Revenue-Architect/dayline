import { randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { McpAppTool } from "@dayline/contracts";
import type { Db } from "../db/pool.js";
import type { SecretBox } from "./secrets.js";
import { AppError } from "./errors.js";
import { newId } from "./ids.js";
import type { McpSubscriptions } from "./mcp-subscriptions.js";

/**
 * Dayline as an MCP Apps host (ADR-042): MCP servers a person added in Settings, whose `ui://` widgets a
 * card, chat block or dashboard can show. Dayline is the MCP client; the widget runs in a sandboxed iframe
 * served from a one-time frame address with a CSP built from what the widget declares, and its tool
 * calls are proxied to that server only.
 */
export type WatchRequestKind = "discovery" | "pagination" | "read" | "retry" | "final_check";
export type CountWatchRequest = (kind?: WatchRequestKind) => void;
export interface McpAppServer { id: string; label: string; url: string; createdAt: string; hasToken: boolean }
interface Csp { connectDomains?: string[]; resourceDomains?: string[]; frameDomains?: string[] }
interface Row { id: string; label: string; url: string; secret_ref: string | null; created_at: string }

const SECRET_KIND = "mcp_app_server";
const FRAME_TTL_MS = 60_000;
const uiUri = (meta: unknown): string | null => {
  const m = meta as { ui?: { resourceUri?: unknown }; "ui/resourceUri"?: unknown } | undefined;
  const u = m?.ui?.resourceUri ?? m?.["ui/resourceUri"];
  return typeof u === "string" && u.startsWith("ui://") ? u : null;
};
/** An origin a CSP may name: http(s) scheme and host only, nothing that would widen the policy. */
const origins = (list: unknown) => (Array.isArray(list) ? list : []).filter((d): d is string => typeof d === "string" && /^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(d));

/** A stateful server keeps a session until told it is over; closing the client alone leaves it open. */
async function end(client: Client) {
  await (client.transport as StreamableHTTPClientTransport | undefined)?.terminateSession().catch(() => {});
  await client.close().catch(() => {});
}

export class McpApps {
  /** One-time frame tickets: the widget page is fetched once, within a minute, by the iframe. */
  private frames = new Map<string, { html: string; csp: string; at: number }>();
  constructor(private db: Db, private secrets: SecretBox) {}

  private toServer(r: Row): McpAppServer { return { id: r.id, label: r.label, url: r.url, createdAt: r.created_at, hasToken: !!r.secret_ref }; }
  /** By id, or by label (what a generated block names). */
  private async row(ws: string, id: string): Promise<Row> {
    const r = (await this.db.query<Row>("select * from mcp_app_servers where workspace_id=$1 and (id=$2 or label=$2) order by created_at limit 1", [ws, id])).rows[0];
    if (!r) throw new AppError("NOT_FOUND", `no MCP app server ${id}`);
    return r;
  }

  async list(ws: string): Promise<McpAppServer[]> {
    return (await this.db.query<Row>("select * from mcp_app_servers where workspace_id=$1 order by created_at", [ws])).rows.map((r) => this.toServer(r));
  }

  /** Connects once before saving, so a wrong address or token is said now, not when a widget opens. */
  async add(ws: string, actor: string, input: { label: string; url: string; token?: string }): Promise<McpAppServer> {
    let url: URL;
    try { url = new URL(input.url); } catch { throw new AppError("VALIDATION", "url must be an http(s) address"); }
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new AppError("VALIDATION", "url must be an http(s) address");
    const label = input.label.trim();
    if (!label || label.length > 60) throw new AppError("VALIDATION", "label must be 1 to 60 characters");
    if ((await this.db.query("select 1 from mcp_app_servers where workspace_id=$1 and lower(label)=lower($2)", [ws, label])).rows.length)
      throw new AppError("VALIDATION", `there is already a server named ${label}; widgets find servers by name`);
    const client = await this.connect(url.href, input.token);
    await client.listTools().finally(() => void end(client));
    const secretRef = input.token ? await this.secrets.put(this.db, ws, SECRET_KIND, { token: input.token }) : null;
    const r = await this.db.query<Row>("insert into mcp_app_servers(workspace_id,id,label,url,secret_ref,created_by) values ($1,$2,$3,$4,$5,$6) returning *",
      [ws, newId("mas"), label, url.href, secretRef, actor]);
    return this.toServer(r.rows[0]!);
  }

  async remove(ws: string, id: string): Promise<void> {
    const r = await this.row(ws, id);
    await this.db.query("delete from mcp_app_servers where workspace_id=$1 and id=$2", [ws, r.id]);
    if (r.secret_ref) await this.db.query("delete from secrets where workspace_id=$1 and id=$2", [ws, r.secret_ref]);
  }

  private async connect(url: string, token?: string | null): Promise<Client> {
    const transport = new StreamableHTTPClientTransport(new URL(url), token ? { requestInit: { headers: { authorization: `Bearer ${token}` } } } : undefined);
    const client = new Client({ name: "dayline", version: "0.1.0" });
    try { await client.connect(transport); }
    catch (e) { throw new AppError("VALIDATION", `couldn't reach that MCP server: ${e instanceof Error ? e.message : String(e)}`); }
    return client;
  }
  private async with<T>(ws: string, id: string, fn: (c: Client, r: Row) => Promise<T>): Promise<T> {
    const r = await this.row(ws, id);
    const token = r.secret_ref ? (await this.secrets.get<{ token: string }>(this.db, ws, r.secret_ref)).token : null;
    const client = await this.connect(r.url, token);
    try { return await fn(client, r); } finally { void end(client); }
  }

  /** Where a retained subscription connects (core/mcp-subscriptions). */
  async endpoint(ws: string, id: string): Promise<{ url: string; token: string | null }> {
    const r = await this.row(ws, id);
    const token = r.secret_ref ? (await this.secrets.get<{ token: string }>(this.db, ws, r.secret_ref)).token : null;
    return { url: r.url, token };
  }

  /** Set by the host when retained subscriptions run (main.ts). */
  subscriptions?: McpSubscriptions;
  subscription(ws: string, id: string, uri: string): "live" | "fallback" | undefined {
    const state = this.subscriptions?.state(ws, id);
    if (state === "fallback") return "fallback";
    return this.subscriptions?.covers(ws, id, uri) ? "live" : undefined;
  }

  /** The server said its tools changed: the next read lists them again. */
  invalidateCatalog(ws: string, id: string) { this.catalogs.delete(ws + "/" + id); }

  private catalogs = new Map<string, { at: number; names: string[] }>();

  private async catalog(client: Client, key: string, count: CountWatchRequest) {
    const cached = this.catalogs.get(key);
    if (cached && Date.now() - cached.at < 15 * 60_000) return cached.names;
    const names: string[] = [], seen = new Set<string>();
    let cursor: string | undefined;
    do {
      count(cursor ? "pagination" : "discovery");
      const page = await client.listTools({cursor});
      for (const t of page.tools) {
        if (t.annotations?.readOnlyHint && t.inputSchema.properties?.thread) names.push(t.name);
      }
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error("Repeated catalog page");
      if (cursor) seen.add(cursor);
    } while (cursor);
    this.catalogs.set(key,{at:Date.now(),names});
    return names;
  }

  watchTools(ws:string, id:string) {
    return this.with(ws,id,client=>this.catalog(client, ws+"/"+id, ()=>{}));
  }

  /** Data reads have their own catalog, independent of widget rendering. */
  async watchRead(ws: string, id: string, cfg: { tool?: string; resourceUri?: string }, args: Record<string, unknown>, count: CountWatchRequest) {
    return this.with(ws, id, async client => {
      if (cfg.resourceUri) {
        count("read");
        const r = await client.readResource({ uri: cfg.resourceUri });
        const part = r.contents[0];
        if (!part || !("text" in part)) throw new Error("The resource has no structured data");
        return JSON.parse(part.text) as unknown;
      }
      const key = ws+"/"+id;
      const names = await this.catalog(client, key, count);
      if (!cfg.tool || !names.includes(cfg.tool)) {
        this.catalogs.delete(key);
        throw new Error("This check needs a read-only thread tool");
      }
      count(args.page ? "pagination" : "read");
      const r = await client.callTool({ name: cfg.tool, arguments: args });
      if (r.isError) {
        this.catalogs.delete(key);
        throw new Error("The thread read failed");
      }
      if (r.structuredContent) return r.structuredContent;
      const first = Array.isArray(r.content) ? r.content[0] : undefined;
      if (first?.type === "text") return JSON.parse(first.text) as unknown;
      throw new Error("The thread result was incomplete");
    });
  }

  /** The server's tools that come with a widget. */
  tools(ws: string, id: string): Promise<McpAppTool[]> {
    return this.with(ws, id, async (c) => (await c.listTools()).tools.flatMap((t) => {
      const u = uiUri(t._meta);
      return u ? [{ name: t.name, description: t.description ?? null, resourceUri: u }] : [];
    }));
  }

  call(ws: string, id: string, name: string, args: Record<string, unknown>) {
    return this.with(ws, id, (c) => c.callTool({ name, arguments: args }));
  }

  /** Reads the widget page and keeps it behind a one-time frame ticket, with its CSP. */
  async frame(ws: string, id: string, uri: string): Promise<{ ticket: string }> {
    if (!uri.startsWith("ui://")) throw new AppError("VALIDATION", "a widget is a ui:// resource");
    const page = await this.with(ws, id, async (c) => {
      const content = (await c.readResource({ uri })).contents[0] as { text?: string; blob?: string; _meta?: { ui?: { csp?: Csp } } } | undefined;
      if (!content) throw new AppError("NOT_FOUND", `${uri} is empty`);
      const html = content.text ?? (content.blob ? Buffer.from(content.blob, "base64").toString("utf8") : "");
      const declared = content._meta?.ui?.csp ?? {};
      const res = origins(declared.resourceDomains).join(" ");
      const con = origins(declared.connectDomains).join(" ");
      const fr = origins(declared.frameDomains).join(" ");
      const csp = [
        "default-src 'none'",
        `script-src 'unsafe-inline' ${res}`.trim(),
        `style-src 'unsafe-inline' ${res}`.trim(),
        `img-src data: blob: ${res}`.trim(),
        `font-src data: ${res}`.trim(),
        `media-src ${res || "'none'"}`,
        `connect-src ${con || "'none'"}`,
        `frame-src ${fr || "'none'"}`,
        "form-action 'none'",
        "base-uri 'none'",
        "frame-ancestors 'self'",
        // Even if the iframe attribute were lost, the page stays an opaque origin with scripts only.
        "sandbox allow-scripts",
      ].join("; ");
      return { html, csp };
    });
    const now = Date.now();
    for (const [k, v] of this.frames) if (now - v.at > FRAME_TTL_MS) this.frames.delete(k);
    const ticket = randomBytes(24).toString("base64url");
    this.frames.set(ticket, { ...page, at: now });
    return { ticket };
  }

  takeFrame(ticket: string): { html: string; csp: string } | null {
    const f = this.frames.get(ticket);
    this.frames.delete(ticket);
    return f && Date.now() - f.at <= FRAME_TTL_MS ? { html: f.html, csp: f.csp } : null;
  }
}
