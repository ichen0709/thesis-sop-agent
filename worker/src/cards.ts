// 把問答結果轉成要顯示的卡片（JSON）（對應本機版 cards.py）。
//
// 所有給學生看的文字都在這裡決定：區塊標題、「文件未載明」、提示、出處標籤。
// 前端只負責用 textContent 把這些字串畫出來，不做判斷，所以畫面內容可以用測試檢查。

import type { Contact } from "./contact";
import { pyStrip } from "./pystr";
import type { ModelResponse, SourceDoc } from "./schema";

// 免責提示：單一常數。確切用詞還沒和系辦確認。
export const DISCLAIMER = "本回答依系辦文件整理，僅供參考；正式規定以系辦公告為準。";

export const NO_INFO_TEXT = "文件中沒有這項資訊，請洽系辦。";
export const OUT_OF_SCOPE_TEXT = "這類問題不在服務範圍內，請洽系辦。";
export const UNAVAILABLE_TEXT = "現在無法回答，請稍後再試，或直接洽系辦。";
export const RATE_LIMITED_TEXT = "提問太頻繁，請等約一分鐘再試";
// 等待超過 15 秒時，頁面顯示的第二段提示（Worker 版新增；本機版沒有這個鍵，就完全不顯示）
export const WAITING_LONG_TEXT = "回應比平常久，還在處理中，請再等一下。";
export const OVERLOADED_TEXT = "服務暫時忙線，請稍等一分鐘後再試，或直接洽系辦。";
export const NO_STAGE_NOTICE = "你還沒選目前階段，以下回答是依整個流程的文件整理的";
export const MISSING_TEXT = "文件未載明";
export const PLACEHOLDER_LABEL = "範例資料，非正式規定";

export const SECTION_NEXT_STEPS = "下一步";
export const SECTION_FORMS = "相關表單";
export const SECTION_DEADLINE_CONTACT = "期限與窗口";
export const SECTION_SOURCES = "出處";

export const CONTACT_TITLE = "系所聯絡方式";
export const CONTACT_HINT = "（請依你的班別或所屬單位選擇）";
export const CONTACT_CHECKED_PREFIX = "聯絡資訊取自系所官網，查閱日期 ";

// 輸入框旁的個資提示（Worker 版新增）。畫面上不寫「免費額度」（使用者文字要像產品）；
// 但原因不變：我們目前用 Gemini 免費層，免費層的內容可能被 Google 用於改進產品或由人工審閱，
// 所以「可能被用於改進產品或由人工審閱」這個揭露不能拿掉。若改用付費層，要重新檢視這句（見 docs/data-handling.md）。
export const PRIVACY_HINT =
  "請勿輸入姓名、學號、電話等個人資料（含地址、身分證、居留證、護照號碼）。系統只會偵測部分格式，姓名與地址偵測不到，請自行留意。問題會送到 Google Gemini 處理，可能被用於改進產品或由人工審閱。";

// 網頁上的固定文字，由 /api/meta 提供給前端。
// 前 13 個鍵與本機版完全相同（由共用測試向量核對）；privacy_hint 與 waiting_long 是 Worker 版新增的。
export const UI_TEXT: Readonly<Record<string, string>> = {
  stage_label: "目前階段",
  no_stage_option: "請選擇階段",
  stage_required: "請先選擇階段",
  question_label: "你的問題",
  hint: "每次提問是獨立的，請把完整情況寫在問題裡",
  send: "送出",
  waiting: "正在查文件…",
  too_long: "問題太長，請縮短",
  empty: "請輸入問題",
  question_prefix: "問：",
  library_updated_label: "文件庫最後更新日期",
  library_empty_label: "（目前沒有文件）",
  placeholder_label: PLACEHOLDER_LABEL,
  privacy_hint: PRIVACY_HINT,
  waiting_long: WAITING_LONG_TEXT,
};

// 防護 5 開始：伺服器端移除控制字元
const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029]/g;

/** 移除控制字元（保留換行與 tab）。學生輸入與模型輸出顯示前都要經過這裡。 */
export function cleanText(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(CONTROL_CHARS, "");
}
// 防護 5 結束

export interface ContactBlock {
  title: string;
  hint: string;
  lines: string[];
  checked: string;
}

// 防護 5 開始：聯絡方式的文字也過 cleanText；純文字，不產生連結
/**
 * 查不到卡、範圍外卡、無法回答訊息下方的聯絡區塊。沒有聯絡資料就回 null。
 *
 * 資料來自我們自己的 data/contact.json，不是模型輸出，不經過出處驗證，也不放進 prompt。
 * 系統不知道學生是哪個班別，所以每個項目都連同適用對象或單位一起列出。
 */
export function contactBlock(contact: Contact | null): ContactBlock | null {
  if (contact === null) return null;
  const lines: string[] = [];
  for (const p of contact.phones) lines.push(`電話 ${p.number}：${p.audience.join("、")}`);
  for (const e of contact.emails) lines.push(`電子郵件 ${e.address}：${e.unit}`);
  if (contact.location) lines.push(`地點：${contact.location}`);
  if (contact.office_hours) lines.push(`辦公時間：${contact.office_hours}`); // 沒填就整行不顯示
  return {
    title: CONTACT_TITLE,
    hint: CONTACT_HINT,
    lines: lines.map(cleanText),
    checked: cleanText(CONTACT_CHECKED_PREFIX + contact.checked_on),
  };
}
// 防護 5 結束

export type MessageKind = "no_info" | "out_of_scope" | "unavailable";

export interface MessageCard {
  kind: MessageKind;
  message: string;
  contact?: ContactBlock;
}

const MESSAGES: Record<MessageKind, string> = {
  no_info: NO_INFO_TEXT,
  out_of_scope: OUT_OF_SCOPE_TEXT,
  unavailable: UNAVAILABLE_TEXT,
};

/** 查不到卡、範圍外卡、無法回答訊息。contact 是 contactBlock 的結果，沒有就不加。 */
export function messageCard(kind: MessageKind, contact: ContactBlock | null = null): MessageCard {
  const card: MessageCard = { kind, message: MESSAGES[kind] };
  if (contact !== null) card.contact = contact;
  return card;
}

/**
 * 我們自己的每分鐘次數限制被觸發時的卡片。
 * 沿用 unavailable 這個類型（API 合約不變，前端不需要新增卡片類型），只是文字不同。
 */
export function rateLimitedCard(contact: ContactBlock | null = null): MessageCard {
  const card: MessageCard = { kind: "unavailable", message: RATE_LIMITED_TEXT };
  if (contact !== null) card.contact = contact;
  return card;
}

/**
 * 模型服務暫時忙線（HTTP 503）時的卡片。
 * 沿用 unavailable 這個類型（API 合約不變，前端不需要新增卡片類型），只是文字不同；不提供應商、狀態碼或額度。
 */
export function overloadedCard(contact: ContactBlock | null = null): MessageCard {
  const card: MessageCard = { kind: "unavailable", message: OVERLOADED_TEXT };
  if (contact !== null) card.contact = contact;
  return card;
}

/** 每日次數用完時的文字（每人每日或全站每日都用同一句，不透露是哪一種）。 */
export const DAILY_LIMIT_TEXT = "今天的提問次數已用完，請明天再試，或直接洽系辦。";

/** 每日上限被觸發時的卡片。沿用 unavailable 類型（API 合約不變），只是文字不同。 */
export function dailyLimitCard(contact: ContactBlock | null = null): MessageCard {
  const card: MessageCard = { kind: "unavailable", message: DAILY_LIMIT_TEXT };
  if (contact !== null) card.contact = contact;
  return card;
}

/**
 * 問題含有身分證字號或卡號（送出前檢查，一律擋下）時的文字。固定文字：不回顯使用者輸入；
 * 這兩種資料沒有確認放行的選項，所以文字直接寫明（這不是偵測結果的回顯，而是這張卡片的固定用途）。
 */
export const PERSONAL_DATA_TEXT = "你的問題看起來含有身分證字號或卡號，所以沒有送出，也無法確認後送出。請刪除這些資料後重新提問。";

/** 個資檢查一律擋下（身分證字號、信用卡號）時的卡片。沿用 unavailable 類型（API 合約不變），只是文字不同。 */
export function personalDataCard(contact: ContactBlock | null = null): MessageCard {
  const card: MessageCard = { kind: "unavailable", message: PERSONAL_DATA_TEXT };
  if (contact !== null) card.contact = contact;
  return card;
}

/** 個資檢查命中「可確認放行」的類型時的文字（固定文字：不回顯輸入、不說明是哪一種）。 */
export const PERSONAL_DATA_CONFIRM_TEXT = "你的問題看起來含有個人資料（例如電子郵件、電話、學號或證件號碼）。如果仍要送出，這些內容會原樣送到 Google Gemini 處理，可能被用於改進產品或由人工審閱。你可以修改問題，或確認後仍要送出。";
export const PERSONAL_DATA_EDIT_LABEL = "修改問題";
export const PERSONAL_DATA_SEND_LABEL = "仍要送出";

/** 確認卡：前端畫出兩個按鈕。文字與按鈕標籤都在卡片裡，前端不另外寫死文字。 */
export interface ConfirmCard {
  kind: "confirm_personal_data";
  message: string;
  edit_label: string;
  confirm_label: string;
}

export function personalDataConfirmCard(): ConfirmCard {
  return { kind: "confirm_personal_data", message: PERSONAL_DATA_CONFIRM_TEXT, edit_label: PERSONAL_DATA_EDIT_LABEL, confirm_label: PERSONAL_DATA_SEND_LABEL };
}

export interface CardItem {
  label: string | null;
  text: string;
  refs: number[];
  missing: boolean;
}

export interface AnswerCard {
  kind: "answer";
  notice: string | null;
  answer: string;
  sections: { title: string; items: CardItem[] }[];
  sources_title: string;
  sources: { n: number; label: string; quote: string }[];
}

function item(text: string, refs: number[], label: string | null = null): CardItem {
  return { label, text: cleanText(text), refs, missing: false };
}

function missingItem(label: string | null = null): CardItem {
  return { label, text: MISSING_TEXT, refs: [], missing: true };
}

/** 答案卡。呼叫前必須已通過 verify（引用的文件都存在於 docs）。 */
export function buildAnswerCard(
  response: ModelResponse,
  shownQuotes: readonly string[],
  docs: ReadonlyMap<string, SourceDoc>,
  stageSelected: boolean,
): AnswerCard {
  const citations = response.citations;
  const refs = (cite: number[]) => cite.map((i) => i + 1);

  const sourceNote = (cite: number[]): string => {
    const seen: string[] = [];
    for (const i of cite) {
      const doc = docs.get(citations[i]!.doc_id)!;
      const label = `《${doc.title}》${doc.version_date} 版`;
      if (!seen.includes(label)) seen.push(label);
    }
    return "依" + seen.join("、");
  };

  const nextSteps = response.next_steps.map((i) => item(i.text, refs(i.cite)));
  const forms = response.forms.map((i) => item(i.text, refs(i.cite)));

  const deadlines: CardItem[] = response.deadlines.map((d) => {
    const term = d.term !== null && pyStrip(d.term) !== "" ? pyStrip(d.term) : null;
    const suffix = term !== null ? `（適用：${term}；${sourceNote(d.cite)}）` : `（${sourceNote(d.cite)}）`;
    return item(d.text + suffix, refs(d.cite), "期限");
  });
  const contacts: CardItem[] = response.contacts.map((c) => item(c.text, refs(c.cite), "窗口"));

  const sources = citations.map((c, idx) => {
    const doc = docs.get(c.doc_id)!;
    return {
      n: idx + 1,
      label: cleanText(`${doc.title}（${doc.version_date}）`),
      quote: cleanText(shownQuotes[idx]!),
    };
  });

  return {
    kind: "answer",
    notice: stageSelected ? null : NO_STAGE_NOTICE,
    answer: cleanText(response.answer),
    sections: [
      { title: SECTION_NEXT_STEPS, items: nextSteps.length > 0 ? nextSteps : [missingItem()] },
      { title: SECTION_FORMS, items: forms.length > 0 ? forms : [missingItem()] },
      {
        title: SECTION_DEADLINE_CONTACT,
        items: [
          ...(deadlines.length > 0 ? deadlines : [missingItem("期限")]),
          ...(contacts.length > 0 ? contacts : [missingItem("窗口")]),
        ],
      },
    ],
    sources_title: SECTION_SOURCES,
    sources,
  };
}
