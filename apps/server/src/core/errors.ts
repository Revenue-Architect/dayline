export type ErrorCode =
  | "UNAUTHENTICATED" | "FORBIDDEN" | "NOT_FOUND" | "VALIDATION" | "RATE_LIMITED"
  | "CONFLICT_STATE" | "IDEMPOTENCY_IN_PROGRESS" | "IDEMPOTENT_REPLAY"
  | "RUNTIME_UNAVAILABLE" | "RUNTIME_UNSUPPORTED" | "RUNTIME_PROTOCOL"
  | "INTEGRATION_AUTH" | "INTEGRATION_UNAVAILABLE" | "MODULE_DISABLED" | "INTERNAL";

const STATUS: Record<ErrorCode, number> = {
  UNAUTHENTICATED: 401, FORBIDDEN: 403, NOT_FOUND: 404, VALIDATION: 400, RATE_LIMITED: 429,
  CONFLICT_STATE: 409, IDEMPOTENCY_IN_PROGRESS: 409, IDEMPOTENT_REPLAY: 200,
  RUNTIME_UNAVAILABLE: 503, RUNTIME_UNSUPPORTED: 501, RUNTIME_PROTOCOL: 502,
  INTEGRATION_AUTH: 401, INTEGRATION_UNAVAILABLE: 503, MODULE_DISABLED: 403, INTERNAL: 500,
};

/** A zod error's issues as one line: `path: message; path: message`. */
export const zodMessage = (issues: readonly { path: PropertyKey[]; message: string }[]) => issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");

export class AppError extends Error {
  constructor(public code: ErrorCode, message: string, public details?: Record<string, unknown>, public retryable = false) {
    super(message);
  }
  get status() { return STATUS[this.code]; }
  toJSON() { return { error: { code: this.code, message: this.message, details: this.details, retryable: this.retryable } }; }
}
