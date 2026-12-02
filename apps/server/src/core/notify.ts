import { generateVAPIDKeys, sendNotification, type SendOptions, type PushSubscription } from "web-push";
import type { Card, FinishedTask } from "@dayline/contracts";
import type { Db } from "../db/pool.js";
import type { SecretBox } from "./secrets.js";
import { finishedHandovers } from "./handover.js";
import { log } from "./log.js";
import { newId } from "./ids.js";

/**
 * Notifications derive from Inbox cards and nothing else (ADR-034). One decision per card, Web Push to
 * every subscribed device after the card commits, and a record on the card of what was sent. A push is
 * a latency shortcut: the card is the delivery. A failed send is retried by the 60 s sweep; there is
 * no job queue. Approve is never a notification action (ADR-019: the person must see the payload).
 */
export type Reason = "urgent_approval" | "due_soon" | "connection_lost" | "handover_done";
export const RUNTIME_DOWN_KEY = "system:runtime-down";
const DECISIONS = new Set(["approval", "draft", "commitment", "followup", "alert"]);

/** A report on a task the person handed over (ADR-060): news for a quarter of an hour, then it waits in the Inbox. */
const HANDOVER_KEY = "task-done:";
const HANDOVER_NEWS_MS = 15 * 60_000;

/**
 * FR-NT-2: urgent decisions, cards due within 15 minutes, the agent unreachable for 30 minutes, and the result of a
 * task the person gave the agent (ADR-060). Everything else is silent.
 */
export function reasonsFor(card: Pick<Card, "state" | "kind" | "priority" | "dueAt" | "dedupeKey" | "updatedAt">, now = Date.now()): Reason[] {
  if (card.state !== "open") return [];
  if (card.dedupeKey === RUNTIME_DOWN_KEY) return ["connection_lost"];
  const out: Reason[] = [];
  if (DECISIONS.has(card.kind) && card.priority === "urgent") out.push("urgent_approval");
  if (card.kind === "report" && card.dedupeKey.startsWith(HANDOVER_KEY) && now - Date.parse(card.updatedAt) < HANDOVER_NEWS_MS) out.push("handover_done");
  if (card.dueAt) { const due = Date.parse(card.dueAt); if (due - now <= 15 * 60_000 && due > now - 60 * 60_000) out.push("due_soon"); }
  return out;
}
export const reasonFor = (card: Parameters<typeof reasonsFor>[0], now = Date.now()): Reason | null => reasonsFor(card, now)[0] ?? null;

interface Sub { id: string; endpoint: string; keys: { p256dh: string; auth: string } }
/**
 * A claim is "sending:<epoch seconds>" while a send is in flight. One older than 10 minutes was left by a
 * process that died mid-send, so it can be claimed again (a send itself takes seconds).
 */
const STALE_CLAIM = (key: string) => `(notified->>${key} like 'sending:%' and split_part(notified->>${key}, ':', 2)::bigint < extract(epoch from now())::bigint - 600)`;
const sentOrSending = (v: string | undefined) => !!v && (!v.startsWith("sending:") || Number(v.slice(8)) > Date.now() / 1000 - 600);

export interface PushPayload { title: string; body: string; tag: string; url: string; cardId?: string; version?: number; actions?: { action: string; title: string }[]; renotify?: boolean; quietIfOpen?: boolean }

/** The last send for a finished handover was for an earlier finish: the task was opened and done again. */
const EARLIER_FINISH = (at: string) => `case when notified->>'handover_done' like 'sending:%' then false else (notified->>'handover_done')::timestamptz < ${at} end`;

export class Notifier {
  /** Set by main: a finished handover, so the open app says it too. */
  onFinished?: (workspaceId: string, task: FinishedTask) => void;
  private vapid = new Map<string, { publicKey: string; privateKey: string }>();
  constructor(private db: Db, private secrets: SecretBox, private publicUrl: string,
    /** The push transport; web-push's by default (tests pass a recorder: push services are HTTPS-only). */
    private transport: (sub: PushSubscription, payload: string, o: SendOptions) => Promise<unknown> = sendNotification) {}

  /** The VAPID subject goes to the push service: the public URL when it is https, never a person's address. */
  vapidDetails(k: { publicKey: string; privateKey: string }) {
    return { subject: this.publicUrl.startsWith("https://") ? this.publicUrl : "mailto:push@dayline.invalid", publicKey: k.publicKey, privateKey: k.privateKey };
  }

  /** This workspace's VAPID key pair: made on first use and kept encrypted in `secrets`. */
  async keys(workspaceId: string) {
    const hit = this.vapid.get(workspaceId); if (hit) return hit;
    const row = (await this.db.query<{ id: string }>("select id from secrets where workspace_id=$1 and kind='vapid' order by created_at limit 1", [workspaceId])).rows[0];
    const k = row ? await this.secrets.get<{ publicKey: string; privateKey: string }>(this.db, workspaceId, row.id) : generateVAPIDKeys();
    if (!row) await this.secrets.put(this.db, workspaceId, "vapid", k);
    this.vapid.set(workspaceId, k);
    return k;
  }

  /** Send to every device subscribed in the workspace. Gone subscriptions (404, 410) are deleted. */
  async send(workspaceId: string, payload: PushPayload, userId?: string): Promise<{ sent: number; failed: number }> {
    const subs = (await this.db.query<Sub>(`select id, endpoint, keys from push_subscriptions where workspace_id=$1 ${userId ? "and user_id=$2" : ""}`, userId ? [workspaceId, userId] : [workspaceId])).rows;
    if (!subs.length) return { sent: 0, failed: 0 };
    const vapidDetails = this.vapidDetails(await this.keys(workspaceId));
    let sent = 0; let failed = 0;
    for (const s of subs) {
      try {
        await this.transport({ endpoint: s.endpoint, keys: s.keys }, JSON.stringify(payload), { vapidDetails, TTL: 6 * 3600, urgency: "high", topic: payload.tag.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) });
        sent++;
      } catch (e) {
        const status = (e as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) await this.db.query("delete from push_subscriptions where workspace_id=$1 and id=$2", [workspaceId, s.id]);
        else { failed++; log.warn("push failed", { status: status ?? null, err: String(e).slice(0, 200) }); }
      }
    }
    return { sent, failed };
  }

  /**
   * After a card commits (and from the sweep): notify once per card and reason. The record is written
   * only when the send went out, or when nobody is subscribed, so the sweep retries real failures.
   */
  async consider(card: Card) {
    const reasons = reasonsFor(card);
    if (!reasons.length) return;
    const before = (await this.db.query<{ notified: Record<string, string> }>("select notified from cards where workspace_id=$1 and id=$2", [card.workspaceId, card.id])).rows[0]?.notified ?? {};
    // The report may come before the task is marked done (the sweep looks again), or be about the agent's own task (nobody is waiting to hear).
    const done = reasons.includes("handover_done") ? (await finishedHandovers(this.db, card.workspaceId, [card.dedupeKey.slice(HANDOVER_KEY.length)]))[0] : undefined;
    const again = !!done && !!before.handover_done && !before.handover_done.startsWith("sending:") && Date.parse(before.handover_done) < Date.parse(done.at);
    const reason = reasons.find((r) => (r === "handover_done" ? !!done && (again || !sentOrSending(before[r])) : !sentOrSending(before[r])));
    if (!reason) return;
    const handed = reason === "handover_done" ? done : undefined;
    // Claim the (card, reason) first: of two concurrent callers (a card change and the sweep), only one sends.
    const claimed = await this.db.query(
      `update cards set notified = notified || jsonb_build_object($3::text, 'sending:' || extract(epoch from now())::bigint)
        where workspace_id=$1 and id=$2 and (not notified ? $3 or ${STALE_CLAIM("$3")} or ($4::timestamptz is not null and ${EARLIER_FINISH("$4::timestamptz")}))`, [card.workspaceId, card.id, reason, handed?.at ?? null]);
    if (claimed.rowCount !== 1) return;
    if (handed) this.onFinished?.(card.workspaceId, handed);
    const r = await this.send(card.workspaceId, handed ? {
      title: "Your agent finished", body: handed.title, tag: card.id, url: `/inbox?view=ready&card=${encodeURIComponent(card.id)}`, cardId: card.id, version: card.version,
      // An open Dayline on that device says it itself; another device still hears.
      actions: [{ action: "open", title: "Open" }], quietIfOpen: true, renotify: again,
    } : {
      title: card.title, body: card.summary ?? (reason === "due_soon" ? "Due soon" : "Needs you"), tag: card.id,
      url: `/inbox?view=all&card=${encodeURIComponent(card.id)}`, cardId: card.id, version: card.version,
      actions: [{ action: "open", title: "Open" }, ...(reason === "connection_lost" ? [] : [{ action: "snooze", title: "Snooze 3 h" }])],
      // The card was already notified for another reason and has escalated: alert again (same tag replaces it).
      renotify: Object.keys(before).length > 0,
    });
    // Reached at least one device, or there are none: done. Every device failed: release the claim for the sweep.
    if (r.sent > 0 || r.failed === 0) await this.db.query("update cards set notified = notified || jsonb_build_object($3::text, now()) where workspace_id=$1 and id=$2", [card.workspaceId, card.id, reason]);
    else await this.db.query("update cards set notified = notified - $3::text where workspace_id=$1 and id=$2", [card.workspaceId, card.id, reason]);
  }

  /** Cards whose reason became true with time (due soon) or whose send failed: the sweep's share. */
  async pending(): Promise<{ workspaceId: string; id: string }[]> {
    const r = await this.db.query<{ workspace_id: string; id: string }>(
      `select workspace_id, id from cards where state='open' and (
         (priority='urgent' and kind in ('approval','draft','commitment','followup','alert') and dedupe_key <> $1 and (not notified ? 'urgent_approval' or ${STALE_CLAIM("'urgent_approval'")}))
         or (kind='report' and dedupe_key like 'task-done:%' and updated_at > now() - interval '15 minutes' and (not notified ? 'handover_done' or ${STALE_CLAIM("'handover_done'")}
             or exists (select 1 from tasks t where t.workspace_id=cards.workspace_id and t.id=substring(cards.dedupe_key from 11) and t.status='done' and ${EARLIER_FINISH("t.completed_at")})))
         or (due_at <= now() + interval '15 minutes' and due_at > now() - interval '1 hour' and (not notified ? 'due_soon' or ${STALE_CLAIM("'due_soon'")}))
         or (dedupe_key=$1 and (not notified ? 'connection_lost' or ${STALE_CLAIM("'connection_lost'")}))) limit 50`, [RUNTIME_DOWN_KEY]);
    return r.rows.map((x) => ({ workspaceId: x.workspace_id, id: x.id }));
  }
}

/** Store this device's push subscription (one per person and endpoint). Needs only the database: push may not be set up. */
export async function savePushSubscription(db: Db, workspaceId: string, userId: string, sub: { endpoint: string; keys: { p256dh: string; auth: string } }, userAgent: string) {
  await db.query(
    `insert into push_subscriptions(workspace_id,id,user_id,endpoint,keys,ua) values ($1,$2,$3,$4,$5,$6)
     on conflict (workspace_id,user_id,endpoint) do update set keys=excluded.keys, ua=excluded.ua`,
    [workspaceId, newId("psb"), userId, sub.endpoint, JSON.stringify(sub.keys), userAgent.slice(0, 300)]);
}

/** Forget this device's push subscription. */
export async function deletePushSubscription(db: Db, workspaceId: string, userId: string, endpoint: string) {
  await db.query("delete from push_subscriptions where workspace_id=$1 and user_id=$2 and endpoint=$3", [workspaceId, userId, endpoint]);
}
