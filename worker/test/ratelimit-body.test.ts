// 次數限制（Rate Limiting binding 的替身）與請求本文的讀取。

import { describe, expect, it } from "vitest";
import { parseJsonObject, readLimitedBody } from "../src/body";
import { RATE_LIMITED_TEXT } from "../src/cards";
import { checkRateLimit } from "../src/ratelimit";
import { LOCAL_BYPASS_VALUE } from "../src/env";
import { ask, limiter, logRecords, makeEnv, okOutcome, GOOD_ANSWER, RecordingModel, readJson, req, setup } from "./handler-helpers";

async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

describe("checkRateLimit", () => {
  it("使用者 key 是識別（轉小寫）的 SHA-256，全站 key 是固定的 global；先使用者後全站", async () => {
    const env = makeEnv();
    expect(await checkRateLimit(env, "Teacher@Example.test")).toBe("ok");
    expect(env.USER_LIMITER.keys).toEqual([await sha256Hex("teacher@example.test")]);
    expect(env.GLOBAL_LIMITER.keys).toEqual(["global"]);
    expect(env.USER_LIMITER.keys[0]).not.toContain("example");
  });

  it("同一個信箱（大小寫不同）用同一個 key，不同信箱用不同 key", async () => {
    const env = makeEnv();
    await checkRateLimit(env, "a@x.test");
    await checkRateLimit(env, "A@X.TEST");
    await checkRateLimit(env, "b@x.test");
    expect(env.USER_LIMITER.keys[0]).toBe(env.USER_LIMITER.keys[1]);
    expect(env.USER_LIMITER.keys[2]).not.toBe(env.USER_LIMITER.keys[0]);
  });

  it("使用者超過 → limited，而且不會去消耗全站額度", async () => {
    const env = makeEnv({ USER_LIMITER: limiter([false]) });
    expect(await checkRateLimit(env, "a@x.test")).toBe("limited");
    expect(env.GLOBAL_LIMITER.keys).toEqual([]);
  });

  it("全站超過 → limited", async () => {
    expect(await checkRateLimit(makeEnv({ GLOBAL_LIMITER: limiter([false]) }), "a@x.test")).toBe("limited");
  });

  it("任何一個 binding 不存在 → unconfigured（寧可擋住，也不要無限制）", async () => {
    const noUser = makeEnv();
    delete (noUser as { USER_LIMITER?: unknown }).USER_LIMITER;
    const noGlobal = makeEnv();
    delete (noGlobal as { GLOBAL_LIMITER?: unknown }).GLOBAL_LIMITER;
    expect(await checkRateLimit(noUser, "a@x.test")).toBe("unconfigured");
    expect(await checkRateLimit(noGlobal, "a@x.test")).toBe("unconfigured");
  });

  it("binding 丟例外 → error", async () => {
    expect(await checkRateLimit(makeEnv({ USER_LIMITER: limiter(["throw"]) }), "a@x.test")).toBe("error");
    expect(await checkRateLimit(makeEnv({ GLOBAL_LIMITER: limiter(["throw"]) }), "a@x.test")).toBe("error");
  });
});

describe("接到處理函式", () => {
  it("被限制 → 200 加 unavailable 卡（文字不同、附聯絡方式），記 rate_limited，不讀本文、不呼叫模型", async () => {
    const body = new ReadableStream({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode("{}"));
        controller.close();
      },
    });
    const model = new RecordingModel(okOutcome(GOOD_ANSWER));
    const { handle, logs } = setup({ model });
    const request = new Request("http://localhost:8787/api/ask", {
      method: "POST",
      headers: { host: "localhost:8787", "content-type": "application/json" },
      body,
      duplex: "half",
    } as RequestInit);
    const response = await handle(request, makeEnv({ USER_LIMITER: limiter([false]) }));
    const card = await readJson(response);
    expect([response.status, card.kind, card.message]).toEqual([200, "unavailable", RATE_LIMITED_TEXT]);
    expect(card.message).toBe("提問太頻繁，請等約一分鐘再試");
    expect(card.contact.title).toBe("系所聯絡方式");
    expect(request.bodyUsed).toBe(false); // 沒有開始讀本文
    expect(model.calls).toEqual([]);
    expect(logRecords(logs).map((l) => [l.error, l.step])).toEqual([["rate_limited", "rate_limit"]]);
  });

  it("全站被限制也一樣", async () => {
    const { handle } = setup();
    const card = await readJson(await handle(ask("問題"), makeEnv({ GLOBAL_LIMITER: limiter([false]) })));
    expect(card.message).toBe(RATE_LIMITED_TEXT);
  });

  it("只限制 /api/ask：被限制時 meta、health、靜態檔照常", async () => {
    const { handle } = setup();
    const env = makeEnv({ USER_LIMITER: limiter([false, false, false, false]) });
    expect((await handle(req("/api/meta"), env)).status).toBe(200);
    expect((await handle(req("/api/health"), env)).status).toBe(200);
    expect((await handle(req("/app.js"), env)).status).toBe(200);
    expect(env.USER_LIMITER.keys).toEqual([]);
  });

  it("連續提問：超過上限的那一次開始被限制（用替身重現每位使用者 3 次／分鐘，針對 gemini-3.5-flash-lite）", async () => {
    const { handle } = setup();
    const results = [true, true, true, false, false];
    const env = makeEnv({ USER_LIMITER: limiter(results) });
    const kinds: string[] = [];
    for (let i = 0; i < results.length; i++) kinds.push((await readJson(await handle(ask(`問題 ${i}`), env))).kind);
    expect(kinds).toEqual(["answer", "answer", "answer", "unavailable", "unavailable"]);
  });

  it("Host／Origin／Access 沒過的請求不會消耗額度", async () => {
    const { handle } = setup();
    const env = makeEnv();
    await handle(ask("問題", "口試前", { host: "evil.example" }), env);
    await handle(ask("問題", "口試前", { origin: "http://evil.example" }), env);
    expect(env.USER_LIMITER.keys).toEqual([]);
  });

  it("本機免 Access 時，使用者 key 是固定的 local 的雜湊", async () => {
    const { handle } = setup();
    const env = makeEnv();
    await handle(ask("問題"), env);
    expect(env.USER_LIMITER.keys).toEqual([await sha256Hex("local")]);
  });

  it("binding 沒綁 → 200 加無法回答卡，記 config_missing；binding 丟例外 → 記 internal_error，不洩漏訊息", async () => {
    const a = setup();
    const noLimiter = makeEnv();
    delete (noLimiter as { USER_LIMITER?: unknown }).USER_LIMITER;
    expect((await readJson(await a.handle(ask("問題"), noLimiter))).kind).toBe("unavailable");
    expect(logRecords(a.logs).map((l) => [l.error, l.step])).toEqual([["config_missing", "rate_limit"]]);

    const b = setup();
    const response = await b.handle(ask("問題"), makeEnv({ USER_LIMITER: limiter(["throw"]) }));
    expect((await readJson(response)).kind).toBe("unavailable");
    expect(b.logs.join("\n")).not.toContain("secret-internal-detail");
    expect(logRecords(b.logs).map((l) => l.error)).toEqual(["internal_error"]);
    expect(LOCAL_BYPASS_VALUE).toBeTruthy();
  });
});

describe("readLimitedBody", () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  const post = (body: RequestInit["body"], headers: Record<string, string> = {}) =>
    new Request("http://localhost:8787/api/ask", { method: "POST", body, headers, duplex: "half" } as RequestInit);

  it("剛好等於上限 → 讀得到；多一個位元組 → null", async () => {
    expect((await readLimitedBody(post("x".repeat(100)), 100))?.length).toBe(100);
    expect(await readLimitedBody(post("x".repeat(101)), 100)).toBeNull();
  });

  it("用位元組計算，不是字元數（中文一個字 3 位元組）", async () => {
    expect(await readLimitedBody(post("問".repeat(34)), 100)).toBeNull(); // 102 位元組
    expect((await readLimitedBody(post("問".repeat(33)), 100))?.length).toBe(99);
  });

  it("宣告的 Content-Length 超過就直接拒絕，連串流都不讀", async () => {
    const stream = new ReadableStream({
      pull(c) {
        c.enqueue(enc("x"));
        c.close();
      },
    });
    const r = post(stream, { "content-length": "999999" });
    expect(await readLimitedBody(r, 100)).toBeNull();
    expect(r.bodyUsed).toBe(false); // 沒有開始讀本文
  });

  it("Content-Length 說謊（宣告很小、實際很大）→ 串流累計超過就停止並取消", async () => {
    let cancelled = false;
    let sent = 0;
    const stream = new ReadableStream({
      pull(c) {
        sent += 50;
        c.enqueue(enc("x".repeat(50)));
      },
      cancel() {
        cancelled = true;
      },
    });
    expect(await readLimitedBody(post(stream, { "content-length": "10" }), 100)).toBeNull();
    expect(cancelled).toBe(true);
    expect(sent).toBeLessThan(500);
  });

  it("分很多小塊送來也照樣累計", async () => {
    const chunks = Array.from({ length: 30 }, () => enc("abcd"));
    const stream = new ReadableStream({ start(c) { chunks.forEach((x) => c.enqueue(x)); c.close(); } });
    expect(await readLimitedBody(post(stream), 100)).toBeNull(); // 120 位元組
    const ok = new ReadableStream({ start(c) { chunks.slice(0, 25).forEach((x) => c.enqueue(x)); c.close(); } });
    expect((await readLimitedBody(post(ok), 100))?.length).toBe(100);
  });

  it("Content-Length 不是數字 → 拒絕", async () => {
    for (const v of ["abc", "-1", "1.5", "1e3", ""]) {
      expect(await readLimitedBody(post("x", { "content-length": v }), 100), v).toBeNull();
    }
  });

  it("沒有本文 → 空的位元組", async () => {
    const r = new Request("http://localhost:8787/api/ask", { method: "POST" });
    expect((await readLimitedBody(r, 100))?.length).toBe(0);
  });
});

describe("parseJsonObject", () => {
  const parse = (s: string | Uint8Array) => parseJsonObject(typeof s === "string" ? new TextEncoder().encode(s) : s);
  it("物件通過；陣列、字串、數字、null、空字串、壞 JSON、壞 UTF-8 都是 null", () => {
    expect(parse('{"a": 1}')).toEqual({ a: 1 });
    for (const bad of ["[1]", '"x"', "1", "null", "", "{壞", "{'a': 1}"]) expect(parse(bad), bad).toBeNull();
    expect(parse(Uint8Array.from([0x7b, 0x22, 0x71, 0x22, 0x3a, 0x22, 0xc3, 0x28, 0x22, 0x7d]))).toBeNull();
  });
  it("開頭的 UTF-8 BOM 會被接受（與本機版 Python 的 json.loads 相同）", () => {
    expect(parse(Uint8Array.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]))).toEqual({});
  });
});
