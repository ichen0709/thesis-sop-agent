// 部署前檢查（scripts/check-deploy-config.ts）：各種壞設定都會被抓到，現行的 wrangler.jsonc 通過。
// 只讀檔與記憶體裡的物件，不執行 wrangler、不連網路。

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LIBRARY_INDEX_PATH, checkConfig, parseConfigText, runCheck } from "../scripts/check-deploy-config";

const WORKER = fileURLToPath(new URL("..", import.meta.url));
const ROOT = path.resolve(WORKER, "..");
const read = (rel: string) => readFileSync(path.join(WORKER, rel), "utf-8");
const scripts: Record<string, string> = JSON.parse(read("package.json")).scripts;

type Cfg = Record<string, any>;
// 以現行的 wrangler.jsonc 為基礎，但在記憶體裡把三個 ACCESS 值清成空字串（不寫回檔案），
// 這樣「全空」的各種情境不會因為檔案現在填了什麼而改變。現行檔本身的狀態另外在第一個 describe 斷言。
const current = (): Cfg => JSON.parse(JSON.stringify(parseConfigText(read("wrangler.jsonc"))));
const real = (): Cfg => {
  const c = current();
  c.vars.ALLOWED_HOSTS = "";
  c.vars.ACCESS_TEAM_DOMAIN = "";
  c.vars.ACCESS_AUD = "";
  return c;
};

// 格式正確的測試值（都不是真實的設定）
const HOST = "sop-agent.example-sub.workers.dev";
const TEAM = "https://example-team.cloudflareaccess.com";
const AUD = "0123456789abcdef".repeat(4);
const filled = (): Cfg => {
  const c = real();
  c.vars.ALLOWED_HOSTS = HOST;
  c.vars.ACCESS_TEAM_DOMAIN = TEAM;
  c.vars.ACCESS_AUD = AUD;
  return c;
};
const check = (c: Cfg, text = JSON.stringify(c)) => checkConfig(c, text);
const problemsOf = (c: Cfg, text?: string) => check(c, text).problems.join("\n");

describe("現行的 wrangler.jsonc", () => {
  it("通過檢查：現行檔三個 ACCESS 值都填好（filled）；把三個值清空後是 closed（Worker 會 fail closed）", () => {
    const text = read("wrangler.jsonc");
    expect(checkConfig(parseConfigText(text), text)).toEqual({ ok: true, access: "filled", problems: [] });
    expect(check(real())).toEqual({ ok: true, access: "closed", problems: [] });
  });

  it("明確寫了 workers_dev: true、preview_urls: false、observability 關閉，沒有本機略過驗證", () => {
    const c = real();
    expect(c.workers_dev).toBe(true);
    expect(c.preview_urls).toBe(false);
    expect(c.observability).toEqual({ enabled: false });
    expect(read("wrangler.jsonc")).not.toContain("ACCESS_LOCAL_BYPASS");
  });

  it("vars 裡沒有金鑰或鹽值（只能用 wrangler secret put）", () => {
    expect(Object.keys(real().vars).filter((k) => /KEY|SALT|TOKEN|SECRET|PASSWORD/i.test(k))).toEqual([]);
  });

  it("檔案本身沒有註解（其他測試直接 JSON.parse 它）", () => {
    expect(() => JSON.parse(read("wrangler.jsonc"))).not.toThrow();
  });
});

describe("ACCESS 三個值：全空或全填，不接受半套", () => {
  it("全部填好、格式正確 → filled", () => {
    expect(check(filled())).toEqual({ ok: true, access: "filled", problems: [] });
  });

  it("只填一個或兩個 → 失敗", () => {
    for (const keep of [["ALLOWED_HOSTS"], ["ACCESS_TEAM_DOMAIN"], ["ACCESS_AUD"], ["ALLOWED_HOSTS", "ACCESS_AUD"], ["ALLOWED_HOSTS", "ACCESS_TEAM_DOMAIN"]]) {
      const c = filled();
      for (const k of ["ALLOWED_HOSTS", "ACCESS_TEAM_DOMAIN", "ACCESS_AUD"]) if (!keep.includes(k)) c.vars[k] = "";
      const r = check(c);
      expect(r.ok, keep.join()).toBe(false);
      expect(r.access, keep.join()).toBe("invalid");
      expect(r.problems.join("\n")).toContain("只填了一部分");
    }
  });

  it("只有空白也算空", () => {
    const c = real();
    c.vars.ALLOWED_HOSTS = "   ";
    expect(check(c).access).toBe("closed");
  });

  it("缺少其中一個鍵 → 失敗", () => {
    for (const k of ["ALLOWED_HOSTS", "ACCESS_TEAM_DOMAIN", "ACCESS_AUD"]) {
      const c = real();
      delete c.vars[k];
      expect(check(c).ok, k).toBe(false);
    }
  });

  it("ALLOWED_HOSTS：本機的值、https://、埠號、兩個主機、大寫、萬用字元、不是 workers.dev → 全部失敗", () => {
    const bad = [
      "localhost:8787,127.0.0.1:8787",
      "localhost:8787",
      "127.0.0.1",
      `https://${HOST}`,
      `${HOST}:443`,
      `${HOST},other.example-sub.workers.dev`,
      HOST.toUpperCase(),
      "*.example-sub.workers.dev",
      "sop-agent.example.com",
      "example-sub.workers.dev", // 少了 Worker 名稱那一段
      `${HOST}/`,
    ];
    for (const host of bad) {
      const c = filled();
      c.vars.ALLOWED_HOSTS = host;
      const r = check(c);
      expect(r.ok, host).toBe(false);
      expect(r.problems.join("\n"), host).toContain("ALLOWED_HOSTS");
    }
  });

  it("ACCESS_TEAM_DOMAIN：http、少了 https、結尾斜線、別的網域、含路徑 → 全部失敗", () => {
    for (const team of ["http://example-team.cloudflareaccess.com", "example-team.cloudflareaccess.com", `${TEAM}/`, "https://example-team.example.com", `${TEAM}/cdn-cgi`]) {
      const c = filled();
      c.vars.ACCESS_TEAM_DOMAIN = team;
      expect(check(c).ok, team).toBe(false);
    }
  });

  it("ACCESS_AUD：太短、含符號或空白 → 失敗；剛好 32 個英數字 → 通過（只做寬鬆檢查，格式未確認）", () => {
    for (const aud of ["abc123", "a".repeat(31), `${"a".repeat(31)}-`, `${"a".repeat(16)} ${"a".repeat(16)}`]) {
      const c = filled();
      c.vars.ACCESS_AUD = aud;
      expect(check(c).ok, aud).toBe(false);
    }
    const c = filled();
    c.vars.ACCESS_AUD = "A1".repeat(16);
    expect(check(c).ok).toBe(true);
  });
});

describe("placement：可不寫；寫了只能是指定區域", () => {
  it("現行的 wrangler.jsonc：placement 恰好是 { region: \"gcp:us-east4\" }", () => {
    expect(current().placement).toEqual({ region: "gcp:us-east4" });
  });

  it("不寫 placement → 通過", () => {
    const c = real();
    delete c.placement;
    expect(check(c)).toEqual({ ok: true, access: "closed", problems: [] });
    const f = filled();
    delete f.placement;
    expect(check(f)).toEqual({ ok: true, access: "filled", problems: [] });
  });

  it("{ region } 與 { mode: \"targeted\", region } → 通過；其他合格的區域寫法也通過", () => {
    for (const placement of [
      { region: "gcp:us-east4" },
      { mode: "targeted", region: "gcp:us-east4" },
      { region: "aws:us-east-1" },
      { region: "azure:eastus" },
      { region: "gcp:asia-northeast1" },
    ]) {
      const c = real();
      c.placement = placement;
      expect(check(c), JSON.stringify(placement)).toEqual({ ok: true, access: "closed", problems: [] });
    }
  });

  it("smart、hint、host、hostname、mode 不是 targeted、多了未知的鍵、不是物件 → 全部失敗", () => {
    const bad: unknown[] = [
      { mode: "smart" },
      { mode: "smart", hint: "gcp:us-east4" },
      { mode: "off" },
      { hint: "gcp:us-east4", region: "gcp:us-east4" },
      { host: "example.com:443" },
      { hostname: "example.com" },
      { mode: "targeted", host: "example.com:443" },
      { mode: "targeted", hostname: "example.com" },
      { region: "gcp:us-east4", host: "example.com:443" },
      { region: "gcp:us-east4", hostname: "example.com" },
      { mode: "smart", region: "gcp:us-east4" },
      { mode: "TARGETED", region: "gcp:us-east4" },
      { mode: "targeted" },
      { region: "gcp:us-east4", extra: true },
      {},
      "gcp:us-east4",
      ["gcp:us-east4"],
      null,
      true,
    ];
    for (const placement of bad) {
      const c = real();
      c.placement = placement;
      const r = check(c);
      expect(r.ok, JSON.stringify(placement)).toBe(false);
      expect(r.problems.join("\n"), JSON.stringify(placement)).toContain("placement");
    }
  });

  it("region 格式不對 → 失敗（空字串、沒有業者、未知業者、大寫、空白、太短、太長、多一段、含路徑）", () => {
    const bad: unknown[] = [
      "",
      "us-east4",
      "gcp:",
      ":us-east4",
      "oracle:us-east4",
      "GCP:us-east4",
      "gcp:US-EAST4",
      " gcp:us-east4",
      "gcp:us-east4 ",
      "gcp:u",
      `gcp:${"a".repeat(41)}`,
      "gcp:us-east4:extra",
      "gcp:us_east4",
      "gcp:us-east4/x",
      "gcp://us-east4",
      42,
    ];
    for (const region of bad) {
      const c = real();
      c.placement = { region };
      const r = check(c);
      expect(r.ok, JSON.stringify(region)).toBe(false);
      expect(r.problems.join("\n"), JSON.stringify(region)).toContain("placement.region");
    }
    const edge = real();
    edge.placement = { region: `gcp:${"a".repeat(40)}` };
    expect(check(edge).ok).toBe(true); // 40 字是上限，剛好通過
  });

  it("runCheck 對壞的 placement 結束碼 1，訊息不印出設定值", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "deploy-gate-placement-"));
    try {
      const c = filled();
      c.placement = { mode: "smart", hint: "secret-looking-hint-value" };
      const file = path.join(dir, "wrangler.jsonc");
      writeFileSync(file, JSON.stringify(c), "utf-8");
      const r = runCheck(file, LIBRARY_INDEX_PATH);
      expect(r.exitCode).toBe(1);
      expect(r.stderr.join("\n")).toContain("placement");
      expect(r.stderr.join("\n")).not.toContain("secret-looking-hint-value");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("其他一律檢查的項目", () => {
  it("workers_dev 不是 true（沒有自訂網域時）→ 失敗", () => {
    for (const v of [false, undefined]) {
      const c = real();
      if (v === undefined) delete c.workers_dev;
      else c.workers_dev = v;
      expect(problemsOf(c)).toContain("workers_dev");
    }
  });

  it("preview_urls 不是 false（沒寫、true）→ 失敗", () => {
    const missing = real();
    delete missing.preview_urls;
    expect(problemsOf(missing)).toContain("preview_urls");
    const on = real();
    on.preview_urls = true;
    expect(problemsOf(on)).toContain("preview_urls");
  });

  it("observability 開啟或沒寫 → 失敗", () => {
    const on = real();
    on.observability = { enabled: true };
    expect(problemsOf(on)).toContain("observability");
    const missing = real();
    delete missing.observability;
    expect(problemsOf(missing)).toContain("observability");
  });

  it("出現本機略過驗證的變數（在 vars 或其他地方）→ 失敗", () => {
    const c = real();
    c.vars["ACCESS_LOCAL_BYPASS"] = "x";
    expect(problemsOf(c)).toContain("ACCESS_LOCAL_BYPASS");
    expect(problemsOf(real(), JSON.stringify(real()) + " local-dev-only")).toContain("ACCESS_LOCAL_BYPASS");
  });

  it("vars 放了金鑰或鹽值（任何名稱含 KEY、SALT、TOKEN、SECRET、PASSWORD）→ 失敗，而且訊息只有鍵名、沒有值", () => {
    for (const name of ["GEMINI_API_KEY", "DAILY_COUNTER_SALT", "CF_API_TOKEN", "SOME_SECRET", "DB_PASSWORD"]) {
      const c = real();
      c.vars[name] = "value-that-must-not-be-printed";
      const text = problemsOf(c);
      expect(text, name).toContain(name);
      expect(text, name).not.toContain("value-that-must-not-be-printed");
    }
  });

  it("main 不是 src/index.ts → 失敗", () => {
    for (const main of ["sample/entry.ts", "demo/entry.ts", "src/other.ts"]) {
      const c = real();
      c.main = main;
      expect(check(c).ok, main).toBe(false);
    }
  });

  it("設定檔的文字含 sample、demo、library_ok（不分大小寫）→ 失敗", () => {
    for (const word of ["sample", "Demo", "library_ok", "SAMPLE"]) {
      expect(problemsOf(real(), JSON.stringify(real()) + word)).toContain("sample");
    }
  });

  it("限流少一個、名稱不對 → 失敗", () => {
    const one = real();
    one.ratelimits = [one.ratelimits[0]];
    expect(problemsOf(one)).toContain("ratelimits");
    const renamed = real();
    renamed.ratelimits[1].name = "OTHER";
    expect(problemsOf(renamed)).toContain("ratelimits");
  });

  it("每日計數的 Durable Object binding 或 SQLite migration 缺少、用舊的 new_classes → 失敗", () => {
    const noBinding = real();
    delete noBinding.durable_objects;
    expect(problemsOf(noBinding)).toContain("DAILY_COUNTER");
    const noMigration = real();
    delete noMigration.migrations;
    expect(problemsOf(noMigration)).toContain("new_sqlite_classes");
    const legacy = real();
    legacy.migrations = [{ tag: "v1", new_classes: ["DailyCounter"] }];
    expect(problemsOf(legacy)).toContain("new_sqlite_classes");
  });

  it("有 KV、D1、R2、queues、vectorize → 失敗（我們只保存每日計數）", () => {
    for (const key of ["kv_namespaces", "d1_databases", "r2_buckets", "queues", "vectorize"]) {
      const c = real();
      c[key] = [{}];
      expect(problemsOf(c), key).toContain(key);
    }
  });

  it("設定檔最外層不是物件、不是合法的 JSON → 失敗", () => {
    expect(checkConfig([], "[]").ok).toBe(false);
    expect(checkConfig(null, "null").ok).toBe(false);
  });

  it("有自訂網域（routes）時不強制 workers_dev: true（目前沒有用，但規則本身這樣寫）", () => {
    const c = real();
    c.routes = [{ pattern: "example.test/*" }];
    delete c.workers_dev;
    expect(problemsOf(c)).not.toContain("workers_dev");
  });
});

describe("命令列的結果（runCheck）", () => {
  function withConfig<T>(config: unknown | string, run: (file: string) => T): T {
    const dir = mkdtempSync(path.join(tmpdir(), "sop-check-"));
    try {
      const file = path.join(dir, "wrangler.jsonc");
      writeFileSync(file, typeof config === "string" ? config : JSON.stringify(config));
      return run(file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("通過時結束碼 0；closed 時明講「fail closed」；filled 時提醒要和後台核對", () => {
    const closed = withConfig(real(), runCheck);
    expect(closed.exitCode).toBe(0);
    expect(closed.stdout.join("\n")).toContain("fail closed");
    const open = withConfig(filled(), runCheck);
    expect(open.exitCode).toBe(0);
    expect(open.stdout.join("\n")).toContain("人工確認");
  });

  it("失敗時結束碼 1、說明沒有部署，而且完全不印設定值", () => {
    const c = filled();
    c.vars.ACCESS_AUD = "short";
    c.vars.DAILY_COUNTER_SALT = "value-that-must-not-be-printed";
    const r = withConfig(c, runCheck);
    expect(r.exitCode).toBe(1);
    const output = [...r.stdout, ...r.stderr].join("\n");
    expect(output).toContain("沒有部署");
    for (const secret of ["value-that-must-not-be-printed", HOST, TEAM, "short"]) expect(output).not.toContain(secret);
  });

  it("讀不到檔案、不是 JSON → 結束碼 1", () => {
    expect(runCheck(path.join(tmpdir(), "sop-check-not-here", "wrangler.jsonc")).exitCode).toBe(1);
    expect(withConfig("{ not json", runCheck).exitCode).toBe(1);
  });

  it("接受整行的 // 註解（wrangler 允許；其他測試直接 JSON.parse 所以現在的檔案沒有）", () => {
    const text = "// 說明\n" + JSON.stringify(real());
    expect(withConfig(text, runCheck).exitCode).toBe(0);
  });

  it("OKF：缺少 library/index.md → 結束碼 1、說明沒有部署；真的 library/ 有 index.md", () => {
    const missing = path.join(tmpdir(), "sop-check-no-index", "index.md");
    const r = withConfig(real(), (file) => runCheck(file, missing));
    expect(r.exitCode).toBe(1);
    expect(r.stderr.join("\n")).toContain("缺少 library/index.md");
    expect(r.stderr.join("\n")).toContain("沒有部署");
    expect(existsSync(LIBRARY_INDEX_PATH)).toBe(true);
    expect(path.basename(path.dirname(LIBRARY_INDEX_PATH))).toBe("library");
  });
});

describe("package.json：部署指令一定先跑檢查", () => {
  it("check:config 存在，而且只是跑檢查腳本", () => {
    expect(scripts["check:config"]).toBe("tsx scripts/check-deploy-config.ts");
  });

  it("deploy 與 deploy:dry-run 的第一步是 npm run check:config，接著用 library/ 重新建置，再用 wrangler.jsonc 部署", () => {
    expect(scripts["deploy"]).toBe("npm run check:config && npm run build:library && wrangler deploy -c wrangler.jsonc");
    expect(scripts["deploy:dry-run"]).toBe("npm run check:config && npm run build:library && wrangler deploy -c wrangler.jsonc --dry-run");
  });

  it("部署指令不含 demo、sample、本機略過驗證的變數、ALLOWED_HOSTS、金鑰或鹽值", () => {
    for (const name of ["deploy", "deploy:dry-run", "check:config"]) {
      expect(scripts[name], name).not.toMatch(/demo|sample|LOCAL_BYPASS|local-dev-only|ALLOWED_HOSTS|API_KEY|SALT|--var/i);
    }
  });

  it("檢查腳本不呼叫 wrangler、也不連網路", () => {
    const text = read("scripts/check-deploy-config.ts");
    const code = text.split(/\r?\n/).filter((l) => !l.trim().startsWith("//")).join("\n");
    expect(code).not.toMatch(/child_process|spawn|exec\(|execSync|\bfetch\b|https?\.request|node:net|node:http/);
  });
});

describe("名單不進 repo：這幾個檔案裡沒有任何 email 樣式的字串", () => {
  const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
  const files = ["wrangler.jsonc", "scripts/check-deploy-config.ts", "test/deploy-gate.test.ts", "package.json"];

  it("wrangler.jsonc、檢查腳本、這個測試檔、package.json", () => {
    for (const f of files) expect(EMAIL.test(read(f)), f).toBe(false);
  });

  it("docs/deployment.md（如果已經寫好）也沒有", () => {
    const doc = path.join(ROOT, "docs", "deployment.md");
    if (existsSync(doc)) expect(EMAIL.test(readFileSync(doc, "utf-8")), "docs/deployment.md").toBe(false);
  });

  it("掃描器本身有效：抓得到 email 樣式", () => {
    expect(EMAIL.test("someone" + "@" + "example.test")).toBe(true);
    expect(EMAIL.test("沒有 at 符號的文字")).toBe(false);
  });
});
