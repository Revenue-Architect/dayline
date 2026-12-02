// web-push 4.0.0 ships ESM without types. Only what Dayline uses (src/core/notify.ts).
declare module "web-push" {
  export interface PushSubscription { endpoint: string; keys: { p256dh: string; auth: string } }
  export interface SendOptions {
    vapidDetails: { subject: string; publicKey: string; privateKey: string };
    TTL?: number;
    urgency?: "very-low" | "low" | "normal" | "high";
    topic?: string;
  }
  export function sendNotification(subscription: PushSubscription, payload: string, options: SendOptions): Promise<{ statusCode: number; body: string }>;
  export function generateVAPIDKeys(): { publicKey: string; privateKey: string };
  export function generateRequestDetails(subscription: PushSubscription, payload: string, options: SendOptions): { method: string; headers: Record<string, string>; body: Buffer; endpoint: string };
}
