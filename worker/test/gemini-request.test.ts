// 請求內容：逐欄對照已定案的決定，並攔截實際送出的請求本文，確認沒有不該送的欄位。

import { describe, expect, it } from "vitest";
import {
  API_REVISION,
  DEFAULT_MODEL,
  GEMINI_ENDPOINT,
  MAX_OUTPUT_TOKENS,
  THINKING_LEVEL,
  buildRequestBody,
  buildRequestHeaders,
  buildResponseSchema,
} from "../src/gemini-client";
import { REQUEST, RecordingSend, SENTINEL, allKeys, json, model, successSample } from "./gemini-helpers";

const ok = () => new RecordingSend(() => json(successSample()));

async function intercept() {
  const rec = ok();
  const outcome = await model(rec).call(REQUEST);
  expect(rec.calls).toHaveLength(1);
  const call = rec.calls[0]!;
  return { outcome, call, body: JSON.parse(call.init.body) as Record<string, any>, headers: new Headers(call.init.headers) };
}

describe("請求（攔截實際送出的內容）", () => {
  it("網址完全等於已定案的端點，沒有查詢字串、沒有金鑰", async () => {
    const { call } = await intercept();
    expect(call.url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
    expect(call.url).toBe(GEMINI_ENDPOINT);
    expect(call.url).not.toContain("?");
    expect(call.url).not.toContain(SENTINEL);
  });

  it("方法是 POST，不跟隨重新導向，帶一個逾時用的 AbortSignal", async () => {
    const { call } = await intercept();
    expect(call.init.method).toBe("POST");
    expect(call.init.redirect).toBe("manual"); // 原為 "error"：workerd 不實作 "error"，改為 manual 並在客戶端把 3xx 當失敗（見 gemini-redirect.test.ts）
    expect(call.init.signal).toBeInstanceOf(AbortSignal);
    expect(Object.keys(call.init).sort()).toEqual(["body", "headers", "method", "redirect", "signal"]);
  });

  it("標頭剛好三個：x-goog-api-key、Content-Type、Api-Revision；金鑰只在 x-goog-api-key", async () => {
    const { headers } = await intercept();
    expect([...headers.keys()].sort()).toEqual(["api-revision", "content-type", "x-goog-api-key"]);
    expect(headers.get("x-goog-api-key")).toBe(SENTINEL);
    expect(headers.get("api-revision")).toBe("2026-05-20");
    expect(headers.get("content-type")).toBe("application/json");
    expect(API_REVISION).toBe("2026-05-20");
    for (const name of ["authorization", "cookie", "x-goog-user-project", "x-forwarded-for"]) expect(headers.has(name)).toBe(false);
  });

  it("本文最上層剛好六個欄位", async () => {
    const { body } = await intercept();
    expect(Object.keys(body).sort()).toEqual(["generation_config", "input", "model", "response_format", "store", "system_instruction"]);
  });

  it("逐欄對照決定：model、thinking_level low、max_output_tokens 4096、store false、結構化輸出", async () => {
    const { body } = await intercept();
    expect(body.model).toBe("gemini-3.5-flash-lite");
    expect(body.system_instruction).toBe(REQUEST.system_prompt);
    expect(body.input).toBe(REQUEST.prompt);
    expect(Object.keys(body.generation_config).sort()).toEqual(["max_output_tokens", "thinking_level"]);
    expect(body.generation_config.max_output_tokens).toBe(4096);
    expect(body.generation_config.thinking_level).toBe("low");
    expect(body.store).toBe(false);
    expect(body.response_format.type).toBe("text");
    expect(body.response_format.mime_type).toBe("application/json");
    expect(Object.keys(body.response_format).sort()).toEqual(["mime_type", "schema", "type"]);
    expect(body.response_format.schema).toEqual(buildResponseSchema());
    expect([DEFAULT_MODEL, MAX_OUTPUT_TOKENS, THINKING_LEVEL]).toEqual(["gemini-3.5-flash-lite", 4096, "low"]);
  });

  it("任何深度都找不到不該送的欄位（工具、取樣參數、對話延續、串流、背景…）", async () => {
    const { body } = await intercept();
    const keys = allKeys(body);
    const forbidden = [
      "tools", "tool_choice", "agent", "agent_config", "environment", "environment_id", "env", "previous_interaction_id",
      "background", "stream", "safety_settings", "temperature", "top_p", "top_k", "seed", "stop_sequences",
      "thinking_summaries", "webhook_config", "service_tier", "labels", "continuation_token",
      "google_search", "code_execution", "url_context", "function_declarations", "google_maps", "file_search", "computer_use",
    ];
    expect(forbidden.filter((k) => keys.has(k))).toEqual([]);
  });

  it("本文裡沒有任何工具的字樣，也沒有金鑰", async () => {
    const { call } = await intercept();
    for (const word of ["google_search", "code_execution", "url_context", "function_call", SENTINEL, "AIza"]) {
      // 提示文字本身是我們放的測試字串，不含這些字；結構化輸出的 schema 也不含
      expect(call.init.body.includes(word), word).toBe(false);
    }
  });

  it("本文是合法 JSON，而且與 buildRequestBody 的輸出逐字相同", async () => {
    const { call } = await intercept();
    expect(call.init.body).toBe(JSON.stringify(buildRequestBody("gemini-3.5-flash-lite", REQUEST)));
  });

  it("模型名稱用傳進來的值，其餘欄位不變", async () => {
    const rec = ok();
    await model(rec, { model: "gemini-3.6-flash" }).call(REQUEST);
    const body = JSON.parse(rec.calls[0]!.init.body);
    expect(body.model).toBe("gemini-3.6-flash");
    expect(body.generation_config.thinking_level).toBe("low");
  });

  it("每次 call 都重新組標頭與本文，兩次請求互不影響", async () => {
    const rec = ok();
    const m = model(rec);
    await m.call({ system_prompt: "甲", prompt: "第一個" });
    await m.call({ system_prompt: "乙", prompt: "第二個" });
    expect(rec.calls.map((c) => JSON.parse(c.init.body).input)).toEqual(["第一個", "第二個"]);
    expect(rec.calls[0]!.init.headers).not.toBe(rec.calls[1]!.init.headers);
  });

  it("成功時回傳與供應商無關的結果（文字與用量）", async () => {
    const { outcome } = await intercept();
    expect(outcome.kind).toBe("ok");
    if (outcome.kind === "ok") {
      expect(outcome.usage).toEqual({ input_tokens: 637, output_tokens: 291, thought_tokens: 0 });
      expect(JSON.parse(outcome.text).status).toBe("answered");
    }
  });
});

describe("buildRequestHeaders", () => {
  it("金鑰只放進 x-goog-api-key", () => {
    const h = buildRequestHeaders("KEY-VALUE-1234");
    expect(Object.entries(h).filter(([, v]) => v.includes("KEY-VALUE-1234"))).toEqual([["x-goog-api-key", "KEY-VALUE-1234"]]);
  });
});
