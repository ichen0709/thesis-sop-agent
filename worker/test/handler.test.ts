// 路由、API 合約、守門順序與安全標頭（所有路徑都一樣）。

import { describe, expect, it } from "vitest";
import { DISCLAIMER, UI_TEXT, UNAVAILABLE_TEXT } from "../src/cards";
import { SECURITY_HEADERS } from "../src/guard";
import {
  HOST,
  RecordingModel,
  GOOD_ANSWER,
  ask,
  logRecords,
  makeEnv,
  okOutcome,
  readJson,
  req,
  setup,
} from "./handler-helpers";

const EXPECTED_HEADERS = {
  "content-security-policy": "default-src 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

function expectSecurityHeaders(response: Response, label = "") {
  for (const [name, value] of Object.entries(EXPECTED_HEADERS)) {
    expect(response.headers.get(name), `${label} ${name}`).toBe(value);
  }
}

describe("路由與 API 合約", () => {
  it("GET /api/health → 200 {ok:true}", async () => {
    const { handle } = setup();
    const r = await handle(req("/api/health"), makeEnv());
    expect(r.status).toBe(200);
    expect(await readJson(r)).toEqual({ ok: true });
    expect(r.headers.get("content-type")).toContain("application/json");
    expect(r.headers.get("cache-control")).toBe("no-store");
  });

  it("GET /api/meta → 與本機版相同的鍵，text 多兩個：privacy_hint 與 waiting_long", async () => {
    const { handle } = setup();
    const r = await handle(req("/api/meta"), makeEnv());
    expect(r.status).toBe(200);
    const body = await readJson(r);
    expect(Object.keys(body).sort()).toEqual(
      ["contact", "disclaimer", "library_updated", "max_question_chars", "stages", "stages_placeholder", "text", "unavailable_text"],
    );
    expect(body.stages).toEqual(["口試前", "論文上傳", "離校"]);
    expect(body.stages_placeholder).toBe(true);
    expect(body.library_updated).toBe("2025-10-01");
    expect(body.max_question_chars).toBe(500);
    expect(body.disclaimer).toBe(DISCLAIMER);
    expect(body.unavailable_text).toBe(UNAVAILABLE_TEXT);
    expect(body.text).toEqual(UI_TEXT);
    expect(body.text.privacy_hint).toContain("請勿輸入姓名、學號、電話");
    expect(body.text.waiting_long).toBe("回應比平常久，還在處理中，請再等一下。");
    expect(body.contact.lines.length).toBeGreaterThan(0);
  });

  it("MAX_QUESTION_CHARS 與 MAX_BODY_BYTES 可由變數調整；寫錯時用預設值", async () => {
    const { handle } = setup();
    const meta = async (env: ReturnType<typeof makeEnv>) => (await readJson(await handle(req("/api/meta"), env))).max_question_chars;
    expect(await meta(makeEnv({ MAX_QUESTION_CHARS: "120" }))).toBe(120);
    expect(await meta(makeEnv({ MAX_QUESTION_CHARS: "abc" }))).toBe(500);
    expect(await meta(makeEnv({ MAX_QUESTION_CHARS: "-5" }))).toBe(500);
    expect(await meta(makeEnv({ MAX_QUESTION_CHARS: "0" }))).toBe(500);
  });

  it("沒有聯絡資料時 meta.contact 是 null", async () => {
    const { handle } = setup({ deps: { contact: null } });
    expect((await readJson(await handle(req("/api/meta"), makeEnv()))).contact).toBeNull();
  });

  it("POST /api/ask → 200 的卡片（答案卡）", async () => {
    const { handle } = setup();
    const r = await handle(ask("口試申請表要什麼時候送？"), makeEnv());
    expect(r.status).toBe(200);
    const card = await readJson(r);
    expect(card.kind).toBe("answer");
    expect(card.sources[0].quote).toBe(ORAL_QUOTE_SHOWN);
  });

  it("其他 /api/* → 404 JSON；方法不對 → 405（含 Allow）；OPTIONS 也是 405 且沒有 CORS 標頭", async () => {
    const { handle } = setup();
    const env = makeEnv();
    const nf = await handle(req("/api/nope"), env);
    expect([nf.status, await readJson(nf)]).toEqual([404, { error: "not_found" }]);

    const get = await handle(req("/api/ask"), env);
    expect([get.status, get.headers.get("allow")]).toEqual([405, "POST"]);
    const post = await handle(req("/api/meta", { method: "POST" }), env);
    expect([post.status, post.headers.get("allow")]).toEqual([405, "GET"]);
    const options = await handle(req("/api/ask", { method: "OPTIONS", body: null }), env);
    expect(options.status).toBe(405);
    for (const name of ["access-control-allow-origin", "access-control-allow-methods", "access-control-allow-headers"]) {
      expect(options.headers.get(name), name).toBeNull();
    }
  });

  it("沒有設定任何 CORS 放行標頭（任何回應）", async () => {
    const { handle } = setup();
    for (const r of [await handle(req("/api/meta"), makeEnv()), await handle(ask("問題"), makeEnv()), await handle(req("/"), makeEnv())]) {
      expect([...r.headers.keys()].filter((k) => k.startsWith("access-control-"))).toEqual([]);
    }
  });
});

const ORAL_QUOTE_SHOWN = "備妥下列文件，送交系辦";

describe("守門順序：Host → Origin → Access → 路由（所有路徑都一樣）", () => {
  const PATHS: [string, string, string | null][] = [
    ["/", "GET", null],
    ["/index.html", "GET", null],
    ["/app.js", "GET", null],
    ["/safe.js", "GET", null],
    ["/style.css", "GET", null],
    ["/nope.txt", "GET", null],
    ["/api/health", "GET", null],
    ["/api/meta", "GET", null],
    ["/api/ask", "POST", JSON.stringify({ question: "問題", stage: "口試前" })], // 輸入變更：帶階段（改前 stage 是 null；有階段可選時一定要選）
    ["/api/nope", "GET", null],
  ];

  for (const [path, method, body] of PATHS) {
    it(`${method} ${path}：Host 不在清單 → 403，沒有碰靜態檔、模型、限制器`, async () => {
      const { handle, logs, model } = setup();
      const env = makeEnv();
      const r = await handle(req(path, { method, body, host: "evil.example" }), env);
      expect(r.status).toBe(403);
      expect(await readJson(r)).toEqual({ error: "forbidden" });
      expectSecurityHeaders(r, path);
      expect(env.ASSETS.requests).toEqual([]);
      expect(model!.calls).toEqual([]);
      expect(env.USER_LIMITER.keys).toEqual([]);
      expect(logRecords(logs)).toEqual([{ time: expect.any(String), error: "bad_origin", step: "request_check" }]);
    });

    it(`${method} ${path}：Origin 不同源 → 403`, async () => {
      const { handle, logs } = setup();
      const env = makeEnv();
      const r = await handle(req(path, { method, body, origin: "http://evil.example" }), env);
      expect(r.status).toBe(403);
      expectSecurityHeaders(r, path);
      expect(env.ASSETS.requests).toEqual([]);
      expect(logRecords(logs).map((l) => l.error)).toEqual(["bad_origin"]);
    });

    it(`${method} ${path}：通過守門後回應都有安全標頭`, async () => {
      const { handle } = setup();
      const r = await handle(req(path, { method, body }), makeEnv());
      expect([200, 404]).toContain(r.status);
      expectSecurityHeaders(r, path);
    });
  }

  it("Host 檢查：大小寫不分、完整比對（含埠號）、沒有 Host 也拒絕", async () => {
    const { handle } = setup();
    const status = async (host: string | null) => (await handle(req("/api/health", { host }), makeEnv())).status;
    expect(await status(HOST)).toBe(200);
    expect(await status("LOCALHOST:8787")).toBe(200);
    expect(await status("localhost")).toBe(403); // 少了埠號
    expect(await status("localhost:9999")).toBe(403);
    expect(await status("localhost:8787.evil.example")).toBe(403);
    expect(await status("evil.example")).toBe(403);
    expect(await status("")).toBe(403);
    expect(await status(null)).toBe(403);
  });

  it("Origin 檢查：沒有 Origin 通過；同源通過；null、別的網域、別的埠號、別的協定都拒絕", async () => {
    const { handle } = setup();
    const status = async (origin: string | null) => (await handle(req("/api/health", { origin }), makeEnv())).status;
    expect(await status(null)).toBe(200);
    expect(await status("http://localhost:8787")).toBe(200);
    expect(await status("HTTP://LOCALHOST:8787")).toBe(200);
    expect(await status("null")).toBe(403);
    expect(await status("http://evil.example")).toBe(403);
    expect(await status("http://localhost:9999")).toBe(403);
    expect(await status("https://localhost:8787")).toBe(403);
  });

  it("ALLOWED_HOSTS 是空的 → 一律 403，記 config_missing", async () => {
    const { handle, logs } = setup();
    const r = await handle(req("/api/health"), makeEnv({ ALLOWED_HOSTS: "" }));
    expect(r.status).toBe(403);
    expect(logRecords(logs).map((l) => [l.error, l.step])).toEqual([["config_missing", "request_check"]]);
  });

  it("403 的回應不洩漏原因：本文都一樣", async () => {
    const { handle } = setup();
    const bodies = new Set<string>();
    for (const init of [{ host: "evil.example" }, { origin: "http://evil.example" }, { host: null }]) {
      bodies.add(await (await handle(req("/api/meta", init), makeEnv())).text());
    }
    expect([...bodies]).toEqual(['{"error":"forbidden"}']);
  });
});

describe("靜態檔", () => {
  it("通過守門後交給 ASSETS，內容原樣，並加上安全標頭", async () => {
    const { handle } = setup();
    const env = makeEnv();
    const r = await handle(req("/app.js"), env);
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("// app");
    expect(r.headers.get("content-type")).toBe("text/javascript");
    expectSecurityHeaders(r);
    expect(env.ASSETS.requests).toHaveLength(1);
  });

  it("找不到的靜態檔 → 404，也有安全標頭", async () => {
    const { handle } = setup();
    const r = await handle(req("/missing.png"), makeEnv());
    expect(r.status).toBe(404);
    expectSecurityHeaders(r);
  });

  it("HEAD 可以；POST／PUT／DELETE 到靜態檔路徑 → 405", async () => {
    const { handle } = setup();
    expect((await handle(req("/", { method: "HEAD" }), makeEnv())).status).toBe(200);
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const r = await handle(req("/app.js", { method, body: "x" }), makeEnv());
      expect([r.status, method]).toEqual([405, method]);
    }
  });

  it("ASSETS 沒綁定 → 503，記 config_missing", async () => {
    const { handle, logs } = setup();
    const env = makeEnv();
    delete (env as { ASSETS?: unknown }).ASSETS;
    const r = await handle(req("/"), env);
    expect(r.status).toBe(503);
    expect(logRecords(logs).map((l) => l.error)).toEqual(["config_missing"]);
  });
});

describe("安全標頭", () => {
  it("與本機版的字串逐字相同（共用向量）", async () => {
    const { loadVectors } = await import("./vectors");
    const [vector] = loadVectors<unknown, Record<string, string>>("security_headers");
    expect(vector!.expected).toEqual({
      "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    expect({ ...SECURITY_HEADERS }).toEqual(vector!.expected);
  });

  it("沒有被複製回應時遺失原本的標頭與狀態", async () => {
    const { handle } = setup();
    const r = await handle(req("/style.css"), makeEnv());
    expect(r.headers.get("content-type")).toBe("text/css");
    expect(r.status).toBe(200);
  });
});

describe("未預期的例外", () => {
  it("處理函式內部丟例外 → 500，只記 internal_error，不洩漏訊息", async () => {
    const { handle, logs } = setup();
    const env = makeEnv();
    env.ASSETS.fetch = async () => {
      throw new Error("內部錯誤：C:\\secret\\path");
    };
    const r = await handle(req("/"), env);
    expect(r.status).toBe(500);
    expect(await r.text()).toBe('{"error":"internal_error"}');
    expectSecurityHeaders(r);
    expect(logs.join("\n")).not.toContain("secret");
    expect(logRecords(logs).map((l) => l.error)).toEqual(["internal_error"]);
  });

  it("模型端丟例外 → 無法回答卡，記 internal_error", async () => {
    const { handle, logs } = setup({ model: new RecordingModel(() => { throw new Error("連線失敗：10.0.0.1"); }) });
    const r = await handle(ask("問題"), makeEnv());
    const card = await readJson(r);
    expect([r.status, card.kind]).toEqual([200, "unavailable"]);
    expect(JSON.stringify(card)).not.toContain("10.0.0.1");
    expect(logRecords(logs).map((l) => [l.error, l.step])).toEqual([["internal_error", "call_model"]]);
  });

  it("okOutcome 輔助函式本身沒問題（避免測試替身出錯）", () => {
    expect(okOutcome(GOOD_ANSWER).kind).toBe("ok");
  });
});
