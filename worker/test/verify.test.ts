import { describe, expect, it } from "vitest";
import { parseModelResponse } from "../src/schema";
import {
  checkTerm,
  findOriginalSpan,
  normalize,
  sanitizeTerms,
  verify,
} from "../src/verify";
import { docsMap, loadVectors } from "./vectors";

// 與本機版共用的向量：Python 與 TypeScript 對同樣的輸入必須給出同樣的答案。

describe("normalize（共用向量）", () => {
  for (const c of loadVectors<{ input: string }, string>("normalize")) {
    it(c.name, () => expect(normalize(c.input.input)).toBe(c.expected));
  }
});

describe("findOriginalSpan（共用向量）", () => {
  for (const c of loadVectors<{ body: string; quote: string; min_chars: number }, string | null>("find_span")) {
    it(c.name, () => {
      expect(findOriginalSpan(c.input.body, c.input.quote, c.input.min_chars)).toBe(c.expected);
    });
  }
});

describe("verify（共用向量）", () => {
  for (const c of loadVectors("verify")) {
    it(c.name, () => {
      const response = parseModelResponse(c.input.response);
      const result = verify(response, docsMap(c.input.docs), c.input.min_chars);
      expect(result).toStrictEqual(c.expected);
    });
  }
});

describe("checkTerm（共用向量）", () => {
  for (const c of loadVectors<{ term: string; bodies: string[] }, string>("check_term")) {
    it(c.name, () => expect(checkTerm(c.input.term, c.input.bodies)).toBe(c.expected));
  }
});

describe("sanitizeTerms（共用向量）", () => {
  for (const c of loadVectors("sanitize")) {
    it(c.name, () => {
      const response = parseModelResponse(c.input.response);
      const out = sanitizeTerms(response, docsMap(c.input.docs));
      expect({ deadline_terms: out.response.deadlines.map((d) => d.term), reasons: out.reasons }).toStrictEqual(
        c.expected,
      );
    });
  }
});

describe("本機版沒有、Worker 版另外要守的性質", () => {
  it("sanitizeTerms 不改動原本的回答物件", () => {
    const response = parseModelResponse({
      status: "answered",
      answer: "x",
      citations: [{ doc_id: "d", version_date: "2025-01-01", quote: "q" }],
      deadlines: [{ text: "d", term: "口試申請", cite: [0] }],
    });
    const docs = docsMap([{ id: "d", title: "t", version_date: "2025-01-01", body: "內文" }]);
    sanitizeTerms(response, docs);
    expect(response.deadlines[0]!.term).toBe("口試申請");
  });

  it("文件編號是 constructor 之類的名字也不會誤判成存在", () => {
    const response = parseModelResponse({
      status: "answered",
      answer: "x",
      citations: [{ doc_id: "constructor", version_date: "2025-01-01", quote: "一二三四五六七八九" }],
    });
    const result = verify(response, docsMap([]), 8);
    expect(result).toStrictEqual({ ok: false, reason: "unknown_doc", shown_quotes: [] });
  });

  it("很長的文件也能在合理時間內比對完（約 20 萬字）", () => {
    const body = "這是一段重複的說明文字，用來測量效能。".repeat(10000) + "最後這一句才是要引用的內容。";
    const started = performance.now();
    const span = findOriginalSpan(body, "最後這一句才是要引用的內容", 8);
    expect(span).toBe("最後這一句才是要引用的內容");
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
