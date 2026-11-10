// 請求來源檢查與安全標頭（對應本機版 server.py 的防護 5）。套用在所有路徑，靜態檔也一樣。

// 防護 5 開始：請求來源檢查與回應標頭
// 這三個標頭的字串與本機版逐字相同（由共用向量核對）。
export const CSP = "default-src 'self'; frame-ancestors 'none'";

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": CSP,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

/** Host 標頭（轉小寫）要完整等於允許清單中的某一項（含埠號）。沒有 Host 就拒絕。 */
export function hostAllowed(hostHeader: string | null, allowedHosts: readonly string[]): boolean {
  if (!hostHeader) return false;
  return allowedHosts.includes(hostHeader.trim().toLowerCase());
}

/** 沒有 Origin 通過；有 Origin 必須與本站同源（包含 "null" 一律拒絕）。 */
export function originAllowed(origin: string | null, siteOrigin: string): boolean {
  if (origin === null) return true;
  return origin.toLowerCase() === siteOrigin.toLowerCase();
}

/**
 * 每個回應都要加安全標頭，包含 403、404 與靜態檔。
 * 複製成新的 Response，因為從 ASSETS 拿到的回應，標頭不一定能直接修改。
 * （官方也說明 _headers 檔不套用在 Worker 產生的回應，所以標頭一律在這裡加。）
 */
export function withSecurityHeaders(response: Response, extra: Record<string, string> = {}): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
// 防護 5 結束
