// 個資檢查在處理流程裡的位置與行為：
//   每分鐘限流 → 本文 → 驗證 → 個資檢查 → 每日計次 → 模型
// 被擋下時：不扣每日次數、不呼叫模型、回固定卡片（不回顯輸入、不說明是哪一種）、紀錄只有固定代號。
// 全部是假資料；信箱用測試用的假值，身分證字號現場算檢查碼。

import { describe, expect, it } from "vitest";
import { PERSONAL_DATA_TEXT } from "../src/cards";
import { GOOD_ANSWER, RecordingModel, ask, limiter, logRecords, makeEnv, okOutcome, readJson, req, setup } from "./handler-helpers";

/** 假的身分證字號：A 開頭（字母代碼 10），性別碼 1，中間 7 位 2345678，檢查碼現場算出。 */
function fakeId(): string {
  const weights = [8, 7, 6, 5, 4, 3, 2, 1];
  const digits = [1, 2, 3, 4, 5, 6, 7, 8]; // 性別碼加中間 7 位
  const sum = 1 + 0 * 9 + digits.reduce((acc, d, i) => acc + d * weights[i]!, 0);
  return `A${digits.join("")}${(10 - (sum % 10)) % 10}`;
}

// 每一種格式各一個，前後加上標記字（用來確認回應與紀錄都不會回顯輸入）
const MARK = "PII-MARKER-9137";
const BLOCKED: [string, string][] = [
  ["電子郵件", `${MARK} 我的信箱是 x@evil.test`],
  ["手機", `${MARK} 請打 0912-345-678 找我`],
  ["國際碼手機", `${MARK} +886 912 345 678`],
  ["身分證字號", `${MARK} 身分證 ${fakeId()}`],
  ["信用卡號", `${MARK} 卡號 4111 1111 1111 1111`],
  ["學號關鍵字", `${MARK} 學號：410123456`],
  ["student ID 關鍵字", `${MARK} student ID 410123456`],
  ["學號是（連接詞）", `${MARK} 我的學號是 410123456`],
  ["學號為（全形冒號）", `${MARK} 學號為：A123456789`],
];

describe("被擋下的問題", () => {
  for (const [label, question] of BLOCKED) {
    it(`${label}：回固定卡片、不呼叫模型、不扣每日次數、紀錄只有固定代號`, async () => {
      const s = setup();
      const env = makeEnv();
      const response = await s.handle(ask(question), env);
      expect(response.status).toBe(200);
      const text = await response.text();
      const card = JSON.parse(text);
      expect(card.kind).toBe("unavailable"); // 沿用既有的卡片類型，API 合約不變
      expect(card.message).toBe(PERSONAL_DATA_TEXT);

      expect(s.model!.calls).toEqual([]); // 沒有呼叫模型
      expect(env.DAILY_COUNTER.calls).toEqual([]); // 沒有扣每日次數
      expect(env.DAILY_COUNTER.rows()).toEqual([]);

      expect(logRecords(s.logs).map((l) => [l.error, l.step])).toEqual([["personal_data_blocked", "request_check"]]);
      expect(Object.keys(logRecords(s.logs)[0]!).sort()).toEqual(["error", "step", "time"]);

      // 回應與紀錄都不回顯輸入（標記字、信箱、號碼的任何一段都不出現）
      const everything = `${text}\n${s.logs.join("\n")}`;
      for (const piece of [MARK, "x@evil.test", "0912", "345-678", "4111", "410123456", fakeId()]) {
        expect(everything.includes(piece), piece).toBe(false);
      }
    });
  }

  it("固定卡片的文字不說明是哪一種，每一種擋下來的回應完全相同", async () => {
    const bodies = new Set<string>();
    for (const [, question] of BLOCKED) {
      const s = setup();
      bodies.add(await (await s.handle(ask(question), makeEnv())).text());
    }
    expect(bodies.size).toBe(1);
  });

  it("卡片附聯絡方式（與其他無法回答的卡片相同）", async () => {
    const s = setup();
    const card = await readJson(await s.handle(ask(BLOCKED[0]![1]), makeEnv()));
    expect(card.contact).toBeDefined();
    expect(JSON.stringify(card.contact)).not.toContain(MARK);
  });
});

describe("位置：每分鐘限流與輸入驗證在前、每日計次與模型在後", () => {
  it("每分鐘限流已經被用掉（被擋下的請求仍算進每分鐘次數）", async () => {
    const env = makeEnv({ USER_LIMITER: limiter(), GLOBAL_LIMITER: limiter() });
    const s = setup();
    await s.handle(ask(BLOCKED[0]![1]), env);
    expect(env.USER_LIMITER.keys.length).toBe(1);
    expect(env.GLOBAL_LIMITER.keys.length).toBe(1);
  });

  it("每分鐘限流先被觸發時，回「提問太頻繁」，不進個資檢查（沒有 personal_data_blocked）", async () => {
    const s = setup();
    const response = await s.handle(ask(BLOCKED[0]![1]), makeEnv({ USER_LIMITER: limiter([false]) }));
    expect((await readJson(response)).message).not.toBe(PERSONAL_DATA_TEXT);
    expect(logRecords(s.logs).map((l) => l.error)).toEqual(["rate_limited"]);
  });

  it("輸入驗證先於個資檢查：沒選階段 → 400 stage_required；空白、過長 → 400；都沒有 personal_data_blocked", async () => {
    const s = setup();
    const env = makeEnv();
    const noStage = await s.handle(ask(BLOCKED[0]![1], null), env);
    expect(noStage.status).toBe(400);
    expect((await readJson(noStage)).error).toBe("stage_required");
    const tooLong = await s.handle(ask(`x@evil.test${"。".repeat(600)}`), env);
    expect(tooLong.status).toBe(400);
    expect((await readJson(tooLong)).error).toBe("question_too_long");
    expect(s.logs).toEqual([]);
    expect(env.DAILY_COUNTER.calls).toEqual([]);
  });

  it("每日次數已用完時，個資問題先被個資檢查擋下（不會看到「今天的次數已用完」，也不再扣次數）", async () => {
    const s = setup({ deps: { dailyLimits: { user: 0, global: 0 } } });
    const env = makeEnv();
    const response = await s.handle(ask(BLOCKED[0]![1]), env);
    expect((await readJson(response)).message).toBe(PERSONAL_DATA_TEXT);
    expect(logRecords(s.logs).map((l) => l.error)).toEqual(["personal_data_blocked"]);
  });
});

describe("沒有個資的問題照常通過", () => {
  it("呼叫模型一次、扣一次每日次數、沒有 personal_data_blocked", async () => {
    const s = setup({ model: new RecordingModel(okOutcome(GOOD_ANSWER)) });
    const env = makeEnv();
    const response = await s.handle(ask("口試申請表要什麼時候送？，114 學年度第 1 學期，2026-12-05"), env);
    expect(response.status).toBe(200);
    expect(s.model!.calls.length).toBe(1);
    expect(env.DAILY_COUNTER.calls.length).toBe(1);
    expect(logRecords(s.logs).map((l) => l.error)).not.toContain("personal_data_blocked");
  });

  it("問系辦公開的信箱（聯絡資料裡的信箱）不被擋", async () => {
    const s = setup();
    const env = makeEnv();
    await s.handle(ask("請問 a@example.test 是哪個單位的信箱？"), env);
    expect(s.model!.calls.length).toBe(1);
    expect(env.DAILY_COUNTER.calls.length).toBe(1);
  });

  it("沒有聯絡資料時，任何信箱都擋", async () => {
    const s = setup({ deps: { contact: null } });
    const env = makeEnv();
    const response = await s.handle(ask("請問 a@example.test 是哪個單位的信箱？"), env);
    expect((await readJson(response)).message).toBe(PERSONAL_DATA_TEXT);
    expect(s.model!.calls).toEqual([]);
  });

  it("其他路徑（/api/meta、靜態檔）不受影響", async () => {
    const s = setup();
    const env = makeEnv();
    expect((await s.handle(req("/api/meta"), env)).status).toBe(200);
    expect((await s.handle(req("/"), env)).status).toBe(200);
  });
});
