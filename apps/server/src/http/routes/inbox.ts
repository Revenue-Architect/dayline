import { z } from "zod";
import { CardKind } from "@dayline/contracts";
import { AppError } from "../../core/errors.js";
import type { App, Deps } from "../context.js";

/** The person's Inbox reads: the list and one card. Acting on a card and editing a draft are operations (inbox_act, inbox_edit_draft). */
export function registerInbox(w: App, d: Deps) {
  w.get("/inbox", async (c) => {
    const view = z.enum(["needs_me", "ready", "archive", "all"]).default("all").parse(c.req.query("view") ?? undefined);
    const rawKind = c.req.query("kind")?.trim();
    const kinds = rawKind ? z.array(CardKind).min(1).parse(rawKind.split(",").map((s) => s.trim())) : undefined;
    const cursor = c.req.query("cursor")?.trim() || undefined;
    return c.json(await d.inbox.list(c.get("scope").workspaceId, { view, kinds, cursor }));
  });
  w.get("/inbox/:cardId", async (c) => {
    const card = await d.inbox.get(c.get("scope").workspaceId, { cardId: c.req.param("cardId") });
    if (!card) throw new AppError("NOT_FOUND", "card not found");
    const { approval: _hidden, ...rest } = card as typeof card & { approval?: unknown };
    return c.json({ card: rest });
  });
}
