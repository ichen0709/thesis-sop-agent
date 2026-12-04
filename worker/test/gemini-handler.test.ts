// 整條流程：真正的 Gemini 客戶端（替身 send）接上處理函式，逐列確認學生畫面與紀錄代號。
// 這就是錯誤對應表的「最後一哩」：每一列都從 Google 的回應走到學生看到的卡片。

import { describe, expect, it } from "vitest";
import { OVERLOADED_TEXT, RATE_LIMITED_TEXT, UNAVAILABLE_TEXT } from "../src/cards";
import { createGeminiModel } from "../src/gemini-client";
import { SYSTEM_PROMPT } from "../src/prompt";
import { GOOD_ANSWER, ask, logRecords, makeEnv, readJson, setup } from "./handler-helpers";
import { RecordingSend, SENTINEL, hangingBody, json, successSample } from "./gemini-helpers";

type Responder = ConstructorParameters<typeof RecordingSend>[0];
const err = (code: string, message = "GOOGLE-MESSAGE-MARKER-9921") => ({ error: { code, message } });
const answerBody = (payload: unknown) => ({
  ...successSample(),
  steps: [{ type: "model_output", content: [{ type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload) }] }],
});

async function run(responder: Responder, options: { timeoutMs?: number; question?: string; stage?: string | null } = {}) {
  const rec = new RecordingSend(responder);
  const gemini = createGeminiModel({ apiKey: SENTINEL, model: "gemini-3.5-flash-lite", send: rec.send, timeoutMs: options.timeoutMs ?? 2000 });
  const { handle, logs } = setup({ model: gemini });
  const response = await handle(ask(options.question ?? "口試申請表要什麼時候送？", options.stage === undefined ? "口試前" : options.stage), makeEnv());
  return { rec, status: response.status, card: await readJson(response), logs: logRecords(logs), logText: logs.join("\n") };
}

const codes = (r: { logs: { error: string; step: string }[] }) => r.logs.map((l) => [l.error, l.step]);

describe("正常結果", () => {
  it("答案卡：出處驗證通過，沒有紀錄", async () => {
    const r = await run(() => json(answerBody(GOOD_ANSWER)));
    expect([r.status, r.card.kind]).toEqual([200, "answer"]);
    expect(r.card.sources[0].quote).toBe("備妥下列文件，送交系辦");
    expect(r.logs).toEqual([]);
  });

  it("送給 Google 的內容就是問答流程組好的 prompt 與規則文字", async () => {
    const r = await run(() => json(answerBody(GOOD_ANSWER)), { question: "口試要準備什麼？" });
    const body = JSON.parse(r.rec.calls[0]!.init.body);
    expect(body.system_instruction).toBe(SYSTEM_PROMPT);
    expect(body.input).toContain("<student_question>\n口試要準備什麼？\n</student_question>");
    expect(body.input).toContain("<student_stage>口試前</student_stage>");
    expect(r.rec.calls).toHaveLength(1);
  });

  it("not_in_documents → 查不到卡；out_of_scope → 範圍外卡", async () => {
    expect((await run(() => json(answerBody({ status: "not_in_documents" })))).card.kind).toBe("no_info");
    expect((await run(() => json(answerBody({ status: "out_of_scope" })))).card.kind).toBe("out_of_scope");
  });
});

describe("錯誤對應表：Google 的回應 → 學生畫面 → 紀錄代號", () => {
  const rows: [string, Responder, string, string, string][] = [
    // [情境, send 的回應, 卡片類型, 紀錄代號, 步驟]
    ["200 completed 但沒有文字", () => json({ ...successSample(), steps: [] }), "no_info", "bad_format", "parse"],
    ["200 incomplete（用完輸出上限）", () => json({ ...successSample(), status: "incomplete" }), "no_info", "max_tokens", "call_model"],
    ["200 failed", () => json({ ...successSample(), status: "failed" }), "unavailable", "api_interaction_failed", "call_model"], // 預期值變更：改前 api_error
    ["200 有非預期的步驟", () => json({ ...successSample(), steps: [{ type: "function_call" }] }), "no_info", "bad_format", "parse"],
    ["200 本文不是 JSON", () => new Response("這不是 JSON", { status: 200 }), "no_info", "bad_format", "parse"],
    ["200 模型文字不是合法的格式", () => json(answerBody("這不是 JSON")), "no_info", "bad_format", "parse"],
    ["200 引用的片段是編的", () => json(answerBody({ ...GOOD_ANSWER, citations: [{ ...GOOD_ANSWER.citations[0]!, quote: "這段話文件裡根本沒有出現過喔，是編的" }] })), "no_info", "verify_failed", "verify"],
    ["400 safety", () => json(err("safety"), 400), "out_of_scope", "safety_blocked", "call_model"],
    ["400 jailbreak", () => json(err("jailbreak"), 400), "out_of_scope", "safety_blocked", "call_model"],
    ["400 prohibited_content", () => json(err("prohibited_content"), 400), "out_of_scope", "safety_blocked", "call_model"],
    ["400 blocklist", () => json(err("blocklist"), 400), "out_of_scope", "safety_blocked", "call_model"],
    ["400 content_blocked", () => json(err("content_blocked"), 400), "out_of_scope", "safety_blocked", "call_model"],
    ["400 recitation（不算安全過濾）", () => json(err("recitation"), 400), "no_info", "recitation_blocked", "call_model"],
    // 預期值變更（以下四列改前都是 api_error）；學生畫面仍是「現在無法回答」
    ["400 invalid_request", () => json(err("invalid_request"), 400), "unavailable", "api_invalid_argument", "call_model"],
    ["400 failed_precondition", () => json(err("failed_precondition"), 400), "unavailable", "api_failed_precondition", "call_model"],
    ["400 舊式格式 status INVALID_ARGUMENT", () => json({ error: { code: 400, status: "INVALID_ARGUMENT", message: "x" } }, 400), "unavailable", "api_invalid_argument", "call_model"],
    ["400 不認得的代碼", () => json(err("something_new"), 400), "unavailable", "api_error", "call_model"],
    ["413（其他 4xx）", () => json(err("payload_too_large"), 413), "unavailable", "api_error", "call_model"],
    ["401", () => json(err("unauthenticated"), 401), "unavailable", "api_auth", "call_model"],
    ["403", () => json(err("permission_denied"), 403), "unavailable", "api_auth", "call_model"],
    ["404", () => json(err("model_not_found"), 404), "unavailable", "api_not_found", "call_model"], // 預期值變更：改前 api_error
    ["408", () => json(err("timeout"), 408), "unavailable", "timeout", "call_model"],
    ["429 rate_limit_exceeded", () => json(err("rate_limit_exceeded"), 429), "unavailable", "api_rate_limited", "call_model"],
    ["429 too_many_requests", () => json(err("too_many_requests"), 429), "unavailable", "api_rate_limited", "call_model"],
    ["429 quota_exceeded（每日額度）", () => json(err("quota_exceeded"), 429), "unavailable", "api_quota_exceeded", "call_model"],
    ["500", () => json(err("api_error"), 500), "unavailable", "api_server_error", "call_model"], // 預期值變更：改前 api_error
    ["503（暫時忙線，紀錄是獨立的代號）", () => json(err("service_unavailable"), 503), "unavailable", "api_overloaded", "call_model"],
    ["502", () => json(err("bad_gateway"), 502), "unavailable", "api_server_error", "call_model"], // 預期值變更：改前 api_error
    ["504", () => json(err("deadline_exceeded"), 504), "unavailable", "timeout", "call_model"],
    ["網路例外", () => { throw new TypeError("fetch failed"); }, "unavailable", "api_network", "call_model"], // 預期值變更：改前 api_error
    ["本文超過 2 MB", () => new Response("x".repeat(2 * 1024 * 1024 + 1), { status: 200 }), "unavailable", "api_response_too_large", "call_model"], // 預期值變更：改前 api_error
    ["302 轉址（不跟隨）", () => new Response(null, { status: 302, headers: { location: "https://elsewhere.test/" } }), "unavailable", "api_redirect", "call_model"],
  ];

  for (const [label, responder, kind, code, step] of rows) {
    it(`${label} → ${kind}，紀錄 ${code}`, async () => {
      const r = await run(responder);
      expect(r.status).toBe(200);
      expect(r.card.kind).toBe(kind);
      expect(codes(r)).toEqual([[code, step]]);
      expect(r.rec.calls, "只送出一次，沒有重試").toHaveLength(1);
      // 錯誤訊息文字一個字都不外傳
      expect(JSON.stringify(r.card)).not.toContain("GOOGLE-MESSAGE-MARKER");
      expect(r.logText).not.toContain("GOOGLE-MESSAGE-MARKER");
      // 查不到卡、範圍外卡、無法回答卡都附聯絡方式
      if (kind !== "answer") expect(r.card.contact.title).toBe("系所聯絡方式");
    });
  }

  it("60 秒逾時（這裡用 30 毫秒代替）→ 無法回答，紀錄 timeout", async () => {
    const r = await run(() => new Response(hangingBody(), { status: 200 }), { timeoutMs: 30 });
    expect(r.card.kind).toBe("unavailable");
    expect(codes(r)).toEqual([["timeout", "call_model"]]);
  });

  it("學生看到的文字：無法回答卡就是固定的那一句，不含技術原因", async () => {
    const r = await run(() => json(err("quota_exceeded"), 429));
    expect(r.card.message).toBe("現在無法回答，請稍後再試，或直接洽系辦。");
    for (const word of ["429", "quota", "Google", "Gemini", "額度", "api_"]) expect(JSON.stringify(r.card)).not.toContain(word);
  });
});

describe("文件庫狀態先於模型", () => {
  it("階段沒有適用文件 → 查不到卡，完全不送出請求", async () => {
    const r = await run(() => json(answerBody(GOOD_ANSWER)), { stage: "離校" });
    expect(r.card.kind).toBe("no_info");
    expect(r.rec.calls).toEqual([]);
    expect(r.logs).toEqual([]);
  });
});

describe("503：卡片文案區分「暫時忙線」，其他失敗仍是一般的「無法回答」", () => {
  const busy = () => json(err("service_unavailable"), 503);

  it("503 → 忙線卡（文字固定、附聯絡方式、類型仍是 unavailable），紀錄 api_overloaded，只送出一次請求", async () => {
    const r = await run(busy);
    expect(r.status).toBe(200);
    expect(r.card.kind).toBe("unavailable");
    expect(r.card.message).toBe("服務暫時忙線，請稍等一分鐘後再試，或直接洽系辦。");
    expect(r.card.message).toBe(OVERLOADED_TEXT);
    expect(r.card.contact.title).toBe("系所聯絡方式");
    expect(codes(r)).toEqual([["api_overloaded", "call_model"]]);
    expect(r.rec.calls).toHaveLength(1);
  });

  it("忙線卡的文字不提供應商、狀態碼、額度或技術代號", async () => {
    const r = await run(busy);
    for (const word of ["Google", "Gemini", "503", "額度", "api_", "overloaded", "service_unavailable", "demand"]) expect(JSON.stringify(r.card), word).not.toContain(word);
  });

  it("其他的失敗（500、502、網路例外、429，以及拆出來的新代號）仍是原本的「現在無法回答」文字，不是忙線卡", async () => {
    for (const responder of [
      () => json(err("api_error"), 500),
      () => json(err("bad_gateway"), 502),
      () => { throw new TypeError("fetch failed"); },
      () => json(err("quota_exceeded"), 429),
      () => json(err("failed_precondition"), 400),
      () => json(err("invalid_argument"), 400),
      () => json(err("not_found"), 404),
      () => new Response("x".repeat(2 * 1024 * 1024 + 1), { status: 200 }),
      () => json({ ...successSample(), status: "failed" }),
    ] as Responder[]) {
      const r = await run(responder);
      expect(r.card.message).toBe(UNAVAILABLE_TEXT);
      expect(r.card.message).not.toBe(OVERLOADED_TEXT);
    }
  });

  it("三種「暫時不能用」的文字各不相同：忙線、次數限制、一般無法回答", () => {
    expect(new Set([OVERLOADED_TEXT, UNAVAILABLE_TEXT, RATE_LIMITED_TEXT]).size).toBe(3);
  });

  it("紀錄只有時間、代號、步驟；Google 的訊息（含哨兵）不會出現在畫面或紀錄", async () => {
    const r = await run(() => json({ error: { code: "service_unavailable", message: `MARKER-BUSY-3302 ${SENTINEL}` } }, 503));
    expect(JSON.stringify(r.card)).not.toContain("MARKER-BUSY-3302");
    expect(r.logText).not.toContain("MARKER-BUSY-3302");
    expect(r.logText).not.toContain(SENTINEL);
    for (const line of r.logs) expect(Object.keys(line).sort()).toEqual(["error", "step", "time"]);
  });

  it("沒有聯絡資料時：忙線卡只有那一句", async () => {
    const rec = new RecordingSend(busy);
    const gemini = createGeminiModel({ apiKey: SENTINEL, model: "gemini-3.5-flash-lite", send: rec.send, timeoutMs: 2000 });
    const { handle } = setup({ model: gemini, deps: { contact: null } });
    const card = await readJson(await handle(ask("口試申請表要什麼時候送？", "口試前"), makeEnv()));
    expect(card).toEqual({ kind: "unavailable", message: OVERLOADED_TEXT });
  });
});
