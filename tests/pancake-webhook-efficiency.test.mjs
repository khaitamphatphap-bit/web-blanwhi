import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createRequire, isBuiltin } from "node:module";
import { runInThisContext } from "node:vm";
import ts from "typescript";
import { mergeOrderPatch, samePancakeOrderState } from "../lib/order-state.ts";

const require = createRequire(import.meta.url);

const order = {
  code: "BLW-TEST",
  items: [],
  status: "paid",
  total: 150000,
  shippingStatus: "ready_to_ship",
  pancakeStatus: "packing",
  inventoryReservationReleased: false,
  updatedAt: "2026-11-01T00:00:00Z",
  externalSync: { pancake: "Pancake: packing", lastSyncedAt: "2026-11-01T00:00:00Z" }
};

test("duplicate Pancake observations only change timestamps", () => {
  const updated = mergeOrderPatch(order, {
    externalSync: { ...order.externalSync, lastSyncedAt: "2026-11-02T00:00:00Z" }
  });
  assert.equal(samePancakeOrderState(order, updated), true);
});

test("tracking, shipping, cancellation and inventory changes are never duplicates", () => {
  for (const patch of [
    { trackingCode: "SPXVN123456789012" },
    { shippingStatus: "shipping" },
    { pancakeStatus: "confirmed" },
    { status: "cancelled" },
    { inventoryReservationReleased: true },
    { externalSync: { pancake: "Pancake: confirmed" } }
  ]) {
    assert.equal(samePancakeOrderState(order, mergeOrderPatch(order, patch)), false);
  }
});

test("webhook lookup selects one provider ID and still checks shop ownership", async () => {
  const read = (file) => readFile(new URL(file, import.meta.url), "utf8");
  const [store, orders, sync] = await Promise.all([
    read("../lib/data-store.ts"),
    read("../lib/orders.ts"),
    read("../lib/pancake/order-sync-service.ts")
  ]);
  const lookup = store.split("export async function findStoredOrdersByPancakeId")[1].split("export async function")[0];
  assert.match(lookup, /upper\(btrim\(item_value ->> 'pancakeOrderId'\)\) = \$1/);
  assert.doesNotMatch(lookup, /catch|limit/i);
  assert.match(orders, /compactOrders\(candidates, deletedOrderKeys\(deleted\)\)/);
  const webhook = sync.split("async applyRemoteUpdate")[1].split("async pollStatuses")[0];
  assert.match(webhook, /readOrdersByPancakeId\(remoteId\)\)\.find\(\(candidate\) => this\.owns\(candidate\)/);
  assert.match(webhook, /ORDER_NOT_FOUND", 404/);
  assert.match(webhook, /releaseOrder\(order\)[\s\S]+await updateOrder/);
});

test("both webhook routes preserve orders on duplicates, tracking updates and database failures", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const shop1 = { ...order, code: "BLW-SHOP1", pancakeOrderId: " aBC " };
  const shop2 = { ...order, code: "BLW-SHOP2", pancakeOrderId: "ABC", pancakeConnectionId: "shop-2" };
  const rows = new Map([[shop1.code, shop1], [shop2.code, shop2]]);
  const deleted = new Set();
  const lookups = [];
  const refreshes = [];
  let readsFail = false;
  let writes = 0;
  let logs = 0;
  const mocks = {
    "next/server": {
      after: (job) => refreshes.push(job),
      NextResponse: Response
    },
    "@/lib/data-store": {
      hasDatabase: () => true,
      async findStoredOrdersByPancakeId(id) {
        if (readsFail) throw new Error("staging read failure");
        lookups.push(id);
        return [...rows.values()].filter((row) => row.pancakeOrderId.trim().toUpperCase() === id);
      },
      async readKeyedJsonStoreDatabaseStatus(namespace) {
        assert.equal(namespace, "deleted-order-records", "must not download the order store");
        return { ok: true, records: Object.fromEntries([...deleted].map((code) => [code, { code }])) };
      },
      async readKeyedJsonRecordDatabaseStatus(namespace, key) {
        return { ok: !readsFail, record: namespace === "order-records" ? rows.get(key) : deleted.has(key) ? { code: key } : null };
      },
      withDataStoreLock: async (_key, job) => job(),
      async writeKeyedJsonRecord(namespace, key, value) {
        assert.equal(namespace, "order-records");
        assert.ok(rows.has(key), "webhook must never create an order");
        writes++;
        rows.set(key, JSON.parse(JSON.stringify(value)));
      }
    },
    "@/lib/pancake/pancake-service": {
      PancakeService: class {
        constructor(id = "shop-1") { this.id = id; }
        connectionId() { return this.id; }
      }
    },
    "@/lib/pancake/connections": {
      pancakeConnection: (id) => ({ webhookSecret: `test-${id}` }),
      pancakeConnectionForOrder: (row) => row.pancakeConnectionId || "shop-1"
    },
    "@/lib/pancake/logger": { PancakeLogger: { write: async () => { logs++; } } },
    "@/lib/pancake/inventory-service": { InventoryService: class {} },
    "@/lib/pancake/connection-product-links": {},
    "@/lib/pancake/queue-handler": {},
    "@/lib/pancake/tracking-refresh": {}
  };
  const modules = new Map();
  function load(file) {
    if (modules.has(file)) return modules.get(file).exports;
    const module = { exports: {} };
    modules.set(file, module);
    const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
    });
    const evaluate = runInThisContext(`(function (require, module, exports) { ${outputText}\n})`, { filename: file });
    evaluate((name) => {
      if (Object.hasOwn(mocks, name)) return mocks[name];
      if (isBuiltin(name)) return require(name);
      assert.ok(name.startsWith("@/") || name.startsWith("."), `Unexpected import: ${name}`);
      const path = name.startsWith("@/") ? resolve(root, name.slice(2)) : resolve(dirname(file), name);
      return load(path.endsWith(".ts") ? path : `${path}.ts`);
    }, module, module.exports);
    return module.exports;
  }
  const routes = [
    load(resolve(root, "app/api/webhooks/pancake/route.ts")).POST,
    load(resolve(root, "app/api/webhooks/pancake/shop-2/route.ts")).POST
  ];
  const send = (shop, body, secret = `test-shop-${shop}`) => routes[shop - 1](new Request("https://staging.invalid/webhook", {
    method: "POST", headers: { "x-pancake-secret": secret }, body: JSON.stringify(body)
  }));
  assert.equal((await send(2, { id: "abc" }, "invalid")).status, 401);
  assert.equal(lookups.length, 0);
  const tracking = { id: "abc", status: "packing", tracking_code: "SPXVN123456789012" };
  assert.equal((await send(2, tracking)).status, 200);
  assert.equal(rows.get(shop2.code).trackingCode, tracking.tracking_code);
  assert.equal(rows.get(shop2.code).total, shop2.total);
  assert.equal(rows.get(shop2.code).status, "paid");
  assert.equal(rows.get(shop1.code).trackingCode, undefined);
  for (let i = 0; i < 25; i++) assert.equal((await send(2, tracking)).status, 200);
  assert.equal(writes, 1);
  assert.equal(logs, 1);
  assert.equal(refreshes.length, 0);
  assert.equal((await send(1, { id: "abc", status: "packing" })).status, 200);
  assert.equal(refreshes.length, 1, "orders without tracking retain the background refresh");
  deleted.add(shop2.code);
  const writesBeforeMissing = writes;
  assert.equal((await send(2, tracking)).status, 400);
  assert.equal(writes, writesBeforeMissing);
  readsFail = true;
  assert.equal((await send(2, tracking)).status, 500);
  assert.equal(rows.size, 2);

  const stressOrders = Number(process.env.PANCAKE_WEBHOOK_STRESS_ORDERS || 0);
  if (!stressOrders) return;
  assert.ok(Number.isSafeInteger(stressOrders) && stressOrders >= 2 && stressOrders <= 10000 && stressOrders % 2 === 0);
  readsFail = false;
  deleted.clear();
  rows.clear();
  writes = 0;
  logs = 0;
  lookups.length = 0;
  for (let index = 0; index < stressOrders / 2; index++) {
    const id = `SHARED-${index}`;
    for (const shop of [1, 2]) {
      const code = `WEB1-${shop}-${index}`;
      rows.set(code, { ...order, code, pancakeOrderId: id, pancakeConnectionId: `shop-${shop}` });
    }
    for (const shop of [1, 2]) {
      const code = `WEB1-${shop}-${index}`;
      const trackingCode = `SPXVN${String(index * 2 + shop).padStart(12, "0")}`;
      const event = { id, status: "packing", tracking_code: trackingCode };
      const writeBaseline = writes;
      assert.equal((await send(shop, event)).status, 200);
      assert.equal((await send(shop, event)).status, 200);
      assert.equal(writes, writeBaseline + 1);
      assert.equal(rows.get(code).trackingCode, trackingCode);
      assert.equal(rows.get(code).total, order.total);
      assert.equal(rows.get(code).status, "paid");
    }
  }
  assert.equal(rows.size, stressOrders);
  assert.equal(writes, stressOrders);
  assert.equal(logs, stressOrders);
  assert.equal(lookups.length, stressOrders * 2);
  console.log(`Verified ${stressOrders} orders across both webhook routes: ${writes} changes, ${stressOrders} duplicate writes skipped.`);
});
