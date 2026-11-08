import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const route = await readFile(new URL("../app/api/admin/pancake/poll/route.ts", import.meta.url), "utf8");
const admin = await readFile(new URL("../app/admin/orders/orders-admin.tsx", import.meta.url), "utf8");
const middleware = await readFile(new URL("../middleware.ts", import.meta.url), "utf8");

test("cron và admin dùng chung một quy trình đối soát", () => {
  assert.match(route, /async function runMaintenance\(request: Request, source: "cron" \| "admin"\)/);
  assert.match(route, /return runMaintenance\(request, "cron"\)/);
  assert.match(route, /return runMaintenance\(request, "admin"\)/);
});

test("cron giữ Bearer secret còn nút admin có header chống gọi ngoài giao diện", () => {
  assert.match(route, /auth !== `Bearer \$\{secret\}`/);
  assert.match(route, /x-blanwhi-admin-action/);
  assert.match(route, /reconcile-now/);
  assert.match(middleware, /pathname === "\/api\/admin\/pancake\/poll"/);
  assert.match(middleware, /pathname\.startsWith\("\/api\/admin"\)/);
});

test("trang đơn hàng có nút đối soát thủ công và khóa bấm trùng", () => {
  assert.match(admin, /maintenanceInFlight = useRef\(false\)/);
  assert.match(admin, /fetch\("\/api\/admin\/pancake\/poll", \{[\s\S]*?method: "POST"/);
  assert.match(admin, /"X-BLANWHI-Admin-Action": "reconcile-now"/);
  assert.match(admin, /Chạy đối soát ngay/);
  assert.match(admin, /Đối soát hoàn tất:/);
});
