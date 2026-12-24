import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const root = new URL("../", import.meta.url);

// Loads real project modules, replacing only the ones listed in mocks.
async function load(name, mocks, cache = new Map()) {
  if (cache.has(name)) return cache.get(name);
  const source = await readFile(new URL(`${name.replace("@/", "").replace(/\.ts$/, "")}.ts`, root), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  });
  const exports = {};
  cache.set(name, exports);
  const dependencies = new Map();
  for (const [, dependency] of outputText.matchAll(/require\("([^"]+)"\)/g)) {
    dependencies.set(dependency, mocks[dependency] || await load(dependency.startsWith(".") ? new URL(dependency, `file:///${name.replace("@/", "")}`).pathname.slice(1) : dependency, mocks, cache));
  }
  new Function("exports", "require", outputText)(exports, (dependency) => dependencies.get(dependency));
  return exports;
}

function fakeStore(order) {
  const leases = new Map();
  let saved = order;
  return {
    leases,
    get order() { return saved; },
    pool: {
      async query(sql, [name, owner, ttl]) {
        if (/^\s*insert/.test(sql)) {
          const current = leases.get(name);
          if (current && current.expiresAt > Date.now()) return { rows: [] };
          leases.set(name, { owner, expiresAt: Date.now() + ttl * 1000 });
          return { rows: [{ item_key: name }] };
        }
        if (leases.get(name)?.owner === owner) leases.delete(name);
        return { rows: [] };
      }
    },
    orders: {
      findOrderByCode: async () => saved,
      updateOrder: async (_code, patch) => { saved = { ...saved, ...patch }; return saved; },
      readOrders: async () => [saved],
      readOrdersByPancakeId: async () => []
    }
  };
}

async function leaseFor(store) {
  const source = await readFile(new URL("lib/data-store.ts", root), "utf8");
  const start = source.indexOf("export async function withExclusiveLease");
  const body = source.slice(start, source.indexOf("\n}\n", start) + 3).replace("export ", "");
  const code = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  return new Function("hasDatabase", "ensureDatabaseSchema", "getPool", "withDataStoreLock", `${code}\nreturn withExclusiveLease;`)(
    () => true, async () => {}, async () => store.pool, null
  );
}

const handler = await load("@/lib/pancake/exception-handler", {});

async function syncService(store, pancake, releaseOrder, connectionOf = () => "shop-1") {
  const { OrderSyncService } = await load("@/lib/pancake/order-sync-service", {
    "@/lib/data-store": { withExclusiveLease: await leaseFor(store) },
    "@/lib/orders": store.orders,
    "@/lib/pancake/exception-handler": handler,
    "@/lib/order-readiness": { canCreatePancakeOrder: () => true },
    "@/lib/pancake/inventory-service": { InventoryService: class { releaseOrder(order) { return releaseOrder(order); } } },
    "@/lib/pancake/logger": { PancakeLogger: { write: async () => {} } },
    "@/lib/pancake/pancake-service": { PancakeService: class {} },
    "@/lib/pancake/connection-product-links": { applyConnectionProductLinks: async (order) => order },
    "@/lib/pancake/queue-handler": { QueueHandler: { enqueue: async () => {} } },
    "@/lib/pancake/connections": { pancakeConnectionForOrder: connectionOf }
  });
  return new OrderSyncService({ connectionId: () => "shop-1", posOrderCode: (code) => code, ...pancake });
}

const paidOrder = {
  code: "BLW-261223000000-AAAA", status: "paid", paymentMethod: "zalopay", total: 100, items: [],
  customer: { phone: "0900000000" }, externalSync: {}, createdAt: "2026-12-23T00:00:00.000Z"
};

test("nhiều tín hiệu cùng lúc chỉ tạo đúng một đơn trên Pancake", async () => {
  const store = fakeStore({ ...paidOrder });
  let created = 0;
  const service = await syncService(store, {
    findOrder: async () => null,
    createOrder: async () => {
      created += 1;
      await new Promise((resolve) => setTimeout(resolve, 60));
      return { id: 900 + created };
    },
    order: async (id) => ({ id })
  });
  const results = await Promise.all(Array.from({ length: 5 }, () => service.create(store.order)));
  assert.equal(created, 1);
  assert.ok(results.every((order) => order.pancakeOrderId === "901"));
  assert.equal(store.leases.size, 0);
});

test("lượt gửi lỗi trả chỗ ngay để lần sau gửi lại được", async () => {
  const store = fakeStore({ ...paidOrder });
  let down = true;
  const service = await syncService(store, {
    findOrder: async () => null,
    createOrder: async () => { if (down) throw new Error("Pancake bảo trì"); return { id: 7 }; },
    order: async (id) => ({ id })
  });
  await assert.rejects(service.create(store.order), /bảo trì/);
  assert.equal(store.leases.size, 0);
  down = false;
  assert.equal((await service.create(store.order)).pancakeOrderId, "7");
});

test("giữ chỗ bị bỏ dở thì hết hạn, người chờ quá lâu được báo bận", async () => {
  const store = fakeStore({ ...paidOrder });
  const lease = await leaseFor(store);
  store.leases.set("x", { owner: "dead", expiresAt: Date.now() + 60_000 });
  assert.equal(await lease("x", async () => "ran", async () => "busy", { waitMs: 20, pollMs: 5 }), "busy");
  assert.equal(store.leases.get("x").owner, "dead");
  store.leases.set("x", { owner: "dead", expiresAt: Date.now() - 1 });
  assert.equal(await lease("x", async () => "ran", async () => "busy"), "ran");
});

test("đơn cũ ngoài danh sách mới nhất của Pancake vẫn được đọc trạng thái theo ID", async () => {
  const store = fakeStore({
    ...paidOrder, pancakeOrderId: "5", pancakeStatus: "shipping", shippingStatus: "shipping",
    trackingCode: "SPXVN000000000005", shippingCarrier: "SPX Express"
  });
  const recent = Array.from({ length: 30 }, (_, index) => ({ id: 1000 + index, status: 1 }));
  const reads = [];
  const service = await syncService(store, {
    allOrders: async () => recent,
    order: async (id) => { reads.push(id); return { id: Number(id), status: 3 }; }
  });
  const result = await service.pollStatuses({ detailLimit: 4 });
  assert.deepEqual(reads, ["5"]);
  assert.equal(result.updated, 1);
  assert.equal(store.order.shippingStatus, "delivered");
});

test("gửi lại hàng đợi chạy tới khi hết đơn đến hạn, dừng ngay khi Pancake lỗi", async () => {
  let queue = [];
  const { QueueHandler } = await load("@/lib/pancake/queue-handler", {
    "@/lib/data-store": {
      readJsonStore: async () => queue,
      writeJsonStore: async (_file, next) => { queue = next; },
      withDataStoreLock: async (_name, run) => run()
    }
  });
  const fill = () => {
    const at = new Date(Date.now() - 60_000).toISOString();
    queue = Array.from({ length: 23 }, (_, id) => ({ id: String(id), type: "order.create", payload: {}, attempts: 0, availableAt: at, createdAt: at }));
  };
  fill();
  assert.deepEqual(await QueueHandler.drain(async () => {}, { limit: 5 }), { completed: 23, remaining: 0 });
  fill();
  let calls = 0;
  assert.deepEqual(await QueueHandler.drain(async () => { calls += 1; throw new Error("down"); }, { limit: 5 }), { completed: 0, remaining: 23 });
  assert.equal(calls, 5);
});

test("đơn chỉ được xác nhận thanh toán khi khách xem vẫn được lưu hàng đợi và gửi Pancake", async () => {
  const queued = [];
  const removed = [];
  const synced = [];
  let background;
  const mocks = {
    "next/server": { after: (run) => { background = run; } },
    "@/lib/order-background-jobs": { processOrderBackgroundJob: async () => {} },
    "@/lib/pancake/connections": { pancakeConnectionForOrder: () => "shop-2" },
    "@/lib/pancake/queue-handler": {
      QueueHandler: {
        enqueue: async (type, payload) => { queued.push([type, payload]); return { id: "job" }; },
        remove: async (id) => { removed.push(id); }
      }
    },
    "@/lib/integrations": { readIntegrationConfig: async () => ({ payment: {} }) },
    "@/lib/orders": { findOrderByCode: async () => null, updateOrder: async (_code, patch) => ({ ...paidOrder, ...patch }) },
    "@/lib/pancake/logger": { PancakeLogger: { write: async () => {} } },
    "@/lib/pancake/pancake-service": { PancakeService: class {} },
    "@/lib/payment": { queryZaloPayPayment: async () => ({ return_code: 1, zp_trans_id: "1", amount: 100 }) },
    "@/lib/payment-confirmation": {
      markVerifiedPayment: async () => ({ ...paidOrder }),
      syncVerifiedOrderToPos: async (order) => { synced.push(order.code); return { ...order, pancakeOrderId: "9" }; }
    },
    "@/lib/zalopay-reservation-policy": { isLegacyAutoCancelledZaloPayOrder: () => false }
  };
  const { refreshCustomerVisiblePaymentStatus } = await load("@/lib/customer-payment-status", mocks);
  const seen = await refreshCustomerVisiblePaymentStatus({ ...paidOrder, status: "pending" });
  assert.equal(seen.status, "paid");
  assert.deepEqual(queued, [["order.create", { orderCode: paidOrder.code, pancakeConnectionId: "shop-2" }]]);
  await background();
  assert.deepEqual([synced, removed], [[paidOrder.code], ["job"]]);
});

for (const [name, code, expected] of [
  ["phân loại đã bị xoá", "PRODUCT_NOT_LINKED", { pancakeStatus: "returned", updated: 2 }],
  ["database lỗi tạm thời", undefined, { pancakeStatus: "shipping", updated: 1 }]
]) {
  test(`một đơn không cộng lại được tồn kho (${name}) không chặn các đơn khác`, async () => {
    const orders = new Map(["AAAA", "BBBB"].map((suffix, index) => [`BLW-261223000000-${suffix}`, {
      ...paidOrder, code: `BLW-261223000000-${suffix}`, pancakeOrderId: String(index + 1), pancakeStatus: "shipping",
      shippingStatus: "shipping", trackingCode: `SPXVN00000000000${index}`, shippingCarrier: "SPX Express", inventoryReservationApplied: true
    }]));
    const store = fakeStore(null);
    store.orders.readOrders = async () => [...orders.values()];
    store.orders.updateOrder = async (key, patch) => { orders.set(key, { ...orders.get(key), ...patch }); return orders.get(key); };
    const service = await syncService(store, {
      allOrders: async () => [{ id: 900, status: 1 }],
      order: async (id) => ({ id: Number(id), status: id === "1" ? 5 : 3 })
    }, async () => { throw Object.assign(new Error("không cộng được tồn"), { code }); });
    const result = await service.pollStatuses({ detailLimit: 4 });
    const [broken, healthy] = [...orders.values()];
    assert.equal(healthy.shippingStatus, "delivered");
    assert.equal(broken.pancakeStatus, expected.pancakeStatus);
    assert.ok(!broken.inventoryReservationReleased);
    assert.deepEqual([result.updated, result.detailErrors], [expected.updated, 1]);
  });
}

test("vận đơn tạo lại: luôn lấy mã đang dùng, không lấy mã cũ trong lịch sử đơn", async () => {
  const { extractPancakeTracking } = await import("../lib/pancake/tracking.ts");
  const histories = [{ extend_code: { old: null, new: "SPXVN000000000OLD" } }];
  const partner = {
    extend_update: [{ tracking_id: "SPXVN000000000OLD" }, { tracking_id: "SPXVN000000000NEW" }],
    extend_code: "SPXVN000000000NEW"
  };
  for (const payload of [{ histories, partner }, { partner, histories }, { detail: { histories, data: { partner } } }]) {
    assert.equal(extractPancakeTracking(payload).trackingCode, "SPXVN000000000NEW");
  }
  assert.equal(extractPancakeTracking({ histories }).trackingCode, "");
});

test("đơn đã huỷ ở cả hai bên không bị đọc lại hay ghi lại", async () => {
  const store = fakeStore({
    ...paidOrder, status: "cancelled", pancakeOrderId: "5", pancakeStatus: "cancelled", shippingStatus: "cancelled", trackingCode: ""
  });
  let writes = 0;
  store.orders.updateOrder = async () => { writes += 1; };
  const reads = [];
  const service = await syncService(store, {
    allOrders: async () => [{ id: 5, status: 6, partner: { extend_code: "SPXVN000000000005" } }],
    order: async (id) => { reads.push(id); return { id: 5, status: 6 }; }
  });
  const result = await service.pollStatuses({ detailLimit: 4 });
  assert.deepEqual([result.updated, writes, reads], [0, 0, []]);
});

test("Pancake báo gọi quá nhiều thì dừng đọc chi tiết ngay trong lượt đó", async () => {
  const orders = Array.from({ length: 20 }, (_, index) => ({
    ...paidOrder, code: `BLW-261223000000-A${String(index).padStart(3, "0")}`, pancakeOrderId: String(index + 1), shippingStatus: "shipping"
  }));
  const store = fakeStore(null);
  store.orders.readOrders = async () => orders;
  let reads = 0;
  const service = await syncService(store, {
    allOrders: async () => orders.map((order) => ({ id: Number(order.pancakeOrderId), status: 2 })),
    order: async () => { reads += 1; throw new handler.PancakeIntegrationError("You have reached the limit of requests", "PANCAKE_API_ERROR", 429, true); }
  });
  const result = await service.pollStatuses({ detailLimit: 20 });
  assert.equal(reads, 5);
  assert.equal(result.detailErrors, 5);
});

test("webhook POS 2 dùng mã rút gọn vẫn vào đúng đơn khi web chưa lưu mã liên kết", async () => {
  const { pancakePosOrderCode } = await load("@/lib/order-code", {});
  const connectionOf = (order) => order.pancakeConnectionId || "shop-1";
  const payload = { id: 2009, custom_id: "B61223000000AAAA", status: 2 };
  const receive = async (orders) => {
    const store = fakeStore(orders[0]);
    const updates = [];
    store.orders.findOrderByCode = async (code) => orders.find((order) => order.code === code) || null;
    store.orders.readOrders = async () => orders;
    store.orders.readOrdersByPancakeId = async () => orders;
    store.orders.updateOrder = async (code, patch) => { updates.push([code, patch.shippingStatus]); return { code, ...patch }; };
    const service = await syncService(store, {
      connectionId: () => "shop-2",
      posOrderCode: (code) => pancakePosOrderCode(code, "shop-2")
    }, undefined, connectionOf);
    return { result: service.applyRemoteUpdate(payload), updates };
  };
  const mine = { ...paidOrder, pancakeConnectionId: "shop-2" };

  const matched = await receive([{ ...mine, code: "BLW-261223000000-BBBB" }, mine]);
  await matched.result;
  assert.deepEqual(matched.updates, [[mine.code, "shipping"]]);

  for (const [name, orders] of [
    ["đơn của POS 1", [paidOrder]],
    ["đơn đã liên kết đơn Pancake khác", [{ ...mine, pancakeOrderId: "77" }]],
    ["hai đơn cùng mã rút gọn", [{ ...mine, code: `${mine.code}1` }, { ...mine, code: `${mine.code}2` }]]
  ]) {
    const refused = await receive(orders);
    await assert.rejects(refused.result, /Không tìm thấy đơn/, name);
    assert.deepEqual(refused.updates, [], name);
  }
});
