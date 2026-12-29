// 每日提問次數上限：台灣日界線、雜湊、計數邏輯（真的 SQLite）、處理函式的順序與卡片、設定檔。
// Durable Object 的外殼（daily-counter-do.ts）在 Node 載入不了，由 bundle-production.test.ts 的打包檢查確認。

import { createHmac } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ERROR_TYPES } from "../src/applog";
import { DAILY_LIMIT_TEXT } from "../src/cards";
import {
  DAILY_GLOBAL_LIMIT,
  DAILY_USER_LIMIT,
  MIN_SALT_CHARS,
  checkDaily,
  consumeDaily,
  dayBefore,
  taiwanDay,
  userKeyOf,
} from "../src/daily-count";
import { RecordingModel, ask, logRecords, makeEnv, okOutcome, GOOD_ANSWER, readJson, setup } from "./handler-helpers";
import { TEST_SALT, fakeCounter, memorySql } from "./daily-helpers";

const WORKER = fileURLToPath(new URL("..", import.meta.url));
const read = (rel: string) => readFileSync(path.join(WORKER, rel), "utf-8");
const HEX = (n: number) => n.toString(16).padStart(64, "0");
const LIMITS = { user: 30, global: 120 };

describe("上限（程式常數，不是 vars）", () => {
  it("每人每日 30 次、全站每日 120 次（2026-12-29 由 200 調降；Google 每天 300 次，兩輪 2 × 120 = 240，留 60 次給腳本）", () => {
    expect([DAILY_USER_LIMIT, DAILY_GLOBAL_LIMIT]).toEqual([30, 120]);
    expect(DAILY_GLOBAL_LIMIT * 2).toBeLessThan(300); // Google 一天內最壞兩輪，要低於每天 300 次（不是保證）
  });
  it("卡片文字固定", () => {
    expect(DAILY_LIMIT_TEXT).toBe("今天的提問次數已用完，請明天再試，或直接洽系辦。");
  });
});

describe("台灣日界線（UTC+8，沒有日光節約時間）", () => {
  it("UTC 15:59:59 還是台灣當天，16:00:00 就是隔天", () => {
    expect(taiwanDay(new Date("2026-11-23T15:59:59Z"))).toBe("2026-11-23");
    expect(taiwanDay(new Date("2026-11-23T16:00:00Z"))).toBe("2026-11-24");
  });
  it("台灣的 00:00:00（= UTC 前一天 16:00:00）是新的一天", () => {
    expect(taiwanDay(new Date("2026-11-23T00:00:00+08:00"))).toBe("2026-11-23");
    expect(taiwanDay(new Date("2026-11-22T23:59:59+08:00"))).toBe("2026-11-22");
  });
  it("跨月、跨年、閏日", () => {
    expect(taiwanDay(new Date("2026-12-31T16:00:00Z"))).toBe("2027-01-01");
    expect(taiwanDay(new Date("2028-02-28T16:00:00Z"))).toBe("2028-02-29");
    expect(dayBefore("2027-01-01")).toBe("2026-12-31");
    expect(dayBefore("2028-03-01")).toBe("2028-02-29");
  });
  it("夏天與冬天沒有差別（沒有日光節約時間）", () => {
    expect(taiwanDay(new Date("2026-07-01T15:59:59Z"))).toBe("2026-07-01");
    expect(taiwanDay(new Date("2026-07-01T16:00:00Z"))).toBe("2026-07-02");
  });
});

describe("使用者鍵：HMAC-SHA256（加鹽）", () => {
  const email = "student@example.edu.tw";

  it("輸出是 64 個十六進位字元，和獨立算出的 HMAC-SHA256 相同", async () => {
    const key = await userKeyOf(TEST_SALT, email);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).toBe(createHmac("sha256", TEST_SALT).update(email).digest("hex"));
  });

  it("大小寫與頭尾空白不影響（同一個人）", async () => {
    expect(await userKeyOf(TEST_SALT, "  Student@Example.EDU.tw ")).toBe(await userKeyOf(TEST_SALT, email));
  });

  it("不同的人、不同的鹽值，結果都不同；不是沒加鹽的 SHA-256", async () => {
    const a = await userKeyOf(TEST_SALT, email);
    expect(await userKeyOf(TEST_SALT, "other@example.edu.tw")).not.toBe(a);
    expect(await userKeyOf(TEST_SALT + "x", email)).not.toBe(a);
    const plain = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(email))))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    expect(a).not.toBe(plain);
  });

  it("結果裡找不到信箱", async () => {
    expect(await userKeyOf(TEST_SALT, email)).not.toContain("student");
  });
});

describe("計數邏輯（真的 SQLite）", () => {
  const DAY = "2026-11-23";

  it("每人 30 次通過、第 31 次被擋；被擋的不增加計數", () => {
    const { sql, rows } = memorySql();
    const user = HEX(1);
    for (let i = 0; i < 30; i++) expect(consumeDaily(sql, DAY, user, LIMITS), `第 ${i + 1} 次`).toBe("ok");
    expect(consumeDaily(sql, DAY, user, LIMITS)).toBe("user_limit");
    expect(consumeDaily(sql, DAY, user, LIMITS)).toBe("user_limit");
    expect(rows()).toEqual([
      { day: DAY, k: user, n: 30 },
      { day: DAY, k: "global", n: 30 },
    ]);
  });

  it("全站 120 次通過、第 121 次被擋（用 4 個使用者湊）；被擋的不增加任何人的計數", () => {
    const { sql, rows } = memorySql();
    let used = 0;
    for (let u = 1; used < 120; u++) {
      for (let i = 0; i < 30 && used < 120; i++, used++) expect(consumeDaily(sql, DAY, HEX(u), LIMITS)).toBe("ok");
    }
    expect(consumeDaily(sql, DAY, HEX(99), LIMITS)).toBe("global_limit");
    const before = rows();
    expect(consumeDaily(sql, DAY, HEX(99), LIMITS)).toBe("global_limit");
    expect(rows()).toEqual(before);
    expect(rows().find((r) => r["k"] === HEX(99))).toBeUndefined();
    expect(rows().find((r) => r["k"] === "global")).toEqual({ day: DAY, k: "global", n: 120 });
  });

  it("使用者自己用完時不影響別人，也不增加全站計數", () => {
    const { sql, rows } = memorySql();
    for (let i = 0; i < 30; i++) consumeDaily(sql, DAY, HEX(1), LIMITS);
    expect(consumeDaily(sql, DAY, HEX(1), LIMITS)).toBe("user_limit");
    expect(consumeDaily(sql, DAY, HEX(2), LIMITS)).toBe("ok");
    expect(rows().find((r) => r["k"] === "global")).toEqual({ day: DAY, k: "global", n: 31 });
  });

  it("隔天重新計算", () => {
    const { sql } = memorySql();
    for (let i = 0; i < 30; i++) consumeDaily(sql, "2026-11-23", HEX(1), LIMITS);
    expect(consumeDaily(sql, "2026-11-23", HEX(1), LIMITS)).toBe("user_limit");
    expect(consumeDaily(sql, "2026-11-24", HEX(1), LIMITS)).toBe("ok");
  });

  it("超過兩天的列自動刪除（只留今天與昨天）", () => {
    const { sql, rows } = memorySql();
    consumeDaily(sql, "2026-11-20", HEX(1), LIMITS);
    consumeDaily(sql, "2026-11-21", HEX(1), LIMITS);
    expect(rows().map((r) => r["day"])).toEqual(["2026-11-20", "2026-11-20", "2026-11-21", "2026-11-21"]);
    consumeDaily(sql, "2026-11-22", HEX(1), LIMITS); // 刪掉 11-20，留 11-21 與 11-22
    expect([...new Set(rows().map((r) => r["day"]))]).toEqual(["2026-11-21", "2026-11-22"]);
    consumeDaily(sql, "2026-11-25", HEX(1), LIMITS); // 11-21、11-22 都超過了
    expect([...new Set(rows().map((r) => r["day"]))]).toEqual(["2026-11-25"]);
  });

  it("儲存的列只有日期、雜湊（或 global）、次數三欄，沒有信箱與任何文字", async () => {
    const { sql, rows } = memorySql();
    const email = "student@example.edu.tw";
    consumeDaily(sql, DAY, await userKeyOf(TEST_SALT, email), LIMITS);
    for (const row of rows()) {
      expect(Object.keys(row).sort()).toEqual(["day", "k", "n"]);
      expect(String(row["k"])).toMatch(/^(global|[0-9a-f]{64})$/);
      expect(String(row["day"])).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(typeof row["n"]).toBe("number");
    }
    expect(JSON.stringify(rows())).not.toContain("student");
    expect(JSON.stringify(rows())).not.toContain("example");
  });

  it("輸入格式不對就丟例外，不寫入任何東西（最後一道防線）", () => {
    const { sql, rows } = memorySql();
    expect(() => consumeDaily(sql, "2026/11/23", HEX(1), LIMITS)).toThrow(TypeError);
    expect(() => consumeDaily(sql, DAY, "student@example.edu.tw", LIMITS)).toThrow(TypeError); // 原始信箱進不來
    expect(() => consumeDaily(sql, DAY, HEX(255).toUpperCase(), LIMITS)).toThrow(TypeError);
    expect(() => consumeDaily(sql, DAY, HEX(1), { user: 0, global: 5 })).toThrow(TypeError);
    expect(() => consumeDaily(sql, DAY, HEX(1), { user: 5, global: 1.5 })).toThrow(TypeError);
    expect(rows()).toEqual([]);
  });
});

describe("checkDaily（呼叫端）", () => {
  const env = (over: Record<string, unknown> = {}) => makeEnv(over as never);

  it("沒有 binding、沒有鹽值、鹽值太短 → unconfigured，而且不呼叫計數器", async () => {
    const counter = fakeCounter();
    expect(await checkDaily(env({ DAILY_COUNTER: undefined }), "a@b.test", "2026-11-23", LIMITS)).toBe("unconfigured");
    expect(await checkDaily(env({ DAILY_COUNTER: counter, DAILY_COUNTER_SALT: undefined }), "a@b.test", "2026-11-23", LIMITS)).toBe("unconfigured");
    expect(await checkDaily(env({ DAILY_COUNTER: counter, DAILY_COUNTER_SALT: "" }), "a@b.test", "2026-11-23", LIMITS)).toBe("unconfigured");
    expect(await checkDaily(env({ DAILY_COUNTER: counter, DAILY_COUNTER_SALT: "x".repeat(MIN_SALT_CHARS - 1) }), "a@b.test", "2026-11-23", LIMITS)).toBe("unconfigured");
    expect(counter.calls).toEqual([]);
    expect(await checkDaily(env({ DAILY_COUNTER: counter, DAILY_COUNTER_SALT: "x".repeat(MIN_SALT_CHARS) }), "a@b.test", "2026-11-23", LIMITS)).toBe("ok");
  });

  it("計數器丟例外 → error", async () => {
    expect(await checkDaily(env({ DAILY_COUNTER: fakeCounter({ fail: true }) }), "a@b.test", "2026-11-23", LIMITS)).toBe("error");
  });

  it("交給計數器的只有雜湊、日期與兩個上限（沒有信箱）", async () => {
    const counter = fakeCounter();
    await checkDaily(env({ DAILY_COUNTER: counter }), "Student@Example.edu.tw", "2026-11-23", LIMITS);
    expect(counter.calls).toEqual([{ userKey: await userKeyOf(TEST_SALT, "student@example.edu.tw"), day: "2026-11-23", userLimit: 30, globalLimit: 120 }]);
    expect(JSON.stringify(counter.calls)).not.toContain("tudent@");
  });

  it("不同的人分開算", async () => {
    const counter = fakeCounter();
    const e = env({ DAILY_COUNTER: counter });
    const small = { user: 2, global: 100 };
    expect(await checkDaily(e, "a@x.test", "2026-11-23", small)).toBe("ok");
    expect(await checkDaily(e, "A@X.test", "2026-11-23", small)).toBe("ok");
    expect(await checkDaily(e, "a@x.test", "2026-11-23", small)).toBe("user_limit");
    expect(await checkDaily(e, "b@x.test", "2026-11-23", small)).toBe("ok");
  });
});

describe("放進處理函式：順序、卡片與紀錄", () => {
  const QUESTION = "口試申請表要什麼時候送？";

  async function post(h: ReturnType<typeof setup>["handle"], env: ReturnType<typeof makeEnv>, question = QUESTION) {
    const response = await h(ask(question), env);
    const text = await response.text();
    return { status: response.status, card: JSON.parse(text), text };
  }

  it("每人 30 次正常回答，第 31 次顯示上限卡（unavailable、固定文字、附聯絡方式），記 daily_limit_user，模型沒有被呼叫", async () => {
    const model = new RecordingModel(okOutcome(GOOD_ANSWER));
    const { handle, logs } = setup({ model });
    const env = makeEnv();
    for (let i = 0; i < 30; i++) expect((await post(handle, env)).card.kind, `第 ${i + 1} 次`).toBe("answer");
    expect(model.calls).toHaveLength(30);
    const r = await post(handle, env);
    expect([r.status, r.card.kind, r.card.message]).toEqual([200, "unavailable", DAILY_LIMIT_TEXT]);
    expect(r.card.contact.title).toBe("系所聯絡方式");
    expect(model.calls).toHaveLength(30);
    expect(logRecords(logs).map((l) => [l.error, l.step])).toEqual([["daily_limit_user", "rate_limit"]]);
  });

  it("全站用完（整合測試用小的上限）→ 同一張卡，記 daily_limit_global", async () => {
    const model = new RecordingModel(okOutcome(GOOD_ANSWER));
    const { handle, logs } = setup({ model, deps: { dailyLimits: { user: 10, global: 2 } } });
    const env = makeEnv();
    await post(handle, env);
    await post(handle, env);
    const r = await post(handle, env);
    expect([r.card.kind, r.card.message]).toEqual(["unavailable", DAILY_LIMIT_TEXT]);
    expect(model.calls).toHaveLength(2);
    expect(logRecords(logs).map((l) => l.error)).toEqual(["daily_limit_global"]);
  });

  it("沒有給 dailyLimits 時用的是程式常數（30 與 120）", async () => {
    const { handle } = setup();
    const env = makeEnv();
    await post(handle, env);
    expect(env.DAILY_COUNTER.calls[0]).toMatchObject({ userLimit: 30, globalLimit: 120 });
  });

  it("日界線：台灣 23:59:59 用完的人，00:00:00 又有額度", async () => {
    const env = makeEnv();
    const before = setup({ deps: { dailyLimits: { user: 1, global: 50 }, now: () => new Date("2026-11-23T15:59:59Z") } });
    const after = setup({ deps: { dailyLimits: { user: 1, global: 50 }, now: () => new Date("2026-11-23T16:00:00Z") } });
    expect((await post(before.handle, env)).card.kind).toBe("answer");
    expect((await post(before.handle, env)).card.message).toBe(DAILY_LIMIT_TEXT);
    expect((await post(after.handle, env)).card.kind).toBe("answer");
    expect(env.DAILY_COUNTER.rows().map((r) => r["day"])).toEqual(["2026-11-23", "2026-11-23", "2026-11-24", "2026-11-24"]);
  });

  it("每分鐘限流擋下的請求不扣每日次數", async () => {
    const { USER_LIMITER } = makeEnv();
    void USER_LIMITER;
    const limited = makeEnv({ USER_LIMITER: { async limit() { return { success: false }; } } });
    const { handle, logs } = setup();
    const r = await post(handle, limited);
    expect(r.card.message).toBe("提問太頻繁，請等約一分鐘再試");
    expect(limited.DAILY_COUNTER.calls).toEqual([]);
    expect(limited.DAILY_COUNTER.rows()).toEqual([]);
    expect(logRecords(logs).map((l) => l.error)).toEqual(["rate_limited"]);
  });

  it("輸入不合格（空白問題、太長、階段不在清單）不扣每日次數", async () => {
    const { handle } = setup();
    const env = makeEnv();
    expect((await handle(ask("   "), env)).status).toBe(400);
    expect((await handle(ask("字".repeat(501)), env)).status).toBe(400);
    expect((await handle(ask(QUESTION, "不存在的階段"), env)).status).toBe(400);
    expect(env.DAILY_COUNTER.calls).toEqual([]);
  });

  it("沒選階段（null、空字串、沒有這個欄位）：400 stage_required，不呼叫模型、不扣每日次數，每分鐘限流照舊先檢查", async () => {
    const bodies = [
      JSON.stringify({ question: QUESTION, stage: null }),
      JSON.stringify({ question: QUESTION, stage: "" }),
      JSON.stringify({ question: QUESTION }),
    ];
    for (const body of bodies) {
      const { handle, logs, model } = setup();
      const env = makeEnv();
      const r = await handle(new Request("http://localhost:8787/api/ask", { method: "POST", body, headers: { host: "localhost:8787", origin: "http://localhost:8787", "content-type": "application/json" } }), env);
      expect(r.status).toBe(400);
      expect(await readJson(r)).toEqual({ error: "stage_required" });
      expect(model!.calls).toEqual([]);
      expect(env.DAILY_COUNTER.calls).toEqual([]);
      expect(env.USER_LIMITER.keys.length).toBe(1); // 每分鐘限流排在驗證之前，順序不變
      expect(logRecords(logs)).toEqual([]);
    }
  });

  it("沒有任何階段可選時，不選階段可以問，而且照常扣每日次數", async () => {
    const { handle } = setup({ deps: { stages: { names: [], placeholder: false } } });
    const env = makeEnv();
    expect((await handle(ask(QUESTION, null), env)).status).toBe(200);
    expect(env.DAILY_COUNTER.calls).toHaveLength(1);
  });

  it("模型忙線（503）或失敗仍算一次", async () => {
    const { handle } = setup({ model: new RecordingModel({ kind: "error", code: "api_overloaded" }) });
    const env = makeEnv();
    const r = await post(handle, env);
    expect(r.card.message).toBe("服務暫時忙線，請稍等一分鐘後再試，或直接洽系辦。");
    expect(env.DAILY_COUNTER.rows().find((x) => x["k"] === "global")).toMatchObject({ n: 1 });
  });

  it("沒設鹽值、沒有 binding → 無法回答卡（config_missing，步驟 rate_limit），模型沒有被呼叫", async () => {
    for (const over of [{ DAILY_COUNTER_SALT: undefined }, { DAILY_COUNTER: undefined }]) {
      const model = new RecordingModel(okOutcome(GOOD_ANSWER));
      const { handle, logs } = setup({ model });
      const r = await post(handle, makeEnv(over as never));
      expect([r.status, r.card.kind]).toEqual([200, "unavailable"]);
      expect(r.card.message).not.toBe(DAILY_LIMIT_TEXT);
      expect(model.calls).toHaveLength(0);
      expect(logRecords(logs).map((l) => [l.error, l.step])).toEqual([["config_missing", "rate_limit"]]);
    }
  });

  it("計數器壞掉 → 無法回答卡（internal_error），回應與紀錄裡沒有例外訊息，模型沒有被呼叫", async () => {
    const model = new RecordingModel(okOutcome(GOOD_ANSWER));
    const { handle, logs } = setup({ model });
    const r = await post(handle, makeEnv({ DAILY_COUNTER: fakeCounter({ fail: true }) }));
    expect(r.card.kind).toBe("unavailable");
    expect(r.text).not.toContain("secret-internal-detail");
    expect(logs.join("\n")).not.toContain("secret-internal-detail");
    expect(model.calls).toHaveLength(0);
    expect(logRecords(logs).map((l) => [l.error, l.step])).toEqual([["internal_error", "rate_limit"]]);
  });

  it("本機免 Access 時識別固定是 local：計數器收到的是 local 的雜湊", async () => {
    const { handle } = setup();
    const env = makeEnv();
    await post(handle, env);
    expect(env.DAILY_COUNTER.calls[0]!.userKey).toBe(await userKeyOf(TEST_SALT, "local"));
  });

  it("問題與回答不會進到計數器（儲存的列裡找不到）", async () => {
    const { handle } = setup();
    const env = makeEnv();
    // 問題文字只放標記字串（不含會被個資檢查擋下的格式），確保請求真的到達計數器
    await post(handle, env, "我的標記字串是 NUM-MARKER-4482，口試申請表要什麼時候送？");
    expect(env.DAILY_COUNTER.calls.length).toBe(1); // 新增：確認計數器真的被呼叫過，下面的「找不到」才有意義
    const stored = JSON.stringify(env.DAILY_COUNTER.rows()) + JSON.stringify(env.DAILY_COUNTER.calls);
    expect(stored).not.toContain("NUM-MARKER-4482");
    expect(stored).not.toContain("口試");
    expect(stored).not.toContain("local");
    void readJson;
  });
});

describe("新的紀錄代號", () => {
  it("daily_limit_user 與 daily_limit_global 在固定清單裡", () => {
    expect(ERROR_TYPES as readonly string[]).toContain("daily_limit_user");
    expect(ERROR_TYPES as readonly string[]).toContain("daily_limit_global");
  });
});

describe("設定檔與程式的接線", () => {
  const stripComments = (text: string) => text.split(/\r?\n/).filter((l) => !/^\s*\/\//.test(l)).join("\n");

  for (const file of ["wrangler.jsonc", "wrangler.demo.jsonc"]) {
    it(`${file}：Durable Object binding 與 SQLite migration`, () => {
      const config = JSON.parse(stripComments(read(file)));
      expect(config.durable_objects).toEqual({ bindings: [{ name: "DAILY_COUNTER", class_name: "DailyCounter" }] });
      expect(config.migrations).toEqual([{ tag: "v1", new_sqlite_classes: ["DailyCounter"] }]); // 免費方案只能用 SQLite 後端
    });
    it(`${file}：上限與鹽值不在 vars（上限是程式常數，鹽值是 secret）`, () => {
      const vars = Object.keys(JSON.parse(stripComments(read(file))).vars);
      expect(vars.filter((k) => /DAILY|SALT/i.test(k))).toEqual([]);
    });
  }

  it("正式進入點與示範進入點都匯出 DailyCounter 類別", () => {
    expect(read("src/index.ts")).toMatch(/export \{ DailyCounter \} from "\.\/daily-counter-do";/);
    expect(read("demo/entry.ts")).toMatch(/export \{ DailyCounter \} from "\.\.\/src\/daily-counter-do";/);
  });

  it("正式入口不覆寫上限（沒有傳 dailyLimits）；示範入口放寬", () => {
    expect(read("src/index.ts")).not.toContain("dailyLimits");
    expect(read("demo/entry.ts")).toContain("dailyLimits");
  });

  it("DAILY_COUNTER_SALT 只在 daily-count.ts 讀取；Env 型別沒有它（Env 的鍵名單不動）", () => {
    const srcDir = path.join(WORKER, "src");
    const users = readdirSync(srcDir)
      .filter((n) => n.endsWith(".ts"))
      .filter((n) => readFileSync(path.join(srcDir, n), "utf-8").includes("DAILY_COUNTER_SALT"))
      .sort();
    expect(users).toEqual(["daily-count.ts"]);
    expect(/export interface Env \{[\s\S]*?\n\}/.exec(read("src/env.ts"))![0]).not.toContain("DAILY");
  });

  it("Durable Object 外殼沒有 fetch 字樣（用 RPC），只依賴 cloudflare:workers 與 daily-count", () => {
    const text = read("src/daily-counter-do.ts");
    expect(text).not.toMatch(/\bfetch\b/);
    const imports = [...text.matchAll(/from "([^"]+)"/g)].map((m) => m[1]).sort();
    expect(imports).toEqual(["./daily-count", "cloudflare:workers"]);
  });

  it("每日計數只存一張表 daily(day, k, n)（沒有其他欄位可以放內容）", () => {
    const text = read("src/daily-count.ts");
    expect(text).toContain("CREATE TABLE IF NOT EXISTS daily (day TEXT NOT NULL, k TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, k))");
    expect(text.match(/CREATE TABLE/g)).toHaveLength(1);
  });

  it("沒有用 KV、D1、R2 的 binding", () => {
    for (const file of ["wrangler.jsonc", "wrangler.demo.jsonc"]) {
      const config = JSON.parse(stripComments(read(file)));
      for (const key of ["kv_namespaces", "d1_databases", "r2_buckets", "queues", "vectorize"]) expect(config[key], `${file} ${key}`).toBeUndefined();
    }
  });
});
