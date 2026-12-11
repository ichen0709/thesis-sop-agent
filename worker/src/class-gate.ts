// 班別判斷（選文件之前）：問題文字有明確指定班別才做選文件；沒有或判斷不出來，就放該階段全部文件，不多呼叫模型。
// 純函式：只做字串比對，不連網、不呼叫模型、不寫紀錄。只有 DOC_SELECTION 打開時才會用到。
//
// 關鍵字清單在 2026-12-11 由使用者定案，依班別名稱與常見簡稱擬定。不要依題庫的分類結果增減；
// 發現明顯錯誤時先回報，由使用者決定。
// 同日新增「企管系的碩士班」「企管系碩士」與句點處理（Ph.D、Ph.D.）：依班別的口語叫法決定，是在看任何分類結果之前。
// 刻意不算指定班別（分不出是哪一班）：單獨的「碩士」「碩士班」「企管」「企管系」「研究生」「一般組」「國際組」，
// 以及「企管所碩士班」「碩士國際組」。

/** 任一個出現就算指定班別（比對前已做 NFKC、轉小寫、去空白與英文句點）。 */
const CLASS_TERMS = ["企管碩士班", "企管系碩士班", "企管系的碩士班", "企管系碩士", "在職專班", "碩專", "在職班", "運籌", "博士班", "博士生", "博班", "phd"] as const;

/** 「國際組」要和下面的班別詞一起出現才算（博士班、運籌本來就算，不必列）。 */
const INTERNATIONAL = "國際組";
const WITH_INTERNATIONAL = ["碩士班", "企管"] as const;

export function namesClass(question: string): boolean {
  const text = question.normalize("NFKC").toLowerCase().replace(/[\s.]+/gu, "");
  if (CLASS_TERMS.some((t) => text.includes(t))) return true;
  return text.includes(INTERNATIONAL) && WITH_INTERNATIONAL.some((t) => text.includes(t));
}
