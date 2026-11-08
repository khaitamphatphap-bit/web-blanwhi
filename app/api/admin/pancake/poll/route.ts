import { NextResponse } from "next/server";
import { canCreatePancakeOrder } from "@/lib/order-readiness";
import { readOrders } from "@/lib/orders";
import { ExceptionHandler } from "@/lib/pancake/exception-handler";
import { OrderSyncService } from "@/lib/pancake/order-sync-service";
import { QueueHandler } from "@/lib/pancake/queue-handler";
import { refreshMissingPancakeTracking } from "@/lib/pancake/tracking-refresh";
import { expireStaleZaloPayReservations, reconcilePendingZaloPayPayments } from "@/lib/zalopay-reservation";
import { reconcileUnappliedZaloPayReceipts } from "@/lib/zalopay-payment-receipts";
import { processOrderBackgroundJob } from "@/lib/order-background-jobs";
import { flushDatabaseBackupOutbox } from "@/lib/data-store";
import { connectionConfigured, pancakeConnection, pancakeConnectionForOrder } from "@/lib/pancake/connections";
import { PancakeService } from "@/lib/pancake/pancake-service";
import { OrderService } from "@/lib/services/order-service";
import type { ShopOrder } from "@/lib/types";

const finalShippingStatuses = new Set(["delivered", "returning", "returned", "cancelled"]);

function rotatingBatch<T>(items: T[], limit: number, bucketMs = 10 * 60_000) {
  if (items.length <= limit) return items;
  const start = (Math.floor(Date.now() / bucketMs) * limit) % items.length;
  const rotated = [...items.slice(start), ...items.slice(0, start)];
  return rotated.slice(0, limit);
}

function missingPancakeOrders(orders: ShopOrder[]) {
  const recoveryCutoff = Date.now() - 15 * 60_000;
  return rotatingBatch(orders.filter((order) => (
    canCreatePancakeOrder(order)
    && order.status !== "cancelled"
    && order.deliveryType !== "express"
    && !String(order.pancakeOrderId || "").trim()
    && (!Number.isFinite(Date.parse(order.createdAt || "")) || Date.parse(order.createdAt || "") <= recoveryCutoff)
  )), 5);
}

function activeExpressOrders(orders: ShopOrder[]) {
  return rotatingBatch(orders.filter((order) => (
    order.deliveryType === "express"
    && order.status !== "cancelled"
    && Boolean(order.deliveryOrderId)
    && !finalShippingStatuses.has(order.shippingStatus || "")
  )), 5);
}

async function runMaintenance(request: Request, source: "cron" | "admin") {
  try {
    const errors: Array<{ step: string; message: string }> = [];
    const runStep = async <T>(step: string, action: () => Promise<T>, fallback: T): Promise<T> => {
      try {
        return await action();
      } catch (error) {
        const message = ExceptionHandler.message(error);
        errors.push({ step, message });
        console.error(`[BLANWHI maintenance:${source}] ${step}: ${message}`);
        return fallback;
      }
    };
    // Drain durable customer-facing work first. The bounded batch prevents a
    // historical backlog from consuming the whole cron invocation.
    // Each order update holds an advisory-lock connection while it reads and
    // writes the authoritative record. Keep the durable queue sequential so a
    // small serverless Postgres pool always has capacity for those operations.
    const queue = await runStep("queue", () => QueueHandler.process(processOrderBackgroundJob, { limit: 20, concurrency: 1 }), { completed: 0, remaining: -1 });
    const paymentReservations = await runStep("zalopay-reservations", () => expireStaleZaloPayReservations(Date.now(), { limit: 10, queryTimeoutMs: 2500, syncPos: false }), null);
    const paymentReceipts = await runStep("zalopay-receipts", () => reconcileUnappliedZaloPayReceipts(), null);
    const pendingPayments = await runStep("zalopay-pending", () => reconcilePendingZaloPayPayments(Date.now(), { limit: 10, queryTimeoutMs: 2500, syncPos: false }), null);
    const cancelOnly = new URL(request.url).searchParams.get("cancelOnly") === "1";
    const connectionIds = (["shop-1", "shop-2"] as const).filter((id) => connectionConfigured(pancakeConnection(id)));
    const maintenanceOrders = await runStep("maintenance-orders", () => readOrders(), [] as ShopOrder[]);
    const cancellations = [];
    for (const id of connectionIds) {
      cancellations.push(await runStep(`pancake-cancellations:${id}`, () => new OrderSyncService(new PancakeService(id)).reconcileCancellations({
        limit: 10,
        localOrders: maintenanceOrders
      }), null));
    }
    const backups = await runStep("database-backups", () => flushDatabaseBackupOutbox(20), -1);
    if (cancelOnly) return NextResponse.json({ ok: errors.length === 0, retryScheduled: errors.length > 0, errors, paymentReservations, paymentReceipts, pendingPayments, cancellations, queue, backups });

    let restoredOrders = 0;
    for (const order of missingPancakeOrders(maintenanceOrders)) {
      const restored = await runStep(`pancake-restore:${order.code}`, async () => {
        await new OrderSyncService(new PancakeService(pancakeConnectionForOrder(order))).create(order);
        return true;
      }, false);
      if (restored) restoredOrders += 1;
    }

    const inventory = { mode: "independent", skipped: true, message: "Kho website và Pancake được nhập riêng." };
    const orders = [];
    for (const id of connectionIds) {
      orders.push(await runStep(`pancake-orders:${id}`, () => new OrderSyncService(new PancakeService(id)).pollStatuses({
        detailLimit: 20,
        remotePageLimit: 2,
        localOrders: maintenanceOrders
      }), null));
    }

    const latestOrders = await runStep("tracking-orders", () => readOrders(), maintenanceOrders);
    const beforeTracking = new Map(latestOrders.map((order) => [order.code, order.trackingCode || ""]));
    const trackingRefreshed = await runStep("pancake-tracking", () => refreshMissingPancakeTracking(latestOrders, {
      force: true,
      limit: 6,
      timeoutMs: 6000,
      rotate: true,
      source: source === "admin" ? "Admin đối soát thủ công" : "Cron bảo trì"
    }), latestOrders);
    const trackingUpdated = trackingRefreshed.filter((order) => order.trackingCode && order.trackingCode !== beforeTracking.get(order.code)).length;

    let expressUpdated = 0;
    for (const order of activeExpressOrders(latestOrders)) {
      const updated = await runStep(`express-tracking:${order.code}`, async () => {
        await new OrderService().trackExpressDelivery(order.code);
        return true;
      }, false);
      if (updated) expressUpdated += 1;
    }

    return NextResponse.json({
      ok: errors.length === 0,
      source,
      retryScheduled: errors.length > 0,
      errors,
      paymentReservations,
      paymentReceipts,
      pendingPayments,
      cancellations,
      backups,
      inventory,
      orders,
      queue,
      restoredOrders,
      trackingUpdated,
      expressUpdated
    });
  } catch (error) {
    const normalized = ExceptionHandler.normalize(error);
    return NextResponse.json({ error: normalized.message, code: normalized.code }, { status: normalized.status });
  }
}

export async function GET(request: Request) {
  const auth = request.headers.get("authorization") || "";
  const secret = process.env.CRON_SECRET || "";
  if (secret && auth !== `Bearer ${secret}`) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  return runMaintenance(request, "cron");
}

export async function POST(request: Request) {
  if (request.headers.get("x-blanwhi-admin-action") !== "reconcile-now") {
    return NextResponse.json({ error: "Admin action header required" }, { status: 403 });
  }
  return runMaintenance(request, "admin");
}
