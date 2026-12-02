/* Dayline service worker (FR-SH-6 minimal, ADR-034): install, push, notification clicks, and an
 * offline shell. Network first for everything, so a new deploy reaches an open app on its next load;
 * the cache is only the fallback when the network is gone. The API is never cached. */
const SHELL = "dayline-shell-v1";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k !== SHELL) await caches.delete(k);
  await self.clients.claim();
})()));

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/mcp")) return;
  e.respondWith((async () => {
    try {
      const res = await fetch(e.request);
      // Only the app's own pages stand in for the shell: a static page (privacy.html) never replaces it. The theme
      // first-paint script goes with the shell, so an offline reload opens in the chosen theme.
      const appPage = e.request.mode === "navigate" && !url.pathname.endsWith(".html");
      if (res.ok && (appPage || url.pathname.startsWith("/assets/") || url.pathname.startsWith("/icons/") || url.pathname === "/theme-init.js")) {
        const copy = res.clone();
        caches.open(SHELL).then((c) => c.put(e.request.mode === "navigate" ? "/" : e.request, copy));
      }
      return res;
    } catch {
      const hit = await caches.match(e.request.mode === "navigate" ? "/" : e.request);
      return hit ?? Response.error();
    }
  })());
});

// A push is a card that needs the person, or the result of a task they gave the agent (the server decides; ADR-034,
// ADR-060). tag = card id, so an update replaces it. `quietIfOpen`: an open Dayline on this device already says it (its
// own pages, not a static one such as privacy.html). Not in Safari or on iPhone and iPad, which drop a device that gets
// a push and shows nothing: WebKit, so AppleWebKit without Chrome's token.
self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: "Dayline", body: e.data ? e.data.text() : "" }; }
  e.waitUntil((async () => {
    if (d.quietIfOpen && !/AppleWebKit(?!.*Chrome\/)/.test(self.navigator.userAgent)) {
      const open = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      if (open.some((c) => c.visibilityState === "visible" && !new URL(c.url).pathname.endsWith(".html"))) return;
    }
    await self.registration.showNotification(d.title || "Dayline", {
      body: d.body || "", tag: d.tag, renotify: Boolean(d.renotify), icon: "/icons/icon-192.png", badge: "/icons/icon-192.png",
      data: { url: d.url || "/inbox", cardId: d.cardId, version: d.version }, actions: d.actions || [],
    });
  })());
});

// Open (or focus) the card. "Snooze 3 h" snoozes it through the API when it can, else opens it.
// Approve is never offered here: the person must see the payload first (ADR-019).
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const { url, cardId, version } = e.notification.data || {};
  e.waitUntil((async () => {
    if (e.action === "snooze" && cardId && version && (await snooze(cardId, version))) return;
    const target = new URL(url || "/inbox", self.location.origin).href;
    const open = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of open) if (c.url.startsWith(self.location.origin)) { await c.focus(); return c.navigate(target); }
    return self.clients.openWindow(target);
  })());
});

async function snooze(cardId, version) {
  try {
    // /api/me returns the CSRF token (and sets its cookie if missing), so this works without cookieStore.
    const me = await fetch("/api/me", { credentials: "same-origin" });
    if (!me.ok) return false;
    const { csrf, workspaces } = await me.json();
    const ws = workspaces?.[0]?.id;
    if (!csrf || !ws) return false;
    const until = new Date(Date.now() + 3 * 3600_000).toISOString();
    const r = await fetch(`/api/w/${ws}/ops/inbox_act`, {
      method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", "x-csrf": csrf },
      body: JSON.stringify({ card_id: cardId, action: "snooze", until, expected_version: version, idempotency_key: `notif-snooze-${cardId}-${version}` }),
    });
    return r.ok;
  } catch { return false; }
}
