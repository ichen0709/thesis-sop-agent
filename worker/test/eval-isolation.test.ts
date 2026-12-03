// 提示詞評測腳本的隔離檢查：只能由使用者手動執行，不被測試、建置或任何 npm 指令帶起來；
// 純邏輯 eval-lib.ts 不碰檔案系統、網路、環境變數；src/ 不匯入它們；保留驗證題與結果不進 git。

import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const WORKER = fileURLToPath(new URL("..", import.meta.url));
const ROOT = path.resolve(WORKER, "..");
const read = (rel: string) => readFileSync(path.join(WORKER, rel), "utf-8");
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
const ENTRIES = ["scripts/eval-gemini.ts", "scripts/eval-score.ts"];

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".live-samples" || name === "generated") continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|js|mjs|json)$/.test(full)) out.push(full);
  }
  return out;
}

describe("評測腳本只由使用者手動執行", () => {
  it("沒有任何測試匯入進入點（eval-gemini、eval-score）", () => {
    const importer = /(from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)["'`][^"'`]*eval-(gemini|score)/;
    const offenders = walk(path.join(WORKER, "test")).filter((f) => importer.test(code(readFileSync(f, "utf-8"))));
    expect(offenders).toEqual([]);
  });

  it("進入點只在直接執行時才跑；用 process.exitCode，不呼叫 process.exit()", () => {
    for (const file of ENTRIES) {
      const text = code(read(file));
      expect(text, file).toMatch(/const isEntry = process\.argv\[1\] !== undefined && path\.resolve\(process\.argv\[1\]\) === fileURLToPath\(import\.meta\.url\);/);
      expect(text, file).not.toMatch(/process\.exit\(/);
      expect(text, file).not.toMatch(/console\./);
    }
  });

  it("package.json 沒有任何指令提到評測腳本或 eval/", () => {
    const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    for (const [name, command] of Object.entries(pkg.scripts)) expect(command, name).not.toMatch(/eval-|eval\/|run_claude/);
  });

  it("src/ 底下沒有任何檔案匯入評測腳本", () => {
    const offenders = walk(path.join(WORKER, "src")).filter((f) => /["'`][^"'`]*eval-(lib|gemini|score)/.test(code(readFileSync(f, "utf-8"))));
    expect(offenders).toEqual([]);
  });
});

describe("eval-lib.ts 是純邏輯", () => {
  const text = code(read("scripts/eval-lib.ts"));

  it("不含網路、檔案系統、子行程、環境變數存取、console、計時器", () => {
    expect(text).not.toMatch(/\bfetch\s*\(/);
    expect(text).not.toMatch(/node:(fs|http|https|net|tls|child_process|dns)\b/);
    expect(text).not.toMatch(/process\./);
    expect(text).not.toMatch(/console\./);
    expect(text).not.toMatch(/setTimeout|setInterval|Date\.now|new Date\(/);
    expect(text).not.toMatch(/dev\.vars/);
  });

  it("沒加 --yes 時在建立模型之前就結束（計畫 → need_yes → 才讀金鑰）", () => {
    const fn = text.slice(text.indexOf("export async function runGeminiEval"));
    const yes = fn.indexOf("if (!o.yes)");
    expect(yes).toBeGreaterThan(0);
    expect(fn.indexOf("GEMINI_API_KEY")).toBeGreaterThan(yes);
    expect(fn.indexOf("createGeminiModel")).toBeGreaterThan(yes);
    const score = text.slice(text.indexOf("export function runScore"));
    expect(score.indexOf("if (!yes)")).toBeLessThan(score.indexOf("write("));
  });
});

describe("進入點的讀檔範圍", () => {
  it("eval-gemini.ts 不開 .dev.vars（金鑰只從 --env-file 載入的環境變數取得），也不讀 raw_docs", () => {
    const text = code(read("scripts/eval-gemini.ts"));
    expect(text).not.toMatch(/dev\.vars|raw_docs|loadEnvFile|dotenv/);
    expect(text).toMatch(/const READABLE = new Set\(\["eval\/questions\.json", "eval\/holdout\.json", "data\/stages\.json", "data\/contact\.json", "config\.toml"\]\);/);
  });

  it("eval-score.ts 不讀環境變數、不建立模型", () => {
    const text = code(read("scripts/eval-score.ts"));
    expect(text).not.toMatch(/process\.env|createGeminiModel|runGeminiEval|dev\.vars/);
  });

  it("run_claude.py 沒加 --yes 只印計畫：--yes 是預設關閉的旗標，而且在建立 runner 之前檢查", () => {
    const py = readFileSync(path.join(ROOT, "eval", "run_claude.py"), "utf-8");
    expect(py).toMatch(/ap\.add_argument\("--yes", action="store_true"\)/);
    expect(py.indexOf("if not args.yes:")).toBeGreaterThan(0);
    expect(py.indexOf("if not args.yes:")).toBeLessThan(py.indexOf("SubprocessRunner("));
    expect(py).not.toMatch(/dev\.vars|ANTHROPIC_API_KEY|raw_docs/);
  });
});

describe("git", () => {
  it("保留驗證題與評測結果都被忽略；題庫本身沒有被忽略", () => {
    const ignored = (rel: string) => {
      try {
        execFileSync("git", ["check-ignore", "-q", rel], { cwd: ROOT });
        return true;
      } catch {
        return false;
      }
    };
    expect(ignored("eval/holdout.json")).toBe(true);
    expect(ignored("worker/.live-samples/eval/x/raw.json")).toBe(true);
    expect(ignored("worker/.live-samples/eval/x/scores.json")).toBe(true);
    expect(ignored("eval/questions.json")).toBe(false);
    expect(ignored("eval/run_claude.py")).toBe(false);
  });
});
