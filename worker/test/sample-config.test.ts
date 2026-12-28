// 範例文件庫（npm run dev:sample）：真的 Gemini ＋ tests/fixtures/library_ok 的範例文件。
// 這裡確認：它不會被部署帶走、設定與正式設定沒有分歧、入口沒有假模型的開關、啟動時有提示。
// 只讀檔，不執行 wrangler、不呼叫任何 API。

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const WORKER = fileURLToPath(new URL("..", import.meta.url));
const ROOT = path.resolve(WORKER, "..");
const read = (rel: string) => readFileSync(path.join(WORKER, rel), "utf-8");
const stripComments = (text: string) => text.split(/\r?\n/).filter((l) => !/^\s*\/\//.test(l)).join("\n");
const scripts: Record<string, string> = JSON.parse(read("package.json")).scripts;

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "generated" ? [] : tsFiles(full);
    return e.name.endsWith(".ts") ? [full] : [];
  });
}

describe("部署不會帶到範例文件庫", () => {
  const deployish = Object.entries(scripts).filter(([name, value]) => /deploy|publish/.test(name) || /wrangler\s+(deploy|publish|versions)/.test(value));

  it("deploy、deploy:dry-run、build:library、typecheck 的指令都不含 sample，也不帶 --library／--out", () => {
    expect(deployish.length).toBeGreaterThanOrEqual(2);
    for (const [name, value] of deployish) expect(/sample/i.test(name + " " + value), name).toBe(false);
    for (const name of ["build:library", "typecheck", "deploy", "deploy:dry-run"]) {
      expect(scripts[name], name).not.toMatch(/sample|--library|--out/);
    }
  });

  it("deploy 先用 library/ 重新建置（build:library 沒帶參數 → 預設 library/ 與 src/generated），再用 wrangler.jsonc 部署", () => {
    expect(scripts["deploy"]).toBe("npm run check:config && npm run build:library && wrangler deploy -c wrangler.jsonc"); // 預期值變更：前面多了部署前檢查（階段 7）
    expect(scripts["build:library"]).toBe("tsx scripts/build-library.ts");
  });

  it("只有 dev:sample 引用 wrangler.sample.jsonc 與 sample/generated，而且輸出到 sample/generated、不是 src/generated", () => {
    const users = Object.entries(scripts).filter(([, v]) => /sample/i.test(v)).map(([k]) => k);
    expect(users).toEqual(["dev:sample"]);
    expect(scripts["dev:sample"]).toContain("-c wrangler.sample.jsonc");
    expect(scripts["dev:sample"]).toContain("--library ../tests/fixtures/library_ok");
    expect(scripts["dev:sample"]).toContain("--out sample/generated");
    expect(scripts["dev:sample"]).not.toContain("src/generated");
    expect(scripts["dev:sample"]).not.toContain("--library ../library");
  });

  it("dev、build、typecheck、test、check、deploy 都沒有指到範例設定", () => {
    for (const name of ["dev", "build:library", "typecheck", "test", "check", "deploy", "deploy:dry-run"]) {
      expect(scripts[name], name).not.toMatch(/wrangler\.sample/);
    }
  });

  it("wrangler.jsonc 不含 sample，進入點仍是 src/index.ts", () => {
    const text = read("wrangler.jsonc");
    expect(/sample/i.test(text)).toBe(false);
    expect(JSON.parse(text).main).toBe("src/index.ts");
  });

  it("src/ 沒有任何檔案引用 sample/（範例檔案不在正式打包的依賴裡）", () => {
    const bad = tsFiles(path.join(WORKER, "src"))
      .filter((f) => /from\s+["'][^"']*sample\//.test(readFileSync(f, "utf-8")) || /sample\/(entry|generated)/.test(readFileSync(f, "utf-8")))
      .map((f) => path.relative(WORKER, f));
    expect(bad).toEqual([]);
  });

  it("範例的建置產出被 git 忽略（不會被 commit）", () => {
    const ignore = readFileSync(path.join(ROOT, ".gitignore"), "utf-8");
    expect(ignore).toMatch(/^worker\/sample\/generated\/$/m);
  });

  it("範例的建置產出不在 tsc 的檢查範圍（檔案可能不存在），與示範入口的處理一致", () => {
    const exclude: string[] = JSON.parse(read("tsconfig.json")).exclude;
    expect(exclude).toContain("sample/generated");
    expect(exclude).toContain("sample/entry.ts");
  });
});

describe("dev:sample 的本機略過驗證條件與 dev 相同（只在本機）", () => {
  it("只含 localhost／127.0.0.1 的 ALLOWED_HOSTS、綁定 127.0.0.1、埠號 8787、帶 ACCESS_LOCAL_BYPASS", () => {
    const script = scripts["dev:sample"]!;
    const hosts = /--var "ALLOWED_HOSTS:([^"]+)"/.exec(script)?.[1]?.split(",") ?? [];
    expect(hosts.length).toBeGreaterThan(0);
    for (const host of hosts) {
      expect(["localhost", "127.0.0.1"]).toContain(host.split(":")[0]);
      expect(host.split(":")[1]).toBe("8787");
    }
    expect(script).toContain("--ip 127.0.0.1");
    expect(script).toContain("--port 8787");
    expect(script).toContain("--var ACCESS_LOCAL_BYPASS:local-dev-only");
  });

  it("不帶假的鹽值或金鑰（鹽值與金鑰都讀本機的開發設定，由使用者自己填）", () => {
    expect(scripts["dev:sample"]).not.toMatch(/DAILY_COUNTER_SALT|GEMINI_API_KEY|--var [A-Z_]*(KEY|SALT|TOKEN)/);
  });
});

describe("範例設定與正式設定沒有分歧", () => {
  const prod = JSON.parse(read("wrangler.jsonc"));
  const sample = JSON.parse(stripComments(read("wrangler.sample.jsonc")));

  // 預期值變更（階段 7）：正式設定多了 workers_dev、preview_urls，ALLOWED_HOSTS 與 ACCESS 兩個值會依部署環境填入，
  // 這些項目現在也列為「允許不同」；其餘（限流、Durable Object、migration、其他 vars、observability）仍逐項相同。
  it("只有 name、main、workers_dev、preview_urls、ALLOWED_HOSTS 與 ACCESS 兩個值、限流的 namespace_id 不同，其餘逐項相同", () => {
    const normalize = (c: Record<string, any>) => ({
      ...c,
      name: "-",
      main: "-",
      workers_dev: "-",
      preview_urls: "-",
      vars: { ...c["vars"], ALLOWED_HOSTS: "-", ACCESS_TEAM_DOMAIN: "-", ACCESS_AUD: "-" },
      ratelimits: c["ratelimits"].map((r: Record<string, unknown>) => ({ ...r, namespace_id: "-" })),
    });
    expect(normalize(sample)).toEqual(normalize(prod));
    expect(sample.name).not.toBe(prod.name);
    expect(sample.main).toBe("sample/entry.ts");
    const ids = [...prod.ratelimits, ...sample.ratelimits].map((r: { namespace_id: string }) => r.namespace_id);
    expect(new Set(ids).size).toBe(ids.length); // 本機的限流計數不共用
  });

  it("限流與每日計數都在：每分鐘 6／8（與正式設定相同）、Durable Object binding 與 SQLite migration", () => {
    expect(sample.ratelimits.map((r: { simple: { limit: number } }) => r.simple.limit)).toEqual([6, 8]);
    expect(sample.durable_objects.bindings).toEqual([{ name: "DAILY_COUNTER", class_name: "DailyCounter" }]);
    expect(sample.migrations).toEqual([{ tag: "v1", new_sqlite_classes: ["DailyCounter"] }]);
  });

  it("沒有 ACCESS_LOCAL_BYPASS（連名稱都沒有）、沒有金鑰或鹽值", () => {
    const text = read("wrangler.sample.jsonc");
    expect(text).not.toContain("ACCESS_LOCAL_BYPASS");
    expect(text).not.toContain("local-dev-only");
    expect(Object.keys(sample.vars).filter((k) => /KEY|SALT|SECRET|TOKEN/i.test(k))).toEqual([]);
  });

  it("頂端有醒目的警告：不可以部署、只給 dev:sample、範例文件庫", () => {
    const lines = read("wrangler.sample.jsonc").split(/\r?\n/);
    expect(lines[0]).toMatch(/^\/\//);
    const header = lines.slice(0, 8).join("\n");
    for (const word of ["警告", "不可以部署", "dev:sample", "範例文件庫", "wrangler.jsonc"]) expect(header).toContain(word);
  });
});

describe("sample/entry.ts：真的 Gemini、沒有假模型的開關、啟動有提示", () => {
  const entry = read("sample/entry.ts");
  const code = entry.split(/\r?\n/).filter((l) => !l.trim().startsWith("//")).join("\n");

  it("沒有 fake／mock／stub／demo 這類字，也沒有切換模型來源的變數", () => {
    expect(/fake|mock|stub|demo/i.test(code)).toBe(false);
    expect(code).not.toMatch(/(FAKE|MOCK|STUB|DEMO|DUMMY)_[A-Z_]*|MODEL_MODE|USE_[A-Z_]*MODEL/);
  });

  it("模型來自 modelFromEnv（和正式入口相同），沒有自己 new 任何模型", () => {
    expect(code).toContain("model: modelFromEnv(env, http)");
    expect(code).not.toMatch(/new \w*Model\b/);
  });

  it("不覆寫每日上限，也不傳其他和正式入口不同的選項：createHandler 的欄位與 src/index.ts 相同", () => {
    expect(code).not.toContain("dailyLimits");
    const keys = (text: string) => {
      const block = /createHandler\(\{([\s\S]*?)\}\);/.exec(text)![1]!;
      return [...block.matchAll(/^\s{6}(\w+):/gm)].map((m) => m[1]).sort();
    };
    expect(keys(code)).toEqual(keys(read("src/index.ts")));
  });

  it("文件庫來自 sample/generated，匯出 DailyCounter", () => {
    expect(code).toContain('from "./generated/library"');
    expect(code).toContain('from "./generated/data"');
    expect(code).toMatch(/export \{ DailyCounter \} from "\.\.\/src\/daily-counter-do";/);
  });

  it("啟動時印出一行明顯的提示，並帶專屬標記字串", () => {
    expect(entry).toContain('SAMPLE_NOTICE = "使用範例文件庫，非系辦文件"');
    expect(entry).toContain('SOP_SAMPLE_ONLY_MARKER = "SOP_SAMPLE_ONLY_MARKER_5c1e"');
    expect(code).toMatch(/console\.log\(`\$\{SOP_SAMPLE_ONLY_MARKER\}\\n\*\*\* \$\{SAMPLE_NOTICE\} \*\*\*`\);/);
  });
});
