/**
 * OpenAI-compatible pass-through recorder for measuring real per-turn token usage.
 *
 * Forwards requests (method, path under /v1 relative to upstream, headers including
 * Authorization, and body) unchanged, streams responses (including SSE) back unchanged,
 * and appends one usage-only JSONL record per request without ever logging headers or bodies.
 *
 * CLI:
 *   npx tsx scripts/model-recorder.ts --upstream <base url, e.g. https://api.example.com/v1> --port <n> --log <file.jsonl>
 */
import { appendFile, mkdir } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server } from "node:http";
import { request as httpsRequest } from "node:https";
import { dirname, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";

export interface RecordedUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

export interface RecordedModelCall {
  ts: string;
  method: string;
  path: string;
  model: string | null;
  status: number;
  durationMs: number;
  stream: boolean;
  usage: RecordedUsage | null;
}

export interface ModelRecorderOptions {
  upstream: string;
  port: number;
  logPath: string;
  host?: string;
}

export interface RunningModelRecorder {
  url: string;
  port: number;
  close: () => Promise<void>;
}

const HOP_BY_HOP_REQ = new Set(["host", "connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-connection"]);

export function resolveUpstreamUrl(upstreamBase: string, incomingUrl: string): URL {
  const base = new URL(upstreamBase);
  const basePath = base.pathname.replace(/\/+$/, "");
  const qIndex = incomingUrl.indexOf("?");
  const rawPath = qIndex >= 0 ? incomingUrl.slice(0, qIndex) : incomingUrl;
  const search = qIndex >= 0 ? incomingUrl.slice(qIndex) : "";
  let relPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  if (basePath.endsWith("/v1") && (relPath === "/v1" || relPath.startsWith("/v1/"))) {
    relPath = relPath.slice(3) || "/";
  }
  const joinedPath = `${basePath}${relPath === "/" && basePath ? "" : relPath}` || "/";
  return new URL(`${base.origin}${joinedPath}${search}`);
}

function parseUsageObject(u: unknown): RecordedUsage | null {
  if (!u || typeof u !== "object" || Array.isArray(u)) return null;
  const rec = u as Record<string, unknown>;
  // OpenAI prompt_tokens and input_tokens include cached_tokens; split into uncached + cached so each category is priced once.
  if (typeof rec.prompt_tokens === "number" && typeof rec.completion_tokens === "number") {
    const details = rec.prompt_tokens_details as Record<string, unknown> | undefined;
    const cached = typeof details?.cached_tokens === "number" ? details.cached_tokens : 0;
    return {
      inputTokens: Math.max(0, rec.prompt_tokens - cached),
      cachedInputTokens: cached,
      outputTokens: rec.completion_tokens,
    };
  }
  if (typeof rec.input_tokens === "number" && typeof rec.output_tokens === "number") {
    const details = rec.input_tokens_details as Record<string, unknown> | undefined;
    const cached = typeof details?.cached_tokens === "number" ? details.cached_tokens : 0;
    return {
      inputTokens: Math.max(0, rec.input_tokens - cached),
      cachedInputTokens: cached,
      outputTokens: rec.output_tokens,
    };
  }
  return null;
}

export function extractUsageFromPayload(payload: unknown): { model: string | null; usage: RecordedUsage | null } {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { model: null, usage: null };
  }
  const obj = payload as Record<string, unknown>;
  const nested =
    obj.response && typeof obj.response === "object" && !Array.isArray(obj.response)
      ? (obj.response as Record<string, unknown>)
      : null;
  const model =
    typeof obj.model === "string"
      ? obj.model
      : typeof nested?.model === "string"
        ? nested.model
        : null;
  const usage = parseUsageObject(obj.usage) ?? (nested ? parseUsageObject(nested.usage) : null);
  return { model, usage };
}

function decodeBodyBuffer(chunks: Buffer[], contentEncoding: string | undefined): string | null {
  if (!chunks.length) return null;
  const raw = Buffer.concat(chunks);
  const enc = (contentEncoding ?? "").toLowerCase().trim();
  try {
    if (enc === "gzip" || enc === "x-gzip") return gunzipSync(raw).toString("utf8");
    if (enc === "deflate") return inflateSync(raw).toString("utf8");
    if (enc === "br") return brotliDecompressSync(raw).toString("utf8");
    if (!enc || enc === "identity") return raw.toString("utf8");
    return null;
  } catch {
    return null;
  }
}

function buildUpstreamHeaders(incoming: IncomingHttpHeaders, targetHost: string, bodyLength: number): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = { host: targetHost };
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_REQ.has(lower) || lower === "content-length") continue;
    out[key] = value;
  }
  if (bodyLength > 0) {
    out["content-length"] = String(bodyLength);
  }
  return out;
}

async function readRequestBytes(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0);
}

export async function startModelRecorder(opts: ModelRecorderOptions): Promise<RunningModelRecorder> {
  const upstreamUrl = new URL(opts.upstream);
  if (upstreamUrl.protocol !== "http:" && upstreamUrl.protocol !== "https:") {
    throw new Error("--upstream must be an http:// or https:// URL");
  }
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
    throw new Error("--port must be an integer between 0 and 65535");
  }
  const logFile = resolve(opts.logPath);
  await mkdir(dirname(logFile), { recursive: true });
  const host = opts.host ?? "127.0.0.1";

  let writeChain = Promise.resolve();
  const enqueueLog = (entry: RecordedModelCall) => {
    const line = JSON.stringify(entry) + "\n";
    writeChain = writeChain.then(() => appendFile(logFile, line, "utf8")).catch(() => {});
    return writeChain;
  };

  const server: Server = createServer(async (req, res) => {
    const startedMs = Date.now();
    const ts = new Date(startedMs).toISOString();
    const method = req.method ?? "GET";
    const rawUrl = req.url ?? "/";
    const loggedPath = new URL(rawUrl, "http://127.0.0.1").pathname;

    const reqBody = await readRequestBytes(req);
    let reqModel: string | null = null;
    let reqStream = false;
    if (reqBody.length > 0) {
      try {
        const parsed = JSON.parse(reqBody.toString("utf8")) as Record<string, unknown>;
        if (typeof parsed.model === "string") reqModel = parsed.model;
        if (typeof parsed.stream === "boolean") reqStream = parsed.stream;
      } catch {
        /* non-JSON request body */
      }
    }

    const target = resolveUpstreamUrl(opts.upstream, rawUrl);
    const transport = target.protocol === "https:" ? httpsRequest : httpRequest;
    const headers = buildUpstreamHeaders(req.headers, target.host, reqBody.length);

    await new Promise<void>((done) => {
      let settled = false;
      const finish = async (status: number, isStream: boolean, model: string | null, usage: RecordedUsage | null) => {
        if (settled) return;
        settled = true;
        await enqueueLog({
          ts,
          method,
          path: loggedPath,
          model,
          status,
          durationMs: Math.max(0, Date.now() - startedMs),
          stream: isStream,
          usage,
        });
        done();
      };

      const upstreamReq = transport(
        target,
        {
          method,
          headers,
        },
        (upstreamRes) => {
          const status = upstreamRes.statusCode ?? 502;
          const contentType = String(upstreamRes.headers["content-type"] ?? "");
          const isSse = contentType.toLowerCase().includes("text/event-stream");
          const isStream = isSse || reqStream;

          res.writeHead(status, upstreamRes.headers);
          res.flushHeaders();

          if (isSse) {
            const decoder = new StringDecoder("utf8");
            let carry = "";
            let sseModel: string | null = reqModel;
            let sseUsage: RecordedUsage | null = null;

            const processLine = (line: string) => {
              const trimmed = line.trim();
              if (!trimmed.startsWith("data:")) return;
              const data = trimmed.slice(5).trim();
              if (!data || data === "[DONE]") return;
              try {
                const parsed = JSON.parse(data) as unknown;
                const extracted = extractUsageFromPayload(parsed);
                if (extracted.model) sseModel = extracted.model;
                if (extracted.usage) sseUsage = extracted.usage;
              } catch {
                /* ignore non-JSON SSE data frames */
              }
            };

            upstreamRes.on("data", (chunk: Buffer) => {
              res.write(chunk);
              carry += decoder.write(chunk);
              const lines = carry.split("\n");
              carry = lines.pop() ?? "";
              for (const line of lines) processLine(line);
            });

            upstreamRes.on("end", () => {
              carry += decoder.end();
              if (carry) processLine(carry);
              res.end();
              void finish(status, true, sseModel, sseUsage);
            });

            upstreamRes.on("error", () => {
              res.end();
              void finish(status, true, sseModel, sseUsage);
            });
            return;
          }

          const bodyChunks: Buffer[] = [];
          upstreamRes.on("data", (chunk: Buffer) => {
            res.write(chunk);
            bodyChunks.push(chunk);
          });

          upstreamRes.on("end", () => {
            res.end();
            let resModel: string | null = reqModel;
            let resUsage: RecordedUsage | null = null;
            const text = decodeBodyBuffer(bodyChunks, String(upstreamRes.headers["content-encoding"] ?? ""));
            if (text) {
              try {
                const parsed = JSON.parse(text) as unknown;
                const extracted = extractUsageFromPayload(parsed);
                if (extracted.model) resModel = extracted.model;
                if (extracted.usage) resUsage = extracted.usage;
              } catch {
                /* non-JSON response body */
              }
            }
            void finish(status, isStream, resModel, resUsage);
          });

          upstreamRes.on("error", () => {
            res.end();
            void finish(status, isStream, reqModel, null);
          });
        },
      );

      upstreamReq.on("error", () => {
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "application/json" });
        }
        res.end(JSON.stringify({ error: { message: "Upstream connection failed" } }));
        void finish(502, reqStream, reqModel, null);
      });

      if (reqBody.length > 0) {
        upstreamReq.write(reqBody);
      }
      upstreamReq.end();
    });
  });

  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(opts.port, host, () => res());
  });

  const boundPort = (server.address() as { port: number }).port;
  const suffix = upstreamUrl.pathname.replace(/\/+$/, "").endsWith("/v1") ? "/v1" : "";
  const url = `http://${host}:${boundPort}${suffix}`;

  return {
    url,
    port: boundPort,
    close: async () => {
      await new Promise<void>((res) => server.close(() => res()));
      await writeChain;
    },
  };
}

export function parseRecorderArgs(argv: string[]): ModelRecorderOptions {
  let upstream: string | undefined;
  let port: number | undefined;
  let logPath: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const next = () => {
      const val = argv[++i];
      if (!val || val.startsWith("--")) throw new Error(`Missing value for ${arg}`);
      return val;
    };
    if (arg === "--upstream") {
      upstream = next();
    } else if (arg === "--port") {
      port = Number(next());
    } else if (arg === "--log") {
      logPath = next();
    } else {
      throw new Error(`Unknown flag '${arg}'`);
    }
  }

  if (!upstream) throw new Error("--upstream is required");
  if (port === undefined || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("--port is required and must be an integer between 0 and 65535");
  }
  if (!logPath) throw new Error("--log is required");

  return { upstream, port, logPath };
}

async function runCli() {
  const opts = parseRecorderArgs(process.argv.slice(2));
  const recorder = await startModelRecorder(opts);
  process.stdout.write(`model-recorder listening on ${recorder.url}\n`);
  const shutdown = () => {
    void recorder.close().then(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

const isDirectEntry =
  Boolean(process.argv[1]) && pathToFileURL(resolve(process.argv[1]!)).href === import.meta.url;

if (isDirectEntry) {
  runCli().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
