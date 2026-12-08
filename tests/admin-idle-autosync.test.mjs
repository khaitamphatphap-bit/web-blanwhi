import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { ADMIN_ACTIVITY_EVENTS, ADMIN_IDLE_PAUSE_MS, isAdminAutoSyncActive } from "../lib/admin-activity.ts";

const readSource = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("tự cập nhật chạy khi đang thao tác và dừng sau đúng 5 phút không thao tác", () => {
  assert.equal(ADMIN_IDLE_PAUSE_MS, 5 * 60 * 1000);
  const start = 1_000_000;
  assert.equal(isAdminAutoSyncActive({ now: start, lastActivityAt: start, visibilityState: "visible" }), true);
  assert.equal(isAdminAutoSyncActive({ now: start + ADMIN_IDLE_PAUSE_MS - 1, lastActivityAt: start, visibilityState: "visible" }), true);
  assert.equal(isAdminAutoSyncActive({ now: start + ADMIN_IDLE_PAUSE_MS, lastActivityAt: start, visibilityState: "visible" }), false);
  assert.equal(isAdminAutoSyncActive({ now: start, lastActivityAt: start, visibilityState: "hidden" }), false);
});

test("chuột, phím, cuộn, chạm và focus đều tính là đang thao tác", () => {
  for (const name of ["pointerdown", "pointermove", "keydown", "wheel", "scroll", "touchstart", "focus"]) {
    assert.ok(ADMIN_ACTIVITY_EVENTS.includes(name), name);
  }
});

test("cả 3 nhịp tự động đều kiểm tra trạng thái thao tác trước khi gọi server, tần suất giữ nguyên", async () => {
  const source = await readSource("../app/admin/orders/orders-admin.tsx");
  const timers = [
    ["refreshTimer", /refreshOrders\(\{ silent: true \}\)/, 30000],
    ["shippingTimer", /updateAllShipping\(true\)/, 60000],
    ["reconciliationTimer", /reconcileAdminData\(\)/, 30000]
  ];
  for (const [name, call, interval] of timers) {
    const block = source.split(`const ${name} = window.setInterval(() => {`)[1].split(`}, ${interval});`)[0];
    assert.match(block, /if \(!autoSyncActive\(\)\) return;/, name);
    assert.match(block, call, name);
    assert.ok(block.indexOf("autoSyncActive") < block.search(call), `${name} phải kiểm tra trước khi gọi`);
  }
  assert.equal((source.match(/window\.clearInterval\(/g) || []).length, 3);
});

test("quay lại trang chạy ngay đồng bộ đầy đủ như lúc mở trang, không gọi trùng", async () => {
  const source = await readSource("../app/admin/orders/orders-admin.tsx");
  const entry = source.split("const runEntrySync = () => {")[1].split("};")[0];
  assert.match(entry, /updateAllShipping\(true, true\)/, "phải gửi lại đơn còn thiếu (full=1) như lúc mở trang");
  assert.match(entry, /reconcileAdminData\(\)/);
  const mark = source.split("const markActivity = () => {")[1].split("};")[0];
  assert.match(mark, /lastActivityAtRef\.current = Date\.now\(\)/);
  assert.match(mark, /if \(!autoSyncPausedRef\.current \|\| document\.visibilityState === "hidden"\) return;/);
  assert.ok(mark.indexOf("autoSyncPausedRef.current = false") < mark.indexOf("runEntrySync()"), "phải bỏ cờ tạm dừng trước khi chạy để không chạy hai lần");
  assert.match(source, /runEntrySync\(\);\s*for \(const eventName of ADMIN_ACTIVITY_EVENTS\)/, "vẫn chạy đồng bộ khi mở trang");
  // Chống chạy chồng của các hàm cũ vẫn còn.
  assert.match(source, /if \(shippingSyncInFlight\.current\)/);
  assert.match(source, /if \(adminReconciliationInFlight\.current\) return;/);
  // Gỡ listener khi rời trang.
  assert.match(source, /window\.removeEventListener\(eventName, markActivity, \{ capture: true \}\)/);
  assert.match(source, /document\.removeEventListener\("visibilitychange", onVisibilityChange\)/);
});

test("trang hiện thông báo khi đang tạm dừng", async () => {
  const source = await readSource("../app/admin/orders/orders-admin.tsx");
  assert.match(source, /\{autoSyncPaused && \(/);
  assert.match(source, /Đã tạm dừng tự cập nhật vì 5 phút không có thao tác/);
});
