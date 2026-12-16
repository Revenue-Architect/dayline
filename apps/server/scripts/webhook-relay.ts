/**
 * Webhook relay: verifies a provider's signed callback and forwards it to Dayline's generic
 * watch receiver (`POST /api/watch-events/{workspace}/{watch}`, body `{ id, subject, event }`).
 *
 * CLI:
 *   npx tsx scripts/webhook-relay.ts --config <routes.json> [--port 8787] [--host 127.0.0.1]
 *
 * Routes file:
 *   { "routes": [ { "path": "/agentmail", "provider": "agentmail", "secretEnv": "AGENTMAIL_WEBHOOK_SECRET",
 *       "match": { "inboxId": "...", "threadId": "..." },
 *       "target": { "url": "<Dayline callback URL>", "tokenEnv": "DAYLINE_WATCH_TOKEN" },
 *       "subject": "thread_id" } ] }
 *
 * Secrets and tokens are read from the named environment variables. Nothing here logs headers or bodies.
 * A provider is one mapping function: it verifies the request and returns the delivery to forward.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export interface RelayRoute {
  path: string;
  provider: "agentmail";
  secretEnv: string;
  match?: { inboxId?: string; threadId?: string };
  target: { url: string; tokenEnv: string };
  /** "thread_id" takes the provider's thread id; anything else is sent as a literal subject. */
  subject: string;
}

export interface RelayDelivery { id: string; subject: string; event: string }

/** `invalid` rejects the request (400, the provider may retry); `ignore` acknowledges without forwarding (204). */
export type MapResult = { kind: "forward"; delivery: RelayDelivery } | { kind: "ignore" } | { kind: "invalid"; reason: string };

type Headers = Record<string, string | string[] | undefined>;

const TOLERANCE_SECONDS = 5 * 60;

function header(h: Headers, name: string) {
  const v = h[name];
  return Array.isArray(v) ? v[0] : v;
}

/** Svix signatures, as AgentMail sends them: HMAC-SHA256 over `${id}.${timestamp}.${body}` with the base64 key after `whsec_`. */
export function verifySvix(secret: string, headers: Headers, rawBody: string, nowSeconds = Math.floor(Date.now() / 1000)): string | null {
  const id = header(headers, "svix-id"), timestamp = header(headers, "svix-timestamp"), signature = header(headers, "svix-signature");
  if (!id || !timestamp || !signature) return "missing signature headers";
  const ts = Number(timestamp);
  if (!Number.isInteger(ts) || Math.abs(nowSeconds - ts) > TOLERANCE_SECONDS) return "timestamp outside tolerance";
  const key = Buffer.from(secret.startsWith("whsec_") ? secret.slice(6) : secret, "base64");
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${rawBody}`).digest();
  for (const part of signature.split(" ")) {
    const [version, value] = part.split(",", 2);
    if (version !== "v1" || !value) continue;
    const given = Buffer.from(value, "base64");
    if (given.length === expected.length && timingSafeEqual(given, expected)) return null;
  }
  return "signature mismatch";
}

/** AgentMail: forward `message.received` for the matching inbox or thread; acknowledge everything else. */
export function mapAgentMailEvent(route: RelayRoute, secret: string, headers: Headers, rawBody: string, nowSeconds?: number): MapResult {
  const bad = verifySvix(secret, headers, rawBody, nowSeconds);
  if (bad) return { kind: "invalid", reason: bad };
  let payload: { event_type?: unknown; message?: { inbox_id?: unknown; thread_id?: unknown } };
  try { payload = JSON.parse(rawBody); } catch { return { kind: "invalid", reason: "body is not JSON" }; }
  if (payload.event_type !== "message.received") return { kind: "ignore" };
  const inboxId = payload.message?.inbox_id, threadId = payload.message?.thread_id;
  if (route.match?.inboxId && inboxId !== route.match.inboxId) return { kind: "ignore" };
  if (route.match?.threadId && threadId !== route.match.threadId) return { kind: "ignore" };
  const subject = route.subject === "thread_id" ? threadId : route.subject;
  if (typeof subject !== "string" || !subject) return { kind: "ignore" };
  return { kind: "forward", delivery: { id: header(headers, "svix-id")!, subject, event: "message.received" } };
}

const PROVIDERS = { agentmail: mapAgentMailEvent } satisfies Record<RelayRoute["provider"], typeof mapAgentMailEvent>;

export interface RelayOptions { routes: RelayRoute[]; port: number; host?: string; env?: NodeJS.ProcessEnv; fetch?: typeof fetch }

export interface RunningRelay { url: string; port: number; close: () => Promise<void> }

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export async function startWebhookRelay(options: RelayOptions): Promise<RunningRelay> {
  const env = options.env ?? process.env, doFetch = options.fetch ?? fetch;
  const byPath = new Map(options.routes.map((r) => [r.path, r]));
  const server: Server = createServer(async (req, res) => {
    const send = (status: number, body?: unknown) => {
      if (body === undefined) { res.writeHead(status).end(); return; }
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    };
    try {
      const route = byPath.get((req.url ?? "").split("?")[0]!);
      if (!route) return send(404, { error: "Unknown path" });
      if (req.method !== "POST") return send(405, { error: "POST only" });
      const secret = env[route.secretEnv], token = env[route.target.tokenEnv];
      if (!secret || !token) return send(500, { error: "Relay is missing its secret or token" });
      const mapped = PROVIDERS[route.provider](route, secret, req.headers, await readBody(req));
      if (mapped.kind === "invalid") return send(400, { error: "Invalid webhook: " + mapped.reason });
      if (mapped.kind === "ignore") return send(204);
      let upstream: Response;
      try {
        upstream = await doFetch(route.target.url, {
          method: "POST",
          headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          body: JSON.stringify(mapped.delivery),
        });
      } catch {
        return send(502, { error: "Dayline is unreachable" });
      }
      const text = await upstream.text();
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" }).end(text);
    } catch {
      send(500, { error: "Relay error" });
    }
  });
  await new Promise<void>((ok, fail) => { server.once("error", fail); server.listen(options.port, options.host ?? "127.0.0.1", ok); });
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://${options.host ?? "127.0.0.1"}:${port}`,
    port,
    close: () => new Promise<void>((ok) => server.close(() => ok())),
  };
}

function arg(name: string) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const isMain = Boolean(process.argv[1]) && pathToFileURL(resolve(process.argv[1]!)).href === import.meta.url;

if (isMain) {
  const config = arg("--config");
  if (!config) {
    console.error("usage: webhook-relay.ts --config <routes.json> [--port 8787] [--host 127.0.0.1]");
    process.exit(2);
  }
  const { routes } = JSON.parse(await readFile(config, "utf8")) as { routes: RelayRoute[] };
  const relay = await startWebhookRelay({ routes, port: Number(arg("--port") ?? 8787), host: arg("--host") });
  console.log(`webhook relay listening on ${relay.url} for ${routes.map((r) => r.path).join(", ")}`);
}
