// 選文件用的請求：沿用同一個 Gemini 客戶端（同一個 send，不新增第二個對外送出點），
// 只把輸出上限與逾時調小、換成選文件的 schema。預設的請求（回答用）完全不變。模型回應全部是替身。

import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { MAX_OUTPUT_TOKENS, REQUEST_TIMEOUT_MS, buildRequestBody, buildResponseSchema } from "../src/gemini-client";
import { buildSelectionSchema } from "../src/doc-select";
import { REQUEST, RecordingSend, json, model, successSample } from "./gemini-helpers";

const ok = () => new RecordingSend(() => json(successSample()));
const SCHEMA = buildSelectionSchema(["a", "b", "c"]);

describe("請求本文：沒有帶選填欄位時，和以前一樣", () => {
  it("輸出上限 4096、回答用的 schema，欄位仍是原本六個", () => {
    const body = buildRequestBody("gemini-3.5-flash-lite", REQUEST) as Record<string, any>;
    expect(Object.keys(body).sort()).toEqual(["generation_config", "input", "model", "response_format", "store", "system_instruction"]);
    expect(body.generation_config.max_output_tokens).toBe(4096);
    expect(body.generation_config.thinking_level).toBe("low");
    expect(body.response_format.schema).toEqual(buildResponseSchema());
  });
});

describe("請求本文：選文件的設定", () => {
  const body = (extra: object) => buildRequestBody("gemini-3.5-flash-lite", { ...REQUEST, ...extra }) as Record<string, any>;

  it("輸出上限改成 256，schema 換成選文件的，其餘欄位不變", () => {
    const b = body({ output_schema: SCHEMA, token_limit: 256 });
    expect(b.generation_config.max_output_tokens).toBe(256);
    expect(b.response_format.schema).toEqual(SCHEMA);
    expect(b.response_format.mime_type).toBe("application/json");
    expect(Object.keys(b).sort()).toEqual(["generation_config", "input", "model", "response_format", "store", "system_instruction"]);
    expect(Object.keys(b.generation_config).sort()).toEqual(["max_output_tokens", "thinking_level"]);
    expect(b.store).toBe(false);
  });

  it("輸出上限只能調小：比 4096 大、不是正整數、0、負數、小數、NaN 一律取 4096", () => {
    for (const bad of [5000, 4096, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(body({ token_limit: bad }).generation_config.max_output_tokens, String(bad)).toBe(MAX_OUTPUT_TOKENS);
    }
    expect(body({ token_limit: 1 }).generation_config.max_output_tokens).toBe(1);
  });
});

describe("逾時：選文件 15 秒，只能縮短，不能延長", () => {
  async function signalMs(extra: object): Promise<number> {
    const ms: number[] = [];
    const rec = ok();
    const m = model(rec, { makeSignal: (n) => (ms.push(n), new AbortController().signal) });
    await m.call({ ...REQUEST, ...extra });
    expect(ms).toHaveLength(1);
    return ms[0]!;
  }

  it("沒給：60 秒（和以前一樣）", async () => {
    expect(await signalMs({})).toBe(REQUEST_TIMEOUT_MS);
    expect(REQUEST_TIMEOUT_MS).toBe(60_000);
  });
  it("給 15000：用 15 秒", async () => {
    expect(await signalMs({ timeout_ms: 15_000 })).toBe(15_000);
  });
  it("比預設長、不是正整數：一律取預設", async () => {
    for (const bad of [120_000, 0, -5, 1.5, Number.NaN]) expect(await signalMs({ timeout_ms: bad }), String(bad)).toBe(60_000);
  });
  it("用 AbortSignal.timeout(15000) 建立（沒有自訂 makeSignal 時）", async () => {
    const spy = vi.spyOn(AbortSignal, "timeout");
    await model(ok()).call({ ...REQUEST, timeout_ms: 15_000 });
    expect(spy).toHaveBeenCalledWith(15_000);
    spy.mockRestore();
  });
  it("選文件逾時：同一個客戶端回 timeout，而且只送出一次（沒有重試）", async () => {
    const rec = new RecordingSend(() => new Promise<Response>(() => undefined));
    const outcome = await model(rec, { timeoutMs: 60_000 }).call({ ...REQUEST, timeout_ms: 20 });
    expect(outcome).toEqual({ kind: "error", code: "timeout" });
    expect(rec.calls).toHaveLength(1);
  });
});

describe("沒有第二個對外送出點", () => {
  it("選文件模組不碰網路：沒有 fetch、send、http、globalThis，也不 import gemini-client", () => {
    const text = readFileSync(new URL("../src/doc-select.ts", import.meta.url), "utf-8");
    const code = text.split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
    expect(code).not.toMatch(/\bfetch\b|\bsend\b|\bhttp\b|globalThis|XMLHttpRequest|WebSocket/);
    expect(code).not.toContain("gemini-client");
    expect(code).toMatch(/model\.call\(/); // 用的是 ask() 傳進來的同一個 ModelClient
    expect(code.match(/model\.call\(/g)).toHaveLength(1);
  });

  it("gemini-client.ts 仍然恰好一處呼叫 send", () => {
    const text = readFileSync(new URL("../src/gemini-client.ts", import.meta.url), "utf-8");
    expect(text.match(/\bsend\(GEMINI_ENDPOINT/g)).toHaveLength(1);
  });

  it("index.ts 沒有新增任何 fetch／連線：仍只有一個 http，由 access 與 modelFromEnv 共用，分析表用打包的資料", () => {
    const text = readFileSync(new URL("../src/index.ts", import.meta.url), "utf-8");
    expect(text.match(/fetch\.bind\(globalThis\)/g)).toHaveLength(1);
    expect(text).toContain('from "./generated/routing"');
    expect(text).toContain("routing: ROUTING_TABLE");
  });
});
