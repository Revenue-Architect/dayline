/**
 * "Ask the agent" from anywhere (a generated card's AskButton): opens the Assistant and sends the request
 * to the agent at once, with what the person has open as context (ADR-031, founder 2026-11-28). The
 * agent can only draft or propose from it: anything outward still waits on an approval card (ADR-019).
 */
/** The record a request is about. It travels in the turn's context block, so the chat shows only the request. */
export interface AskRecord { kind: string; id: string; title?: string }
/** One request on its way to the agent; `done` reports back to the button (an error message, or nothing when sent). */
export interface Ask { text: string; record?: AskRecord; done: (error?: string) => void; draft?: boolean }

let pending: Ask | null = null;
const subs = new Set<(ask: Ask) => void>();

/** Resolves once the agent has the request; rejects with a message the person can read if it could not be sent. */
export function askAgent(text: string, record?: AskRecord, o?: { draft?: boolean }): Promise<void> {
  return new Promise((resolve, reject) => {
    const ask: Ask = { text, record, draft: o?.draft, done: (error) => (error ? reject(new Error(error)) : resolve()) };
    pending = ask;
    for (const s of subs) s(ask);
  });
}

/** Open the Assistant with this sentence in its composer, not sent: the person reads it, edits it and sends it. */
export const draftForAgent = (text: string) => askAgent(text, undefined, { draft: true });

/** The request waiting for an Assistant that mounts after the ask, taken once. */
export function takePendingAsk(): Ask | null { const a = pending; pending = null; return a; }

export function onAsk(fn: (ask: Ask) => void): () => void { subs.add(fn); return () => { subs.delete(fn); }; }
