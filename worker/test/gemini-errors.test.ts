// 錯誤對應：HTTP 狀態與 error.code → 固定代號。錯誤本文的 message 一個字都不讀，
// 而且每一種失敗都只送出一次請求（沒有重試）。

import { describe, expect, it } from "vitest";
import { classifyHttpFailure } from "../src/gemini-client";
import type { ModelOutcome } from "../src/model";
import { RecordingSend, errorSample, json, model, successSample } from "./gemini-helpers";
import { REQUEST } from "./gemini-helpers";

const err = (code: string, message = "（給人看的訊息，程式不讀）") => ({ error: { code, message } });

async function run(responder: ConstructorParameters<typeof RecordingSend>[0]) {
  const rec = new RecordingSend(responder);
  const outcome = await model(rec).call(REQUEST);
  expect(rec.calls, "每個請求只送出一次，沒有重試").toHaveLength(1);
  return outcome;
}

const code = (o: ModelOutcome) => (o.kind === "error" ? o.code : `（不是 error：${o.kind}）`);

describe("HTTP 失敗 → 固定代號", () => {
  const table: [number, unknown, string, string][] = [
    // 400：安全類 → safety_blocked（範圍外卡）
    [400, err("safety"), "safety_blocked", "safety"],
    [400, err("jailbreak"), "safety_blocked", "jailbreak"],
    [400, err("prohibited_content"), "safety_blocked", "prohibited_content"],
    [400, err("blocklist"), "safety_blocked", "blocklist"],
    [400, err("content_blocked"), "safety_blocked", "content_blocked"],
    [400, err("SAFETY"), "safety_blocked", "大小寫不分"],
    [400, err("  Safety "), "safety_blocked", "前後空白"],
    [400, err("https://example.test/errors/safety"), "safety_blocked", "像網址的代碼取最後一段"],
    [400, err("google.rpc.safety"), "safety_blocked", "用點分隔取最後一段"],
    // 400：recitation → recitation_blocked（查不到卡）
    [400, err("recitation"), "recitation_blocked", "recitation"],
    [400, err("RECITATION"), "recitation_blocked", "recitation 大小寫"],
    // 400：其他 → api_error
    [400, err("invalid_request"), "api_error", "invalid_request"],
    [400, err("parameter_unknown"), "api_error", "parameter_unknown"],
    [400, err("failed_precondition"), "api_error", "failed_precondition"],
    [400, err("something_new"), "api_error", "沒見過的代碼"],
    [400, err("safety_rating_high"), "api_error", "只是開頭像 safety，不算"],
    [400, err("not_safety"), "api_error", "結尾像 safety，但最後一段不是"],
    [400, { error: { message: "no code" } }, "api_error", "沒有 code"],
    [400, { error: { code: 400, message: "數字" } }, "api_error", "code 不是字串"],
    [400, "不是 JSON", "api_error", "本文不是 JSON"],
    [400, "", "api_error", "本文是空的"],
    [400, [1, 2], "api_error", "本文是陣列"],
    [400, { code: "safety" }, "api_error", "code 不在 error 底下就不認"],
    // 401、403
    [401, err("unauthenticated"), "api_auth", "401"],
    [403, err("permission_denied"), "api_auth", "403"],
    [403, err("safety"), "api_auth", "403 即使代碼寫 safety 也是 api_auth（只有 400 才看安全類代碼）"],
    // 404
    [404, err("not_found"), "api_error", "404"],
    [404, err("model_not_found"), "api_error", "model_not_found"],
    // 408、504
    [408, "", "timeout", "408"],
    [504, err("deadline_exceeded"), "timeout", "504"],
    // 429
    [429, err("rate_limit_exceeded"), "api_rate_limited", "rate_limit_exceeded"],
    [429, err("too_many_requests"), "api_rate_limited", "too_many_requests"],
    [429, err("quota_exceeded"), "api_quota_exceeded", "每日額度"],
    [429, err("QUOTA_EXCEEDED"), "api_quota_exceeded", "每日額度大小寫"],
    [429, err("resource_exhausted"), "api_rate_limited", "看不出來就當作速率限制"],
    [429, "", "api_rate_limited", "沒有本文"],
    [429, "不是 JSON", "api_rate_limited", "本文不是 JSON"],
    [429, err("safety"), "api_rate_limited", "429 不看安全類代碼"],
    // 其他
    [402, err("payment_required"), "api_error", "402"],
    [413, "", "api_error", "413"],
    [418, "", "api_error", "418"],
    [500, err("api_error"), "api_error", "500"],
    [500, err("safety"), "api_error", "500 不看安全類代碼"],
    [502, "", "api_error", "502"],
    [503, err("service_unavailable"), "api_overloaded", "503（服務暫時過載或故障）"],
    [503, err("safety"), "api_overloaded", "503 只看狀態碼，error.code 寫什麼都一樣"],
    [503, "", "api_overloaded", "503 沒有本文"],
    [503, "不是 JSON", "api_overloaded", "503 本文不是 JSON"],
  ];

  for (const [status, body, expected, label] of table) {
    it(`${status} ${label} → ${expected}`, async () => {
      const outcome = await run(() => new Response(typeof body === "string" ? body : JSON.stringify(body), { status }));
      expect(outcome).toEqual({ kind: "error", code: expected });
    });
  }

  it("classifyHttpFailure 本身：message 裡寫 safety 也不算（只看 code）", () => {
    expect(classifyHttpFailure(400, JSON.stringify({ error: { code: "invalid_request", message: "blocked for safety, recitation" } }))).toBe("api_error");
    expect(classifyHttpFailure(429, JSON.stringify({ error: { code: "rate_limit_exceeded", message: "quota_exceeded" } }))).toBe("api_rate_limited");
  });

  it("用假的錯誤樣本（PLACEHOLDER）：invalid_request → api_error", async () => {
    expect(await run(() => json(errorSample(), 400))).toEqual({ kind: "error", code: "api_error" });
  });

  it("狀態碼是 3xx 以外的成功碼（201、204）一樣當成成功回應來解析", async () => {
    expect((await run(() => json(successSample(), 201))).kind).toBe("ok");
    expect((await run(() => new Response(null, { status: 204 }))).kind).toBe("malformed");
  });
});

describe("例外 → 固定代號（例外訊息一律不外傳）", () => {
  it("網路例外（連不上、DNS、重新導向被擋下）→ api_error", async () => {
    for (const make of [() => new TypeError("fetch failed"), () => new Error("redirect mode is set to error"), () => new Error("ENOTFOUND")]) {
      expect(code(await run(() => { throw make(); }))).toBe("api_error");
    }
  });

  it("丟出不是 Error 的東西（字串、物件、null）也一樣", async () => {
    for (const thrown of ["字串", { message: "x" }, null, undefined, 42]) {
      expect(code(await run(() => { throw thrown; }))).toBe("api_error");
    }
  });

  it("AbortError 或 TimeoutError → timeout", async () => {
    for (const name of ["AbortError", "TimeoutError"]) {
      const e = new Error("x");
      e.name = name;
      expect(code(await run(() => { throw e; }))).toBe("timeout");
    }
  });
});

describe("200 的回應", () => {
  const body = (status: string, extra: Record<string, unknown> = {}) => ({ ...successSample(), status, ...extra });

  it("completed 且有文字 → ok", async () => {
    expect((await run(() => json(successSample()))).kind).toBe("ok");
  });
  it("incomplete → truncated（用完輸出上限）", async () => {
    expect((await run(() => json(body("incomplete")))).kind).toBe("truncated");
  });
  it("failed、cancelled、in_progress、requires_action、requires_continuation、亂寫的狀態 → failed", async () => {
    for (const status of ["failed", "cancelled", "in_progress", "requires_action", "requires_continuation", "亂寫"]) {
      expect((await run(() => json(body(status)))).kind, status).toBe("failed");
    }
  });
  it("步驟裡有非預期的類型（函式呼叫、搜尋）→ unexpected_step", async () => {
    for (const type of ["function_call", "google_search_call", "code_execution_call", "url_context_call"]) {
      const steps = [...successSample().steps, { type }];
      expect((await run(() => json(body("completed", { steps })))).kind, type).toBe("unexpected_step");
    }
  });
  it("完成但沒有文字 → empty", async () => {
    expect((await run(() => json(body("completed", { steps: [] })))).kind).toBe("empty");
  });
  it("結構不對或本文不是 JSON → malformed", async () => {
    expect((await run(() => json({ nope: 1 }))).kind).toBe("malformed");
    expect((await run(() => json([1, 2]))).kind).toBe("malformed");
    expect((await run(() => new Response("這不是 JSON", { status: 200 }))).kind).toBe("malformed");
    expect((await run(() => new Response("", { status: 200 }))).kind).toBe("malformed");
  });
});

describe("api_overloaded 只對應 HTTP 503", () => {
  it("其他狀態碼都不會分到 api_overloaded（500、501、502、505、507 與各種 4xx 仍是 api_error）", () => {
    for (const status of [400, 402, 404, 405, 409, 410, 413, 418, 422, 500, 501, 502, 505, 507, 511]) {
      expect(classifyHttpFailure(status, JSON.stringify(err("service_unavailable"))), String(status)).not.toBe("api_overloaded");
    }
    for (const status of [500, 501, 502, 505, 507]) expect(classifyHttpFailure(status, ""), String(status)).toBe("api_error");
    for (const status of [404, 402, 413, 418]) expect(classifyHttpFailure(status, ""), String(status)).toBe("api_error");
  });

  it("504 與 408 仍是 timeout；401、403 仍是 api_auth；429 的兩種仍照舊", () => {
    expect([classifyHttpFailure(504, ""), classifyHttpFailure(408, "")]).toEqual(["timeout", "timeout"]);
    expect([classifyHttpFailure(401, ""), classifyHttpFailure(403, "")]).toEqual(["api_auth", "api_auth"]);
    expect(classifyHttpFailure(429, JSON.stringify(err("quota_exceeded")))).toBe("api_quota_exceeded");
    expect(classifyHttpFailure(429, "")).toBe("api_rate_limited");
  });

  it("503 的訊息文字一個字都不讀：就算寫著 safety、quota_exceeded，仍是 api_overloaded", () => {
    expect(classifyHttpFailure(503, JSON.stringify({ error: { code: "service_unavailable", message: "safety blocked, quota_exceeded, rate limit" } }))).toBe("api_overloaded");
  });

  it("503 一樣只送出一次請求，沒有重試", async () => {
    const outcome = await run(() => new Response(JSON.stringify(err("service_unavailable")), { status: 503 }));
    expect(outcome).toEqual({ kind: "error", code: "api_overloaded" });
  });
});
