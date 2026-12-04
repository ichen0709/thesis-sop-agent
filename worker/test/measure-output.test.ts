// 量測工具（scripts/measure-lib.ts）的離線測試：不碰網路、不碰金鑰；模型用假的。

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MAX_ANSWER_CHARS, MAX_ITEM_CHARS, checkContent } from "../src/content-limits";
import type { ModelClient, ModelOutcome } from "../src/model";
import { type ModelResponse, parseModelResponse } from "../src/schema";
import {
  ANY_STAGE_DEFAULTS,
  FIELD_NAMES,
  MAX_REPEAT,
  type MeasureDeps,
  TableError,
  blockedFields,
  formatLine,
  measureResponse,
  median,
  parseMeasureArgs,
  parseQuestionTable,
  planFromTable,
  runMeasure,
  summarize,
  type Row,
} from "../scripts/measure-lib";
import { doc } from "./helpers";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel: string) => readFileSync(path.join(ROOT, ...rel.split("/")), "utf-8");
const STAGES = ["口試前", "口試後", "論文上傳", "離校"];

const SECRET_QUESTION = "SECRETQ-測試題目-不可出現在輸出";
const SECRET_ANSWER = "SECRETA-回答內容-不可出現在輸出";
const BODY = "口試申請應於口試日前 14 日內，備妥下列文件，送交系辦。\n";
const QUOTE = "口試申請應於口試日前 14 日內，備妥下列文件，送交系辦";

function response(over: Partial<Record<string, unknown>> = {}): ModelResponse {
  return parseModelResponse({
    status: "answered",
    answer: "答",
    next_steps: [],
    forms: [],
    deadlines: [],
    contacts: [],
    citations: [{ doc_id: "d", version_date: "2025-01-01", quote: QUOTE }],
    ...over,
  });
}

describe("題目表解析", () => {
  const sample = ["| # | 階段 | 題目 | 預期 |", "|---|---|---|---|", "| 01 | 口試前 | 題一 | 回答卡 |", "| 02 | （不限） | 題二 | 回答卡 |", "| 03 | （不選階段） | 題三 | 回答卡 |"].join("\n");

  it("只取題號、階段、題目三欄", () => {
    expect(parseQuestionTable(sample)).toEqual([
      { no: 1, stageCell: "口試前", question: "題一" },
      { no: 2, stageCell: "（不限）", question: "題二" },
      { no: 3, stageCell: "（不選階段）", question: "題三" },
    ]);
  });

  it("沒有題目、題號不連續、欄位空白都會失敗", () => {
    expect(() => parseQuestionTable("沒有表格")).toThrow(TableError);
    expect(() => parseQuestionTable("| 01 | 口試前 | 題一 | x |\n| 03 | 口試前 | 題三 | x |")).toThrow(TableError);
    expect(() => parseQuestionTable("| 01 |  | 題一 | x |")).toThrow(TableError);
  });

  it("真的 docs/real-library-checks.md：28 題、題號連續、最後一題是不選階段", () => {
    const rows = parseQuestionTable(read("docs/real-library-checks.md"));
    expect(rows).toHaveLength(28);
    expect(rows[27]!.stageCell).toBe("（不選階段）");
  });

  it("規劃：不選階段的題目不送；（不限）用預設階段並標出；階段必須在選單裡", () => {
    const rows = parseQuestionTable(read("docs/real-library-checks.md"));
    const plan = planFromTable(rows, STAGES);
    expect(plan).toHaveLength(27);
    expect(plan.find((p) => p.no === 28)).toBeUndefined();
    expect(plan.find((p) => p.no === 10)).toMatchObject({ stage: "離校", stageDefaulted: true });
    expect(plan.find((p) => p.no === 11)).toMatchObject({ stage: "口試後", stageDefaulted: true });
    expect(plan.filter((p) => p.stageDefaulted).map((p) => p.no)).toEqual(Object.keys(ANY_STAGE_DEFAULTS).map(Number));
    expect(() => planFromTable([{ no: 1, stageCell: "不存在", question: "q" }], STAGES)).toThrow(TableError);
    expect(() => planFromTable([{ no: 5, stageCell: "（不限）", question: "q" }], STAGES)).toThrow(TableError);
  });
});

describe("長度計算", () => {
  it("answer、四類項目各自最長一項、term、引文數量；用 Unicode 字元數", () => {
    const m = measureResponse(
      response({
        answer: "😀".repeat(5),
        next_steps: [{ text: "字".repeat(3), cite: [0] }, { text: "字".repeat(9), cite: [0] }],
        forms: [{ text: "字".repeat(4), cite: [0] }],
        deadlines: [{ text: "字".repeat(6), term: "字".repeat(7), cite: [0] }, { text: "字", term: null, cite: [0] }],
        contacts: [],
      }),
    );
    expect(m).toEqual({ answer: 5, next_steps: 9, forms: 4, deadlines: 6, contacts: 0, term: 7, citations: 1 });
  });
});

describe("800／200 的邊界", () => {
  const withLen = (field: string, n: number): ModelResponse => {
    const item = { text: "字".repeat(n), cite: [0] };
    if (field === "answer") return response({ answer: "字".repeat(n) });
    if (field === "term") return response({ deadlines: [{ text: "短", term: "字".repeat(n), cite: [0] }] });
    if (field === "deadlines") return response({ deadlines: [{ ...item, term: null }] });
    return response({ [field]: [item] });
  };

  it("answer：剛好 800 通過、801 被擋", () => {
    expect(blockedFields(measureResponse(withLen("answer", MAX_ANSWER_CHARS)))).toEqual([]);
    expect(blockedFields(measureResponse(withLen("answer", MAX_ANSWER_CHARS + 1)))).toEqual(["answer"]);
  });

  it("每類項目與 term：剛好 200 通過、201 被擋", () => {
    for (const f of ["next_steps", "forms", "deadlines", "contacts", "term"]) {
      expect(blockedFields(measureResponse(withLen(f, MAX_ITEM_CHARS))), f).toEqual([]);
      expect(blockedFields(measureResponse(withLen(f, MAX_ITEM_CHARS + 1))), f).toEqual([f]);
    }
  });

  it("和正式的 checkContent 一致：每個欄位、每個邊界，兩邊對「會不會因為長度被擋」的結論相同", () => {
    for (const f of ["answer", "next_steps", "forms", "deadlines", "contacts", "term"]) {
      const edges = f === "answer" ? [1, 799, 800, 801, 1200] : [1, 199, 200, 201, 400];
      for (const n of edges) {
        const r = withLen(f, n);
        const mine = blockedFields(measureResponse(r)).length > 0;
        const real = checkContent(r, new Map(), []) === "content_too_long";
        expect(mine, `${f}:${n}`).toBe(real);
      }
    }
  });
});

describe("中位數與最大值", () => {
  it("奇數、偶數、空", () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(median([])).toBeNull();
  });

  it("summarize：每欄的最大值、中位數，只算有量到的列；列出會被擋的列", () => {
    const m = (answer: number, next_steps = 0) => ({ answer, next_steps, forms: 0, deadlines: 0, contacts: 0, term: 0, citations: 1 });
    const row = (no: number, measure: ReturnType<typeof m> | null, blocked: string[] = []): Row => ({
      no, run: 1, stage: "口試前", stageDefaulted: false, status: measure ? "answered" : "not_in_documents", reason: null, measure, blocked: blocked as never, realCheck: null,
    });
    const s = summarize([row(1, m(100, 10)), row(2, m(300, 250), ["next_steps"]), row(3, null), row(4, m(200, 30))]);
    expect(s.measured).toBe(3);
    const col = (f: string) => s.columns.find((c) => c.field === f)!;
    expect(col("answer")).toMatchObject({ max: 300, median: 200, n: 3 });
    expect(col("next_steps")).toMatchObject({ max: 250, median: 30, n: 3 });
    expect(s.blockedRows).toEqual([{ no: 2, run: 1, fields: ["next_steps"] }]);
    expect(summarize([]).columns.map((c) => c.field)).toEqual([...FIELD_NAMES]);
  });
});

describe("參數檢查", () => {
  const ok = (argv: string[]) => {
    const r = parseMeasureArgs(argv);
    if (!r.ok) throw new Error(r.reason);
    return r.options;
  };
  const bad = (argv: string[]) => {
    const r = parseMeasureArgs(argv);
    return r.ok ? "ok" : r.reason;
  };

  it("預設值", () => {
    expect(ok([])).toEqual({ yes: false, only: null, gapSec: 25, repeat: 1, question: null, stage: null });
    expect(ok(["--yes"]).yes).toBe(true);
  });

  it("--repeat：1 到 5；0、6、非數字、缺值都不行", () => {
    for (const n of [1, 2, 5]) expect(ok(["--repeat", String(n)]).repeat).toBe(n);
    expect(MAX_REPEAT).toBe(5);
    for (const v of ["0", "6", "-1", "abc", "1.5", ""]) expect(bad(["--repeat", v]), v).toBe("repeat_range");
    expect(bad(["--repeat"])).toBe("missing_value");
  });

  it("--question 和 --stage 一定一起出現，而且不能和 --only 同時用", () => {
    expect(ok(["--question", "題", "--stage", "口試前"])).toMatchObject({ question: "題", stage: "口試前" });
    expect(bad(["--question", "題"])).toBe("question_needs_stage");
    expect(bad(["--stage", "口試前"])).toBe("question_needs_stage");
    expect(bad(["--question", "題", "--stage", "口試前", "--only", "1"])).toBe("question_with_only");
  });

  it("--only、--gap 與不認得的參數", () => {
    expect(ok(["--only", "3,1,3"]).only).toEqual([1, 3]);
    expect(bad(["--only", "a"])).toBe("only_format");
    expect(bad(["--only", "0"])).toBe("only_format");
    expect(ok(["--gap", "5"]).gapSec).toBe(5);
    expect(bad(["--gap", "4"])).toBe("gap_range");
    expect(bad(["--gap", "601"])).toBe("gap_range");
    expect(bad(["--nope", "1"])).toBe("unknown_flag");
  });
});

describe("輸出只有數字與固定代號", () => {
  it("formatLine：題目、回答這類自由文字一律印成 hidden；階段只接受選單裡的名稱", () => {
    const line = formatLine("量測", { q: SECRET_QUESTION, answer_text: "回答內容", stage: "口試前", n: 3, none: null }, STAGES);
    expect(line).toContain("q=hidden");
    expect(line).toContain("answer_text=hidden");
    expect(line).toContain("stage=口試前");
    expect(line).toContain("n=3");
    expect(line).toContain("none=-");
    expect(formatLine("量測", { stage: "不在選單" }, STAGES)).toContain("stage=hidden");
  });
});

// ---- 整段執行（假模型、假檔案） ----

const TABLE = [
  "| # | 階段 | 題目 | 預期 |",
  "|---|---|---|---|",
  ...Array.from({ length: 9 }, (_, i) => `| ${String(i + 1).padStart(2, "0")} | 口試前 | ${SECRET_QUESTION}${i + 1} | 回答卡 |`),
  `| 10 | （不限） | ${SECRET_QUESTION}10 | 回答卡 |`,
  `| 11 | （不限） | ${SECRET_QUESTION}11 | 回答卡 |`,
].join("\n");

function answerJson(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    status: "answered",
    answer: SECRET_ANSWER,
    next_steps: [{ text: SECRET_ANSWER, cite: [0] }],
    forms: [],
    deadlines: [{ text: "期限", term: null, cite: [0] }],
    contacts: [],
    citations: [{ doc_id: "general", version_date: "2025-01-01", quote: QUOTE }],
    ...over,
  });
}

interface Harness {
  deps: MeasureDeps;
  output: string[];
  written: Map<string, string>;
  sleeps: number[];
  calls: { count: number };
}

function harness(argv: string[], outcomes: ModelOutcome[], env: Record<string, string | undefined> = { GEMINI_API_KEY: "AIza" + "x".repeat(35) }): Harness {
  const output: string[] = [];
  const written = new Map<string, string>();
  const sleeps: number[] = [];
  const calls = { count: 0 };
  const client: ModelClient = {
    async call() {
      const o = outcomes[Math.min(calls.count, outcomes.length - 1)]!;
      calls.count++;
      return o;
    },
  };
  const files: Record<string, string> = {
    "docs/real-library-checks.md": TABLE,
    "data/stages.json": JSON.stringify({ stages: STAGES }),
    "config.toml": "[limits]\nmax_prompt_chars = 30000\n",
  };
  const deps: MeasureDeps = {
    argv,
    env,
    readProjectText: (rel) => files[rel] ?? null,
    readLibrary: () => [{ rel: "general.md", bytes: new TextEncoder().encode(doc("general", BODY, { version_date: "2025-01-01" })) }],
    io: { write: (rel, text) => void written.set(rel, text), readFixtureLibrary: () => [] },
    send: async () => {
      throw new Error("不該直接送出請求");
    },
    out: (text) => void output.push(text),
    sleep: async (ms) => void sleeps.push(ms),
    makeModel: () => client,
  };
  return { deps, output, written, sleeps, calls };
}

const okOutcome = (text: string): ModelOutcome => ({ kind: "ok", text, usage: { input_tokens: 1, output_tokens: 1, thought_tokens: 0 } });
const everything = (h: Harness) => [...h.output, ...h.written.values()].join("\n");

describe("runMeasure（假模型）", () => {
  it("沒加 --yes：只印計畫，不呼叫模型、不寫檔", async () => {
    const h = harness(["--only", "1,2"], [okOutcome(answerJson())]);
    expect(await runMeasure(h.deps)).toBe(0);
    expect(h.calls.count).toBe(0);
    expect(h.written.size).toBe(0);
    expect(h.output.join("")).toContain("requests=2");
    expect(h.output.join("")).toContain("reason=need_yes");
  });

  it("單獨量自訂題並重複 3 次：呼叫 3 次、等待 2 次（間隔 = --gap）、輸出沒有題目與回答內容", async () => {
    const h = harness(["--yes", "--gap", "7", "--question", SECRET_QUESTION, "--stage", "口試前", "--repeat", "3"], [okOutcome(answerJson())]);
    expect(await runMeasure(h.deps)).toBe(0);
    expect(h.calls.count).toBe(3);
    expect(h.sleeps).toEqual([7000, 7000]);
    const text = everything(h);
    expect(text).toContain("no=custom");
    expect(text).toContain("run=3");
    expect(text).toContain("status=answered");
    expect(text).toContain("answer=" + SECRET_ANSWER.length);
    expect(text).toContain("real_check=-"); // 驗證通過、正式的 checkContent 也通過
    for (const secret of [SECRET_QUESTION, SECRET_ANSWER, QUOTE, "口試申請應於"]) expect(text, secret).not.toContain(secret);
    expect(h.written.has("clean/measure-output.json")).toBe(true);
    expect(JSON.parse(h.written.get("clean/measure-output.json")!)).toHaveLength(3);
  });

  it("題目表模式：（不限）用預設階段並標出；彙總與超限清單", async () => {
    const long = answerJson({ answer: "字".repeat(801) });
    const h = harness(["--yes", "--only", "1,10"], [okOutcome(answerJson()), okOutcome(long)]);
    expect(await runMeasure(h.deps)).toBe(0);
    const text = h.output.join("");
    expect(text).toMatch(/\[量測\] no=1 run=1 stage=口試前 stage_default=false status=answered/);
    expect(text).toMatch(/\[量測\] no=10 run=1 stage=離校 stage_default=true status=answered/);
    expect(text).toContain("over_limit=answer");
    expect(text).toContain("real_check=content_too_long"); // 正式的 checkContent 也擋
    expect(text).toMatch(/\[超限\] no=10 run=1 fields=answer/);
    expect(text).toMatch(/\[彙總\] field=answer max=801 median=\d+(\.5)? n=2/);
    expect(everything(h)).not.toContain(SECRET_QUESTION);
  });

  it("沒有金鑰、題目太長、階段不在選單、題號不存在：不呼叫模型", async () => {
    const noKey = harness(["--yes", "--only", "1"], [okOutcome(answerJson())], {});
    expect(await runMeasure(noKey.deps)).toBe(1);
    expect(noKey.output.join("")).toContain("reason=no_key");
    expect(noKey.calls.count).toBe(0);

    const tooLong = harness(["--yes", "--question", "問".repeat(501), "--stage", "口試前"], [okOutcome(answerJson())]);
    expect(await runMeasure(tooLong.deps)).toBe(2);
    expect(tooLong.output.join("")).toContain("reason=question_too_long");

    const badStage = harness(["--yes", "--question", "題", "--stage", "不存在"], [okOutcome(answerJson())]);
    expect(await runMeasure(badStage.deps)).toBe(2);
    expect(badStage.output.join("")).toContain("reason=bad_stage");

    const badNo = harness(["--yes", "--only", "99"], [okOutcome(answerJson())]);
    expect(await runMeasure(badNo.deps)).toBe(2);
    expect([tooLong.calls.count, badStage.calls.count, badNo.calls.count]).toEqual([0, 0, 0]);
  });

  it("非 answered 與失敗：記狀態代號、不量長度；額度或金鑰錯誤就停止", async () => {
    const h = harness(["--yes", "--only", "1,2,3"], [okOutcome(JSON.stringify({ status: "not_in_documents" })), { kind: "error", code: "api_quota_exceeded" }, okOutcome(answerJson())]);
    expect(await runMeasure(h.deps)).toBe(0);
    const text = h.output.join("");
    expect(text).toContain("status=not_in_documents");
    expect(text).toContain("status=api_quota_exceeded");
    expect(h.calls.count).toBe(2); // 第 2 題遇到額度錯誤就停，沒有送第 3 題
    expect(text).toContain("stopped=true");
  });

  it("設定類錯誤（前提條件不符、找不到模型、請求被拒）也立刻停止；其他拆出來的代號照常繼續", async () => {
    for (const code of ["api_failed_precondition", "api_not_found", "api_invalid_argument"] as const) {
      const h = harness(["--yes", "--only", "1,2,3"], [{ kind: "error", code }]);
      expect(await runMeasure(h.deps)).toBe(0);
      expect(h.calls.count, code).toBe(1);
      expect(h.output.join(""), code).toContain(`status=${code}`);
      expect(h.output.join(""), code).toContain("stopped=true");
    }
    for (const code of ["api_error", "api_server_error", "api_network", "api_redirect", "api_response_too_large"] as const) {
      const h = harness(["--yes", "--only", "1,2,3"], [{ kind: "error", code }]);
      expect(await runMeasure(h.deps)).toBe(0);
      expect(h.calls.count, code).toBe(3);
      expect(h.output.join(""), code).not.toContain("stopped=true");
    }
  });

  it("驗證失敗的回答仍量長度，狀態是 verify_failed", async () => {
    const bad = answerJson({ citations: [{ doc_id: "general", version_date: "2025-01-01", quote: "這段話文件裡根本沒有出現過喔，是編的" }] });
    const h = harness(["--yes", "--only", "1"], [okOutcome(bad)]);
    await runMeasure(h.deps);
    const text = h.output.join("");
    expect(text).toContain("status=verify_failed");
    expect(text).toContain("answer=" + SECRET_ANSWER.length);
    expect(text).not.toContain("編的");
  });
});
