export function classifyRefundQuery(result: {
  return_code?: number; sub_return_code?: number; refund_status?: number;
  return_message?: string; sub_return_message?: string;
}) {
  const message = `${result.return_message || ""} ${result.sub_return_message || ""}`;
  const status = Number(result.refund_status || 0);
  const code = Number(result.return_code || 0);
  const detail = Number(result.sub_return_code || 0);
  if (status === 3 || code === 3 || [-1, -16].includes(detail)
    || /đang\s*(refund|hoàn|xử lý)|refunding|refund\s*in\s*progress|processing/i.test(message)) return "processing";
  if (status === 2 || code === 2) return "failed";
  if (detail < 0 || detail === 2 || status === 4) return "unknown";
  if (status === 1 || (!status && code === 1)) return "succeeded";
  return "unknown";
}
