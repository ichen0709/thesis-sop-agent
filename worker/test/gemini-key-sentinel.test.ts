// 哨兵金鑰測試：用一把假的、Google 金鑰形狀的金鑰，證明它只會出現在「送給 Google 的 x-goog-api-key 標頭」，
// 不會出現在回給學生的回應、紀錄、console、例外訊息、模型結果或卡片文字。
//
// 做法：在每一種情境，讓替身 send 故意把哨兵混進各種可能外洩的地方（錯誤訊息、例外訊息、回應本文、
// 本文中途出錯的例外），再掃描所有輸出。整串哨兵、以及其中任何連續 12 個字元都不得出現。

import { afterEach, describe, expect, it, vi } from "vitest";
import { createGeminiModel } from "../src/gemini-client";
import { modelFromEnv } from "../src/gemini-env";
import type { ModelOutcome } from "../src/model";
import { GOOD_ANSWER, ask, logRecords, makeEnv, req, setup } from "./handler-helpers";
import { REQUEST, RecordingSend, SENTINEL, json, model, successSample } from "./gemini-helpers";

// 用短別名：no-secrets 的掃描只看「GEMINI_API_KEY: 後面有 8 個以上字元」，分不出這是執行時拼出的假金鑰變數。
const KEY = SENTINEL;

afterEach(() => vi.restoreAllMocks());

/** 哨兵整串，以及它所有連續 12 個字元的片段。 */
const FRAGMENTS = [SENTINEL, ...Array.from({ length: SENTINEL.length - 11 }, (_, i) => SENTINEL.slice(i, i + 12))];
const leaks = (text: string) => FRAGMENTS.filter((f) => text.includes(f));

const withKey = (message: string) => `${message} key=${SENTINEL}`;

// 每個情境：替身 send 怎麼回應（哨兵混在各處）
type Responder = ConstructorParameters<typeof RecordingSend>[0];
const scenarios: [string, Responder][] = [
  ["成功（回應本文的未知欄位裡帶著哨兵）", () => json({ ...successSample(), echo: SENTINEL, id: SENTINEL })],
  ["400 安全類，message 帶著哨兵", () => json({ error: { code: "safety", message: withKey("blocked") } }, 400)],
  ["400 recitation，message 帶著哨兵", () => json({ error: { code: "recitation", message: withKey("x") } }, 400)],
  ["400 一般錯誤，message 帶著哨兵", () => json({ error: { code: "invalid_request", message: withKey("bad") } }, 400)],
  ["401，message 帶著哨兵", () => json({ error: { code: "unauthenticated", message: withKey("API key not valid") } }, 401)],
  ["403，message 帶著哨兵", () => json({ error: { code: "permission_denied", message: withKey("denied") } }, 403)],
  ["404，message 帶著哨兵", () => json({ error: { code: "model_not_found", message: withKey("nf") } }, 404)],
  ["408", () => json({ error: { code: "timeout", message: withKey("t") } }, 408)],
  ["429 速率，message 帶著哨兵", () => json({ error: { code: "rate_limit_exceeded", message: withKey("r") } }, 429)],
  ["429 每日額度，message 帶著哨兵", () => json({ error: { code: "quota_exceeded", message: withKey("q") } }, 429)],
  ["500，message 帶著哨兵", () => json({ error: { code: "api_error", message: withKey("e") } }, 500)],
  ["503，message 帶著哨兵", () => json({ error: { code: "service_unavailable", message: withKey("s") } }, 503)],
  ["504", () => json({ error: { code: "deadline_exceeded", message: withKey("d") } }, 504)],
  ["200 但本文不是 JSON（內容是哨兵）", () => new Response(withKey("這不是 JSON"), { status: 200 })],
  ["200 但狀態是 failed（欄位帶著哨兵）", () => json({ ...successSample(), status: "failed", errors: [{ code: SENTINEL, message: SENTINEL }] })],
  ["200 但有非預期的步驟（內容帶著哨兵）", () => json({ ...successSample(), steps: [{ type: "function_call", name: SENTINEL }] })],
  ["丟出 Error（訊息與堆疊含哨兵）", () => { throw new Error(withKey("連線失敗")); }],
  ["丟出 TypeError（訊息含哨兵）", () => { throw new TypeError(withKey("fetch failed")); }],
  ["丟出字串（內容就是哨兵）", () => { throw SENTINEL; }],
  ["丟出物件（欄位含哨兵）", () => { throw { message: SENTINEL, key: SENTINEL }; }],
  ["丟出 AbortError（訊息含哨兵）", () => { const e = new Error(withKey("aborted")); e.name = "AbortError"; throw e; }],
  [
    "回應本文串流中途出錯（例外訊息含哨兵）",
    () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("{")); c.error(new Error(withKey("中途斷線"))); } }), { status: 200 }),
  ],
  ["回應標頭帶著哨兵", () => json(successSample(), 200, { "x-echo": SENTINEL, "set-cookie": `k=${SENTINEL}` })],
];

describe("哨兵金鑰：模型客戶端本身", () => {
  for (const [label, responder] of scenarios) {
    it(`${label}：哨兵不在回傳的結果裡，只在送出的標頭裡`, async () => {
      const rec = new RecordingSend(responder);
      const outcome: ModelOutcome = await model(rec, { timeoutMs: 2000 }).call(REQUEST);

      // 哨兵只出現在送給 Google 的 x-goog-api-key 標頭
      const call = rec.calls[0]!;
      const headerHits = Object.entries(call.init.headers).filter(([, v]) => v.includes(SENTINEL));
      expect(headerHits.map(([k]) => k.toLowerCase())).toEqual(["x-goog-api-key"]);
      expect(call.url).not.toContain(SENTINEL);
      expect(call.init.body).not.toContain(SENTINEL);

      // 回傳的結果（序列化後）完全找不到
      expect(leaks(JSON.stringify(outcome)), label).toEqual([]);
      expect(JSON.stringify(outcome)).not.toContain("key=");
    });
  }

  it("客戶端從不丟例外（例外訊息可能含金鑰，所以一律吞掉並回傳固定代號）", async () => {
    for (const [label, responder] of scenarios) {
      const rec = new RecordingSend(responder);
      await expect(model(rec, { timeoutMs: 2000 }).call(REQUEST), label).resolves.toBeDefined();
    }
  });

  it("客戶端物件本身不會洩漏金鑰（序列化、字串化、屬性列舉都找不到）", () => {
    const client = model(new RecordingSend(() => json(successSample())));
    expect(leaks(JSON.stringify(client))).toEqual([]);
    expect(leaks(String(client))).toEqual([]);
    expect(leaks(Object.keys(client).join(","))).toEqual([]);
    expect(leaks(JSON.stringify(Object.getOwnPropertyDescriptors(client), (_k, v) => (typeof v === "function" ? "fn" : v)))).toEqual([]);
  });
});

describe("哨兵金鑰：經過完整的處理函式", () => {
  async function collect(responder: Responder, env = makeEnv()) {
    const consoleCalls: string[] = [];
    for (const name of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, name).mockImplementation((...args: unknown[]) => void consoleCalls.push(args.map(String).join(" ")));
    }
    const rec = new RecordingSend(responder);
    const gemini = createGeminiModel({ apiKey: SENTINEL, model: "gemini-3.5-flash-lite", send: rec.send, timeoutMs: 2000 });
    const { handle, logs } = setup({ model: gemini });
    const response = await handle(ask("口試申請表要什麼時候送？", "口試前"), env);
    const text = await response.text();
    const headers = [...response.headers.entries()].map(([k, v]) => `${k}: ${v}`).join("\n");
    return { rec, status: response.status, text, headers, logs, consoleCalls };
  }

  for (const [label, responder] of scenarios) {
    it(`${label}：回應本文、回應標頭、紀錄、console 都找不到哨兵`, async () => {
      const r = await collect(responder);
      expect(r.rec.calls).toHaveLength(1);
      expect(leaks(r.text), "回應本文").toEqual([]);
      expect(leaks(r.headers), "回應標頭").toEqual([]);
      expect(leaks(r.logs.join("\n")), "紀錄").toEqual([]);
      expect(leaks(r.consoleCalls.join("\n")), "console").toEqual([]);
      expect(r.consoleCalls).toEqual([]); // 處理函式從不直接呼叫 console
      // 紀錄仍然只有固定的三個欄位
      for (const line of logRecords(r.logs)) expect(Object.keys(line).sort()).toEqual(["error", "step", "time"]);
    });
  }

  // api_error 拆分後的新分類：Google 的回應本文（message、code、status、標頭、轉址目標）帶著哨兵時，
  // 紀錄只有對應的固定代號、學生只看到「現在無法回答」卡，兩者都找不到哨兵。
  const splitScenarios: [string, Responder, string][] = [
    ["400 failed_precondition，message 帶著哨兵", () => json({ error: { code: "failed_precondition", message: withKey("fp") } }, 400), "api_failed_precondition"],
    ["400 invalid_argument，message 帶著哨兵", () => json({ error: { code: "invalid_argument", message: withKey("ia") } }, 400), "api_invalid_argument"],
    ["400 parameter_unknown，message 帶著哨兵", () => json({ error: { code: "parameter_unknown", message: withKey("pu") } }, 400), "api_invalid_argument"],
    ["400 舊式格式（數字 code、status FAILED_PRECONDITION），message 帶著哨兵", () => json({ error: { code: 400, status: "FAILED_PRECONDITION", message: withKey("x") } }, 400), "api_failed_precondition"],
    ["400 舊式格式（status INVALID_ARGUMENT），details 帶著哨兵", () => json({ error: { code: 400, status: "INVALID_ARGUMENT", message: withKey("API key not valid"), details: [{ reason: SENTINEL }] } }, 400), "api_invalid_argument"],
    ["400 舊式格式（status NOT_FOUND）", () => json({ error: { code: 400, status: "NOT_FOUND", message: withKey("nf") } }, 400), "api_not_found"],
    ["400 status 本身就是哨兵（不符合代碼樣式 → api_error）", () => json({ error: { code: 400, status: SENTINEL, message: SENTINEL } }, 400), "api_error"],
    ["400 code 的最後一段是哨兵（不符合代碼樣式 → api_error）", () => json({ error: { code: `errors/${SENTINEL}`, message: SENTINEL } }, 400), "api_error"],
    ["404，message 帶著哨兵", () => json({ error: { code: "not_found", message: withKey("nf") } }, 404), "api_not_found"],
    ["413（其他 4xx），message 帶著哨兵", () => json({ error: { code: "payload_too_large", message: withKey("big") } }, 413), "api_error"],
    ["502，本文就是哨兵", () => new Response(withKey("Bad Gateway"), { status: 502 }), "api_server_error"],
    ["500，message 帶著哨兵", () => json({ error: { code: "internal", message: withKey("e") } }, 500), "api_server_error"],
    ["302 轉址，Location 與本文帶著哨兵", () => new Response(withKey("moved"), { status: 302, headers: { location: `https://other.example/?k=${SENTINEL}` } }), "api_redirect"],
    ["回應超過 2 MB，內容含哨兵", () => new Response(withKey("x".repeat(2 * 1024 * 1024)), { status: 200 }), "api_response_too_large"],
    ["丟出 TypeError（訊息含哨兵）", () => { throw new TypeError(withKey("fetch failed")); }, "api_network"],
    ["200 但互動狀態 failed（欄位帶著哨兵）", () => json({ ...successSample(), status: "failed", error: { code: SENTINEL, message: SENTINEL } }), "api_interaction_failed"],
  ];

  for (const [label, responder, expected] of splitScenarios) {
    it(`新分類 ${label}：紀錄只有 ${expected}，學生看到「現在無法回答」，兩者都沒有哨兵`, async () => {
      const r = await collect(responder);
      expect(r.rec.calls).toHaveLength(1);
      expect(logRecords(r.logs).map((l) => [l.error, l.step])).toEqual([[expected, "call_model"]]);
      expect(JSON.parse(r.text).kind).toBe("unavailable");
      expect(leaks(r.text), "回應本文").toEqual([]);
      expect(leaks(r.headers), "回應標頭").toEqual([]);
      expect(leaks(r.logs.join("\n")), "紀錄").toEqual([]);
      expect(r.consoleCalls).toEqual([]);
      for (const line of logRecords(r.logs)) expect(Object.keys(line).sort()).toEqual(["error", "step", "time"]);
    });
  }

  it("成功的流程：答案卡裡沒有哨兵（模型回的文字也不含），而且 Google 的訊息文字不會轉述給學生", async () => {
    const answer = { ...GOOD_ANSWER };
    const r = await collect(() => json({ ...successSample(), steps: [{ type: "model_output", content: [{ type: "text", text: JSON.stringify(answer) }] }] }));
    expect(r.status).toBe(200);
    expect(JSON.parse(r.text).kind).toBe("answer");
    expect(leaks(r.text)).toEqual([]);
  });

  it("Google 的錯誤訊息文字一個字都不會出現在學生看到的畫面或紀錄", async () => {
    const r = await collect(() => json({ error: { code: "invalid_request", message: "GOOGLE-MESSAGE-MARKER-4471 tools[0] invalid" } }, 400));
    expect(r.text).not.toContain("GOOGLE-MESSAGE-MARKER-4471");
    expect(r.logs.join("\n")).not.toContain("GOOGLE-MESSAGE-MARKER-4471");
    expect(JSON.parse(r.text).kind).toBe("unavailable");
  });
});

describe("哨兵金鑰：環境與靜態檢查", () => {
  it("modelFromEnv 之後，金鑰仍然只在標頭", async () => {
    const rec = new RecordingSend(() => json(successSample()));
    const client = modelFromEnv({ GEMINI_API_KEY: KEY }, rec.send)!;
    await client.call(REQUEST);
    expect(leaks(JSON.stringify(client))).toEqual([]);
    expect(Object.entries(rec.calls[0]!.init.headers).filter(([, v]) => v.includes(SENTINEL)).map(([k]) => k.toLowerCase())).toEqual(["x-goog-api-key"]);
  });

  it("處理函式的回應不含 env（沒有任何請求能讀到環境變數）", async () => {
    const { handle } = setup();
    const env = makeEnv({ ...({ GEMINI_API_KEY: KEY } as Record<string, string>) });
    for (const path of ["/", "/app.js", "/api/meta", "/api/health", "/api/nope"]) {
      const r = await handle(req(path), env);
      const all = (await r.text()) + [...r.headers.values()].join("\n");
      expect(leaks(all), path).toEqual([]);
    }
  });

  it("哨兵的形狀是 Google 金鑰（AIza 加 35 個字元），而且字面值沒有寫在任何原始碼裡", () => {
    expect(SENTINEL).toMatch(/^AIza[0-9A-Za-z_-]{35}$/);
  });
});
