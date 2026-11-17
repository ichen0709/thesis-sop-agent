// 階段 5 腳本的隔離檢查：真實呼叫的腳本只能由使用者手動執行，不能被測試、建置或任何指令自動帶起來。
//
// - live-check.ts（會碰網路、環境變數、檔案系統的進入點）不被 Vitest 執行，也不被任何測試匯入。
// - 離線測試只用假的 send：不碰網路，也不讀 .dev.vars。
// - src/ 不匯入 scripts/。
// - live-lib.ts（被測試的邏輯）本身不含網路、環境變數、檔案系統、console。
// - package.json 沒有任何會自動執行它的指令。
// - 原始樣本資料夾被 git 忽略。

import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const WORKER = fileURLToPath(new URL("..", import.meta.url));
const ROOT = path.resolve(WORKER, "..");
const read = (rel: string) => readFileSync(path.join(WORKER, rel), "utf-8");

function walk(dir: string, filter: (file: string) => boolean, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".live-samples") continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, filter, out);
    else if (filter(full)) out.push(full);
  }
  return out;
}

const rel = (file: string) => path.relative(WORKER, file).replaceAll("\\", "/");
/** 把註解拿掉再比對，避免說明文字裡提到的詞造成誤判。 */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("live-check.ts 不會被 Vitest 執行", () => {
  it("Vitest 只收 test/ 底下的 .test.ts；scripts/ 不在範圍內", () => {
    const config = read("vitest.config.ts");
    expect(config).toMatch(/include:\s*\["test\/\*\*\/\*\.test\.ts"\]/);
    expect(config).not.toMatch(/setupFiles|globalSetup|globalTeardown|workspace|projects/);
  });

  it("live-check.ts 不在 test/ 底下，檔名也不是 .test.ts，裡面沒有測試語法", () => {
    const file = path.join(WORKER, "scripts", "live-check.ts");
    expect(statSync(file).isFile()).toBe(true);
    expect(file).not.toMatch(/\.test\.|\.spec\./);
    expect(code(read("scripts/live-check.ts"))).not.toMatch(/(?<![.\w])(describe|it|test|expect|beforeAll|vi)\s*[.(]/);
  });

  it("沒有任何測試匯入 live-check（靜態匯入、動態匯入、require 都不行）", () => {
    const importer = /(from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)["'`][^"'`]*live-check/;
    const offenders = walk(path.join(WORKER, "test"), (f) => /\.ts$/.test(f))
      .filter((f) => importer.test(code(readFileSync(f, "utf-8"))))
      .map(rel);
    expect(offenders).toEqual([]);
  });

  it("live-check.ts 只在「直接執行這個檔案」時才跑，被匯入時什麼都不做", () => {
    const text = code(read("scripts/live-check.ts"));
    expect(text).toMatch(/const isEntry = process\.argv\[1\] !== undefined && path\.resolve\(process\.argv\[1\]\) === fileURLToPath\(import\.meta\.url\);/);
    // main() 與事件處理都在 if (isEntry) 裡
    const afterGuard = text.slice(text.indexOf("if (isEntry)"));
    expect(afterGuard).toContain("main().then(");
    expect(afterGuard).toContain('process.on("uncaughtException"');
    expect(text.slice(0, text.indexOf("if (isEntry)"))).not.toMatch(/main\(\)\.then|process\.on\(/);
  });

  it("live-check.ts 不呼叫 process.exit()：只設定 process.exitCode，讓事件迴圈自然結束（避免 Windows 的 libuv 斷言）", () => {
    const text = code(read("scripts/live-check.ts"));
    expect(text).not.toMatch(/process\.exit\s*\(/);
    expect(text.match(/process\.exitCode\s*=/g)?.length).toBe(2); // 正常結束碼、意外錯誤
    expect(text).not.toMatch(/setTimeout|setInterval|unref|AbortSignal\.timeout/); // 進入點不自己建立計時器
  });

  it("live-lib.ts 的計時器只由 SignalScope 建立（不用 AbortSignal.timeout），而且只在 runStep 的 finally 裡 dispose", () => {
    const text = code(read("scripts/live-lib.ts"));
    expect(text).not.toMatch(/AbortSignal\.timeout/);
    expect(text.match(/timers\.setTimeout\(/g)?.length).toBe(2); // SignalScope 一處、第 4、5 步預設的等待函式一處（測試會注入立刻返回的版本）
    expect(text.match(/globalThis\.setTimeout\(/g)?.length).toBe(1); // 只有預設計時器的實作
    expect(text).toMatch(/finally\s*\{\s*scope\.dispose\(\);\s*\}/);
  });

  it("live-check.ts 不直接 console 輸出，也沒有把環境變數或金鑰拿去輸出", () => {
    const text = code(read("scripts/live-check.ts"));
    expect(text).not.toMatch(/console\./);
    expect(text).not.toMatch(/GEMINI_API_KEY/); // 金鑰變數名稱只在 live-lib.ts 的 runStep 用，這裡只把整個 env 傳進去
    expect(text.match(/process\.stdout\.write\(/g)?.length).toBe(2); // 一個是 out，一個是意外錯誤的固定訊息
    expect(text).toContain('out: (text) => void process.stdout.write(text),');
  });
});

describe("離線測試不碰網路、不碰 .dev.vars", () => {
  const liveTests = ["test/live-lib.test.ts", "test/live-isolation.test.ts", "test/deny-rules.test.ts", "test/live-exit.test.ts", "test/live-e2e.test.ts", "test/live-questions.test.ts", "test/live-helpers.ts"];

  it("階段 5 的測試檔沒有 fetch、沒有網路模組、沒有讀 .dev.vars 的程式", () => {
    for (const file of liveTests) {
      const text = code(read(file));
      expect(text, file).not.toMatch(/\bfetch\s*\(/);
      expect(text, file).not.toMatch(/node:(http|https|net|tls|dgram|dns|http2)\b/);
      expect(text, file).not.toMatch(/(readFile|readFileSync|createReadStream|openSync|readdirSync)\([^)]*dev\.vars(?!\.example)/);
      if (file !== "test/live-isolation.test.ts") {
        // 這個檔案自己的規則樣式裡含有這些字，所以只檢查其他檔案
        expect(text, file).not.toMatch(/--env-file/);
        expect(text, file).not.toMatch(/loadEnvFile|dotenv/);
      }
    }
  });

  it("live-lib.test.ts 讀的檔案只有假文件庫 tests/fixtures/library_ok 與樣本檔", () => {
    const text = code(read("test/live-lib.test.ts"));
    expect(text).toContain("tests/fixtures/library_ok/");
    expect(text).not.toMatch(/dev\.vars|["'/][.]env/);
  });

  it("整個 test/ 底下沒有任何測試讀 worker/.dev.vars（讀檔指令的參數裡不會出現它）", () => {
    const offenders = walk(path.join(WORKER, "test"), (f) => /\.ts$/.test(f) && !liveTests.some((l) => f.endsWith(l.slice(5))))
      .filter((f) => /(readFile|readFileSync|createReadStream|openSync)\([^)]*dev\.vars(?!\.example)/.test(code(readFileSync(f, "utf-8"))))
      .map(rel);
    expect(offenders).toEqual([]);
  });
});

describe("依賴方向", () => {
  it("src/ 底下沒有任何檔案匯入 scripts/（連動態匯入與 require 都沒有）", () => {
    const files = walk(path.join(WORKER, "src"), (f) => /\.(ts|js|mjs|json)$/.test(f));
    const offenders = files.filter((f) => /(from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)["'`][^"'`]*\bscripts\//.test(code(readFileSync(f, "utf-8")))).map(rel);
    expect(files.length).toBeGreaterThan(10);
    expect(offenders).toEqual([]);
  });

  it("live-lib.ts 不含網路、環境變數、檔案系統、子行程、console，也沒有 .dev.vars", () => {
    const text = code(read("scripts/live-lib.ts"));
    expect(text).not.toMatch(/\bfetch\s*\(/);
    expect(text).not.toMatch(/\bprocess\b/);
    expect(text).not.toMatch(/\bconsole\b/);
    expect(text).not.toMatch(/node:(fs|child_process|http|https|net|path|os)\b/);
    expect(text).not.toMatch(/import\.meta/);
    expect(text).not.toMatch(/dev\.vars/);
    expect(text).not.toMatch(/\b(readFile|writeFile|createReadStream|execSync|spawn)\w*\s*\(/);
  });

  it("live-e2e.ts 與 live-questions.ts 也不含網路、環境變數、檔案系統、console；時鐘與等待一律注入（沒有 Date、setTimeout、performance）", () => {
    for (const file of ["scripts/live-e2e.ts", "scripts/live-questions.ts"]) {
      const text = code(read(file));
      expect(text, file).not.toMatch(/\bfetch\s*\(/);
      expect(text, file).not.toMatch(/\bprocess\b/);
      expect(text, file).not.toMatch(/\bconsole\b/);
      expect(text, file).not.toMatch(/node:(fs|child_process|http|https|net|path|os)\b/);
      expect(text, file).not.toMatch(/import\.meta/);
      expect(text, file).not.toMatch(/dev\.vars/);
      expect(text, file).not.toMatch(/\b(Date|performance)\b|setTimeout|setInterval|AbortSignal\.timeout/);
    }
  });

  it("live-e2e.ts 不匯入 live-check.ts，也不在載入時執行任何東西（只有函式與常數）", () => {
    const text = code(read("scripts/live-e2e.ts"));
    expect(text).not.toMatch(/(from\s*|import\s*\(\s*)["'`][^"'`]*live-check/);
    expect(text).not.toMatch(/^(await |void |main|run[A-Z])/m);
  });

  it("原始回應檔（raw/）不會被讀：進入點的 read 只接受 clean/ 底下的 .json", () => {
    const text = code(read("scripts/live-check.ts"));
    expect(text).toContain("^clean\\/");
    expect(text).not.toMatch(/raw/);
  });

  it("重試只存在於實測腳本：src/ 底下沒有任何重試、退避相關的程式（正式 Worker 不重試）", () => {
    const files = walk(path.join(WORKER, "src"), (f) => /\.(ts|js|mjs)$/.test(f)).filter((f) => !f.includes("generated"));
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      const text = code(readFileSync(file, "utf-8"));
      expect(text, rel(file)).not.toMatch(/retr(y|ies|ied|ying)|backoff|重試|重送/i);
    }
  });

  it("重試的程式只在 live-e2e.ts 與 live-lib.ts（命令列旗標），而且預設關閉", () => {
    expect(code(read("scripts/live-lib.ts"))).toContain("retry503: 0, retryWait: 30");
    for (const file of ["scripts/live-check.ts", "scripts/live-questions.ts"]) expect(code(read(file)), file).not.toMatch(/retry/i);
  });

  it("live-lib.ts 的金鑰只從傳進來的 env 物件取，而且全檔只有一處", () => {
    const text = code(read("scripts/live-lib.ts"));
    expect(text.match(/GEMINI_API_KEY/g)?.length).toBe(1);
    expect(text).toContain('deps.env["GEMINI_API_KEY"]');
  });

  it("live-lib.ts 只經由 Reporter 輸出：沒有直接呼叫 deps.out 以外的輸出，且 deps.out 只在 createReporter 的呼叫處", () => {
    const text = code(read("scripts/live-lib.ts"));
    expect(text.match(/deps\.out/g)?.length).toBe(1);
    expect(text.match(/\bout\(/g)?.length).toBe(1);
  });
});

describe("package.json 與設定：沒有任何會自動執行它的指令", () => {
  const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string>; bin?: unknown; [k: string]: unknown };

  it("沒有任何指令提到 live-check 或 live-lib 或 .live-samples", () => {
    for (const [name, command] of Object.entries(pkg.scripts)) {
      expect(command, name).not.toMatch(/live-check|live-lib|live-samples|--env-file/);
    }
  });

  it("沒有生命週期指令（pre／post／install／prepare 一律不存在），所以任何 npm 指令都不會順帶執行別的東西", () => {
    const names = Object.keys(pkg.scripts);
    expect(names.filter((n) => /^(pre|post)/.test(n) || ["install", "prepare", "prepublish", "prepublishOnly", "prepack", "postpack", "dependencies", "version", "uninstall"].includes(n))).toEqual([]);
  });

  it("test、check、typecheck 的內容固定（不經過 live-check）", () => {
    expect(pkg.scripts["test"]).toBe("vitest run");
    expect(pkg.scripts["typecheck"]).toBe("npm run build:library && tsc --noEmit");
    expect(pkg.scripts["check"]).toBe("npm run typecheck && npm run test");
    expect(pkg).not.toHaveProperty("bin");
  });

  it("typecheck 只編譯 scripts/，不執行它（tsc --noEmit）", () => {
    expect(JSON.parse(read("tsconfig.json")).compilerOptions.noEmit).toBe(true);
  });
});

describe("樣本資料夾被 git 忽略", () => {
  const ignored = (p: string) => {
    try {
      execFileSync("git", ["check-ignore", "-q", p], { cwd: ROOT, stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  };

  it(".gitignore 有 worker/.live-samples/，raw 與 clean 底下的檔案都被忽略", () => {
    expect(readFileSync(path.join(ROOT, ".gitignore"), "utf-8")).toContain("worker/.live-samples/");
    for (const p of ["worker/.live-samples/raw/step3-response.json", "worker/.live-samples/clean/step3-interaction.json", "worker/.live-samples/raw/step3-request.json"]) {
      expect(ignored(p), p).toBe(true);
    }
  });

  it("對照組：一般的測試檔沒有被忽略（確認 check-ignore 的判斷有效）", () => {
    expect(ignored("worker/test/live-isolation.test.ts")).toBe(false);
  });
});
