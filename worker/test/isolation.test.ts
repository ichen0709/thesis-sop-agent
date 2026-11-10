// 守住兩條界線：
// 1. Interactions API 專屬的欄位名稱只能出現在 gemini-client.ts（日後可以整個換掉）。
// 2. 階段 1 不碰網路，也沒有任何金鑰。

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const WORKER = fileURLToPath(new URL("..", import.meta.url));
const SRC = path.join(WORKER, "src");
const ALLOWED = "gemini-client.ts";

// 只列不易撞名的 Interactions 專屬欄位。刻意不放 input、steps、status 這類常見字，避免誤判。
export const INTERACTIONS_ONLY = [
  "generation_config",
  "thinking_level",
  "response_format",
  "max_output_tokens",
  "system_instruction",
  "previous_interaction_id",
  "total_thought_tokens",
  "total_input_tokens",
  "total_output_tokens",
  "Api-Revision",
  "x-goog-api-key",
  "generativelanguage.googleapis.com",
];

export function findInteractionsFields(text: string): string[] {
  return INTERACTIONS_ONLY.filter((term) => text.includes(term));
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? sourceFiles(full) : /\.(ts|js|mjs|json)$/.test(e.name) ? [full] : [];
  });
}

describe("Interactions 專屬欄位只能在 gemini-client.ts", () => {
  const files = sourceFiles(SRC);

  it("掃描得到原始碼（確認掃描範圍沒有跑掉）", () => {
    const names = files.map((f) => path.basename(f));
    expect(names).toContain(ALLOWED);
    expect(names).toContain("verify.ts");
    expect(files.every((f) => f.startsWith(SRC))).toBe(true);
  });

  it("其他原始碼都找不到這些欄位", () => {
    const violations = files
      .filter((f) => path.basename(f) !== ALLOWED)
      .flatMap((f) => findInteractionsFields(readFileSync(f, "utf-8")).map((t) => `${path.relative(WORKER, f)}: ${t}`));
    expect(violations).toEqual([]);
  });

  it("掃描器本身有效：能抓到違規的文字", () => {
    expect(findInteractionsFields('const body = { generation_config: { thinking_level: "low" } }')).toEqual([
      "generation_config",
      "thinking_level",
    ]);
    expect(findInteractionsFields("const input = steps.map((s) => s.status);")).toEqual([]); // 常見字不算
  });

  it("gemini-client.ts 確實含有這些欄位（名單沒有過期）", () => {
    expect(findInteractionsFields(readFileSync(path.join(SRC, ALLOWED), "utf-8")).length).toBeGreaterThan(0);
  });
});

describe("階段 1 不碰網路", () => {
  it("原始碼裡沒有 fetch、XMLHttpRequest、WebSocket 的呼叫", () => {
    const hits = sourceFiles(SRC).flatMap((f) => {
      const code = readFileSync(f, "utf-8")
        .split("\n")
        .filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*"))
        .join("\n");
      return /\bfetch\s*\(|XMLHttpRequest|WebSocket|\bnavigator\.sendBeacon/.test(code) ? [path.relative(WORKER, f)] : [];
    });
    expect(hits).toEqual([]);
  });

  it("沒有安裝 Google 的 SDK", () => {
    const pkg = JSON.parse(readFileSync(path.join(WORKER, "package.json"), "utf-8"));
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    expect(deps.filter((d) => d.startsWith("@google/") || d.includes("genai") || d.includes("generative"))).toEqual([]);
  });
});
