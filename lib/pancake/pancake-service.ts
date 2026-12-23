import type { ShopOrder } from "@/lib/types";
import { ApiClient } from "@/lib/pancake/api-client";
import { isRateLimited, PancakeIntegrationError } from "@/lib/pancake/exception-handler";
import { PancakeLogger } from "@/lib/pancake/logger";
import type { PancakeVariation } from "@/lib/pancake/types";
import { Validator } from "@/lib/pancake/validator";
import { buildPancakeOrderPayload, type PancakeOrderSource } from "@/lib/pancake/domain";
import { pancakePosOrderCode, shortOrderCode } from "@/lib/order-code";
import { pancakeConnection, type PancakeConnectionId, type PancakeConnectionRuntime } from "@/lib/pancake/connections";

function records(payload: unknown): Record<string, unknown>[] {
  if (Array.isArray(payload)) return payload.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"));
  if (!payload || typeof payload !== "object") return [];
  const record = payload as Record<string, unknown>;
  for (const key of ["shops", "variations", "data", "products", "items", "orders", "order_sources", "order_source", "sources", "list"]) {
    const nested = records(record[key]);
    if (nested.length) return nested;
  }
  for (const value of Object.values(record)) {
    const nested = records(value);
    if (nested.length) return nested;
  }
  return [];
}

function text(record: Record<string, unknown>, keys: string[]) {
  for (const key of keys) {
    const value = record[key];
    if (value !== undefined && value !== null && String(value).trim()) return String(value).trim();
  }
  return "";
}

function deepText(record: Record<string, unknown>, keys: string[], depth = 0): string {
  const direct = text(record, keys);
  if (direct || depth >= 4) return direct;
  for (const value of Object.values(record)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (!item || typeof item !== "object") continue;
        const found = deepText(item as Record<string, unknown>, keys, depth + 1);
        if (found) return found;
      }
    } else if (value && typeof value === "object") {
      const found = deepText(value as Record<string, unknown>, keys, depth + 1);
      if (found) return found;
    }
  }
  return "";
}

function deepContainsValue(value: unknown, expected: string, depth = 0): boolean {
  if (depth >= 5 || value === null || value === undefined) return false;
  if (typeof value !== "object") return String(value).trim().toUpperCase() === expected;
  return Object.values(value as Record<string, unknown>).some((nested) => deepContainsValue(nested, expected, depth + 1));
}

function nestedRecord(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export type PancakeShippingPartner = {
  id: number;
  name: string;
  shopPartnerId?: number;
  accountName?: string;
};

export type PancakeGeoItem = {
  id: string;
  name: string;
  provinceId?: string;
  districtId?: string;
  newId?: string;
};

function variationName(item: Record<string, unknown>) {
  const product = nestedRecord(item.product);
  const productName = text(product, ["name", "display_name"]);
  const fields = Array.isArray(item.fields) ? item.fields : [];
  const fieldValues = fields
    .map((field) => text(nestedRecord(field), ["value", "keyValue"]))
    .filter(Boolean);
  return [text(item, ["name", "variation_name"]), productName, ...fieldValues]
    .filter((value, index, values) => value && values.indexOf(value) === index)
    .join(" · ");
}

const variationCache = new Map<PancakeConnectionId, { expiresAt: number; value: PancakeVariation[] }>();
const variationRequest = new Map<PancakeConnectionId, Promise<PancakeVariation[]>>();
const partnerCache = new Map<PancakeConnectionId, { expiresAt: number; value: PancakeShippingPartner[] }>();
const partnerRequest = new Map<PancakeConnectionId, Promise<PancakeShippingPartner[]>>();
const orderSourceCache = new Map<PancakeConnectionId, { expiresAt: number; value: PancakeOrderSource[] }>();
const orderSourceRequest = new Map<PancakeConnectionId, Promise<PancakeOrderSource[]>>();

export class PancakeService {
  private readonly connection: PancakeConnectionRuntime;
  private readonly client: ApiClient;

  constructor(connectionId: PancakeConnectionId = "shop-1", client?: ApiClient) {
    this.connection = pancakeConnection(connectionId);
    this.client = client || new ApiClient(this.connection);
  }

  configured() {
    return this.client.configured() && Boolean(this.connection.shopId);
  }

  connectionId() {
    return this.connection.id;
  }

  posOrderCode(orderCode: string) {
    return pancakePosOrderCode(orderCode, this.connection.id);
  }

  requiresSpxSafeOrderCode() {
    return this.connection.id === "shop-2";
  }

  shopId() {
    return Validator.required(this.connection.shopId, `${this.connection.id.toUpperCase()} SHOP ID`);
  }

  async testConnection() {
    const response = await this.client.request<Record<string, unknown>>("/shops");
    const shops = records(response);
    const shopId = this.shopId();
    const shop = shops.find((item) => text(item, ["id"]) === shopId);
    return { ok: true, shopId, shopName: shop ? text(shop, ["name"]) : "Đã kết nối API, chưa xác minh tên shop" };
  }

  async variations(): Promise<PancakeVariation[]> {
    const cached = variationCache.get(this.connection.id);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    const pending = variationRequest.get(this.connection.id);
    if (pending) return pending;
    const request = (async () => {
      const pageSize = 100;
      const maxPages = 100;
      const variationByKey = new Map<string, PancakeVariation>();

      for (let pageNumber = 1; pageNumber <= maxPages; pageNumber += 1) {
        const response = await this.client.request<unknown>(`/shops/${encodeURIComponent(this.shopId())}/products/variations`, {
          query: { page_number: pageNumber, page_size: pageSize }
        });
        const pageRecords = records(response);
        let addedCount = 0;

        for (const item of pageRecords) {
          const variation = {
            id: text(item, ["id", "variation_id"]),
            productId: text(item, ["product_id", "productId"]),
            sku: text(item, ["custom_id", "sku", "product_code", "display_id"]).toUpperCase(),
            name: variationName(item),
            quantity: Validator.quantity(item.remain_quantity ?? item.quantity ?? item.inventory_quantity ?? item.total_quantity),
            raw: item
          };
          if (!variation.id && !variation.sku) continue;
          const key = variation.id || `sku:${variation.sku}`;
          if (!variationByKey.has(key)) addedCount += 1;
          variationByKey.set(key, variation);
        }

        if (pageRecords.length < pageSize || addedCount === 0) break;
      }

      const value = Array.from(variationByKey.values());
      variationCache.set(this.connection.id, { expiresAt: Date.now() + 30_000, value });
      return value;
    })();
    variationRequest.set(this.connection.id, request);
    try {
      return await request;
    } finally {
      variationRequest.delete(this.connection.id);
    }
  }

  async orderSources(): Promise<PancakeOrderSource[]> {
    const cached = orderSourceCache.get(this.connection.id);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    const pending = orderSourceRequest.get(this.connection.id);
    if (pending) return pending;
    const request = (async () => {
      const response = await this.client.request<unknown>(`/shops/${encodeURIComponent(this.shopId())}/order_source`);
      const value: PancakeOrderSource[] = records(response).map((source) => ({
        id: text(source, ["id", "_id", "source_id", "order_source_id", "page_id", "pageId"]),
        name: text(source, ["name", "source_name", "title", "label", "page_name", "pageName"]),
        pageId: deepText(source, ["page_id", "pageId"]),
        key: deepText(source, ["key"]),
        account: deepText(source, ["account"])
      })).filter((source) => Boolean(source.id && source.name));
      orderSourceCache.set(this.connection.id, { expiresAt: Date.now() + 300_000, value });
      return value;
    })();
    orderSourceRequest.set(this.connection.id, request);
    try {
      return await request;
    } finally {
      orderSourceRequest.delete(this.connection.id);
    }
  }

  async configuredOrderSource(): Promise<PancakeOrderSource | undefined> {
    const configuredId = this.connection.orderSourceId;
    const configuredName = (this.connection.orderSourceName || "facebook").toLowerCase();
    const sources = await this.orderSources();
    if (configuredId) {
      return sources.find((source) => String(source.id).trim() === configuredId) || { id: configuredId, name: configuredName || "facebook" };
    }
    return sources.find((source) => source.name.trim().toLowerCase() === configuredName)
      || sources.find((source) => source.name.trim().toLowerCase() === "facebook");
  }

  async createOrder(order: ShopOrder) {
    order.items.forEach((item) => {
      if (!item.pancakeVariationId && !item.pancakeProductId && !item.pancakeSku) {
        throw new PancakeIntegrationError(`Sản phẩm ${item.name} chưa liên kết Pancake.`, "PRODUCT_NOT_LINKED", 409);
      }
    });
    const path = `/shops/${encodeURIComponent(this.shopId())}/orders`;
    const shippingPartner = order.deliveryType === "express" ? null : await this.spxPartner();
    if (order.deliveryType !== "express" && !shippingPartner) {
      throw new PancakeIntegrationError("Pancake POS chưa kết nối SPX Express. Vui lòng kết nối SPX trong mục Vận chuyển của Pancake rồi thử lại.", "SPX_PARTNER_NOT_CONFIGURED", 409);
    }
    const orderSource = await this.configuredOrderSource().catch(async (error) => {
      await PancakeLogger.write("warning", "order.source", `Chưa đọc được nguồn đơn Pancake: ${error instanceof Error ? error.message : "không rõ lỗi"}`, order.code);
      return undefined;
    });
    if (orderSource) {
      await PancakeLogger.write("info", "order.source", `Đã gắn nguồn đơn ${orderSource.name} (#${orderSource.id}) vào payload Pancake.`, order.code);
    } else {
      await PancakeLogger.write("warning", "order.source", `Không tìm thấy nguồn đơn tên ${this.connection.orderSourceName || "facebook"} trên ${this.connection.name}, tạo đơn không có nguồn cố định.`, order.code);
    }
    const customOrderCode = this.posOrderCode(order.code);
    const payload = buildPancakeOrderPayload(order, this.shopId(), shippingPartner || undefined, orderSource, customOrderCode);
    try {
      return await this.client.request<Record<string, unknown>>(path, { method: "POST", body: payload });
    } catch (error) {
      if (!orderSource || !(error instanceof PancakeIntegrationError) || !/source|nguồn|order_source/i.test(error.message)) throw error;
      const fallbackPayload = buildPancakeOrderPayload(order, this.shopId(), shippingPartner || undefined, undefined, customOrderCode);
      return this.client.request<Record<string, unknown>>(path, { method: "POST", body: fallbackPayload });
    }
  }

  async shippingPartners(): Promise<PancakeShippingPartner[]> {
    const cached = partnerCache.get(this.connection.id);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    const pending = partnerRequest.get(this.connection.id);
    if (pending) return pending;
    const request = (async () => {
      const response = await this.client.request<unknown>(`/shops/${encodeURIComponent(this.shopId())}/partners`);
      const value = records(response).map((partner) => {
      const accounts = Array.isArray(partner.accounts)
        ? partner.accounts.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
        : [];
      const preferredAccountId = this.connection.spxAccountId;
      const account = accounts.find((item) => text(item, ["id"]) === preferredAccountId) || accounts[0];
      return {
        id: Number(text(partner, ["id", "partner_id"])) || 0,
        name: text(partner, ["name", "partner_name"]),
        ...(account ? { shopPartnerId: Number(text(account, ["id"])) || undefined, accountName: text(account, ["name"]) } : {})
      };
      }).filter((partner) => partner.id && partner.name);
      partnerCache.set(this.connection.id, { expiresAt: Date.now() + 60_000, value });
      return value;
    })();
    partnerRequest.set(this.connection.id, request);
    try {
      return await request;
    } finally {
      partnerRequest.delete(this.connection.id);
    }
  }

  async spxPartner() {
    const partners = await this.shippingPartners();
    const configuredPartnerId = Number(this.connection.spxPartnerId || 0);
    return partners.find((partner) => configuredPartnerId > 0 && partner.id === configuredPartnerId)
      || partners.find((partner) => /(^|\b)(spx|shopee\s*x?press)(\b|$)/i.test(partner.name));
  }

  async assignSpxPartner(providerOrderId: string) {
    const id = Validator.required(providerOrderId, "Pancake Order ID");
    const partner = await this.spxPartner();
    if (!partner) {
      throw new PancakeIntegrationError("Pancake POS chưa kết nối SPX Express.", "SPX_PARTNER_NOT_CONFIGURED", 409);
    }
    return this.client.request<Record<string, unknown>>(`/shops/${encodeURIComponent(this.shopId())}/orders/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: {
        shop_partner_id: partner.shopPartnerId,
        partner: {
          partner_id: partner.id,
          partner_name: partner.name
        }
      }
    });
  }

  async provinces(): Promise<PancakeGeoItem[]> {
    const response = await this.client.request<unknown>("/geo/provinces", { query: { country_code: "84", is_new: "false" } });
    return records(response).map((item) => ({
      id: text(item, ["id"]),
      name: text(item, ["name"]),
      newId: text(item, ["new_id"])
    })).filter((item) => item.id && item.name);
  }

  async districts(provinceId: string): Promise<PancakeGeoItem[]> {
    const id = Validator.required(provinceId, "tỉnh/thành phố");
    const response = await this.client.request<unknown>("/geo/districts", { query: { province_id: id } });
    return records(response).map((item) => ({
      id: text(item, ["id"]),
      name: text(item, ["name"]),
      provinceId: text(item, ["province_id"])
    })).filter((item) => item.id && item.name);
  }

  async communes(provinceId: string, districtId: string): Promise<PancakeGeoItem[]> {
    const province = Validator.required(provinceId, "tỉnh/thành phố");
    const district = Validator.required(districtId, "quận/huyện");
    const response = await this.client.request<unknown>("/geo/communes", { query: { province_id: province, district_id: district } });
    return records(response).map((item) => ({
      id: text(item, ["id"]),
      name: text(item, ["name"]),
      provinceId: text(item, ["province_id"]),
      districtId: text(item, ["district_id"]),
      newId: text(item, ["new_id"])
    })).filter((item) => item.id && item.name);
  }

  async cancelOrder(providerOrderId: string) {
    const id = Validator.required(providerOrderId, "Pancake Order ID");
    return this.client.request<Record<string, unknown>>(`/shops/${encodeURIComponent(this.shopId())}/orders/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: { status: 6 }
    });
  }

  async updateOrderCode(providerOrderId: string, orderCode: string) {
    const id = Validator.required(providerOrderId, "Pancake Order ID");
    return this.client.request<Record<string, unknown>>(`/shops/${encodeURIComponent(this.shopId())}/orders/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: { custom_id: this.posOrderCode(orderCode) }
    });
  }

  async updateOrderStatus(providerOrderId: string, status: number) {
    const id = Validator.required(providerOrderId, "Pancake Order ID");
    return this.client.request<Record<string, unknown>>(`/shops/${encodeURIComponent(this.shopId())}/orders/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: { status }
    });
  }

  async updateOrderDiscount(providerOrderId: string, discount: number) {
    const id = Validator.required(providerOrderId, "Pancake Order ID");
    const amount = Math.max(0, Math.floor(Number(discount) || 0));
    return this.client.request<Record<string, unknown>>(`/shops/${encodeURIComponent(this.shopId())}/orders/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: {
        discount: amount,
        is_discount_percent: false
      }
    });
  }

  async orders(search = "", pageNumber = 1) {
    return this.client.request<unknown>(`/shops/${encodeURIComponent(this.shopId())}/orders`, {
      query: { page_number: pageNumber, page_size: 100, search: search || undefined }
    });
  }

  async allOrders(maxPages = 10) {
    const combined: Record<string, unknown>[] = [];
    const pageLimit = Math.max(1, Math.min(10, Math.floor(Number(maxPages) || 10)));
    for (let pageNumber = 1; pageNumber <= pageLimit; pageNumber += 1) {
      const page = records(await this.orders("", pageNumber));
      combined.push(...page);
      if (page.length < 100) break;
    }
    return combined;
  }

  async tracking(systemId: string, options: { timeoutMs?: number } = {}) {
    const id = Validator.required(systemId, "Pancake System ID");
    return this.client.request<Record<string, unknown>>(`/shops/${encodeURIComponent(this.shopId())}/orders/get_tracking_url`, {
      method: "POST",
      body: { system_id: Number(id) || id },
      timeoutMs: options.timeoutMs
    });
  }

  async order(providerOrderId: string, options: { attempts?: number; timeoutMs?: number } = {}) {
    const id = Validator.required(providerOrderId, "Pancake Order ID");
    let lastError: unknown;
    const attempts = Math.max(1, Math.min(2, Math.floor(Number(options.attempts) || 2)));
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        return await this.client.request<Record<string, unknown>>(`/shops/${encodeURIComponent(this.shopId())}/orders/${encodeURIComponent(id)}`, {
          timeoutMs: options.timeoutMs
        });
      } catch (error) {
        lastError = error;
        if (!(error instanceof PancakeIntegrationError) || !error.retryable || isRateLimited(error) || attempt === attempts - 1) throw error;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    throw lastError;
  }

  async findOrder(orderCode: string, customerPhone = "") {
    const posOrderCode = this.posOrderCode(orderCode);
    const expectedCodes = new Set([orderCode.trim().toUpperCase(), shortOrderCode(orderCode), posOrderCode]);
    const searches = [...new Set([orderCode.trim(), shortOrderCode(orderCode), posOrderCode, customerPhone.trim(), ""].filter((value, index) => value || index === 4))];
    for (const search of searches) {
      const match = records(await this.orders(search)).find((item) => {
        const partnerCode = deepText(item, ["custom_id", "partner_order_id", "order_code", "code"]).toUpperCase();
        const externalCode = deepText(item, ["external_order_id"]).replace(/^BLANWHI:/i, "").toUpperCase();
        return [...expectedCodes].some((expected) => partnerCode === expected || externalCode === expected || deepContainsValue(item, expected));
      });
      if (match) return match;
    }
    return null;
  }
}
