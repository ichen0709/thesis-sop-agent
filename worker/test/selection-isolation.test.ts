// 選文件評測腳本的隔離：只由使用者手動執行、不讀保留驗證題庫、不讀 .dev.vars、不進 Worker 打包、除了入口的一個 fetch 沒有任何網路呼叫。
// 只讀原始碼文字，不執行腳本。

import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const WORKER = fileURLToPath(new URL("..", import.meta.url));
const read = (rel: string) => readFileSync(path.join(WORKER, ...rel.split("/")), "utf-8");
const code = (text: string) => text.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n"); // 去掉註解行

const LIB = read("scripts/selection-lib.ts");
const ENTRY = read("scripts/measure-selection.ts");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "generated" || name === "node_modules") continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

describe("只由使用者手動執行", () => {
  it("package.json 的指令不含這兩個檔案", () => {
    const scripts = JSON.parse(read("package.json")).scripts as Record<string, string>;
    for (const value of Object.values(scripts)) {
      expect(value).not.toContain("measure-selection");
      expect(value).not.toContain("selection-lib");
    }
  });

  it("Worker 原始碼（src/）沒有任何地方匯入它們，所以不會進打包", () => {
    for (const file of walk(path.join(WORKER, "src"))) {
      const text = readFileSync(file, "utf-8");
      expect(text, file).not.toContain("selection-lib");
      expect(text, file).not.toContain("measure-selection");
    }
  });

  it("入口檔只有「直接執行」才會跑", () => {
    expect(ENTRY).toContain("const isEntry = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);");
    expect(ENTRY).toMatch(/if \(isEntry\) \{/);
  });
});

describe("不讀保留驗證題庫、不讀 .dev.vars", () => {
  it("兩個檔案都沒有指向 repo 內的保留驗證題庫，也沒有用會載入它的函式", () => {
    for (const text of [LIB, ENTRY]) {
      expect(text).not.toMatch(/eval[\\/]holdout|holdout\.json/i);
      expect(text).not.toContain("loadBanks");
      expect(text).not.toContain("loadProject");
      expect(text).not.toContain("HOLDOUT_FILE");
    }
  });

  it("讀檔白名單只有四個檔案", () => {
    const m = /export const READABLE = new Set\(\[([^\]]*)\]\)/.exec(ENTRY)!;
    expect([...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]).sort()).toEqual(["config.toml", "data/contact.json", "data/stages.json", "eval/questions.json"]);
  });

  it("程式碼裡不碰 .dev.vars、.env、raw_docs、logs（註解除外）", () => {
    for (const text of [code(LIB), code(ENTRY)]) {
      expect(text).not.toContain(".dev.vars");
      expect(text).not.toMatch(/(^|[^A-Za-z0-9_])\.env\b/); // 檔名 .env；deps.env 這種屬性存取不算
      expect(text).not.toContain("raw_docs");
      expect(text).not.toMatch(/["'`]logs[/"'`]/);
    }
  });

  it("金鑰只從環境變數 GEMINI_API_KEY 讀，只交給 createGeminiModel／makeSafeWrite，不印、不寫", () => {
    expect(code(LIB)).toContain('deps.env["GEMINI_API_KEY"]');
    expect(code(LIB)).toMatch(/createGeminiModel\(\{ apiKey,/);
    expect(code(LIB)).not.toMatch(/out\([^)]*apiKey/);
    expect(code(ENTRY)).toContain("makeSafeWrite(io, apiKey)");
  });
});

describe("沒有第二個對外送出點、沒有寫到別處", () => {
  it("邏輯檔沒有任何檔案系統、網路、全域 fetch", () => {
    const text = code(LIB);
    expect(text).not.toMatch(/from "node:/);
    expect(text).not.toMatch(/\bfetch\b|XMLHttpRequest|WebSocket|globalThis|process\./);
    expect(text).not.toMatch(/readFileSync|writeFileSync|existsSync|mkdirSync/);
  });

  it("入口檔恰好一處 fetch（綁成 send 交給 createGeminiModel），沒有其他網路呼叫", () => {
    const text = code(ENTRY);
    expect(text.match(/\bfetch\(/g)).toHaveLength(1);
    expect(text).toContain("const send: Send = (url, init) => fetch(url, init);");
    expect(text).not.toMatch(/https?:\/\//);
  });

  it("邏輯檔只寫一個檔案（clean/measure-selection.json），寫入前經過 makeSafeWrite 的路徑與金鑰檢查", () => {
    expect(LIB).toContain('export const RESULT_FILE = "clean/measure-selection.json";');
    expect(code(LIB).match(/\.write\(/g)).toHaveLength(1);
    expect(code(LIB)).toContain("deps.write(RESULT_FILE,");
    expect(code(ENTRY)).toContain("write: makeSafeWrite(io, apiKey)");
  });

  it("不修改題庫：沒有任何寫 eval/ 的程式", () => {
    expect(code(LIB)).not.toMatch(/write\([^)]*eval\//);
    expect(code(ENTRY)).not.toMatch(/writeFileSync\([^)]*eval/);
    expect(code(ENTRY)).toContain("path.join(SAMPLES_DIR");
  });

  it("用的是正式的選文件模組與 ask()，不是另寫一份", () => {
    expect(LIB).toContain('from "../src/doc-select"');
    expect(LIB).toMatch(/import \{[^}]*\bask\b[^}]*\} from "\.\.\/src\/ask"/);
    expect(LIB).toContain("docSelection: selectionOn ? { routing: project.routing } : null");
  });
});
