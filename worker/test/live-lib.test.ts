// 階段 5 腳本的離線測試：只用假的 send，不碰網路；假文件庫用 tests/fixtures/library_ok；不碰 .dev.vars。
// 測試的對象是 scripts/live-lib.ts。live-check.ts（會碰網路與環境變數的進入點）不會被匯入。

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseInteractionResponse } from "../src/gemini-client";
import {
  FAKE_DOC_QUOTE,
  type ExitCode,
  type LiveDeps,
  type LiveInit,
  type LiveIO,
  TOKEN_BUDGET_PER_REQUEST,
  createReporter,
  deidentify,
  makeSafeWrite,
  redactText,
  runStep,
} from "../scripts/live-lib";
import { SENTINEL, json, successSample } from "./gemini-helpers";

const KEY = SENTINEL;
const FIXTURE_LIBRARY = path.resolve(fileURLToPath(new URL("../../tests/fixtures/library_ok/", import.meta.url)));

function readTree(dir: string, base = ""): { rel: string; bytes: Uint8Array }[] {
  const files: { rel: string; bytes: Uint8Array }[] = [];
  for (const e of readdirSync(path.join(dir, base), { withFileTypes: true })) {
    const rel = base === "" ? e.name : `${base}/${e.name}`;
    if (e.isDirectory()) files.push(...readTree(dir, rel));
    else files.push({ rel, bytes: new Uint8Array(readFileSync(path.join(dir, rel))) });
  }
  return files;
}

interface Call {
  url: string;
  init: LiveInit;
}

interface Harness {
  calls: Call[];
  output: string;
  writes: Map<string, string>;
  deps: LiveDeps;
  run: (step: string | undefined) => Promise<ExitCode>;
}

type Responder = (call: Call, index: number) => Response | Promise<Response>;

function harness(responder: Responder, options: { env?: Record<string, string | undefined>; yes?: boolean } = {}): Harness {
  const h = { calls: [] as Call[], output: "", writes: new Map<string, string>() } as Harness;
  const io: LiveIO = {
    write: (rel, text) => void h.writes.set(rel, text),
    readFixtureLibrary: () => readTree(FIXTURE_LIBRARY),
  };
  h.deps = {
    env: "env" in options ? options.env! : { GEMINI_API_KEY: KEY },
    send: async (url, init) => {
      const call = { url, init };
      h.calls.push(call);
      return responder(call, h.calls.length - 1);
    },
    io,
    out: (text) => void (h.output += text),
    yes: options.yes ?? false,
  };
  h.run = (step) => runStep(step, h.deps);
  return h;
}

/** 哨兵整串與其中任何連續 12 個字元。 */
const FRAGMENTS = [KEY, ...Array.from({ length: KEY.length - 11 }, (_, i) => KEY.slice(i, i + 12))];
const leaks = (text: string) => FRAGMENTS.filter((f) => text.includes(f));

const GOOGLE = "https://generativelanguage.googleapis.com/v1beta";
const answerText = JSON.stringify({
  status: "answered",
  answer: "請在口試日前 14 日內備妥文件。",
  next_steps: [{ text: "備妥口試申請表與論文初稿", cite: [0] }],
  forms: [{ text: "口試申請表", cite: [0] }],
  deadlines: [{ text: "口試日前 14 日", term: null, cite: [0] }],
  contacts: [],
  citations: [{ doc_id: "live-fake-sop", version_date: "2025-09-01", quote: FAKE_DOC_QUOTE }],
});
const interaction = (text = answerText) => ({
  ...successSample(),
  id: "v1_real_looking_interaction_id_12345",
  created: "2026-11-16T10:00:00Z",
  steps: [
    { type: "thought", signature: "c2lnbmF0dXJlLWJsb2ItMTIzNDU2", summary: [{ type: "text", text: "思考摘要" }] },
    { type: "model_output", content: [{ type: "text", text }] },
  ],
  usage: { total_input_tokens: 812, total_output_tokens: 210, total_thought_tokens: 64, total_tokens: 1086 },
});

// ---- Reporter ----

describe("Reporter：只印得出安全的值", () => {
  const lines: string[] = [];
  const r = createReporter((t) => void lines.push(t), KEY);

  it("數字、布林、null、像代號的短字串、它們的陣列 → 印出", () => {
    expect([r.safe(200), r.safe(0.5), r.safe(true), r.safe(null), r.safe(undefined), r.safe("ok"), r.safe("rate_limit_exceeded"), r.safe(["a", "b", 3])]).toEqual([
      "200", "0.5", "true", "null", "null", "ok", "rate_limit_exceeded", "a,b,3",
    ]);
  });

  it("其他一律印成「已隱藏」：有空白或中文的訊息、太長、含符號、物件、NaN、以 AIza 開頭、含金鑰", () => {
    const hidden = [
      "API key not valid. Please pass a valid API key.", "金鑰無效", "x".repeat(41), "a-b", "a.b", "", "1abc", { a: 1 }, Number.NaN, Infinity,
      "AIzaSomething", "aizaLowercase", "key=" + KEY, KEY,
    ];
    for (const v of hidden) expect(r.safe(v), String(v).slice(0, 12)).toBe("已隱藏");
  });

  it("金鑰是純英數時也不會當成代號印出（即使長度合格）", () => {
    const plain = createReporter(() => undefined, "Qwerty1234567890");
    expect(plain.safe("Qwerty1234567890")).toBe("已隱藏");
    expect(plain.safe("xQwerty1234567890x")).toBe("已隱藏");
  });

  it("標籤只能是固定清單", () => {
    expect(() => r.report("任意文字" as never)).toThrow();
    r.report("步驟 1", { http: 200 });
    expect(lines.at(-1)).toBe("[步驟 1] http=200\n");
  });

  it("欄位名稱是程式裡寫死的；欄位值就算帶著金鑰也印不出來", () => {
    r.report("失敗", { reason: "x" + KEY, message: "denied " + KEY });
    expect(leaks(lines.join(""))).toEqual([]);
    expect(lines.at(-1)).toContain("reason=已隱藏");
  });
});

// ---- 去識別與寫檔 ----

describe("去識別與安全寫檔", () => {
  it("redactText：金鑰整串與 AIza 樣式都換掉", () => {
    const out = redactText(`a ${KEY} b AIza${"x".repeat(20)} c`, KEY);
    expect(out).toBe("a [REDACTED] b [REDACTED] c");
  });

  it("deidentify：保留結構、型別、列舉值、用量數字、text；id／signature／message 換成字數", () => {
    const clean = deidentify(interaction(), "", KEY) as Record<string, any>;
    expect(clean.status).toBe("completed");
    expect(clean.object).toBe("interaction");
    expect(clean.id).toMatch(/^<string:\d+>$/);
    expect(clean.created).toMatch(/^<string:\d+>$/);
    expect(clean.steps[0].type).toBe("thought");
    expect(clean.steps[0].signature).toMatch(/^<string:\d+>$/);
    expect(clean.steps[1].content[0].text).toBe(answerText);
    expect(clean.usage.total_input_tokens).toBe(812);
    expect(JSON.stringify(clean)).not.toContain("v1_real_looking_interaction_id_12345");
  });

  it("deidentify：時間類數字歸零；錯誤本文的 message 換掉、code 與 status 保留", () => {
    const clean = deidentify({ error: { code: "invalid_request", status: "INVALID_ARGUMENT", message: "原因 " + KEY }, created_seconds: 1763280000 }, "", KEY) as any;
    expect(clean.error.code).toBe("invalid_request");
    expect(clean.error.status).toBe("INVALID_ARGUMENT");
    expect(clean.error.message).toMatch(/^<string:\d+>$/);
    expect(clean.created_seconds).toBe(0);
    expect(JSON.stringify(clean)).not.toContain(KEY);
  });

  it("去識別之後的樣本，仍然能被正式的 parseInteractionResponse 解析", () => {
    const clean = deidentify(interaction(), "", KEY);
    const parsed = parseInteractionResponse(clean);
    expect(parsed.kind).toBe("ok");
    expect(parsed.kind === "ok" && parsed.usage).toEqual({ input_tokens: 812, output_tokens: 210, thought_tokens: 64 });
  });

  it("safeWrite：只允許 raw/ 與 clean/ 底下的 .json；路徑穿越、其他資料夾、其他副檔名都拒絕", () => {
    const written: string[] = [];
    const write = makeSafeWrite({ write: (rel) => void written.push(rel), readFixtureLibrary: () => [] }, KEY);
    for (const ok of ["raw/step3-response.json", "clean/step3-interaction.json", "clean/a.b-c_d.json"]) write(ok, "{}");
    for (const bad of ["../x.json", "raw/../../x.json", "raw/a.txt", "other/a.json", "/raw/a.json", "raw/sub/a.json", "raw/.json", "clean\\a.json", "raw/a.json\u0000.txt"]) {
      expect(() => write(bad, "{}"), bad).toThrow();
    }
    expect(written).toEqual(["raw/step3-response.json", "clean/step3-interaction.json", "clean/a.b-c_d.json"]);
  });

  it("safeWrite：寫出去的內容一定不含金鑰", () => {
    const content: string[] = [];
    const write = makeSafeWrite({ write: (_r, t) => void content.push(t), readFixtureLibrary: () => [] }, KEY);
    write("raw/a.json", `{"x":"${KEY}","y":"AIza${"z".repeat(30)}"}`);
    expect(leaks(content[0]!)).toEqual([]);
    expect(content[0]).toContain("[REDACTED]");
  });
});

// ---- 沒有金鑰、不認得的步驟 ----

describe("沒有金鑰或步驟不對：一個請求都不送", () => {
  it("沒有金鑰 → state=missing，結束碼 2", async () => {
    for (const env of [{}, { GEMINI_API_KEY: "" }, { GEMINI_API_KEY: void 0 }]) {
      const h = harness(() => json({}), { env });
      expect(await h.run("step1")).toBe(2);
      expect(h.calls).toEqual([]);
      expect(h.output).toBe("[金鑰] state=missing\n");
    }
  });

  it("金鑰格式不合格（空白、換行、中文、太長）→ state=bad_format，而且輸出沒有任何金鑰片段", async () => {
    for (const bad of ["has space", "line\nbreak", "金鑰", "x".repeat(201), " AIzaPadded"]) {
      const h = harness(() => json({}), { env: { GEMINI_API_KEY: bad } });
      expect(await h.run("step2")).toBe(2);
      expect(h.calls).toEqual([]);
      expect(h.output).toBe("[金鑰] state=bad_format\n");
    }
  });

  it("不認得的步驟或沒給步驟 → 印用法，結束碼 2，不送請求", async () => {
    for (const step of [undefined, "", "step6", "step3b", "STEP1", "all"]) {
      const h = harness(() => json({}));
      expect(await h.run(step)).toBe(2);
      expect(h.calls).toEqual([]);
      expect(h.output).toContain("[用法]");
    }
  });
});

// ---- 步驟 1 ----

describe("步驟 1：驗證金鑰與網路（不生成）", () => {
  const modelInfo = { name: "models/gemini-3.5-flash-lite", inputTokenLimit: 1048576, outputTokenLimit: 65536, supportedGenerationMethods: ["generateContent", "countTokens"] };

  it("成功：只送 1 次 GET 到 models/<模型>，印狀態碼與兩個上限", async () => {
    const h = harness(() => json(modelInfo));
    expect(await h.run("step1")).toBe(0);
    expect(h.calls).toHaveLength(1);
    const call = h.calls[0]!;
    expect(call.url).toBe(`${GOOGLE}/models/gemini-3.5-flash-lite`);
    expect(call.init.method).toBe("GET");
    expect(call.init.body).toBeUndefined();
    expect(call.init.redirect).toBe("error");
    expect(h.output).toContain("[計畫] step=1 requests=1 fallback_requests=1 counted_in_daily_quota=unknown generates=false");
    expect(h.output).toContain("[步驟 1] result=ok http=200 input_token_limit=1048576 output_token_limit=65536 name_matches=true methods_count=2 has_generateContent=true has_countTokens=true");
  });

  it("金鑰只在 x-goog-api-key 標頭，不在網址", async () => {
    const h = harness(() => json(modelInfo));
    await h.run("step1");
    const call = h.calls[0]!;
    expect(call.url).not.toContain(KEY);
    expect(Object.entries(call.init.headers).filter(([, v]) => v.includes(KEY)).map(([k]) => k)).toEqual(["x-goog-api-key"]);
  });

  it("GEMINI_MODEL 合格就用它；不合格就用預設", async () => {
    const good = harness(() => json(modelInfo), { env: { GEMINI_API_KEY: KEY, GEMINI_MODEL: " gemini-3.6-flash " } });
    await good.run("step1");
    expect(good.calls[0]!.url).toBe(`${GOOGLE}/models/gemini-3.6-flash`);
    const bad = harness(() => json(modelInfo), { env: { GEMINI_API_KEY: KEY, GEMINI_MODEL: "gpt-5/../x" } });
    await bad.run("step1");
    expect(bad.calls[0]!.url).toBe(`${GOOGLE}/models/gemini-3.5-flash-lite`);
  });

  it("404：再試 1 次列表端點（仍然是 GET、不生成）", async () => {
    const h = harness((_c, i) => (i === 0 ? json({ error: { code: "not_found", message: "x" } }, 404) : json({ models: [{ name: "models/a" }] })));
    expect(await h.run("step1")).toBe(0);
    expect(h.calls.map((c) => c.url)).toEqual([`${GOOGLE}/models/gemini-3.5-flash-lite`, `${GOOGLE}/models?pageSize=1`]);
    expect(h.calls.every((c) => c.init.method === "GET")).toBe(true);
    expect(h.output).toContain("[步驟 1] result=not_found http=404 mapped=api_not_found google_code=not_found"); // 預期值變更：改前 mapped=api_error
    expect(h.output).toContain("[步驟 1 備援] result=ok http=200 models_returned=1");
  });

  it("404 而且列表也失敗 → 結束碼 1，總共 2 次請求", async () => {
    const h = harness(() => json({ error: { code: "not_found" } }, 404));
    expect(await h.run("step1")).toBe(1);
    expect(h.calls).toHaveLength(2);
    expect(h.output).toContain("[步驟 1 備援] result=failed");
  });

  // 預期值變更：「金鑰無效 400」改前 mapped=api_error、改後 api_invalid_argument（舊式格式讀 error.status）；「500」改前 api_error、改後 api_server_error
  const failures: [string, Responder, string][] = [
    ["金鑰無效 400", () => json({ error: { code: 400, status: "INVALID_ARGUMENT", message: "API key not valid" } }, 400), "http=400 mapped=api_invalid_argument google_code=400 google_status=invalid_argument"],
    ["金鑰無效 403", () => json({ error: { code: "permission_denied", message: "x" } }, 403), "http=403 mapped=api_auth google_code=permission_denied"],
    ["401", () => json({ error: { code: "unauthenticated" } }, 401), "http=401 mapped=api_auth google_code=unauthenticated"],
    ["429 速率", () => json({ error: { code: "rate_limit_exceeded" } }, 429), "http=429 mapped=api_rate_limited google_code=rate_limit_exceeded"],
    ["429 每日額度", () => json({ error: { code: "quota_exceeded" } }, 429), "http=429 mapped=api_quota_exceeded google_code=quota_exceeded"],
    ["500", () => new Response("Internal", { status: 500 }), "http=500 mapped=api_server_error google_code=null"],
    ["503", () => json({ error: { code: "service_unavailable", message: "x" } }, 503), "http=503 mapped=api_overloaded google_code=service_unavailable"],
    ["網路被擋", () => { throw new TypeError("fetch failed"); }, "network=network_error"],
    ["逾時", () => { const e = new Error("t"); e.name = "TimeoutError"; throw e; }, "network=timeout"],
  ];
  for (const [label, responder, expected] of failures) {
    it(`${label} → 結束碼 1，只印 ${expected}`, async () => {
      const h = harness(responder);
      expect(await h.run("step1")).toBe(1);
      expect(h.calls).toHaveLength(1);
      expect(h.output).toContain(`[步驟 1] result=failed ${expected}`);
    });
  }

  it("Google 的錯誤訊息文字（含哨兵）一個字都不會印出來", async () => {
    const h = harness(() => json({ error: { code: "invalid_request", message: `API key not valid: ${KEY} GOOGLE-MARKER-77` } }, 400));
    await h.run("step1");
    expect(h.output).not.toContain("GOOGLE-MARKER-77");
    expect(leaks(h.output)).toEqual([]);
  });
});

// ---- 步驟 2 ----

describe("步驟 2：countTokens（假文件庫，不生成）", () => {
  const counter = (perChar = 0.5): Responder => (call) => {
    const text = JSON.parse(call.init.body!).contents[0].parts[0].text as string;
    return json({ totalTokens: Math.ceil(Array.from(text).length * perChar) });
  };

  it("每個情境 1 次 countTokens，加規則文字 1 次，最多 6 次；全部是 POST，格式是 contents", async () => {
    const h = harness(counter());
    expect(await h.run("step2")).toBe(0);
    expect(h.calls.length).toBeGreaterThanOrEqual(2);
    expect(h.calls.length).toBeLessThanOrEqual(6);
    for (const c of h.calls) {
      expect(c.url).toBe(`${GOOGLE}/models/gemini-3.5-flash-lite:countTokens`);
      expect(c.init.method).toBe("POST");
      expect(Object.keys(JSON.parse(c.init.body!))).toEqual(["contents"]);
      expect(c.init.redirect).toBe("error");
    }
    expect(h.output).toContain(`requests=${h.calls.length}`);
    expect(h.output).toContain(`token_budget=${TOKEN_BUDGET_PER_REQUEST}`);
  });

  it("預算是 250K ÷ 8 = 31,250", () => {
    expect(TOKEN_BUDGET_PER_REQUEST).toBe(31_250);
  });

  it("送去量的文字是正式程式組出來的 prompt（含規則文字、區塊標記與只有公開的假文件）", async () => {
    const h = harness(counter());
    await h.run("step2");
    const texts = h.calls.map((c) => JSON.parse(c.init.body!).contents[0].parts[0].text as string);
    expect(texts[0]).toContain("<documents>");
    expect(texts[0]).toContain("<student_question>");
    expect(texts.join("\n")).not.toContain("internal-notes"); // 不公開的假文件不進 prompt
  });

  it("印出每個情境的字數、token、占預算百分比，以及總結", async () => {
    const h = harness(counter(1));
    await h.run("step2");
    const caseLines = h.output.split("\n").filter((l) => l.startsWith("[步驟 2] "));
    expect(caseLines.length).toBe(h.calls.length - 1);
    for (const line of caseLines) expect(line).toMatch(/case=\d+ has_stage=(true|false) docs=\d+ doc_chars=\d+ prompt_chars=\d+ tokens=\d+ tokens_per_1000_chars=\d+ budget_percent=\d+/);
    expect(h.output).toMatch(/\[步驟 2 規則文字\] chars=\d+ tokens=\d+/);
    expect(h.output).toMatch(/\[步驟 2 總結\] max_tokens=\d+ token_budget=31250 within_budget=true note=approximation_contents_format/);
  });

  it("超過預算時 within_budget=false（只回報，不自行調整）", async () => {
    const h = harness(() => json({ totalTokens: 40_000 }));
    expect(await h.run("step2")).toBe(0);
    expect(h.output).toContain("within_budget=false");
    expect(h.output).toContain("budget_percent=128");
  });

  it("第一次失敗就停止，不再送後面的請求", async () => {
    const h = harness(() => json({ error: { code: "invalid_request", message: "x" } }, 400));
    expect(await h.run("step2")).toBe(1);
    expect(h.calls).toHaveLength(1);
    expect(h.output).toContain("[步驟 2] case=0 result=failed http=400 mapped=api_invalid_argument google_code=invalid_request"); // 預期值變更：改前 mapped=api_error
  });

  it("回應沒有 totalTokens → 當作失敗並停止", async () => {
    const h = harness(() => json({ something: 1 }));
    expect(await h.run("step2")).toBe(1);
    expect(h.calls).toHaveLength(1);
  });

  it("也接受 total_tokens 的寫法", async () => {
    const h = harness(() => json({ total_tokens: 123 }));
    expect(await h.run("step2")).toBe(0);
    expect(h.output).toContain("tokens=123");
  });

  it("假文件庫有問題或讀不到文件 → 失敗，一個請求都不送", async () => {
    const h = harness(() => json({}));
    h.deps.io.readFixtureLibrary = () => [];
    expect(await h.run("step2")).toBe(1);
    expect(h.calls).toEqual([]);
    expect(h.output).toContain("reason=fixture_library_invalid");
  });
});

// ---- 步驟 3 ----

describe("步驟 3：最小真實呼叫", () => {
  it("沒有 --yes：印計畫，一個請求都不送，結束碼 2", async () => {
    const h = harness(() => json(interaction()));
    expect(await h.run("step3")).toBe(2);
    expect(h.calls).toEqual([]);
    expect(h.writes.size).toBe(0);
    expect(h.output).toContain("[計畫] step=3 requests=1 generation_requests=1 counted_in_daily_quota=true max_output_tokens=4096");
    expect(h.output).toContain("reason=need_yes_flag");
  });

  it("有 --yes：只送 1 次，端點與標頭與正式程式相同，金鑰只在標頭", async () => {
    const h = harness(() => json(interaction()), { yes: true });
    expect(await h.run("step3")).toBe(0);
    expect(h.calls).toHaveLength(1);
    const call = h.calls[0]!;
    expect(call.url).toBe(`${GOOGLE}/interactions`);
    expect(call.init.method).toBe("POST");
    expect(Object.keys(call.init.headers).sort()).toEqual(["Api-Revision", "Content-Type", "x-goog-api-key"]);
    expect(Object.entries(call.init.headers).filter(([, v]) => v.includes(KEY)).map(([k]) => k)).toEqual(["x-goog-api-key"]);
    const body = JSON.parse(call.init.body!);
    expect(Object.keys(body).sort()).toEqual(["generation_config", "input", "model", "response_format", "store", "system_instruction"]);
    expect(body.store).toBe(false);
    expect(body.input).toContain("口試申請表要在什麼時候送出？");
    expect(body.input).toContain("live-fake-sop");
    expect(call.url + call.init.body).not.toContain(KEY);
  });

  it("成功：寫出 3 個樣本檔（原始請求、原始回應、去識別後的回應），並印出用量與檢查結果", async () => {
    const h = harness(() => json(interaction()), { yes: true });
    await h.run("step3");
    expect([...h.writes.keys()].sort()).toEqual(["clean/step3-interaction.json", "raw/step3-request.json", "raw/step3-response.json"]);
    expect(h.output).toContain("[樣本] saved_clean=true kind=interaction http=200");
    expect(h.output).toContain("[步驟 3 回應] result=ok input_tokens=812 output_tokens=210 thought_tokens=64 input_tokens_per_1000_chars=");
    expect(h.output).toContain("[步驟 3 檢查] schema_ok=true answer_status=answered citations=1 verify_ok=true");
  });

  it("原始回應檔保留回應內容與狀態碼；去識別檔沒有真實的 id 與 signature，而且能被 parseInteractionResponse 解析", async () => {
    const h = harness(() => json(interaction()), { yes: true });
    await h.run("step3");
    const raw = JSON.parse(h.writes.get("raw/step3-response.json")!);
    expect(raw.http_status).toBe(200);
    expect(raw.body.id).toBe("v1_real_looking_interaction_id_12345");
    const cleanText = h.writes.get("clean/step3-interaction.json")!;
    expect(cleanText).not.toContain("v1_real_looking_interaction_id_12345");
    expect(cleanText).not.toContain("c2lnbmF0dXJlLWJsb2ItMTIzNDU2");
    expect(parseInteractionResponse(JSON.parse(cleanText)).kind).toBe("ok");
  });

  it("引用的片段是編的 → 出處驗證沒過，結束碼 1", async () => {
    const fake = JSON.stringify({ ...JSON.parse(answerText), citations: [{ doc_id: "live-fake-sop", version_date: "2025-09-01", quote: "這句話文件裡根本沒有出現過喔，是編出來的" }] });
    const h = harness(() => json(interaction(fake)), { yes: true });
    expect(await h.run("step3")).toBe(1);
    expect(h.output).toContain("schema_ok=true answer_status=answered citations=1 verify_ok=false");
  });

  it("模型的文字不是合法格式 → schema_ok=false，結束碼 1", async () => {
    const h = harness(() => json(interaction("這不是 JSON")), { yes: true });
    expect(await h.run("step3")).toBe(1);
    expect(h.output).toContain("schema_ok=false");
  });

  it("400 錯誤：寫出原始與去識別的錯誤樣本；錯誤訊息（含哨兵）不外洩，message 被換掉", async () => {
    const body = { error: { code: "invalid_request", status: "INVALID_ARGUMENT", message: `bad field GOOGLE-MARKER-9 ${KEY}` } };
    const h = harness(() => json(body, 400), { yes: true });
    expect(await h.run("step3")).toBe(1);
    expect([...h.writes.keys()].sort()).toEqual(["clean/step3-error.json", "raw/step3-request.json", "raw/step3-response.json"]);
    expect(h.output).toContain("[樣本] saved_clean=true kind=error http=400");
    expect(h.output).toContain("[步驟 3] result=failed code=api_invalid_argument"); // 預期值變更：改前 code=api_error
    const clean = JSON.parse(h.writes.get("clean/step3-error.json")!);
    expect(clean.error.code).toBe("invalid_request");
    expect(clean.error.message).toMatch(/^<string:\d+>$/);
    expect(h.output).not.toContain("GOOGLE-MARKER-9");
    expect(h.writes.get("clean/step3-error.json")).not.toContain("GOOGLE-MARKER-9");
  });

  it("本文不是 JSON：只存原始檔，不產生去識別檔", async () => {
    const h = harness(() => new Response("<html>Bad Gateway</html>", { status: 502 }), { yes: true });
    expect(await h.run("step3")).toBe(1);
    expect(h.writes.has("clean/step3-error.json")).toBe(false);
    expect(h.writes.has("clean/step3-interaction.json")).toBe(false);
    expect(h.output).toContain("saved_clean=false reason=body_not_json http=502");
  });

  it("網路例外：不寫樣本檔，印 api_network 代號（改前 api_error），沒有例外訊息", async () => {
    const h = harness(() => { throw new TypeError(`fetch failed ${KEY}`); }, { yes: true });
    expect(await h.run("step3")).toBe(1);
    expect(h.output).toContain("reason=no_response");
    expect(h.output).toContain("code=api_network");
    expect(leaks(h.output)).toEqual([]);
  });

  it("429 每日額度 → 印 api_quota_exceeded", async () => {
    const h = harness(() => json({ error: { code: "quota_exceeded" } }, 429), { yes: true });
    await h.run("step3");
    expect(h.output).toContain("code=api_quota_exceeded");
  });

  it("沒有重試：失敗後仍然只送出 1 次", async () => {
    for (const status of [429, 500, 503]) {
      const h = harness(() => json({ error: { code: "x" } }, status), { yes: true });
      await h.run("step3");
      expect(h.calls, String(status)).toHaveLength(1);
    }
  });
});

// ---- 哨兵掃描：所有輸出與所有寫出的檔案 ----

describe("哨兵金鑰：輸出與寫出的檔案都找不到金鑰", () => {
  const withKey = (m: string) => `${m} ${KEY}`;
  const scenarios: [string, string, Responder][] = [
    ["step1 成功", "step1", () => json({ name: withKey("models/x"), inputTokenLimit: 1 })],
    ["step1 400", "step1", () => json({ error: { code: "invalid_request", message: withKey("bad") } }, 400)],
    ["step1 403", "step1", () => json({ error: { code: "permission_denied", message: withKey("no") } }, 403)],
    ["step1 例外", "step1", () => { throw new Error(withKey("boom")); }],
    ["step1 回應本文是金鑰", "step1", () => new Response(KEY, { status: 500 })],
    ["step2 成功", "step2", () => json({ totalTokens: 10, echo: KEY })],
    ["step2 429", "step2", () => json({ error: { code: "quota_exceeded", message: withKey("q") } }, 429)],
    ["step2 例外", "step2", () => { throw new Error(withKey("boom")); }],
    ["step3 成功（回應文字含金鑰）", "step3", () => json(interaction(withKey(answerText)))],
    ["step3 id 與 signature 含金鑰", "step3", () => json({ ...interaction(), id: KEY, steps: [{ type: "thought", signature: KEY }, ...interaction().steps] })],
    ["step3 400（message 含金鑰）", "step3", () => json({ error: { code: "safety", message: withKey("blocked") } }, 400)],
    ["step3 回應本文是金鑰", "step3", () => new Response(withKey("oops"), { status: 500 })],
    ["step3 例外", "step3", () => { throw new Error(withKey("boom")); }],
  ];
  for (const [label, step, responder] of scenarios) {
    it(`${label}`, async () => {
      const h = harness(responder, { yes: true });
      await h.run(step);
      expect(leaks(h.output), "輸出").toEqual([]);
      for (const [rel, text] of h.writes) expect(leaks(text), rel).toEqual([]);
      // 金鑰只可能出現在送出的標頭
      for (const c of h.calls) {
        expect(leaks(c.url)).toEqual([]);
        expect(leaks(c.init.body ?? "")).toEqual([]);
      }
    });
  }
});
