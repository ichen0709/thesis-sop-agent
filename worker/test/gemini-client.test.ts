// gemini-client.ts 的測試：回應的 zod 解析，與回應用的 JSON schema。
// 成功回應的樣本是階段 5 第 3 步取得的真實回應（去識別後）；錯誤本文的樣本仍是手寫的假樣本。

import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildResponseSchema, parseInteractionResponse } from "../src/gemini-client";
import { parseModelResponse } from "../src/schema";

const FIXTURE_DIR = new URL("./fixtures/", import.meta.url);
const SAMPLE_NAME = readdirSync(FIXTURE_DIR).find((n) => n.startsWith("gemini-interaction."))!;
const sample = (): Record<string, any> => JSON.parse(readFileSync(new URL(SAMPLE_NAME, FIXTURE_DIR), "utf-8"));

function walkNames(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".live-samples" || name === ".git" || name === ".wrangler") continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walkNames(full, out);
    else out.push(name);
  }
  return out;
}

function withSteps(steps: unknown[], status = "completed") {
  return { id: "x", status, steps };
}
const text = (t: string) => ({ type: "model_output", content: [{ type: "text", text: t }] });

describe("真實樣本（階段 5 第 3 步取得，已去識別）", () => {
  it("檔名不含 PLACEHOLDER；repo 裡不得再有名稱含 PLACEHOLDER 的成功回應樣本", () => {
    expect(SAMPLE_NAME).toBe("gemini-interaction.sample.json");
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const offenders = walkNames(root).filter((n) => n.includes("PLACEHOLDER") && /interaction/i.test(n));
    expect(offenders).toEqual([]);
  });

  it("錯誤本文的樣本仍是假的（這次沒有取得真實錯誤樣本），所以名稱還保留 PLACEHOLDER", () => {
    const names = readdirSync(FIXTURE_DIR).filter((n) => n.startsWith("gemini-error."));
    expect(names).toHaveLength(1);
    expect(names[0]).toContain("PLACEHOLDER");
    expect(JSON.parse(readFileSync(new URL(names[0]!, FIXTURE_DIR), "utf-8"))["_NOTE"]).toContain("待第一次真實呼叫的樣本取代");
  });

  it("結構與假樣本的推測不同之處，都以真實樣本為準：沒有 id、thought 步驟只有簽章、usage 多了兩個欄位", () => {
    const s = sample();
    expect(s["_NOTE"]).toBeUndefined();
    expect(s["status"]).toBe("completed");
    expect(s["object"]).toBe("interaction");
    expect(s["model"]).toBe("gemini-3.5-flash-lite");
    expect(s["service_tier"]).toBe("standard");
    expect("id" in s).toBe(false); // store:false 時回應沒有 id
    expect(s["steps"].map((x: { type: string }) => x.type)).toEqual(["thought", "model_output"]);
    expect(Object.keys(s["steps"][0]).sort()).toEqual(["signature", "type"]); // 沒有 summary
    expect(Object.keys(s["usage"]).sort()).toEqual([
      "initial_input_tokens", "input_tokens_by_modality", "total_cached_tokens", "total_input_tokens",
      "total_output_tokens", "total_thought_tokens", "total_tokens", "total_tool_use_tokens",
    ]);
    expect(s["usage"]["total_tokens"]).toBe(928);
  });

  it("去識別的痕跡：id 類字串都換成 <string:字數>，不含任何金鑰樣式", () => {
    const raw = readFileSync(new URL(SAMPLE_NAME, FIXTURE_DIR), "utf-8");
    expect(sample()["created"]).toMatch(/^<string:\d+>$/);
    expect(sample()["steps"][0]["signature"]).toMatch(/^<string:\d+>$/);
    expect(raw).not.toMatch(/AIza[0-9A-Za-z_-]{10,}/);
  });

  it("能解析成 ok，文字只取 model_output（不取 thought），用量取 total_* 三個欄位", () => {
    const result = parseInteractionResponse(sample());
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.text.startsWith("{")).toBe(true);
    expect(result.usage).toEqual({ input_tokens: 637, output_tokens: 291, thought_tokens: 0 });
  });

  it("取出的文字是合法的 ModelResponse（模型輸出的 JSON 有換行縮排，zod 照樣通過）", () => {
    const result = parseInteractionResponse(sample());
    if (result.kind !== "ok") throw new Error("樣本應該解析成 ok");
    expect(result.text).toContain("\n");
    const response = parseModelResponse(result.text);
    expect(response.status).toBe("answered");
    expect(response.citations).toHaveLength(1);
    expect(response.deadlines[0]?.term).toBeNull();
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
