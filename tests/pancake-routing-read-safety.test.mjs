import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const dataStore = await read("lib/data-store.ts");
const connections = await read("lib/pancake/connections.ts");
const productLinks = await read("lib/pancake/connection-product-links.ts");

const start = dataStore.indexOf("export async function readCriticalJsonStore");
const source = dataStore.slice(start, dataStore.indexOf("\n}\n", start) + 2)
  .replace("export async function readCriticalJsonStore<T>(filename: string, fallback: T): Promise<T>", "return async function (filename, fallback)")
  .replaceAll("<T>", "");

function build(authoritativeRead) {
  return new Function("shouldUseDatabaseJsonStore", "readJsonStore", "readAuthoritativeJsonStore", "toStoreKey", "console", source)(
    () => true,
    async () => assert.fail("không được dùng đường đọc có giá trị dự phòng"),
    authoritativeRead,
    (filename) => filename.replace(/\.json$/, ""),
    { error() {} }
  );
}

const fallback = { activeNewOrders: "shop-1" };

test("đọc được database thì trả đúng shop đang chọn", async () => {
  const saved = { activeNewOrders: "shop-2" };
  assert.equal(await build(async () => saved)("pancake-routing.json", fallback), saved);
});

test("database lỗi thì báo lỗi 503, không lặng lẽ chuyển về Shop 1", async () => {
  for (const message of ["current transaction is aborted", "timeout exceeded when trying to connect", "canceling statement due to lock timeout"]) {
    await assert.rejects(
      build(async () => { throw new Error(message); })("pancake-routing.json", fallback),
      (error) => error.status === 503 && error.code === "CRITICAL_STORE_UNAVAILABLE" && !error.message.includes(message)
    );
  }
});

test("chỉ dùng mặc định khi cài đặt chưa từng được lưu", async () => {
  const readStore = build(async () => { throw new Error("DATABASE_STORE_MISSING:pancake-routing"); });
  assert.equal(await readStore("pancake-routing.json", fallback), fallback);
});

test("cài đặt shop và liên kết Shop 2 dùng đường đọc an toàn", () => {
  assert.match(connections, /readCriticalJsonStore<Partial<PancakeRoutingState>>\(routingStore/);
  assert.match(productLinks, /readCriticalJsonStore<Record<string, ConnectionProductLink>>\(shop2Store/);
  assert.doesNotMatch(connections, /\breadJsonStore\b/);
  assert.doesNotMatch(productLinks, /\breadJsonStore\b/);
});
