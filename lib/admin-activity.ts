// Background refresh on /admin/orders keeps the Neon compute awake: Neon only
// scales to zero after five minutes without queries. Pause the admin-only
// timers while nobody is using the page; order creation, payment callbacks,
// Pancake webhooks, the retry queue and the daily cron do not depend on them.
export const ADMIN_IDLE_PAUSE_MS = 5 * 60 * 1000;

// Events that count as "someone is using the admin page". Listened to in the
// capture phase so scrolling inside inner panels also counts.
export const ADMIN_ACTIVITY_EVENTS = [
  "pointerdown",
  "pointermove",
  "keydown",
  "wheel",
  "scroll",
  "touchstart",
  "focus"
] as const;

export function isAdminAutoSyncActive(input: {
  now: number;
  lastActivityAt: number;
  visibilityState: string;
}) {
  if (input.visibilityState === "hidden") return false;
  return input.now - input.lastActivityAt < ADMIN_IDLE_PAUSE_MS;
}
