// 送出前的個資檢查：問題文字在送給 Google 之前，先用固定規則找出幾種「格式明確」的個人資料。
//
// 這只是「盡力而為」的第一道攔截，不是保證：
//   - 只檢查下面列的幾種格式：電子郵件、台灣手機、身分證字號（含檢查碼）、信用卡號（含 Luhn）、
//     「學號」或 student ID 關鍵字後面（隔著空白、冒號、「是」「為」，最多 4 個字元）緊跟的英數字。
//   - 無法偵測姓名與地址；也不處理市話、居留證；無法防止刻意閃避（例如把數字拆開、夾雜文字）。
//   - 本機版（Python）沒有這項檢查。
// 這些函式只回傳固定的分級（none／confirm／block）或布林，不回傳是哪一種、也不回傳任何命中的內容；呼叫端只能顯示固定訊息、記固定代號。
// 純函式：不碰網路、不記錄、不丟例外。

// 防護 3 開始：問題當資料（送出前的個資檢查）
export interface PersonalDataAllow {
  /** 放行的電子郵件（系辦的公開信箱，來自 data/contact.json）；比對時不分大小寫。 */
  emails?: readonly string[];
}

// 零寬字元與軟連字號：先拿掉，避免用它們把格式拆開
const INVISIBLE = /[­​-‏⁠﻿]/g;

const EMAIL = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/g;

// 台灣手機：09xx 加 6 位數字（允許空白、-、. 分隔），或國碼 886（可有 +）。前後不可以緊貼其他數字。
const MOBILE_LOCAL = /(?<!\d)09\d{2}[-\s.]?\d{3}[-\s.]?\d{3}(?!\d)/;
const MOBILE_INTL = /(?<!\d)\+?886[-\s.]?\(?0?\)?[-\s.]?9\d{2}[-\s.]?\d{3}[-\s.]?\d{3}(?!\d)/;

// 身分證字號：1 個英文字母、性別碼 1 或 2、8 位數字，前後不可以緊貼英數字
const NATIONAL_ID = /(?<![a-z0-9])[a-z][12]\d{8}(?![a-z0-9])/g;
const ID_LETTER_CODE: Readonly<Record<string, number>> = {
  a: 10, b: 11, c: 12, d: 13, e: 14, f: 15, g: 16, h: 17, i: 34, j: 18, k: 19, l: 20, m: 21,
  n: 22, o: 35, p: 23, q: 24, r: 25, s: 26, t: 27, u: 28, v: 29, w: 32, x: 30, y: 31, z: 33,
};

/** 身分證字號的檢查碼：字母換成兩位數字，十位數乘 1、個位數乘 9，後面九位依序乘 8、7、6、5、4、3、2、1、1，總和要被 10 整除。 */
export function validNationalId(id: string): boolean {
  const lower = id.toLowerCase();
  const code = ID_LETTER_CODE[lower[0] ?? ""];
  if (code === undefined || !/^\d{9}$/.test(lower.slice(1))) return false;
  const weights = [8, 7, 6, 5, 4, 3, 2, 1, 1];
  let sum = Math.floor(code / 10) + (code % 10) * 9;
  for (let i = 0; i < 9; i++) sum += Number(lower[i + 1]) * weights[i]!;
  return sum % 10 === 0;
}

// 信用卡號：13 到 19 位數字（數字之間可以有一個空白或 -），再做 Luhn 檢查
const CARD_CANDIDATE = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g;

export function luhnValid(digits: string): boolean {
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i]);
    if (double) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    double = !double;
  }
  return sum % 10 === 0;
}

// 學號關鍵字版：只在出現「學號」或 student ID，後面隔一小段連接詞（空白、冒號、「是」「為」，最多 4 個字元）、
// 緊跟 7 位以上英數字時才算。不做格式判斷（東華學號的格式未確認）。
// 英數字串必須至少有一個數字，否則 "student ID registration" 這類英文問句會被誤擋。
// （全形冒號在 NFKC 之後已經是半形冒號。）
const STUDENT_ID = /(?:學號|student[\s_-]?id)[\s:是為]{0,4}([a-z0-9]{7,})/g;

/**
 * 檢查結果的分級（只有三種固定值，不含命中的內容或種類）：
 *   "none"    沒有命中。
 *   "confirm" 命中電子郵件、台灣手機或學號關鍵字：可以請使用者確認後放行。
 *   "block"   命中身分證字號或信用卡號：一律擋下，不能確認放行（這兩種有檢查碼，誤判很少，放行的後果最重）。
 * 同時命中兩級時取較嚴格的 "block"。
 */
export type PersonalDataLevel = "none" | "confirm" | "block";

export function classifyPersonalData(question: string, allow: PersonalDataAllow = {}): PersonalDataLevel {
  const text = question.normalize("NFKC").replace(INVISIBLE, "").toLowerCase();

  // 一律擋下的類型：身分證字號（含檢查碼）、信用卡號（含 Luhn）
  for (const m of text.matchAll(NATIONAL_ID)) {
    if (validNationalId(m[0])) return "block";
  }
  for (const m of text.matchAll(CARD_CANDIDATE)) {
    if (luhnValid(m[0].replace(/[ -]/g, ""))) return "block";
  }

  // 可以確認放行的類型：電子郵件（系辦的公開信箱放行）、台灣手機、學號關鍵字
  const allowed = new Set((allow.emails ?? []).map((e) => e.normalize("NFKC").trim().toLowerCase()));
  for (const m of text.matchAll(EMAIL)) {
    if (!allowed.has(m[0])) return "confirm";
  }
  if (MOBILE_LOCAL.test(text) || MOBILE_INTL.test(text)) return "confirm";
  for (const m of text.matchAll(STUDENT_ID)) {
    if (/\d/.test(m[1]!)) return "confirm";
  }

  return "none";
}

/** 問題文字是否含有上述任何一種格式的個人資料（不分級）。 */
export function containsPersonalData(question: string, allow: PersonalDataAllow = {}): boolean {
  return classifyPersonalData(question, allow) !== "none";
}
// 防護 3 結束
