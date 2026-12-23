import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("../lib/data-store.ts", import.meta.url), "utf8");
const orders = await readFile(new URL("../lib/orders.ts", import.meta.url), "utf8");

function functionSource(signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `thiếu ${signature}`);
  return source.slice(start, source.indexOf("\n}\n", start) + 3).replace(/^export /, "");
}

const code = ts.transpileModule([
  functionSource("function activeLockClient"),
  functionSource("export async function withDataStoreLock"),
  functionSource("export async function readJsonStore<T>")
].join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;

// respond(sql) may throw or return a result, like a Postgres connection.
function setup(respond = () => undefined) {
  const state = { connects: 0, pooled: [], onClient: [], released: [], reads: 0 };
  const context = new AsyncLocalStorage();
  const client = {
    async query(sql) {
      state.onClient.push(sql);
      return respond(sql) || { rows: [], command: sql.toUpperCase() };
    },
    release(error) { state.released.push(error); }
  };
  const active = () => (context.getStore()?.active ? context.getStore().client : null);
  const pool = {
    async connect() { state.connects += 1; return client; },
    async query(sql) {
      if (active()) return client.query(sql);
      state.pooled.push(sql);
      return { rows: [] };
    }
  };
  const readUncached = async () => { state.reads += 1; return state.reads; };
  const api = new Function(
    "databaseClientContext", "hasDatabase", "ensureDatabaseSchema", "getPool", "localStoreLocks", "jsonStoreReadRequests", "readJsonStoreUncached",
    `${code}\nreturn { withDataStoreLock, readJsonStore };`
  )(context, () => true, async () => {}, async () => pool, new Map(), new Map(), readUncached);
  return { ...api, pool, state };
}

test("mọi truy vấn và khóa lồng nhau dùng chung đúng một kết nối", async () => {
  const { withDataStoreLock, pool, state } = setup();
  await withDataStoreLock("website-inventory", async () => {
    await pool.query("read");
    await withDataStoreLock("order-update:A", () => pool.query("write"));
  });
  assert.equal(state.connects, 1);
  assert.deepEqual(state.pooled, []);
  assert.equal(state.onClient.filter((sql) => sql === "commit").length, 1);
  assert.deepEqual(state.released, [undefined]);
});

test("chờ khóa quá hạn thì rollback trước khi trả kết nối về pool", async () => {
  const { withDataStoreLock, state } = setup((sql) => {
    if (sql.includes("pg_advisory_xact_lock")) throw new Error("canceling statement due to lock timeout");
  });
  await assert.rejects(withDataStoreLock("busy", async () => assert.fail("không được chạy")), /lock timeout/);
  assert.equal(state.onClient.at(-1), "rollback");
  assert.equal(state.released.length, 1);
});

test("rollback không được thì hủy hẳn kết nối hỏng", async () => {
  const { withDataStoreLock, state } = setup((sql) => {
    if (sql === "rollback") throw new Error("connection lost");
  });
  await assert.rejects(withDataStoreLock("x", async () => { throw new Error("boom"); }), /boom/);
  assert.match(state.released[0].message, /connection lost/);
});

test("commit bị Postgres đổi thành rollback thì phải báo lỗi, không báo đã lưu", async () => {
  const { withDataStoreLock } = setup((sql) => (sql === "commit" ? { rows: [], command: "ROLLBACK" } : undefined));
  await assert.rejects(withDataStoreLock("x", async () => "saved"), /chưa được lưu/);
});

test("việc chạy nền sau commit không dùng lại kết nối đã trả", async () => {
  const { withDataStoreLock, pool, state } = setup();
  let finish;
  let background;
  await withDataStoreLock("x", async () => {
    background = new Promise((resolve) => { finish = resolve; }).then(() => pool.query("late"));
  });
  finish();
  await background;
  assert.deepEqual(state.pooled, ["late"]);
  assert.ok(!state.onClient.includes("late"));
});

test("trong khóa luôn đọc mới, không dùng chung lượt đọc bắt đầu trước khóa", async () => {
  const { withDataStoreLock, readJsonStore, state } = setup();
  const outside = readJsonStore("site-content.json", {});
  const joined = readJsonStore("site-content.json", {});
  const inside = await withDataStoreLock("website-inventory", () => readJsonStore("site-content.json", {}));
  assert.equal(await outside, await joined);
  assert.notEqual(inside, await outside);
  assert.equal(state.reads, 2);
});

test("pool thật chuyển truy vấn trong khóa sang kết nối đang giữ khóa", () => {
  assert.match(source, /\(activeLockClient\(\) \|\| pool\)\.query\(text, params\)/);
  const updateOrder = orders.slice(orders.indexOf("export async function updateOrder("), orders.indexOf("export async function deleteOrdersByCodes"));
  assert.doesNotMatch(updateOrder, /Promise\.all/);
});
