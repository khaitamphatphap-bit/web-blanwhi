import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("storage health loads once on entry and remains available on demand", async () => {
  const source = await readFile(new URL("../app/admin/orders/orders-admin.tsx", import.meta.url), "utf8");
  assert.match(source, /useEffect\(\(\) => \{\s*refreshStorageHealth\(\)\.catch\(\(\) => undefined\);\s*\}, \[\]\);/);
  assert.equal((source.match(/refreshStorageHealth\(\)\.catch/g) || []).length, 1);
  assert.match(source, /onClick=\{refreshStorageHealth\}/);
  assert.match(source, /fetch\("\/api\/admin\/storage-health", \{ method: "POST" \}\)[\s\S]*?await refreshStorageHealth\(\)/);
  assert.match(source, /const reconciliationTimer = window\.setInterval/);
  assert.match(source, /const shippingTimer = window\.setInterval/);
});

test("health GET reads only a SQL summary while manual backup keeps complete orders", async () => {
  const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
  const [route, store] = await Promise.all([
    read("../app/api/admin/storage-health/route.ts"),
    read("../lib/data-store.ts")
  ]);
  const [get, post] = route.split("export async function GET")[1].split("export async function POST");
  assert.match(get, /readOrderStorageSummary\(\)/);
  assert.doesNotMatch(get, /readOrders\(\)/);
  assert.match(post, /readOrders\(\)[\s\S]*createJsonStoreBackup\("orders.json", orders/);
  const summary = store.split("export async function readStoredOrderSummary")[1].split("export async function")[0];
  assert.match(summary, /count\(\*\)::int/);
  assert.match(summary, /deleted-order-records/);
  assert.doesNotMatch(summary, /select\s+\*|insert into|delete from|update blanwhi/i);
});
