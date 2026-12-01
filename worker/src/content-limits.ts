// 回答內容限制：在出處驗證通過「之後」檢查，不放進送給 Gemini 的 schema，也不影響 verify 的引用規則。
//
// 三條規則，任何一條不過，整則回答作廢、改顯示「查不到」卡（呼叫端負責）：
//   1. 長度：answer 不超過 MAX_ANSWER_CHARS，每個項目的 text 不超過 MAX_ITEM_CHARS（以 Unicode code point 計算）。
//   2. 程式碼區塊：回答或項目文字含 ``` 或 ~~~ 就拒絕。
//   3. 網址：只偵測 http(s):// 與 www. 開頭的字串；必須出現在「被引用的文件」內文，或畫面上的聯絡資料裡，否則拒絕。
//
// 已知限制（刻意不處理）：
//   - 沒有 http(s):// 或 www. 前綴的網域（例如 example.com/path）不會被偵測，也就不會被擋。
//   - 電子郵件地址不在範圍內。
//   - 聯絡資料檔裡的 sources 只供維護核對、畫面不顯示，所以不算「聯絡資料」，不會放行其中的網址。
//
// MAX_ANSWER_CHARS 依 2026-12-01 的量測調為 800（見 docs/cloudflare-plan.md 17.12）；MAX_ITEM_CHARS 仍是暫定值。
// 上線後看紀錄裡被擋的次數再調整。

import { pyLen } from "./pystr";
import type { ModelResponse, SourceDoc } from "./schema";
import { normalize } from "./verify";

// 防護 4 開始：輸出檢查（內容限制：長度、程式碼區塊、網址）
export const MAX_ANSWER_CHARS = 800;
export const MAX_ITEM_CHARS = 200;

export type ContentProblem = "content_too_long" | "content_has_code" | "content_url_rejected";

const CODE_FENCE = /```|~~~/;
// 只取 ASCII 可見字元：中文標點與中文字不會被當成網址的一部分
const URL_PATTERN = /(?:https?:\/\/|www\.)[\x21-\x7e]+/gi;
const TRAILING_PUNCT = /[.,;:!?)\]}>'"`]+$/;

function texts(response: ModelResponse): { answer: string; items: string[] } {
  const items: string[] = [];
  for (const list of [response.next_steps, response.forms, response.deadlines, response.contacts]) {
    for (const item of list) items.push(item.text);
  }
  for (const d of response.deadlines) if (d.term !== null) items.push(d.term);
  return { answer: response.answer, items };
}

/** 抓出文字裡的網址，標準化後回傳（NFKC、去空白、小寫、去結尾標點與斜線）。 */
export function extractUrls(text: string): string[] {
  const out: string[] = [];
  for (const m of text.normalize("NFKC").matchAll(URL_PATTERN)) {
    const trimmed = m[0].replace(TRAILING_PUNCT, "").replace(/\/+$/, "");
    out.push(normalize(trimmed).toLowerCase());
  }
  return out;
}

/**
 * response 必須是 verify 通過的回答。
 * cited 是 citations 實際引用到的文件（不是 prompt 裡的所有文件）。
 * contactLines 是畫面上會顯示的聯絡資料文字。
 * 回傳 null 代表通過；否則回傳固定代號（只有代號，不含任何內容）。
 */
export function checkContent(
  response: ModelResponse,
  docs: ReadonlyMap<string, SourceDoc>,
  contactLines: readonly string[],
): ContentProblem | null {
  if (response.status !== "answered") return null;
  const { answer, items } = texts(response);
  const all = [answer, ...items];

  if (all.some((t) => CODE_FENCE.test(t))) return "content_has_code";

  const found = all.flatMap(extractUrls);
  if (found.length > 0) {
    const allowedText = [
      ...response.citations.map((c) => docs.get(c.doc_id)?.body ?? ""),
      ...contactLines,
    ]
      .map((t) => normalize(t.normalize("NFKC")).toLowerCase())
      .join("\n");
    if (found.some((u) => !allowedText.includes(u))) return "content_url_rejected";
  }

  if (pyLen(answer) > MAX_ANSWER_CHARS) return "content_too_long";
  if (items.some((t) => pyLen(t) > MAX_ITEM_CHARS)) return "content_too_long";
  return null;
}
// 防護 4 結束
