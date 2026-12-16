// 矛盾檢查工具的隔離：只由使用者手動執行、不進 Worker 打包、走 gemini-client.ts、除了入口的一個 fetch 沒有網路呼叫。
// 只讀原始碼文字，不執行腳本。

import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const WORKER = fileURLToPath(new URL("..", import.meta.url));
const read = (rel: string) => readFileSync(path.join(WORKER, ...rel.split("/")), "utf-8");
const code = (text: string) => text.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n"); // 去掉註解行

const LIB = code(read("scripts/contradiction-lib.ts"));
const ENTRY = code(read("scripts/check-contradictions.ts"));

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "generated" || name === "node_modules") continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

describe("矛盾檢查工具的隔離", () => {
  it("package.json 的指令不含它", () => {
    for (const value of Object.values(JSON.parse(read("package.json")).scripts as Record<string, string>)) {
      expect(value).not.toMatch(/contradiction/);
    }
  });

  it("Worker 原始碼（src/）沒有匯入它", () => {
    for (const file of walk(path.join(WORKER, "src"))) expect(readFileSync(file, "utf-8"), file).not.toMatch(/contradiction/);
  });

  it("入口檔只有「直接執行」才會跑", () => {
    expect(ENTRY).toMatch(/if \(isEntry\) \{/);
  });

  it("呼叫走 gemini-client.ts：沒有自己的 API 網址，只有入口一處 fetch，邏輯檔不碰檔案系統", () => {
    expect(LIB).toContain('from "../src/gemini-client"');
    expect(LIB).toContain("createGeminiModel({ apiKey,");
    for (const text of [LIB, ENTRY]) expect(text).not.toMatch(/generativelanguage|googleapis/i);
    expect(LIB).not.toMatch(/\bfetch\b/);
    expect(ENTRY.match(/\bfetch\s*\(/g)).toHaveLength(1);
    expect(LIB).not.toContain("node:fs");
  });

  it("不碰 .dev.vars、raw_docs、logs、保留驗證題庫", () => {
    for (const text of [LIB, ENTRY]) {
      expect(text).not.toContain(".dev.vars");
      expect(text).not.toContain("raw_docs");
      expect(text).not.toMatch(/holdout/i);
      expect(text).not.toMatch(/["'`]logs[/"'`]/);
    }
  });
});
