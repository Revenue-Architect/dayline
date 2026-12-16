import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ResourceUpdatedNotificationSchema, ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { log } from "./log.js";

/** `live`: subscribed and the event stream is open. `fallback`: disconnected, watches poll until it is back. */
export type SubscriptionState = "connecting" | "live" | "fallback" | "unsupported";

export interface SubscriptionHooks {
  /** A subscribed resource changed. A hint only: the watch rereads before anything happens. */
  updated(ws: string, serverId: string, uri: string): void;
  /** The connection dropped: polling takes over until it is back. */
  degraded(ws: string, serverId: string): void;
  /** Live (again): read once to catch anything missed while not subscribed, including across a Dayline restart. */
  reconnected(ws: string, serverId: string): void;
  toolsChanged(ws: string, serverId: string): void;
}

export type Endpoint = (ws: string, serverId: string) => Promise<{ url: string; token: string | null }>;

interface Conn {
  ws: string;
  serverId: string;
  /** What the watches want. */
  uris: Set<string>;
  /** What the server has acknowledged on the current connection. */
  subscribed: Set<string>;
  state: SubscriptionState;
  client?: Client;
  transport?: StreamableHTTPClientTransport;
  attempt: number;
  timer?: NodeJS.Timeout;
  stopped: boolean;
}

const key = (ws: string, serverId: string) => ws + "\u0000" + serverId;

/**
 * Retained MCP connections for watches on subscribable resources (`resources/subscribe`). One connection per
 * server, opened only while a watch needs it, and closed when the last one stops. A server that does not offer
 * subscriptions with a GET event stream is marked unsupported and its watches keep polling.
 */
export class McpSubscriptions {
  private conns = new Map<string, Conn>();

  constructor(private endpoint: Endpoint, private hooks: SubscriptionHooks,
    private backoff = (attempt: number) => Math.min(60_000, 1000 * 2 ** attempt)) {}

  state(ws: string, serverId: string): SubscriptionState | undefined {
    return this.conns.get(key(ws, serverId))?.state;
  }

  /** True only while this resource is subscribed on a live connection: then its watch can stop polling. */
  covers(ws: string, serverId: string, uri: string) {
    const conn = this.conns.get(key(ws, serverId));
    return conn?.state === "live" && conn.subscribed.has(uri);
  }

  /** Bring the open subscriptions in line with what the active watches need: server id to resource URIs. */
  async sync(ws: string, wanted: Map<string, Set<string>>) {
    for (const conn of [...this.conns.values()]) {
      if (conn.ws === ws && !wanted.get(conn.serverId)?.size) await this.release(conn);
    }
    for (const [serverId, uris] of wanted) {
      if (!uris.size) continue;
      const k = key(ws, serverId);
      let conn = this.conns.get(k);
      if (!conn) {
        conn = { ws, serverId, uris: new Set(uris), subscribed: new Set(), state: "connecting", attempt: 0, stopped: false };
        this.conns.set(k, conn);
        await this.open(conn);
        continue;
      }
      const added = [...uris].filter((u) => !conn!.uris.has(u)), removed = [...conn.uris].filter((u) => !uris.has(u));
      conn.uris = new Set(uris);
      if (conn.state !== "live" || !conn.client) continue;
      try {
        for (const uri of removed) { conn.subscribed.delete(uri); await conn.client.unsubscribeResource({ uri }); }
        for (const uri of added) { await conn.client.subscribeResource({ uri }); conn.subscribed.add(uri); }
      } catch { this.drop(conn); }
    }
  }

  async closeAll() {
    for (const conn of [...this.conns.values()]) await this.release(conn);
  }

  private async release(conn: Conn) {
    conn.stopped = true;
    clearTimeout(conn.timer);
    this.conns.delete(key(conn.ws, conn.serverId));
    await this.disconnect(conn);
  }

  private async disconnect(conn: Conn) {
    const { client, transport } = conn;
    conn.client = undefined; conn.transport = undefined;
    if (!client) return;
    await transport?.terminateSession().catch(() => {});
    await client.close().catch(() => {});
  }

  /** The connection is gone or broken: poll meanwhile and try a fresh one after a pause. */
  private drop(conn: Conn) {
    if (conn.stopped || conn.state === "unsupported") return;
    // Also on a first connection that fails: a watch saved while live has no next check of its own.
    if (conn.state !== "fallback") { conn.state = "fallback"; this.hooks.degraded(conn.ws, conn.serverId); }
    if (conn.timer) return;
    void this.disconnect(conn);
    conn.timer = setTimeout(() => { conn.timer = undefined; void this.open(conn); }, this.backoff(conn.attempt++));
  }

  private async open(conn: Conn) {
    if (conn.stopped) return;
    // The SDK opens the GET event stream itself after initialize, and treats a 405 as "no stream" without saying so.
    // Watching the GET responses tells a server with a stream from one without, and when the stream ends.
    let firstGet: (ok: boolean) => void = () => {};
    const gotStream = new Promise<boolean>((ok) => { firstGet = ok; });
    const watchFetch: typeof fetch = async (input, init) => {
      const get = (init?.method ?? "GET") === "GET";
      let res: Response;
      try { res = await fetch(input, init); }
      catch (e) { if (get) { firstGet(false); this.lost(conn, transport); } throw e; }
      if (!get) return res;
      const stream = res.ok && (res.headers.get("content-type") ?? "").includes("text/event-stream") && !!res.body;
      firstGet(stream);
      if (!stream) { if (res.status !== 405) this.lost(conn, transport); return res; }
      // The stream ending, cleanly or not, ends this connection; a fresh one reconciles what was missed.
      const body = res.body!.pipeThrough(new TransformStream({ flush: () => this.lost(conn, transport) }));
      return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
    };
    let transport: StreamableHTTPClientTransport | undefined;
    try {
      const { url, token } = await this.endpoint(conn.ws, conn.serverId);
      transport = new StreamableHTTPClientTransport(new URL(url), {
        fetch: watchFetch,
        ...(token ? { requestInit: { headers: { authorization: `Bearer ${token}` } } } : {}),
      });
      const client = new Client({ name: "dayline", version: "0.1.0" });
      client.setNotificationHandler(ResourceUpdatedNotificationSchema, (n) => {
        if (conn.uris.has(n.params.uri)) this.hooks.updated(conn.ws, conn.serverId, n.params.uri);
      });
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => this.hooks.toolsChanged(conn.ws, conn.serverId));
      transport.onerror = () => this.lost(conn, transport);
      conn.client = client; conn.transport = transport;
      await client.connect(transport);
      const offered = client.getServerCapabilities()?.resources?.subscribe === true;
      const stream = offered && await Promise.race([gotStream, new Promise<boolean>((ok) => setTimeout(() => ok(false), 5000))]);
      if (!stream) {
        conn.state = "unsupported";
        this.hooks.degraded(conn.ws, conn.serverId);
        await this.disconnect(conn);
        return;
      }
      conn.subscribed = new Set();
      // sync() may add a URI meanwhile: keep going until every wanted one is acknowledged.
      for (let uri = [...conn.uris].find((u) => !conn.subscribed.has(u)); uri; uri = [...conn.uris].find((u) => !conn.subscribed.has(u))) {
        await client.subscribeResource({ uri });
        conn.subscribed.add(uri);
      }
      if (conn.stopped) { await this.disconnect(conn); return; }
      this.back(conn);
    } catch (e) {
      log.warn("mcp subscription unavailable; watches poll meanwhile", { serverId: conn.serverId, err: e instanceof Error ? e.message : String(e) });
      if (!transport || conn.transport === transport) this.drop(conn);
    }
  }

  /** Only the current connection counts: errors from one already replaced or closed are ignored. */
  private lost(conn: Conn, transport: StreamableHTTPClientTransport | undefined) {
    if (transport && conn.transport === transport) this.drop(conn);
  }

  private back(conn: Conn) {
    conn.state = "live"; conn.attempt = 0;
    this.hooks.reconnected(conn.ws, conn.serverId);
  }
}
