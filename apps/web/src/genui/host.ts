import { createContext, useContext } from "react";

/**
 * What generated UI can do outside itself (ADR-031, ADR-042), supplied by where it is shown: the Dayline
 * app (its API as the signed-in person) or an MCP Apps widget in another client (the host's tool calls,
 * with that token's grants). Components never reach the network any other way.
 */
export interface GenUIHost {
  /** Run a Dayline operation. */
  run: (op: string, input: Record<string, unknown>) => Promise<unknown>;
  /** The operations this viewer can run, and whether each only reads. */
  ops: () => Promise<{ name: string; effect: "read" | "write" }[]>;
  /** Send the agent a request (AskButton, @ToAssistant). */
  ask: (text: string) => Promise<void>;
  /** Open an https link. */
  openUrl: (url: string) => void;
  /** Open a Dayline record at its in-app path (`/tasks?task=…`). */
  openRecord: (path: string) => void;
  /** MCP Apps from servers the person added (ADR-042); only inside Dayline itself. */
  mcpApps?: {
    tools: (server: string) => Promise<{ name: string; resourceUri: string }[]>;
    call: (server: string, name: string, args: Record<string, unknown>) => Promise<unknown>;
    frame: (server: string, uri: string) => Promise<{ src: string }>;
  };
  /** A module that is turned off: its buttons show as unavailable. */
  moduleOff?: (module: string) => string | null;
}

export const GenUIHostCtx = createContext<GenUIHost | null>(null);
/** The Dayline operation each Mutation statement runs, by statement name: for a Button's caption. */
export const MutationNamesCtx = createContext<Map<string, string>>(new Map());
export function useGenUIHost(): GenUIHost {
  const h = useContext(GenUIHostCtx);
  if (!h) throw new Error("generated UI rendered without a host");
  return h;
}
