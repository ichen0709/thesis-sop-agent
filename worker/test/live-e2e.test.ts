// 第 4、5 步的離線測試：假的 send、假的時鐘、立刻返回的等待。不碰網路、不讀金鑰檔、不真的等待。
// 驗證：每次先印計畫、沒加 --yes 只印計畫、節奏、單日上限、遇到 429 停止並可續跑、指標與門檻、輸出安全。

import { describe, expect, it } from "vitest";
import { parseCliArgs, runCli } from "../scripts/live-lib";
import { type Entry, computeMetrics, gapMs, modelFamily } from "../scripts/live-e2e";
import { COMPARE_IDS, INJECTION_MARKER, ONLINE_QUESTIONS, QUESTIONS, SMOKE_IDS } from "../scripts/live-questions";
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
      "raw/e2e-a1_01-p1-flash_lite.json",
      "raw/e2e-a4_01-p1-flash_lite.json",
      "raw/e2e-b1_01-p1-flash_lite.json",
      "raw/e2e-c1_01-p1-flash_lite.json",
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
    expect(h.output).toMatch(/\[報告\] model=flash_lite set=main requests=4 responses=4/);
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
    expect([...h.files.keys()]).toContain("raw/e2e-a1_01-p2-flash_lite.json");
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
    expect([...h.files.keys()]).toContain("raw/e2e-a1_01-p1-flash_36.json");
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
    const detail = JSON.parse(h.files.get("clean/e2e-detail-a1_01-p1-flash_lite.json")!);
    expect(detail.meta).toMatchObject({ id: "a1_01", card: "no_info", match: false, expected: ["answer"] });
    expect(JSON.stringify(detail.response)).toContain("not_in_documents");
    expect(leaks(h.files.get("clean/e2e-detail-a1_01-p1-flash_lite.json")!)).toEqual([]);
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
    expect(Object.keys(parsed.table[0]).sort()).toEqual(["card", "final", "id", "input", "log", "match", "model", "ms", "offline", "outcome", "output", "pass", "schema_ok", "set", "status", "thought", "verify_ok"]);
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
    expect(ok("step5")).toEqual({ step: "step5", yes: false, max: 50, model: undefined, set: "main", pass: 1, alreadyUsed: 0 });
    expect(ok("step5", "--yes", "--max", "10", "--model", "gemini-3.6-flash", "--set", "compare", "--pass", "2", "--already-used", "8")).toEqual({
      step: "step5", yes: true, max: 10, model: "gemini-3.6-flash", set: "compare", pass: 2, alreadyUsed: 8,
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
