import { api } from "./api";

/**
 * This device's side of notifications (ADR-034): the service worker, the push subscription, and
 * closing notifications whose card is already dealt with (read state lives on the card, server-side).
 */
export function registerServiceWorker() {
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
  void navigator.serviceWorker.register("/sw.js").catch(() => { /* the app works without it */ });
}

export type PushState = "unsupported" | "insecure" | "denied" | "off" | "on";

export async function pushState(): Promise<PushState> {
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) return "unsupported";
  if (!window.isSecureContext) return "insecure";
  if (Notification.permission === "denied") return "denied";
  const reg = await navigator.serviceWorker.getRegistration();
  return (await reg?.pushManager.getSubscription()) ? "on" : "off";
}

const fromB64Url = (s: string) => {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
};

export async function enablePush(ws: string) {
  if ((await Notification.requestPermission()) !== "granted") throw new Error("Notifications are blocked for Dayline in this browser.");
  const reg = await navigator.serviceWorker.register("/sw.js");
  await navigator.serviceWorker.ready;
  const { publicKey } = await api.pushKey(ws);
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromB64Url(publicKey) });
  const j = sub.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } };
  await api.pushSubscribe(ws, { endpoint: j.endpoint, keys: j.keys });
}

export async function disablePush(ws: string) {
  const sub = await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription();
  if (!sub) return;
  await api.pushUnsubscribe(ws, sub.endpoint).catch(() => {});
  await sub.unsubscribe();
}

/** When the app gains focus: close notifications for cards that are no longer waiting (Chrome allows no silent push). */
export async function closeHandledNotifications(ws: string) {
  const reg = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration() : undefined;
  const shown = (await reg?.getNotifications()) ?? [];
  const forCards = shown.filter((n) => (n.data as { cardId?: string } | null)?.cardId);
  if (!forCards.length) return;
  const waiting = new Set((await api.inbox(ws, "all")).cards.filter((c) => c.state === "open").map((c) => c.id));
  for (const n of forCards) if (!waiting.has((n.data as { cardId: string }).cardId)) n.close();
}
