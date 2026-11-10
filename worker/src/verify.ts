// 出處驗證（對應本機版 verify.py，架構文件第 6 節）。
//
// 驗證只證明：引用的文件存在、版本日期對得上、片段真的出現在那份文件裡。
// 不證明回答的內容正確，那部分靠承辦人驗收。
//
// 所有索引都以 Unicode code point 計算（和 Python 一致），不是 JS 的 UTF-16 單位。

import { isPySpace, pyLen, pyStrip } from "./pystr";
import type { ModelResponse, SourceDoc } from "./schema";

// 防護 4 開始：輸出檢查（出處驗證）

// 標準化時額外視為空白的字元（零寬空白、BOM、軟連字號等）。
const EXTRA_BLANKS = new Set(["\u200B", "\u200C", "\u200D", "\u2060", "\uFEFF", "\u00AD"]);

export interface VerifyResult {
  ok: boolean;
  reason: string | null;
  /** 與 response.citations 一一對應：文件原文中對應的那一段。ok 為 false 時是空的。 */
  shown_quotes: string[];
}

function isBlank(ch: string): boolean {
  return isPySpace(ch) || EXTRA_BLANKS.has(ch);
}

/**
 * 逐字元做 NFKC 並刪除空白類字元，同時記下每個保留字元對應原文第幾個 code point。
 * 逐字元處理才能對回原文。代價：少數組合字元與整串 NFKC 結果不同，這種情況判定不通過，寧可不放行。
 */
export function normalizeWithMap(text: string): { text: string; map: number[] } {
  const out: string[] = [];
  const map: number[] = [];
  let i = 0;
  for (const ch of text) {
    for (const c of ch.normalize("NFKC")) {
      if (isBlank(c)) continue;
      out.push(c);
      map.push(i);
    }
    i++;
  }
  return { text: out.join(""), map };
}

export function normalize(text: string): string {
  return normalizeWithMap(text).text;
}

/** 在文件內文中找片段；找到就回傳文件原文中對應的那一段，找不到回傳 null。 */
export function findOriginalSpan(body: string, quote: string, minChars: number): string | null {
  const nq = normalize(quote);
  const nqLen = pyLen(nq);
  if (nqLen < minChars) return null;
  const { text: nbody, map } = normalizeWithMap(body);
  const unitPos = nbody.indexOf(nq);
  if (unitPos < 0) return null;
  const cpPos = pyLen(nbody.slice(0, unitPos)); // UTF-16 位置換成 code point 位置
  const start = map[cpPos];
  const last = map[cpPos + nqLen - 1];
  if (start === undefined || last === undefined) return null;
  return Array.from(body)
    .slice(start, last + 1)
    .join("");
}

/**
 * docs 必須是這次 prompt 實際放進去的文件。
 * status 不是 answered 時不需要引用，直接通過（卡片由呼叫端決定）。
 * answered 時：至少一則引用，全部引用都通過；任何一則沒過，整則作廢。
 */
export function verify(
  response: ModelResponse,
  docs: ReadonlyMap<string, SourceDoc>,
  minQuoteChars: number,
): VerifyResult {
  const fail = (reason: string): VerifyResult => ({ ok: false, reason, shown_quotes: [] });

  if (response.status !== "answered") return { ok: true, reason: null, shown_quotes: [] };
  if (pyStrip(response.answer) === "") return fail("empty_answer");
  if (response.citations.length === 0) return fail("no_citation");

  const shown: string[] = [];
  for (const c of response.citations) {
    const doc = docs.get(c.doc_id);
    if (doc === undefined) return fail("unknown_doc");
    if (c.version_date !== doc.version_date) return fail("version_mismatch");
    const span = findOriginalSpan(doc.body, c.quote, minQuoteChars);
    if (span === null) return fail("quote_not_found");
    shown.push(span);
  }

  const n = response.citations.length;
  for (const items of [response.next_steps, response.forms, response.deadlines, response.contacts]) {
    for (const item of items) {
      if (item.cite.length === 0) return fail("item_without_cite");
      if (item.cite.some((idx) => idx < 0 || idx >= n)) return fail("cite_out_of_range");
    }
  }
  return { ok: true, reason: null, shown_quotes: shown };
}

// 「適用」欄的 term：必須像學年度或學期，而且要出現在該條目 cite 所指文件的內文裡。
// 兩項都過才顯示；沒過只省略「適用」那一段，其他內容照常顯示。
// \b 在 Python 是 Unicode 版（CJK 也算文字字元），JS 的 \b 只認 ASCII，所以改用 lookaround 對齊。
const WORD = "\\p{L}\\p{N}_";
const SEMESTER_LIKE = new RegExp(
  `學年|學期|semester|academic\\s*year|(?<![${WORD}])(?:fall|spring|summer|winter)(?![${WORD}])`,
  "iu",
);

export const TERM_OK = "ok";
export const TERM_NOT_A_SEMESTER = "not_a_semester";
export const TERM_NOT_IN_DOCUMENT = "not_in_document";

/** 回傳 TERM_OK、TERM_NOT_A_SEMESTER 或 TERM_NOT_IN_DOCUMENT。term 不可是空白。 */
export function checkTerm(term: string, citedBodies: string[]): string {
  if (!SEMESTER_LIKE.test(term.normalize("NFKC"))) return TERM_NOT_A_SEMESTER;
  const needle = normalize(term);
  return citedBodies.some((body) => normalize(body).includes(needle)) ? TERM_OK : TERM_NOT_IN_DOCUMENT;
}

/**
 * 檢查每個期限的 term。回傳 (處理後的回答, 被拿掉的 term 的原因清單)。
 * - term 是 null 或空白：視為沒有 term，不算被拿掉。
 * - term 沒過：只把該條目的 term 改成 null，其他內容不動。
 * - 原因清單只有固定代號，不含 term 的內容。
 * 呼叫前必須已通過 verify()（cite 索引與文件都存在）。
 */
export function sanitizeTerms(
  response: ModelResponse,
  docs: ReadonlyMap<string, SourceDoc>,
): { response: ModelResponse; reasons: string[] } {
  const reasons: string[] = [];
  const deadlines = response.deadlines.map((d) => {
    if (d.term === null) return d;
    if (pyStrip(d.term) === "") return { ...d, term: null };
    const bodies = d.cite.map((i) => docs.get(response.citations[i]!.doc_id)!.body);
    const verdict = checkTerm(d.term, bodies);
    if (verdict === TERM_OK) return d;
    reasons.push(verdict);
    return { ...d, term: null };
  });
  return { response: { ...response, deadlines }, reasons };
}
// 防護 4 結束
