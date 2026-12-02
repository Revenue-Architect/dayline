import { z } from "zod";

/**
 * Module manifests (ADR-026, architecture §12.1): data imported by the server and the web app, so both
 * sides agree on what exists. Every capability is a module on this one contract, with the same
 * first-class standing: Inbox, Tasks, Notes today; Calendar, CRM, Projects and the rest when built.
 */
export interface ModuleManifest {
  id: string;
  title: string;
  /** What the module is for, in one or two sentences. Read by people (Settings) and by the agent (workspace_guide). */
  summary: string;
  /** Other module ids that must be enabled first. */
  dependsOn: string[];
  /** Core modules are always on (the Inbox): no toggle. */
  core?: boolean;
  /** Entity types this module owns, as `<module>:<type>`; the only valid targets for links and context. */
  entities: { type: string; title: string }[];
  /** Change-feed verbs this module writes, as `<module>.<type>.<what>`. */
  events: string[];
  /** Verbs the person can ask the agent to start on by itself (Settings → Your agent). Agent-authored changes never start it. */
  wakeOn?: string[];
  /** Verbs that always start the agent: the person gave it something to do (ADR-060). No setting. */
  startOn?: string[];
}

/** A module as the web sees it for one workspace. */
export interface ModuleInfo {
  id: string;
  title: string;
  summary: string;
  core: boolean;
  enabled: boolean;
  dependsOn: string[];
  wakeOn: string[];
  wake: boolean;
}

/** Entity refs `<module>:<type>:<id…>` (architecture §12.3). */
export const EntityRef = z.string().min(3).max(300).regex(/^[a-z][a-z0-9_]*:[a-z][a-z0-9_]*:.+$/);

/** A ref's parts: the id keeps any further colons. Null when the module, the type or the id part is missing. */
export function splitRef(ref: string): { module: string; type: string; id: string } | null {
  const [module, type, ...rest] = ref.split(":");
  if (!module || !type || !rest.length) return null;
  return { module, type, id: rest.join(":") };
}

/** Links and context use `EntityRef` (`<module>:<type>:<id>`), architecture §12.3. */
/** `referred_by`: from a deal to the person or company who sent it (spec 2026-12-01 §3.1, K11). */
/** `client`: from a project to the CRM company it is for (spec 2026-12-01 §3.2, K13). */
export const LinkKind = z.enum(["related", "source", "about", "produced", "referred_by", "client"]);
/** A link given when a record is created, `related` unless said otherwise. */
export const LinkInput = z.object({ ref: EntityRef, kind: LinkKind.default("related") });

// ---- Field schemas shared by module inputs (only where bounds, optionality, defaults and messages are identical)

/** An operation's idempotency key; each input decides whether it is optional. */
export const IdempotencyKey = z.string().min(8).max(200);
/** Optimistic concurrency: the version the caller last read. */
export const ExpectedVersion = z.number().int().positive();
/** Dayline's currency for every new amount (founder, 2026-11-30: "USD everything"). Existing records keep theirs. */
export const DEFAULT_CURRENCY = "USD";

/** A record tag. */
export const RecordTag = z.string().trim().min(1).max(40);
