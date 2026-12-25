import crypto from "crypto";
import type { IntegrationConfig } from "@/lib/integrations";
import { PaymentMethod, ShopOrder } from "@/lib/types";
import { buildZaloPayRefundRequestId } from "@/lib/zalopay-refund-id";

const vnpayVersion = "2.1.0";
type PaymentConfig = IntegrationConfig["payment"];

function env(name: string, fallback = "") {
  return process.env[name] || fallback;
}

function cleanSecret(value?: string) {
  return (value || "").trim();
}

async function fetchZaloPayJson<T>(url: string, init: RequestInit, operation: string, timeoutMs = 12_000): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const text = await response.text();
    if (url === zaloPayProductionEndpoint("refund") && (!text.trim() || (!response.ok && !text.trimStart().startsWith("{")))) {
      throw new Error(`API hoàn tiền ZaloPay trả HTTP ${response.status}, chưa xác nhận đã nhận lệnh. Kiểm tra mã hoàn trước khi gửi lại.`);
    }
    let result: T;
    try {
      result = JSON.parse(text || "{}") as T;
    } catch {
      throw new Error(`${operation} trả dữ liệu không hợp lệ. Vui lòng thử lại.`);
    }
    if (!response.ok) {
      const message = (result as { return_message?: string; sub_return_message?: string }).sub_return_message
        || (result as { return_message?: string }).return_message;
      throw new Error(message || `${operation} trả lỗi HTTP ${response.status}. Vui lòng thử lại.`);
    }
    return result;
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error(`${operation} phản hồi quá thời gian. Vui lòng thử lại; hệ thống sẽ dùng mã giao dịch cũ để tránh tạo trùng đơn.`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function formatVnpDate(date: Date) {
  const pad = (value: number) => String(value).padStart(2, "0");
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds())
  ].join("");
}

function sortObject(input: Record<string, string | number>) {
  return Object.keys(input)
    .sort()
    .reduce<Record<string, string>>((result, key) => {
      result[key] = String(input[key]);
      return result;
    }, {});
}

function toQuery(input: Record<string, string>) {
  return new URLSearchParams(input).toString();
}

export function hmacSha512(data: string, secret: string) {
  return crypto.createHmac("sha512", secret).update(Buffer.from(data, "utf8")).digest("hex");
}

export function hmacSha256Base64(data: string, secret: string) {
  return crypto.createHmac("sha256", secret).update(data).digest("base64");
}

export function hmacSha256Hex(data: string, secret: string) {
  return crypto.createHmac("sha256", secret).update(data).digest("hex");
}

export function getBaseUrl(request: Request) {
  const configured = env("NEXT_PUBLIC_SITE_URL");
  if (configured) return configured.replace(/\/$/, "");
  const url = new URL(request.url);
  return `${url.protocol}//${url.host}`;
}

export function createVnpayUrl(order: ShopOrder, request: Request, paymentConfig?: PaymentConfig) {
  const tmnCode = paymentConfig?.vnpay.tmnCode || env("VNPAY_TMN_CODE", "DEMO");
  const hashSecret = paymentConfig?.vnpay.hashSecret || env("VNPAY_HASH_SECRET");
  const paymentUrl = paymentConfig?.vnpay.paymentUrl || env("VNPAY_PAYMENT_URL", "https://sandbox.vnpayment.vn/paymentv2/vpcpay.html");
  const baseUrl = getBaseUrl(request);
  const now = new Date();
  const expire = new Date(now.getTime() + 15 * 60 * 1000);
  const ip =
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip") ||
    "127.0.0.1";
  const params = sortObject({
    vnp_Amount: order.total * 100,
    vnp_Command: "pay",
    vnp_CreateDate: formatVnpDate(now),
    vnp_CurrCode: "VND",
    vnp_ExpireDate: formatVnpDate(expire),
    vnp_IpAddr: ip,
    vnp_Locale: "vn",
    vnp_OrderInfo: `Thanh toan don hang ${order.code}`,
    vnp_OrderType: "fashion",
    vnp_ReturnUrl: `${baseUrl}/payment-result?provider=vnpay&orderCode=${order.code}`,
    vnp_TmnCode: tmnCode,
    vnp_TxnRef: order.code,
    vnp_Version: vnpayVersion
  });
  const query = toQuery(params);
  const secureHash = hashSecret ? hmacSha512(query, hashSecret) : "";
  return `${paymentUrl}?${query}${secureHash ? `&vnp_SecureHash=${secureHash}` : ""}`;
}

export function verifyVnpayParams(searchParams: URLSearchParams, paymentConfig?: PaymentConfig) {
  const secret = paymentConfig?.vnpay.hashSecret || env("VNPAY_HASH_SECRET");
  if (!secret) return { ok: false, reason: "Missing VNPAY_HASH_SECRET" };
  const receivedHash = searchParams.get("vnp_SecureHash");
  const params: Record<string, string> = {};
  searchParams.forEach((value, key) => {
    if (key !== "vnp_SecureHash" && key !== "vnp_SecureHashType") params[key] = value;
  });
  const signed = toQuery(sortObject(params));
  const expected = hmacSha512(signed, secret);
  return { ok: expected === receivedHash, reason: expected === receivedHash ? "OK" : "Invalid signature" };
}

export async function createMomoPayment(order: ShopOrder, request: Request, paymentConfig?: PaymentConfig) {
  const endpoint = paymentConfig?.momo.endpoint || env("MOMO_ENDPOINT", "https://test-payment.momo.vn/v2/gateway/api/create");
  const partnerCode = paymentConfig?.momo.partnerCode || env("MOMO_PARTNER_CODE", "MOMOBKUN20180529");
  const accessKey = paymentConfig?.momo.accessKey || env("MOMO_ACCESS_KEY");
  const secretKey = paymentConfig?.momo.secretKey || env("MOMO_SECRET_KEY");
  const baseUrl = getBaseUrl(request);
  const requestId = `${order.code}-${Date.now()}`;
  const orderInfo = `Thanh toan don hang ${order.code}`;
  const redirectUrl = `${baseUrl}/payment-result?provider=momo&orderCode=${order.code}`;
  const ipnUrl = `${baseUrl}/api/payments/momo-ipn`;
  const extraData = "";
  const requestType = "captureWallet";

  if (!accessKey || !secretKey) {
    return {
      payUrl: `${baseUrl}/payment-result?provider=momo&orderCode=${order.code}&resultCode=0&demo=1`,
      qrCodeUrl: "",
      deeplink: "",
      requestId,
      demo: true
    };
  }

  const rawSignature = [
    `accessKey=${accessKey}`,
    `amount=${order.total}`,
    `extraData=${extraData}`,
    `ipnUrl=${ipnUrl}`,
    `orderId=${order.code}`,
    `orderInfo=${orderInfo}`,
    `partnerCode=${partnerCode}`,
    `redirectUrl=${redirectUrl}`,
    `requestId=${requestId}`,
    `requestType=${requestType}`
  ].join("&");

  const signature = crypto.createHmac("sha256", secretKey).update(rawSignature).digest("hex");
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      partnerCode,
      partnerName: "BLANWHI",
      storeId: "BLANWHI",
      requestId,
      amount: order.total,
      orderId: order.code,
      orderInfo,
      redirectUrl,
      ipnUrl,
      lang: "vi",
      requestType,
      autoCapture: true,
      extraData,
      signature
    })
  });
  return response.json() as Promise<{ payUrl?: string; qrCodeUrl?: string; deeplink?: string; requestId: string; message?: string }>;
}

export function verifyMomoBody(body: Record<string, unknown>, paymentConfig?: PaymentConfig) {
  const secretKey = paymentConfig?.momo.secretKey || env("MOMO_SECRET_KEY");
  const accessKey = paymentConfig?.momo.accessKey || env("MOMO_ACCESS_KEY");
  if (!secretKey || !accessKey) return { ok: false, reason: "Missing MOMO_SECRET_KEY or MOMO_ACCESS_KEY" };
  const received = String(body.signature ?? "");
  const rawSignature = [
    `accessKey=${accessKey}`,
    `amount=${body.amount ?? ""}`,
    `extraData=${body.extraData ?? ""}`,
    `message=${body.message ?? ""}`,
    `orderId=${body.orderId ?? ""}`,
    `orderInfo=${body.orderInfo ?? ""}`,
    `orderType=${body.orderType ?? ""}`,
    `partnerCode=${body.partnerCode ?? ""}`,
    `payType=${body.payType ?? ""}`,
    `requestId=${body.requestId ?? ""}`,
    `responseTime=${body.responseTime ?? ""}`,
    `resultCode=${body.resultCode ?? ""}`,
    `transId=${body.transId ?? ""}`
  ].join("&");
  const expected = crypto.createHmac("sha256", secretKey).update(rawSignature).digest("hex");
  return { ok: expected === received, reason: expected === received ? "OK" : "Invalid signature" };
}

export async function createZaloPayPayment(order: ShopOrder, request: Request, paymentConfig?: PaymentConfig, options: { retry?: boolean } = {}) {
  const configuredEndpoint = cleanSecret(paymentConfig?.zalopay.endpoint) || cleanSecret(env("ZALOPAY_ENDPOINT", "https://openapi.zalopay.vn/v2/create"));
  const endpoint = configuredEndpoint.includes("sb-openapi.zalopay.vn") || configuredEndpoint.toLowerCase().includes("sandbox")
    ? "https://openapi.zalopay.vn/v2/create"
    : configuredEndpoint;
  const appId = cleanSecret(paymentConfig?.zalopay.appId) || cleanSecret(env("ZALOPAY_APP_ID"));
  const key1 = cleanSecret(paymentConfig?.zalopay.key1) || cleanSecret(env("ZALOPAY_KEY1"));
  const baseUrl = getBaseUrl(request);
  const now = Date.now();
  const date = new Date();
  const yymmdd = `${String(date.getFullYear()).slice(-2)}${String(date.getMonth() + 1).padStart(2, "0")}${String(date.getDate()).padStart(2, "0")}`;
  const retryToken = `R${now.toString(36).slice(-6).toUpperCase()}`;
  const appTransId = options.retry ? `${yymmdd}_${retryToken}_${order.code}` : `${yymmdd}_${order.code}`;
  const appUser = order.customer.phone || order.customer.name || "blanwhi";
  const item = JSON.stringify(order.items.map((line) => ({
    itemid: line.productId,
    itemname: line.name,
    itemprice: line.unitPrice,
    itemquantity: line.quantity
  })));
  const embedData = JSON.stringify({
    redirecturl: `${baseUrl}/payment-result?provider=zalopay&orderCode=${order.code}`
  });

  if (!appId || !key1) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("Website chưa cấu hình đủ App ID hoặc Key 1 ZaloPay production.");
    }
    return {
      order_url: `${baseUrl}/payment-result?provider=zalopay&orderCode=${order.code}&demo=1`,
      app_trans_id: appTransId,
      demo: true
    };
  }

  const data = `${appId}|${appTransId}|${appUser}|${order.total}|${now}|${embedData}|${item}`;
  const body = new URLSearchParams({
    app_id: appId,
    app_user: appUser,
    app_time: String(now),
    amount: String(order.total),
    app_trans_id: appTransId,
    embed_data: embedData,
    item,
    description: `BLANWHI - thanh toan don hang ${order.code}`,
    bank_code: "",
    expire_duration_seconds: "300",
    callback_url: `${baseUrl}/api/payments/zalopay-ipn`,
    mac: hmacSha256Hex(data, key1)
  });

  const result = await fetchZaloPayJson<{ order_url?: string; zp_trans_token?: string; order_token?: string; app_trans_id?: string; return_code?: number; return_message?: string; sub_return_message?: string; demo?: boolean }>(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body
  }, "ZaloPay tạo giao dịch");
  return { ...result, app_trans_id: result.app_trans_id || appTransId };
}

function zaloPayProductionEndpoint(pathname: "create" | "query" | "refund" | "query_refund") {
  return `https://openapi.zalopay.vn/v2/${pathname}`;
}

function getZaloPayCredentials(paymentConfig?: PaymentConfig) {
  const appId = cleanSecret(paymentConfig?.zalopay.appId) || cleanSecret(env("ZALOPAY_APP_ID"));
  const key1 = cleanSecret(paymentConfig?.zalopay.key1) || cleanSecret(env("ZALOPAY_KEY1"));
  return { appId, key1 };
}

function zaloPayDatePrefix(date = new Date()) {
  return `${String(date.getFullYear()).slice(-2)}${String(date.getMonth() + 1).padStart(2, "0")}${String(date.getDate()).padStart(2, "0")}`;
}

function zaloPayAppTransIdForOrder(order: ShopOrder) {
  const saved = cleanSecret(order.paymentProviderOrderId || order.providerOrderId);
  if (saved.includes("_")) return saved;
  const date = new Date(order.createdAt || Date.now());
  return `${zaloPayDatePrefix(date)}_${order.code}`;
}

export function zaloPayRefundRequestId(order: ShopOrder, paymentConfig?: PaymentConfig, date = new Date()) {
  const { appId } = getZaloPayCredentials(paymentConfig);
  if (!appId) throw new Error("Website chưa cấu hình App ID ZaloPay production để hoàn tiền.");
  return buildZaloPayRefundRequestId(order, appId, date);
}

export async function queryZaloPayPayment(order: ShopOrder, paymentConfig?: PaymentConfig) {
  const { appId, key1 } = getZaloPayCredentials(paymentConfig);
  const appTransId = zaloPayAppTransIdForOrder(order);
  if (!appId || !key1) throw new Error("Website chưa cấu hình đủ App ID hoặc Key 1 ZaloPay production để kiểm tra giao dịch.");
  if (!appTransId) throw new Error("Đơn ZaloPay này chưa có app_trans_id để kiểm tra giao dịch.");

  const data = `${appId}|${appTransId}|${key1}`;
  const result = await fetchZaloPayJson<{
    return_code?: number;
    return_message?: string;
    sub_return_code?: number;
    sub_return_message?: string;
    is_processing?: boolean;
    amount?: number;
    zp_trans_id?: string | number;
    server_time?: number;
    refund_status?: number;
  }>(zaloPayProductionEndpoint("query"), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      app_id: appId,
      app_trans_id: appTransId,
      mac: hmacSha256Hex(data, key1)
    })
  }, "ZaloPay kiểm tra giao dịch");
  return {
    ...result,
    app_trans_id: appTransId,
    zp_trans_id: result.zp_trans_id ? String(result.zp_trans_id) : ""
  };
}

export async function refundZaloPayPayment(order: ShopOrder, paymentConfig?: PaymentConfig, reason = "Huy don hang") {
  const { appId, key1 } = getZaloPayCredentials(paymentConfig);
  if (!appId || !key1) throw new Error("Website chưa cấu hình đủ App ID hoặc Key 1 ZaloPay production để hoàn tiền.");

  let zpTransId = cleanSecret(order.transactionId);
  let paidAmount = Math.max(0, Math.floor(Number(order.total) || 0));
  let appTransId = cleanSecret(order.paymentProviderOrderId || order.providerOrderId);
  if (!zpTransId) {
    const query = await queryZaloPayPayment(order, paymentConfig);
    const returnCode = Number(query.return_code || 0);
    if (returnCode !== 1 || !query.zp_trans_id) {
      throw new Error(query.sub_return_message || query.return_message || "ZaloPay chưa xác nhận giao dịch đã thanh toán nên chưa thể hoàn tiền tự động.");
    }
    zpTransId = query.zp_trans_id;
    paidAmount = Math.max(0, Math.floor(Number(query.amount || order.total) || 0));
    appTransId = query.app_trans_id;
  }

  const amount = Math.max(0, Math.min(Math.floor(Number(order.total) || 0), paidAmount || Number(order.total) || 0));
  if (!amount) throw new Error("Số tiền hoàn ZaloPay không hợp lệ.");

  const timestamp = Date.now();
  // A stable request id makes retries idempotent when the client retries a
  // cancellation after ZaloPay accepted it but before our database update.
  const mRefundId = zaloPayRefundRequestId(order, paymentConfig);
  const description = reason.slice(0, 100) || `Hoan tien don ${order.code}`;
  const data = `${appId}|${zpTransId}|${amount}|${description}|${timestamp}`;
  const body = new URLSearchParams({
    app_id: appId,
    m_refund_id: mRefundId,
    zp_trans_id: zpTransId,
    amount: String(amount),
    timestamp: String(timestamp),
    description,
    mac: hmacSha256Hex(data, key1)
  });

  const result = await fetchZaloPayJson<{
    return_code?: number;
    return_message?: string;
    sub_return_code?: number;
    sub_return_message?: string;
    refund_id?: string | number;
  }>(zaloPayProductionEndpoint("refund"), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body
  }, "ZaloPay hoàn tiền");
  return {
    ...result,
    m_refund_id: mRefundId,
    amount,
    app_trans_id: appTransId,
    zp_trans_id: zpTransId
  };
}

export async function queryZaloPayRefund(mRefundId: string, paymentConfig?: PaymentConfig) {
  const { appId, key1 } = getZaloPayCredentials(paymentConfig);
  if (!appId || !key1) throw new Error("Website chưa cấu hình đủ App ID hoặc Key 1 ZaloPay production để kiểm tra hoàn tiền.");
  if (!cleanSecret(mRefundId)) throw new Error("Thiếu mã yêu cầu hoàn tiền ZaloPay.");
  const timestamp = Date.now();
  const data = `${appId}|${mRefundId}|${timestamp}`;
  return fetchZaloPayJson<{
    return_code?: number;
    return_message?: string;
    sub_return_code?: number;
    sub_return_message?: string;
    refund_status?: number;
    refund_id?: string | number;
  }>(zaloPayProductionEndpoint("query_refund"), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      app_id: appId,
      m_refund_id: mRefundId,
      timestamp: String(timestamp),
      mac: hmacSha256Hex(data, key1)
    })
  }, "ZaloPay kiểm tra hoàn tiền");
}

export function verifyZaloPayBody(body: Record<string, unknown>, paymentConfig?: PaymentConfig) {
  const key2 = cleanSecret(paymentConfig?.zalopay.key2) || cleanSecret(env("ZALOPAY_KEY2"));
  if (!key2) return { ok: false, reason: "Missing ZALOPAY_KEY2" };
  const data = String(body.data ?? "");
  const received = String(body.mac ?? "");
  const expected = hmacSha256Hex(data, key2);
  return { ok: expected === received, reason: expected === received ? "OK" : "Invalid signature" };
}

export function verifyZaloPayRedirectParams(params: URLSearchParams, paymentConfig?: PaymentConfig) {
  const key2 = cleanSecret(paymentConfig?.zalopay.key2) || cleanSecret(env("ZALOPAY_KEY2"));
  if (!key2) return { ok: false, reason: "Missing ZALOPAY_KEY2" };
  const checksumData = [
    params.get("appid") ?? "",
    params.get("apptransid") ?? "",
    params.get("pmcid") ?? "",
    params.get("bankcode") ?? "",
    params.get("amount") ?? "",
    params.get("discountamount") ?? "",
    params.get("status") ?? ""
  ].join("|");
  const received = params.get("checksum") ?? "";
  const expected = hmacSha256Hex(checksumData, key2);
  return { ok: expected === received, reason: expected === received ? "OK" : "Invalid ZaloPay redirect checksum" };
}

export function fallbackPaymentUrl(order: ShopOrder, method: PaymentMethod, request: Request) {
  const baseUrl = getBaseUrl(request);
  return `${baseUrl}/payment-result?provider=${method}&orderCode=${order.code}&demo=1`;
}
