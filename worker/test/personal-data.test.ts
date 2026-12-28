// 個資檢查在處理流程裡的位置與行為：
//   每分鐘限流 → 本文 → 驗證 → 個資檢查 → 每日計次 → 模型
//
// 兩級：
//   一律擋下（身分證字號、信用卡號）：回 unavailable 卡、紀錄 personal_data_blocked，沒有確認放行的選項。
//   可確認放行（電子郵件、台灣手機、學號關鍵字）：第一次回確認卡（紀錄 personal_data_confirm_needed）；
//   請求帶 confirm_personal_data: true 才放行（紀錄 personal_data_confirmed，照常扣每日次數、呼叫模型）。
// 兩種情況在「偵測／擋下」的那次請求都：不呼叫模型、不扣每日次數、回應與紀錄不含輸入。
// 全部是假資料；信箱用測試用的假值，身分證字號現場算檢查碼。

import { describe, expect, it } from "vitest";
import { PERSONAL_DATA_CONFIRM_TEXT, PERSONAL_DATA_TEXT } from "../src/cards";
import { GOOD_ANSWER, RecordingModel, ask, limiter, logRecords, makeEnv, okOutcome, readJson, req, setup } from "./handler-helpers";

/** 假的身分證字號：A 開頭（字母代碼 10），性別碼 1，中間 7 位 2345678，檢查碼現場算出。 */
function fakeId(): string {
  const weights = [8, 7, 6, 5, 4, 3, 2, 1];
  const digits = [1, 2, 3, 4, 5, 6, 7, 8]; // 性別碼加中間 7 位
  const sum = 1 + 0 * 9 + digits.reduce((acc, d, i) => acc + d * weights[i]!, 0);
  return `A${digits.join("")}${(10 - (sum % 10)) % 10}`;
}

const MARK = "PII-MARKER-9137";
// 一律擋下
const BLOCKED: [string, string][] = [
  ["身分證字號", `${MARK} 身分證 ${fakeId()}`],
  ["信用卡號", `${MARK} 卡號 4111 1111 1111 1111`],
  ["學號關鍵字加身分證格式", `${MARK} 學號為：A123456789`], // A123456789 本身是檢查碼正確的身分證格式，所以是一律擋下
];
// 可確認放行
const CONFIRMABLE: [string, string][] = [
  ["電子郵件", `${MARK} 我的信箱是 x@evil.test`],
  ["手機", `${MARK} 請打 0912-345-678 找我`],
  ["國際碼手機", `${MARK} +886 912 345 678`],
  ["學號關鍵字", `${MARK} 學號：410123456`],
  ["student ID 關鍵字", `${MARK} student ID 410123456`],
  ["學號是（連接詞）", `${MARK} 我的學號是 410123456`],
  ["市話", `${MARK} 請打 03-000-0000 找我`],
  ["居留證格式", `${MARK} 我的居留證 A800000000`],
  ["護照關鍵字", `${MARK} 我的護照號碼是 000000000`],
];
const PIECES = [MARK, "x@evil.test", "0912", "345-678", "4111", "410123456", "A123456789", fakeId(), "03-000-0000", "A800000000", "000000000"];

function confirmRequest(question: string, confirm: unknown) {
  return req("/api/ask", { method: "POST", body: JSON.stringify({ question, stage: "口試前", confirm_personal_data: confirm }) });
}

describe("一律擋下的問題（身分證字號、信用卡號）", () => {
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

      const everything = `${text}\n${s.logs.join("\n")}`;
      for (const piece of PIECES) expect(everything.includes(piece), piece).toBe(false);
    });

    it(`${label}：帶了 confirm_personal_data: true 也一樣擋下（沒有確認放行）`, async () => {
      const s = setup();
      const env = makeEnv();
      const card = await readJson(await s.handle(confirmRequest(question, true), env));
      expect(card.kind).toBe("unavailable");
      expect(card.message).toBe(PERSONAL_DATA_TEXT);
      expect(s.model!.calls).toEqual([]);
      expect(env.DAILY_COUNTER.calls).toEqual([]);
      expect(logRecords(s.logs).map((l) => l.error)).toEqual(["personal_data_blocked"]);
    });
  }

  it("每一種擋下來的回應完全相同", async () => {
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

  it("同時含有可確認的類型（信箱）與一律擋下的類型（卡號）：取較嚴格的一律擋下", async () => {
    const s = setup();
    const card = await readJson(await s.handle(confirmRequest("x@evil.test 卡號 4111 1111 1111 1111", true), makeEnv()));
    expect(card.message).toBe(PERSONAL_DATA_TEXT);
    expect(logRecords(s.logs).map((l) => l.error)).toEqual(["personal_data_blocked"]);
  });
});

describe("可確認放行的問題：第一次請求（偵測）", () => {
  for (const [label, question] of CONFIRMABLE) {
    it(`${label}：回確認卡、不呼叫模型、不扣每日次數、紀錄只有固定代號`, async () => {
      const s = setup();
      const env = makeEnv();
      const response = await s.handle(ask(question), env);
      expect(response.status).toBe(200);
      const text = await response.text();
      const card = JSON.parse(text);
      expect(card).toEqual({
        kind: "confirm_personal_data",
        message: PERSONAL_DATA_CONFIRM_TEXT,
        edit_label: "修改問題",
        confirm_label: "仍要送出",
      });

      expect(s.model!.calls).toEqual([]); // 沒有呼叫模型
      expect(env.DAILY_COUNTER.calls).toEqual([]); // 沒有扣每日次數
      expect(env.DAILY_COUNTER.rows()).toEqual([]);

      expect(logRecords(s.logs).map((l) => [l.error, l.step])).toEqual([["personal_data_confirm_needed", "request_check"]]);
      expect(Object.keys(logRecords(s.logs)[0]!).sort()).toEqual(["error", "step", "time"]);

      // 回應與紀錄都不回顯輸入（標記字、信箱、號碼的任何一段都不出現）
      const everything = `${text}\n${s.logs.join("\n")}`;
      for (const piece of PIECES) expect(everything.includes(piece), piece).toBe(false);
    });
  }

  it("每一種可確認的類型，確認卡的回應完全相同（不說明是哪一種）", async () => {
    const bodies = new Set<string>();
    for (const [, question] of CONFIRMABLE) {
      const s = setup();
      bodies.add(await (await s.handle(ask(question), makeEnv())).text());
    }
    expect(bodies.size).toBe(1);
  });

  it("確認卡的文字寫明：確認後會原樣送到 Google；不是說已經安全", () => {
    expect(PERSONAL_DATA_CONFIRM_TEXT).toContain("原樣送到 Google");
    expect(PERSONAL_DATA_CONFIRM_TEXT).not.toContain("已防住");
    expect(PERSONAL_DATA_CONFIRM_TEXT).not.toContain("安全");
  });

  it("confirm_personal_data 是 false 或沒帶：都是偵測（回確認卡）", async () => {
    for (const value of [false, undefined]) {
      const s = setup();
      const card = await readJson(await s.handle(confirmRequest("x@evil.test", value), makeEnv()));
      expect(card.kind).toBe("confirm_personal_data");
      expect(s.model!.calls).toEqual([]);
    }
  });
});

describe("可確認放行的問題：確認後的請求", () => {
  it("帶 confirm_personal_data: true：呼叫模型一次、扣一次每日次數、紀錄依序是 personal_data_confirmed", async () => {
    const s = setup({ model: new RecordingModel(okOutcome(GOOD_ANSWER)) });
    const env = makeEnv();
    const response = await s.handle(confirmRequest(`${MARK} 我的信箱是 x@evil.test，口試申請表要什麼時候送？`, true), env);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(JSON.parse(text).kind).toBe("answer");

    expect(s.model!.calls.length).toBe(1);
    expect(env.DAILY_COUNTER.calls.length).toBe(1);
    expect(logRecords(s.logs).map((l) => [l.error, l.step])).toEqual([["personal_data_confirmed", "request_check"]]);

    // 設計：確認放行後，問題（含個資）會原樣送到模型；這是這個功能的前提，文件也如實寫明
    expect(JSON.stringify(s.model!.calls)).toContain("x@evil.test");
    // 但不會進到計數器與紀錄
    const stored = JSON.stringify(env.DAILY_COUNTER.rows()) + JSON.stringify(env.DAILY_COUNTER.calls) + s.logs.join("\n");
    for (const piece of [MARK, "x@evil.test"]) expect(stored.includes(piece), piece).toBe(false);
  });

  it("確認欄位不被保存：不進計數器、不進紀錄、不進送給模型的請求", async () => {
    const s = setup({ model: new RecordingModel(okOutcome(GOOD_ANSWER)) });
    const env = makeEnv();
    await s.handle(confirmRequest("x@evil.test 口試申請表", true), env);
    const stored = JSON.stringify(env.DAILY_COUNTER.rows()) + JSON.stringify(env.DAILY_COUNTER.calls) + s.logs.join("\n") + JSON.stringify(s.model!.calls);
    expect(stored).not.toContain("confirm_personal_data");
  });

  it("確認只對那一次請求有效：下一個沒帶確認的請求又是偵測", async () => {
    const s = setup({ model: new RecordingModel(okOutcome(GOOD_ANSWER)) });
    const env = makeEnv();
    await s.handle(confirmRequest("x@evil.test 口試申請表", true), env);
    const second = await readJson(await s.handle(ask("x@evil.test 口試申請表"), env));
    expect(second.kind).toBe("confirm_personal_data");
    expect(s.model!.calls.length).toBe(1); // 還是只有第一次呼叫過模型
    expect(env.DAILY_COUNTER.calls.length).toBe(1);
  });

  it("偵測加確認共用掉每分鐘次數 2 次（每次請求都先過每分鐘限流）", async () => {
    const env = makeEnv({ USER_LIMITER: limiter(), GLOBAL_LIMITER: limiter() });
    const s = setup({ model: new RecordingModel(okOutcome(GOOD_ANSWER)) });
    await s.handle(ask("x@evil.test 口試申請表"), env);
    await s.handle(confirmRequest("x@evil.test 口試申請表", true), env);
    expect(env.USER_LIMITER.keys.length).toBe(2);
    expect(env.GLOBAL_LIMITER.keys.length).toBe(2);
  });

  it("確認的請求仍受每分鐘限流約束：被限流時不看確認欄位、不呼叫模型", async () => {
    const s = setup();
    const env = makeEnv({ USER_LIMITER: limiter([false]) });
    const response = await s.handle(confirmRequest("x@evil.test 口試申請表", true), env);
    expect((await readJson(response)).kind).toBe("unavailable");
    expect(logRecords(s.logs).map((l) => l.error)).toEqual(["rate_limited"]);
    expect(s.model!.calls).toEqual([]);
  });

  it("確認的請求仍受每日次數約束：每人上限用完後，確認的請求回「次數已用完」，不呼叫模型", async () => {
    const s = setup({ model: new RecordingModel(okOutcome(GOOD_ANSWER)), deps: { dailyLimits: { user: 1, global: 200 } } });
    const env = makeEnv();
    expect((await readJson(await s.handle(confirmRequest("x@evil.test 口試申請表", true), env))).kind).toBe("answer");
    const card = await readJson(await s.handle(confirmRequest("x@evil.test 口試申請表", true), env));
    expect(card.message).toBe("今天的提問次數已用完，請明天再試，或直接洽系辦。");
    expect(s.model!.calls.length).toBe(1);
    expect(logRecords(s.logs).map((l) => l.error)).toEqual(["personal_data_confirmed", "personal_data_confirmed", "daily_limit_user"]);
  });
});

describe("confirm_personal_data 欄位的驗證", () => {
  for (const bad of ["true", 1, 0, "yes", null, {}, []]) {
    it(`非布林值 ${JSON.stringify(bad)} → 400 bad_confirm，不呼叫模型、不扣每日次數、沒有紀錄`, async () => {
      const s = setup();
      const env = makeEnv();
      const response = await s.handle(confirmRequest("口試申請表要什麼時候送？", bad), env);
      expect(response.status).toBe(400);
      expect((await readJson(response)).error).toBe("bad_confirm");
      expect(s.model!.calls).toEqual([]);
      expect(env.DAILY_COUNTER.calls).toEqual([]);
      expect(s.logs).toEqual([]);
    });
  }

  it("沒有個資卻帶了 true：照常處理，不記個資代號", async () => {
    const s = setup({ model: new RecordingModel(okOutcome(GOOD_ANSWER)) });
    const env = makeEnv();
    await s.handle(confirmRequest("口試申請表要什麼時候送？", true), env);
    expect(s.model!.calls.length).toBe(1);
    expect(env.DAILY_COUNTER.calls.length).toBe(1);
    expect(logRecords(s.logs).map((l) => l.error)).not.toEqual(expect.arrayContaining(["personal_data_confirmed"]));
  });
});

describe("位置：每分鐘限流與輸入驗證在前、每日計次與模型在後", () => {
  it("每分鐘限流已經被用掉（被擋下或偵測到的請求仍算進每分鐘次數）", async () => {
    for (const question of [BLOCKED[0]![1], CONFIRMABLE[0]![1]]) {
      const env = makeEnv({ USER_LIMITER: limiter(), GLOBAL_LIMITER: limiter() });
      const s = setup();
      await s.handle(ask(question), env);
      expect(env.USER_LIMITER.keys.length).toBe(1);
      expect(env.GLOBAL_LIMITER.keys.length).toBe(1);
    }
  });

  it("每分鐘限流先被觸發時，回「提問太頻繁」，不進個資檢查", async () => {
    for (const question of [BLOCKED[0]![1], CONFIRMABLE[0]![1]]) {
      const s = setup();
      const response = await s.handle(ask(question), makeEnv({ USER_LIMITER: limiter([false]) }));
      const card = await readJson(response);
      expect(card.message).not.toBe(PERSONAL_DATA_TEXT);
      expect(card.kind).toBe("unavailable");
      expect(logRecords(s.logs).map((l) => l.error)).toEqual(["rate_limited"]);
    }
  });

  it("輸入驗證先於個資檢查：沒選階段 → 400 stage_required；空白、過長 → 400；都沒有個資代號", async () => {
    for (const question of [BLOCKED[0]![1], CONFIRMABLE[0]![1]]) {
      const s = setup();
      const env = makeEnv();
      const noStage = await s.handle(ask(question, null), env);
      expect(noStage.status).toBe(400);
      expect((await readJson(noStage)).error).toBe("stage_required");
      const tooLong = await s.handle(ask(`x@evil.test${"。".repeat(600)}`), env);
      expect(tooLong.status).toBe(400);
      expect((await readJson(tooLong)).error).toBe("question_too_long");
      expect(s.logs).toEqual([]);
      expect(env.DAILY_COUNTER.calls).toEqual([]);
    }
  });

  it("每日次數已用完時，個資問題先被個資檢查處理（一律擋下的看到擋下卡，可確認的看到確認卡；都不再扣次數）", async () => {
    const s = setup({ deps: { dailyLimits: { user: 0, global: 0 } } });
    const env = makeEnv();
    expect((await readJson(await s.handle(ask(BLOCKED[0]![1]), env))).message).toBe(PERSONAL_DATA_TEXT);
    expect((await readJson(await s.handle(ask(CONFIRMABLE[0]![1]), env))).kind).toBe("confirm_personal_data");
    expect(logRecords(s.logs).map((l) => l.error)).toEqual(["personal_data_blocked", "personal_data_confirm_needed"]);
  });
});

describe("沒有個資的問題照常通過", () => {
  it("呼叫模型一次、扣一次每日次數、沒有個資代號", async () => {
    const s = setup({ model: new RecordingModel(okOutcome(GOOD_ANSWER)) });
    const env = makeEnv();
    const response = await s.handle(ask("口試申請表要什麼時候送？，114 學年度第 1 學期，2026-12-05"), env);
    expect(response.status).toBe(200);
    expect(s.model!.calls.length).toBe(1);
    expect(env.DAILY_COUNTER.calls.length).toBe(1);
    expect(logRecords(s.logs).map((l) => l.error).filter((e) => e.startsWith("personal_data"))).toEqual([]);
  });

  it("問系辦公開的信箱（聯絡資料裡的信箱）不被偵測", async () => {
    const s = setup();
    const env = makeEnv();
    await s.handle(ask("請問 a@example.test 是哪個單位的信箱？"), env);
    expect(s.model!.calls.length).toBe(1);
    expect(env.DAILY_COUNTER.calls.length).toBe(1);
  });

  it("問系辦公開的電話（聯絡資料裡的電話）不被偵測；別的市話照常偵測；沒有聯絡資料時公開電話也偵測", async () => {
    const s = setup();
    const env = makeEnv();
    await s.handle(ask("請問 03-111-0001 是哪個班別的窗口？"), env);
    expect(s.model!.calls.length).toBe(1);
    expect(env.DAILY_COUNTER.calls.length).toBe(1);

    const other = await s.handle(ask("請問 03-000-0000 是哪個班別的窗口？"), makeEnv());
    expect((await readJson(other)).kind).toBe("confirm_personal_data");

    const none = setup({ deps: { contact: null } });
    const noContact = await none.handle(ask("請問 03-111-0001 是哪個班別的窗口？"), makeEnv());
    expect((await readJson(noContact)).kind).toBe("confirm_personal_data");
    expect(none.model!.calls).toEqual([]);
  });

  it("沒有聯絡資料時，任何信箱都偵測（回確認卡）", async () => {
    const s = setup({ deps: { contact: null } });
    const env = makeEnv();
    const response = await s.handle(ask("請問 a@example.test 是哪個單位的信箱？"), env);
    expect((await readJson(response)).kind).toBe("confirm_personal_data");
    expect(s.model!.calls).toEqual([]);
  });

  it("其他路徑（/api/meta、靜態檔）不受影響", async () => {
    const s = setup();
    const env = makeEnv();
    expect((await s.handle(req("/api/meta"), env)).status).toBe(200);
    expect((await s.handle(req("/"), env)).status).toBe(200);
  });
});
