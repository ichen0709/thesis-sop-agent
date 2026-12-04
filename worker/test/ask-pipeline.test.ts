// 問答流程的每個分支：模型結果 → 卡片類型與紀錄代號。模型是注入的替身。

import { describe, expect, it } from "vitest";
import { SYSTEM_PROMPT } from "../src/prompt";
import type { ModelOutcome, ModelFailureCode } from "../src/model";
import {
  GOOD_ANSWER,
  ORAL_QUOTE,
  RecordingModel,
  ask,
  logRecords,
  makeEnv,
  okOutcome,
  readJson,
  setup,
} from "./handler-helpers";

const NO_USAGE = { input_tokens: null, output_tokens: null, thought_tokens: null };

async function run(outcome: ModelOutcome | null, question = "口試申請表要什麼時候送？", stage: string | null = "口試前") {
  const model = outcome === null ? null : new RecordingModel(outcome);
  const { handle, logs } = setup({ model });
  const response = await handle(ask(question, stage), makeEnv());
  return { status: response.status, card: await readJson(response), logs: logRecords(logs), model };
}

const codes = (r: { logs: { error: string; step: string }[] }) => r.logs.map((l) => [l.error, l.step]);

describe("模型呼叫失敗（Google 的錯誤已經被轉成固定代號）", () => {
  const unavailableCodes: ModelFailureCode[] = ["timeout", "api_auth", "api_rate_limited", "api_quota_exceeded", "api_error", "api_failed_precondition", "api_invalid_argument", "api_not_found", "api_server_error", "api_network", "api_redirect", "api_response_too_large", "api_interaction_failed"];
  for (const code of unavailableCodes) {
    it(`${code} → 無法回答卡，附聯絡方式，記 ${code}`, async () => {
      const r = await run({ kind: "error", code });
      expect([r.status, r.card.kind]).toEqual([200, "unavailable"]);
      expect(r.card.contact.title).toBe("系所聯絡方式");
      expect(codes(r)).toEqual([[code, "call_model"]]);
    });
  }

  it("api_overloaded（503）→ 忙線卡（類型仍是 unavailable、文字固定、附聯絡方式），記 api_overloaded，模型只被呼叫一次", async () => {
    const r = await run({ kind: "error", code: "api_overloaded" });
    expect([r.status, r.card.kind]).toEqual([200, "unavailable"]);
    expect(r.card.message).toBe("服務暫時忙線，請稍等一分鐘後再試，或直接洽系辦。");
    expect(r.card.contact.title).toBe("系所聯絡方式");
    expect(codes(r)).toEqual([["api_overloaded", "call_model"]]);
    expect(r.model!.calls).toHaveLength(1); // 不自動重試
  });

  it("其他的 unavailable 失敗碼，卡片文字仍是「現在無法回答」，不是忙線卡", async () => {
    for (const code of ["timeout", "api_auth", "api_rate_limited", "api_quota_exceeded", "api_error", "api_failed_precondition", "api_invalid_argument", "api_not_found", "api_server_error", "api_network", "api_redirect", "api_response_too_large", "api_interaction_failed"] as ModelFailureCode[]) {
      const r = await run({ kind: "error", code });
      expect(r.card.message, code).toBe("現在無法回答，請稍後再試，或直接洽系辦。");
    }
  });

  it("safety_blocked → 範圍外卡，記 safety_blocked", async () => {
    const r = await run({ kind: "error", code: "safety_blocked" });
    expect(r.card.kind).toBe("out_of_scope");
    expect(codes(r)).toEqual([["safety_blocked", "call_model"]]);
  });

  it("failed（狀態不是完成也不是截斷）→ 無法回答卡，記 api_interaction_failed", async () => {
    const r = await run({ kind: "failed" });
    expect(r.card.kind).toBe("unavailable");
    expect(codes(r)).toEqual([["api_interaction_failed", "call_model"]]); // 預期值變更：改前 api_error
  });
});

describe("模型回應不符預期 → 查不到卡", () => {
  it("truncated → 查不到卡，記 max_tokens", async () => {
    const r = await run({ kind: "truncated", usage: NO_USAGE });
    expect(r.card.kind).toBe("no_info");
    expect(codes(r)).toEqual([["max_tokens", "call_model"]]);
  });

  for (const kind of ["empty", "malformed", "unexpected_step"] as const) {
    it(`${kind} → 查不到卡，記 bad_format`, async () => {
      const outcome = kind === "empty" ? { kind, usage: NO_USAGE } : { kind };
      const r = await run(outcome as ModelOutcome);
      expect(r.card.kind).toBe("no_info");
      expect(codes(r)).toEqual([["bad_format", "parse"]]);
    });
  }

  it("文字不是合法的 JSON → 查不到卡，記 bad_format", async () => {
    const r = await run(okOutcome("這不是 JSON"));
    expect(r.card.kind).toBe("no_info");
    expect(codes(r)).toEqual([["bad_format", "parse"]]);
  });

  it("JSON 但欄位不對（多餘欄位、缺 status、型別錯）→ 查不到卡，記 bad_format", async () => {
    for (const payload of [{ ...GOOD_ANSWER, extra: 1 }, { answer: "x" }, { ...GOOD_ANSWER, status: "maybe" }, { ...GOOD_ANSWER, next_steps: "x" }]) {
      const r = await run(okOutcome(payload));
      expect(r.card.kind, JSON.stringify(payload)).toBe("no_info");
      expect(codes(r)).toEqual([["bad_format", "parse"]]);
    }
  });

  it("出處驗證沒過 → 查不到卡，記 verify_failed，學生看不到被擋掉的內容", async () => {
    const bad = { ...GOOD_ANSWER, answer: "秘密答案內容", citations: [{ ...GOOD_ANSWER.citations[0]!, quote: "這段話文件裡根本沒有出現過喔，是編的" }] };
    const r = await run(okOutcome(bad));
    expect(r.card.kind).toBe("no_info");
    expect(JSON.stringify(r.card)).not.toContain("秘密答案內容");
    expect(codes(r)).toEqual([["verify_failed", "verify"]]);
  });
});

describe("正常結果", () => {
  it("answered 且驗證通過 → 答案卡，不記錄任何錯誤", async () => {
    const r = await run(okOutcome(GOOD_ANSWER));
    expect(r.card.kind).toBe("answer");
    expect(r.card.sources[0].quote).toBe(ORAL_QUOTE);
    expect(r.logs).toEqual([]);
  });

  it("not_in_documents → 查不到卡；out_of_scope → 範圍外卡；都不記錄", async () => {
    expect((await run(okOutcome({ status: "not_in_documents" }))).card.kind).toBe("no_info");
    const scope = await run(okOutcome({ status: "out_of_scope" }));
    expect(scope.card.kind).toBe("out_of_scope");
    expect(scope.logs).toEqual([]);
  });

  it("term 沒過 → 只省略「適用」，記固定代號，不記 term 內容", async () => {
    const answer = {
      ...GOOD_ANSWER,
      deadlines: [
        { text: "口試日前 14 日", term: "口試申請", cite: [0] },
        { text: "另一項", term: "115 學年度第 2 學期", cite: [0] },
      ],
    };
    const r = await run(okOutcome(answer));
    expect(r.card.kind).toBe("answer");
    expect(JSON.stringify(r.card)).not.toContain("適用：");
    expect(r.logs.map((l) => l.error)).toEqual(["term_not_a_semester", "term_not_in_document"]);
    expect(JSON.stringify(r.logs)).not.toContain("口試申請");
    expect(JSON.stringify(r.logs)).not.toContain("115");
  });
});

describe("文件庫狀態與模型尚未接上", () => {
  it("模型是 null → 無法回答卡，記 config_missing（不會呼叫任何東西）", async () => {
    const r = await run(null);
    expect(r.card.kind).toBe("unavailable");
    expect(codes(r)).toEqual([["config_missing", "call_model"]]);
  });

  it("文件庫是空的 → 無法回答卡，記 library_empty，不呼叫模型", async () => {
    const model = new RecordingModel(okOutcome(GOOD_ANSWER));
    const { handle, logs } = setup({ model, deps: { library: { docs: [], skipped_private: 0 } } });
    const card = await readJson(await handle(ask("問題"), makeEnv()));
    expect(card.kind).toBe("unavailable");
    expect(model.calls).toEqual([]);
    expect(logRecords(logs).map((l) => [l.error, l.step])).toEqual([["library_empty", "select_docs"]]);
  });

  it("選的階段沒有任何適用文件 → 查不到卡，不呼叫模型，也不記錄（正常結果）", async () => {
    const model = new RecordingModel(okOutcome(GOOD_ANSWER));
    const { handle, logs } = setup({ model });
    const card = await readJson(await handle(ask("問題", "離校"), makeEnv()));
    expect(card.kind).toBe("no_info");
    expect(model.calls).toEqual([]);
    expect(logs).toEqual([]);
  });
});

describe("送給模型的請求", () => {
  it("只有 system_prompt 與 prompt 兩個欄位；規則文字是固定的 SYSTEM_PROMPT；沒有任何金鑰或設定", async () => {
    const r = await run(okOutcome(GOOD_ANSWER), "口試要準備什麼？");
    const call = r.model!.calls[0]!;
    expect(Object.keys(call).sort()).toEqual(["prompt", "system_prompt"]);
    expect(call.system_prompt).toBe(SYSTEM_PROMPT);
    expect(call.prompt).toContain("<student_question>\n口試要準備什麼？\n</student_question>");
  });

  it("每次提問獨立：第二次的 prompt 裡沒有第一次的問題或回答", async () => {
    const model = new RecordingModel(okOutcome(GOOD_ANSWER));
    const { handle } = setup({ model });
    await handle(ask("第一個問題-MARKER-AAA"), makeEnv());
    await handle(ask("第二個問題"), makeEnv());
    expect(model.calls[1]!.prompt).not.toContain("MARKER-AAA");
    expect(model.calls[1]!.prompt).not.toContain(GOOD_ANSWER.answer);
  });

  it("同時進來的請求互不干擾（沒有共用的可變狀態）", async () => {
    const model = new RecordingModel(async (r) => {
      await new Promise((resolve) => setTimeout(resolve, r.prompt.includes("慢的問題") ? 30 : 1));
      return okOutcome(GOOD_ANSWER);
    });
    const { handle } = setup({ model });
    const [a, b] = await Promise.all([handle(ask("慢的問題-A"), makeEnv()), handle(ask("快的問題-B"), makeEnv())]);
    expect([(await readJson(a)).kind, (await readJson(b)).kind]).toEqual(["answer", "answer"]);
    expect(model.calls.map((c) => c.prompt.includes("慢的問題-A") || c.prompt.includes("快的問題-B"))).toEqual([true, true]);
    expect(model.calls[0]!.prompt).not.toContain("快的問題-B");
    expect(model.calls[1]!.prompt).not.toContain("慢的問題-A");
  });

  it("每個問題最多呼叫模型一次，不自動重試（即使失敗）", async () => {
    const model = new RecordingModel({ kind: "error", code: "api_error" });
    const { handle } = setup({ model });
    await handle(ask("問題"), makeEnv());
    expect(model.calls).toHaveLength(1);
  });
});
