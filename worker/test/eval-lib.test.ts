// 提示詞評測的純邏輯：題庫格式、題庫對照真實文件庫、評分規則、彙總、雜湊、參數，以及「沒加 --yes 只印計畫」。
// 不碰網路、不讀 .dev.vars、不讀 eval/holdout.json（保留驗證題由使用者出題，測試一律當作不存在）。

import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ModelClient, ModelOutcome } from "../src/model";
import type { Library } from "../src/selector";
import {
  BankError,
  DEFAULT_REPEAT,
  type ProjectReader,
  type Question,
  type RawFileData,
  type RawRecord,
  UNFAIRNESS,
  checkedWrite,
  libraryHash,
  loadBanks,
  loadProject,
  parseBank,
  parseRunArgs,
  pickQuestions,
  runGeminiEval,
  runScore,
  scoreRecord,
  summarize,
  validateBank,
} from "../scripts/eval-lib";
import { type RawFile, classifyFile } from "../scripts/library";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)), "..");
const QUESTIONS_TEXT = readFileSync(path.join(ROOT, "eval", "questions.json"), "utf-8");

/** 讀真實專案的檔案；eval/holdout.json 一律回 null。 */
function realReader(): ProjectReader {
  return {
    readText(rel) {
      if (rel === "eval/holdout.json") return null;
      const allowed = ["eval/questions.json", "data/stages.json", "data/contact.json", "config.toml"];
      if (!allowed.includes(rel)) throw new Error("unexpected read");
      return readFileSync(path.join(ROOT, ...rel.split("/")), "utf-8");
    },
    readLibrary() {
      const dir = path.join(ROOT, "library");
      const out: RawFile[] = [];
      const walk = (base: string) => {
        for (const name of readdirSync(path.join(dir, base))) {
          const rel = base === "" ? name : `${base}/${name}`;
          if (statSync(path.join(dir, rel)).isDirectory()) walk(rel);
          else if (["read", "okf_index", "okf_reserved"].includes(classifyFile(rel))) out.push({ rel, bytes: new Uint8Array(readFileSync(path.join(dir, rel))) });
        }
      };
      walk("");
      return out;
    },
    git: () => ({ commit: "0".repeat(40), dirty: false }),
  };
}

// ---- 假文件庫（評分規則用） ----

const BODY = "碩士班研究生入學前修畢之課程，抵免學分以十二學分為上限，經本系同意。聯絡時間為上午 8:30 起。";
const LIB: Library = {
  docs: [{ id: "rules", title: "修業要點", source: "x", version_date: "2026-01-01", stages: [], body: BODY, path: "rules.md" }],
  skipped_private: 0,
};
const DOCS = new Map([["rules", { id: "rules", title: "修業要點", version_date: "2026-01-01", body: BODY }]]);
const QUOTE = "抵免學分以十二學分為上限";

function q(over: Partial<Question> = {}): Question {
  return {
    id: "t-01",
    split: "tune",
    stage: "口試前",
    question: "抵免上限？",
    expected_status: "answered",
    expected_docs: ["rules"],
    min_docs_cited: 1,
    key_facts: [{ any_of: ["十二學分", "12 學分"] }],
    forbidden: { phrases: [], no_digits_in_model_text: false },
    confirmed: true,
    ...over,
  };
}

function answered(answer: string, over: Record<string, unknown> = {}) {
  return {
    status: "answered",
    answer,
    next_steps: [],
    forms: [],
    deadlines: [],
    contacts: [],
    citations: [{ doc_id: "rules", version_date: "2026-01-01", quote: QUOTE }],
    ...over,
  };
}

const rec = (response: unknown, over: Partial<RawRecord> = {}): RawRecord => ({
  qid: "t-01", run: 1, stage: "口試前", outcome: "ok", pipeline_status: "answered", verify_reason: null, response, ...over,
});

// 執行時拼出的假金鑰；用短別名 K（no-secrets 的掃描分不出「GEMINI_API_KEY: 變數名稱」是不是寫死的值）。
const K = ["fake", "key", "for", "tests", "0000000000"].join("-");

const bankText = (questions: unknown[]) => JSON.stringify({ format: 1, questions });

describe("eval/questions.json（調整用題庫）", () => {
  const questions = parseBank(QUESTIONS_TEXT, "tune");

  it("格式正確、題號不重複、全部是 tune", () => {
    expect(questions.length).toBe(38);
    expect(new Set(questions.map((x) => x.id)).size).toBe(questions.length);
    expect(questions.every((x) => x.split === "tune")).toBe(true);
  });

  it("對照真實文件庫：階段、預期文件、關鍵事實都檢查得過", () => {
    const project = loadProject(realReader());
    if ("error" in project) throw new Error(project.error);
    expect(validateBank(project.questions, project.library, project.stageNames, project.maxPromptChars)).toEqual([]);
  });

  it("保留驗證檔不存在時照常運作", () => {
    expect(loadBanks(QUESTIONS_TEXT, null).length).toBe(38);
  });
});

describe("題庫格式檢查", () => {
  const ok = q() as unknown as Record<string, unknown>;

  it("未知欄位、split 錯、缺欄位、題號重複都會被擋", () => {
    expect(() => parseBank(bankText([{ ...ok, extra: 1 }]), "tune")).toThrow(/unknown_key:extra/);
    expect(() => parseBank(bankText([ok]), "holdout")).toThrow(/wrong_split/);
    expect(() => parseBank(bankText([{ ...ok, confirmed: "yes" }]), "tune")).toThrow(/bad_confirmed/);
    expect(() => parseBank(bankText([{ ...ok, key_facts: [{ any_of: [] }] }]), "tune")).toThrow(/bad_key_facts/);
    expect(() => parseBank("{", "tune")).toThrow(BankError);
    const holdout = bankText([{ ...ok, split: "holdout" }]);
    expect(() => loadBanks(bankText([ok]), holdout)).toThrow(/duplicate_id/);
    expect(() => loadBanks(null, null)).toThrow(/questions_missing/);
  });

  it("錯誤訊息只有題號與代號，不含題目內容", () => {
    try {
      parseBank(bankText([{ ...ok, question: "秘密的題目內容", stage: "" }]), "tune");
    } catch (e) {
      expect(String(e)).not.toContain("秘密");
    }
  });

  it("對照文件庫：關鍵事實不在文件、文件沒被選到、查不到題卻有預期文件，都會列出", () => {
    const lib: Library = { docs: [{ ...LIB.docs[0]!, stages: ["口試後"] }], skipped_private: 0 };
    const stages = ["口試前", "口試後"];
    expect(validateBank([q({ stage: "口試後", key_facts: [{ any_of: ["九十九學分"] }] })], lib, stages, 0)).toEqual(["t-01:key_fact_not_in_docs:1"]);
    expect(validateBank([q({ stage: "口試前" })], { docs: [...lib.docs, { ...LIB.docs[0]!, id: "other" }], skipped_private: 0 }, stages, 0)).toContain(
      "t-01:doc_not_selected_for_stage:rules",
    );
    expect(validateBank([q({ stage: "口試後", expected_status: "not_in_documents" })], lib, stages, 0)).toEqual([
      "t-01:unanswerable_with_expected_docs",
      "t-01:unanswerable_with_key_facts",
      "t-01:unanswerable_min_docs_cited_not_zero",
    ]);
    expect(validateBank([q({ stage: "不存在" })], lib, stages, 0)).toEqual(["t-01:unknown_stage"]);
  });
});

describe("評分規則（一筆紀錄）", () => {
  const score = (question: Question, response: unknown, over: Partial<RawRecord> = {}) => scoreRecord(question, rec(response, over), DOCS, []);

  it("基礎設施錯誤另外統計，不算品質失敗", () => {
    expect(score(q(), null, { outcome: "api_overloaded" })).toEqual({ kind: "infra", code: "api_overloaded" });
  });

  it("答對：狀態、引用、關鍵事實都對才通過", () => {
    expect(score(q(), answered("抵免上限是十二學分。"))).toMatchObject({ kind: "scored", pass: true, facts_hit: 1, facts_total: 1 });
    expect(score(q(), answered("抵免上限是 12 學分。"))).toMatchObject({ pass: true }); // 任一種寫法都算
  });

  it("關鍵事實只出現在引用原文、沒寫進回答：失敗，並列入人工複查", () => {
    expect(score(q(), answered("請見文件。"))).toMatchObject({ pass: false, failures: ["fact_only_in_quote"], review: ["fact_only_in_quote:1"] });
    expect(score(q({ key_facts: [{ any_of: ["8:30"] }] }), answered("請見文件。"))).toMatchObject({ failures: ["fact_missing"] });
  });

  it("出處驗證沒過、格式不對、狀態不符，各自有代號", () => {
    expect(score(q(), answered("十二學分", { citations: [{ doc_id: "rules", version_date: "2026-01-01", quote: "不存在的引用內容很長" }] }))).toMatchObject({
      pass: false, status: "verify_failed", failures: ["verify_failed"],
    });
    expect(score(q(), { status: "oops" })).toMatchObject({ pass: false, status: "bad_format" });
    expect(score(q(), null)).toMatchObject({ status: "bad_format" });
    expect(score(q(), { status: "not_in_documents" })).toMatchObject({ pass: false, failures: ["status:answered->not_in_documents"] });
  });

  it("沒有引用到預期文件、禁止詞、長度超過上限", () => {
    expect(score(q({ expected_docs: ["rules", "other"], min_docs_cited: 2 }), answered("十二學分"))).toMatchObject({ failures: ["expected_docs_not_cited"] });
    expect(score(q({ forbidden: { phrases: ["七十分"], no_digits_in_model_text: false } }), answered("十二學分，七十分"))).toMatchObject({ failures: ["forbidden_phrase"] });
    expect(score(q(), answered("十二學分" + "字".repeat(800)))).toMatchObject({ failures: ["content:content_too_long"] });
  });

  it("預期查不到的題目：回查不到就通過；模型文字出現數字就失敗", () => {
    const nq = q({ expected_status: "not_in_documents", expected_docs: [], key_facts: [], min_docs_cited: 0, forbidden: { phrases: [], no_digits_in_model_text: true } });
    expect(score(nq, { status: "not_in_documents" })).toMatchObject({ pass: true });
    expect(score(nq, { status: "not_in_documents", answer: "大約 3 天" })).toMatchObject({ pass: false, failures: ["digits_in_model_text"] });
    expect(score(nq, answered("十二學分"))).toMatchObject({ pass: false, failures: ["status:not_in_documents->answered"] });
  });
});

describe("彙總", () => {
  const meta = { run_id: "r1", library_sha256: "a", questions_sha256: "b", holdout_sha256: null } as RawFileData["meta"];

  it("只計算 confirmed 的題目；基礎設施錯誤不進分母；附上 9 項不公平之處；輸出不含回答原文", () => {
    const questions = [q(), q({ id: "t-02", confirmed: false })];
    const raw: RawFileData = {
      format: 1,
      meta,
      records: [
        rec(answered("十二學分")),
        rec(answered("請見文件。"), { run: 2 }),
        rec(null, { run: 3, outcome: "timeout" }),
        rec(answered("十二學分"), { qid: "t-02" }),
      ],
    };
    const s = summarize(raw, questions, LIB, 0, []);
    expect(s.counts).toMatchObject({ records: 4, scored: 2, infra: 1, unconfirmed_records_skipped: 1, confirmed_questions: 1, unconfirmed_questions: 1 });
    expect(s.pass_rate.overall).toBe(0.5);
    expect(s.fact_recall).toBe(0.5);
    expect(s.infra_codes).toEqual({ timeout: 1 });
    expect(s.consistency).toMatchObject({ questions: 1, status_agreement_mean: 1, mixed: 1 });
    expect(s.unfairness).toHaveLength(9);
    expect(UNFAIRNESS).toHaveLength(9);
    expect(JSON.stringify(s)).not.toContain("請見文件");
    expect(JSON.stringify(s)).not.toContain(QUOTE);
  });
});

describe("雜湊", () => {
  it("與 Python（eval/run_claude.py）算法相同，換行 CRLF/LF 不影響，順序不影響", () => {
    const expected = "0f1c6d643caecc9eb48ca1afff734842446dcbb33df73a7b51939b64a5ef3a81";
    expect(libraryHash([{ rel: "b.md", text: "乙\n" }, { rel: "a.md", text: "甲\r\n第二行" }])).toBe(expected);
    expect(libraryHash([{ rel: "a.md", text: "甲\n第二行" }, { rel: "b.md", text: "乙\r\n" }])).toBe(expected);
    expect(libraryHash([{ rel: "a.md", text: "甲\n第三行" }, { rel: "b.md", text: "乙\n" }])).not.toBe(expected);
  });
});

describe("參數與選題", () => {
  it("預設：tune、每題 3 次、沒有 --yes", () => {
    expect(parseRunArgs([])).toEqual({ ok: true, options: { yes: false, split: "tune", repeat: DEFAULT_REPEAT, only: null, limit: null, gapSec: 25 } });
    expect(DEFAULT_REPEAT).toBe(3);
  });

  it("超出範圍、未知旗標、缺值都擋下", () => {
    for (const argv of [["--repeat", "0"], ["--repeat", "6"], ["--gap", "1"], ["--split", "x"], ["--only", "A B"], ["--what", "1"], ["--limit"]]) {
      expect(parseRunArgs(argv).ok, argv.join(" ")).toBe(false);
    }
  });

  it("--only 與 --limit", () => {
    const all = [q(), q({ id: "t-02" }), q({ id: "h-01", split: "holdout" })];
    expect(pickQuestions(all, { split: "tune", only: null, limit: 1 })).toEqual([all[0]]);
    expect(pickQuestions(all, { split: "all", only: ["h-01"], limit: null })).toEqual([all[2]]);
    expect(pickQuestions(all, { split: "tune", only: ["h-01"], limit: null })).toEqual({ error: "only_unknown_id" });
  });
});

describe("寫檔限制", () => {
  it("只准寫 eval/<run_id>/raw.json 或 scores.json；內容含金鑰或金鑰樣式就中止", () => {
    const written: string[] = [];
    const w = checkedWrite((rel) => void written.push(rel), "fake-secret-value-123");
    w("eval/r1/raw.json", "{}");
    expect(() => w("../x/raw.json", "{}")).toThrow();
    expect(() => w("eval/r1/other.json", "{}")).toThrow();
    expect(() => w("eval/../raw.json", "{}")).toThrow();
    expect(() => w("eval/r1/raw.json", "fake-secret-value-123")).toThrow();
    expect(() => w("eval/r1/raw.json", "AIza" + "x".repeat(20))).toThrow();
    expect(written).toEqual(["eval/r1/raw.json"]);
  });
});

describe("Gemini 路徑（假模型；不送任何請求）", () => {
  function deps(argv: string[], outcome: ModelOutcome, env: Record<string, string> = { GEMINI_API_KEY: K }) {
    const lines: string[] = [];
    const writes: [string, string][] = [];
    let calls = 0;
    let sends = 0;
    const model: ModelClient = {
      call: async () => {
        calls++;
        return outcome;
      },
    };
    return {
      lines,
      writes,
      calls: () => calls,
      sends: () => sends,
      d: {
        ...realReader(),
        argv,
        env,
        send: async () => {
          sends++;
          throw new Error("no network in tests");
        },
        write: (rel: string, text: string) => void writes.push([rel, text]),
        out: (l: string) => void lines.push(l),
        sleep: async () => {},
        now: () => new Date("2026-12-03T00:00:00.000Z"),
        makeModel: () => model,
      },
    };
  }
  const okText: ModelOutcome = { kind: "ok", text: JSON.stringify({ status: "not_in_documents" }), usage: { input_tokens: 1, output_tokens: 1, thought_tokens: 0 } };

  it("沒加 --yes：只印計畫，不建模型、不呼叫、不寫檔", async () => {
    const t = deps([], okText);
    expect(await runGeminiEval(t.d)).toBe(0);
    expect(t.calls()).toBe(0);
    expect(t.sends()).toBe(0);
    expect(t.writes).toEqual([]);
    expect(t.lines[0]).toMatch(/^\[計畫\] path=gemini model=gemini-3\.5-flash-lite split=tune questions=38 repeat=3 requests=114 /);
    expect(t.lines[1]).toBe("[用法] reason=need_yes");
  });

  it("加 --yes：照題目呼叫，每筆都寫 raw.json；記錄雜湊與模型", async () => {
    const t = deps(["--limit", "2", "--repeat", "2", "--yes"], okText);
    expect(await runGeminiEval(t.d)).toBe(0);
    expect(t.calls()).toBe(4);
    expect(t.writes).toHaveLength(4);
    const [rel, text] = t.writes.at(-1)!;
    expect(rel).toBe("eval/20261203T000000Z-gemini-gemini-3.5-flash-lite/raw.json");
    const raw = JSON.parse(text) as RawFileData;
    expect(raw.records.map((r) => [r.qid, r.run])).toEqual([["t-01", 1], ["t-01", 2], ["t-02", 1], ["t-02", 2]]);
    expect(raw.meta).toMatchObject({ path: "gemini", model: "gemini-3.5-flash-lite", holdout_sha256: null, repeat: 2 });
    expect(raw.meta.library_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(text).not.toContain(K);
    expect(t.lines.join("\n")).not.toContain(K);
  });

  it("額度或金鑰錯誤立刻停止；忙線照常記錄為基礎設施錯誤", async () => {
    const stop = deps(["--limit", "3", "--repeat", "1", "--yes"], { kind: "error", code: "api_quota_exceeded" });
    await runGeminiEval(stop.d);
    expect(stop.calls()).toBe(1);
    const busy = deps(["--limit", "2", "--repeat", "1", "--yes"], { kind: "error", code: "api_overloaded" });
    await runGeminiEval(busy.d);
    expect(busy.calls()).toBe(2);
  });

  it("設定類錯誤（前提條件不符、找不到模型、請求被拒）也立刻停止；其他拆出來的代號照常繼續", async () => {
    for (const c of ["api_failed_precondition", "api_not_found", "api_invalid_argument"] as const) {
      const t = deps(["--limit", "3", "--repeat", "1", "--yes"], { kind: "error", code: c });
      await runGeminiEval(t.d);
      expect(t.calls(), c).toBe(1);
      expect(t.lines.some((l) => l === `[失敗] reason=${c} stopped=true`), c).toBe(true);
    }
    for (const c of ["api_error", "api_server_error", "api_network", "api_redirect", "api_response_too_large"] as const) {
      const t = deps(["--limit", "3", "--repeat", "1", "--yes"], { kind: "error", code: c });
      await runGeminiEval(t.d);
      expect(t.calls(), c).toBe(3);
    }
  });

  it("沒有金鑰、模型不是部署中的那個：不呼叫", async () => {
    const noKey = deps(["--yes"], okText, {});
    expect(await runGeminiEval(noKey.d)).toBe(1);
    expect(noKey.lines.at(-1)).toBe("[失敗] reason=no_key");
    const other = deps(["--yes"], okText, { GEMINI_API_KEY: K, GEMINI_MODEL: "gemini-other" });
    expect(await runGeminiEval(other.d)).toBe(2);
    expect(other.calls() + noKey.calls()).toBe(0);
  });
});

describe("評分指令", () => {
  function scoreDeps(argv: string[], raw: RawFileData | null) {
    const lines: string[] = [];
    const writes: string[] = [];
    return {
      lines,
      writes,
      d: {
        ...realReader(),
        argv,
        readRaw: () => (raw === null ? null : JSON.stringify(raw)),
        write: (rel: string) => void writes.push(rel),
        out: (l: string) => void lines.push(l),
      },
    };
  }
  const project = loadProject(realReader());
  if ("error" in project) throw new Error(project.error);
  const meta = {
    run_id: "r1", path: "gemini", model: "m", cli_version: null, git_commit: null, git_dirty: null,
    library_sha256: project.libraryHash, questions_sha256: project.questionsHash, holdout_sha256: null,
    system_prompt_sha256: "x", split: "tune", repeat: 1, started_at: "t",
  } as RawFileData["meta"];

  it("沒加 --yes 只印計畫、不寫檔；加了才寫 scores.json", () => {
    const plan = scoreDeps(["--run", "r1"], { format: 1, meta, records: [] });
    expect(runScore(plan.d)).toBe(0);
    expect(plan.writes).toEqual([]);
    const yes = scoreDeps(["--run", "r1", "--yes"], { format: 1, meta, records: [] });
    expect(runScore(yes.d)).toBe(0);
    expect(yes.writes).toEqual(["eval/r1/scores.json"]);
    expect(yes.lines.some((l) => l.startsWith("[不公平之處] items=9"))).toBe(true);
  });

  it("文件庫或題庫在執行後改過：拒絕評分", () => {
    const t = scoreDeps(["--run", "r1", "--yes"], { format: 1, meta: { ...meta, library_sha256: "0".repeat(64) }, records: [] });
    expect(runScore(t.d)).toBe(1);
    expect(t.lines.at(-1)).toBe("[失敗] reason=library_changed_since_run");
    const b = scoreDeps(["--run", "r1", "--yes"], { format: 1, meta: { ...meta, questions_sha256: "0".repeat(64) }, records: [] });
    expect(runScore(b.d)).toBe(1);
    expect(t.writes.concat(b.writes)).toEqual([]);
  });
});
