// 請求本文：限制大小的讀取與 JSON 解析（對應本機版 server.py 的 _read_limited_body）。

// 防護 5 開始：請求本文大小限制（在解析 JSON 之前）
/**
 * 讀取請求本文；超過 limit 位元組就回傳 null，不繼續讀，也不解析。
 * Content-Length 只是宣告，不能信，所以串流時也逐塊累計。
 */
export async function readLimitedBody(request: Request, limit: number): Promise<Uint8Array | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    if (!/^[0-9]+$/.test(declared.trim())) return null;
    if (Number(declared.trim()) > limit) return null;
  }
  if (request.body === null) return new Uint8Array(0);

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
// 防護 5 結束

/**
 * 解析成 JSON 物件；不是合法的 UTF-8、不是合法的 JSON、或最外層不是物件，都回傳 null。
 * 開頭的 UTF-8 BOM 會被去掉並接受（本機版的 Python json.loads 對 bytes 也是這樣，由共用向量核對）。
 */
export function parseJsonObject(bytes: Uint8Array): Record<string, unknown> | null {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}
