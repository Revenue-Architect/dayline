import { Temporal } from "temporal-polyfill";
import type { CalendarEvent } from "@dayline/contracts";
import { AppError } from "../../core/errors.js";

/** Google's endpoints (spec §11). Overridable so tests run against a fake Google. */
export interface GoogleEndpoints { authUrl: string; tokenUrl: string; apiBase: string }
const GOOGLE: GoogleEndpoints = {
  authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.googleapis.com/token",
  apiBase: "https://www.googleapis.com/calendar/v3",
};
export const CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.readonly";

export interface OAuthClient { client_id: string; client_secret: string }
export interface GoogleTokens { access_token: string; refresh_token: string | null; expires_at: number }

/** Google said the grant is gone (revoked, expired, wrong client): the person must connect again (FR-IG-4). */
export class ReauthRequired extends Error {}

interface GEvent {
  id: string; status?: string; transparency?: string; summary?: string; description?: string; location?: string; htmlLink?: string;
  start: { date?: string; dateTime?: string; timeZone?: string }; end: { date?: string; dateTime?: string };
  attendees?: { email: string; displayName?: string; self?: boolean; responseStatus?: string }[];
  organizer?: { email: string; displayName?: string };
  hangoutLink?: string;
  conferenceData?: { entryPoints?: { entryPointType?: string; uri?: string }[] };
}

export class GoogleCalendar {
  constructor(readonly endpoints: GoogleEndpoints = GOOGLE) {}

  consentUrl(client: OAuthClient, redirectUri: string, state: string, challenge: string) {
    const u = new URL(this.endpoints.authUrl);
    u.search = new URLSearchParams({
      client_id: client.client_id, redirect_uri: redirectUri, response_type: "code", scope: CALENDAR_SCOPE,
      // offline + consent: Google issues a refresh token, also when this account connected before.
      access_type: "offline", prompt: "consent", include_granted_scopes: "true",
      state, code_challenge: challenge, code_challenge_method: "S256",
    }).toString();
    return u.toString();
  }

  private async token(form: Record<string, string>): Promise<GoogleTokens & { scope?: string }> {
    let res: Response;
    try { res = await fetch(this.endpoints.tokenUrl, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form), signal: AbortSignal.timeout(15_000) }); }
    catch (e) { throw new AppError("INTEGRATION_UNAVAILABLE", "Google could not be reached", { cause: String(e) }, true); }
    const j = (await res.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string; error?: string; error_description?: string };
    if (!res.ok || !j.access_token) {
      if (j.error === "invalid_grant" || j.error === "invalid_client" || j.error === "unauthorized_client") throw new ReauthRequired(j.error_description ?? j.error);
      throw new AppError("INTEGRATION_UNAVAILABLE", `Google refused the token request (${j.error ?? res.status})`);
    }
    return { access_token: j.access_token, refresh_token: j.refresh_token ?? null, expires_at: Date.now() + (j.expires_in ?? 3600) * 1000, scope: j.scope };
  }

  exchange(client: OAuthClient, code: string, verifier: string, redirectUri: string) {
    return this.token({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri, client_id: client.client_id, client_secret: client.client_secret });
  }

  async refresh(client: OAuthClient, refreshToken: string): Promise<GoogleTokens> {
    const t = await this.token({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: client.client_id, client_secret: client.client_secret });
    return { ...t, refresh_token: t.refresh_token ?? refreshToken };
  }

  private async get<T>(accessToken: string, path: string, q?: Record<string, string>): Promise<T> {
    const u = new URL(this.endpoints.apiBase + path);
    if (q) u.search = new URLSearchParams(q).toString();
    let res: Response;
    try { res = await fetch(u, { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(15_000) }); }
    catch (e) { throw new AppError("INTEGRATION_UNAVAILABLE", "Google Calendar could not be reached", { cause: String(e) }, true); }
    if (res.status === 401) throw new ReauthRequired("Google rejected the access token");
    if (res.status === 404) throw new AppError("NOT_FOUND", "not found in Google Calendar");
    if (!res.ok) throw new AppError("INTEGRATION_UNAVAILABLE", `Google Calendar answered HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  async calendars(accessToken: string) {
    const out: { id: string; summary: string; primary: boolean }[] = [];
    let pageToken: string | undefined;
    do {
      const r = await this.get<{ items?: { id: string; summary?: string; summaryOverride?: string; primary?: boolean }[]; nextPageToken?: string }>(accessToken, "/users/me/calendarList", { minAccessRole: "reader", ...(pageToken ? { pageToken } : {}) });
      for (const c of r.items ?? []) out.push({ id: c.id, summary: c.summaryOverride ?? c.summary ?? c.id, primary: !!c.primary });
      pageToken = r.nextPageToken;
    } while (pageToken);
    return out;
  }

  /** Every event in [from, to), recurring ones expanded, draining nextPageToken (spec §11). */
  async events(accessToken: string, calendarId: string, from: string, to: string): Promise<GEvent[]> {
    const out: GEvent[] = [];
    let pageToken: string | undefined;
    do {
      const r = await this.get<{ items?: GEvent[]; nextPageToken?: string }>(accessToken, `/calendars/${encodeURIComponent(calendarId)}/events`, {
        timeMin: from, timeMax: to, singleEvents: "true", orderBy: "startTime", maxResults: "250", ...(pageToken ? { pageToken } : {}),
      });
      out.push(...(r.items ?? []).filter((e) => e.status !== "cancelled"));
      pageToken = r.nextPageToken;
    } while (pageToken);
    return out;
  }

  event(accessToken: string, calendarId: string, eventId: string) {
    return this.get<GEvent>(accessToken, `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`);
  }
}

/** All-day events carry a date, not an instant: it is that day in the workspace timezone (spec §11). */
const dayStart = (date: string, timeZone: string) => Temporal.PlainDate.from(date).toZonedDateTime({ timeZone }).toInstant().toString();

export function normalise(e: GEvent, account: string, calendarId: string, timeZone: string, withDescription = false): CalendarEvent {
  const allDay = !!e.start.date && !e.start.dateTime;
  const id = `google:${account}:${calendarId}:${e.id}`;
  return {
    id, ref: `calendar:event:${id}`, provider: "google", calendarId,
    title: e.summary?.trim() || "Untitled event",
    start: allDay ? dayStart(e.start.date!, timeZone) : new Date(e.start.dateTime!).toISOString(),
    end: allDay ? dayStart(e.end.date ?? e.start.date!, timeZone) : new Date(e.end.dateTime ?? e.start.dateTime!).toISOString(),
    allDay,
    ...(allDay ? { startDate: e.start.date, endDate: e.end.date ?? e.start.date } : {}),
    attendees: (e.attendees ?? []).map((a) => ({ email: a.email, name: a.displayName, self: a.self, response: a.responseStatus })),
    ...(e.transparency === "transparent" ? { free: true } : {}),
    organizer: e.organizer ? { email: e.organizer.email, name: e.organizer.displayName } : null,
    location: e.location ?? null,
    url: e.htmlLink ?? null,
    meetUrl: e.hangoutLink ?? e.conferenceData?.entryPoints?.find((p) => p.entryPointType === "video")?.uri ?? null,
    ...(withDescription ? { description: e.description ?? null } : {}),
  };
}

/** `google:<account>:<calendarId>:<eventId>`; calendar ids contain no ':' but may contain '@' and '.'. */
export function parseEventId(id: string): { provider: string; account: string; calendarId: string; eventId: string } | null {
  const m = /^(google):([^:]+):([^:]+):(.+)$/.exec(id);
  return m ? { provider: m[1]!, account: m[2]!, calendarId: m[3]!, eventId: m[4]! } : null;
}
