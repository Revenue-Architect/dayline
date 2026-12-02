import { CalendarDays, CalendarRange, FolderKanban, Handshake, Inbox, LayoutDashboard, ListChecks, MessagesSquare, NotebookPen, Receipt, Settings, type LucideIcon } from "lucide-react";

/**
 * Where each module lives in the app (spec W1): its place in the navigation, the link for each of its record types,
 * how the page's search params name the selected record, and whether a link change refreshes it. The rail, the
 * More menu, record links (`hrefOf`), the Assistant's context and live refresh all read this; main.tsx binds the
 * screens and each route's `validateSearch`. Imports no screen and no component.
 */

const q = encodeURIComponent;

/** One record type of a module: what the Assistant calls it, and where it opens. */
export interface RecordLink { noun?: string; href: (id: string) => string }

export const RECORDS = {
  calendar: { event: { noun: "meeting", href: (id: string) => `/calendar?event=${q(id)}` } },
  inbox: { card: { noun: "card", href: (id: string) => `/inbox?view=all&card=${q(id)}` } },
  notes: { note: { noun: "note", href: (id: string) => `/notes?note=${q(id)}` } },
  tasks: { task: { noun: "task", href: (id: string) => `/tasks?task=${q(id)}` } },
  views: { view: { noun: "dashboard", href: (id: string) => `/views?view=${q(id)}` } },
  crm: {
    person: { noun: "person", href: (id: string) => `/crm?tab=people&record=${q(`person:${id}`)}` },
    company: { noun: "company", href: (id: string) => `/crm?tab=companies&record=${q(`company:${id}`)}` },
    deal: { noun: "deal", href: (id: string) => `/crm?tab=deals&record=${q(`deal:${id}`)}` },
  },
  projects: { project: { noun: "project", href: (id: string) => `/projects?project=${q(id)}` } },
  finance: {
    invoice: { noun: "invoice", href: (id: string) => `/finance?tab=invoices&invoice=${q(id)}` },
    // An expense has no page of its own: the link opens the Expenses tab.
    expense: { href: () => `/finance?tab=expenses` },
  },
} as const satisfies Record<string, Record<string, RecordLink>>;

const own = <T extends object>(o: T, k: string): k is Extract<keyof T, string> => Object.hasOwn(o, k);

/** The link for a record type, or null when the module or the type has no page. */
export function recordLink(module: string, type: string): RecordLink | null {
  if (!own(RECORDS, module)) return null;
  const types: Record<string, RecordLink> = RECORDS[module];
  return own(types, type) ? types[type]! : null;
}

/** The record a page has selected, named as a registered entity type (`<module>:<type>`) and id. */
export type Selected = { kind: string; id: string };

/** How each page's search params name its selected record. */
const SELECTED: Record<string, (s: Record<string, unknown>) => Selected | null> = {
  inbox: (s) => (s.card ? { kind: "inbox:card", id: String(s.card) } : null),
  notes: (s) => (s.note ? { kind: "notes:note", id: String(s.note) } : null),
  tasks: (s) => (s.task ? { kind: "tasks:task", id: String(s.task) } : null),
  views: (s) => (s.view ? { kind: "views:view", id: String(s.view) } : null),
  crm: (s) => {
    const r = s.record;
    return typeof r === "string" && r && /^(person|company|deal):./.test(r) ? { kind: `crm:${r.split(":")[0]}`, id: r.slice(r.indexOf(":") + 1) } : null;
  },
  projects: (s) => (s.project ? { kind: "projects:project", id: String(s.project) } : null),
  finance: (s) => (s.invoice ? { kind: "finance:invoice", id: String(s.invoice) } : null),
  calendar: (s) => (s.event ? { kind: "calendar:event", id: String(s.event) } : null),
};

/** The record selected on a surface (the first path segment, "today" for /), if any. */
export function selectedOn(surface: string, search: Record<string, unknown>): Selected | null {
  return own(SELECTED, surface) ? SELECTED[surface]!(search) : null;
}

/** What the Assistant calls a record of this kind (`crm:deal` is "deal"). */
export function nounOf(kind: string): string | undefined {
  const [module = "", type = ""] = kind.split(":");
  return recordLink(module, type)?.noun;
}

export type PlacePath = "/" | "/inbox" | "/calendar" | "/tasks" | "/notes" | "/views" | "/crm" | "/projects" | "/finance" | "/chat" | "/settings";

/** A place in the rail, in rail order. */
export interface Place {
  id: string;
  path: PlacePath;
  label: string;
  icon: LucideIcon;
  /** Shown only while this is true of the modules that are on. */
  shown: (on: (module: string) => boolean) => boolean;
  /** The search a rail link sets (the record params cleared). */
  search?: Record<string, string | undefined>;
  activeOptions?: { exact?: boolean; includeSearch?: boolean };
  /** In the phone bar's More menu, and hidden from the phone bar itself (`rail-extra`). */
  more?: boolean;
  /** After the spacer and the phone Assistant button. */
  foot?: boolean;
}

export const PLACES: readonly Place[] = [
  { id: "today", path: "/", label: "Today", icon: CalendarDays, shown: (on) => on("tasks") || on("notes") || on("calendar"), activeOptions: { exact: true } },
  { id: "inbox", path: "/inbox", label: "Inbox", icon: Inbox, shown: () => true, search: { view: "needs_me", card: undefined }, activeOptions: { includeSearch: false } },
  { id: "calendar", path: "/calendar", label: "Calendar", icon: CalendarRange, shown: (on) => on("calendar"), search: { view: undefined, date: undefined, event: undefined }, more: true },
  { id: "tasks", path: "/tasks", label: "Tasks", icon: ListChecks, shown: (on) => on("tasks"), search: { task: undefined }, more: true },
  { id: "notes", path: "/notes", label: "Notes", icon: NotebookPen, shown: (on) => on("notes"), search: { note: undefined }, more: true },
  { id: "views", path: "/views", label: "Dashboards", icon: LayoutDashboard, shown: (on) => on("views"), search: { view: undefined }, more: true },
  { id: "crm", path: "/crm", label: "CRM", icon: Handshake, shown: (on) => on("crm"), search: { tab: undefined, record: undefined }, more: true },
  { id: "projects", path: "/projects", label: "Projects", icon: FolderKanban, shown: (on) => on("projects"), search: { project: undefined }, more: true },
  { id: "finance", path: "/finance", label: "Finance", icon: Receipt, shown: (on) => on("finance"), search: { tab: undefined, invoice: undefined }, more: true },
  { id: "chat", path: "/chat", label: "Chat", icon: MessagesSquare, shown: () => true },
  { id: "settings", path: "/settings", label: "Settings", icon: Settings, shown: () => true, more: true, foot: true },
];

/**
 * The modules whose pages refresh when a link changes, since a link shows on both ends (Codex L5): every module with
 * record pages.
 */
export const REFRESH_ON_LINK: readonly string[] = Object.keys(RECORDS);
