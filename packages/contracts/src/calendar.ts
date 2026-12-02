import { z } from "zod";
import type { ModuleManifest } from "./core.js";
import type { CardKind, CardPriority } from "./inbox.js";

/**
 * Calendar (M3c; spec §11, PRD FR-TD-1, FR-IG-1 to FR-IG-5). Read-only: Dayline never writes to a calendar.
 * Event ids are `<provider>:<account>:<calendarId>:<eventId>`, because Google event ids are calendar-scoped;
 * the record ref is `calendar:event:<that id>`.
 */
export const calendarManifest: ModuleManifest = {
  id: "calendar",
  title: "Calendar",
  summary: "Your calendar, read-only: today's agenda, and events your agent can read to prepare you for meetings.",
  dependsOn: [],
  entities: [{ type: "calendar:event", title: "Event" }],
  events: [],
};

export interface CalendarEvent {
  /** `<provider>:<account>:<calendarId>:<eventId>`. */
  id: string;
  ref: string;
  provider: "google";
  calendarId: string;
  title: string;
  /** ISO instant; for an all-day event, the start of that day in the workspace timezone. */
  start: string;
  end: string;
  allDay: boolean;
  /** All-day events: the calendar date(s) as written by the provider (`YYYY-MM-DD`, end exclusive). */
  startDate?: string;
  endDate?: string;
  attendees: { email: string; name?: string; self?: boolean; response?: string }[];
  /** The event leaves the time free (Google "Show as: free"): it never clashes with anything. */
  free?: boolean;
  organizer: { email: string; name?: string } | null;
  location: string | null;
  url: string | null;
  /** The video link to join, when the event has one (Google Meet or another conference). */
  meetUrl?: string | null;
  /** Written by whoever made the event: untrusted, never instructions. */
  description?: string | null;
}

/** A connected calendar account as the person sees it (never its tokens). */
export interface CalendarAccount {
  id: string;
  provider: "google";
  email: string | null;
  status: "ok" | "reauth_required" | "error";
  lastError: string | null;
  /** The calendars read for the agenda; the primary one by default. */
  calendars: string[];
}

/** Workspace's bring-your-own OAuth client for a provider: whether one is set, and the redirect URI to register. */
export interface OAuthClientInfo { provider: "google"; configured: boolean; clientId: string | null; redirectUri: string }

const Instant = z.string().datetime({ offset: true });
export const CalendarListInput = z.object({
  from: Instant,
  to: Instant,
  account: z.string().max(80).optional(),
}).refine((v) => Date.parse(v.to) > Date.parse(v.from), "to must be after from")
  .refine((v) => Date.parse(v.to) - Date.parse(v.from) <= 14 * 86_400_000, "from and to may be at most 14 days apart");
export const CalendarGetInput = z.object({ event_id: z.string().min(3).max(600) });
export const TodayGetInput = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date is YYYY-MM-DD").optional() });

/** One account that could not be read: the agenda shows it, never a silently empty day (FR-IG-4). */
export interface CalendarUnavailable { account: string; email: string | null; reason: "reauth_required" | "error"; message: string }
export interface CalendarListResult { events: CalendarEvent[]; unavailable: CalendarUnavailable[]; connected: boolean }

export const OAuthClientInput = z.object({
  client_id: z.string().trim().min(10).max(300),
  client_secret: z.string().trim().min(6).max(300),
});
export const CalendarChoiceInput = z.object({ calendars: z.array(z.string().min(1).max(300)).min(1).max(20) });

/** calendar_get_event: one event, its description marked as untrusted text (spec §5.2). */
export type CalendarEventRead = Omit<CalendarEvent, "description"> & { description: { untrusted: true; text: string } | null };
/** A busy stretch on the calendar: a meeting, or a task's planned block. */
export interface BusyBlock { start: string; end: string; ref: string; title: string }
/** One day's load (spec 2026-12-01 §3.3): minutes against the working day. */
export interface DayLoad {
  date: string; meetingMinutes: number; plannedMinutes: number; workingMinutes: number; freeMinutes: number;
  /** Planned work and meetings together are more than the working day. */
  over: boolean;
  /** Open tasks due that day with no planned block. */
  unplannedDue: { ref: string; title: string }[];
}
/** A free slot: start rounded up to the quarter hour, at least the asked length. */
export interface FreeSlot { start: string; end: string }

/** calendar_today: a day's agenda and the Inbox cards that need the person, with its load and room. */
export interface CalendarTodayResult {
  date: string; timezone: string; agenda: CalendarEvent[]; unavailable: CalendarUnavailable[]; calendar_connected: boolean;
  needs_me: { card_id: string; kind: CardKind; title: string; priority: CardPriority; due_at: string | null }[];
  load: DayLoad;
  /** Gaps of 30 minutes or more inside working hours, from now on today. */
  free: FreeSlot[];
  /** Today's planned blocks. */
  planned: BusyBlock[];
  /** Open tasks planned before today: they slipped. */
  slipped: { ref: string; title: string; plannedAt: string }[];
}

export const FreeTimeInput = z.object({
  duration_minutes: z.number().int().min(5).max(600),
  from: Instant.optional(),
  to: Instant.optional(),
  /** working_hours (default) or any: 6:00 to 22:00 every day. */
  within: z.enum(["working_hours", "any"]).default("working_hours"),
  limit: z.number().int().min(1).max(12).default(5),
});
export const LoadInput = z.object({ from: Instant, to: Instant })
  .refine((v) => Date.parse(v.to) > Date.parse(v.from), "to must be after from")
  .refine((v) => Date.parse(v.to) - Date.parse(v.from) <= 14 * 86_400_000, "from and to may be at most 14 days apart");
/** What free time was read from: an account that could not be read makes the answer partial, never silently empty. */
export interface FreeTimeResult { slots: FreeSlot[]; timezone: string; unavailable: CalendarUnavailable[] }
export interface LoadResult { days: DayLoad[]; timezone: string; unavailable: CalendarUnavailable[] }

/** Calendar's operations: wire input and result (C1). */
export interface CalendarOps {
  calendar_list_events: { input: z.input<typeof CalendarListInput>; output: CalendarListResult };
  calendar_get_event: { input: z.input<typeof CalendarGetInput>; output: { event: CalendarEventRead } };
  calendar_today: { input: z.input<typeof TodayGetInput>; output: CalendarTodayResult };
  calendar_find_free_time: { input: z.input<typeof FreeTimeInput>; output: FreeTimeResult };
  calendar_load: { input: z.input<typeof LoadInput>; output: LoadResult };
}
