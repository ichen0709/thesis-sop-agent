// 選文件評測腳本（scripts/selection-lib.ts）的離線測試：模型全部是模擬的回應，不碰網路、不碰真實金鑰。
// 文件庫用真實的 library/（公開文件，只讀）；題庫用測試裡自己造的（不讀 eval/holdout.json）。

import { readFileSync, symlinkSync, unlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { ModelClient, ModelOutcome, ModelRequest } from "../src/model";
import { MAX_SELECTED_DOCS, parseSelection } from "../src/doc-select";
import type { LibraryDoc } from "../src/selector";
import { assembleLibrary } from "../scripts/library";
import { buildRoutingTable } from "../scripts/routing";
import { READABLE, readHoldoutFile, readLibrary, readProjectText } from "../scripts/measure-selection";
import {
  DEFAULT_GAP_SEC,
  DEFAULT_MAX_CALLS,
  DEFAULT_REPEAT,
  HARD_MAX_CALLS,
  MAX_REPEAT,
  classLabel,
  classesCovered,
  callsFor,
  effectiveCount,
  hitOf,
  FORCED_UNSPECIFIED,
  isClassUnspecified,
  isUnspecifiedQuestion,
  loadSelectionProject,
  mean,
  median,
  parseSelectionArgs,
  pct,
  plannedCalls,
  runSelection,
  type SelectionDeps,
} from "../scripts/selection-lib";
import { SENTINEL } from "./gemini-helpers";
import { cleanup, makeProject } from "./helpers";

// 環境變數名稱在執行時才拼出來（避免 no-secrets 的掃描把「名稱加值」的字面寫法當成金鑰設定；值是測試用的假哨兵）
const KEY_NAME = "GEMINI" + "_API_KEY";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel: string) => readFileSync(path.join(ROOT, ...rel.split("/")), "utf-8");

const FILES = readLibrary();
const ASSEMBLED = assembleLibrary(FILES, { requireIndex: true });
const LIBRARY = ASSEMBLED.library;
const ROUTING = buildRoutingTable(LIBRARY.docs, ASSEMBLED.routing, () => null).table;
const DOC = (id: string): LibraryDoc => LIBRARY.docs.find((d) => d.id === id)!;
const cjkRun = (id: string, n: number, skip = 0) => [...DOC(id).body.matchAll(/[一-鿿]{4,}/g)].map((m) => m[0]).filter((s) => s.length >= n)[skip]!.slice(0, n);

// ---- 造題庫 ----
interface Spec {
  id: string;
  text?: string;
  stage?: string;
  docs?: string[]; // expected_docs；空 = 查不到類
  group?: string;
  confirmed?: boolean;
  status?: "answered" | "not_in_documents" | "out_of_scope";
}
function bankText(specs: Spec[]): string {
  return JSON.stringify({
    format: 1,
    questions: specs.map((s) => {
      const docs = s.docs ?? [];
      const answered = (s.status ?? (docs.length > 0 ? "answered" : "not_in_documents")) === "answered";
      return {
        id: s.id,
        split: "tune",
        ...(s.group ? { group: s.group } : {}),
        stage: s.stage ?? "口試前",
        question: s.text ?? `標記 ${s.id} SENTINEL_QUESTION_TEXT`,
        expected_status: s.status ?? (docs.length > 0 ? "answered" : "not_in_documents"),
        expected_docs: docs,
        min_docs_cited: answered ? 1 : 0,
        key_facts: answered ? [{ any_of: [cjkRun(docs[0]!, 10)] }] : [],
        forbidden: { phrases: [], no_digits_in_model_text: false },
        confirmed: s.confirmed ?? true,
      };
    }),
  });
}

const A = "ba-master-study-rules";
const B = "gslm-master-study-rules";
const C = "degree-exam-regulations";
const U = "thesis-upload-guide";
const M = "master-final-defense-ba-gslm";
const R = "registrar-leaving-diploma-115-1";
const I = "ba-master-inservice-study-rules";
const F = "thesis-format-guide";

// ---- 模擬的模型 ----
type Pick = (req: ModelRequest) => ModelOutcome;
type Usage = { input_tokens: number | null; output_tokens: number | null; thought_tokens: number | null };
const NO_USAGE: Usage = { input_tokens: null, output_tokens: null, thought_tokens: null };
const ok = (payload: unknown, usage: Usage = NO_USAGE): ModelOutcome => ({ kind: "ok", text: typeof payload === "string" ? payload : JSON.stringify(payload), usage });
const ids = (list: string[]) => ok({ doc_ids: list });

function answerFor(docId: string) {
  return {
    status: "answered",
    answer: "請依文件辦理。",
    next_steps: [{ text: "辦理", cite: [0] }],
    forms: [],
    deadlines: [],
    contacts: [],
    citations: [{ doc_id: docId, version_date: DOC(docId).version_date, quote: cjkRun(docId, 14, 1) }],
  };
}

class Scripted implements ModelClient {
  calls: ModelRequest[] = [];
  constructor(
    readonly select: Pick,
    readonly answer: Pick = () => ok(answerFor(A)),
  ) {}
  async call(req: ModelRequest): Promise<ModelOutcome> {
    this.calls.push(req);
    return req.output_schema !== undefined ? this.select(req) : this.answer(req);
  }
}
/** 依題目裡的標記選回應：marker（題號）→ 結果。 */
const byMarker = (table: Record<string, ModelOutcome>, fallback: ModelOutcome = ids([A])): Pick => (req) => {
  for (const [marker, outcome] of Object.entries(table)) if (req.prompt.includes(`標記 ${marker} `)) return outcome;
  return fallback;
};

// ---- 執行 ----
interface Run {
  code: number;
  stdout: string;
  lines: string[];
  written: Map<string, string>;
  slept: number[];
  asked: string[];
  made: number;
  model: Scripted | null;
  reads: string[];
}

async function run(argv: string[], bank: string | null, model: Scripted | null = new Scripted(() => ids([A])), env: Record<string, string | undefined> = { [KEY_NAME]: SENTINEL }, readHoldout?: SelectionDeps["readHoldout"]): Promise<Run> {
  const written = new Map<string, string>();
  const slept: number[] = [];
  const reads: string[] = [];
  const asked: string[] = [];
  let made = 0;
  let t = 0;
  const chunks: string[] = [];
  const deps: SelectionDeps = {
    argv,
    env,
    readText: (rel) => {
      reads.push(rel);
      if (rel === "eval/questions.json") return bank;
      return read(rel);
    },
    readLibrary: () => FILES,
    ...(readHoldout ? { readHoldout } : {}),
    send: async () => {
      throw new Error("測試中不該有對外連線");
    },
    write: (rel, text) => void written.set(rel, text),
    out: (text) => void chunks.push(text),
    sleep: async (ms) => void slept.push(ms),
    nowMs: () => (t += 50),
    makeModel: (key) => {
      made++;
      asked.push(key === SENTINEL ? "key" : "other");
      return model ?? new Scripted(() => ids([A]));
    },
  };
  const code = await runSelection(deps);
  const stdout = chunks.join("");
  return { code, stdout, lines: stdout.split("\n").filter((l) => l !== ""), written, slept, asked, made, model, reads };
}
const find = (r: Run, label: string) => r.lines.filter((l) => l.startsWith(`[${label}]`));
const field = (l: string, key: string) => new RegExp(`(?:^| )${key}=(\\S*)`).exec(l)?.[1];

// ---- 參數 ----
describe("參數", () => {
  it("預設值：輪數 1、間隔 15 秒、上限 100 次，沒有指定模式，不是 --yes", () => {
    const p = parseSelectionArgs([]);
    expect(p).toEqual({ ok: true, options: { yes: false, dryRun: false, mode: null, repeat: 1, only: null, gapSec: 15, maxCalls: 100, maxCallsExplicit: false } });
    expect([DEFAULT_REPEAT, DEFAULT_GAP_SEC, DEFAULT_MAX_CALLS, MAX_REPEAT, HARD_MAX_CALLS]).toEqual([1, 15, 100, 3, 400]);
  });
  it("各參數", () => {
    const p = parseSelectionArgs(["--e2e", "--yes", "--repeat", "3", "--only", "t-01,t-02,t-01", "--gap", "20", "--max-calls", "300"]);
    expect(p).toEqual({ ok: true, options: { yes: true, dryRun: false, mode: "e2e", repeat: 3, only: ["t-01", "t-02"], gapSec: 20, maxCalls: 300, maxCallsExplicit: true } });
  });
  it.each([
    [["--select-only", "--e2e"], "two_modes"],
    [["--repeat", "4"], "repeat_range"],
    [["--repeat", "0"], "repeat_range"],
    [["--repeat"], "missing_value"],
    [["--gap", "4"], "gap_range"],
    [["--gap", "601"], "gap_range"],
    [["--max-calls", "401"], "max_calls_range"],
    [["--max-calls", "0"], "max_calls_range"],
    [["--only", "T 01"], "only_format"],
    [["--split", "holdout"], "unknown_flag"],
    [["--yes", "--dry-run"], "yes_with_dry_run"],
    [["--bogus", "1"], "unknown_flag"],
  ])("%j → %s", (argv, reason) => {
    expect(parseSelectionArgs(argv)).toEqual({ ok: false, reason });
  });
});

// ---- 小工具 ----
describe("指標用的小工具", () => {
  it("有效題數：同一個 group 算一題", () => {
    const qs = JSON.parse(bankText([{ id: "x-01", docs: [A] }, { id: "x-02", docs: [A], group: "g-one" }, { id: "x-03", docs: [A], group: "g-one" }, { id: "x-04", docs: [B], group: "g-two" }])).questions;
    expect(effectiveCount(qs)).toBe(3);
    expect(effectiveCount([])).toBe(0);
  });
  it("命中：全中、部分、全漏、預期是空的", () => {
    expect(hitOf([A, B], [B, A, C])).toEqual({ hit: "hit", missing: [] });
    expect(hitOf([A, B], [A, C])).toEqual({ hit: "partial", missing: [B] });
    expect(hitOf([A, B], [C])).toEqual({ hit: "miss", missing: [A, B] });
    expect(hitOf([], [A])).toEqual({ hit: "none", missing: [] });
  });
  it("沒指定班別的暫定判定：看題目有沒有班別關鍵字", () => {
    for (const t of ["運籌所要修幾學分", "博士生口試", "碩士在職專班", "國際組助理", "企管系離校"]) expect(isClassUnspecified(t), t).toBe(false);
    for (const t of ["口試前要準備哪些文件？", "論文怎麼上傳"]) expect(isClassUnspecified(t), t).toBe(true);
  });
  it("適用班別：讀文件本文第一行；寫「兩者皆適用」的不算專屬班別", () => {
    expect(classLabel(DOC(A).body)).toBe("企管系碩士班");
    const docs = new Map(LIBRARY.docs.map((d) => [d.id, d]));
    expect(classesCovered([A], docs)).toBe(1);
    expect(classesCovered([A, B], docs)).toBe(2);
    expect(classesCovered([A, U], docs)).toBe(1); // U 是「兩者皆適用」
    expect(classesCovered(["ba-phd-final-defense", A, "ba-master-inservice-study-rules"], docs)).toBe(3);
    expect(classesCovered([], docs)).toBe(0);
  });
  it("平均、中位數、百分比", () => {
    expect(mean([])).toBeNull();
    expect(mean([1, 2, 6])).toBe(3);
    expect(median([5, 1, 3])).toBe(3);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(median([])).toBeNull();
    expect(pct(1, 3)).toBe("33.3%");
    expect(pct(0, 0)).toBe("-");
  });
});

// ---- 計畫與呼叫次數 ----
describe("呼叫次數", () => {
  const qs = JSON.parse(bankText([{ id: "x-01", docs: [A] }, { id: "x-02", docs: [U], stage: "論文上傳" }])).questions;
  it("口試前、論文上傳都有 2 份以上的候選：select-only 每題 1 次，e2e 每題 3 次（關 1 次，開 2 次）", () => {
    expect(callsFor("select-only", LIBRARY, "口試前", 30000)).toBe(1);
    expect(callsFor("e2e", LIBRARY, "口試前", 30000)).toBe(3);
    expect(plannedCalls("select-only", qs, LIBRARY, 30000, 1)).toBe(2);
    expect(plannedCalls("e2e", qs, LIBRARY, 30000, 2)).toBe(12);
  });
  it("候選只有 1 份時選文件不呼叫；該階段沒有文件時一次都不呼叫", () => {
    const one = { docs: [LIBRARY.docs.find((d) => d.stages.length === 0)!], skipped_private: 0 };
    expect(callsFor("select-only", one, "離校", 0)).toBe(0);
    expect(callsFor("e2e", one, "離校", 0)).toBe(2);
    const none = { docs: [DOC(A)], skipped_private: 0 };
    expect(callsFor("e2e", none, "離校", 0)).toBe(0);
  });
});

// ---- 讀取範圍 ----
describe("只讀 eval/questions.json，不讀保留驗證題庫", () => {
  it("讀檔白名單沒有保留驗證題庫；讀了會被拒", () => {
    expect([...READABLE].sort()).toEqual(["config.toml", "data/contact.json", "data/stages.json", "eval/questions.json"]);
    expect(() => readProjectText("eval/holdout.json")).toThrow();
    expect(() => readProjectText(".dev.vars")).toThrow();
    expect(() => readProjectText("raw_docs/x.md")).toThrow();
  });
  it("載入專案時只問過白名單裡的檔案", async () => {
    const r = await run(["--select-only"], bankText([{ id: "x-01", docs: [A] }]));
    expect(r.reads.length).toBeGreaterThan(0);
    for (const rel of r.reads) expect(READABLE.has(rel), rel).toBe(true);
  });
  it("載入專案：題庫格式錯、題庫缺檔、題庫與文件庫對不上，都回固定代號", () => {
    const base = { readLibrary: () => FILES };
    expect(loadSelectionProject({ ...base, readText: () => null })).toEqual({ error: "bank:questions_missing" });
    expect(loadSelectionProject({ ...base, readText: (rel) => (rel === "eval/questions.json" ? "{" : read(rel)) })).toEqual({ error: "bank:not_json" });
    const wrong = bankText([{ id: "x-01", docs: [A] }]).replace(A, "no-such-doc");
    const res = loadSelectionProject({ ...base, readText: (rel) => (rel === "eval/questions.json" ? wrong : read(rel)) });
    expect("error" in res && res.error.startsWith("bank_check:")).toBe(true);
  });
  it("載入專案：分析表是真實文件庫的，每份公開文件都有", () => {
    const res = loadSelectionProject({ readLibrary: () => FILES, readText: (rel) => (rel === "eval/questions.json" ? bankText([{ id: "x-01", docs: [A] }]) : read(rel)) });
    if ("error" in res) throw new Error(res.error);
    expect(res.routing.map((e) => e.id).sort()).toEqual(LIBRARY.docs.map((d) => d.id).sort());
  });
});

// ---- 乾跑 ----
describe("乾跑（沒加 --yes）：只印計畫，不呼叫、不建模型", () => {
  const bank = bankText([{ id: "x-01", docs: [A] }, { id: "x-02", docs: [B] }, { id: "x-03", docs: [A], confirmed: false }, { id: "x-04" }]);

  it("印出兩種模式的呼叫次數、題數（含沒確認的）、沒指定班別名單，exit 0", async () => {
    const r = await run([], bank);
    expect(r.code).toBe(0);
    expect(r.made).toBe(0);
    expect(r.model!.calls).toHaveLength(0);
    expect(r.written.size).toBe(0);
    const plans = find(r, "計畫");
    expect(plans).toHaveLength(2);
    expect(plans[0]).toContain("mode=select-only");
    expect(field(plans[0]!, "calls")).toBe("3");
    expect(plans[1]).toContain("mode=e2e");
    expect(field(plans[1]!, "calls")).toBe("9");
    const q = find(r, "題數")[0]!;
    expect(field(q, "confirmed")).toBe("3");
    expect(field(q, "unconfirmed_not_scored")).toBe("1");
    expect(field(q, "with_docs")).toBe("2");
    expect(field(q, "empty_expected")).toBe("1");
    expect(find(r, "未指定班別名單")[0]).toContain("qids=x-01+x-02+x-03+x-04");
    expect(r.lines.at(-1)).toBe("[用法] reason=need_yes");
  });

  it("--dry-run 也一樣；指定模式時只印那一種", async () => {
    const r = await run(["--dry-run", "--e2e"], bank);
    expect(r.made).toBe(0);
    expect(find(r, "計畫")).toHaveLength(1);
    expect(find(r, "計畫")[0]).toContain("mode=e2e");
  });

  it("沒有任何 confirmed: true 的題：不計分、不呼叫，印固定代號（現行題庫就是這樣）", async () => {
    const r = await run(["--select-only", "--yes"], bankText([{ id: "x-01", docs: [A], confirmed: false }, { id: "x-02", confirmed: false }]));
    expect(r.code).toBe(0);
    expect(r.made).toBe(0);
    expect(find(r, "用法")).toEqual(["[用法] reason=no_confirmed_questions"]);
    expect(field(find(r, "題數")[0]!, "unconfirmed_not_scored")).toBe("2");
  });

  it("計畫次數超過預設上限時，乾跑也提醒要明確指定 --max-calls", async () => {
    const many = bankText(Array.from({ length: 40 }, (_, i) => ({ id: `x-${String(i + 1).padStart(2, "0")}`, docs: [A] })));
    const r = await run(["--e2e", "--repeat", "3"], many);
    expect(find(r, "計畫")[0]).toContain("calls=360");
    expect(r.lines).toContain("[用法] reason=over_max_calls mode=e2e hint=need_explicit_max_calls");
    expect(r.made).toBe(0);
  });

  it("沒有金鑰也能乾跑（不要求金鑰）", async () => {
    const r = await run([], bank, null, {});
    expect(r.code).toBe(0);
    expect(find(r, "計畫")).toHaveLength(2);
  });

  it("--only 的題號不存在 → 用法錯誤", async () => {
    const r = await run(["--only", "z-99"], bank);
    expect(r.code).toBe(2);
    expect(r.lines).toEqual(["[用法] reason=only_unknown_id"]);
  });
});

// ---- 實際執行前的把關 ----
describe("加了 --yes 之後的把關", () => {
  const bank = bankText([{ id: "x-01", docs: [A] }]);
  it("沒指定模式 → need_mode，exit 2，不建模型", async () => {
    const r = await run(["--yes"], bank);
    expect(r.code).toBe(2);
    expect(r.made).toBe(0);
    expect(r.lines.at(-1)).toBe("[用法] reason=need_mode");
  });
  it("沒有金鑰 → no_key，不建模型；金鑰形狀不對也一樣", async () => {
    for (const env of [{}, { [KEY_NAME]: "壞" }]) {
      const r = await run(["--select-only", "--yes"], bank, null, env);
      expect(r.code).toBe(1);
      expect(r.made).toBe(0);
      expect(r.lines.at(-1)).toBe("[失敗] reason=no_key");
    }
  });
  it("模型名稱不合格 → bad_model", async () => {
    const r = await run(["--select-only", "--yes"], bank, null, { [KEY_NAME]: SENTINEL, GEMINI_MODEL: "壞 模型" });
    expect([r.code, r.lines.at(-1)]).toEqual([1, "[失敗] reason=bad_model"]);
  });
  it("超過預設上限而且沒有明確指定 --max-calls → 拒絕，不呼叫", async () => {
    const many = bankText(Array.from({ length: 40 }, (_, i) => ({ id: `x-${String(i + 1).padStart(2, "0")}`, docs: [A] })));
    const r = await run(["--e2e", "--yes", "--repeat", "3"], many);
    expect(r.code).toBe(2);
    expect(r.made).toBe(0);
    expect(r.lines.at(-1)).toBe("[用法] reason=over_max_calls");
  });
  it("明確指定的 --max-calls 比計畫次數小 → max_calls_too_small", async () => {
    const many = bankText(Array.from({ length: 40 }, (_, i) => ({ id: `x-${String(i + 1).padStart(2, "0")}`, docs: [A] })));
    const r = await run(["--e2e", "--yes", "--repeat", "3", "--max-calls", "200"], many);
    expect([r.code, r.made, r.lines.at(-1)]).toEqual([2, 0, "[用法] reason=max_calls_too_small"]);
  });
  it("計畫次數超過絕對上限 400 → over_hard_limit，即使指定了 --max-calls 400", async () => {
    const many = bankText(Array.from({ length: 50 }, (_, i) => ({ id: `x-${String(i + 1).padStart(2, "0")}`, docs: [A] })));
    const r = await run(["--e2e", "--yes", "--repeat", "3", "--max-calls", "400"], many);
    expect([r.code, r.made, r.lines.at(-1)]).toEqual([2, 0, "[用法] reason=over_hard_limit"]);
  });
  it("明確指定 --max-calls 而且夠用 → 可以執行", async () => {
    const many = bankText(Array.from({ length: 40 }, (_, i) => ({ id: `x-${String(i + 1).padStart(2, "0")}`, docs: [A] })));
    const r = await run(["--select-only", "--yes", "--repeat", "3", "--max-calls", "120", "--only", "x-01,x-02"], many);
    expect(r.code).toBe(0);
    expect(r.model!.calls).toHaveLength(6);
  });
});

// ---- select-only ----
describe("--select-only：召回、精確與各項統計", () => {
  const specs: Spec[] = [
    { id: "x-01", docs: [A] }, // 選對
    { id: "x-02", docs: [B] }, // 選錯
    { id: "x-03", docs: [A, C], group: "g-one" }, // 部分命中
    { id: "x-04", docs: [A], group: "g-one" }, // 選滿上限（4 份）而且命中
    { id: "x-05" }, // 查不到類
    { id: "x-06", docs: [U, M, R, F], stage: "論文上傳" }, // 預期 4 份，選滿上限（4 份）
    { id: "x-07", docs: [A], confirmed: false },
  ];
  const model = () =>
    new Scripted(
      byMarker({
        "x-01": ids([A]),
        "x-02": ids([A, C]),
        "x-03": ids([A, B]),
        "x-04": ids([C, B, A, I]),
        "x-05": ids([B, C]),
        "x-06": ids([R, M, U, F]),
      }),
    );

  it("逐題表、召回、精確、選滿上限、空預期、題數都對", async () => {
    const r = await run(["--select-only", "--yes"], bankText(specs), model());
    expect(r.code).toBe(0);
    expect(r.model!.calls).toHaveLength(6); // 沒確認的 x-07 不呼叫
    expect(r.model!.calls.every((c) => c.output_schema !== undefined && c.token_limit === 256 && c.timeout_ms === 15000)).toBe(true);

    const rows = Object.fromEntries(find(r, "逐題").map((l) => [field(l, "qid")!, l]));
    expect(rows["x-01"]).toContain(`via=selected selected=${A} expected=${A} hit=hit`);
    expect(rows["x-02"]).toContain(`selected=${A}+${C} expected=${B} hit=miss missing=${B}`);
    expect(rows["x-03"]).toContain(`hit=partial missing=${C}`);
    expect(rows["x-05"]).toContain("expected=- hit=none");
    expect(rows["x-07"]).toBeUndefined();

    const q = find(r, "題數")[0]!;
    expect(q).toContain("confirmed=6 effective=5"); // x-03、x-04 同一個 group
    expect(q).toContain("with_docs=5 with_docs_effective=4");
    expect(q).toContain("empty_expected=1 empty_effective=1 unconfirmed_not_scored=1");

    const recall = find(r, "召回");
    expect(recall[0]).toContain("view=in_prompt n=5 strict=3/5 strict_rate=60.0%"); // x-01、x-04、x-06 全中
    expect(field(recall[0]!, "strict_effective")).toBe("62.5%"); // 有效題：x-01=1、x-02=0、g-one=（x-03 沒全中 0、x-04 全中 1）平均 0.5、x-06=1，合計 2.5／4
    expect(recall[1]).toContain("view=selection_only n=5");

    expect(find(r, "選文件")[0]).toContain("calls=6 ok=6 success_rate=100.0% select_invalid=0 select_fallback=0 max_tokens=0 skipped_single_candidate=0");
    expect(find(r, "選滿上限")[0]).toContain(`questions=2 qids=x-04+x-06 expected_ge_cap=x-06 with_miss=-`);
    expect(find(r, "空預期")[0]).toContain(`runs=1 selected_count_dist=2:1 by_doc=${C}:1,${B}:1`);
    expect(find(r, "份數")[0]).toContain("dist=1:1,2:3,4:2");
  });

  it("「選滿上限」跟著 MAX_SELECTED_DOCS 走：選 3 份不算選滿，選到上限（4 份）才算", async () => {
    expect(MAX_SELECTED_DOCS).toBe(4);
    const three = await run(["--select-only", "--yes"], bankText([{ id: "x-01", docs: [A, B, C] }]), new Scripted(byMarker({ "x-01": ids([A, B, C]) })));
    expect(find(three, "選滿上限")[0]).toContain("questions=0 qids=- expected_ge_cap=- with_miss=-");
    const four = await run(["--select-only", "--yes"], bankText([{ id: "x-01", docs: [A, B, C, I] }, { id: "x-02", docs: [A] }]), new Scripted(byMarker({ "x-01": ids([A, B, C, I]), "x-02": ids([A, B, C, I]) })));
    expect(find(four, "選滿上限")[0]).toContain("questions=2 qids=x-01+x-02 expected_ge_cap=x-01 with_miss=-");
    expect(JSON.stringify(four.lines)).not.toContain("expected_ge3");
  });
  it("每次呼叫之間都等待間隔（共 n-1 次），用的是 --gap 的秒數", async () => {
    const r = await run(["--select-only", "--yes", "--gap", "7"], bankText(specs), model());
    expect(r.slept).toEqual(Array(5).fill(7000));
  });

  it("結果檔只有數字、代號、題號與文件 id", async () => {
    const r = await run(["--select-only", "--yes"], bankText(specs), model());
    expect([...r.written.keys()]).toEqual(["clean/measure-selection.json"]);
    const file = JSON.parse(r.written.get("clean/measure-selection.json")!);
    expect(file.meta).toMatchObject({ mode: "select-only", repeat: 1, calls_sent: 6, stopped: null });
    expect(file.records).toHaveLength(6);
    expect(Object.keys(file.records[0]).sort()).toEqual(
      ["candidates", "chars_all", "chars_selected", "classes", "expected", "expected_status", "group", "hit", "incomplete", "missing", "off", "on", "qid", "run", "select_call", "select_codes", "selected", "skipped", "stage", "unspecified_class", "via"].sort(),
    );
  });
});

describe("--select-only：失敗與退回", () => {
  const specs: Spec[] = [{ id: "x-01", docs: [A] }, { id: "x-02", docs: [B] }, { id: "x-03", docs: [C] }, { id: "x-04", docs: [A] }];
  const model = () =>
    new Scripted(
      byMarker({
        "x-01": ids([A]),
        "x-02": { kind: "error", code: "api_overloaded" },
        "x-03": ok("不是 JSON"),
        "x-04": { kind: "truncated", usage: NO_USAGE },
      }),
    );

  it("失敗時退回該階段全部放入：選文件成功率、select_invalid、select_fallback、max_tokens 各自計數", async () => {
    const r = await run(["--select-only", "--yes"], bankText(specs), model());
    const rows = Object.fromEntries(find(r, "逐題").map((l) => [field(l, "qid")!, l]));
    expect(rows["x-02"]).toContain("via=fallback");
    expect(rows["x-02"]).toContain("codes=api_overloaded+select_fallback");
    expect(rows["x-03"]).toContain("codes=select_invalid+select_fallback");
    expect(rows["x-04"]).toContain("codes=max_tokens+select_fallback");
    // 退回等於放全部候選，所以「實際放入 prompt」的召回包含它們，「選文件本身」的不包含
    expect(find(r, "召回")[0]).toContain("view=in_prompt n=4 strict=4/4");
    expect(find(r, "召回")[1]).toContain("view=selection_only n=1 strict=1/1");
    const s = find(r, "選文件")[0]!;
    expect(s).toContain("calls=4 ok=1 success_rate=25.0% select_invalid=1 select_fallback=3 max_tokens=1");
    expect(s).toContain("other=api_overloaded:1");
  });

  it("停止碼：額度用完就停，不再呼叫", async () => {
    const m = new Scripted(byMarker({ "x-01": ids([A]), "x-02": { kind: "error", code: "api_quota_exceeded" } }));
    const r = await run(["--select-only", "--yes"], bankText(specs), m);
    expect(m.calls).toHaveLength(2);
    expect(r.lines).toContain("[失敗] reason=api_quota_exceeded stopped=true");
    expect(JSON.parse(r.written.get("clean/measure-selection.json")!).meta.stopped).toBe("api_quota_exceeded");
  });

  it("連續 3 次逾時就停", async () => {
    const many = bankText(Array.from({ length: 6 }, (_, i) => ({ id: `x-0${i + 1}`, docs: [A] })));
    const m = new Scripted(() => ({ kind: "error", code: "timeout" }));
    const r = await run(["--select-only", "--yes"], many, m);
    expect(m.calls).toHaveLength(3);
    expect(r.lines).toContain("[失敗] reason=three_timeouts stopped=true");
  });

  it("中間成功一次就重新計算逾時次數", async () => {
    const many = bankText(Array.from({ length: 6 }, (_, i) => ({ id: `x-0${i + 1}`, docs: [A] })));
    let n = 0;
    const m = new Scripted(() => (++n % 3 === 0 ? ids([A]) : { kind: "error", code: "timeout" }));
    const r = await run(["--select-only", "--yes"], many, m);
    expect(m.calls).toHaveLength(6);
    expect(r.lines.some((l) => l.includes("three_timeouts"))).toBe(false);
  });

  it("連續 5 次 select_invalid 就停（避免白白用掉額度）", async () => {
    const many = bankText(Array.from({ length: 8 }, (_, i) => ({ id: `x-0${i + 1}`, docs: [A] })));
    const m = new Scripted(() => ok("壞掉"));
    const r = await run(["--select-only", "--yes"], many, m);
    expect(m.calls).toHaveLength(5);
    expect(r.lines).toContain("[失敗] reason=five_select_invalid stopped=true");
  });
});

// ---- e2e ----
describe("--e2e：同一批題目在開關關閉與打開下的比較", () => {
  const specs: Spec[] = [{ id: "x-01", docs: [A] }, { id: "x-02", docs: [B] }, { id: "x-03" }];

  it("每題 3 次呼叫；開／關的最終狀態、token、延遲、prompt 字數與轉換矩陣", async () => {
    const usage = { input_tokens: 1000, output_tokens: 100, thought_tokens: 10 };
    const m = new Scripted(
      byMarker({ "x-01": ok({ doc_ids: [A] }, usage), "x-02": ok({ doc_ids: [A] }, usage), "x-03": ok({ doc_ids: [C] }, usage) }),
      (req) => (req.prompt.includes('<document id="gslm-master-study-rules"') && !req.prompt.includes('<document id="ba-master-study-rules"') ? ok(answerFor(B), usage) : req.prompt.includes('<document id="ba-master-study-rules"') ? ok(answerFor(A), usage) : ok(answerFor(C), usage)),
    );
    const r = await run(["--e2e", "--yes"], bankText(specs), m);
    expect(r.code).toBe(0);
    expect(m.calls).toHaveLength(9);
    expect(m.calls.filter((c) => c.output_schema !== undefined)).toHaveLength(3);
    const rows = Object.fromEntries(find(r, "逐題").map((l) => [field(l, "qid")!, l]));
    expect(rows["x-01"]).toContain(`selected=${A} expected=${A} hit=hit`);
    expect(rows["x-01"]).toContain("off=answer on=answer");
    // x-02：選中 A（漏掉 B）→ 打開時回答沒有 B 的文件，引用 A，仍通過驗證；關閉時放全部
    expect(rows["x-02"]).toContain("hit=miss");
    const e = find(r, "端到端")[0]!;
    expect(e).toContain("n=3");
    expect(field(e, "off_to_on")).toMatch(/answer>answer:\d/);
    expect(field(find(r, "召回")[0]!, "n")).toBe("2");
    const p = find(r, "prompt")[0]!;
    expect(Number(field(p, "ratio"))).toBeLessThan(0.5); // 只放 1 份遠小於整個階段
    expect(field(p, "input_tokens_on_mean")).toBe("1000");
    expect(field(p, "input_tokens_off_mean")).toBe("1000");
    const c = find(r, "成本")[0]!;
    expect(field(c, "tokens_on_median")).toBe("2220"); // 選文件 1110 加回答 1110
    expect(field(c, "tokens_off_median")).toBe("1110");
    expect(field(c, "ms_on_median")).toBe("100"); // 假時鐘：每次呼叫 50 毫秒，兩次
    expect(field(c, "ms_off_median")).toBe("50");
    expect(field(c, "usage_missing")).toBe("0");
  });

  it("選文件失敗時退回：e2e 的打開那邊仍是 2 次呼叫，實際放入全部候選，紀錄有 select_fallback", async () => {
    const m = new Scripted(() => ({ kind: "error", code: "api_overloaded" }), () => ok(answerFor(A)));
    const r = await run(["--e2e", "--yes", "--only", "x-01"], bankText([{ id: "x-01", docs: [A] }]), m);
    expect(m.calls).toHaveLength(3);
    const row = find(r, "逐題")[0]!;
    expect(row).toContain("via=fallback");
    expect(row).toContain("codes=api_overloaded+select_fallback");
    expect(row).toContain("hit=hit");
    expect(row).toContain("off=answer on=answer");
  });

  it("開關關閉那邊的呼叫沒有結構化輸出 schema（和正式流程相同）", async () => {
    const m = new Scripted(() => ids([A]), () => ok(answerFor(A)));
    await run(["--e2e", "--yes", "--only", "x-01"], bankText([{ id: "x-01", docs: [A] }]), m);
    expect(m.calls.map((c) => c.output_schema !== undefined)).toEqual([false, true, false]);
  });

  it("回答被驗證擋下（引用沒被選中的文件）時，打開那邊是 no_info，轉換矩陣看得到 answer>no_info", async () => {
    // 關閉時放全部，引用 B 通過；打開時只放 A，引用 B 被擋
    const m = new Scripted(() => ids([A]), () => ok(answerFor(B)));
    const r = await run(["--e2e", "--yes", "--only", "x-02"], bankText([{ id: "x-02", docs: [B] }]), m);
    const e = find(r, "端到端")[0]!;
    expect(field(e, "off_to_on")).toBe("answer>no_info:1");
    expect(e).toContain("verify_failed_on=1");
    expect(e).toContain("verify_failed_off=0");
    expect(e).toContain("match_expected_off=1/1");
    expect(e).toContain("match_expected_on=0/1");
  });
});

// ---- 沒指定班別 ----
describe("沒指定班別的題：選中文件涵蓋幾個班別", () => {
  it("逐題表有 classes，彙總有分布與平均；名單印出給人核對", async () => {
    const specs: Spec[] = [{ id: "x-01", docs: [A], text: "標記 x-01 SENTINEL 辦理流程" }, { id: "x-02", docs: [B], text: "標記 x-02 SENTINEL 運籌所學分" }];
    const m = new Scripted(byMarker({ "x-01": ids([A, B]), "x-02": ids([B]) }));
    const r = await run(["--select-only", "--yes"], bankText(specs), m);
    expect(find(r, "未指定班別名單")[0]).toContain("qids=x-01 scored_qids=x-01");
    expect(find(r, "逐題")[0]).toContain("classes=2 unspec=true");
    expect(find(r, "逐題")[1]).toContain("classes=1 unspec=false");
    const u = find(r, "未指定班別").find((l) => l.includes("rule=keyword") && !l.includes("名單"))!;
    expect(u).toContain("classes_dist=2:1");
    expect(u).toContain("classes_mean=2.00");
  });
});

// ---- 強制名單 ----
describe("沒指定班別的強制名單：t-30 到 t-35 一律視為未指定", () => {
  it("名單就是 t-30 到 t-35 這六題", () => {
    expect([...FORCED_UNSPECIFIED]).toEqual(["t-30", "t-31", "t-32", "t-33", "t-34", "t-35"]);
  });
  it("名單內的題，即使題目文字有班別關鍵字也算未指定；其他題維持關鍵字規則", () => {
    expect(isClassUnspecified("碩士要讀幾年才算超過？")).toBe(false); // 關鍵字規則會說「有指定」
    expect(isUnspecifiedQuestion({ id: "t-30", question: "碩士要讀幾年才算超過？" })).toBe(true);
    expect(isUnspecifiedQuestion({ id: "t-35", question: "運籌所口試委員" })).toBe(true);
    expect(isUnspecifiedQuestion({ id: "t-29", question: "博士生口試" })).toBe(false); // 不在名單，照關鍵字
    expect(isUnspecifiedQuestion({ id: "t-36", question: "博士生口試" })).toBe(false);
    expect(isUnspecifiedQuestion({ id: "t-20", question: "論文怎麼上傳" })).toBe(true); // 不在名單，沒有關鍵字
  });
  it("接進腳本：名單內的題在逐題表與名單輸出都算未指定，名單另印 forced_ids；其他題不受影響", async () => {
    const specs: Spec[] = [{ id: "t-30", docs: [A], text: "標記 t-30 SENTINEL 碩士要讀幾年才算超過？" }, { id: "x-01", docs: [B], text: "標記 x-01 SENTINEL 運籌所學分" }];
    const m = new Scripted(byMarker({ "t-30": ids([A, B]), "x-01": ids([B]) }));
    const r = await run(["--select-only", "--yes"], bankText(specs), m);
    const rows = Object.fromEntries(find(r, "逐題").map((l) => [field(l, "qid")!, l]));
    expect(rows["t-30"]).toContain("unspec=true");
    expect(rows["x-01"]).toContain("unspec=false");
    const list = find(r, "未指定班別名單")[0]!;
    expect(list).toContain("qids=t-30 scored_qids=t-30");
    expect(list).toContain("forced_ids=t-30");
    const summary = find(r, "未指定班別").find((l) => !l.includes("名單"))!;
    expect(summary).toContain("qids=t-30 scored_qids=t-30");
    expect(summary).toContain("classes_dist=2:1");
  });
  it("乾跑也印名單；沒有名單內題目時 forced_ids 是 -", async () => {
    const r = await run([], bankText([{ id: "x-01", docs: [A] }]));
    expect(find(r, "未指定班別名單")[0]).toContain("forced_ids=-");
  });
});

// ---- 輸出不含內容 ----
describe("輸出與存檔不含題目、回答、引文、文件內容、金鑰", () => {
  it("用哨兵字串掃 stdout 與結果檔", async () => {
    const specs: Spec[] = [{ id: "x-01", docs: [A] }, { id: "x-02", docs: [U, M], stage: "論文上傳" }, { id: "x-03" }];
    const answerText = "ANSWER_SENTINEL_TEXT";
    const m = new Scripted(() => ids([A]), () => ok({ ...answerFor(A), answer: answerText }));
    for (const mode of ["--select-only", "--e2e"]) {
      const r = await run([mode, "--yes"], bankText(specs), m);
      const everything = r.stdout + [...r.written.values()].join("\n");
      expect(everything).not.toContain("SENTINEL_QUESTION_TEXT");
      expect(everything).not.toContain(answerText);
      expect(everything).not.toContain(SENTINEL);
      expect(everything).not.toMatch(/AIza[0-9A-Za-z_-]{10,}/);
      for (const id of [A, U, M]) {
        expect(everything).not.toContain(cjkRun(id, 14, 1)); // 文件內文與引文
        expect(everything).not.toContain(cjkRun(id, 14, 2));
      }
      for (const e of ROUTING.filter((x) => [A, U, M].includes(x.id))) {
        expect(everything).not.toContain(e.summary); // 分析表的內容也不輸出
        for (const x of e.example_questions) expect(everything).not.toContain(x);
      }
    }
  });

  it("每一行都是 [標籤] 加 鍵=值，沒有自由文字", async () => {
    const r = await run(["--e2e", "--yes", "--only", "x-01"], bankText([{ id: "x-01", docs: [A] }]), new Scripted(() => ids([A]), () => ok(answerFor(A))));
    for (const l of r.lines) expect(l, l).toMatch(/^\[[^\]]+\]( [A-Za-z0-9_]+=\S*)*$/);
  });
});

// ---- 選文件模組本身的輸出驗證沒有被評測腳本放寬 ----
describe("評測腳本用的是正式的選文件模組", () => {
  it("同一個嚴格驗證：多餘欄位、重複、不在候選裡都是無效", () => {
    expect(parseSelection('{"doc_ids":["a","a"]}', ["a", "b"])).toBeNull();
    expect(parseSelection('{"doc_ids":["a"],"x":1}', ["a", "b"])).toBeNull();
    expect(parseSelection('{"doc_ids":["c"]}', ["a", "b"])).toBeNull();
  });
});

// ---- --holdout：repo 外的保留驗證題庫（全部用暫存資料夾裡的假資料，不讀任何真的題庫） ----
describe("--holdout", () => {
  afterAll(cleanup);
  const holdoutText = (specs: Spec[], extra: Record<string, unknown> = {}) => {
    const bank = JSON.parse(bankText(specs)) as { format: number; questions: Record<string, unknown>[] };
    bank.questions = bank.questions.map((q) => ({ ...q, split: "holdout", ...extra }));
    return JSON.stringify(bank);
  };
  const SECRET = "HOLDOUT_SENTINEL_TEXT";
  const SPECS: Spec[] = [{ id: "h-01", docs: [A], text: `標記 h-01 ${SECRET}` }];
  const tempFile = (text: string) => path.join(makeProject({ "bank.json": text }), "bank.json");
  const runHoldout = (argv: string[], file: string) => run(["--holdout", file, ...argv], null, undefined, undefined, readHoldoutFile);

  it("相對路徑被拒絕", async () => {
    const r = await runHoldout([], "eval/whatever.json");
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("[失敗] reason=holdout:not_absolute\n");
  });

  it.each([
    ["eval/ 底下", path.join(ROOT, "eval", "questions.json")],
    ["repo 根目錄本身", ROOT],
    ["不存在的檔案", path.join(ROOT, "worker", "no-such.json")],
    ["用 .. 繞回 repo", [ROOT, "worker", "..", "eval", "questions.json"].join(path.sep)],
  ])("repo 內的路徑被拒絕：%s", async (_name, file) => {
    const r = await runHoldout([], file);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("[失敗] reason=holdout:inside_repo\n");
    expect(r.reads).toEqual([]);
  });

  it("repo 外指進 repo 的目錄連結也被拒絕", () => {
    const link = path.join(makeProject({}), "link");
    symlinkSync(path.join(ROOT, "data"), link, "junction");
    try {
      expect(readHoldoutFile(path.join(link, "stages.json"))).toEqual({ ok: false, code: "inside_repo" });
    } finally {
      unlinkSync(link); // 先拿掉連結，清暫存資料夾時才不會碰到 repo 的檔案
    }
  });

  it("讀不到的檔案只回代號，不含路徑", async () => {
    const r = await runHoldout([], path.join(makeProject({}), "PATH_SENTINEL.json"));
    expect(r.stdout).toBe("[失敗] reason=holdout:unreadable\n");
  });

  it("不給選項時，讀 holdout 的函式一次都不呼叫", async () => {
    let calls = 0;
    const r = await run(["--select-only", "--yes"], bankText([{ id: "x-01", docs: [A] }]), undefined, undefined, () => (calls++, { ok: false, code: "unreadable" }));
    expect(r.code).toBe(0);
    expect(calls).toBe(0);
    expect([...r.written.keys()]).toEqual(["clean/measure-selection.json"]);
  });

  it.each([[[] as string[]], [["--select-only", "--yes"]], [["--e2e", "--yes"]]])("不讀調整用題庫、不寫任何檔案、輸出沒有題目、key_facts 與路徑 %j", async (argv) => {
    const file = tempFile(holdoutText(SPECS));
    const r = await runHoldout(argv, file);
    expect(r.code).toBe(0);
    expect(r.reads).not.toContain("eval/questions.json");
    expect(r.written.size).toBe(0);
    expect(r.stdout).toContain("h-01");
    for (const secret of [SECRET, cjkRun(A, 10), file, path.dirname(file), "bank.json"]) expect(r.stdout).not.toContain(secret);
    for (const l of r.lines) expect(l, l).toMatch(/^\[[^\]]+\]( [A-Za-z0-9_]+=\S*)*$/);
  });

  it("--only 與 --repeat 照常可用", async () => {
    const file = tempFile(holdoutText([...SPECS, { id: "h-02", docs: [A] }]));
    const r = await runHoldout(["--select-only", "--yes", "--only", "h-02", "--repeat", "2"], file);
    expect(find(r, "逐題").map((l) => field(l, "qid"))).toEqual(["h-02", "h-02"]);
  });

  it("強制「未指定班別」名單不套用到 holdout", () => {
    expect(isUnspecifiedQuestion({ id: "t-30", question: "碩士", split: "holdout" })).toBe(false);
    expect(isUnspecifiedQuestion({ id: "t-30", question: "碩士", split: "tune" })).toBe(true);
  });

  it.each([
    ["split 是 tune", bankText(SPECS), "[題庫問題] qid=h-01 code=wrong_split"],
    ["不認得的欄位", holdoutText(SPECS, { VALUE_SENTINEL_KEY: 1 }), "[題庫問題] qid=#1 code=unknown_key"],
    ["不存在的文件代號", holdoutText(SPECS, { expected_docs: ["VALUE_SENTINEL_DOC"], key_facts: [] }), "[題庫問題] qid=h-01 code=doc_not_in_public_library"],
    ["key_facts 不在文件裡", holdoutText(SPECS, { key_facts: [{ any_of: ["VALUE_SENTINEL_FACT"] }] }), "[題庫問題] qid=h-01 code=key_fact_not_in_docs"],
    ["題號重複", holdoutText([...SPECS, ...SPECS]), "[題庫問題] qid=h-01 code=duplicate_id"],
    ["不是 JSON", `${SECRET} {`, "[題庫問題] qid=- code=not_json"],
  ])("題庫檢查失敗只印題號與代號：%s", async (_name, text, expected) => {
    const r = await runHoldout(["--select-only", "--yes"], tempFile(text));
    expect(r.code).toBe(1);
    expect(r.lines).toContain(expected);
    expect(r.stdout).not.toMatch(/SENTINEL/);
    expect(r.made).toBe(0);
    expect(r.written.size).toBe(0);
  });
});

// ---- --class-gate：套用正式流程的班別判斷 ----
describe("--class-gate", () => {
  const BANK = () => bankText([
    { id: "x-01", docs: [A], text: "標記 x-01 企管碩士班 SENTINEL_QUESTION_TEXT" },
    { id: "x-02", docs: [A], text: "標記 x-02 SENTINEL_QUESTION_TEXT" },
  ]);

  it("乾跑：印分類名單（只有題數與題號），呼叫次數少算被擋下的題", async () => {
    const r = await run(["--class-gate", "--select-only"], BANK());
    expect(find(r, "班別判斷名單")).toEqual(["[班別判斷名單] named=1 named_qids=x-01 not_named=1 not_named_qids=x-02"]);
    expect(field(find(r, "計畫")[0]!, "calls")).toBe("1");
    expect(r.stdout).not.toContain("SENTINEL_QUESTION_TEXT");
  });

  it("沒給選項：不印名單，兩題都選文件", async () => {
    const r = await run(["--select-only", "--yes"], BANK());
    expect(find(r, "班別判斷名單")).toEqual([]);
    expect(r.model!.calls).toHaveLength(2);
    expect(r.stdout).not.toContain("no_class");
  });

  it("select-only：沒指定班別的題不呼叫，via=no_class，放全部候選", async () => {
    const r = await run(["--class-gate", "--select-only", "--yes"], BANK());
    expect(r.model!.calls).toHaveLength(1);
    const second = find(r, "逐題")[1]!;
    expect(field(second, "via")).toBe("no_class");
    expect(Number(field(second, "n_sel"))).toBeGreaterThan(1);
    expect(field(find(r, "選文件")[0]!, "calls")).toBe("1");
    expect(field(find(r, "選文件")[0]!, "skipped_no_class")).toBe("1");
  });

  it("e2e：沒指定班別的題兩邊各只回答一次", async () => {
    const r = await run(["--class-gate", "--e2e", "--yes", "--only", "x-02"], BANK());
    expect(r.model!.calls).toHaveLength(2);
    expect(r.model!.calls.every((c) => c.output_schema === undefined)).toBe(true);
    expect(field(find(r, "逐題")[0]!, "via")).toBe("no_class");
  });

  it("搭配 --holdout：只印題數與題號", async () => {
    const bank = JSON.parse(bankText([{ id: "h-01", docs: [A], text: "標記 h-01 HOLDOUT_SENTINEL_TEXT" }])) as { questions: Record<string, unknown>[] };
    for (const q of bank.questions) q["split"] = "holdout";
    const file = path.join(makeProject({ "bank.json": JSON.stringify({ format: 1, ...bank }) }), "bank.json");
    const r = await run(["--holdout", file, "--class-gate"], null, undefined, undefined, readHoldoutFile);
    expect(find(r, "班別判斷名單")).toEqual(["[班別判斷名單] named=0 named_qids=- not_named=1 not_named_qids=h-01"]);
    expect(r.stdout).not.toContain("HOLDOUT_SENTINEL_TEXT");
    cleanup();
  });
});
