// 腳本結束時不能遺留東西：沒有還沒清除的計時器、沒有沒讀完也沒取消的回應本文，結束碼正確。
// 這是為了避免 Windows 上 Node 結束時的 libuv 斷言（process.exit() 時還有連線或計時器沒關）。
// 只用假的 send 與會記帳的計時器；不碰網路、不讀金鑰檔；不匯入 live-check.ts。

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { type ExitCode, FAKE_DOC_QUOTE, type LiveDeps, type LiveInit, type Timers, createSignalScope, runStep } from "../scripts/live-lib";
import { SENTINEL, successSample } from "./gemini-helpers";

// 短別名：no-secrets 的掃描只看「GEMINI_API_KEY: 後面有 8 個以上字元」，分不出這是執行時拼出的假金鑰變數。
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

/** 會記帳的計時器：誰設定、誰清除、現在還剩幾個沒清。除非測試主動 fire，否則從不觸發。 */
class LedgerTimers implements Timers {
  next = 1;
  active = new Map<number, () => void>();
  setCount = 0;
  setTimeout(callback: () => void): unknown {
    this.setCount++;
    const id = this.next++;
    this.active.set(id, callback);
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.active.delete(handle as number);
  }
  /** 讓還沒清除的計時器「時間到」：和真的計時器一樣，觸發後就不再存在。 */
  fire(): void {
    const pending = [...this.active.entries()];
    this.active.clear();
    for (const [, callback] of pending) callback();
  }
}

/** 記錄「是否已經結束」的回應本文：讀完、被取消、或出錯，都算已結束。 */
class TrackedBodies {
  streams: { settled: boolean }[] = [];
  pulls = 0;
  response(init: { status?: number; chunks?: Uint8Array[]; failAfter?: number }): Response {
    const state = { settled: false };
    this.streams.push(state);
    const chunks = [...(init.chunks ?? [])];
    let sent = 0;
    const self = this;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        self.pulls++;
        if (init.failAfter !== undefined && sent >= init.failAfter) {
          state.settled = true;
          controller.error(new Error("中途斷線"));
          return;
        }
        const chunk = chunks.shift();
        if (chunk === undefined) {
          state.settled = true;
          controller.close();
          return;
        }
        sent++;
        controller.enqueue(chunk);
      },
      cancel() {
        state.settled = true;
      },
    });
    return new Response(body, { status: init.status ?? 200 });
  }
  json(value: unknown, status = 200): Response {
    return this.response({ status, chunks: [new TextEncoder().encode(JSON.stringify(value))] });
  }
  /** 讓各個 branch 的取消有機會傳回來源。 */
  async settle(): Promise<void> {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  }
  get unsettled(): number {
    return this.streams.filter((s) => !s.settled).length;
  }
}

const answerText = JSON.stringify({
  status: "answered",
  answer: "請在口試日前 14 日內備妥文件。",
  next_steps: [{ text: "備妥口試申請表", cite: [0] }],
  forms: [{ text: "口試申請表", cite: [0] }],
  deadlines: [{ text: "口試日前 14 日", term: null, cite: [0] }],
  contacts: [],
  citations: [{ doc_id: "live-fake-sop", version_date: "2025-09-01", quote: FAKE_DOC_QUOTE }],
});
const interaction = () => ({ ...successSample(), steps: [{ type: "model_output", content: [{ type: "text", text: answerText }] }] });
const modelInfo = { name: "models/gemini-3.5-flash-lite", inputTokenLimit: 1, outputTokenLimit: 2, supportedGenerationMethods: [] };

type Responder = (bodies: TrackedBodies, init: LiveInit, index: number) => Response;

interface Run {
  code: ExitCode;
  timers: LedgerTimers;
  bodies: TrackedBodies;
  calls: number;
}

async function run(step: string | undefined, responder: Responder, options: { yes?: boolean; env?: Record<string, string | undefined> } = {}): Promise<Run> {
  const timers = new LedgerTimers();
  const bodies = new TrackedBodies();
  let calls = 0;
  const deps: LiveDeps = {
    env: "env" in options ? options.env! : { GEMINI_API_KEY: KEY },
    send: async (_url, init) => responder(bodies, init, calls++),
    io: { write: () => undefined, readFixtureLibrary: () => readTree(FIXTURE_LIBRARY) },
    out: () => undefined,
    yes: options.yes ?? false,
    timers,
  };
  const code = await runStep(step, deps);
  await bodies.settle();
  return { code, timers, bodies, calls };
}

describe("SignalScope：自己建立計時器，而且一定能清乾淨", () => {
  it("每個 signal 一個計時器；dispose 之後一個都不剩", () => {
    const timers = new LedgerTimers();
    const scope = createSignalScope(timers);
    scope.makeSignal(30_000);
    scope.makeSignal(60_000);
    expect(timers.active.size).toBe(2);
    scope.dispose();
    expect(timers.active.size).toBe(0);
  });

  it("時間到：signal 以 TimeoutError 中止，並且不再佔著計時器", () => {
    const timers = new LedgerTimers();
    const scope = createSignalScope(timers);
    const signal = scope.makeSignal(10);
    expect(signal.aborted).toBe(false);
    timers.fire();
    expect(signal.aborted).toBe(true);
    expect((signal.reason as Error).name).toBe("TimeoutError");
    expect(timers.active.size).toBe(0);
  });

  it("dispose 兩次沒有問題", () => {
    const scope = createSignalScope(new LedgerTimers());
    scope.makeSignal(1);
    scope.dispose();
    expect(() => scope.dispose()).not.toThrow();
  });

  it("預設用真的計時器：建立後馬上 dispose，signal 不會在之後才中止", async () => {
    const scope = createSignalScope();
    const signal = scope.makeSignal(20);
    scope.dispose();
    await new Promise((r) => setTimeout(r, 60));
    expect(signal.aborted).toBe(false);
  });
});

describe("結束時沒有遺留的計時器，結束碼正確", () => {
  const cases: [string, string, Responder, { yes?: boolean }, ExitCode, boolean][] = [
    // [情境, 步驟, 回應, 選項, 預期結束碼, 是否有送請求]
    ["步驟 1 成功", "step1", (b) => b.json(modelInfo), {}, 0, true],
    ["步驟 1 金鑰無效 400", "step1", (b) => b.json({ error: { code: "invalid_request" } }, 400), {}, 1, true],
    ["步驟 1 403", "step1", (b) => b.json({ error: { code: "permission_denied" } }, 403), {}, 1, true],
    ["步驟 1 404 加列表備援成功", "step1", (b, _i, n) => (n === 0 ? b.json({ error: { code: "not_found" } }, 404) : b.json({ models: [{}] })), {}, 0, true],
    ["步驟 1 404 加備援也失敗", "step1", (b) => b.json({ error: { code: "not_found" } }, 404), {}, 1, true],
    ["步驟 1 網路例外", "step1", () => { throw new TypeError("fetch failed"); }, {}, 1, true],
    ["步驟 2 成功", "step2", (b) => b.json({ totalTokens: 100 }), {}, 0, true],
    ["步驟 2 第一次就失敗", "step2", (b) => b.json({ error: { code: "invalid_request" } }, 400), {}, 1, true],
    ["步驟 3 成功", "step3", (b) => b.json(interaction()), { yes: true }, 0, true],
    ["步驟 3 400", "step3", (b) => b.json({ error: { code: "invalid_request" } }, 400), { yes: true }, 1, true],
    ["步驟 3 429", "step3", (b) => b.json({ error: { code: "quota_exceeded" } }, 429), { yes: true }, 1, true],
    ["步驟 3 網路例外", "step3", () => { throw new TypeError("fetch failed"); }, { yes: true }, 1, true],
    ["步驟 3 沒加 --yes", "step3", (b) => b.json(interaction()), {}, 2, false],
  ];
  for (const [label, step, responder, options, expectedCode, sent] of cases) {
    it(`${label}：結束碼 ${expectedCode}，沒有遺留的計時器`, async () => {
      const r = await run(step, responder, options);
      expect(r.code).toBe(expectedCode);
      expect(r.timers.active.size, "遺留的計時器").toBe(0);
      if (sent) expect(r.timers.setCount, "有用自己建立的計時器").toBeGreaterThan(0);
      else expect(r.calls).toBe(0);
    });
  }

  it("沒有金鑰、金鑰格式不對、步驟不認得：結束碼 2，沒送請求，也沒建立計時器", async () => {
    const inputs: [string | undefined, Record<string, string | undefined> | undefined][] = [
      ["step1", {}],
      ["step2", { GEMINI_API_KEY: "has space" }],
      ["step9", undefined],
      [undefined, undefined],
    ];
    for (const [step, env] of inputs) {
      const r = await run(step, (b) => b.json({}), env === undefined ? {} : { env });
      expect(r.code, String(step)).toBe(2);
      expect(r.calls).toBe(0);
      expect(r.timers.setCount).toBe(0);
      expect(r.timers.active.size).toBe(0);
    }
  });

  it("就算中途丟出例外，計時器也會清掉（finally）", async () => {
    const timers = new LedgerTimers();
    const deps: LiveDeps = {
      env: { GEMINI_API_KEY: KEY },
      send: async () => new Response("{}"),
      io: {
        write: () => undefined,
        readFixtureLibrary: () => {
          throw new Error("讀檔失敗");
        },
      },
      out: () => undefined,
      yes: false,
      timers,
    };
    await expect(runStep("step2", deps)).rejects.toThrow();
    expect(timers.active.size).toBe(0);
  });
});

describe("結束時沒有沒讀完也沒取消的回應本文", () => {
  it("每一種正常與錯誤情境：所有回應本文都已讀完或取消", async () => {
    const scenarios: [string, string, Responder, boolean][] = [
      ["步驟 1 成功", "step1", (b) => b.json(modelInfo), false],
      ["步驟 1 404 加備援", "step1", (b, _i, n) => (n === 0 ? b.json({ error: {} }, 404) : b.json({ models: [] })), false],
      ["步驟 2", "step2", (b) => b.json({ totalTokens: 5 }), false],
      ["步驟 3 成功", "step3", (b) => b.json(interaction()), true],
      ["步驟 3 400", "step3", (b) => b.json({ error: { code: "invalid_request" } }, 400), true],
      ["步驟 3 本文不是 JSON", "step3", (b) => b.response({ status: 502, chunks: [new TextEncoder().encode("<html>")] }), true],
    ];
    for (const [label, step, responder, yes] of scenarios) {
      const r = await run(step, responder, { yes });
      expect(r.bodies.streams.length, label).toBeGreaterThan(0);
      expect(r.bodies.unsettled, label).toBe(0);
    }
  });

  it("本文太大（超過 64 KB 讀取上限）：讀到上限就取消，不把整份讀完", async () => {
    const chunks = Array.from({ length: 50 }, () => new TextEncoder().encode("x".repeat(10_000)));
    const r = await run("step1", (b) => b.response({ status: 500, chunks }));
    expect(r.code).toBe(1);
    expect(r.bodies.unsettled).toBe(0);
    expect(chunks.length, "來源裡還剩沒讀的塊，代表有提早停止").toBeGreaterThan(0);
  });

  it("步驟 3 回應本文超過 2 MB：用戶端與樣本紀錄都停止，來源被取消", async () => {
    const chunks = Array.from({ length: 5 }, () => new TextEncoder().encode("x".repeat(1_000_000)));
    const r = await run("step3", (b) => b.response({ status: 200, chunks }), { yes: true });
    expect(r.code).toBe(1);
    expect(r.bodies.unsettled).toBe(0);
    expect(r.timers.active.size).toBe(0);
    expect(chunks.length, "來源裡還剩沒讀的塊").toBeGreaterThan(0);
  });

  it("本文讀到一半出錯：當作網路錯誤，來源已結束，計時器清掉", async () => {
    const r = await run("step1", (b) => b.response({ status: 200, chunks: [new TextEncoder().encode("{")], failAfter: 1 }));
    expect(r.code).toBe(1);
    expect(r.bodies.unsettled).toBe(0);
    expect(r.timers.active.size).toBe(0);
  });
});
