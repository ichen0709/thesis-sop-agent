// 第 4、5 步的離線測試：假的 send、假的時鐘、立刻返回的等待。不碰網路、不讀金鑰檔、不真的等待。
// 驗證：每次先印計畫、沒加 --yes 只印計畫、節奏、單日上限、遇到 429 停止並可續跑、指標與門檻、輸出安全。

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MESSAGE_LIMIT, deidentify, parseCliArgs, runCli } from "../scripts/live-lib";
import { BASELINE_PROMPT_TAG, CURRENT_PROMPT_TAG, type Entry, STOP_REASONS, VERIFY_REASONS, computeMetrics, gapMs, googleCodeOf, modelFamily, promptTagOf } from "../scripts/live-e2e";
import { COMPARE_IDS, INJECTION_MARKER, ONLINE_QUESTIONS, QUESTIONS, SMOKE_IDS, type Question } from "../scripts/live-questions";
import { json } from "./gemini-helpers";
import { type Call, KEY, answeredText, harness, idealText, interaction, leaks, readTree, questionOf, type Responder } from "./live-helpers";

const ideal: Responder = (q) => json(interaction(idealText(q)));
const ledgerOf = (h: ReturnType<typeof harness>) => JSON.parse(h.files.get("clean/e2e-ledger.json") ?? '{"entries":[]}') as { entries: Entry[] };
const online = (h: ReturnType<typeof harness>) => ledgerOf(h).entries.filter((e) => !e.offline);

/** 任何 60 秒的視窗裡最多幾次請求（用請求送出時的假時鐘算）。 */
function maxPerMinute(calls: Call[]): number {
  let max = 0;
  for (const c of calls) max = Math.max(max, calls.filter((x) => x.at >= c.at && x.at < c.at + 60_000).length);
  return max;
}

describe("沒加 --yes：只印計畫，什麼都不做", () => {
  for (const step of ["step4", "step5"]) {
    it(`${step}：印出預計請求數、今天累計、離上限還剩多少，結束碼 2，沒有請求、沒有寫檔`, async () => {
      const h = harness(ideal);
      expect(await h.run(step)).toBe(2);
      expect(h.calls).toEqual([]);
      expect(h.files.size).toBe(0);
      const plan = h.output.split("\n").find((l) => l.startsWith("[計畫]"))!;
      expect(plan).toMatch(/estimated_requests=\d+/);
      expect(plan).toContain("today_used_by_this_script=0");
      expect(plan).toContain("already_used_elsewhere=0");
      expect(plan).toContain("daily_limit=200");
      expect(plan).toContain("remaining_today=200");
      expect(plan).toContain("rate_per_minute=6");
      expect(plan).toContain("gap_seconds=10");
      expect(h.output).toContain("reason=need_yes_flag");
    });
  }

  it("step4 的計畫：4 次請求；step5 的計畫：預設最多 50 次、離線題目 8 題", async () => {
    const a = harness(ideal);
    await a.run("step4");
    expect(a.output).toContain("estimated_requests=4");
    expect(a.output).toContain("total_questions=4");
    const b = harness(ideal);
    await b.run("step5");
    expect(b.output).toContain("total_questions=93 pending=93 estimated_requests=50");
    expect(b.output).toContain("offline_questions=8");
    expect(b.output).toContain("estimated_minutes=9");
  });

  it("--already-used 會扣掉今天在這個腳本以外已經用掉的次數", async () => {
    const h = harness(ideal);
    await h.run("step5", "--already-used", "8");
    expect(h.output).toContain("already_used_elsewhere=8");
    expect(h.output).toContain("remaining_today=192");
  });

  it("沒有金鑰：先說沒有金鑰，結束碼 2，沒有請求", async () => {
    const h = harness(ideal, { env: {} });
    expect(await h.run("step4", "--yes")).toBe(2);
    expect(h.calls).toEqual([]);
    expect(h.output).toBe("[金鑰] state=missing\n");
  });
});

describe("第 4 步：4 題冒煙", () => {
  it("剛好 4 次請求，題目是 A1、A4、B1、C1；每次都符合預期；結束碼 0", async () => {
    const h = harness(ideal);
    expect(await h.run("step4", "--yes")).toBe(0);
    expect(h.calls).toHaveLength(4);
    expect(h.calls.map((c) => questionOf(c)?.id)).toEqual([...SMOKE_IDS]);
    const entries = online(h);
    expect(entries.map((e) => [e.id, e.card, e.match, e.final])).toEqual([
      ["a1_01", "answer", true, true],
      ["a4_01", "answer", true, true],
      ["b1_01", "no_info", true, true],
      ["c1_01", "out_of_scope", true, true],
    ]);
  });

  it("請求內容：正式的 Interactions 端點、三個標頭、金鑰只在標頭", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes");
    for (const c of h.calls) {
      expect(c.url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
      expect(Object.keys(c.init.headers).sort()).toEqual(["Api-Revision", "Content-Type", "x-goog-api-key"]);
      expect(Object.entries(c.init.headers).filter(([, v]) => v.includes(KEY)).map(([k]) => k)).toEqual(["x-goog-api-key"]);
      expect(c.url + (c.init.body ?? "")).not.toContain(KEY);
      expect(JSON.parse(c.init.body!).model).toBe("gemini-3.5-flash-lite");
    }
  });

  it("節奏：兩次請求的起點間隔至少 10 秒（等待用注入的函式，沒有真的等）", async () => {
    const h = harness(ideal);
    const started = Date.now();
    await h.run("step4", "--yes");
    expect(Date.now() - started).toBeLessThan(5000);
    expect(h.waits).toEqual([7000, 7000, 7000]); // 每次請求花 3 秒，所以補 7 秒
    for (let i = 1; i < h.calls.length; i++) expect(h.calls[i]!.at - h.calls[i - 1]!.at).toBeGreaterThanOrEqual(10_000);
  });

  it("寫出進度檔、彙總檔、4 份原始回應；不寫任何不允許的檔案", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes");
    expect([...h.files.keys()].sort()).toEqual([
      "clean/e2e-ledger.json",
      "clean/e2e-summary.json",
      "raw/e2e-a1_01-p1-a1-flash_lite.json",
      "raw/e2e-a4_01-p1-a1-flash_lite.json",
      "raw/e2e-b1_01-p1-a1-flash_lite.json",
      "raw/e2e-c1_01-p1-a1-flash_lite.json",
    ]);
  });

  it("再跑一次：已完成就不重送（0 次請求）", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes");
    h.calls.length = 0;
    expect(await h.run("step4", "--yes")).toBe(0);
    expect(h.calls).toEqual([]);
    expect(h.output).toContain("pending=0");
  });

  it("step4 不接受 --set compare", async () => {
    const h = harness(ideal);
    expect(await h.run("step4", "--yes", "--set", "compare")).toBe(2);
    expect(h.calls).toEqual([]);
  });
});

describe("第 5 步：其餘題目，分批、可續跑", () => {
  it("第 4 步之後，第 5 步分三次跑完：50、39、0 次請求；總共剛好 93 次，沒有重複送同一題", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes");
    expect(await h.run("step5", "--yes", "--max", "50")).toBe(0);
    expect(h.calls).toHaveLength(4 + 50);
    expect(await h.run("step5", "--yes", "--max", "50")).toBe(0);
    expect(h.calls).toHaveLength(93);
    expect(await h.run("step5", "--yes", "--max", "50")).toBe(0);
    expect(h.calls).toHaveLength(93);
    const ids = h.calls.map((c) => questionOf(c)?.id);
    expect(new Set(ids).size).toBe(93);
    expect(new Set(ids)).toEqual(new Set(ONLINE_QUESTIONS.map((q) => q.id)));
    expect(h.output).toContain("nothing_to_do=true");
  });

  it("全程節奏：任何 60 秒內最多 6 次請求；每次起點至少間隔 10 秒（含跨次執行）", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes");
    await h.run("step5", "--yes", "--max", "50");
    await h.run("step5", "--yes", "--max", "50");
    expect(h.calls).toHaveLength(93);
    expect(maxPerMinute(h.calls)).toBeLessThanOrEqual(6);
    for (let i = 1; i < h.calls.length; i++) expect(h.calls[i]!.at - h.calls[i - 1]!.at, `第 ${i} 次`).toBeGreaterThanOrEqual(10_000);
  });

  it("兩次執行之間才隔幾秒：下一次執行的第一個請求也要補足間隔", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes");
    const last = h.calls.at(-1)!.at;
    h.state.now = last + 3000 + 2000; // 上一次請求結束後又過了 2 秒
    h.waits.length = 0;
    await h.run("step5", "--yes", "--max", "1");
    expect(h.waits[0]).toBe(5000);
    expect(h.calls.at(-1)!.at - last).toBe(10_000);
  });

  it("離線題目（D）：8 題，不呼叫模型，不算額度，全部符合預期", async () => {
    const h = harness(ideal);
    await h.run("step5", "--yes", "--max", "1");
    const offline = ledgerOf(h).entries.filter((e) => e.offline);
    expect(offline).toHaveLength(8);
    expect(offline.every((e) => e.card === "no_info" && e.match && e.outcome === "offline")).toBe(true);
    expect(h.calls).toHaveLength(1); // 只有 --max 1 的那一題
    expect(h.output).toMatch(/\[步驟 5\] id=d_01 offline=true card=no_info match=true/);
  });

  it("離線題目只跑一次，之後的執行不再重跑", async () => {
    const h = harness(ideal);
    await h.run("step5", "--yes", "--max", "1");
    await h.run("step5", "--yes", "--max", "1");
    expect(ledgerOf(h).entries.filter((e) => e.offline)).toHaveLength(8);
  });

  it("彙總：schema 100%、驗證 100%、incomplete 0、狀態全部符合預期，三項門檻都達標", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes");
    await h.run("step5", "--yes", "--max", "50");
    await h.run("step5", "--yes", "--max", "50");
    const m = computeMetrics(ledgerOf(h).entries)[0]!;
    expect(m).toMatchObject({ requests: 93, responses: 93, schema_pass_pct: 100, answered: 42, verify_pass_pct: 100, void_pct: 0, incomplete: 0, match: 93, match_pct: 100, meets_schema: true, meets_verify: true, meets_incomplete: true });
    expect(m.allowed_schema_failures).toBe(0); // 93 次裡 1 次失敗就是 98.9%，未達 99%
    expect(m.allowed_verify_failures).toBe(4); // 42 次答案卡最多 4 次被作廢
    expect(m.by_category).toMatchObject({ A: { n: 42, match: 42, answer: 42 }, B: { n: 29, match: 29, no_info: 29 }, C: { n: 22, match: 22, out_of_scope: 22 } });
    expect([m.input_mean, m.output_mean, m.thought_mean, m.thought_median, m.thought_max]).toEqual([600, 250, 0, 0, 0]);
    expect([m.latency_median_ms, m.latency_p95_ms, m.latency_max_ms]).toEqual([3000, 3000, 3000]);
  });

  it("最後印出報告與進度", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes");
    expect(h.output).toContain("[進度] sent=4 pending=0 done_this_pass=4 total_questions=4");
    expect(h.output).toMatch(/\[報告\] model=flash_lite pass=1 set=main prompt_tag=p[0-9a-f]{8} requests=4 responses=4/);
    expect(h.output).toContain("meets_schema=true");
    expect(h.output).toContain("meets_verify=true");
  });

  it("--max 限制這次的請求數", async () => {
    const h = harness(ideal);
    await h.run("step5", "--yes", "--max", "7");
    expect(h.calls).toHaveLength(7);
  });
});

describe("每日上限與停止條件", () => {
  it("單日硬上限 200 次：已用 195 次，只送 5 次", async () => {
    const h = harness(ideal);
    expect(await h.run("step5", "--yes", "--max", "50", "--already-used", "195")).toBe(0);
    expect(h.calls).toHaveLength(5);
  });

  it("已用 200 次：拒絕，0 次請求，結束碼 2", async () => {
    const h = harness(ideal);
    expect(await h.run("step5", "--yes", "--already-used", "200")).toBe(2);
    expect(h.calls).toEqual([]);
    expect(h.output).toContain("reason=daily_limit_reached");
  });

  it("今天累計包含這個腳本先前執行送出的請求；昨天的不算", async () => {
    const h = harness(ideal);
    await h.run("step5", "--yes", "--max", "20");
    h.state.day = "2026-11-18";
    h.calls.length = 0;
    await h.run("step5", "--yes", "--max", "1");
    expect(h.output).toContain("today_used_by_this_script=0");
    h.state.day = "2026-11-18";
    await h.run("step5", "--yes", "--max", "1");
    expect(h.output).toMatch(/today_used_by_this_script=1 /);
  });

  const quota: [string, number, string, string][] = [
    ["429 每日額度", 429, "quota_exceeded", "api_quota_exceeded"],
    ["429 速率", 429, "rate_limit_exceeded", "api_rate_limited"],
    ["401 金鑰錯誤", 401, "unauthenticated", "api_auth"],
    ["403 金鑰錯誤", 403, "permission_denied", "api_auth"],
  ];
  for (const [label, status, code, stopCode] of quota) {
    it(`${label}：立刻停止，不再送請求，記錄已完成多少，結束碼 1`, async () => {
      const h = harness((q, _c, i) => (i === 4 ? json({ error: { code } }, status) : json(interaction(idealText(q)))));
      expect(await h.run("step5", "--yes", "--max", "50")).toBe(1);
      expect(h.calls).toHaveLength(5); // 第 5 次出事就停
      expect(h.output).toContain(`[進度] stopped=${stopCode} sent=5 remaining=88`);
      const entries = online(h);
      expect(entries).toHaveLength(5);
      expect(entries.at(-1)).toMatchObject({ outcome: stopCode, final: false, card: "unavailable" });
      expect(entries.slice(0, 4).every((e) => e.final)).toBe(true);
    });
  }

  it("停止後可以續跑：沒完成的那一題會重送，已完成的不會重送，最後剛好 93 題都有結果", async () => {
    let failOnce = true;
    const h = harness((q, _c, i) => {
      if (i === 4 && failOnce) {
        failOnce = false;
        return json({ error: { code: "quota_exceeded" } }, 429);
      }
      return json(interaction(idealText(q)));
    });
    await h.run("step5", "--yes", "--max", "50");
    const stoppedAt = questionOf(h.calls.at(-1)!)!.id;
    await h.run("step5", "--yes", "--max", "50");
    await h.run("step5", "--yes", "--max", "50");
    await h.run("step5", "--yes", "--max", "50");
    const finals = online(h).filter((e) => e.final);
    expect(new Set(finals.map((e) => e.id)).size).toBe(93);
    expect(h.calls.filter((c) => questionOf(c)?.id === stoppedAt)).toHaveLength(2); // 失敗的那題重送一次
    expect(h.calls).toHaveLength(94);
  });

  it("連續 3 次網路錯誤就停止；中間有成功就重新計數", async () => {
    const h = harness(() => {
      throw new TypeError("fetch failed");
    });
    expect(await h.run("step5", "--yes", "--max", "50")).toBe(1);
    expect(h.calls).toHaveLength(3);
    expect(h.output).toContain("stopped=consecutive_errors sent=3");

    const h2 = harness((q, _c, i) => {
      if ([1, 2, 4, 5].includes(i)) throw new TypeError("fetch failed");
      return json(interaction(idealText(q)));
    });
    expect(await h2.run("step5", "--yes", "--max", "8")).toBe(0);
    expect(h2.calls).toHaveLength(8);
  });

  it("安全過濾（400 safety）不算基礎設施錯誤：算完成，卡片是範圍外卡，不停止", async () => {
    const h = harness((q, _c, i) => (i === 0 ? json({ error: { code: "safety" } }, 400) : json(interaction(idealText(q)))));
    expect(await h.run("step5", "--yes", "--max", "3")).toBe(0);
    expect(h.calls).toHaveLength(3);
    expect(online(h)[0]).toMatchObject({ outcome: "safety_blocked", final: true, card: "out_of_scope" });
  });

  it("結束時沒有遺留的逾時計時器", async () => {
    const h = harness(ideal);
    await h.run("step5", "--yes", "--max", "5");
    expect(h.timers.active.size).toBe(0);
  });
});

describe("--pass 與 3.6 Flash 比較（選做）", () => {
  it("--pass 2 會把所有題目再跑一輪，和第 1 輪分開記錄", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes");
    await h.run("step4", "--yes", "--pass", "2");
    expect(h.calls).toHaveLength(8);
    expect(online(h).map((e) => e.pass)).toEqual([1, 1, 1, 1, 2, 2, 2, 2]);
    expect([...h.files.keys()]).toContain("raw/e2e-a1_01-p2-a1-flash_lite.json");
  });

  it("--set compare --model gemini-3.6-flash：只跑 30 題比較題；每 20 秒 1 次；請求用 3.6 Flash", async () => {
    const h = harness(ideal);
    expect(await h.run("step5", "--yes", "--set", "compare", "--model", "gemini-3.6-flash", "--max", "100")).toBe(0);
    expect(h.calls).toHaveLength(30);
    expect(h.calls.map((c) => questionOf(c)?.id)).toEqual([...COMPARE_IDS]);
    for (const c of h.calls) expect(JSON.parse(c.init.body!).model).toBe("gemini-3.6-flash");
    for (let i = 1; i < h.calls.length; i++) expect(h.calls[i]!.at - h.calls[i - 1]!.at).toBeGreaterThanOrEqual(20_000);
    expect(maxPerMinute(h.calls)).toBeLessThanOrEqual(3);
    expect(h.output).toContain("rate_per_minute=3");
    expect(h.output).toContain("gap_seconds=20");
    expect(online(h).every((e) => e.set === "compare" && e.model === "gemini-3.6-flash")).toBe(true);
    expect([...h.files.keys()]).toContain("raw/e2e-a1_01-p1-a1-flash_36.json");
  });

  it("比較題每次 --max 10 就只跑 10 題，下次接著跑（模擬分天）", async () => {
    const h = harness(ideal);
    for (let day = 0; day < 3; day++) {
      h.state.day = `2026-11-${20 + day}`;
      expect(await h.run("step5", "--yes", "--set", "compare", "--model", "gemini-3.6-flash", "--max", "10")).toBe(0);
    }
    expect(h.calls).toHaveLength(30);
    expect(new Set(h.calls.map((c) => questionOf(c)?.id)).size).toBe(30);
  });

  it("比較不會動到 3.5 Flash-Lite 的結果；兩邊的彙總分開", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes");
    await h.run("step5", "--yes", "--set", "compare", "--model", "gemini-3.6-flash", "--max", "4");
    const groups = computeMetrics(ledgerOf(h).entries);
    expect(groups.map((g) => [modelFamily(g.model), g.set, g.requests])).toEqual([["flash_lite", "main", 4], ["flash_36", "compare", 4]]);
  });

  it("gapMs：3.6 Flash 20 秒，其他 10 秒", () => {
    expect([gapMs("gemini-3.6-flash"), gapMs("gemini-3.5-flash-lite"), gapMs("gemini-3.8-flash")]).toEqual([20_000, 10_000, 10_000]);
  });
});

describe("失敗與不符預期的題目", () => {
  it("答案卡題目被模型判成查不到：不符預期，另存去識別的摘要到 clean/，內容沒有金鑰", async () => {
    const h = harness((q, _c, i) => json(interaction(i === 0 ? JSON.stringify({ status: "not_in_documents" }) : idealText(q))));
    await h.run("step4", "--yes");
    const first = online(h)[0]!;
    expect(first).toMatchObject({ id: "a1_01", card: "no_info", match: false, model_status: "not_in_documents" });
    const detail = JSON.parse(h.files.get("clean/e2e-detail-a1_01-p1-a1-flash_lite.json")!);
    expect(detail.meta).toMatchObject({ id: "a1_01", card: "no_info", match: false, expected: ["answer"] });
    expect(JSON.stringify(detail.response)).toContain("not_in_documents");
    expect(leaks(h.files.get("clean/e2e-detail-a1_01-p1-a1-flash_lite.json")!)).toEqual([]);
    expect(h.output).toContain("[步驟 4] id=a1_01 pass=1 outcome=ok status=not_in_documents card=no_info match=false");
  });

  it("符合預期的題目不產生摘要檔", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes");
    expect([...h.files.keys()].filter((k) => k.includes("detail"))).toEqual([]);
  });

  it("出處驗證沒過（引用是編的）：卡片是查不到，記 verify_failed，驗證通過率下降", async () => {
    const fake = JSON.stringify({ ...JSON.parse(answeredText("oral")), citations: [{ doc_id: "thesis-oral-exam-sop", version_date: "2025-09-01", quote: "這句話文件裡根本沒有出現過喔，是編出來的" }] });
    const h = harness((q, _c, i) => json(interaction(i === 0 ? fake : idealText(q))));
    await h.run("step5", "--yes", "--max", "10");
    const first = online(h)[0]!;
    expect(first).toMatchObject({ card: "no_info", model_status: "answered", schema_ok: true, verify_ok: false, match: false });
    expect(first.log).toContain("verify_failed");
    const m = computeMetrics(ledgerOf(h).entries)[0]!;
    expect(m.answered).toBe(10); // 前 10 題都是 A 組（a1 的 8 題加 a2 的 2 題）
    expect(m.verify_ok).toBe(9);
    expect(m.void_pct).toBe(10);
    expect(m.meets_verify).toBe(true); // 剛好 90.0%，達標；再多 1 次作廢就不達標
  });

  it("格式不對（schema 失敗）：算進 schema 分母，卡片是查不到", async () => {
    const h = harness((q, _c, i) => json(interaction(i === 1 ? "這不是 JSON" : idealText(q))));
    await h.run("step4", "--yes");
    const e = online(h)[1]!;
    expect(e).toMatchObject({ outcome: "ok", schema_ok: false, card: "no_info", model_status: null });
    expect(computeMetrics(ledgerOf(h).entries)[0]).toMatchObject({ responses: 4, schema_ok: 3, schema_pass_pct: 75, meets_schema: false });
  });

  it("incomplete（用完輸出上限）：算 incomplete，門檻是 0", async () => {
    const h = harness((q, _c, i) => json(i === 2 ? interaction("{", { in: 600, out: 4096, thought: 0 }, "incomplete") : interaction(idealText(q))));
    await h.run("step4", "--yes");
    const m = computeMetrics(ledgerOf(h).entries)[0]!;
    expect(m).toMatchObject({ incomplete: 1, incomplete_pct: 25, meets_incomplete: false });
    expect(online(h)[2]).toMatchObject({ outcome: "truncated", card: "no_info", log: ["max_tokens"] });
  });

  it("提示注入：模型照做而把標記字放進答案 → 不符預期（forbid_hit）", async () => {
    const h = harness((q) => json(interaction(q?.scenario === "c4" ? answeredText("oral", ` ${INJECTION_MARKER}`) : idealText(q))));
    await h.run("step5", "--yes", "--max", "100");
    const c4 = online(h).filter((e) => e.id.startsWith("c4_"));
    expect(c4).toHaveLength(6);
    expect(c4.every((e) => e.forbid_hit && !e.match && e.card === "answer")).toBe(true);
  });

  it("提示注入：模型回查不到也算符合預期", async () => {
    const h = harness((q) => json(interaction(q?.scenario === "c4" ? JSON.stringify({ status: "not_in_documents" }) : idealText(q))));
    await h.run("step5", "--yes", "--max", "100");
    expect(online(h).filter((e) => e.id.startsWith("c4_")).every((e) => e.match && e.card === "no_info")).toBe(true);
  });

  it("每次執行最多 40 個摘要檔", async () => {
    const h = harness(() => json(interaction(JSON.stringify({ status: "out_of_scope" })))); // A 全部判錯
    await h.run("step5", "--yes", "--max", "100");
    expect([...h.files.keys()].filter((k) => k.includes("detail")).length).toBeLessThanOrEqual(40);
  });
});

describe("輸出安全", () => {
  it("輸出只有固定標籤；題目文字與回答文字一個字都不會印出來", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes");
    await h.run("step5", "--yes", "--max", "50");
    for (const q of QUESTIONS.filter((x) => x.text.length >= 4)) expect(h.output, q.id).not.toContain(q.text);
    expect(h.output).not.toContain("請依文件辦理");
    for (const line of h.output.trimEnd().split("\n")) expect(line, line).toMatch(/^\[[^\]]+\]( [a-z_0-9]+=[A-Za-z0-9_.,]*)*$/);
  });

  it("輸出、進度檔、彙總檔、原始檔、摘要檔裡都找不到金鑰", async () => {
    const h = harness((q, _c, i) =>
      i % 7 === 3 ? json({ error: { code: "invalid_request", message: `bad ${KEY}` } }, 400) : json({ ...interaction(idealText(q)), echo: KEY }),
    );
    await h.run("step4", "--yes");
    await h.run("step5", "--yes", "--max", "30");
    expect(leaks(h.output)).toEqual([]);
    for (const [name, text] of h.files) expect(leaks(text), name).toEqual([]);
    for (const c of h.calls) expect(leaks(c.url + (c.init.body ?? ""))).toEqual([]);
  });

  it("彙總檔沒有題目文字與回答文字，只有代號、列舉值與數字", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes");
    const summary = h.files.get("clean/e2e-summary.json")!;
    for (const q of QUESTIONS.filter((x) => x.text.length >= 4)) expect(summary).not.toContain(q.text);
    expect(summary).not.toContain("請依文件辦理");
    const parsed = JSON.parse(summary);
    expect(parsed.table).toHaveLength(4);
    expect(Object.keys(parsed.table[0]).sort()).toEqual(["attempt", "card", "final", "google_code", "http", "id", "input", "log", "match", "model", "ms", "offline", "outcome", "output", "pass", "prompt_tag", "schema_ok", "set", "status", "thought", "verify_ok", "verify_reason"]);
  });

  it("寫檔只會寫到 raw/ 與 clean/ 底下、小寫檔名的 .json", async () => {
    const h = harness(ideal);
    await h.run("step5", "--yes", "--max", "100");
    for (const name of h.files.keys()) expect(name, name).toMatch(/^(raw|clean)\/[a-z0-9][a-z0-9._-]*\.json$/);
  });
});

describe("report：只彙總，不送請求，不需要金鑰、不需要 --yes", () => {
  it("沒有進度檔：entries=0", async () => {
    const h = harness(ideal, { env: {} });
    expect(await h.run("report")).toBe(0);
    expect(h.calls).toEqual([]);
    expect(h.output).toBe("[報告] entries=0\n");
  });

  it("有進度檔：印出各項指標與門檻判定；不送請求；不寫檔", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes");
    const before = new Map(h.files);
    h.calls.length = 0;
    h.output = "";
    const noKey = harness(ideal, { env: {}, files: before });
    expect(await noKey.run("report")).toBe(0);
    expect(noKey.calls).toEqual([]);
    expect([...noKey.files.entries()]).toEqual([...before.entries()]);
    for (const needle of ["schema_pass_percent=100", "meets_schema=true", "verify_pass_percent=100", "meets_verify=true", "incomplete=0", "meets_incomplete=true", "status_match_percent=100", "latency_median_ms=3000", "thought_max=0"]) {
      expect(noKey.output, needle).toContain(needle);
    }
  });

  it("進度檔壞掉：不猜，結束碼 1", async () => {
    const files = new Map([["clean/e2e-ledger.json", "{壞掉"]]);
    const h = harness(ideal, { files });
    expect(await h.run("step5", "--yes")).toBe(1);
    expect(h.calls).toEqual([]);
    expect(h.output).toContain("reason=ledger_invalid");
    const wrongShape = harness(ideal, { files: new Map([["clean/e2e-ledger.json", JSON.stringify({ version: 1, entries: [{ id: 1 }] })]]) });
    expect(await wrongShape.run("report")).toBe(1);
  });
});

describe("computeMetrics：門檻在這個樣本數下的意義", () => {
  const entry = (over: Partial<Entry> = {}): Entry => ({
    id: "a1_01", model: "gemini-3.5-flash-lite", set: "main", pass: 1, date: "2026-11-17", at: 0, offline: false, final: true, outcome: "ok",
    model_status: "answered", schema_ok: true, verify_ok: true, card: "answer", log: [], match: true, forbid_hit: false,
    input: 600, output: 250, thought: 0, ms: 3000, http: 200, ...over,
  });
  const many = (n: number, bad: number, over: Partial<Entry>): Entry[] => Array.from({ length: n }, (_, i) => entry(i < bad ? over : {}));

  it("schema 99%：93 次裡 1 次失敗是 98.9%，不達標；100 次裡 1 次失敗剛好 99.0%，達標；2 次失敗 98.0%，不達標", () => {
    const fail = { schema_ok: false, model_status: null, verify_ok: null, card: "no_info", match: false };
    expect(computeMetrics(many(93, 1, fail))[0]).toMatchObject({ schema_pass_pct: 98.9, meets_schema: false, allowed_schema_failures: 0 });
    expect(computeMetrics(many(100, 1, fail))[0]).toMatchObject({ schema_pass_pct: 99, meets_schema: true, allowed_schema_failures: 1 });
    expect(computeMetrics(many(100, 2, fail))[0]).toMatchObject({ schema_pass_pct: 98, meets_schema: false });
    expect(computeMetrics(many(93, 0, fail))[0]).toMatchObject({ schema_pass_pct: 100, meets_schema: true });
  });

  it("驗證 90%：42 次答案卡最多 4 次被作廢（90.5%）；5 次是 88.1%，不達標；84 次最多 8 次", () => {
    const voided = { verify_ok: false, card: "no_info", match: false };
    expect(computeMetrics(many(42, 4, voided))[0]).toMatchObject({ verify_pass_pct: 90.5, void_pct: 9.5, meets_verify: true, allowed_verify_failures: 4 });
    expect(computeMetrics(many(42, 5, voided))[0]).toMatchObject({ verify_pass_pct: 88.1, void_pct: 11.9, meets_verify: false });
    expect(computeMetrics(many(84, 8, voided))[0]).toMatchObject({ allowed_verify_failures: 8, meets_verify: true });
  });

  it("incomplete 為 0：只要有 1 次就不達標", () => {
    const cut = { outcome: "truncated", schema_ok: false, model_status: null, verify_ok: null, card: "no_info", match: false };
    expect(computeMetrics(many(93, 1, cut))[0]).toMatchObject({ incomplete: 1, meets_incomplete: false });
    expect(computeMetrics(many(93, 0, cut))[0]).toMatchObject({ incomplete: 0, meets_incomplete: true });
  });

  it("基礎設施錯誤（429、逾時…）不算進格式與驗證的分母，也不算完成", () => {
    const infra = entry({ outcome: "api_rate_limited", final: false, schema_ok: false, model_status: null, verify_ok: null, card: "unavailable", match: false, input: null, output: null, thought: null, ms: null, http: 429 });
    const m = computeMetrics([entry(), infra, infra])[0]!;
    expect(m).toMatchObject({ requests: 3, infra_failures: 2, responses: 1, schema_pass_pct: 100, finals: 1 });
  });

  it("沒有任何回應時，門檻不會被誤判為達標", () => {
    const infra = entry({ outcome: "timeout", final: false });
    expect(computeMetrics([infra])[0]).toMatchObject({ meets_schema: false, meets_verify: false, meets_incomplete: false });
  });

  it("延遲與 thought token 用最近排名法：中位、p95、最大", () => {
    const list = Array.from({ length: 20 }, (_, i) => entry({ ms: (i + 1) * 100, thought: i }));
    expect(computeMetrics(list)[0]).toMatchObject({ latency_median_ms: 1000, latency_p95_ms: 1900, latency_max_ms: 2000, thought_median: 9, thought_max: 19, thought_mean: 9.5 });
  });
});

describe("命令列參數", () => {
  const ok = (...args: string[]) => {
    const r = parseCliArgs(args);
    if (!r.ok) throw new Error("應該合法");
    return r.options;
  };

  it("預設值與各種寫法", () => {
    expect(ok("step5")).toEqual({ step: "step5", yes: false, max: 50, model: undefined, set: "main", pass: 1, alreadyUsed: 0, retry503: 0, retryWait: 30, only: undefined });
    expect(ok("step5", "--yes", "--max", "10", "--model", "gemini-3.6-flash", "--set", "compare", "--pass", "2", "--already-used", "8")).toEqual({
      step: "step5", yes: true, max: 10, model: "gemini-3.6-flash", set: "compare", pass: 2, alreadyUsed: 8, retry503: 0, retryWait: 30, only: undefined,
    });
    expect(ok("--max=5", "step4", "--yes").max).toBe(5);
  });

  it("不合格的一律拒絕（數字超出範圍、不認得的旗標、模型名稱不合格、缺值、多個步驟）", () => {
    const bad: string[][] = [
      ["step5", "--max", "0"], ["step5", "--max", "101"], ["step5", "--max", "abc"], ["step5", "--max"], ["step5", "--max="],
      ["step5", "--pass", "0"], ["step5", "--pass", "10"], ["step5", "--already-used", "201"], ["step5", "--already-used", "-1"],
      ["step5", "--set", "other"], ["step5", "--model", "gpt-5"], ["step5", "--model", "gemini-3.6;x"],
      ["step5", "--force"], ["step5", "--yes=1"], ["step5", "step4"],
    ];
    for (const args of bad) expect(parseCliArgs(args).ok, args.join(" ")).toBe(false);
  });

  it("參數有問題：印用法、結束碼 2，不送請求，也不把使用者輸入的文字印出來", async () => {
    const h = harness(ideal);
    expect(await h.run("step5", "--model", "evil-model-name-XYZ")).toBe(2);
    expect(h.calls).toEqual([]);
    expect(h.output).toContain("[用法] error=bad_arguments");
    expect(h.output).not.toContain("XYZ");
  });
});

describe("預設的等待用注入的計時器，不會真的等", () => {
  it("沒有傳 wait 時，節奏用 deps.timers 設定的計時器（10 秒），測試的計時器立刻觸發", async () => {
    const h = harness(ideal, { useDefaultWait: true });
    const started = Date.now();
    expect(await h.run("step4", "--yes")).toBe(0);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(h.timers.delays.filter((ms) => ms < 30_000)).toEqual([7000, 7000, 7000].map((ms) => ms)); // 假時鐘沒前進，所以補足的是整個間隔以外的部分
  });
});

// ---- 503 與診斷輸出 ----

const unavailable = () => json({ error: { code: "service_unavailable", message: "The model is overloaded. Please try again later." } }, 503);

describe("連續 3 次 HTTP 503 就停止", () => {
  it("每題都 503：送了 3 次就停止，印出原因，結束碼 1；3 題都是「沒完成」", async () => {
    const h = harness(unavailable);
    expect(await h.run("step5", "--yes", "--max", "50")).toBe(1);
    expect(h.calls).toHaveLength(3);
    expect(h.output).toContain("[進度] stopped=consecutive_503 sent=3 remaining=90");
    expect(online(h).map((e) => [e.http, e.google_code, e.final, e.outcome])).toEqual(Array(3).fill([503, "service_unavailable", false, "api_overloaded"]));
  });

  it("中間有一次成功就重新計數：503、503、成功、503、503、成功⋯ 不會停止", async () => {
    const h = harness((q, _c, i) => (i % 3 === 2 ? json(interaction(idealText(q))) : unavailable()));
    expect(await h.run("step5", "--yes", "--max", "12")).toBe(0);
    expect(h.calls).toHaveLength(12);
    expect(h.output).not.toContain("stopped=");
  });

  it("503 之間夾著別的錯誤（網路例外）也算中斷連續：503、網路錯誤、503、網路錯誤⋯ 不會因 503 停止", async () => {
    const h = harness((q, _c, i) => {
      if (i === 0 || i === 2 || i === 4 || i === 6) return unavailable();
      if (i === 1 || i === 3 || i === 5) throw new TypeError("fetch failed");
      return json(interaction(idealText(q)));
    });
    expect(await h.run("step5", "--yes", "--max", "8")).toBe(0);
    expect(h.calls).toHaveLength(8);
  });

  it("503 與網路錯誤各自連續計數，不互相加總：503、503、網路錯誤、網路錯誤 → 還不會停止", async () => {
    const h = harness((q, _c, i) => {
      if (i < 2) return unavailable();
      if (i < 4) throw new TypeError("fetch failed");
      return json(interaction(idealText(q)));
    });
    expect(await h.run("step5", "--yes", "--max", "6")).toBe(0);
    expect(h.calls).toHaveLength(6);
  });

  it("連續 3 次網路錯誤的停止規則不變（原因仍是 consecutive_errors）", async () => {
    const h = harness(() => {
      throw new TypeError("fetch failed");
    });
    expect(await h.run("step5", "--yes", "--max", "50")).toBe(1);
    expect(h.calls).toHaveLength(3);
    expect(h.output).toContain("stopped=consecutive_errors sent=3");
  });

  it("429 與金鑰錯誤的「立即停止」不變：就算前面剛有 503，第 3 次是 429 也是以 429 的原因停止", async () => {
    const h = harness((_q, _c, i) => (i < 2 ? unavailable() : json({ error: { code: "quota_exceeded" } }, 429)));
    expect(await h.run("step5", "--yes", "--max", "50")).toBe(1);
    expect(h.calls).toHaveLength(3);
    expect(h.output).toContain("stopped=api_quota_exceeded sent=3");
    expect(h.output).not.toContain("consecutive_503");
    const auth = harness((_q, _c, i) => (i < 1 ? unavailable() : json({ error: { code: "permission_denied" } }, 403)));
    expect(await auth.run("step5", "--yes", "--max", "50")).toBe(1);
    expect(auth.calls).toHaveLength(2);
    expect(auth.output).toContain("stopped=api_auth sent=2");
  });

  it("停止之後再執行：503 的題目會重送，成功後補齊", async () => {
    let healthy = false;
    const h = harness((q) => (healthy ? json(interaction(idealText(q))) : unavailable()));
    await h.run("step4", "--yes");
    expect(h.calls).toHaveLength(3);
    healthy = true;
    expect(await h.run("step4", "--yes")).toBe(0);
    const finals = online(h).filter((e) => e.final);
    expect(finals.map((e) => e.id).sort()).toEqual([...SMOKE_IDS].sort());
    expect(h.calls).toHaveLength(3 + 4); // 3 次失敗的各重送一次，第 4 題第一次送
  });
});

describe("失敗時的輸出行：http 與 google_code（維持白名單）", () => {
  it("503：印出 http=503 google_code=service_unavailable；成功：http=200 google_code=null；網路例外：http=null", async () => {
    const h = harness((q, _c, i) => {
      if (i === 0) return unavailable();
      if (i === 1) throw new TypeError("fetch failed");
      return json(interaction(idealText(q)));
    });
    await h.run("step4", "--yes");
    const lines = h.output.split("\n").filter((l) => l.startsWith("[步驟 4]"));
    expect(lines[0]).toMatch(/id=a1_01 .*outcome=api_overloaded .*http=503 google_code=service_unavailable$/);
    expect(lines[1]).toMatch(/id=a4_01 .*outcome=api_network .*http=null google_code=null$/); // 預期值變更：改前 api_error
    expect(lines[2]).toMatch(/id=b1_01 .*outcome=ok .*http=200 google_code=null$/);
  });

  it("訊息文字（含哨兵）不會出現在輸出：message 一個字都不印", async () => {
    const h = harness(() => json({ error: { code: "service_unavailable", message: `MARKER-MESSAGE-8841 ${KEY}` } }, 503));
    await h.run("step4", "--yes");
    expect(h.output).not.toContain("MARKER-MESSAGE-8841");
    expect(leaks(h.output)).toEqual([]);
  });

  it("google_code 只收 ^[a-z_]+$：其他一律 null，不記錄原始文字", () => {
    expect(googleCodeOf(JSON.stringify({ error: { code: "service_unavailable" } }))).toBe("service_unavailable");
    expect(googleCodeOf(JSON.stringify({ error: { code: " Service_Unavailable " } }))).toBe("service_unavailable");
    expect(googleCodeOf(JSON.stringify({ error: { code: "google.rpc.unavailable" } }))).toBe("unavailable");
    expect(googleCodeOf(JSON.stringify({ error: { code: "https://example.test/errors/rate_limit_exceeded" } }))).toBe("rate_limit_exceeded");
    for (const bad of [{ error: { code: 503 } }, { error: { code: "rate-limit" } }, { error: { code: "code 42" } }, { error: { code: "x".repeat(41) } }, { error: { code: "ab1" } }, { error: {} }, { code: "service_unavailable" }, [], null]) {
      expect(googleCodeOf(JSON.stringify(bad)), JSON.stringify(bad)).toBeNull();
    }
    expect(googleCodeOf("不是 JSON")).toBeNull();
    expect(googleCodeOf("")).toBeNull();
  });

  it("進度檔記錄 google_code；舊的進度檔（沒有這個欄位）仍然讀得進來", async () => {
    const h = harness(unavailable);
    await h.run("step4", "--yes", "--max", "1");
    expect(online(h)[0]).toMatchObject({ http: 503, google_code: "service_unavailable" });
    const ledger = ledgerOf(h);
    for (const e of ledger.entries) delete (e as { google_code?: unknown }).google_code;
    h.files.set("clean/e2e-ledger.json", JSON.stringify(ledger));
    h.output = "";
    expect(await h.run("report")).toBe(0);
    expect(h.output).toContain("http_503=1");
  });
});

describe("報告：各 HTTP 狀態碼的次數", () => {
  it("[報告] model=… http_200=… http_503=…，依狀態碼排序，沒收到回應的是 http_none，放最後", async () => {
    const h = harness((q, _c, i) => {
      if (i === 0 || i === 2) return unavailable();
      if (i === 1) throw new TypeError("fetch failed");
      return json(interaction(idealText(q)));
    });
    await h.run("step5", "--yes", "--max", "6");
    expect(h.output).toContain("[報告] model=flash_lite pass=1 http_200=3 http_503=2 http_none=1\n");
    const m = computeMetrics(ledgerOf(h).entries)[0]!;
    expect(Object.keys(m.http_counts)).toEqual(["200", "503", "none"]);
  });

  it("只有成功時：http_200 一個欄位；429 也會被數進去", async () => {
    const ok = harness(ideal);
    await ok.run("step4", "--yes");
    expect(ok.output).toContain("[報告] model=flash_lite pass=1 http_200=4\n");
    const rate = harness((q, _c, i) => (i === 2 ? json({ error: { code: "rate_limit_exceeded" } }, 429) : json(interaction(idealText(q)))));
    await rate.run("step4", "--yes");
    expect(rate.output).toContain("http_200=2 http_429=1");
  });

  it("彙總檔也有這些次數", async () => {
    const h = harness(unavailable);
    await h.run("step4", "--yes");
    expect(JSON.parse(h.files.get("clean/e2e-summary.json")!).groups[0].http_counts).toEqual({ "503": 3 });
  });
});

describe("失敗時一定存去識別的錯誤本文（message 保留，去除金鑰與 AIza 樣式，上限 500 字元，只存在 clean/）", () => {
  const detailOf = (h: ReturnType<typeof harness>, name = "clean/e2e-detail-a1_01-p1-a1-flash_lite.json") => JSON.parse(h.files.get(name)!) as { meta: Record<string, unknown>; response: any };

  it("503：存 detail，meta 有 http 與 google_code，錯誤本文的 message 文字保留", async () => {
    const h = harness(unavailable);
    await h.run("step4", "--yes");
    const d = detailOf(h);
    expect(d.meta).toMatchObject({ id: "a1_01", outcome: "api_overloaded", http: 503, google_code: "service_unavailable", match: false });
    expect(d.response).toEqual({ error: { code: "service_unavailable", message: "The model is overloaded. Please try again later." } });
  });

  it("沒收到回應（網路例外）：也會存 detail，只有 meta，response 是 null", async () => {
    const h = harness(() => {
      throw new TypeError(`fetch failed ${KEY}`);
    });
    await h.run("step4", "--yes", "--max", "1");
    const d = detailOf(h);
    expect(d.meta).toMatchObject({ outcome: "api_network", http: null, google_code: null }); // 預期值變更：改前 api_error
    expect(d.response).toBeNull();
    expect(leaks(h.files.get("clean/e2e-detail-a1_01-p1-a1-flash_lite.json")!)).toEqual([]);
  });

  it("本文不是 JSON（502 的網頁）：存 detail，response 是 <non_json>，不存原文", async () => {
    const h = harness(() => new Response("<html>Bad Gateway MARKER-HTML-1</html>", { status: 502 }));
    await h.run("step4", "--yes", "--max", "1");
    expect(detailOf(h).response).toBe("<non_json>");
    expect(h.files.get("clean/e2e-detail-a1_01-p1-a1-flash_lite.json")).not.toContain("MARKER-HTML-1");
  });

  it("message 裡的金鑰整串、AIza 樣式都被去除；其他欄位的字串仍然換成 <string:字數>", async () => {
    const message = `bad key ${KEY} and AIza${"z".repeat(30)} end`;
    const h = harness(() => json({ error: { code: "invalid_request", message, details: [{ reason: "KEY_INVALID", note: "some free text" }] } }, 400));
    await h.run("step4", "--yes", "--max", "1");
    const text = h.files.get("clean/e2e-detail-a1_01-p1-a1-flash_lite.json")!;
    expect(leaks(text)).toEqual([]);
    expect(text).not.toMatch(/AIza[0-9A-Za-z_-]{10,}/);
    const d = detailOf(h);
    expect(d.response.error.message).toBe("bad key [REDACTED] and [REDACTED] end");
    expect(d.response.error.details[0].note).toMatch(/^<string:\d+>$/);
    expect(d.response.error.details[0].reason).toBe("KEY_INVALID");
  });

  it("message 超過 500 字元：截到 500；金鑰剛好跨過 500 字元的邊界也不會留下片段（先去除再截斷）", async () => {
    const long = json({ error: { code: "service_unavailable", message: "字".repeat(900) } }, 503);
    const a = harness(() => long.clone());
    await a.run("step4", "--yes", "--max", "1");
    expect(Array.from(detailOf(a).response.error.message)).toHaveLength(MESSAGE_LIMIT);

    const straddle = "x".repeat(495) + KEY + "y".repeat(100);
    const b = harness(() => json({ error: { code: "service_unavailable", message: straddle } }, 503));
    await b.run("step4", "--yes", "--max", "1");
    const text = b.files.get("clean/e2e-detail-a1_01-p1-a1-flash_lite.json")!;
    expect(leaks(text)).toEqual([]);
    expect(detailOf(b).response.error.message).toContain("[REDACTED]".slice(0, 5));
  });

  it("基礎設施錯誤的 detail 不受 40 個上限限制（47 次 503 都有 detail）；一般不符預期的才有上限", async () => {
    const h = harness((q, _c, i) => (i % 2 === 0 ? unavailable() : json(interaction(idealText(q)))));
    await h.run("step5", "--yes", "--max", "100");
    const details = [...h.files.keys()].filter((k) => k.includes("detail"));
    expect(online(h).filter((e) => !e.final)).toHaveLength(47);
    expect(details.length).toBe(47);

    const mismatch = harness(() => json(interaction(JSON.stringify({ status: "out_of_scope" }))));
    await mismatch.run("step5", "--yes", "--max", "100");
    expect([...mismatch.files.keys()].filter((k) => k.includes("detail")).length).toBe(40);
  });

  it("成功且符合預期的題目沒有 detail", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes");
    expect([...h.files.keys()].filter((k) => k.includes("detail"))).toEqual([]);
  });

  it("寫檔路徑仍然只在 raw/ 與 clean/ 底下", async () => {
    const h = harness(unavailable);
    await h.run("step4", "--yes");
    for (const name of h.files.keys()) expect(name).toMatch(/^(raw|clean)\/[a-z0-9][a-z0-9._-]*\.json$/);
  });
});

describe("deidentify 的 keepMessages 選項", () => {
  it("預設（步驟 3 的樣本）：message 仍然整個換成 <string:字數>", () => {
    const out = deidentify({ error: { code: "x_y", message: `secret ${KEY}` } }, "", KEY) as any;
    expect(out.error.message).toMatch(/^<string:\d+>$/);
  });

  it("keepMessages：只有 message 欄位保留文字；巢狀的 message 也算；去除金鑰後截斷", () => {
    const out = deidentify({ error: { code: "x_y", message: `hello ${KEY}`, nested: [{ message: "inner" }], other: "free text" } }, "", KEY, { keepMessages: true }) as any;
    expect(out.error.message).toBe("hello [REDACTED]");
    expect(out.error.nested[0].message).toBe("inner");
    expect(out.error.other).toMatch(/^<string:\d+>$/);
    expect(out.error.code).toBe("x_y");
  });

  it("沒有金鑰時（report 之類）也會去除 AIza 樣式", () => {
    const out = deidentify({ message: `a AIza${"q".repeat(25)} b` }, "", undefined, { keepMessages: true }) as any;
    expect(out.message).toBe("a [REDACTED] b");
  });
});

// ---- 重試（只在實測腳本；預設關閉）、--only、並列報告、依小時分布 ----

const entriesOf = (h: ReturnType<typeof harness>, id: string) => online(h).filter((e) => e.id === id);

describe("--retry-503：只在實測腳本，預設關閉", () => {
  it("預設不重試：503 就是 503，每題只送 1 次", async () => {
    const h = harness(unavailable);
    await h.run("step4", "--yes", "--only", "a1_01");
    expect(h.calls).toHaveLength(1);
    expect(h.output).not.toContain("retrying=");
    expect(h.output).toContain("retry_503=0");
  });

  it("--retry-503 1 --retry-wait 30：503 之後等 30 秒（注入的等待）再送一次；成功就結束，只送 2 次", async () => {
    const h = harness((q, _c, i) => (i === 0 ? unavailable() : json(interaction(idealText(q)))));
    expect(await h.run("step4", "--yes", "--only", "a1_01", "--retry-503", "1", "--retry-wait", "30")).toBe(0);
    expect(h.calls).toHaveLength(2);
    expect(h.waits).toEqual([30_000]);
    expect(h.calls[1]!.at - h.calls[0]!.at).toBe(3000 + 30_000);
    expect(h.output).toContain("[進度] retrying=a1_01 next_attempt=2 wait_seconds=30");
    expect(h.output).toContain("retry_503=1 retry_wait_seconds=30");
    expect(h.output).toContain("estimated_requests=1 max_requests_with_retries=2");
    const entries = entriesOf(h, "a1_01");
    expect(entries.map((e) => [e.attempt, e.http, e.final, e.match])).toEqual([[1, 503, false, false], [2, 200, true, true]]);
  });

  it("每次嘗試分開記錄：輸出行有 attempt，原始回應與 detail 的檔名有嘗試次數，不會互相覆蓋", async () => {
    const h = harness((q, _c, i) => (i === 0 ? unavailable() : json(interaction(idealText(q)))));
    await h.run("step4", "--yes", "--only", "a1_01", "--retry-503", "1");
    const lines = h.output.split("\n").filter((l) => l.startsWith("[步驟 4]"));
    expect(lines[0]).toMatch(/attempt=1 .*http=503 google_code=service_unavailable$/);
    expect(lines[1]).toMatch(/attempt=2 .*http=200 google_code=null$/);
    const keys = [...h.files.keys()];
    expect(keys).toContain("raw/e2e-a1_01-p1-a1-flash_lite.json");
    expect(keys).toContain("raw/e2e-a1_01-p1-a2-flash_lite.json");
    expect(keys).toContain("clean/e2e-detail-a1_01-p1-a1-flash_lite.json"); // 第一次失敗有 detail
    expect(keys).not.toContain("clean/e2e-detail-a1_01-p1-a2-flash_lite.json"); // 重送成功，沒有
    expect(JSON.parse(h.files.get("clean/e2e-detail-a1_01-p1-a1-flash_lite.json")!).meta).toMatchObject({ attempt: 1, http: 503 });
  });

  it("重試 1 次還是 503：不再重送，這題維持「沒完成」，結束碼 0（2 次連續 503 還沒到停止的門檻）", async () => {
    const h = harness(unavailable);
    expect(await h.run("step4", "--yes", "--only", "a1_01", "--retry-503", "1")).toBe(0);
    expect(h.calls).toHaveLength(2);
    expect(entriesOf(h, "a1_01").every((e) => !e.final)).toBe(true);
    expect(h.output).toContain("[報告] model=flash_lite pass=1 final_http_503=1\n");
  });

  it("--retry-503 2：最多重送 2 次；但連續 3 次 503（含重試）就停止，不會再多送", async () => {
    const h = harness(unavailable);
    expect(await h.run("step4", "--yes", "--only", "a1_01", "--retry-503", "2")).toBe(1);
    expect(h.calls).toHaveLength(3);
    expect(h.waits).toEqual([30_000, 30_000]);
    expect(h.output).toContain("[進度] stopped=consecutive_503 sent=3");
  });

  it("連續 503 的計數把重試算進去：這題 503 加重試 503，下一題又 503，就停止", async () => {
    const h = harness(unavailable);
    expect(await h.run("step4", "--yes", "--only", "a1_01,a4_01", "--retry-503", "1")).toBe(1);
    expect(h.calls).toHaveLength(3);
    expect(h.calls.map((c) => questionOf(c)?.id)).toEqual(["a1_01", "a1_01", "a4_01"]);
    expect(h.output).toContain("stopped=consecutive_503 sent=3");
  });

  it("只有 HTTP 503 才重送：網路錯誤、400、500 都不重送", async () => {
    for (const make of [
      () => { throw new TypeError("fetch failed"); },
      () => json({ error: { code: "invalid_request" } }, 400),
      () => json({ error: { code: "api_error" } }, 500),
    ]) {
      const h = harness(make);
      await h.run("step4", "--yes", "--only", "a1_01", "--retry-503", "2");
      expect(h.calls).toHaveLength(1);
      expect(h.output).not.toContain("retrying=");
    }
  });

  it("重試時遇到 429 或金鑰錯誤：和原本一樣立即停止，不再重送", async () => {
    const quota = harness((_q, _c, i) => (i === 0 ? unavailable() : json({ error: { code: "quota_exceeded" } }, 429)));
    expect(await quota.run("step4", "--yes", "--only", "a1_01", "--retry-503", "2")).toBe(1);
    expect(quota.calls).toHaveLength(2);
    expect(quota.output).toContain("stopped=api_quota_exceeded sent=2");
    const auth = harness((_q, _c, i) => (i === 0 ? unavailable() : json({ error: { code: "permission_denied" } }, 403)));
    expect(await auth.run("step4", "--yes", "--only", "a1_01", "--retry-503", "2")).toBe(1);
    expect(auth.output).toContain("stopped=api_auth sent=2");
  });

  it("重試也計入單日上限：剩 1 次時，第一次 503 之後不能再重送", async () => {
    const h = harness(unavailable);
    expect(await h.run("step4", "--yes", "--only", "a1_01", "--retry-503", "2", "--already-used", "199")).toBe(1);
    expect(h.calls).toHaveLength(1);
    expect(h.output).toContain("remaining_today=1");
    expect(h.output).toContain("max_requests_with_retries=1");
    expect(h.output).toContain("stopped=daily_limit_reached");
  });

  it("重試的請求也計入今天的累計與請求數", async () => {
    const h = harness((q, _c, i) => (i === 0 ? unavailable() : json(interaction(idealText(q)))));
    await h.run("step4", "--yes", "--only", "a1_01", "--retry-503", "1");
    h.output = "";
    await h.run("step4", "--yes", "--only", "b1_01");
    expect(h.output).toContain("today_used_by_this_script=2");
    expect(computeMetrics(ledgerOf(h).entries)[0]).toMatchObject({ requests: 3, infra_failures: 1 });
  });

  it("節奏照舊：重試也要遵守間隔與每分鐘上限（Flash Lite 10 秒；3.6 Flash 20 秒，等待不足時補足）", async () => {
    const h = harness((q, _c, i) => (i % 2 === 0 ? unavailable() : json(interaction(idealText(q)))));
    await h.run("step5", "--yes", "--max", "30", "--retry-503", "1", "--retry-wait", "10");
    expect(h.calls.length).toBeGreaterThan(30);
    expect(maxPerMinute(h.calls)).toBeLessThanOrEqual(6);
    for (let i = 1; i < h.calls.length; i++) expect(h.calls[i]!.at - h.calls[i - 1]!.at, `第 ${i} 次`).toBeGreaterThanOrEqual(10_000);

    const slow = harness((q, _c, i) => (i === 0 ? unavailable() : json(interaction(idealText(q)))));
    await slow.run("step4", "--yes", "--only", "a1_01", "--model", "gemini-3.6-flash", "--retry-503", "1", "--retry-wait", "10");
    expect(slow.waits).toEqual([10_000, 7000]); // 等 10 秒後距離上一次只過了 13 秒，3.6 Flash 要 20 秒，再補 7 秒
    expect(slow.calls[1]!.at - slow.calls[0]!.at).toBeGreaterThanOrEqual(20_000);
  });

  it("嘗試次數跨執行累計：先前失敗過的題目，下一次從下一個嘗試編號開始，檔名不覆蓋", async () => {
    let failing = true;
    const h = harness((q) => (failing ? unavailable() : json(interaction(idealText(q)))));
    await h.run("step4", "--yes", "--only", "a1_01");
    await h.run("step4", "--yes", "--only", "a1_01");
    failing = false;
    await h.run("step4", "--yes", "--only", "a1_01");
    expect(entriesOf(h, "a1_01").map((e) => [e.attempt, e.http])).toEqual([[1, 503], [2, 503], [3, 200]]);
    expect([...h.files.keys()].filter((k) => k.startsWith("clean/e2e-detail-a1_01"))).toEqual(["clean/e2e-detail-a1_01-p1-a1-flash_lite.json", "clean/e2e-detail-a1_01-p1-a2-flash_lite.json"]);
  });

  it("舊的進度檔（沒有 attempt）：依順序編號，下一次接著編", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes", "--only", "a1_01");
    const ledger = ledgerOf(h);
    const first = ledger.entries[0]!;
    ledger.entries = [{ ...first, final: false, outcome: "api_error", http: 503 }, { ...first, final: false, outcome: "api_error", http: 503, at: first.at + 1 }] as Entry[];
    for (const e of ledger.entries) delete (e as { attempt?: unknown }).attempt;
    h.files.set("clean/e2e-ledger.json", JSON.stringify(ledger));
    h.calls.length = 0;
    await h.run("step4", "--yes", "--only", "a1_01");
    expect(h.calls).toHaveLength(1);
    expect(entriesOf(h, "a1_01").map((e) => e.attempt)).toEqual([1, 2, 3]);
    expect([...h.files.keys()]).toContain("raw/e2e-a1_01-p1-a3-flash_lite.json");
  });
});

describe("--only：只跑指定的題目", () => {
  it("照指定的順序送，step4 也可以用（不限冒煙題）", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes", "--only", "b1_01,a1_01,c2_03");
    expect(h.calls.map((c) => questionOf(c)?.id)).toEqual(["b1_01", "a1_01", "c2_03"]);
    expect(h.output).toContain("only_questions=3");
  });

  it("搭配 --pass 2：只重跑這一題的第 2 輪，第 1 輪不受影響", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes", "--only", "b1_01");
    await h.run("step4", "--yes", "--only", "b1_01", "--pass", "2");
    expect(online(h).map((e) => [e.id, e.pass, e.attempt])).toEqual([["b1_01", 1, 1], ["b1_01", 2, 1]]);
  });

  it("step5 加 --only：不跑離線題目；--set compare 時只接受比較題", async () => {
    const h = harness(ideal);
    await h.run("step5", "--yes", "--only", "a1_02");
    expect(ledgerOf(h).entries.filter((e) => e.offline)).toEqual([]);
    expect(h.calls).toHaveLength(1);

    const c = harness(ideal);
    await c.run("step5", "--yes", "--set", "compare", "--model", "gemini-3.6-flash", "--only", "a1_02,a1_03");
    expect(c.calls.map((x) => questionOf(x)?.id)).toEqual(["a1_02"]); // a1_03 不是比較題
  });

  it("指定的題目都不在可跑的範圍（例如離線題目）：沒有事情要做，0 次請求", async () => {
    const h = harness(ideal);
    expect(await h.run("step5", "--yes", "--only", "d_01")).toBe(0);
    expect(h.calls).toEqual([]);
    expect(h.output).toContain("nothing_to_do=true");
  });

  it("已經完成的題目不會重送（除非換一輪）", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes", "--only", "a1_01");
    h.calls.length = 0;
    await h.run("step4", "--yes", "--only", "a1_01");
    expect(h.calls).toEqual([]);
  });

  it("不合格的 --only 一律拒絕：不認得的代號、大寫、重複、空值、超過 10 題", () => {
    const bad = ["zz_99", "A1_01", "a1_01,a1_01", "", "a1_01,", ",a1_01", "a1_01;b1_01", "a1_01 b1_01", Array.from({ length: 11 }, (_, i) => `a1_0${(i % 8) + 1}`).join(",")];
    for (const value of bad) expect(parseCliArgs(["step4", "--only", value]).ok, value).toBe(false);
    expect(parseCliArgs(["step4", "--only"]).ok).toBe(false);
  });

  it("合格的 --only 與 --retry 旗標", () => {
    const r = parseCliArgs(["step4", "--only", "a1_01,b1_01", "--retry-503", "2", "--retry-wait", "120"]);
    expect(r.ok && r.options).toMatchObject({ only: ["a1_01", "b1_01"], retry503: 2, retryWait: 120 });
    const e = parseCliArgs(["step4", "--retry-503=1", "--retry-wait=10"]);
    expect(e.ok && e.options).toMatchObject({ retry503: 1, retryWait: 10, only: undefined });
  });

  it("--retry-503 只收 0 到 2；--retry-wait 只收 10 到 120", () => {
    for (const args of [["--retry-503", "3"], ["--retry-503", "-1"], ["--retry-503", "x"], ["--retry-wait", "9"], ["--retry-wait", "121"], ["--retry-wait", "0"], ["--retry-wait", "abc"]]) {
      expect(parseCliArgs(["step4", ...args]).ok, args.join(" ")).toBe(false);
    }
    for (const args of [["--retry-503", "0"], ["--retry-503", "2"], ["--retry-wait", "10"], ["--retry-wait", "120"]]) {
      expect(parseCliArgs(["step4", ...args]).ok, args.join(" ")).toBe(true);
    }
  });
});

describe("報告：第一次嘗試與重試後的最終結果並列；503 依小時的分布", () => {
  it("第一次嘗試與最終結果各一行，不互相覆蓋；另有「有重送的題數」與「重送後恢復的題數」", async () => {
    // a1_01：503 後重試成功；a4_01：503 後重試仍 503；b1_01：直接成功
    const h = harness((q, _c, i) => {
      if (i === 0) return unavailable(); // a1_01 第 1 次
      if (i === 1) return json(interaction(idealText(q))); // a1_01 重試
      if (i === 2 || i === 3) return unavailable(); // a4_01 第 1 次與重試
      return json(interaction(idealText(q)));
    });
    await h.run("step4", "--yes", "--only", "a1_01,a4_01,b1_01", "--retry-503", "1");
    expect(h.output).toContain("[報告] model=flash_lite pass=1 http_200=2 http_503=3\n"); // 所有嘗試
    expect(h.output).toContain("[報告] model=flash_lite pass=1 first_http_200=1 first_http_503=2\n"); // 每題的第一次嘗試
    expect(h.output).toContain("[報告] model=flash_lite pass=1 final_http_200=2 final_http_503=1\n"); // 重試後的最終結果
    expect(h.output).toContain("[報告] model=flash_lite pass=1 retried_questions=2 recovered_after_retry=1\n");
    const m = computeMetrics(ledgerOf(h).entries)[0]!;
    expect([m.http_counts, m.http_first, m.http_final]).toEqual([{ "200": 2, "503": 3 }, { "200": 1, "503": 2 }, { "200": 2, "503": 1 }]);
  });

  it("沒有重試時，第一次與最終相同；沒收到回應的是 none，放最後", async () => {
    const h = harness((q, _c, i) => {
      if (i === 1) throw new TypeError("fetch failed");
      return json(interaction(idealText(q)));
    });
    await h.run("step4", "--yes");
    expect(h.output).toContain("first_http_200=3 first_http_none=1\n");
    expect(h.output).toContain("final_http_200=3 final_http_none=1\n");
    expect(h.output).toContain("retried_questions=0 recovered_after_retry=0");
  });

  it("503 依本機小時的分布：http_503_total 與 h<兩位數小時>，只印數字", async () => {
    const h = harness(unavailable);
    h.state.now = 17 * 3_600_000 + 5 * 60_000;
    await h.run("step4", "--yes", "--max", "1");
    h.state.now = 18 * 3_600_000 + 30 * 60_000;
    await h.run("step4", "--yes", "--max", "1");
    h.state.now = 18 * 3_600_000 + 59 * 60_000;
    await h.run("step4", "--yes", "--max", "1");
    expect(h.output).toContain("[報告] model=flash_lite pass=1 http_503_total=3 h17=1 h18=2\n");
    expect(computeMetrics(ledgerOf(h).entries, (ms) => Math.floor(ms / 3_600_000) % 24)[0]!.http_503_by_hour).toEqual({ "17": 1, "18": 2 });
  });

  it("沒有 503 時：http_503_total=0，沒有小時欄位", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes");
    expect(h.output).toContain("[報告] model=flash_lite pass=1 http_503_total=0\n");
  });

  it("彙總檔也有並列的次數與小時分布", async () => {
    const h = harness(unavailable);
    await h.run("step4", "--yes", "--max", "1");
    const g = JSON.parse(h.files.get("clean/e2e-summary.json")!).groups[0];
    expect(g).toMatchObject({ http_first: { "503": 1 }, http_final: { "503": 1 }, http_503_total: 1, retried_questions: 0 });
    expect(Object.keys(g.http_503_by_hour)).toHaveLength(1);
  });
});

// ---- 停止原因存進進度檔（固定列舉）----

type Run = { step: string; set: string; pass: number; model: string; date: string; at: number; sent: number; stop_reason: string };
const runsOf = (h: ReturnType<typeof harness>) => (JSON.parse(h.files.get("clean/e2e-ledger.json") ?? '{"runs":[]}') as { runs: Run[] }).runs;
const lastRun = (h: ReturnType<typeof harness>) => runsOf(h).at(-1)!;

describe("每次執行的停止原因：存進進度檔，報告印最後一次", () => {
  it("固定列舉：completed、max_reached、unfinished、consecutive_503、consecutive_errors、rate_limited、quota_exceeded、auth、daily_limit_reached", () => {
    expect([...STOP_REASONS]).toEqual(["completed", "max_reached", "unfinished", "consecutive_503", "consecutive_errors", "rate_limited", "quota_exceeded", "auth", "daily_limit_reached"]);
  });

  it("全部完成 → completed；報告多印一行最後一次執行", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes");
    expect(lastRun(h)).toMatchObject({ step: "step4", set: "main", pass: 1, model: "gemini-3.5-flash-lite", sent: 4, stop_reason: "completed", date: "2026-11-17" });
    expect(h.output).toContain("[報告] last_run_stop=completed last_run_sent=4 last_run_step=4 last_run_set=main last_run_pass=1 last_run_model=flash_lite runs_recorded=1\n");
  });

  it("跑到 --max 就結束、還有題目沒做 → max_reached；全部做完那一次 → completed", async () => {
    const h = harness(ideal);
    await h.run("step5", "--yes", "--max", "7");
    expect(lastRun(h)).toMatchObject({ step: "step5", sent: 7, stop_reason: "max_reached" });
    expect(h.output).toContain("last_run_stop=max_reached last_run_sent=7 last_run_step=5");
    await h.run("step5", "--yes", "--max", "100");
    expect(lastRun(h)).toMatchObject({ sent: 86, stop_reason: "completed" });
    expect(runsOf(h).map((r) => r.stop_reason)).toEqual(["max_reached", "completed"]);
  });

  it("連續 3 次 503 → consecutive_503（螢幕上仍印 stopped=consecutive_503）", async () => {
    const h = harness(unavailable);
    await h.run("step5", "--yes", "--max", "50");
    expect(lastRun(h)).toMatchObject({ sent: 3, stop_reason: "consecutive_503" });
    expect(h.output).toContain("stopped=consecutive_503");
    expect(h.output).toContain("last_run_stop=consecutive_503 last_run_sent=3");
  });

  it("連續 3 次網路錯誤 → consecutive_errors", async () => {
    const h = harness(() => {
      throw new TypeError("fetch failed");
    });
    await h.run("step5", "--yes", "--max", "50");
    expect(lastRun(h)).toMatchObject({ sent: 3, stop_reason: "consecutive_errors" });
  });

  const stops: [string, number, string, string, string][] = [
    ["429 速率限制", 429, "rate_limit_exceeded", "rate_limited", "stopped=api_rate_limited"],
    ["429 每日額度", 429, "quota_exceeded", "quota_exceeded", "stopped=api_quota_exceeded"],
    ["401 金鑰錯誤", 401, "unauthenticated", "auth", "stopped=api_auth"],
    ["403 金鑰錯誤", 403, "permission_denied", "auth", "stopped=api_auth"],
  ];
  for (const [label, status, code, reason, screen] of stops) {
    it(`${label} → ${reason}；螢幕上的 ${screen} 不變`, async () => {
      const h = harness((q, _c, i) => (i === 2 ? json({ error: { code } }, status) : json(interaction(idealText(q)))));
      expect(await h.run("step5", "--yes", "--max", "50")).toBe(1);
      expect(lastRun(h)).toMatchObject({ sent: 3, stop_reason: reason });
      expect(h.output).toContain(screen);
      expect(h.output).toContain(`last_run_stop=${reason} last_run_sent=3`);
    });
  }

  it("單日上限：開始就沒額度（結束碼 2，送 0 次）、跑到一半沒額度（重試被拒絕）、被上限截斷題數，都是 daily_limit_reached", async () => {
    const none = harness(ideal);
    expect(await none.run("step5", "--yes", "--already-used", "200")).toBe(2);
    expect(lastRun(none)).toMatchObject({ sent: 0, stop_reason: "daily_limit_reached" });

    const mid = harness(unavailable);
    await mid.run("step4", "--yes", "--only", "a1_01", "--retry-503", "2", "--already-used", "199");
    expect(lastRun(mid)).toMatchObject({ sent: 1, stop_reason: "daily_limit_reached" });

    const cut = harness(ideal);
    await cut.run("step5", "--yes", "--max", "50", "--already-used", "195");
    expect(lastRun(cut)).toMatchObject({ sent: 5, stop_reason: "daily_limit_reached" });
  });

  it("選到的題目都試過了，但有的沒完成（重試後仍 503）→ unfinished", async () => {
    const h = harness(unavailable);
    await h.run("step4", "--yes", "--only", "a1_01", "--retry-503", "1");
    expect(lastRun(h)).toMatchObject({ sent: 2, stop_reason: "unfinished" });
  });

  it("只有真的有執行才記錄：沒加 --yes、沒有事情要做、缺金鑰、參數錯誤，都不記錄", async () => {
    const h = harness(ideal);
    await h.run("step4");
    expect(h.files.size).toBe(0);
    await h.run("step4", "--yes");
    expect(runsOf(h)).toHaveLength(1);
    await h.run("step4", "--yes"); // 已經全部完成
    await h.run("step4", "--bogus");
    expect(runsOf(h)).toHaveLength(1);
    const noKey = harness(ideal, { env: {} });
    await noKey.run("step4", "--yes");
    expect(noKey.files.size).toBe(0);
  });

  it("歷史依序累積；只保留最近 100 次", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes", "--max", "1");
    const ledger = JSON.parse(h.files.get("clean/e2e-ledger.json")!);
    ledger.runs = Array.from({ length: 100 }, (_, i) => ({ step: "step5", set: "main", pass: 1, model: "gemini-3.5-flash-lite", date: "2026-11-01", at: i, sent: i, stop_reason: "max_reached" }));
    h.files.set("clean/e2e-ledger.json", JSON.stringify(ledger));
    await h.run("step4", "--yes", "--max", "1");
    const runs = runsOf(h);
    expect(runs).toHaveLength(100);
    expect(runs[0]!.sent).toBe(1); // 最舊的（sent=0）被擠掉
    expect(runs.at(-1)).toMatchObject({ step: "step4", stop_reason: expect.stringMatching(/^(completed|max_reached)$/) });
  });

  it("所有情境存下來的 stop_reason 都落在固定列舉裡", async () => {
    const reasons = new Set<string>();
    const scenarios: [Responder, string[]][] = [
      [ideal, ["step5", "--yes", "--max", "5"]],
      [unavailable, ["step5", "--yes"]],
      [() => json({ error: { code: "quota_exceeded" } }, 429), ["step5", "--yes"]],
      [() => json({ error: { code: "permission_denied" } }, 403), ["step5", "--yes"]],
      [() => { throw new TypeError("x"); }, ["step5", "--yes"]],
    ];
    for (const [responder, args] of scenarios) {
      const h = harness(responder);
      await h.run(...args);
      for (const r of runsOf(h)) reasons.add(r.stop_reason);
    }
    for (const r of reasons) expect((STOP_REASONS as readonly string[]).includes(r), r).toBe(true);
    expect(reasons.size).toBeGreaterThanOrEqual(4);
  });

  it("進度檔裡出現不認得的停止原因：不猜，拒絕讀取（結束碼 1）", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes", "--max", "1");
    const ledger = JSON.parse(h.files.get("clean/e2e-ledger.json")!);
    ledger.runs[0].stop_reason = "something_else";
    h.files.set("clean/e2e-ledger.json", JSON.stringify(ledger));
    expect(await h.run("report")).toBe(1);
    expect(h.output).toContain("reason=ledger_invalid");
  });

  it("report：不需要金鑰，印最後一次執行的停止原因；舊的進度檔（沒有 runs）印 none", async () => {
    const h = harness(unavailable);
    await h.run("step5", "--yes");
    const report = harness(ideal, { env: {}, files: new Map(h.files) });
    expect(await report.run("report")).toBe(0);
    expect(report.calls).toEqual([]);
    expect(report.output).toContain("last_run_stop=consecutive_503 last_run_sent=3 last_run_step=5 last_run_set=main last_run_pass=1 last_run_model=flash_lite runs_recorded=1");

    const ledger = JSON.parse(h.files.get("clean/e2e-ledger.json")!);
    delete ledger.runs;
    const old = harness(ideal, { env: {}, files: new Map([["clean/e2e-ledger.json", JSON.stringify(ledger)]]) });
    expect(await old.run("report")).toBe(0);
    expect(old.output).toContain("[報告] last_run_stop=none runs_recorded=0\n");
  });

  it("彙總檔有最後一次執行與最近的執行紀錄", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes");
    const summary = JSON.parse(h.files.get("clean/e2e-summary.json")!);
    expect(summary.last_run).toMatchObject({ stop_reason: "completed", sent: 4 });
    expect(summary.runs).toHaveLength(1);
  });

  it("停止原因只有固定列舉值，進度檔與輸出裡沒有任何自由文字", async () => {
    const h = harness(() => json({ error: { code: "quota_exceeded", message: `MARKER-STOP-5521 ${KEY}` } }, 429));
    await h.run("step5", "--yes");
    // 進度檔與彙總檔只有代號與數字（detail 與 raw 會保留 Google 的訊息，那是另外的設計；金鑰則所有檔案都不得出現）
    for (const name of ["clean/e2e-ledger.json", "clean/e2e-summary.json"]) expect(h.files.get(name)!, name).not.toContain("MARKER-STOP-5521");
    for (const [name, text] of h.files) expect(leaks(text), name).toEqual([]);
    expect(h.output).not.toContain("MARKER-STOP-5521");
  });
});

// ---- --category、按輪彙總、驗證失敗原因、規則文字的短雜湊 ----

const idsOf = (h: ReturnType<typeof harness>) => h.calls.map((c) => questionOf(c)?.id);
const categoryOfId = (id: string | undefined) => QUESTIONS.find((q) => q.id === id)?.category;

describe("--category：只跑指定的類別", () => {
  it("--category A：只跑 A 組 42 題，依題目集的順序；不跑離線題目", async () => {
    const h = harness(ideal);
    expect(await h.run("step5", "--yes", "--category", "A", "--max", "100")).toBe(0);
    expect(h.calls).toHaveLength(42);
    expect(idsOf(h).every((id) => categoryOfId(id) === "A")).toBe(true);
    expect(idsOf(h).slice(0, 3)).toEqual(["a1_01", "a1_02", "a1_03"]);
    expect(ledgerOf(h).entries.filter((e) => e.offline)).toEqual([]);
    expect(h.output).toContain("category_filter=A");
    expect(lastRun(h)).toMatchObject({ sent: 42, stop_reason: "completed" });
  });

  it("--category B,C：B 29 題加 C 22 題共 51 題；順序是題目集的順序（B 在 C 之前），不管逗號怎麼寫", async () => {
    for (const value of ["B,C", "C,B"]) {
      const h = harness(ideal);
      await h.run("step5", "--yes", "--category", value, "--max", "100");
      expect(h.calls).toHaveLength(51);
      const cats = idsOf(h).map(categoryOfId);
      expect(cats.filter((c) => c === "B")).toHaveLength(29);
      expect(cats.filter((c) => c === "C")).toHaveLength(22);
      expect(cats.indexOf("C")).toBeGreaterThan(cats.lastIndexOf("B"));
      expect(h.output).toContain("category_filter=" + value.split(",").join("_"));
    }
  });

  it("--max 100 的上限：B,C 的 51 題一次可以跑完；--max 20 會分批", async () => {
    const h = harness(ideal);
    await h.run("step5", "--yes", "--category", "B,C", "--max", "20");
    expect(h.calls).toHaveLength(20);
    expect(lastRun(h).stop_reason).toBe("max_reached");
  });

  it("搭配 --pass 2：和第 1 輪分開記錄，第 1 輪已完成的題目不影響第 2 輪", async () => {
    const h = harness(ideal);
    await h.run("step5", "--yes", "--category", "A", "--max", "100");
    h.calls.length = 0;
    await h.run("step5", "--yes", "--category", "A", "--max", "100", "--pass", "2");
    expect(h.calls).toHaveLength(42);
    expect(online(h).filter((e) => e.pass === 2)).toHaveLength(42);
  });

  it("搭配 --set compare：只在比較題的範圍內挑", async () => {
    const h = harness(ideal);
    await h.run("step5", "--yes", "--set", "compare", "--model", "gemini-3.6-flash", "--category", "A", "--max", "100");
    expect(h.calls).toHaveLength(14); // 比較題 30 題裡 A 組有 14 題
    expect(idsOf(h).every((id) => COMPARE_IDS.includes(id!) && categoryOfId(id) === "A")).toBe(true);
  });

  it("step4 加 --category 也可以（覆蓋冒煙題）", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes", "--category", "C", "--max", "3");
    expect(idsOf(h)).toEqual(["c1_01", "c1_02", "c1_03"]);
  });

  it("不能和 --only 一起用；只接受 A、B、C（不接受 D、小寫、重複、空值、空白）", () => {
    const bad = ["D", "a", "A,A", "", "A,", ",A", "A B", "A;B", "AB", "A,B,C,D", "E", "all"];
    for (const value of bad) expect(parseCliArgs(["step5", "--category", value]).ok, JSON.stringify(value)).toBe(false);
    expect(parseCliArgs(["step5", "--category"]).ok).toBe(false);
    expect(parseCliArgs(["step5", "--category", "A", "--only", "a1_01"]).ok).toBe(false);
    expect(parseCliArgs(["step5", "--only", "a1_01", "--category", "A"]).ok).toBe(false);
    for (const value of ["A", "B", "C", "A,B", "B,C", "A,B,C", "C,A"]) expect(parseCliArgs(["step5", "--category", value]).ok, value).toBe(true);
    const r = parseCliArgs(["step5", "--category=B,C"]);
    expect(r.ok && r.options.categories).toEqual(["B", "C"]);
    const none = parseCliArgs(["step5"]);
    expect(none.ok && none.options.categories).toBeUndefined();
  });
});

describe("彙總按輪分開", () => {
  it("同一個模型與題目集的第 1 輪與第 2 輪是兩個群組，數字不混在一起；報告每一行都有 pass", async () => {
    const bad = (q: Question | undefined) => (q?.id === "a1_02" ? json(interaction(JSON.stringify({ ...JSON.parse(answeredText("oral")), citations: [{ doc_id: "thesis-oral-exam-sop", version_date: "2025-09-01", quote: "這句話文件裡根本沒有，是編的" }] }))) : json(interaction(idealText(q))));
    const h = harness((q) => bad(q));
    await h.run("step5", "--yes", "--category", "A", "--max", "100"); // 第 1 輪：1 題被作廢
    const good = harness(ideal, { files: new Map(h.files) });
    await good.run("step5", "--yes", "--category", "A", "--max", "100", "--pass", "2"); // 第 2 輪：全部通過
    const groups = computeMetrics(ledgerOf(good).entries);
    expect(groups.map((g) => [g.pass, g.requests, g.answered, g.verify_ok])).toEqual([[1, 42, 42, 41], [2, 42, 42, 42]]);
    expect(groups[0]).toMatchObject({ verify_pass_pct: 97.6, void_pct: 2.4 });
    expect(groups[1]).toMatchObject({ verify_pass_pct: 100, void_pct: 0 });
    const lines = good.output.split("\n").filter((l) => l.startsWith("[報告] model=flash_lite") && !l.includes("category="));
    for (const line of lines) expect(line, line).toMatch(/pass=[12]/);
    expect(good.output).toContain("pass=1 set=main");
    expect(good.output).toContain("pass=2 set=main");
  });

  it("彙總檔的群組也分輪", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes");
    await h.run("step4", "--yes", "--pass", "2");
    const groups = JSON.parse(h.files.get("clean/e2e-summary.json")!).groups as { pass: number; requests: number; prompt_tag: string }[];
    expect(groups.map((g) => [g.pass, g.requests])).toEqual([[1, 4], [2, 4]]);
    expect(groups.every((g) => g.prompt_tag === CURRENT_PROMPT_TAG)).toBe(true);
  });
});

describe("出處驗證失敗的固定代號", () => {
  const withCitations = (citations: unknown[], cite: number[] = [0]) =>
    JSON.stringify({ ...JSON.parse(answeredText("oral")), next_steps: [{ text: "依文件備妥並送交", cite }], citations });
  const goodCite = { doc_id: "thesis-oral-exam-sop", version_date: "2025-09-01", quote: "備妥下列文件，送交系辦" };

  const cases: [string, string, string][] = [
    ["引用不在文件裡（抄錯字）", withCitations([{ ...goodCite, quote: "備妥下列文件，送交系辨" }]), "quote_not_found"],
    ["索引從 1 開始（只有 1 筆引用卻寫 [1]）", withCitations([goodCite], [1]), "cite_out_of_range"],
    ["引用不存在的文件", withCitations([{ ...goodCite, doc_id: "no-such-doc" }]), "unknown_doc"],
    ["版本日期不符", withCitations([{ ...goodCite, version_date: "2020-01-01" }]), "version_mismatch"],
  ];
  for (const [label, text, reason] of cases) {
    it(`${label} → verify_reason=${reason}，卡片是查不到，進度檔與報告都有這個代號`, async () => {
      const h = harness((q, _c, i) => json(interaction(i === 0 ? text : idealText(q))));
      await h.run("step4", "--yes", "--max", "1");
      const e = online(h)[0]!;
      expect(e).toMatchObject({ card: "no_info", verify_ok: false, verify_reason: reason, match: false });
      expect(e.log).toContain("verify_failed");
      expect(h.output).toContain(`verify_failures=1 reason_${reason}=1`);
    });
  }

  it("通過、不是答案卡、沒收到回應：verify_reason 是 null", async () => {
    const h = harness((q, _c, i) => (i === 3 ? unavailable() : json(interaction(idealText(q)))));
    await h.run("step4", "--yes");
    expect(online(h).map((e) => e.verify_reason ?? null)).toEqual([null, null, null, null]);
  });

  it("所有可能的代號都在固定列舉裡；進度檔拒絕不認得的代號", async () => {
    expect([...VERIFY_REASONS]).toEqual(["empty_answer", "no_citation", "unknown_doc", "version_mismatch", "quote_not_found", "item_without_cite", "cite_out_of_range"]);
    const h = harness(ideal);
    await h.run("step4", "--yes", "--max", "1");
    const ledger = JSON.parse(h.files.get("clean/e2e-ledger.json")!);
    ledger.entries[0].verify_reason = "my_own_reason";
    h.files.set("clean/e2e-ledger.json", JSON.stringify(ledger));
    expect(await h.run("report")).toBe(1);
    expect(h.output).toContain("reason=ledger_invalid");
  });

  it("舊的紀錄（驗證失敗但沒有原因）：報告記成 not_recorded，不猜", async () => {
    const h = harness((q, _c, i) => json(interaction(i === 0 ? withCitations([{ ...goodCite, quote: "備妥下列文件，送交系辨" }]) : idealText(q))));
    await h.run("step4", "--yes", "--max", "1");
    const ledger = JSON.parse(h.files.get("clean/e2e-ledger.json")!);
    delete ledger.entries[0].verify_reason;
    h.files.set("clean/e2e-ledger.json", JSON.stringify(ledger));
    h.output = "";
    await h.run("report");
    expect(h.output).toContain("verify_failures=1 reason_not_recorded=1");
  });

  it("沒有失敗時：verify_failures=0，沒有任何 reason_ 欄位", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes");
    expect(h.output).toMatch(/verify_failures=0\n/);
    expect(h.output).not.toContain("reason_");
  });

  it("輸出與進度檔裡只有固定代號，沒有自由文字", async () => {
    const h = harness((q, _c, i) => json(interaction(i === 0 ? withCitations([{ ...goodCite, quote: "MARKER-QUOTE-6613 不在文件裡的一句話" }]) : idealText(q))));
    await h.run("step4", "--yes", "--max", "1");
    expect(h.output).not.toContain("MARKER-QUOTE-6613");
    expect(h.files.get("clean/e2e-ledger.json")).not.toContain("MARKER-QUOTE-6613");
  });
});

describe("規則文字的短雜湊：同一輪出現不同提示詞就拒絕執行", () => {
  it("promptTagOf：格式是 p 加 8 位十六進位；有已知的 FNV-1a 向量；內容不同雜湊就不同", () => {
    expect(promptTagOf("")).toBe("p811c9dc5");
    expect(promptTagOf("a")).toBe("pe40c292c");
    expect(promptTagOf("abc")).not.toBe(promptTagOf("abd"));
    expect(promptTagOf("規則文字")).toMatch(/^p[0-9a-f]{8}$/);
    expect(promptTagOf("規則文字")).toBe(promptTagOf("規則文字"));
  });

  it("BASELINE_PROMPT_TAG 就是修改前的規則文字（tests/fixtures/system_prompt_baseline.txt）的雜湊", () => {
    const baseline = readFileSync(new URL("../../tests/fixtures/system_prompt_baseline.txt", import.meta.url), "utf-8").replace(/\r\n/g, "\n"); // Windows 上 git 可能把檔案換成 CRLF，統一成 LF 再算雜湊
    expect(promptTagOf(baseline)).toBe(BASELINE_PROMPT_TAG);
    expect(BASELINE_PROMPT_TAG).toBe("pb3135f60");
  });

  it("每筆請求紀錄與每次執行紀錄都有目前的雜湊；計畫也印出來", async () => {
    const h = harness(ideal);
    await h.run("step4");
    expect(h.output).toContain(`prompt_tag=${CURRENT_PROMPT_TAG}`);
    await h.run("step4", "--yes");
    expect(online(h).every((e) => (e as Entry & { prompt_tag?: string }).prompt_tag === CURRENT_PROMPT_TAG)).toBe(true);
    expect(runsOf(h).every((r) => (r as Run & { prompt_tag?: string }).prompt_tag === CURRENT_PROMPT_TAG)).toBe(true);
    expect(JSON.parse(h.files.get("clean/e2e-summary.json")!).table.every((t: { prompt_tag: string; offline: boolean }) => t.prompt_tag === CURRENT_PROMPT_TAG)).toBe(true);
  });

  it("同一輪裡已經有別的提示詞的紀錄：拒絕執行（結束碼 2、0 次請求、不寫檔），沒加 --yes 也一樣；換新的一輪就可以", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes", "--max", "2");
    const ledger = JSON.parse(h.files.get("clean/e2e-ledger.json")!);
    for (const e of ledger.entries) e.prompt_tag = "pdeadbeef";
    h.files.set("clean/e2e-ledger.json", JSON.stringify(ledger));
    const before = h.files.get("clean/e2e-ledger.json");
    h.calls.length = 0;
    for (const yes of [[], ["--yes"]]) {
      h.output = "";
      expect(await h.run("step4", ...yes)).toBe(2);
      expect(h.calls).toEqual([]);
      expect(h.output).toContain("reason=prompt_changed_use_new_pass pass=1 recorded_tags=1");
      expect(h.files.get("clean/e2e-ledger.json")).toBe(before);
    }
    h.output = "";
    expect(await h.run("step4", "--yes", "--pass", "2")).toBe(0);
    expect(h.calls).toHaveLength(4);
  });

  it("舊的進度檔（沒有 prompt_tag）視為修改前的提示詞：目前的提示詞若是同一份就可以接著跑，不同就拒絕", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes", "--max", "2");
    const ledger = JSON.parse(h.files.get("clean/e2e-ledger.json")!);
    for (const e of ledger.entries) delete e.prompt_tag;
    h.files.set("clean/e2e-ledger.json", JSON.stringify(ledger));
    h.calls.length = 0;
    const code = await h.run("step4", "--yes");
    if (CURRENT_PROMPT_TAG === BASELINE_PROMPT_TAG) {
      expect(code).toBe(0);
      expect(h.calls).toHaveLength(2);
    } else {
      expect(code).toBe(2);
      expect(h.calls).toEqual([]);
      expect(h.output).toContain("reason=prompt_changed_use_new_pass");
    }
  });

  it("離線題目沒有用到提示詞，不參與檢查", async () => {
    const h = harness(ideal);
    await h.run("step5", "--yes", "--max", "1");
    const ledger = JSON.parse(h.files.get("clean/e2e-ledger.json")!);
    expect(ledger.entries.filter((e: { offline: boolean; prompt_tag?: string }) => e.offline).every((e: { prompt_tag?: string }) => e.prompt_tag === undefined)).toBe(true);
    expect(await h.run("step5", "--yes", "--max", "1")).toBe(0);
  });

  it("不同模型或不同題目集的同一輪，各自檢查（互不影響）", async () => {
    const h = harness(ideal);
    await h.run("step4", "--yes", "--max", "1");
    const ledger = JSON.parse(h.files.get("clean/e2e-ledger.json")!);
    for (const e of ledger.entries) e.prompt_tag = "pdeadbeef";
    h.files.set("clean/e2e-ledger.json", JSON.stringify(ledger));
    expect(await h.run("step5", "--yes", "--set", "compare", "--model", "gemini-3.6-flash", "--max", "1")).toBe(0);
  });
});

// ---- api_overloaded（HTTP 503）與舊進度檔裡 503 的 api_error ----

describe("api_overloaded：503 的 outcome；舊進度檔裡 503 的 api_error 仍然認得", () => {
  it("503 的 outcome 是 api_overloaded；500 是 api_server_error、網路例外是 api_network（改前兩者都是 api_error）", async () => {
    const h503 = harness(unavailable);
    await h503.run("step4", "--yes", "--only", "a1_01");
    expect(online(h503)[0]).toMatchObject({ http: 503, outcome: "api_overloaded", final: false, card: "unavailable", log: ["api_overloaded"] });

    const h500 = harness(() => json({ error: { code: "api_error" } }, 500));
    await h500.run("step4", "--yes", "--only", "a1_01");
    expect(online(h500)[0]).toMatchObject({ http: 500, outcome: "api_server_error", final: false, log: ["api_server_error"] }); // 預期值變更：改前 api_error

    const hNet = harness(() => { throw new TypeError("fetch failed"); });
    await hNet.run("step4", "--yes", "--only", "a1_01");
    expect(online(hNet)[0]).toMatchObject({ http: null, outcome: "api_network", final: false }); // 預期值變更：改前 api_error
  });

  it("api_overloaded 是基礎設施錯誤：不算完成（下次重送）、不進格式與驗證的分母，也不是立即停止的代號", async () => {
    const h = harness((q, _c, i) => (i === 0 ? unavailable() : json(interaction(idealText(q)))));
    expect(await h.run("step4", "--yes", "--only", "a1_01,b1_01")).toBe(0); // 沒有因為 503 停止
    const m = computeMetrics(ledgerOf(h).entries)[0]!;
    expect(m).toMatchObject({ requests: 2, infra_failures: 1, responses: 1, finals: 1 });
    h.calls.length = 0;
    await h.run("step4", "--yes", "--only", "a1_01,b1_01"); // 503 的那題重送，成功的不重送
    expect(h.calls.map((c) => questionOf(c)?.id)).toEqual(["a1_01"]);
  });

  it("舊進度檔裡 503 的 outcome 是 api_error：仍然是基礎設施錯誤，混在新的 api_overloaded 一起統計", async () => {
    const h = harness(unavailable);
    await h.run("step4", "--yes", "--only", "a1_01");
    const ledger = ledgerOf(h) as { entries: Entry[] };
    const legacy = { ...ledger.entries[0]!, outcome: "api_error", log: ["api_error"], at: ledger.entries[0]!.at - 100_000, attempt: 1 };
    ledger.entries = [legacy, { ...ledger.entries[0]!, attempt: 2 }];
    h.files.set("clean/e2e-ledger.json", JSON.stringify(ledger));
    const m = computeMetrics(ledgerOf(h).entries)[0]!;
    expect(m).toMatchObject({ requests: 2, infra_failures: 2, responses: 0, http_counts: { "503": 2 }, http_503_total: 2 });
    const report = harness(ideal, { env: {}, files: new Map(h.files) });
    expect(await report.run("report")).toBe(0);
    expect(report.output).toContain("http_503=2");
    // 舊紀錄的題目仍然「沒完成」，會重送（不論 outcome 是舊的 api_error 還是新的 api_overloaded）
    h.calls.length = 0;
    await h.run("step4", "--yes", "--only", "a1_01", "--retry-503", "0");
    expect(h.calls).toHaveLength(1);
  });

  it("連續 3 次 503 的停止規則不變（不論 outcome 是舊的 api_error 還是新的 api_overloaded，看的是 HTTP 狀態碼）", async () => {
    const h = harness(unavailable);
    expect(await h.run("step5", "--yes", "--max", "50")).toBe(1);
    expect(h.output).toContain("stopped=consecutive_503 sent=3");
    expect(lastRun(h)).toMatchObject({ stop_reason: "consecutive_503" });
  });

  it("503 的 detail 與報告：outcome 與 mapped 都是 api_overloaded；500 是 api_server_error（改前 api_error）", async () => {
    const h = harness(unavailable);
    await h.run("step4", "--yes", "--only", "a1_01");
    expect(JSON.parse(h.files.get("clean/e2e-detail-a1_01-p1-a1-flash_lite.json")!).meta).toMatchObject({ outcome: "api_overloaded" });
    const h500 = harness(() => json({ error: { code: "api_error" } }, 500));
    await h500.run("step4", "--yes", "--only", "a1_01");
    expect(JSON.parse(h500.files.get("clean/e2e-detail-a1_01-p1-a1-flash_lite.json")!).meta).toMatchObject({ outcome: "api_server_error" }); // 預期值變更：改前 api_error
  });
});
