// The module registry (spec W1): every module page has an entry, and every record link opens the record it names.
import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { PLACES, RECORDS, REFRESH_ON_LINK, nounOf, recordLink, selectedOn } from "../src/lib/module-registry";
import { hrefOf } from "../src/genui/href";

test.skip(({ isMobile }) => isMobile, "reads source and data only");

test("every page in main.tsx is a registry place, and every module with record pages has one", async () => {
  const main = readFileSync(new URL("../src/main.tsx", import.meta.url), "utf8");
  const routes = [...main.matchAll(/createRoute\(\{[\s\S]*?path: "(\/[^"]*)"/g)].map((m) => m[1]!).filter((p) => p !== "*");
  expect(routes.length).toBeGreaterThan(5);
  expect(new Set(routes)).toEqual(new Set(PLACES.map((p) => p.path)));
  for (const module of Object.keys(RECORDS)) expect(PLACES.some((p) => p.path === `/${module}`), module).toBe(true);
});

test("each record link opens its page with that record selected, and hrefOf gives the same link", async () => {
  const ids = ["01JABC", "has:colons:in:it", "spaces & / ? = #"];
  for (const [module, types] of Object.entries(RECORDS)) {
    for (const [type, link] of Object.entries(types)) {
      for (const id of ids) {
        const href = link.href(id);
        expect(hrefOf(`${module}:${type}:${id}`), `${module}:${type}`).toBe(href);
        const url = new URL(href, "http://dayline.test");
        expect(url.pathname).toBe(`/${module}`);
        const search = Object.fromEntries(url.searchParams);
        if (module === "finance" && type === "expense") {
          // An expense has no page: its link opens the Expenses tab with nothing selected.
          expect(href).toBe("/finance?tab=expenses");
          expect(selectedOn(module, search)).toBeNull();
        } else {
          expect(selectedOn(module, search), `${module}:${type} ${id}`).toEqual({ kind: `${module}:${type}`, id });
        }
      }
    }
  }
  expect(hrefOf("tasks:task")).toBeNull();
  expect(hrefOf("nope:task:1")).toBeNull();
  expect(hrefOf("crm:constructor:1")).toBeNull();
  expect(recordLink("crm", "toString")).toBeNull();
});

test("the Assistant's nouns, the rail and More menu order and the refresh scope are as before the registry", async () => {
  expect(Object.fromEntries(["inbox:card", "notes:note", "tasks:task", "views:view", "crm:person", "crm:company", "crm:deal", "projects:project", "finance:invoice", "calendar:event"].map((k) => [k, nounOf(k)])))
    .toEqual({ "inbox:card": "card", "notes:note": "note", "tasks:task": "task", "views:view": "dashboard", "crm:person": "person", "crm:company": "company", "crm:deal": "deal", "projects:project": "project", "finance:invoice": "invoice", "calendar:event": "meeting" });
  expect(PLACES.map((p) => p.label)).toEqual(["Today", "Inbox", "Calendar", "Tasks", "Notes", "Dashboards", "CRM", "Projects", "Finance", "Chat", "Settings"]); // Agent moved into Chat as a panel on 2026-12-01
  expect(PLACES.filter((p) => p.more).map((p) => p.path)).toEqual(["/calendar", "/tasks", "/notes", "/views", "/crm", "/projects", "/finance", "/settings"]);
  const today = PLACES.find((p) => p.id === "today")!;
  const only = (...on: string[]) => (m: string) => on.includes(m);
  expect([today.shown(only()), today.shown(only("tasks")), today.shown(only("notes")), today.shown(only("calendar")), today.shown(only("crm", "views"))]).toEqual([false, true, true, true, false]);
  // Every module with record pages refreshes on a link change (dashboards joined the list on 2026-11-29).
  expect(new Set(REFRESH_ON_LINK)).toEqual(new Set(["tasks", "notes", "inbox", "crm", "projects", "finance", "calendar", "views"]));
});
