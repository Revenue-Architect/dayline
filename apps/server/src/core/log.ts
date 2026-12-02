const levels = { debug: 10, info: 20, warn: 30, error: 40 } as const;
type Level = keyof typeof levels;
let min: Level = "info";
export function setLogLevel(l: Level) { min = l; }

const SECRET = /(tdc1\.[A-Za-z0-9._-]+|Bearer\s+[A-Za-z0-9._~+/=-]{12,}|dlm_[A-Za-z0-9_-]{20,})/g;
function redact(v: unknown): unknown {
  if (typeof v === "string") return v.replace(SECRET, "[REDACTED]");
  if (v && typeof v === "object") return JSON.parse(JSON.stringify(v).replace(SECRET, "[REDACTED]"));
  return v;
}
function emit(level: Level, msg: string, extra?: Record<string, unknown>) {
  if (levels[level] < levels[min]) return;
  const line = { t: new Date().toISOString(), level, msg, ...(extra ? (redact(extra) as object) : {}) };
  (level === "error" ? process.stderr : process.stdout).write(JSON.stringify(line) + "\n");
}
export const log = {
  debug: (m: string, e?: Record<string, unknown>) => emit("debug", m, e),
  info: (m: string, e?: Record<string, unknown>) => emit("info", m, e),
  warn: (m: string, e?: Record<string, unknown>) => emit("warn", m, e),
  error: (m: string, e?: Record<string, unknown>) => emit("error", m, e),
};
