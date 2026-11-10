// 假模型只能靠注入進入測試：正式程式碼裡不得有「用假模型」的開關或環境變數。
// 掃描範圍：src/（除了建置產出 generated/）與 wrangler.jsonc。示範用的程式在 demo/，正式設定不引用。

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const WORKER = fileURLToPath(new URL("..", import.meta.url));
const SRC = path.join(WORKER, "src");

function srcFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "generated" ? [] : srcFiles(full);
    return /\.(ts|js|json)$/.test(e.name) ? [full] : [];
  });
}

/** 這些字（不分大小寫、當作子字串）不得出現在正式程式碼與設定裡。 */
export const FORBIDDEN_WORDS = ["fake", "mock", "stub", "demo"];

/** 會切換模型來源的環境變數名稱。 */
export const SWITCH_NAMES = /(FAKE|MOCK|STUB|DEMO|DUMMY)_[A-Z_]*|MODEL_MODE|USE_[A-Z_]*MODEL|MODEL_(SOURCE|IMPL|BACKEND|PROVIDER)\b/;

export function findProblems(text: string): string[] {
  const lower = text.toLowerCase();
  const problems = FORBIDDEN_WORDS.filter((w) => lower.includes(w));
  if (SWITCH_NAMES.test(text)) problems.push("會切換模型來源的變數名稱");
  return problems;
}

// Env 型別允許的鍵。新增任何鍵都要刻意改這份名單（也就是要被看見）。
const ALLOWED_ENV_KEYS = [
  "ACCESS_AUD",
  "ACCESS_LOCAL_BYPASS",
  "ACCESS_TEAM_DOMAIN",
  "ALLOWED_HOSTS",
  "ASSETS",
  "GLOBAL_LIMITER",
  "MAX_BODY_BYTES",
  "MAX_QUESTION_CHARS",
  "USER_LIMITER",
];

describe("正式程式碼裡沒有「用假模型」的開關", () => {
  const files = srcFiles(SRC);
  const configText = readFileSync(path.join(WORKER, "wrangler.jsonc"), "utf-8");

  it("掃得到原始碼（掃描範圍沒有跑偏），而且沒有掃建置產出", () => {
    const names = files.map((f) => path.relative(SRC, f).replaceAll("\\", "/"));
    expect(names).toContain("handler.ts");
    expect(names).toContain("index.ts");
    expect(names.some((n) => n.startsWith("generated/"))).toBe(false);
  });

  it("src/ 的每個檔案都找不到 fake／mock／stub／demo 這類字", () => {
    const hits = files.flatMap((f) => findProblems(readFileSync(f, "utf-8")).map((p) => `${path.relative(WORKER, f)}: ${p}`));
    expect(hits).toEqual([]);
  });

  it("wrangler.jsonc 也找不到", () => {
    expect(findProblems(configText)).toEqual([]);
  });

  it("Env 型別的鍵只有允許的那幾個（沒有偷偷多一個開關）", () => {
    const env = readFileSync(path.join(SRC, "env.ts"), "utf-8");
    const block = /export interface Env \{([\s\S]*?)\n\}/.exec(env)![1]!;
    const keys = [...block.matchAll(/^\s{2}([A-Z_]+)\?:/gm)].map((m) => m[1]!).sort();
    expect(keys).toEqual(ALLOWED_ENV_KEYS);
  });

  it("wrangler.jsonc 的 vars 只有允許的鍵", () => {
    const vars = Object.keys(JSON.parse(configText).vars).sort();
    expect(vars).toEqual(["ACCESS_AUD", "ACCESS_TEAM_DOMAIN", "ALLOWED_HOSTS", "MAX_BODY_BYTES", "MAX_QUESTION_CHARS"]);
  });

  it("正式進入點是 src/index.ts，而且 src/ 沒有任何東西匯入 demo/", () => {
    expect(JSON.parse(configText).main).toBe("src/index.ts");
    const imports = files.flatMap((f) => [...readFileSync(f, "utf-8").matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]!));
    expect(imports.filter((i) => /demo/i.test(i))).toEqual([]);
  });

  it("index.ts 的模型在階段 3 是 null（還沒有接上任何真實客戶端）", () => {
    expect(readFileSync(path.join(SRC, "index.ts"), "utf-8")).toMatch(/model:\s*null/);
  });

  it("模型只能經由 ModelClient 介面注入：handler 的相依裡有 model，沒有任何用環境變數挑模型的程式", () => {
    const handler = readFileSync(path.join(SRC, "handler.ts"), "utf-8");
    expect(handler).toMatch(/model:\s*ModelClient\s*\|\s*null/);
    expect(handler).not.toMatch(/env\.[A-Z_]*MODEL/);
  });

  describe("掃描器本身有效：抓得到違規", () => {
    it("各種寫法", () => {
      expect(findProblems("const model = useFakeModel ? new FakeModel() : real;")).toContain("fake");
      expect(findProblems("class MockClient {}")).toContain("mock");
      expect(findProblems("const s = new StubModel();")).toContain("stub");
      expect(findProblems("import { DemoModel } from './demo-model'")).toContain("demo");
      expect(findProblems("if (env.USE_FAKE_MODEL) {}")).toContain("會切換模型來源的變數名稱");
      expect(findProblems("if (env.MODEL_MODE === 'x') {}")).toContain("會切換模型來源的變數名稱");
      expect(findProblems("env.USE_OFFLINE_MODEL")).toContain("會切換模型來源的變數名稱");
      expect(findProblems("env.MODEL_BACKEND")).toContain("會切換模型來源的變數名稱");
    });
    it("一般程式不會被誤抓", () => {
      expect(findProblems("export async function ask(deps: AskDeps) { return deps.model.call(r); }")).toEqual([]);
    });
  });
});
