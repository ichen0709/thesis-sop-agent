// gemini-client.ts 的測試：回應的 zod 解析，與回應用的 JSON schema。
// 階段 1 不呼叫任何真實 API；所有輸入都是手寫的假資料。

import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildResponseSchema, parseInteractionResponse } from "../src/gemini-client";
import { parseModelResponse } from "../src/schema";

const FIXTURE_DIR = new URL("./fixtures/", import.meta.url);
const PLACEHOLDER_NAME = readdirSync(FIXTURE_DIR).find((n) => n.startsWith("gemini-interaction."))!;
const sample = (): Record<string, any> => JSON.parse(readFileSync(new URL(PLACEHOLDER_NAME, FIXTURE_DIR), "utf-8"));

function withSteps(steps: unknown[], status = "completed") {
  return { id: "x", status, steps };
}
const text = (t: string) => ({ type: "model_output", content: [{ type: "text", text: t }] });

describe("假樣本（待第一次真實呼叫的樣本取代）", () => {
  it("檔名與內容都標明是待取代的假樣本", () => {
    expect(PLACEHOLDER_NAME).toContain("PLACEHOLDER");
    expect(PLACEHOLDER_NAME).toContain("待第一次真實呼叫的樣本取代");
    expect(sample()["_NOTE"]).toContain("待第一次真實呼叫的樣本取代");
    expect(sample()["id"]).toContain("PLACEHOLDER");
  });

  it("能解析成 ok，文字只取 model_output（不取 thought）", () => {
    const result = parseInteractionResponse(sample());
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.text).not.toContain("假的思考摘要");
    expect(result.usage).toEqual({ input_tokens: 1500, output_tokens: 300, thought_tokens: 120 });
  });

  it("取出的文字是合法的 ModelResponse", () => {
    const result = parseInteractionResponse(sample());
    if (result.kind !== "ok") throw new Error("樣本應該解析成 ok");
    const response = parseModelResponse(result.text);
    expect(response.status).toBe("answered");
    expect(response.citations).toHaveLength(1);
  });
});

describe("parseInteractionResponse：各種狀態對應到與供應商無關的結果", () => {
  it("incomplete（用完輸出上限）→ truncated", () => {
    const r = parseInteractionResponse({ ...withSteps([text('{"status":"answ')], "incomplete"), usage: { total_output_tokens: 4096 } });
    expect(r.kind).toBe("truncated");
  });

  it("failed、cancelled、in_progress、requires_action、requires_continuation → failed", () => {
    for (const status of ["failed", "cancelled", "in_progress", "requires_action", "requires_continuation", "亂寫的狀態"]) {
      expect(parseInteractionResponse(withSteps([text("{}")], status)).kind, status).toBe("failed");
    }
  });

  it("完成但沒有文字 → empty", () => {
    expect(parseInteractionResponse(withSteps([])).kind).toBe("empty");
    expect(parseInteractionResponse(withSteps([text("   ")])).kind).toBe("empty");
    expect(parseInteractionResponse(withSteps([{ type: "thought", summary: [] }])).kind).toBe("empty");
    expect(parseInteractionResponse(withSteps([{ type: "model_output", content: [] }])).kind).toBe("empty");
  });

  it("多個文字區塊依序串接", () => {
    const r = parseInteractionResponse(
      withSteps([{ type: "model_output", content: [{ type: "text", text: '{"status":' }, { type: "text", text: '"out_of_scope"}' }] }]),
    );
    expect(r.kind === "ok" && r.text).toBe('{"status":"out_of_scope"}');
  });

  it("非文字的內容區塊被略過", () => {
    const r = parseInteractionResponse(
      withSteps([{ type: "model_output", content: [{ type: "image" }, { type: "text", text: "ok" }] }]),
    );
    expect(r.kind === "ok" && r.text).toBe("ok");
  });

  it("出現函式呼叫等非預期步驟 → unexpected_step（我們從不開啟工具）", () => {
    for (const type of ["function_call", "google_search_call", "code_execution_call", "url_context_call", "亂寫"]) {
      expect(parseInteractionResponse(withSteps([{ type }, text("{}")])).kind, type).toBe("unexpected_step");
    }
  });

  it("允許回聲的 user_input 步驟", () => {
    expect(parseInteractionResponse(withSteps([{ type: "user_input", content: [] }, text("{}")])).kind).toBe("ok");
  });

  it("結構不對 → malformed，不丟例外", () => {
    for (const bad of [null, undefined, 1, "字串", [], {}, { status: "completed" }, { status: 1, steps: [] }, { status: "completed", steps: "x" }, { status: "completed", steps: [{}] }]) {
      expect(parseInteractionResponse(bad).kind, JSON.stringify(bad)).toBe("malformed");
    }
  });

  it("多餘的未知欄位被忽略", () => {
    const r = parseInteractionResponse({ ...withSteps([text("{}")]), 未知欄位: { a: 1 }, usage: { total_tokens: 5, 另一個: 1 } });
    expect(r.kind).toBe("ok");
    if (r.kind === "ok") expect(r.usage).toEqual({ input_tokens: null, output_tokens: null, thought_tokens: null });
  });
});

describe("buildResponseSchema：由 zod 產生的 JSON schema", () => {
  const schema = buildResponseSchema() as any;

  it("沒有 $schema 欄位，最外層是物件，不允許多餘欄位", () => {
    expect(schema["$schema"]).toBeUndefined();
    expect(schema.type).toBe("object");
    expect(schema.additionalProperties).toBe(false);
  });

  it("七個欄位都在，而且全部列為必填（要求模型每次都輸出完整結構）", () => {
    const keys = ["status", "answer", "next_steps", "forms", "deadlines", "contacts", "citations"];
    expect(Object.keys(schema.properties).sort()).toEqual([...keys].sort());
    expect([...schema.required].sort()).toEqual([...keys].sort());
  });

  it("status 是三個值的列舉", () => {
    expect(schema.properties.status.enum).toEqual(["answered", "not_in_documents", "out_of_scope"]);
  });

  it("巢狀物件也不允許多餘欄位，且欄位都是必填", () => {
    for (const key of ["next_steps", "forms", "deadlines", "contacts", "citations"]) {
      const item = schema.properties[key].items;
      expect(item.additionalProperties, key).toBe(false);
      expect([...item.required].sort(), key).toEqual(Object.keys(item.properties).sort());
    }
  });

  it("term 可以是字串或 null", () => {
    const term = schema.properties.deadlines.items.properties.term;
    const types = JSON.stringify(term);
    expect(types).toContain("string");
    expect(types).toContain("null");
  });

  it("只用 Gemini 結構化輸出支援的關鍵字（沒有被忽略或會被拒絕的限制）", () => {
    const text = JSON.stringify(schema);
    for (const unsupported of ["minLength", "maxLength", "pattern", "uniqueItems", "minProperties", "$ref", "oneOf", "not"]) {
      expect(text, unsupported).not.toContain(`"${unsupported}"`);
    }
  });
});
