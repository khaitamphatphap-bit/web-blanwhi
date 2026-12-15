// ⚠️ CHỈ DÙNG CHO NHÁNH THỬ preview/db-singapore-test. KHÔNG BAO GIỜ GỘP VÀO main.
//
// Bản Preview này nối vào bản sao database trên VPS Singapore (blanwhi_test),
// và phải KHÔNG chạm vào bất kỳ hệ thống thật nào:
// - xoá khoá Pancake (shop 1, shop 2): đơn thử không sang Pancake thật;
// - xoá khoá ZaloPay / MoMo / VNPay / giao hàng: không tạo thanh toán hay vận đơn thật;
// - xoá khoá ghi Cloudflare R2 và Vercel Blob: không ghi vào kho ảnh/backup thật;
// - xoá mọi chuỗi kết nối Neon: không đọc/ghi DB thật.
// Chỉ giữ R2_PUBLIC_BASE_URL (đường dẫn ảnh công khai, chỉ đọc).
// Nếu chưa có BLANWHI_PREVIEW_DATABASE_URL thì web chạy không có DB (vẫn an toàn).
const WIPE = /^(PANCAKE|PANCAKE2|ZALOPAY|MOMO|VNPAY|DELIVERY|R2|BLOB|CRON|STORAGE|POSTGRES|DATABASE|NEON|SUPABASE|PG)/;
const KEEP = new Set(["R2_PUBLIC_BASE_URL", "BLANWHI_PREVIEW_DATABASE_URL"]);

export function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const previewDatabaseUrl = process.env.BLANWHI_PREVIEW_DATABASE_URL || "";
  const removed: string[] = [];
  for (const name of Object.keys(process.env)) {
    if (WIPE.test(name) && !KEEP.has(name)) {
      delete process.env[name];
      removed.push(name);
    }
  }
  if (previewDatabaseUrl) process.env.DATABASE_URL = previewDatabaseUrl;
  console.log(`[preview-sandbox] removed ${removed.length} env vars; database=${previewDatabaseUrl ? "VPS test copy" : "none"}`);
}
// redeploy 2026-12-15: preview database variable added
