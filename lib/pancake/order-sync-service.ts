import { withExclusiveLease } from "@/lib/data-store";
import { findOrderByCode, readOrders, readOrdersByPancakeId, updateOrder } from "@/lib/orders";
import { canCreatePancakeOrder } from "@/lib/order-readiness";
import { ExceptionHandler, isRateLimited } from "@/lib/pancake/exception-handler";
import { PancakeIntegrationError } from "@/lib/pancake/exception-handler";
import { InventoryService } from "@/lib/pancake/inventory-service";
import { PancakeLogger } from "@/lib/pancake/logger";
import { PancakeService } from "@/lib/pancake/pancake-service";
import { applyConnectionProductLinks } from "@/lib/pancake/connection-product-links";
import { QueueHandler } from "@/lib/pancake/queue-handler";
import type { ShippingStatus, ShopOrder } from "@/lib/types";
import { mapPancakeStatus, pancakeOrderDiscount } from "@/lib/pancake/domain";
import { shortOrderCode } from "@/lib/order-code";
import { pancakeConnectionForOrder } from "@/lib/pancake/connections";
import { extractPancakeTracking } from "@/lib/pancake/tracking";

function validPancakeOrderId(value: unknown) {
  const candidate = typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
  if (!candidate || /^(BLW-|BLANWHI:|\[object Object\]$)/i.test(candidate)) return "";
  return candidate;
}

function externalId(payload: Record<string, unknown>) {
  const record = (payload.data && typeof payload.data === "object" ? payload.data : payload) as Record<string, unknown>;
  const order = (record.order && typeof record.order === "object" ? record.order : record) as Record<string, unknown>;
  return validPancakeOrderId(
    deepValue(payload, ["system_id"])
      || order.id
      || order._id
      || order.order_id
      || order.display_id
      || order.system_id
      || record.id
      || record._id
      || record.order_id
      || record.display_id
      || record.system_id
  );
}

function pancakeOrderId(order: ShopOrder) {
  return validPancakeOrderId(order.pancakeOrderId || "");
}

const shippingProgress: Partial<Record<ShippingStatus, number>> = {
  unknown: 0,
  not_created: 0,
  awaiting_creation: 1,
  finding_driver: 1,
  ready_to_ship: 2,
  driver_assigned: 2,
  shipping: 3,
  delivery_failed: 3,
  returning: 3,
  delivered: 4,
  returned: 4,
  cancelled: 4
};

function latestShippingStatus(current: ShippingStatus | undefined, incoming: ShippingStatus | undefined) {
  if (!incoming || incoming === "unknown") return current;
  if (!current || current === "unknown") return incoming;
  if (["cancelled", "returning", "returned", "delivery_failed"].includes(incoming)) return incoming;
  if (["delivered", "returned", "cancelled"].includes(current)) return current;
  return (shippingProgress[incoming] || 0) >= (shippingProgress[current] || 0) ? incoming : current;
}

function remoteRecords(payload: unknown): Record<string, unknown>[] {
  if (Array.isArray(payload)) return payload.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"));
  if (!payload || typeof payload !== "object") return [];
  const record = payload as Record<string, unknown>;
  for (const key of ["orders", "data", "items"]) {
    const nested = remoteRecords(record[key]);
    if (nested.length) return nested;
  }
  return [];
}

function value(payload: Record<string, unknown>, keys: string[]) {
  const nested = (payload.data && typeof payload.data === "object" ? payload.data : payload) as Record<string, unknown>;
  const order = (nested.order && typeof nested.order === "object" ? nested.order : nested) as Record<string, unknown>;
  for (const key of keys) if (order[key] !== undefined && order[key] !== null) return String(order[key]);
  return "";
}

function numericValue(payload: Record<string, unknown>, keys: string[]) {
  const candidate = Number(value(payload, keys));
  return Number.isFinite(candidate) ? Math.max(0, Math.floor(candidate)) : null;
}

function deepValue(payload: unknown, keys: string[], depth = 0): string {
  if (!payload || typeof payload !== "object" || depth > 5) return "";
  const record = payload as Record<string, unknown>;
  for (const key of keys) {
    const candidate = record[key];
    if ((typeof candidate === "string" || typeof candidate === "number") && String(candidate).trim()) return String(candidate).trim();
    if (candidate && typeof candidate === "object") {
      const nested = candidate as Record<string, unknown>;
      for (const nestedKey of ["value", "code", "tracking_code", "trackingCode", "extend_code", "tracking_number", "tracking_no"]) {
        const nestedCandidate = nested[nestedKey];
        if ((typeof nestedCandidate === "string" || typeof nestedCandidate === "number") && String(nestedCandidate).trim()) {
          return String(nestedCandidate).trim();
        }
      }
    }
  }
  for (const candidate of Object.values(record)) {
    if (Array.isArray(candidate)) {
      for (const item of candidate) {
        const found = deepValue(item, keys, depth + 1);
        if (found) return found;
      }
    } else {
      const found = deepValue(candidate, keys, depth + 1);
      if (found) return found;
    }
  }
  return "";
}

function findSpxTrackingCode(payload: unknown, depth = 0): string {
  if (payload === null || payload === undefined || depth > 7) return "";
  if (typeof payload === "string" || typeof payload === "number") {
    return String(payload).match(/\bSPXVN\d{10,}\b/i)?.[0]?.toUpperCase() || "";
  }
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const found = findSpxTrackingCode(item, depth + 1);
      if (found) return found;
    }
    return "";
  }
  if (typeof payload === "object") {
    for (const item of Object.values(payload as Record<string, unknown>)) {
      const found = findSpxTrackingCode(item, depth + 1);
      if (found) return found;
    }
  }
  return "";
}

function logisticsShippingStatus(payload: unknown) {
  const raw = deepValue(payload, [
    "shipping_status",
    "delivery_status",
    "shipment_status",
    "logistics_status",
    "partner_status",
    "shipping_state",
    "delivery_state"
  ]).toLowerCase().replace(/\s+/g, "_");
  if (!raw) return undefined;
  if (/delivered|delivery_success|giao_thành_công|giao_hàng_thành_công|đã_giao/.test(raw)) return "delivered" as const;
  if (/returning|return_in_progress|đang_hoàn/.test(raw)) return "returning" as const;
  if (/returned|return_completed|hoàn_hàng/.test(raw)) return "returned" as const;
  if (/cancelled|canceled|đã_hủy|hủy_đơn/.test(raw)) return "cancelled" as const;
  if (/delivery_failed|failed_delivery|giao_thất_bại|giao_không_thành_công/.test(raw)) return "delivery_failed" as const;
  if (/shipping|delivering|in_transit|picked_up|handed_over|đang_giao|đã_lấy_hàng|đã_bàn_giao/.test(raw)) return "shipping" as const;
  if (/driver_assigned|courier_assigned|shipper_assigned|đã_có_tài_xế/.test(raw)) return "driver_assigned" as const;
  if (/finding_driver|searching_driver|đang_tìm_tài_xế/.test(raw)) return "finding_driver" as const;
  if (/ready_to_ship|ready_for_pickup|awaiting_pickup|chờ_lấy_hàng|chờ_bàn_giao/.test(raw)) return "ready_to_ship" as const;
  return undefined;
}

function shippingUpdate(payload: unknown, includeReadyStatus = true) {
  const tracking = extractPancakeTracking(payload);
  const trackingCode = tracking.trackingCode;
  const trackingUrl = tracking.trackingUrl;
  const carrier = tracking.carrier || deepValue(payload, ["partner_name", "shipping_partner", "carrier", "carrier_name"]);
  const carrierLabel = /vtp|viettel/i.test(carrier)
    ? "ViettelPost"
    : /spx|shopee\s*x?press/i.test(carrier)
    ? "SPX Express"
    : (carrier || "SPX Express");
  const liveStatus = logisticsShippingStatus(payload);
  const synchronizedStatus = liveStatus || (trackingCode && includeReadyStatus ? "ready_to_ship" as const : undefined);
  const liveMessage: Partial<Record<ShippingStatus, string>> = {
    finding_driver: "Đang tìm tài xế nhận đơn.",
    driver_assigned: "Đơn vị vận chuyển đã phân công tài xế.",
    ready_to_ship: `Đã tạo vận đơn ${carrierLabel}, chờ đơn vị vận chuyển nhận hàng.`,
    shipping: `${carrierLabel} đã nhận hàng và đang vận chuyển.`,
    delivered: "Đơn hàng đã được giao thành công.",
    delivery_failed: "Lần giao hàng gần nhất chưa thành công.",
    returning: "Đơn hàng đang được hoàn về shop.",
    returned: "Đơn hàng đã được hoàn về shop.",
    cancelled: "Vận đơn đã được hủy."
  };
  return {
    ...(trackingCode ? { trackingCode } : {}),
    ...(trackingUrl ? { deliveryTrackingUrl: trackingUrl } : {}),
    shippingCarrier: carrierLabel,
    ...(synchronizedStatus ? { shippingStatus: synchronizedStatus } : {}),
    shippingMessage: (liveStatus && liveMessage[liveStatus]) || (trackingCode
      ? `Đã tạo vận đơn ${carrierLabel}, chờ đơn vị vận chuyển nhận hàng.`
      : "Đơn hàng đang được đóng gói.")
  };
}

function hasShippingDetails(payload: unknown) {
  return Boolean(deepValue(payload, [
    "partner_name",
    "shipping_partner",
    "carrier",
    "carrier_name",
    "tracking_number",
    "tracking_no",
    "tracking_code",
    "waybill_no",
    "waybill_code",
    "shipment_code",
    "shipping_code",
    "bill_code",
    "label_id",
    "extend_code",
    "tracking_id",
    "partner_order_code",
    "shipping_order_id",
    "logistics_order_id",
    "partner_order_id",
    "order_number",
    "order_number_vtp",
    "partner_order_number",
    "shipping_order_code",
    "logistics_code",
    "waybill",
    "tracking_url",
    "trackingUrl",
    "tracking_link",
    "trackingLink"
  ]));
}

function hasTrackingCode(payload: unknown) {
  return Boolean(extractPancakeTracking(payload).trackingCode);
}

export class OrderSyncService {
  constructor(private readonly pancake = new PancakeService()) {}

  private owns(order: ShopOrder) {
    return pancakeConnectionForOrder(order) === this.pancake.connectionId();
  }

  private assertOwns(order: ShopOrder) {
    if (!this.owns(order)) {
      throw new PancakeIntegrationError(
        `Đơn ${order.code} thuộc ${pancakeConnectionForOrder(order)}, không được xử lý bằng ${this.pancake.connectionId()}.`,
        "PANCAKE_CONNECTION_MISMATCH",
        409,
        false
      );
    }
  }

  private async reconcileFreeShippingDiscount(order: ShopOrder, providerOrderId: string, remote: Record<string, unknown>) {
    const shippingDiscount = Math.max(0, Math.floor(Number(order.shippingDiscount) || 0));
    if (!shippingDiscount) return remote;
    const remoteStatus = mapPancakeStatus(value(remote, ["status", "order_status", "state"])).pancakeStatus;
    if (["shipping", "completed", "cancelled", "returned"].includes(remoteStatus || "")) return remote;

    const expectedDiscount = pancakeOrderDiscount(order);
    const expectedTotal = Math.max(0, Math.floor(Number(order.total) || 0));
    const pricingMatches = (payload: Record<string, unknown>) => (
      numericValue(payload, ["total_discount"]) === expectedDiscount
      && numericValue(payload, ["total_price_after_sub_discount"]) === expectedTotal
    );
    if (pricingMatches(remote)) return remote;

    let verified = await this.pancake.updateOrderDiscount(providerOrderId, expectedDiscount);
    for (let attempt = 0; attempt < 3 && !pricingMatches(verified); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
      verified = await this.pancake.order(providerOrderId);
    }
    const verifiedDiscount = numericValue(verified, ["total_discount"]);
    const verifiedTotal = numericValue(verified, ["total_price_after_sub_discount"]);
    if (verifiedDiscount !== expectedDiscount || verifiedTotal !== expectedTotal) {
      throw new PancakeIntegrationError(
        `Pancake chưa ghi nhận đúng giảm phí ship: giảm ${verifiedDiscount ?? "không rõ"}/${expectedDiscount}, tổng ${verifiedTotal ?? "không rõ"}/${expectedTotal}.`,
        "PANCAKE_PRICING_MISMATCH",
        502,
        true
      );
    }
    await PancakeLogger.write("info", "order.pricing", `Đã xác minh Pancake giảm ${expectedDiscount}đ và tổng cuối ${expectedTotal}đ.`, order.code);
    return verified;
  }

  private async refreshItemLinks(order: ShopOrder) {
    const routed = await applyConnectionProductLinks(order, this.pancake.connectionId());
    if (JSON.stringify(routed.items) === JSON.stringify(order.items)) return order;
    return await updateOrder(order.code, { items: routed.items }) || routed;
  }

  async reconcileExisting(order: ShopOrder) {
    this.assertOwns(order);
    const knownId = pancakeOrderId(order);
    let existing: Record<string, unknown> | null = null;
    if (knownId) {
      try {
        existing = await this.pancake.order(knownId);
      } catch (error) {
        await PancakeLogger.write("error", "order.detail", `Chưa đọc được chi tiết đơn Pancake bằng ID: ${ExceptionHandler.message(error)}`, order.code);
      }
    }
    if (!existing) existing = await this.pancake.findOrder(order.code, order.customer.phone);
    if (!existing) return order;
    const existingId = externalId(existing) || knownId;
    let remotePayload = existing;
    if (existingId && !knownId) {
      try {
        remotePayload = await this.pancake.order(existingId);
      } catch (error) {
        await PancakeLogger.write("error", "order.detail", `Chưa đọc được chi tiết đơn Pancake: ${ExceptionHandler.message(error)}`, order.code);
      }
    }
    if (existingId) remotePayload = await this.reconcileFreeShippingDiscount(order, existingId, remotePayload);
    const systemId = deepValue(remotePayload, ["system_id"]);
    if (systemId && !hasTrackingCode(remotePayload)) {
      try {
        const trackingPayload = await this.pancake.tracking(systemId);
        remotePayload = { order_details: remotePayload, tracking_lookup: trackingPayload };
      } catch (error) {
        await PancakeLogger.write("error", "order.tracking", `Chưa đọc được mã vận đơn Pancake/SPX: ${ExceptionHandler.message(error)}`, order.code);
      }
    }
    const targetPosOrderCode = this.pancake.posOrderCode(order.code);
    const remoteOrderCode = value(existing, ["custom_id", "partner_order_id", "order_code", "code"])
      .replace(/^BLANWHI:/i, "")
      .trim()
      .toUpperCase();
    let posOrderCodeUpdated = remoteOrderCode === targetPosOrderCode;
    if (existingId && !posOrderCodeUpdated) {
      try {
        await this.pancake.updateOrderCode(existingId, targetPosOrderCode);
        posOrderCodeUpdated = true;
        await PancakeLogger.write("info", "order.code", `Đã đổi mã đơn Pancake thành ${targetPosOrderCode}.`, order.code);
      } catch (error) {
        await PancakeLogger.write("error", "order.code", `Chưa đổi được mã đơn Pancake: ${ExceptionHandler.message(error)}`, order.code);
        if (this.pancake.requiresSpxSafeOrderCode()) throw error;
      }
    }
    const existingCarrier = deepValue(remotePayload, ["partner_name", "shipping_partner", "carrier", "carrier_name"]);
    let spxAssigned = /spx|shopee\s*x?press/i.test(existingCarrier);
    const mayChangeCarrier = !["shipping", "delivered", "delivery_failed", "returning", "returned", "cancelled"].includes(order.shippingStatus || "");
    if (order.deliveryType !== "express" && existingId && mayChangeCarrier && !spxAssigned) {
      try {
        await this.pancake.assignSpxPartner(existingId);
        spxAssigned = true;
        await PancakeLogger.write("info", "order.shipping", "Đã chuyển đơn Pancake sang SPX Express.", order.code);
      } catch (error) {
        await PancakeLogger.write("error", "order.shipping", `Chưa chuyển được đơn Pancake sang SPX Express: ${ExceptionHandler.message(error)}`, order.code);
        throw error;
      }
    }
    const remoteStatus = value(remotePayload, ["status", "order_status", "state"]) || value(existing, ["status", "order_status", "state"]);
    const mapped = mapPancakeStatus(remoteStatus);
    const logisticsStatus = logisticsShippingStatus(remotePayload);
    const synchronizedShippingStatus = latestShippingStatus(order.shippingStatus, logisticsStatus || mapped.shippingStatus);
    if (mapped.release && order.inventoryReservationApplied && !order.inventoryReservationReleased) {
      await new InventoryService().releaseOrder(order);
    }
    const updated = await updateOrder(order.code, {
      pancakeOrderId: existingId || pancakeOrderId(order),
      ...(posOrderCodeUpdated ? { posOrderCode: targetPosOrderCode } : {}),
      ...(mapped.status === "cancelled" && order.status !== "cancelled" ? { status: "cancelled" as const } : {}),
      ...(mapped.pancakeStatus ? { pancakeStatus: mapped.pancakeStatus } : {}),
      ...(order.deliveryType !== "express" && hasShippingDetails(remotePayload)
        ? shippingUpdate(remotePayload, !logisticsStatus && (!mapped.shippingStatus || ["unknown", "not_created"].includes(mapped.shippingStatus)))
        : order.deliveryType !== "express" && spxAssigned
          ? { shippingCarrier: "SPX Express", shippingMessage: "Đã chuyển sang SPX Express, đang nhận mã vận đơn." }
          : {}),
      ...(synchronizedShippingStatus && order.deliveryType !== "express" ? { shippingStatus: synchronizedShippingStatus } : {}),
      inventoryReservationReleased: Boolean(order.inventoryReservationReleased || mapped.release),
      externalSync: { ...order.externalSync, pancake: `Đã tồn tại trên Pancake${existingId ? ` #${existingId}` : ""}`, lastSyncedAt: new Date().toISOString() }
    });
    await PancakeLogger.write("info", "order.idempotency", "Đã nhận lại ID của đơn có sẵn trên Pancake.", order.code);
    return updated || order;
  }

  // The payment callback, the customer's return page and the retry queue can all
  // send the same order at once. Searching Pancake first cannot stop that: each
  // finds nothing and creates its own copy. Only one sender may run per order.
  async create(order: ShopOrder, enqueueOnFailure = true): Promise<ShopOrder> {
    this.assertOwns(order);
    return withExclusiveLease(
      `pancake-create:${order.code.trim().toUpperCase()}`,
      async (waited) => {
        if (waited) {
          const sent = await findOrderByCode(order.code);
          if (sent && pancakeOrderId(sent)) return sent;
        }
        return this.createExclusive(order, enqueueOnFailure);
      },
      async () => {
        throw new PancakeIntegrationError("Đơn đang được một tiến trình khác gửi sang Pancake.", "ORDER_SYNC_IN_PROGRESS", 409, true);
      }
    );
  }

  private async createExclusive(order: ShopOrder, enqueueOnFailure: boolean) {
    const latest = await findOrderByCode(order.code);
    if (latest?.status === "cancelled") return latest;
    const current = await this.refreshItemLinks(latest || order);
    if (!canCreatePancakeOrder(current)) {
      return await updateOrder(order.code, {
        externalSync: {
          ...(latest || order).externalSync,
          pancake: "Chờ thanh toán - chưa gửi Pancake",
          lastSyncedAt: new Date().toISOString()
        }
      }) || latest || order;
    }
    if (pancakeOrderId(current)) return this.reconcileExisting(current);
    try {
      const existing = await this.pancake.findOrder(current.code, current.customer.phone);
      if (existing) {
        const existingStatus = mapPancakeStatus(value(existing, ["status", "order_status", "state"]));
        if (existingStatus.pancakeStatus !== "cancelled") return this.reconcileExisting(current);
      }
      const response = await this.pancake.createOrder(current);
      const createdPancakeOrderId = externalId(response);
      const updated = await updateOrder(order.code, {
        pancakeOrderId: createdPancakeOrderId || pancakeOrderId(current),
        posOrderCode: this.pancake.posOrderCode(current.code),
        pancakeStatus: "packing",
        ...(current.deliveryType === "express"
          ? { shippingStatus: "awaiting_creation" as const, shippingCarrier: "", trackingCode: "", shippingMessage: "Chờ tạo vận đơn hỏa tốc" }
          : { shippingStatus: "not_created" as const, ...shippingUpdate(response) }),
        externalSync: {
          ...current.externalSync,
          pancake: `Đã tạo${createdPancakeOrderId ? ` #${createdPancakeOrderId}` : ""}`,
          lastSyncedAt: new Date().toISOString()
        }
      });
      if (createdPancakeOrderId) {
        const remote = await this.pancake.order(createdPancakeOrderId);
        await this.reconcileFreeShippingDiscount(current, createdPancakeOrderId, remote);
      }
      await PancakeLogger.write("info", "order.create", "Đã tạo đơn trên Pancake.", order.code);
      const latestAfterCreate = await findOrderByCode(order.code);
      if (latestAfterCreate?.status === "cancelled") {
        const cancellationTarget = updated || latestAfterCreate;
        try {
          return await this.cancel(cancellationTarget, enqueueOnFailure);
        } catch {
          // The cancellation is already queued; never queue this cancelled order for creation again.
          return await findOrderByCode(order.code) || latestAfterCreate;
        }
      }
      return updated || current;
    } catch (error) {
      const message = ExceptionHandler.message(error);
      if (/trùng|duplicate/i.test(message)) {
        try {
          const reconciled = await this.reconcileExisting(current);
          if (pancakeOrderId(reconciled)) return reconciled;
        } catch {
          // Tiếp tục ghi nhận lỗi gốc và đưa vào hàng đợi.
        }
      }
      await PancakeLogger.write("error", "order.create", message, order.code);
      await updateOrder(current.code, { externalSync: { ...current.externalSync, pancake: `Chờ gửi lại: ${message}`, lastSyncedAt: new Date().toISOString() } });
      if (enqueueOnFailure) {
        try { await QueueHandler.enqueue("order.create", { orderCode: order.code, pancakeConnectionId: this.pancake.connectionId() }); } catch { /* Lỗi hàng đợi không che mất lỗi Pancake gốc. */ }
      }
      throw error;
    }
  }

  async removeUnpaidFromPos(order: ShopOrder) {
    const paymentMethod = String(order.paymentMethod || "").trim().toLowerCase();
    if (order.status === "paid" || paymentMethod === "cod") return order;
    const remoteOrderId = pancakeOrderId(order);
    if (!remoteOrderId) return order;

    try {
      await this.pancake.cancelOrder(remoteOrderId);
      const updated = await updateOrder(order.code, {
        pancakeOrderId: undefined,
        pancakeStatus: undefined,
        posOrderCode: undefined,
        trackingCode: "",
        shippingStatus: "not_created",
        shippingMessage: "Chưa thanh toán - chưa gửi POS/SPX.",
        externalSync: {
          ...order.externalSync,
          pancake: "Đã gỡ đơn chưa thanh toán khỏi Pancake POS",
          lastSyncedAt: new Date().toISOString()
        }
      });
      await PancakeLogger.write("info", "order.unpaid_cleanup", "Đã hủy đơn chưa thanh toán trên Pancake POS.", order.code);
      return updated || order;
    } catch (error) {
      const message = ExceptionHandler.message(error);
      await PancakeLogger.write("error", "order.unpaid_cleanup", message, order.code);
      throw error;
    }
  }
  async cancel(order: ShopOrder, enqueueOnFailure = true) {
    this.assertOwns(order);
    const persisted = await findOrderByCode(order.code);
    if (!persisted || persisted.status !== "cancelled") {
      throw new PancakeIntegrationError(
        "Website chưa ghi nhận hủy đơn nên không gửi lệnh hủy sang Pancake.",
        "ORDER_CANCELLATION_NOT_COMMITTED",
        409,
        false
      );
    }
    order = persisted;
    const knownId = pancakeOrderId(order);
    let lastError: unknown;
    const cancelRemoteOrder = async (remoteOrderId: string) => {
      await this.pancake.cancelOrder(remoteOrderId);
      const updated = await updateOrder(order.code, {
        pancakeOrderId: remoteOrderId,
        pancakeStatus: "cancelled",
        externalSync: { ...order.externalSync, pancake: "Đã hủy trên Pancake", lastSyncedAt: new Date().toISOString() }
      });
      await PancakeLogger.write("info", "order.cancel", `Đã hủy đơn trên Pancake #${remoteOrderId}.`, order.code);
      return updated || order;
    };
    try {
      // Most orders already have the Pancake ID. Cancel it immediately instead
      // of delaying the request with a remote search first.
      if (knownId) {
        try {
          return await cancelRemoteOrder(knownId);
        } catch (error) {
          lastError = error;
        }
      }

      let discoveredId = "";
      try {
        const discovered = await this.pancake.findOrder(order.code, order.customer.phone);
        discoveredId = discovered ? externalId(discovered) : "";
      } catch (error) {
        if (!lastError) lastError = error;
      }
      if (discoveredId && discoveredId !== knownId) {
        try {
          return await cancelRemoteOrder(discoveredId);
        } catch (error) {
          lastError = error;
        }
      }
      if (!knownId && !discoveredId) {
        throw new PancakeIntegrationError(
          "Pancake đã nhận đơn nhưng chưa trả mã để hủy. Hệ thống sẽ tự thử lại.",
          "PANCAKE_CANCEL_ID_PENDING",
          409,
          true
        );
      }
      throw lastError || new Error("Pancake không xác nhận hủy đơn.");
    } catch (error) {
      const normalized = ExceptionHandler.normalize(error);
      const message = normalized.message;
      await PancakeLogger.write("error", "order.cancel", message, order.code);
      await updateOrder(order.code, { externalSync: { ...order.externalSync, pancake: `Chờ gửi yêu cầu hủy: ${message}`, lastSyncedAt: new Date().toISOString() } });
      if (enqueueOnFailure && normalized.retryable) {
        try { await QueueHandler.enqueue("order.cancel", { orderCode: order.code, pancakeConnectionId: this.pancake.connectionId() }); } catch { /* Lỗi hàng đợi không che mất lỗi Pancake gốc. */ }
      }
      throw error;
    }
  }

  async retry(orderCode: string) {
    const order = await findOrderByCode(orderCode);
    if (!order) throw new Error(`Không tìm thấy đơn ${orderCode}.`);
    return this.create(order, false);
  }

  async reconcileCancellations(options: { limit?: number; localOrders?: ShopOrder[] } = {}) {
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit || 20)));
    const candidates = (options.localOrders || await readOrders())
      .filter((order) => this.owns(order)
        && order.status === "cancelled"
        && order.pancakeStatus !== "cancelled"
        && Boolean(pancakeOrderId(order) || order.paymentMethod === "cod" || order.transactionId))
      .slice(0, limit);
    let found = 0;
    let cancelled = 0;
    let alreadyCancelled = 0;
    let queued = 0;
    const errors: string[] = [];
    const batchSize = 1;

    for (let index = 0; index < candidates.length; index += batchSize) {
      const batch = candidates.slice(index, index + batchSize);
      for (const order of batch) {
        try {
          const remote = await this.pancake.findOrder(order.code, order.customer.phone);
          if (!remote) continue;
          found += 1;
          const remoteOrderId = externalId(remote);
          if (!remoteOrderId) {
            throw new PancakeIntegrationError(
              "Pancake đã nhận đơn nhưng chưa trả mã để hủy. Hệ thống sẽ tự thử lại.",
              "PANCAKE_CANCEL_ID_PENDING",
              409,
              true
            );
          }
          const mapped = mapPancakeStatus(value(remote, ["status", "order_status", "state"]));
          if (mapped.pancakeStatus !== "cancelled") {
            await this.pancake.cancelOrder(remoteOrderId);
            cancelled += 1;
          } else {
            alreadyCancelled += 1;
          }
          await updateOrder(order.code, {
            pancakeOrderId: remoteOrderId,
            pancakeStatus: "cancelled",
            externalSync: {
              ...order.externalSync,
              pancake: "Đã hủy trên Pancake",
              lastSyncedAt: new Date().toISOString()
            }
          });
        } catch (error) {
          const normalized = ExceptionHandler.normalize(error);
          errors.push(`${shortOrderCode(order.code)}: ${normalized.message}`);
          if (normalized.retryable) {
            try {
              await QueueHandler.enqueue("order.cancel", { orderCode: order.code, pancakeConnectionId: this.pancake.connectionId() });
              queued += 1;
            } catch {
              // Queue errors are reported by the normal poller.
            }
          }
          await updateOrder(order.code, {
            externalSync: {
              ...order.externalSync,
              pancake: `Chờ gửi yêu cầu hủy: ${normalized.message}`,
              lastSyncedAt: new Date().toISOString()
            }
          });
        }
      }
    }

    return { checked: candidates.length, found, cancelled, alreadyCancelled, queued, errors: errors.slice(0, 20) };
  }

  // Shop 2 knows an order only by its short POS code. If Pancake created the
  // order but its reply was lost, no Pancake ID is saved here to match either.
  private async findUnlinkedOrderByPosCode(posCode: string) {
    const wanted = posCode.trim().toUpperCase();
    if (!/^B[A-Z0-9]{15}$/.test(wanted)) return null;
    // An order already linked to another Pancake ID must not follow this one.
    const matches = (await readOrders()).filter((candidate) => this.owns(candidate)
      && !pancakeOrderId(candidate)
      && this.pancake.posOrderCode(candidate.code) === wanted);
    return matches.length === 1 ? matches[0] : null;
  }

  async applyRemoteUpdate(payload: Record<string, unknown>, matchedOrder?: ShopOrder) {
    const code = value(payload, ["custom_id", "partner_order_id", "external_order_id", "order_code", "code"]).replace(/^BLANWHI:/i, "");
    let order = matchedOrder || (code ? await findOrderByCode(code) : null);
    if (!order) {
      const remoteId = externalId(payload).trim().toUpperCase();
      if (remoteId) order = (await readOrdersByPancakeId(remoteId)).find((candidate) => this.owns(candidate)
        && pancakeOrderId(candidate).trim().toUpperCase() === remoteId) || null;
    }
    if (!order) order = await this.findUnlinkedOrderByPosCode(code);
    if (!order && !code) throw new PancakeIntegrationError("Dữ liệu Pancake thiếu mã đơn website hoặc Pancake Order ID.", "REMOTE_ORDER_CODE_MISSING", 400);
    if (!order) throw new PancakeIntegrationError(`Không tìm thấy đơn ${code}.`, "ORDER_NOT_FOUND", 404);
    this.assertOwns(order);
    const pancakeStatus = value(payload, ["status", "order_status", "state"]);
    const mapped = mapPancakeStatus(pancakeStatus);
    const logisticsStatus = logisticsShippingStatus(payload);
    const synchronizedShippingStatus = latestShippingStatus(order.shippingStatus, logisticsStatus || mapped.shippingStatus);
    const preserveCancellation = order.status === "cancelled" && mapped.pancakeStatus !== "cancelled";
    if (mapped.release && order.inventoryReservationApplied && !order.inventoryReservationReleased) {
      await new InventoryService().releaseOrder(order);
    }
    let unchanged = false;
    const updated = await updateOrder(order.code, {
      ...(mapped.status === "cancelled" && order.status !== "cancelled" ? { status: "cancelled" as const } : {}),
      ...(synchronizedShippingStatus && !preserveCancellation && order.deliveryType !== "express" ? { shippingStatus: synchronizedShippingStatus } : {}),
      ...(mapped.pancakeStatus && !preserveCancellation ? { pancakeStatus: mapped.pancakeStatus } : {}),
      ...(order.deliveryType !== "express" && hasShippingDetails(payload) && !preserveCancellation
        ? shippingUpdate(payload, false)
        : {}),
      inventoryReservationReleased: Boolean(order.inventoryReservationReleased || mapped.release),
      externalSync: { ...order.externalSync, pancake: `Pancake: ${pancakeStatus || "đã cập nhật"}`, lastSyncedAt: new Date().toISOString() }
    }, { onUnchangedPancakeState: () => { unchanged = true; } });
    if (!unchanged) {
      await PancakeLogger.write("info", "order.status", `Đã nhận trạng thái ${pancakeStatus || "không rõ"}.`, order.code);
    }
    return updated;
  }

  async pollStatuses(options: { detailLimit?: number; remotePageLimit?: number; localOrders?: ShopOrder[] } = {}) {
    const remote = remoteRecords(await this.pancake.allOrders(options.remotePageLimit));
    const localOrders = (options.localOrders || await readOrders()).filter((order) => this.owns(order));
    const localByCode = new Map<string, ShopOrder>();
    const localByPancakeId = new Map<string, ShopOrder>();
    for (const order of localOrders) {
      localByCode.set(order.code.trim().toUpperCase(), order);
      localByCode.set(shortOrderCode(order.code), order);
      if (order.posOrderCode) localByCode.set(order.posOrderCode.trim().toUpperCase(), order);
      const providerId = pancakeOrderId(order).trim().toUpperCase();
      if (providerId) localByPancakeId.set(providerId, order);
    }
    let updated = 0;
    let posStatusesUpdated = 0;
    const patches = new Map<string, Partial<ShopOrder>>();
    const finalDetailStatuses = new Set<ShippingStatus>(["delivered", "returned", "cancelled"]);
    const detailLimit = Math.max(0, Math.floor(options.detailLimit ?? 20));
    const rotatingDetailLimit = remote.length ? Math.min(remote.length, detailLimit) : 0;
    const detailStart = remote.length && rotatingDetailLimit ? (Math.floor(Date.now() / 15000) * rotatingDetailLimit) % remote.length : 0;
    const orderedRemote = [...remote.slice(detailStart), ...remote.slice(0, detailStart)];
    const listedRemoteIds = new Set(remote.map((payload) => externalId(payload).trim().toUpperCase()));
    const activeDetailTargets = localOrders.flatMap((order) => {
      const remoteId = pancakeOrderId(order).trim();
      if (!remoteId || order.deliveryType === "express" || order.status === "cancelled") return [];
      if (order.trackingCode && finalDetailStatuses.has(order.shippingStatus || "unknown")) return [];
      return [{ remoteId, remoteKey: remoteId.toUpperCase(), order }];
    });
    // Pancake lists only its newest orders. Older ones are updated by nothing
    // else once a webhook is lost, so read them by ID, a random slice each run,
    // using at most half of the budget.
    const unlistedTargets = activeDetailTargets.filter((target) => !listedRemoteIds.has(target.remoteKey));
    const unlistedLimit = Math.min(unlistedTargets.length, Math.ceil(detailLimit / 2));
    // Start anywhere, so a run cut short by the rate limit does not always skip the same orders.
    const fromRandomStart = <T,>(targets: T[]) => {
      const start = Math.floor(Math.random() * targets.length);
      return [...targets.slice(start), ...targets.slice(0, start)];
    };
    const priorityDetailTargets = [
      ...fromRandomStart(unlistedTargets).slice(0, unlistedLimit),
      ...fromRandomStart(activeDetailTargets.filter((target) => listedRemoteIds.has(target.remoteKey)))
    ];
    const rotatingDetailTargets = orderedRemote.flatMap((payload) => {
      const code = value(payload, ["custom_id", "partner_order_id", "external_order_id", "order_code", "code"]).replace(/^BLANWHI:/i, "").trim().toUpperCase();
      const remoteId = externalId(payload).trim();
      const remoteKey = remoteId.toUpperCase();
      const order = localByCode.get(code) || localByPancakeId.get(remoteKey);
      if (!order || !remoteId || (order.trackingCode && finalDetailStatuses.has(order.shippingStatus || "unknown"))) return [];
      // Cancelled on both sides: the list already says everything.
      if (order.status === "cancelled" && mapPancakeStatus(value(payload, ["status", "order_status", "state"])).pancakeStatus === "cancelled") return [];
      return [{ remoteId, remoteKey, order }];
    });
    const detailTargetsByKey = new Map<string, { remoteId: string; remoteKey: string; order: ShopOrder }>();
    for (const target of [...priorityDetailTargets, ...rotatingDetailTargets]) {
      if (detailTargetsByKey.size >= detailLimit) break;
      if (!detailTargetsByKey.has(target.remoteKey)) detailTargetsByKey.set(target.remoteKey, target);
    }
    const detailTargets = Array.from(detailTargetsByKey.values());
    const detailByRemoteId = new Map<string, Record<string, unknown>>();
    const detailFailures: string[] = [];
    const posStatusFailures: string[] = [];
    const orderFailures: string[] = [];
    const detailBatchSize = 5;
    let rateLimited = false;
    for (let index = 0; index < detailTargets.length && !rateLimited; index += detailBatchSize) {
      const batch = detailTargets.slice(index, index + detailBatchSize);
      const responses = await Promise.all(batch.map(async ({ remoteId, remoteKey, order }) => {
        try {
          return { remoteKey, payload: await this.pancake.order(remoteId) };
        } catch (error) {
          if (isRateLimited(error)) rateLimited = true;
          detailFailures.push(`${shortOrderCode(order.code)}: ${ExceptionHandler.message(error)}`);
          return null;
        }
      }));
      responses.forEach((response) => {
        if (response) detailByRemoteId.set(response.remoteKey, response.payload);
      });
    }
    const applyPayload = async (payload: Record<string, unknown>, order: ShopOrder, fallbackRemoteOrderId = "") => {
      const remoteOrderId = (externalId(payload) || fallbackRemoteOrderId).trim();
      const remoteId = remoteOrderId.toUpperCase();
      const mapped = mapPancakeStatus(value(payload, ["status", "order_status", "state"]));
      if (order.status === "cancelled" && mapped.pancakeStatus !== "cancelled" && remoteOrderId) {
        try {
          await this.pancake.cancelOrder(remoteOrderId);
          patches.set(order.code, {
            pancakeOrderId: remoteOrderId,
            pancakeStatus: "cancelled",
            externalSync: {
              pancake: "Đã hủy trên Pancake",
              lastSyncedAt: new Date().toISOString()
            }
          });
          updated += 1;
        } catch (error) {
          const message = ExceptionHandler.message(error);
          await PancakeLogger.write("error", "order.cancel.reconcile", message, order.code);
          try { await QueueHandler.enqueue("order.cancel", { orderCode: order.code, pancakeConnectionId: this.pancake.connectionId() }); } catch { /* Queue errors must not hide the POS error. */ }
          patches.set(order.code, {
            pancakeOrderId: remoteOrderId,
            externalSync: {
              pancake: `Chờ gửi yêu cầu hủy: ${message}`,
              lastSyncedAt: new Date().toISOString()
            }
          });
        }
        return;
      }
      const logisticsStatus = logisticsShippingStatus(payload);
      const synchronizedShippingStatus = latestShippingStatus(order.shippingStatus, logisticsStatus || mapped.shippingStatus);
      const remoteShipping = hasShippingDetails(payload) ? shippingUpdate(payload, false) : {};
      const targetPosStatus = logisticsStatus === "delivered" ? 3 : logisticsStatus === "shipping" ? 2 : 0;
      const needsPosTransition = Boolean(targetPosStatus && remoteId
        && order.status !== "cancelled"
        && !["shipping", "completed"].includes(mapped.pancakeStatus || ""));
      const changed = Boolean(
        (mapped.status === "cancelled" && order.status !== "cancelled")
        || (mapped.pancakeStatus && mapped.pancakeStatus !== order.pancakeStatus)
        || (remoteOrderId && remoteOrderId !== pancakeOrderId(order))
        || (synchronizedShippingStatus && synchronizedShippingStatus !== order.shippingStatus)
        || (order.status !== "cancelled" && "trackingCode" in remoteShipping && remoteShipping.trackingCode && remoteShipping.trackingCode !== order.trackingCode)
        || (order.status !== "cancelled" && "shippingCarrier" in remoteShipping && remoteShipping.shippingCarrier && remoteShipping.shippingCarrier !== order.shippingCarrier)
        || needsPosTransition
      );
      if (!changed) return;
      const preserveCancellation = order.status === "cancelled" && mapped.pancakeStatus !== "cancelled";
      let stockNotRestored = "";
      if (mapped.release && order.inventoryReservationApplied && !order.inventoryReservationReleased) {
        try {
          await new InventoryService().releaseOrder(order);
        } catch (error) {
          // The variant was removed or relinked since the sale, so there is no
          // stock row to give back to. Still record the real order status.
          if ((error as { code?: string }).code !== "PRODUCT_NOT_LINKED") throw error;
          stockNotRestored = ExceptionHandler.message(error);
          orderFailures.push(`${shortOrderCode(order.code)}: chưa cộng lại tồn kho, ${stockNotRestored}`);
        }
      }
      patches.set(order.code, {
        ...(remoteOrderId ? { pancakeOrderId: remoteOrderId } : {}),
        ...(mapped.status === "cancelled" && order.status !== "cancelled" ? { status: "cancelled" as const } : {}),
        ...(synchronizedShippingStatus && !preserveCancellation && order.deliveryType !== "express"
          ? { shippingStatus: synchronizedShippingStatus }
          : {}),
        ...(mapped.pancakeStatus && !preserveCancellation ? { pancakeStatus: mapped.pancakeStatus } : {}),
        ...(order.deliveryType !== "express" && hasShippingDetails(payload) && !preserveCancellation
          ? shippingUpdate(payload, false)
          : {}),
        inventoryReservationReleased: Boolean(order.inventoryReservationReleased || (mapped.release && !stockNotRestored)),
        externalSync: {
          pancake: `Pancake: ${value(payload, ["status", "order_status", "state"]) || "đã cập nhật"}`,
          lastSyncedAt: new Date().toISOString()
        }
      });

      if (needsPosTransition && !preserveCancellation) {
        try {
          await this.pancake.updateOrderStatus(remoteOrderId, targetPosStatus);
          posStatusesUpdated += 1;
          const currentPatch = patches.get(order.code) || {};
          patches.set(order.code, {
            ...currentPatch,
            pancakeStatus: targetPosStatus === 3 ? "completed" : "shipping"
          });
        } catch (error) {
          posStatusFailures.push(`${shortOrderCode(order.code)}: ${ExceptionHandler.message(error)}`);
        }
      }
      updated += 1;
    };
    // One broken order must not stop every other order from being updated.
    const applySafely = async (payload: Record<string, unknown>, order: ShopOrder, remoteOrderId: string) => {
      try {
        await applyPayload(payload, order, remoteOrderId);
      } catch (error) {
        orderFailures.push(`${shortOrderCode(order.code)}: ${ExceptionHandler.message(error)}`);
      }
    };
    const processedCodes = new Set<string>();
    for (const summaryPayload of orderedRemote) {
      let payload = summaryPayload;
      const code = value(payload, ["custom_id", "partner_order_id", "external_order_id", "order_code", "code"]).replace(/^BLANWHI:/i, "").trim().toUpperCase();
      const remoteOrderId = externalId(payload).trim();
      const remoteId = remoteOrderId.toUpperCase();
      const order = localByCode.get(code) || localByPancakeId.get(remoteId);
      if (!order) continue;
      payload = detailByRemoteId.get(remoteId) || payload;
      await applySafely(payload, order, remoteOrderId);
      processedCodes.add(order.code);
    }
    for (const target of detailTargets) {
      if (processedCodes.has(target.order.code)) continue;
      const payload = detailByRemoteId.get(target.remoteKey);
      if (!payload) continue;
      await applySafely(payload, target.order, target.remoteId);
    }
    if (patches.size) {
      const onUnchangedPancakeState = () => { updated -= 1; };
      for (const [code, patch] of patches.entries()) await updateOrder(code, patch, { onUnchangedPancakeState });
      if (updated > 0) await PancakeLogger.write("info", "order.poll", `Đã cập nhật nhanh ${updated} đơn và tự chuyển ${posStatusesUpdated} trạng thái POS.`);
    }
    if (detailFailures.length || posStatusFailures.length || orderFailures.length) {
      await PancakeLogger.write(
        "error",
        "order.poll",
        [
          detailFailures.length ? `${detailFailures.length} lỗi đọc chi tiết (${detailFailures.slice(0, 3).join("; ")})` : "",
          posStatusFailures.length ? `${posStatusFailures.length} lỗi chuyển POS (${posStatusFailures.slice(0, 3).join("; ")})` : "",
          orderFailures.length ? `${orderFailures.length} lỗi cập nhật đơn (${orderFailures.slice(0, 3).join("; ")})` : ""
        ].filter(Boolean).join(" | ")
      );
    }
    return {
      received: remote.length,
      detailed: detailByRemoteId.size,
      detailErrors: detailFailures.length + orderFailures.length,
      updated,
      posStatusesUpdated,
      posStatusErrors: posStatusFailures.length
    };
  }
}
