// 掃描 repo 裡會進 git 的文字檔，確認沒有 Google 金鑰或有值的 GEMINI_API_KEY 設定。
// 注意：不掃描 .dev.vars*（那是使用者自己填值的檔案，被 git 忽略，也不該被任何工具讀取）。

import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SKIP_DIRS = new Set(["node_modules", ".git", ".venv", ".wrangler", "dist", "generated", "__pycache__", ".pytest_cache", "logs", "raw_docs"]);
const TEXT_FILE = /\.(ts|js|mjs|json|md|toml|jsonc|py|html|css|txt|yml|yaml)$/;

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (SKIP_DIRS.has(e.name) || e.name.startsWith(".dev.vars")) return [];
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return files(full);
    return TEXT_FILE.test(e.name) && e.name !== "package-lock.json" && statSync(full).size < 2_000_000 ? [full] : [];
  });
}

// Google API 金鑰的常見形狀（官方頁沒有寫格式，所以同時放寬：任何有值的 GEMINI_API_KEY 設定都算）。
const PATTERNS: [string, RegExp][] = [
  ["Google 金鑰形狀", /AIza[0-9A-Za-z_-]{35}/],
  ["有值的 GEMINI_API_KEY 設定", /GEMINI_API_KEY\s*[=:]\s*["']?[A-Za-z0-9_-]{8,}/],
  ["寫死的 x-goog-api-key 值", /x-goog-api-key["']?\s*[:=,]\s*["'][A-Za-z0-9_-]{16,}["']/i],
  ["Anthropic 金鑰形狀", /sk-ant-[A-Za-z0-9_-]{10,}/],
];

describe("repo 裡沒有金鑰", () => {
  const all = files(ROOT);

  it("掃描範圍包含 worker、tests、docs（確認掃描沒有跑偏）", () => {
    const rel = all.map((f) => path.relative(ROOT, f).replaceAll("\\", "/"));
    expect(rel.some((f) => f.startsWith("worker/src/"))).toBe(true);
    expect(rel.some((f) => f.startsWith("tests/"))).toBe(true);
    expect(rel.some((f) => f.startsWith("docs/"))).toBe(true);
    expect(rel.some((f) => f.includes(".dev.vars"))).toBe(false);
  });

  for (const [label, pattern] of PATTERNS) {
    it(label, () => {
      const hits = all.filter((f) => pattern.test(readFileSync(f, "utf-8"))).map((f) => path.relative(ROOT, f));
      expect(hits).toEqual([]);
    });
  }

  it("掃描規則本身有效：能抓到假的金鑰形狀", () => {
    const fake = "AIza" + "X".repeat(35); // 執行時才拼接，字面值不進 repo
    expect(PATTERNS[0]![1].test(`key = "${fake}"`)).toBe(true);
    const name = "GEMINI_API_" + "KEY"; // 同樣在執行時拼接，避免這個檔案自己被掃到
    expect(PATTERNS[1]![1].test(`${name}=abcdefgh12345`)).toBe(true);
    expect(PATTERNS[1]![1].test(`${name}=`)).toBe(false); // 範本只有變數名稱，不算
  });
});
