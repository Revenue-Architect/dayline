import { AppError } from "../../core/errors.js";

/**
 * The slice of Composio's REST API (v3.1) Dayline uses (ADR-063): toolkits, Composio-managed auth configs, hosted
 * connect links, connected accounts, tools and execution. Arrays in a query are comma-separated, as Composio's own
 * client sends them. One owner per install, so the Composio user id is the workspace id.
 */
export const COMPOSIO_URL = "https://backend.composio.dev";

interface ComposioToolkit { slug: string; name: string; no_auth?: boolean; composio_managed_auth_schemes?: string[]; meta?: { description?: string } }
export interface ComposioAccount { id: string; status: string; alias: string | null; user_id: string; created_at: string; toolkit: { slug: string } }
export interface ComposioTool { slug: string; name: string; description: string; input_parameters: unknown; tags: string[]; toolkit: { slug: string; name?: string } }
interface ComposioResult { data: unknown; error: string | null; successful: boolean }

export class Composio {
  constructor(private apiKey: string, private base = COMPOSIO_URL) {}

  private async call<T>(method: "GET" | "POST" | "DELETE", path: string, opts: { query?: Record<string, string | number | undefined>; body?: unknown } = {}): Promise<T> {
    const url = new URL(`/api/v3.1${path}`, this.base);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: { "x-api-key": this.apiKey, ...(opts.body !== undefined ? { "content-type": "application/json" } : {}) },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      throw new AppError("INTEGRATION_UNAVAILABLE", `Composio isn't reachable: ${e instanceof Error ? e.message : String(e)}`);
    }
    const text = await res.text();
    const json = text ? (() => { try { return JSON.parse(text) as unknown; } catch { return null; } })() : null;
    if (!res.ok) {
      const m = (json as { error?: { message?: string } | string; message?: string } | null);
      const msg = (typeof m?.error === "object" ? m.error?.message : m?.error) ?? m?.message ?? `HTTP ${res.status}`;
      if (res.status === 401 || res.status === 403) throw new AppError("INTEGRATION_UNAVAILABLE", `Composio refused the API key: ${msg}`);
      if (res.status === 404) throw new AppError("NOT_FOUND", `Composio: ${msg}`);
      throw new AppError(res.status < 500 ? "VALIDATION" : "INTEGRATION_UNAVAILABLE", `Composio: ${msg}`);
    }
    return json as T;
  }

  toolkits(search: string | undefined, limit = 24) {
    return this.call<{ items: ComposioToolkit[] }>("GET", "/toolkits", { query: { search, limit, sort_by: "usage", managed_by: "composio" } });
  }

  /** The toolkit's Composio-managed auth config, created on first connect, so the owner registers no OAuth app. */
  async authConfig(toolkit: string): Promise<string> {
    const found = await this.call<{ items: { id: string; status: string }[] }>("GET", "/auth_configs", { query: { toolkit_slug: toolkit, is_composio_managed: "true" } });
    const live = found.items.find((a) => a.status === "ENABLED");
    if (live) return live.id;
    const made = await this.call<{ auth_config: { id: string } }>("POST", "/auth_configs", { body: { toolkit: { slug: toolkit }, auth_config: { type: "use_composio_managed_auth" } } });
    return made.auth_config.id;
  }

  link(authConfigId: string, userId: string, callbackUrl: string) {
    return this.call<{ redirect_url: string; connected_account_id: string }>("POST", "/connected_accounts/link", { body: { auth_config_id: authConfigId, user_id: userId, callback_url: callbackUrl } });
  }

  accounts(userId: string) {
    return this.call<{ items: ComposioAccount[] }>("GET", "/connected_accounts", { query: { user_ids: userId, limit: 100 } });
  }

  deleteAccount(id: string) { return this.call<unknown>("DELETE", `/connected_accounts/${encodeURIComponent(id)}`); }

  tools(toolkit: string, query: string | undefined, limit = 20) {
    return this.call<{ items: ComposioTool[] }>("GET", "/tools", { query: { toolkit_slug: toolkit, query, important: query ? undefined : "true", limit } });
  }

  tool(slug: string) { return this.call<ComposioTool>("GET", `/tools/${encodeURIComponent(slug)}`); }

  execute(slug: string, userId: string, accountId: string, args: Record<string, unknown>) {
    return this.call<ComposioResult>("POST", `/tools/execute/${encodeURIComponent(slug)}`, { body: { user_id: userId, connected_account_id: accountId, arguments: args } });
  }
}
