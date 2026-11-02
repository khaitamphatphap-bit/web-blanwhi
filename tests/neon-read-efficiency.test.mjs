import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const dataStore = await readFile(new URL("../lib/data-store.ts", import.meta.url), "utf8");
const orders = await readFile(new URL("../lib/orders.ts", import.meta.url), "utf8");
const customerRoute = await readFile(new URL("../app/api/orders/customer/route.ts", import.meta.url), "utf8");
const statusRoute = await readFile(new URL("../app/api/orders/route.ts", import.meta.url), "utf8");
const inventoryRoute = await readFile(new URL("../app/api/inventory/availability/route.ts", import.meta.url), "utf8");
const storefront = await readFile(new URL("../public/preview.html", import.meta.url), "utf8");

test("API khách chỉ đọc đúng mã đơn hoặc đúng thiết bị", () => {
  assert.match(dataStore, /item_key = any\(\$2::text\[\]\)/);
  assert.match(dataStore, /item_value ->> \$2 = \$3/);
  assert.match(orders, /export async function readOrdersByCodes/);
  assert.match(orders, /export async function readOrdersForCustomerSession/);
  assert.match(customerRoute, /readOrdersForCustomerSession/);
  assert.doesNotMatch(customerRoute, /await readOrders\(\)/);
  assert.match(statusRoute, /codes\.length \? await readOrdersByCodes\(codes\) : await readOrders\(\)/);
});

test("kiểm tra phiên bản tồn kho không tải cả catalog", () => {
  assert.match(dataStore, /select updated_at from blanwhi_store where store_key = \$1 limit 1/);
  assert.match(inventoryRoute, /if \(summary && versionState\.ok\)/);
  assert.match(inventoryRoute, /s-maxage=60/);
  assert.doesNotMatch(storefront, /availability\?summary=true&t=/);
});

test("làm mới đơn và tồn kho không tạo request dày hoặc chồng nhau", () => {
  assert.match(storefront, /customerOrderStatusRequest/);
  assert.match(storefront, /requestCustomerOrderStatusSync/);
  assert.match(storefront, /document\.visibilityState !== "visible"/);
  const sixtySecondIntervals = storefront.match(/60000/g) || [];
  assert.ok(sixtySecondIntervals.length >= 3);
  assert.doesNotMatch(storefront, /syncCustomerOrderStatuses\(\)\.then\(renderOrders\);\s*\}, 10000\)/);
});
