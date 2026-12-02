import { createHash, randomBytes } from "node:crypto";
import { Temporal } from "temporal-polyfill";
import type { CalendarAccount, CalendarEventRead, CalendarEvent, CalendarListResult, CalendarUnavailable, OAuthClientInfo } from "@dayline/contracts";
import type { Db, Tx } from "../../db/pool.js";
import type { SecretBox } from "../../core/secrets.js";
import type { OperationRunner, Readers } from "../../core/operations.js";
import type { InboxService } from "../inbox/service.js";
import { AppError } from "../../core/errors.js";
import { newId } from "../../core/ids.js";
import { isAdmin } from "../../core/workspace.js";
import { log } from "../../core/log.js";
import { CALENDAR_SCOPE, GoogleCalendar, ReauthRequired, normalise, parseEventId, type GoogleTokens, type OAuthClient } from "./google.js";

const CLIENT_KIND = "oauth_client.google";
const STATE_TTL_MIN = 10;
const CACHE_TTL_MS = 5 * 60_000; // FR-IG-3
const reauthKey = (accountId: string) => `calendar:reconnect:${accountId}`;
/** One key per pair of events, in either order (dedupe keys are lowercase, so the ids are hashed). */
const clashKey = (a: string, b: string) => `calendar:clash:${createHash("sha256").update([a, b].sort().join("|")).digest("hex").slice(0, 24)}`;

const googleEventId = (id: string) => parseEventId(id)?.eventId ?? id;

/** Busy (not "free"), not declined, timed events of the person that overlap, each pair once, earliest first. */
export function findClashes(events: CalendarEvent[]): [CalendarEvent, CalendarEvent][] {
  const timed = events
    .filter((e) => !e.allDay && !e.free && Date.parse(e.end) > Date.parse(e.start) && !e.attendees.some((a) => a.self && a.response === "declined"))
    .sort((x, y) => Date.parse(x.start) - Date.parse(y.start));
  const out: [CalendarEvent, CalendarEvent][] = [];
  for (let i = 0; i < timed.length; i++) {
    for (let j = i + 1; j < timed.length && Date.parse(timed[j]!.start) < Date.parse(timed[i]!.end); j++) {
      // One meeting seen in two chosen calendars (or accounts) is not a clash with itself: same Google event id.
      if (googleEventId(timed[j]!.id) !== googleEventId(timed[i]!.id)) out.push([timed[i]!, timed[j]!]);
    }
  }
  return out;
}
/** Dayline's own writes, logged as `system`. */
const system = (workspaceId: string) => ({ workspaceId, actor: "system", role: "agent" as const });

interface AccountRow { id: string; account_email: string | null; secret_ref: string; status: CalendarAccount["status"]; last_error: string | null; config: { calendars?: string[] } }
const toAccount = (r: AccountRow): CalendarAccount => ({ id: r.id, provider: "google", email: r.account_email, status: r.status, lastError: r.last_error, calendars: r.config.calendars ?? [] });

const b64url = (b: Buffer) => b.toString("base64url");

/**
 * Google Calendar, read-only (M3c; spec §11). A bring-your-own OAuth client per workspace, PKCE with a
 * single-use state, tokens and the client secret in `secrets`, a 5-minute read-through cache, and one
 * "Reconnect" card when Google stops accepting the grant (FR-IG-4).
 */
export class CalendarService {
  /** Set by createPlatform: the Reconnect card is written through the operation path, as Dayline itself (ADR-027). */
  ops: OperationRunner | null = null;
  /** Set by createPlatform: other modules' busy time, so a planned block under a meeting is a clash too (spec 2026-12-01 §3.3). */
  readers: Readers | null = null;
  constructor(private db: Db, private secrets: SecretBox, private inbox: InboxService, private publicUrl: string, readonly google = new GoogleCalendar()) {}

  get redirectUri() { return `${this.publicUrl.replace(/\/+$/, "")}/api/oauth/google/callback`; }

  async timezone(ws: string) {
    return (await this.db.query<{ timezone: string }>("select timezone from workspaces where id=$1", [ws])).rows[0]?.timezone ?? "UTC";
  }

  private async clientRow(q: Db | Tx, ws: string) {
    return (await q.query<{ id: string }>("select id from secrets where workspace_id=$1 and kind=$2 order by created_at desc limit 1", [ws, CLIENT_KIND])).rows[0] ?? null;
  }
  private async client(q: Db | Tx, ws: string): Promise<OAuthClient> {
    const row = await this.clientRow(q, ws);
    if (!row) throw new AppError("VALIDATION", "Set your Google OAuth client in Settings first.");
    return this.secrets.get<OAuthClient>(q, ws, row.id);
  }

  async clientInfo(ws: string): Promise<OAuthClientInfo> {
    const row = await this.clientRow(this.db, ws);
    const c = row ? await this.secrets.get<OAuthClient>(this.db, ws, row.id).catch(() => null) : null;
    return { provider: "google", configured: !!c, clientId: c?.client_id ?? null, redirectUri: this.redirectUri };
  }

  async setClient(ws: string, c: OAuthClient) {
    const row = await this.clientRow(this.db, ws);
    if (row) await this.secrets.replace(this.db, ws, row.id, c);
    else await this.secrets.put(this.db, ws, CLIENT_KIND, c);
  }

  async accounts(ws: string): Promise<CalendarAccount[]> {
    const r = await this.db.query<AccountRow>("select * from integration_accounts where workspace_id=$1 and provider='google' and kind='calendar' order by created_at", [ws]);
    return r.rows.map(toAccount);
  }

  private async account(ws: string, id: string) {
    const r = (await this.db.query<AccountRow>("select * from integration_accounts where workspace_id=$1 and id=$2 and provider='google'", [ws, id])).rows[0];
    if (!r) throw new AppError("NOT_FOUND", "calendar account not found");
    return r;
  }

  /** Start the consent flow: a single-use state and a PKCE verifier, valid for 10 minutes. */
  async start(ws: string, userId: string): Promise<{ redirectUrl: string }> {
    const client = await this.client(this.db, ws);
    const state = b64url(randomBytes(24));
    const verifier = b64url(randomBytes(48));
    const challenge = b64url(createHash("sha256").update(verifier).digest());
    await this.db.query("insert into oauth_states(state,workspace_id,user_id,provider,pkce_verifier,expires_at) values ($1,$2,$3,'google',$4, now() + make_interval(mins => $5))",
      [state, ws, userId, verifier, STATE_TTL_MIN]);
    return { redirectUrl: this.google.consentUrl(client, this.redirectUri, state, challenge) };
  }

  /**
   * The callback: the state is taken (deleted) whether or not what follows works, it must belong to the
   * signed-in person, who must still be an owner or admin. Returns the workspace connected.
   */
  async finish(userId: string, state: string, code: string): Promise<string> {
    const st = (await this.db.query<{ workspace_id: string; user_id: string; pkce_verifier: string; expired: boolean }>(
      "delete from oauth_states where state=$1 and provider='google' returning workspace_id, user_id, pkce_verifier, expires_at < now() as expired", [state])).rows[0];
    if (!st || st.expired) throw new AppError("VALIDATION", "This sign-in link has expired. Start again from Settings.");
    if (st.user_id !== userId) throw new AppError("FORBIDDEN", "This sign-in was started by someone else.");
    const role = (await this.db.query<{ role: string }>("select role from memberships where workspace_id=$1 and user_id=$2", [st.workspace_id, userId])).rows[0]?.role;
    if (!isAdmin(role)) throw new AppError("FORBIDDEN", "Only owners and admins can connect a calendar.");
    const ws = st.workspace_id;
    const client = await this.client(this.db, ws);
    let tokens: GoogleTokens & { scope?: string };
    try { tokens = await this.google.exchange(client, code, st.pkce_verifier, this.redirectUri); }
    catch (e) { throw e instanceof ReauthRequired ? new AppError("INTEGRATION_AUTH", `Google did not accept the sign-in (${e.message}). Check the client ID and secret.`) : e; }
    if (tokens.scope && !tokens.scope.split(" ").includes(CALENDAR_SCOPE)) throw new AppError("INTEGRATION_AUTH", "Google did not grant calendar access. Allow it on the consent screen.");
    if (!tokens.refresh_token) throw new AppError("INTEGRATION_AUTH", "Google sent no refresh token. Remove Dayline's access in your Google account settings and connect again.");
    const cals = await this.google.calendars(tokens.access_token);
    const primary = cals.find((c) => c.primary) ?? cals[0];
    const email = primary?.id ?? null;
    const existing = (await this.db.query<AccountRow>("select * from integration_accounts where workspace_id=$1 and provider='google' and kind='calendar' and account_email is not distinct from $2", [ws, email])).rows[0];
    if (existing) {
      await this.secrets.replace(this.db, ws, existing.secret_ref, tokens);
      await this.db.query("update integration_accounts set status='ok', last_error=null where workspace_id=$1 and id=$2", [ws, existing.id]);
      await this.db.query("delete from integration_cache where workspace_id=$1 and account_id=$2", [ws, existing.id]);
      await this.resolveReauthCard(ws, existing.id);
    } else {
      const secretRef = await this.secrets.put(this.db, ws, "integration.google.calendar", tokens);
      await this.db.query("insert into integration_accounts(workspace_id,id,provider,kind,account_email,secret_ref,scopes,config) values ($1,$2,'google','calendar',$3,$4,$5,$6)",
        [ws, newId("acc"), email, secretRef, [CALENDAR_SCOPE], JSON.stringify({ calendars: primary ? [primary.id] : [] })]);
    }
    log.info("google calendar connected", { workspaceId: ws, calendars: cals.length });
    return ws;
  }

  /** A fresh access token, refreshed a minute before it expires and stored before use. */
  private async accessToken(ws: string, a: AccountRow): Promise<string> {
    const t = await this.secrets.get<GoogleTokens>(this.db, ws, a.secret_ref);
    if (t.expires_at - Date.now() > 60_000) return t.access_token;
    if (!t.refresh_token) throw new ReauthRequired("no refresh token");
    const fresh = await this.google.refresh(await this.client(this.db, ws), t.refresh_token);
    await this.secrets.replace(this.db, ws, a.secret_ref, fresh);
    return fresh.access_token;
  }

  /** Google stopped accepting the grant: mark it, and put one Reconnect card in the Inbox (FR-IG-4). */
  private async needsReauth(ws: string, a: AccountRow, why: string) {
    await this.db.query("update integration_accounts set status='reauth_required', last_error=$3 where workspace_id=$1 and id=$2", [ws, a.id, why.slice(0, 300)]);
    if (a.status === "reauth_required") return;
    await Promise.resolve().then(() => this.ops!.run(system(ws), "inbox_publish", {
      dedupe_key: reauthKey(a.id), reopen: true, kind: "alert", priority: "high",
      title: "Reconnect Google Calendar",
      summary: `Google stopped accepting Dayline's access${a.account_email ? ` to ${a.account_email}` : ""}. Today's agenda and your agent's calendar reads are paused until you reconnect it in Settings.`,
    })).catch((e) => log.warn("reconnect card failed", { err: String(e) }));
  }

  private async resolveReauthCard(ws: string, accountId: string) {
    const card = await this.inbox.get(ws, { dedupeKey: reauthKey(accountId) });
    if (card && (card.state === "open" || card.state === "snoozed")) {
      await Promise.resolve().then(() => this.ops!.run(system(ws), "inbox_update", { dedupe_key: reauthKey(accountId), resolve: "done", result: { summary: "Google Calendar is connected again.", links: [] } })).catch(() => {});
    }
  }

  /** Run a Google call for an account, turning a lost grant into the reconnect state. */
  private async withToken<T>(ws: string, a: AccountRow, fn: (token: string) => Promise<T>): Promise<T> {
    try { return await fn(await this.accessToken(ws, a)); }
    catch (e) {
      if (e instanceof ReauthRequired) { await this.needsReauth(ws, a, e.message); throw new AppError("INTEGRATION_AUTH", "Google Calendar needs you to sign in again (Settings → Calendar)."); }
      throw e;
    }
  }

  async availableCalendars(ws: string, accountId: string) {
    const a = await this.account(ws, accountId);
    return this.withToken(ws, a, (t) => this.google.calendars(t));
  }

  async chooseCalendars(ws: string, accountId: string, calendars: string[]): Promise<CalendarAccount> {
    const a = await this.account(ws, accountId);
    const known = new Set((await this.availableCalendars(ws, accountId)).map((c) => c.id));
    const unknown = calendars.filter((c) => !known.has(c));
    if (unknown.length) throw new AppError("VALIDATION", `Not a calendar of this account: ${unknown.join(", ")}`);
    const r = await this.db.query<AccountRow>("update integration_accounts set config = config || $3 where workspace_id=$1 and id=$2 returning *", [ws, a.id, JSON.stringify({ calendars })]);
    await this.db.query("delete from integration_cache where workspace_id=$1 and account_id=$2", [ws, a.id]);
    return toAccount(r.rows[0]!);
  }

  async disconnect(ws: string, accountId: string) {
    const a = await this.account(ws, accountId);
    await this.db.query("delete from integration_accounts where workspace_id=$1 and id=$2", [ws, a.id]);
    await this.db.query("delete from secrets where workspace_id=$1 and id=$2", [ws, a.secret_ref]);
    await this.resolveReauthCard(ws, a.id);
  }

  /**
   * Events in [from, to) across the chosen calendars of every connected account, from the cache when it is
   * younger than 5 minutes. An account that can't be read is reported, never shown as an empty day.
   */
  async list(ws: string, from: string, to: string, onlyAccount?: string): Promise<CalendarListResult> {
    const tz = await this.timezone(ws);
    const rows = (await this.db.query<AccountRow>("select * from integration_accounts where workspace_id=$1 and provider='google' and kind='calendar'" + (onlyAccount ? " and id=$2" : ""), onlyAccount ? [ws, onlyAccount] : [ws])).rows;
    const events: CalendarEvent[] = [];
    const unavailable: CalendarUnavailable[] = [];
    for (const a of rows) {
      const key = `window:${new Date(from).toISOString()}:${new Date(to).toISOString()}`;
      const cached = (await this.db.query<{ payload: CalendarEvent[] }>("select payload from integration_cache where workspace_id=$1 and account_id=$2 and cache_key=$3 and expires_at > now()", [ws, a.id, key])).rows[0];
      if (cached && a.status === "ok") { events.push(...cached.payload); continue; }
      try {
        const got = await this.withToken(ws, a, async (t) => {
          const out: CalendarEvent[] = [];
          for (const cal of a.config.calendars ?? []) for (const e of await this.google.events(t, cal, from, to)) out.push(normalise(e, a.id, cal, tz));
          return out;
        });
        await this.db.query(`insert into integration_cache(workspace_id,account_id,cache_key,payload,fetched_at,expires_at) values ($1,$2,$3,$4,now(),now() + make_interval(secs => $5))
          on conflict (workspace_id,account_id,cache_key) do update set payload=excluded.payload, fetched_at=excluded.fetched_at, expires_at=excluded.expires_at`, [ws, a.id, key, JSON.stringify(got), CACHE_TTL_MS / 1000]);
        if (a.status !== "ok") { await this.db.query("update integration_accounts set status='ok', last_error=null where workspace_id=$1 and id=$2", [ws, a.id]); await this.resolveReauthCard(ws, a.id); }
        events.push(...got);
      } catch (e) {
        const reauth = e instanceof AppError && e.code === "INTEGRATION_AUTH";
        if (!reauth) await this.db.query("update integration_accounts set status='error', last_error=$3 where workspace_id=$1 and id=$2 and status<>'reauth_required'", [ws, a.id, String((e as Error).message).slice(0, 300)]);
        unavailable.push({ account: a.id, email: a.account_email, reason: reauth ? "reauth_required" : "error", message: (e as Error).message });
      }
    }
    // By instant, not by string: all-day starts and timed starts are written in two ISO shapes (Fable review, nit).
    events.sort((x, y) => (Date.parse(x.start) - Date.parse(y.start)) || Number(y.allDay) - Number(x.allDay));
    return { events, unavailable, connected: rows.length > 0 };
  }

  /**
   * Overlapping events in the next week become one alert card each, written as Dayline itself (ADR-027), so Today can
   * show the clash and the agent can propose new times on the same card. A clash that is gone (moved, declined, past)
   * resolves its card. Reads the same 5-minute cache as the agenda.
   */
  async checkClashes(ws: string, now = Date.now()) {
    const accounts = await this.accounts(ws);
    if (!accounts.some((a) => a.status === "ok")) return;
    const tz = await this.timezone(ws);
    const from = new Date(now).toISOString(), to = new Date(now + 7 * 86_400_000).toISOString();
    const { events, unavailable } = await this.list(ws, from, to);
    const live = new Set<string>();
    const hm = (iso: string) => new Date(iso).toLocaleTimeString("en-CA", { timeZone: tz, hour: "numeric", minute: "2-digit" });
    for (const [a, b] of findClashes(events)) {
      const key = clashKey(a.id, b.id);
      live.add(key);
      if (Date.parse(a.end) <= now) continue;
      const day = new Date(b.start).toLocaleDateString("en-CA", { timeZone: tz, weekday: "long" });
      const overlapEnd = Math.min(Date.parse(a.end), Date.parse(b.end));
      await this.alertClash(ws, {
        dedupe_key: key, kind: "alert", priority: "normal",
        title: `${day} has a clash`.slice(0, 80),
        summary: `${a.title} and ${b.title} overlap from ${hm(b.start)} to ${hm(new Date(overlapEnd).toISOString())}.`.slice(0, 280),
        // It lasts as long as the clash does (an alert's default 72 hours would end a clash found a week ahead).
        due_at: a.start, expires_at: new Date(overlapEnd).toISOString(),
        links: [{ ref: a.ref, title: a.title.slice(0, 200), kind: "clash" }, { ref: b.ref, title: b.title.slice(0, 200), kind: "clash" }],
      });
    }
    // A planned block under a meeting: the same card, so the agent can offer the block a new slot (spec 2026-12-01 §3.3).
    const blocks = this.readers ? await this.readers.busy(this.db, ws, from, to).catch(() => []) : [];
    const meetings = events.filter((e) => !e.allDay && !e.free && !e.attendees.some((a) => a.self && a.response === "declined"));
    for (const b of blocks) {
      for (const m of meetings) {
        const start = Math.max(Date.parse(b.start), Date.parse(m.start)), end = Math.min(Date.parse(b.end), Date.parse(m.end));
        if (end <= start) continue;
        const key = clashKey(m.id, b.ref);
        live.add(key);
        if (end <= now) continue;
        const day = new Date(start).toLocaleDateString("en-CA", { timeZone: tz, weekday: "long" });
        await this.alertClash(ws, {
          dedupe_key: key, kind: "alert", priority: "normal",
          title: `${day} has a clash`.slice(0, 80),
          summary: `${b.title} is planned during ${m.title}, from ${hm(new Date(start).toISOString())} to ${hm(new Date(end).toISOString())}.`.slice(0, 280),
          due_at: new Date(start).toISOString(), expires_at: new Date(end).toISOString(),
          links: [{ ref: m.ref, title: m.title.slice(0, 200), kind: "clash" }, { ref: b.ref, title: b.title.slice(0, 200), kind: "clash" }],
        });
      }
    }
    // Only when every account was read: an unreadable calendar is not a resolved clash.
    if (unavailable.length) return;
    const open = await this.db.query<{ dedupe_key: string }>("select dedupe_key from cards where workspace_id=$1 and dedupe_key like 'calendar:clash:%' and state in ('open','snoozed')", [ws]);
    for (const r of open.rows) {
      if (live.has(r.dedupe_key)) continue;
      await this.ops!.run(system(ws), "inbox_update", { dedupe_key: r.dedupe_key, resolve: "done", result: { summary: "These events no longer overlap.", links: [] } })
        .catch((e) => log.warn("clash resolve failed", { err: String(e) }));
    }
  }

  /**
   * One alert for one overlap. While the overlap stays as it is, a card the agent has filled in (proposed times, an
   * on-approve) or the person has put away is theirs, and is left alone: republishing would reset it every 15 minutes.
   * When it moved, or came back after Dayline had closed its alert, the person is told again, and proposals for the old
   * times go with the old card.
   */
  private async alertClash(ws: string, card: { dedupe_key: string; due_at: string; expires_at: string } & Record<string, unknown>) {
    const was = (await this.db.query<{ id: string; state: string; due_at: string | null; expires_at: string | null; filled: boolean; last_by: string | null }>(
      `select id, state, due_at, expires_at, body is not null or on_approve is not null as filled,
              (select actor from actions where workspace_id=cards.workspace_id and subject='inbox:card:' || cards.id order by at desc limit 1) as last_by
         from cards where workspace_id=$1 and dedupe_key=$2 order by created_at desc limit 1`, [ws, card.dedupe_key])).rows[0];
    try {
      if (was) {
        // The end of the overlap says whether it moved. The due time too, until the agent writes the card: it may leave that out.
        const same = Date.parse(was.expires_at ?? "") === Date.parse(card.expires_at) && (was.filled || Date.parse(was.due_at ?? "") === Date.parse(card.due_at));
        const live = was.state === "open" || was.state === "snoozed";
        if (was.state === "executing" || (same && (live || was.last_by !== system(ws).actor))) return;
        if (live && was.filled) await this.ops!.run(system(ws), "inbox_update", { card_id: was.id, resolve: "done", result: { summary: "These events have moved since.", links: [] } });
      }
      await this.ops!.run(system(ws), "inbox_publish", { ...card, reopen: !!was });
    } catch (e) { log.warn("clash card failed", { err: String(e) }); }
  }

  /** One event, with its description marked untrusted (spec §5.2). */
  async get(ws: string, eventId: string): Promise<{ event: CalendarEventRead }> {
    const p = parseEventId(eventId);
    if (!p) throw new AppError("VALIDATION", "event_id is <provider>:<account>:<calendarId>:<eventId>, as calendar_list_events returns it");
    const a = await this.account(ws, p.account);
    const tz = await this.timezone(ws);
    const e = await this.withToken(ws, a, (t) => this.google.event(t, p.calendarId, p.eventId));
    const ev = normalise(e, a.id, p.calendarId, tz, true);
    return { event: { ...ev, description: ev.description ? { untrusted: true, text: ev.description } : null } };
  }

  /** The workspace-local day as an instant range; with `pad` days either side (spec §11 fetch window). */
  static dayRange(date: string, timeZone: string, pad = 0) {
    const d = Temporal.PlainDate.from(date);
    return {
      from: d.subtract({ days: pad }).toZonedDateTime({ timeZone }).toInstant().toString(),
      to: d.add({ days: 1 + pad }).toZonedDateTime({ timeZone }).toInstant().toString(),
    };
  }
  static today(timeZone: string) { return Temporal.Now.plainDateISO(timeZone).toString(); }

  /**
   * Sweep: spent or expired OAuth states (spec §10), and expired cached events, so calendar data is kept
   * for minutes as the privacy page says, not until the next reconnect (Fable review, finding 1).
   */
  async purgeStates() {
    await this.db.query("delete from oauth_states where expires_at < now()");
    await this.db.query("delete from integration_cache where expires_at < now()");
  }
}
