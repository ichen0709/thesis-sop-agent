// 與 Python 字串行為一致的小工具。
// 本機版（Python）是已驗證的行為；這裡刻意不用 JS 的 \s、trim、length，
// 因為它們和 Python 的 str.isspace()、str.strip()、len() 對少數字元（\x1c-\x1f、\x85、
// 補充平面字元）的判斷不同，會讓兩個版本的出處驗證結果不一致。

// Python 的 str.isspace() 為真的字元。
const PY_SPACE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x09, 0x0d],
  [0x1c, 0x20],
  [0x85, 0x85],
  [0xa0, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
];

/** 規則運算式字元類別內容（不含 []），內容與 PY_SPACE_RANGES 相同。 */
export const PY_SPACE_CLASS = "\\t-\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";

export function isPySpace(ch: string): boolean {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return false;
  return PY_SPACE_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi);
}

export function pyStrip(text: string): string {
  const chars = Array.from(text);
  let start = 0;
  let end = chars.length;
  while (start < end && isPySpace(chars[start]!)) start++;
  while (end > start && isPySpace(chars[end - 1]!)) end--;
  return chars.slice(start, end).join("");
}

export function pyLstrip(text: string): string {
  const chars = Array.from(text);
  let start = 0;
  while (start < chars.length && isPySpace(chars[start]!)) start++;
  return chars.slice(start).join("");
}

/** Python 的 len()：以 Unicode code point 計算，不是 UTF-16 單位。 */
export function pyLen(text: string): number {
  let n = 0;
  for (const _ of text) n++;
  return n;
}
