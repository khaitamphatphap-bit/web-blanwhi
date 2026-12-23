import { after } from "next/server";
import { processOrderBackgroundJob } from "@/lib/order-background-jobs";
import { syncVerifiedOrderToPos } from "@/lib/payment-confirmation";
import { pancakeConnectionForOrder } from "@/lib/pancake/connections";
import { QueueHandler } from "@/lib/pancake/queue-handler";
import type { ShopOrder } from "@/lib/types";

// Saves the job before replying, then sends after the response. If the server
// stops in between, the saved job is retried later.
export async function schedulePaidOrderSync(order: ShopOrder) {
  if (order.status !== "paid" || order.pancakeOrderId) return;
  const queued = await QueueHandler.enqueue("order.create", {
    orderCode: order.code,
    pancakeConnectionId: pancakeConnectionForOrder(order)
  }).catch(() => null);
  after(async () => {
    const synced = await syncVerifiedOrderToPos(order);
    if (queued && (synced.pancakeOrderId || synced.pancakeStatus === "packing")) await QueueHandler.remove(queued.id);
  });
}

let nextRetryAt = 0;

// Cron is rare by design, so a checkout that just reached Pancake also resends
// a few older failed jobs. Refunds stay with the cron and the admin.
export async function retryDueOrderJobs() {
  const now = Date.now();
  if (now < nextRetryAt) return;
  nextRetryAt = now + 15_000;
  await QueueHandler.drain(processOrderBackgroundJob, {
    limit: 4,
    concurrency: 2,
    budgetMs: 10_000,
    // Give the request that created the job time to finish it first.
    eligible: (job, at) => job.type !== "zalopay.refund" && Date.parse(job.createdAt) <= at - 3 * 60_000
  });
}
