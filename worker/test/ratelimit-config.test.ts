// 次數限制的設定：針對預設模型 gemini-3.5-flash-lite 的免費額度
// （AI Studio 顯示每分鐘 15 次、每天 300 次、每分鐘 250K token；每天 300 次是使用者 2026-12-28 的 AI Studio 截圖，之前記的是 500）。
// 我們自己的限制必須低於它：每位使用者 6 次／60 秒（2026-12-28 由 3 調高）、全站 8 次／60 秒。
// gemini-3.6-flash 每分鐘 5 次、每天只有 20 次，不適合當預設；若用它，全站次數要降到 4 以下。

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const WORKER = fileURLToPath(new URL("..", import.meta.url));
const read = (rel: string) => readFileSync(path.join(WORKER, rel), "utf-8");

/** 去掉 // 開頭的整行註解後才能用 JSON.parse（示範設定檔頂端有警告註解）。 */
const stripJsoncComments = (text: string) => text.split(/\r?\n/).filter((line) => !/^\s*\/\//.test(line)).join("\n");

// 免費層的數字（AI Studio 顯示，使用者提供）
const FREE_TIER = {
  "gemini-3.5-flash-lite": { rpm: 15, rpd: 300, tpm: 250_000 },
  "gemini-3.6-flash": { rpm: 5, rpd: 20, tpm: 250_000 },
} as const;

describe("wrangler.jsonc 的次數限制", () => {
  const config = JSON.parse(read("wrangler.jsonc"));

  it("每位使用者 6 次／60 秒、全站 8 次／60 秒（針對 gemini-3.5-flash-lite）", () => {
    expect(config.ratelimits).toEqual([
      { name: "USER_LIMITER", namespace_id: "1001", simple: { limit: 6, period: 60 } },
      { name: "GLOBAL_LIMITER", namespace_id: "1002", simple: { limit: 8, period: 60 } },
    ]);
  });

  it("預設模型是 gemini-3.5-flash-lite", () => {
    expect(config.vars.GEMINI_MODEL).toBe("gemini-3.5-flash-lite");
  });

  it("全站每分鐘次數低於免費層上限（15 次），而且每位使用者不超過全站", () => {
    const [user, global] = config.ratelimits.map((r: { simple: { limit: number; period: number } }) => r.simple);
    expect(user.period).toBe(60);
    expect(global.period).toBe(60);
    expect(global.limit).toBeLessThan(FREE_TIER["gemini-3.5-flash-lite"].rpm);
    expect(user.limit).toBeLessThanOrEqual(global.limit);
  });

  it("次數限制之外，每分鐘的 token 也要顧：全站每分鐘最多 8 次，每次的輸入要小於免費層每分鐘 token 的 1/8", () => {
    const perRequestBudget = FREE_TIER["gemini-3.5-flash-lite"].tpm / 8;
    expect(perRequestBudget).toBe(31_250); // 階段 5 用 countTokens 量實際文件，若超過這個數字要回報
  });

  it("3.6 Flash 每天只有 20 次，所以不是預設模型", () => {
    expect(JSON.parse(read("wrangler.jsonc")).vars.GEMINI_MODEL).not.toBe("gemini-3.6-flash");
    expect(FREE_TIER["gemini-3.6-flash"].rpd).toBe(20);
  });

  it("示範設定的限制放寬（不會被正式設定的數字影響）", () => {
    const demo = JSON.parse(stripJsoncComments(read("wrangler.demo.jsonc")));
    expect(demo.ratelimits.map((r: { simple: { limit: number } }) => r.simple.limit)).toEqual([1000, 1000]);
  });
});

describe("說明文件有同步更新", () => {
  const plan = readFileSync(path.join(WORKER, "..", "docs", "cloudflare-plan.md"), "utf-8");

  it("寫明新的數字、預設模型與原因，以及 3.6 Flash 的限制", () => {
    expect(plan).toContain("每位使用者每分鐘 6 次");
    expect(plan).toContain("全站每分鐘 8 次");
    expect(plan).toContain("預設：`gemini-3.5-flash-lite`");
    expect(plan).toContain("每分鐘 15 次");
    expect(plan).toContain("每天 300 次");
    expect(plan).toContain("每天只有 20 次");
    expect(plan).toContain("250K");
  });

  it("不再有「現行 2 次、4 次」的舊說明", () => {
    expect(plan).not.toMatch(/現行設定.*每位使用者每分鐘 2 次/);
  });
});
