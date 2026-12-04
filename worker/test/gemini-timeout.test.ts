// 逾時 60 秒、不自動重試，以及回應本文的 2 MB 上限（串流讀取）。

import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_RESPONSE_BYTES, REQUEST_TIMEOUT_MS } from "../src/gemini-client";
import { REQUEST, RecordingSend, hangingBody, json, model, successSample } from "./gemini-helpers";

afterEach(() => vi.restoreAllMocks());

/** 完全不理會 signal 的 send（連替身都不配合，逾時照樣要有效）。 */
const never = () => new Promise<Response>(() => undefined);

describe("逾時", () => {
  it("預設是 60 秒，而且 signal 是用 AbortSignal.timeout(60000) 建立的", async () => {
    const spy = vi.spyOn(AbortSignal, "timeout");
    const rec = new RecordingSend(() => json(successSample()));
    await model(rec).call(REQUEST);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(60_000);
    expect(REQUEST_TIMEOUT_MS).toBe(60_000);
  });

  it("送出請求之後一直沒有回應 → timeout（只送出一次）", async () => {
    const rec = new RecordingSend(never);
    const started = Date.now();
    expect(await model(rec, { timeoutMs: 30 }).call(REQUEST)).toEqual({ kind: "error", code: "timeout" });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(rec.calls).toHaveLength(1);
  });

  it("標頭回來了，但回應本文卡住 → 同一個 signal 也管讀本文，timeout", async () => {
    const rec = new RecordingSend(() => new Response(hangingBody(), { status: 200 }));
    expect(await model(rec, { timeoutMs: 30 }).call(REQUEST)).toEqual({ kind: "error", code: "timeout" });
    expect(rec.calls).toHaveLength(1);
  });

  it("錯誤回應的本文卡住也一樣 → timeout", async () => {
    const rec = new RecordingSend(() => new Response(hangingBody(), { status: 429 }));
    expect(await model(rec, { timeoutMs: 30 }).call(REQUEST)).toEqual({ kind: "error", code: "timeout" });
  });

  it("send 配合 signal 而丟出逾時例外 → timeout", async () => {
    const rec = new RecordingSend((call) => new Promise<Response>((_, reject) => call.init.signal.addEventListener("abort", () => reject(call.init.signal.reason))));
    expect(await model(rec, { timeoutMs: 20 }).call(REQUEST)).toEqual({ kind: "error", code: "timeout" });
  });

  it("可以注入 signal 的產生方式（手動中止）", async () => {
    const controller = new AbortController();
    const rec = new RecordingSend(never);
    const pending = model(rec, { makeSignal: () => controller.signal }).call(REQUEST);
    controller.abort();
    expect(await pending).toEqual({ kind: "error", code: "timeout" });
  });

  it("逾時之後，不會有任何未處理的 Promise 錯誤", async () => {
    const unhandled: unknown[] = [];
    const handler = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", handler);
    const rec = new RecordingSend(() => new Response(hangingBody(), { status: 200 }));
    await model(rec, { timeoutMs: 20 }).call(REQUEST);
    await new Promise((r) => setTimeout(r, 50));
    process.off("unhandledRejection", handler);
    expect(unhandled).toEqual([]);
  });
});

describe("不自動重試", () => {
  const cases: [string, ConstructorParameters<typeof RecordingSend>[0]][] = [
    ["429", () => new Response("", { status: 429 })],
    ["500", () => new Response("", { status: 500 })],
    ["503", () => new Response("", { status: 503 })],
    ["401", () => new Response("", { status: 401 })],
    ["網路例外", () => { throw new TypeError("x"); }],
    ["200 但結構不對", () => json({ nope: 1 })],
  ];
  for (const [label, responder] of cases) {
    it(`${label}：失敗後 send 只被呼叫 1 次`, async () => {
      const rec = new RecordingSend(responder);
      await model(rec).call(REQUEST);
      expect(rec.calls).toHaveLength(1);
    });
  }

  it("逾時：只被呼叫 1 次", async () => {
    const rec = new RecordingSend(never);
    await model(rec, { timeoutMs: 20 }).call(REQUEST);
    expect(rec.calls).toHaveLength(1);
  });

  it("兩次 call 就是兩個獨立請求（沒有任何隱藏的重試或快取）", async () => {
    const rec = new RecordingSend(() => new Response("", { status: 500 }));
    const m = model(rec);
    await m.call(REQUEST);
    await m.call(REQUEST);
    expect(rec.calls).toHaveLength(2);
  });
});

describe("回應本文的大小上限（2 MB，串流讀取）", () => {
  const bigJson = (bytes: number) => {
    const base = JSON.stringify({ ...successSample(), pad: "" });
    const padding = bytes - new TextEncoder().encode(base).length;
    return JSON.stringify({ ...successSample(), pad: "x".repeat(padding) });
  };

  it("上限是 2 MiB", () => {
    expect(MAX_RESPONSE_BYTES).toBe(2 * 1024 * 1024);
  });

  it("剛好等於上限 → 照常解析", async () => {
    const text = bigJson(MAX_RESPONSE_BYTES);
    expect(new TextEncoder().encode(text).length).toBe(MAX_RESPONSE_BYTES);
    const rec = new RecordingSend(() => new Response(text, { status: 200 }));
    expect((await model(rec).call(REQUEST)).kind).toBe("ok");
  });

  it("多一個位元組 → 視為 api_response_too_large", async () => {
    const rec = new RecordingSend(() => new Response(bigJson(MAX_RESPONSE_BYTES + 1), { status: 200 }));
    expect(await model(rec).call(REQUEST)).toEqual({ kind: "error", code: "api_response_too_large" }); // 預期值變更：改前 api_error
  });

  it("宣告的 Content-Length 超過上限 → 連本文都不讀（直接取消），直接 api_response_too_large", async () => {
    let cancelled = false;
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        pulls++;
        c.enqueue(new TextEncoder().encode("x".repeat(10)));
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = new Response(stream, { status: 200, headers: { "content-length": String(MAX_RESPONSE_BYTES + 1) } });
    const rec = new RecordingSend(() => response);
    expect(await model(rec).call(REQUEST)).toEqual({ kind: "error", code: "api_response_too_large" }); // 預期值變更：改前 api_error
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThanOrEqual(1); // 只有建立串流時的預先填入，我們沒有讀任何資料
  });

  it("Content-Length 說謊（宣告很小、實際很大）→ 串流累計超過就停止並取消", async () => {
    let cancelled = false;
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        sent += 100_000;
        c.enqueue(new TextEncoder().encode("x".repeat(100_000)));
      },
      cancel() {
        cancelled = true;
      },
    });
    const rec = new RecordingSend(() => new Response(stream, { status: 200, headers: { "content-length": "10" } }));
    expect(await model(rec, { maxResponseBytes: 1_000_000 }).call(REQUEST)).toEqual({ kind: "error", code: "api_response_too_large" }); // 預期值變更：改前 api_error
    expect(cancelled).toBe(true);
    expect(sent).toBeLessThan(2_000_000);
  });

  it("分成很多小塊送來也照樣累計", async () => {
    const chunks = Array.from({ length: 50 }, () => new TextEncoder().encode("x".repeat(1000)));
    const stream = new ReadableStream<Uint8Array>({ start(c) { chunks.forEach((x) => c.enqueue(x)); c.close(); } });
    const rec = new RecordingSend(() => new Response(stream, { status: 200 }));
    expect(await model(rec, { maxResponseBytes: 40_000 }).call(REQUEST)).toEqual({ kind: "error", code: "api_response_too_large" }); // 預期值變更：改前 api_error
  });

  it("錯誤回應的本文太大：讀不完就只依狀態碼分類（429 → api_rate_limited）", async () => {
    const rec = new RecordingSend(() => new Response("x".repeat(5000), { status: 429 }));
    expect(await model(rec, { maxResponseBytes: 1000 }).call(REQUEST)).toEqual({ kind: "error", code: "api_rate_limited" });
  });

  it("本文串流中途出錯 → api_network，不丟例外", async () => {
    const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode("{")); c.error(new Error("中途斷線")); } });
    const rec = new RecordingSend(() => new Response(stream, { status: 200 }));
    expect(await model(rec).call(REQUEST)).toEqual({ kind: "error", code: "api_network" }); // 預期值變更：改前 api_error
  });
});
