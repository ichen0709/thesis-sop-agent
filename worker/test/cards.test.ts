import { describe, expect, it } from "vitest";
import {
  CONTACT_CHECKED_PREFIX,
  CONTACT_HINT,
  CONTACT_TITLE,
  PRIVACY_HINT,
  RATE_LIMITED_TEXT,
  UI_TEXT,
  UNAVAILABLE_TEXT,
  buildAnswerCard,
  cleanText,
  contactBlock,
  messageCard,
  rateLimitedCard,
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

  it("UI_TEXT：本機版的每個鍵都相同，Worker 版只多一個 privacy_hint", () => {
    for (const [k, v] of Object.entries(texts["UI_TEXT"] as Record<string, string>)) expect(UI_TEXT[k], k).toBe(v);
    const extra = Object.keys(UI_TEXT).filter((k) => !(k in texts["UI_TEXT"]));
    expect(extra).toEqual(["privacy_hint"]);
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
  it("個資提示用你指定的短版", () => {
    expect(PRIVACY_HINT).toBe(
      "請勿輸入姓名、學號、電話等個人資料。問題會送到 Google Gemini（免費額度）處理，可能被用於改進產品或由人工審閱。",
    );
    expect(UI_TEXT["privacy_hint"]).toBe(PRIVACY_HINT);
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
