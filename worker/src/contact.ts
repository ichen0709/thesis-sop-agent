// 系所聯絡方式：解析 data/contact.json 的內容（對應本機版 contact.py）。
//
// 這是我們自己維護的檔案，不是模型輸出，所以不經過出處驗證，也不會放進 prompt。
// 只放系所層級的公開資訊，不放承辦人個人的姓名或個人信箱。
// 資料有任何問題，整份不使用（卡片退回只顯示「請洽系辦」）。
// 問題說明只含欄位名稱，不含檔案內容。
// 這個模組只處理文字內容；讀檔是階段 2 的建置腳本負責。

import { pyLen, pyStrip } from "./pystr";

export const CONTACT_FILE = "contact.json";

const KNOWN_KEYS = new Set(["phones", "emails", "location", "office_hours", "sources", "checked_on"]);
const PHONE_RE = /^[0-9+][0-9\-() #]{5,29}$/;
const EMAIL_RE = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const URL_RE = /^https?:\/\/\S+$/;
const MAX_TEXT = 200;
const MAX_ITEMS = 20;

export interface Phone {
  number: string;
  audience: string[]; // 適用對象（檔案裡的 for）
}
export interface Email {
  address: string;
  unit: string; // 所屬單位
}
export interface Contact {
  phones: Phone[];
  emails: Email[];
  location: string; // 空字串 = 沒填
  office_hours: string; // 空字串 = 沒填，畫面整行不顯示
  sources: string[]; // 只存在檔案裡供維護核對，畫面不顯示
  checked_on: string; // YYYY-MM-DD
}
export interface ContactLoad {
  contact: Contact | null;
  notes: string[]; // 啟動時印在終端機的說明；只含欄位名稱
}

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const t = pyStrip(value);
  return t !== "" && pyLen(t) <= MAX_TEXT ? t : null;
}

/** 選填字串：沒寫或空字串都算空；型別錯或過長回傳 null 表示有問題。 */
function optionalText(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return "";
  return text(value);
}

export function isRealDate(s: string): boolean {
  const y = Number(s.slice(0, 4));
  const m = Number(s.slice(5, 7));
  const d = Number(s.slice(8, 10));
  if (y < 1 || m < 1 || m > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]!;
  return d <= days;
}

function sameKeys(item: Obj, keys: string[]): boolean {
  const have = Object.keys(item).sort();
  const want = [...keys].sort();
  return have.length === want.length && have.every((k, i) => k === want[i]);
}

function parse(raw: Obj): { contact: Contact | null; problems: string[] } {
  const problems: string[] = [];

  for (const key of Object.keys(raw).filter((k) => !KNOWN_KEYS.has(k)).sort()) {
    problems.push(`不認得的欄位 ${key}`);
  }

  const phones: Phone[] = [];
  let rawPhones: unknown = "phones" in raw ? raw["phones"] : [];
  if (!Array.isArray(rawPhones) || rawPhones.length > MAX_ITEMS) {
    problems.push("phones 必須是清單");
    rawPhones = [];
  }
  (rawPhones as unknown[]).forEach((item, i) => {
    if (!isObj(item) || !sameKeys(item, ["number", "for"])) {
      problems.push(`phones[${i}] 必須剛好有 number 與 for`);
      return;
    }
    const number = text(item["number"]);
    if (number === null || !PHONE_RE.test(number)) {
      problems.push(`phones[${i}].number 格式不對`);
      return;
    }
    const audience = item["for"];
    const names = Array.isArray(audience) ? audience.map(text) : [];
    if (names.length === 0 || names.some((n) => n === null)) {
      problems.push(`phones[${i}].for 必須是非空字串的清單`);
      return;
    }
    phones.push({ number, audience: names as string[] });
  });

  const emails: Email[] = [];
  let rawEmails: unknown = "emails" in raw ? raw["emails"] : [];
  if (!Array.isArray(rawEmails) || rawEmails.length > MAX_ITEMS) {
    problems.push("emails 必須是清單");
    rawEmails = [];
  }
  (rawEmails as unknown[]).forEach((item, i) => {
    if (!isObj(item) || !sameKeys(item, ["address", "unit"])) {
      problems.push(`emails[${i}] 必須剛好有 address 與 unit`);
      return;
    }
    const address = text(item["address"]);
    if (address === null || !EMAIL_RE.test(address)) {
      problems.push(`emails[${i}].address 格式不對`);
      return;
    }
    const unit = text(item["unit"]);
    if (unit === null) {
      problems.push(`emails[${i}].unit 必須是非空字串`);
      return;
    }
    emails.push({ address, unit });
  });

  if (phones.length === 0 && emails.length === 0 && problems.length === 0) {
    problems.push("phones 與 emails 至少要有一項");
  }

  const location = optionalText(raw["location"]);
  if (location === null) problems.push("location 必須是字串");
  const officeHours = optionalText(raw["office_hours"]);
  if (officeHours === null) problems.push("office_hours 必須是字串");

  const sources: string[] = [];
  const rawSources = raw["sources"];
  if (!Array.isArray(rawSources) || rawSources.length === 0 || rawSources.length > MAX_ITEMS) {
    problems.push("sources 必須是非空的網址清單");
  } else {
    rawSources.forEach((url, i) => {
      const t = text(url);
      if (t === null || !URL_RE.test(t)) problems.push(`sources[${i}] 必須是 http 或 https 網址`);
      else sources.push(t);
    });
  }

  const checkedOn = raw["checked_on"];
  if (typeof checkedOn !== "string" || !DATE_RE.test(checkedOn)) {
    problems.push("checked_on 必須是 YYYY-MM-DD");
  } else if (!isRealDate(checkedOn)) {
    problems.push("checked_on 不是真的日期");
  }

  if (problems.length > 0) return { contact: null, problems };
  return {
    contact: {
      phones,
      emails,
      location: location ?? "",
      office_hours: officeHours ?? "",
      sources,
      checked_on: checkedOn as string,
    },
    problems: [],
  };
}

/**
 * 解析 contact.json 的文字內容；檔案不存在傳 null。
 * 任何問題都不丟例外：回傳沒有聯絡資料，並附上要印在終端機的說明。
 */
export function parseContactText(fileText: string | null): ContactLoad {
  if (fileText === null) {
    return { contact: null, notes: [`找不到 data/${CONTACT_FILE}，查不到卡等訊息只會顯示「請洽系辦」。`] };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(fileText.replace(/^\uFEFF/, ""));
  } catch {
    return { contact: null, notes: [`data/${CONTACT_FILE} 無法讀取或不是合法的 JSON，聯絡方式整份不顯示。`] };
  }
  if (!isObj(raw)) {
    return { contact: null, notes: [`data/${CONTACT_FILE} 最外層必須是物件，聯絡方式整份不顯示。`] };
  }
  const { contact, problems } = parse(raw);
  if (contact === null) {
    return { contact: null, notes: problems.map((p) => `data/${CONTACT_FILE} 有問題，聯絡方式整份不顯示：${p}`) };
  }
  return { contact, notes: [] };
}
