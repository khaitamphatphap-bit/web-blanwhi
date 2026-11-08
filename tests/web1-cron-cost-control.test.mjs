import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const vercelConfig = JSON.parse(await readFile(new URL("../vercel.json", import.meta.url), "utf8"));
const cron = await readFile(new URL("../app/api/admin/pancake/poll/route.ts", import.meta.url), "utf8");

test("web 1 không còn hai lịch quét database chồng nhau", () => {
  assert.deepEqual(vercelConfig.crons, [{
    path: "/api/admin/pancake/poll",
    schedule: "*/10 * * * *"
  }]);
});

test("cron hợp nhất vẫn giữ đủ tác vụ phục hồi nhưng theo lô hữu hạn", () => {
  const queueIndex = cron.indexOf("QueueHandler.process");
  const restoreIndex = cron.indexOf("missingPancakeOrders(maintenanceOrders)");
  const statusIndex = cron.indexOf("remotePageLimit: 2");
  const trackingIndex = cron.indexOf("refreshMissingPancakeTracking(latestOrders");
  const expressIndex = cron.indexOf("activeExpressOrders(latestOrders)");

  assert.ok(queueIndex >= 0);
  assert.ok(restoreIndex > queueIndex);
  assert.ok(statusIndex > restoreIndex);
  assert.ok(trackingIndex > statusIndex);
  assert.ok(expressIndex > trackingIndex);
  assert.match(cron, /return rotatingBatch\(orders\.filter[\s\S]*?\), 5\);/);
  assert.match(cron, /recoveryCutoff = Date\.now\(\) - 15 \* 60_000/);
  assert.match(cron, /force: true,[\s\S]*?limit: 6,[\s\S]*?rotate: true/);
  assert.match(cron, /remotePageLimit: 2/);
  assert.match(cron, /localOrders: maintenanceOrders/);
  assert.match(cron, /const runStep = async/);
  assert.match(cron, /retryScheduled: errors\.length > 0/);
});
