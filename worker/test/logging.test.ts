// 紀錄只有時間、固定的錯誤代號、固定的步驟。跑過各種會出錯的情境，確認：
// 1. 每一行都是 {time, error, step}，值都在固定列舉裡；
// 2. 學生的問題、信箱、IP、Host／Origin 的值、token、文件標題、回答、引用片段、例外訊息，一個字都不會出現；
// 3. 處理函式從不直接呼叫 console（紀錄一律經由注入的輸出）。

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ERROR_TYPES, STEPS } from "../src/applog";
import {
  GOOD_ANSWER,
  RecordingModel,
  ask,
  limiter,
  makeEnv,
  okOutcome,
  req,
  setup,
} from "./handler-helpers";

const WORKER = fileURLToPath(new URL("..", import.meta.url));

const SECRETS = [
  "Q-MARKER-731",
  "B09123456",
  "NUM-MARKER-4482",
  "STAGE-MARKER-XYZ",
  "evil-host-marker.example",
  "evil-origin-marker.example",
  "203.0.113.9",
  "ANSWER-MARKER-55",
  "QUOTE-MARKER-66",
  "EXC-MARKER-C:/Users/secret",
  "secret-internal-detail",
  "teacher@example.test",
  "x@evil.test", // 個資檢查情境用的假信箱
  "4111 1111 1111 1111", // 個資檢查情境用的測試卡號
  "口試辦理流程", // 文件標題
  "oral-exam", // 文件 id
];

afterEach(() => vi.restoreAllMocks());

describe("紀錄隱私", () => {
  async function scenarios() {
    const logs: string[] = [];
    const consoleCalls: string[] = [];
    for (const name of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, name).mockImplementation((...args: unknown[]) => void consoleCalls.push(`${name}: ${args.join(" ")}`));
    }

    const run = async (opts: Parameters<typeof setup>[0], request: Request, env = makeEnv()) => {
      const s = setup(opts);
      await s.handle(request, env);
      logs.push(...s.logs);
    };
    // 問題文字只放標記字串：不能含任何會被個資檢查擋下的格式（否則請求在送出前就被擋，後面的情境都驗證不到）
    const q = "Q-MARKER-731 我的標記字串是 NUM-MARKER-4482";
    const ip = { "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "203.0.113.9" };

    // 守門
    await run({}, req("/api/meta", { host: "evil-host-marker.example", headers: ip }));
    await run({}, req("/api/meta", { origin: "http://evil-origin-marker.example", headers: ip }));
    // 輸入
    await run({}, ask(q, "STAGE-MARKER-XYZ", { headers: ip }));
    await run({}, req("/api/ask", { method: "POST", body: q + " 不是 JSON" }));
    // 個資檢查（送出前）：信箱 → 回確認卡（personal_data_confirm_needed）；確認後放行（personal_data_confirmed）；卡號 → 一律擋下（personal_data_blocked）
    await run({}, ask("Q-MARKER-731 我的信箱是 x@evil.test", "口試前", { headers: ip }));
    await run({}, req("/api/ask", { method: "POST", body: JSON.stringify({ question: "Q-MARKER-731 我的信箱是 x@evil.test", stage: "口試前", confirm_personal_data: true }), headers: ip }));
    await run({}, ask("Q-MARKER-731 卡號 4111 1111 1111 1111", "口試前", { headers: ip }));
    // 次數限制
    await run({}, ask(q), makeEnv({ USER_LIMITER: limiter([false]) }));
    await run({}, ask(q), makeEnv({ GLOBAL_LIMITER: limiter(["throw"]) }));
    // 模型
    for (const code of ["timeout", "api_auth", "api_rate_limited", "api_quota_exceeded", "api_error", "api_failed_precondition", "api_invalid_argument", "api_not_found", "api_server_error", "api_network", "api_redirect", "api_response_too_large", "api_overloaded", "safety_blocked"] as const) {
      await run({ model: new RecordingModel({ kind: "error", code }) }, ask(q));
    }
    await run({ model: new RecordingModel({ kind: "failed" }) }, ask(q));
    await run({ model: new RecordingModel(okOutcome("ANSWER-MARKER-55 這不是 JSON")) }, ask(q));
    await run(
      { model: new RecordingModel(okOutcome({ ...GOOD_ANSWER, answer: "ANSWER-MARKER-55", citations: [{ ...GOOD_ANSWER.citations[0]!, quote: "QUOTE-MARKER-66 編的片段內容" }] })) },
      ask(q),
    );
    await run(
      { model: new RecordingModel(() => { throw new Error("EXC-MARKER-C:/Users/secret secret-internal-detail"); }) },
      ask(q),
    );
    await run(
      { model: new RecordingModel(okOutcome({ ...GOOD_ANSWER, deadlines: [{ text: "ANSWER-MARKER-55", term: "口試申請 Q-MARKER-731", cite: [0] }] })) },
      ask(q),
    );
    await run({ model: null }, ask(q));
    await run({ deps: { library: { docs: [], skipped_private: 0 } } }, ask(q));
    // 例外
    const boom = makeEnv();
    boom.ASSETS.fetch = async () => { throw new Error("EXC-MARKER-C:/Users/secret"); };
    await run({}, req("/"), boom);
    // 成功的請求
    await run({}, ask(q));
    return { logs, consoleCalls };
  }

  it("每一行都只有 time、error、step 三個欄位，error 與 step 都是固定列舉", async () => {
    const { logs } = await scenarios();
    expect(logs.length).toBeGreaterThan(15);
    for (const line of logs) {
      const parsed = JSON.parse(line);
      expect(Object.keys(parsed).sort(), line).toEqual(["error", "step", "time"]);
      expect(ERROR_TYPES as readonly string[], line).toContain(parsed.error);
      expect(STEPS as readonly string[], line).toContain(parsed.step);
      expect(parsed.time).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+00:00$/);
    }
  });

  it("紀錄裡找不到任何敏感內容", async () => {
    const { logs } = await scenarios();
    const everything = logs.join("\n");
    for (const secret of SECRETS) expect(everything, secret).not.toContain(secret);
  });

  it("各種情境確實都有留下對應的代號（掃描不是空轉）", async () => {
    const { logs } = await scenarios();
    const seen = new Set(logs.map((l) => JSON.parse(l).error));
    for (const code of [
      "bad_origin", "rate_limited", "internal_error", "timeout", "api_auth", "api_rate_limited", "api_quota_exceeded",
      "api_error", "api_failed_precondition", "api_invalid_argument", "api_not_found", "api_server_error", "api_network", "api_redirect", "api_response_too_large", "api_interaction_failed", "api_overloaded", "personal_data_blocked", "personal_data_confirm_needed", "personal_data_confirmed", "safety_blocked", "bad_format", "verify_failed", "config_missing", "library_empty", "term_not_a_semester",
    ]) {
      expect(seen.has(code), code).toBe(true);
    }
  });

  it("處理函式從不直接呼叫 console", async () => {
    const { consoleCalls } = await scenarios();
    expect(consoleCalls).toEqual([]);
  });

  it("原始碼裡只有 index.ts 的紀錄輸出呼叫 console；而且沒有 console.error(e) 這類印例外的寫法", () => {
    const srcDir = path.join(WORKER, "src");
    const files = readdirSync(srcDir).filter((f) => f.endsWith(".ts"));
    const withConsole = files.filter((f) => /\bconsole\./.test(readFileSync(path.join(srcDir, f), "utf-8").replace(/^\s*(\/\/|\/\*|\*).*$/gm, "")));
    expect(withConsole).toEqual(["index.ts"]);
    expect(readFileSync(path.join(srcDir, "index.ts"), "utf-8")).toMatch(/logSink:\s*\(line\)\s*=>\s*console\.log\(line\)/);
  });

  it("所有 catch 都沒有把例外物件傳出去或記下來", () => {
    const srcDir = path.join(WORKER, "src");
    for (const f of readdirSync(srcDir).filter((x) => x.endsWith(".ts"))) {
      const text = readFileSync(path.join(srcDir, f), "utf-8");
      expect(/catch\s*\(\s*\w+\s*\)\s*\{[^}]*(console|log\.record\([^)]*\b(e|err|error)\b|\.message|\.stack)/.test(text), f).toBe(false);
    }
  });
});
