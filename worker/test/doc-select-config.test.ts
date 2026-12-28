// 開關 DOC_SELECTION 與全站每分鐘上限的關係（部署前檢查）：
// 打開時每個問題送兩次 Gemini 呼叫，全站每分鐘上限必須是 7（7 × 2 = 14，低於免費層每分鐘 15 次）；
// 關閉（沒寫或 off）時維持原本的 8。限流是部署設定，程式在執行時沒辦法改它，所以由部署前檢查把關。
// 只讀檔與記憶體裡的物件，不執行 wrangler、不連網路。

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { GLOBAL_LIMIT_WHEN_SELECTING, checkConfig, parseConfigText } from "../scripts/check-deploy-config";

const WORKER = fileURLToPath(new URL("..", import.meta.url));
const read = (rel: string) => readFileSync(path.join(WORKER, rel), "utf-8");

type Cfg = Record<string, any>;
const current = (): Cfg => JSON.parse(JSON.stringify(parseConfigText(read("wrangler.jsonc"))));
const withSwitch = (value: string | undefined, globalLimit: number): Cfg => {
  const c = current();
  if (value !== undefined) c.vars.DOC_SELECTION = value;
  c.ratelimits.find((r: Cfg) => r.name === "GLOBAL_LIMITER").simple.limit = globalLimit;
  return c;
};
const problems = (c: Cfg) => checkConfig(c, JSON.stringify(c)).problems.join("\n");
const FREE_TIER_RPM = 15;

describe("正式的 wrangler.jsonc：開關關閉，全站每分鐘上限維持 8", () => {
  const c = current();
  it("沒有寫 DOC_SELECTION（等於關閉），全站 8 次／60 秒維持不變、每位使用者 6 次／60 秒（2026-12-28 由 3 調高）", () => {
    expect(c.vars.DOC_SELECTION).toBeUndefined();
    const limits = Object.fromEntries(c.ratelimits.map((r: Cfg) => [r.name, r.simple]));
    expect(limits.GLOBAL_LIMITER).toEqual({ limit: 8, period: 60 });
    expect(limits.USER_LIMITER).toEqual({ limit: 6, period: 60 });
  });
  it("現行檔通過部署前檢查", () => {
    expect(checkConfig(c, read("wrangler.jsonc")).problems).toEqual([]);
  });
});

describe("DOC_SELECTION 打開時，全站每分鐘上限必須是 7", () => {
  it("on 加 7：通過", () => {
    expect(problems(withSwitch("on", 7))).toBe("");
    expect(checkConfig(withSwitch("on", 7), "{}").ok).toBe(true);
  });
  it.each([8, 6, 15, 1000, 4])("on 加 %i：失敗，訊息說明要改成 7", (limit) => {
    const text = problems(withSwitch("on", limit));
    expect(text).toContain("DOC_SELECTION 是 on 時，GLOBAL_LIMITER 的 limit 必須是 7");
  });
  it("on 但全站限流不見了：失敗（同時也會報 ratelimits 缺漏）", () => {
    const c = withSwitch("on", 7);
    c.ratelimits = c.ratelimits.filter((r: Cfg) => r.name !== "GLOBAL_LIMITER");
    const text = problems(c);
    expect(text).toContain("DOC_SELECTION 是 on 時");
    expect(text).toContain("ratelimits 必須恰好有 USER_LIMITER 與 GLOBAL_LIMITER");
  });
  it("off 加 8：通過（維持原值）；沒寫加 8：通過", () => {
    expect(problems(withSwitch("off", 8))).toBe("");
    expect(problems(withSwitch(undefined, 8))).toBe("");
  });
  it("off 或沒寫時不檢查這一項（關閉時的行為與以前相同）", () => {
    expect(problems(withSwitch("off", 5))).toBe("");
    expect(problems(withSwitch(undefined, 5))).toBe("");
  });
  it.each(["ON", "yes", "true", "1", "", " on", "enabled", "開"])("開關的值只能是 on 或 off：%j 失敗", (v) => {
    expect(problems(withSwitch(v, 7))).toContain('DOC_SELECTION 只能寫 "on" 或 "off"');
  });
  it("值不是字串也失敗", () => {
    const c = current();
    c.vars.DOC_SELECTION = true;
    expect(problems(c)).toContain('DOC_SELECTION 只能寫 "on" 或 "off"');
  });
  it("錯誤訊息只有鍵名與原因，不印設定值", () => {
    const text = problems(withSwitch("on", 8));
    expect(text).not.toContain("d715101c"); // ACCESS_AUD 的值
    expect(text).not.toContain("workers.dev");
  });
});

describe("為什麼是 7：每個問題打開開關後送兩次 Gemini 呼叫", () => {
  it("8 × 2 = 16 超過免費層每分鐘 15 次；7 × 2 = 14 不超過", () => {
    expect(8 * 2).toBeGreaterThan(FREE_TIER_RPM);
    expect(GLOBAL_LIMIT_WHEN_SELECTING).toBe(7);
    expect(GLOBAL_LIMIT_WHEN_SELECTING * 2).toBeLessThan(FREE_TIER_RPM);
  });
  it("打開時全站上限 7 仍不小於每位使用者的次數（目前 6 次）", () => {
    const user = current().ratelimits.find((r: Cfg) => r.name === "USER_LIMITER").simple.limit;
    expect(user).toBe(6);
    expect(GLOBAL_LIMIT_WHEN_SELECTING).toBeGreaterThanOrEqual(user);
  });
});

describe("示範與範例設定不受影響", () => {
  it("wrangler.demo.jsonc 與 wrangler.sample.jsonc 沒有這個開關", () => {
    expect(read("wrangler.demo.jsonc")).not.toContain("DOC_SELECTION");
    expect(read("wrangler.sample.jsonc")).not.toContain("DOC_SELECTION");
  });
});
