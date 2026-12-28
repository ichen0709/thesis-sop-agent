import { describe, expect, it } from "vitest";
import {
  CONTACT_CHECKED_PREFIX,
  CONTACT_HINT,
  CONTACT_TITLE,
  DISCLAIMER,
  PRIVACY_HINT,
  OVERLOADED_TEXT,
  RATE_LIMITED_TEXT,
  UI_TEXT,
  UNAVAILABLE_TEXT,
  WAITING_LONG_TEXT,
  buildAnswerCard,
  cleanText,
  contactBlock,
  messageCard,
  overloadedCard,
  rateLimitedCard,
  PERSONAL_DATA_CONFIRM_TEXT,
  PERSONAL_DATA_TEXT,
  personalDataCard,
  personalDataConfirmCard,
} from "../src/cards";
import { parseContactText } from "../src/contact";
import { parseModelResponse } from "../src/schema";
import { sanitizeTerms, verify } from "../src/verify";
import { docsMap, loadTexts, loadVectors } from "./vectors";

describe("固定文字（共用向量：與本機版逐字相同）", () => {
  const texts = loadTexts();
  const names = Object.keys(texts).filter((k) => k !== "SYSTEM_PROMPT" && k !== "UI_TEXT");

  it("常數", async () => {
    const mod = (await import("../src/cards")) as Record<string, unknown>;
    for (const name of names) expect(mod[name], name).toBe(texts[name]);
  });

  it("UI_TEXT：本機版的每個鍵都相同，Worker 版只多兩個：privacy_hint 與 waiting_long", () => {
    for (const [k, v] of Object.entries(texts["UI_TEXT"] as Record<string, string>)) expect(UI_TEXT[k], k).toBe(v);
    const extra = Object.keys(UI_TEXT).filter((k) => !(k in texts["UI_TEXT"]));
    expect(extra).toEqual(["privacy_hint", "waiting_long"]);
  });
});

describe("cleanText（共用向量）", () => {
  for (const c of loadVectors<{ input: string }, string>("clean_text")) {
    it(c.name, () => expect(cleanText(c.input.input)).toBe(c.expected));
  }
});

describe("聯絡方式（共用向量：解析、說明文字、畫面內容）", () => {
  for (const c of loadVectors<{ text: string | null }, { block: unknown; notes: string[] }>("contact")) {
    it(c.name, () => {
      const loaded = parseContactText(c.input.text);
      expect({ block: contactBlock(loaded.contact), notes: loaded.notes }).toStrictEqual(c.expected);
    });
  }
});

describe("訊息卡（共用向量）", () => {
  for (const c of loadVectors<{ kind: "no_info" | "out_of_scope" | "unavailable"; contact_text: string | null }>(
    "message_card",
  )) {
    it(c.name, () => {
      const block = contactBlock(parseContactText(c.input.contact_text).contact);
      expect(messageCard(c.input.kind, block)).toStrictEqual(c.expected);
    });
  }
});

describe("答案卡（共用向量）", () => {
  for (const c of loadVectors("answer_card")) {
    it(c.name, () => {
      const docs = docsMap(c.input.docs);
      const response = parseModelResponse(c.input.response);
      const result = verify(response, docs, c.input.min_chars);
      if (!result.ok) {
        expect({ verify_failed: result.reason }).toStrictEqual(c.expected);
        return;
      }
      const { response: sanitized } = sanitizeTerms(response, docs);
      expect(buildAnswerCard(sanitized, result.shown_quotes, docs, c.input.stage_selected)).toStrictEqual(c.expected);
    });
  }
});

describe("Worker 版新增的文字與卡片", () => {
  it("個資提示：與實際偵測範圍一致（只偵測部分格式，姓名與地址偵測不到），不寫已防住", () => {
    expect(PRIVACY_HINT).toBe(
      "請勿輸入姓名、學號、電話等個人資料（含地址、身分證、居留證、護照號碼）。系統只會偵測部分格式，姓名與地址偵測不到，請自行留意。問題會送到 Google Gemini 處理，可能被用於改進產品或由人工審閱。",
    );
    expect(PRIVACY_HINT).not.toContain("已防住");
    expect(PRIVACY_HINT).not.toContain("已驗證");
    expect(UI_TEXT["privacy_hint"]).toBe(PRIVACY_HINT);
  });

  it("揭露保護：個資提示一定要說明送到 Google Gemini，以及可能被用於改進產品或由人工審閱", () => {
    expect(PRIVACY_HINT).toContain("Google Gemini");
    expect(PRIVACY_HINT).toContain("可能被用於改進產品或由人工審閱");
    expect(PRIVACY_HINT).toContain("請勿輸入姓名、學號、電話等個人資料");
  });

  it("免責聲明沒有被弱化：仍寫明正式規定以系辦公告為準", () => {
    expect(DISCLAIMER).toContain("正式規定以系辦公告為準");
    expect(DISCLAIMER).toContain("僅供參考");
  });

  it("字眼保護：使用者看得到的固定文字不含「免費」「測試」「原型」「prototype」；「範例」只允許出現在占位標籤", async () => {
    const mod = (await import("../src/cards")) as Record<string, unknown>;
    const visible: Record<string, string> = {};
    for (const [k, v] of Object.entries(mod)) if (typeof v === "string") visible[k] = v;
    for (const [k, v] of Object.entries(UI_TEXT)) visible[`UI_TEXT.${k}`] = v;
    expect(Object.keys(visible).length).toBeGreaterThan(20); // 確認真的有掃到東西
    for (const [name, text] of Object.entries(visible)) {
      expect(text, name).not.toMatch(/免費|測試|原型|prototype/i);
      if (name !== "PLACEHOLDER_LABEL" && name !== "UI_TEXT.placeholder_label") expect(text, name).not.toContain("範例");
    }
  });

  it("次數限制卡：文字不同、仍是 unavailable 類型、附聯絡方式", () => {
    const loaded = parseContactText(
      JSON.stringify({
        phones: [{ number: "03-111-0001", for: ["甲班"] }],
        sources: ["https://example.test"],
        checked_on: "2026-01-02",
      }),
    );
    const block = contactBlock(loaded.contact);
    const card = rateLimitedCard(block);
    expect(card).toStrictEqual({ kind: "unavailable", message: "提問太頻繁，請等約一分鐘再試", contact: block });
    expect(RATE_LIMITED_TEXT).not.toBe(UNAVAILABLE_TEXT);
    expect(rateLimitedCard()).toStrictEqual({ kind: "unavailable", message: RATE_LIMITED_TEXT });
  });

  it("忙線卡：類型仍是 unavailable、文字固定、可以附聯絡方式，而且和「無法回答」、「提問太頻繁」不同", () => {
    expect(OVERLOADED_TEXT).toBe("服務暫時忙線，請稍等一分鐘後再試，或直接洽系辦。");
    expect(new Set([OVERLOADED_TEXT, UNAVAILABLE_TEXT, RATE_LIMITED_TEXT]).size).toBe(3);
    expect(overloadedCard()).toStrictEqual({ kind: "unavailable", message: OVERLOADED_TEXT });
    const block = contactBlock(parseContactText(JSON.stringify({ phones: [{ number: "03-111-0001", for: ["甲班"] }], sources: ["https://example.test"], checked_on: "2026-01-02" })).contact!);
    expect(overloadedCard(block)).toStrictEqual({ kind: "unavailable", message: OVERLOADED_TEXT, contact: block });
  });

  it("忙線卡的文字不提供應商、狀態碼、額度或技術代號", () => {
    for (const word of ["Google", "Gemini", "503", "額度", "api_", "overloaded", "demand", "quota"]) expect(OVERLOADED_TEXT, word).not.toContain(word);
  });

  it("聯絡區塊沒有連結、沒有來源網址", () => {
    const loaded = parseContactText(
      JSON.stringify({
        phones: [{ number: "03-111-0001", for: ["甲班"] }],
        emails: [{ address: "a@example.test", unit: "甲" }],
        sources: ["https://example.test/source"],
        checked_on: "2026-01-02",
      }),
    );
    const text = JSON.stringify(contactBlock(loaded.contact)).toLowerCase();
    for (const bad of ["mailto:", "tel:", "href", "<a", "http"]) expect(text).not.toContain(bad);
    expect(CONTACT_TITLE).toBe("系所聯絡方式");
    expect(CONTACT_HINT).toBe("（請依你的班別或所屬單位選擇）");
    expect(text).toContain(CONTACT_CHECKED_PREFIX.trim().toLowerCase().slice(0, 4));
  });
});

describe("個資確認卡與擋下卡", () => {
  it("確認卡：新的卡片類型、文字與按鈕標籤都固定，沒有 contact，不回顯輸入", () => {
    expect(personalDataConfirmCard()).toStrictEqual({
      kind: "confirm_personal_data",
      message: PERSONAL_DATA_CONFIRM_TEXT,
      edit_label: "修改問題",
      confirm_label: "仍要送出",
    });
    expect(PERSONAL_DATA_CONFIRM_TEXT).toContain("原樣送到 Google");
    expect(PERSONAL_DATA_CONFIRM_TEXT).not.toContain("已防住");
  });

  it("擋下卡：仍是 unavailable 類型，文字與確認卡不同，並說明沒有確認選項", () => {
    expect(personalDataCard()).toStrictEqual({ kind: "unavailable", message: PERSONAL_DATA_TEXT });
    expect(PERSONAL_DATA_TEXT).not.toBe(PERSONAL_DATA_CONFIRM_TEXT);
    expect(PERSONAL_DATA_TEXT).toContain("無法確認後送出");
  });
});

describe("等待太久的提示（Worker 版新增）", () => {
  it("文字固定，由伺服器提供給前端；本機版的向量裡沒有這個鍵", () => {
    expect(WAITING_LONG_TEXT).toBe("回應比平常久，還在處理中，請再等一下。");
    expect(UI_TEXT["waiting_long"]).toBe(WAITING_LONG_TEXT);
    expect("waiting_long" in (loadTexts()["UI_TEXT"] as Record<string, string>)).toBe(false);
  });

  it("文字不提供應商、狀態碼、額度或技術代號", () => {
    for (const word of ["Google", "Gemini", "503", "額度", "api_", "overloaded", "timeout"]) expect(WAITING_LONG_TEXT, word).not.toContain(word);
  });
});
