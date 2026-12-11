// 選文件（DOC_SELECTION）的評測：只量選文件的好壞與端到端的差異，輸出只有數字、固定代號、題號與文件 id。
//
// 只由使用者在終端機手動執行（見 measure-selection.ts）；不被 Vitest、不被任何 npm 指令自動執行，不進 Worker 打包。
// 這個檔案沒有任何檔案系統或網路呼叫：讀檔、寫檔、送請求、計時、等待都由呼叫端注入，所以可以用假模型測試。
//
// 規則：
//   - 預設只讀 eval/questions.json（調整用題庫）。repo 內的保留驗證題庫不在讀取白名單裡，這個檔案也沒有任何地方會去讀它。
//   - 只有明確傳入 --holdout <絕對路徑> 時，才改用呼叫端讀進來的 repo 外題庫（split 必須是 holdout），取代調整用題庫；
//     這時不寫任何結果檔，題庫錯誤只印題號與固定代號。
//   - 只計入 confirmed: true 的題目；沒確認的只回報題數，不進任何分數。這個程式不修改題庫。
//   - 輸出與存檔不含題目、回答、引文、文件內容；文件 id 是文件庫檔頭的公開代號，不算內容。
//   - 兩種模式：--select-only（每題只做選文件那一次呼叫）、--e2e（同一題在開關關閉與打開下各跑一次完整流程）。
//   - 沒加 --yes 一律只印計畫（乾跑），不呼叫、不需要金鑰。呼叫總次數有上限，超過要明確指定 --max-calls。

import { AppLog } from "../src/applog";
import { namesClass } from "../src/class-gate";
import { InputError, ask, validateInput } from "../src/ask";
import { type ContactBlock, contactBlock } from "../src/cards";
import { parseContactText } from "../src/contact";
import { MAX_SELECTED_DOCS, chooseDocuments } from "../src/doc-select";
import { DEFAULT_MODEL, type Send, createGeminiModel, validApiKey, validModelName } from "../src/gemini-client";
import type { ModelClient, ModelOutcome, ModelRequest } from "../src/model";
import { buildPrompt } from "../src/prompt";
import { pyLen } from "../src/pystr";
import type { RoutingEntry } from "../src/routing";
import { type Library, type LibraryDoc, selectDocuments } from "../src/selector";
import { parseStagesText } from "../src/stages";
import { parseMaxPromptChars } from "./build-library";
import { type ExpectedStatus, type Question, BankError, parseBank, validateBank } from "./eval-lib";
import { type RawFile, assembleLibrary } from "./library";
import { MAX_QUESTION_CHARS } from "./measure-lib";
import { buildRoutingTable } from "./routing";

// ---- 常數 ----

export const QUESTIONS_PATH = "eval/questions.json";
export const RESULT_FILE = "clean/measure-selection.json";
export const DEFAULT_REPEAT = 1;
export const MAX_REPEAT = 3;
export const DEFAULT_GAP_SEC = 15;
export const MIN_GAP_SEC = 5;
export const MAX_GAP_SEC = 600;
export const DEFAULT_MAX_CALLS = 100;
export const HARD_MAX_CALLS = 400;
const ID_PATTERN = /^[a-z][a-z0-9-]{1,40}$/;

/** 立刻停止的代號：金鑰、額度，以及「每一題都會一樣失敗」的設定類錯誤。 */
export const STOP_CODES = new Set(["api_auth", "api_rate_limited", "api_quota_exceeded", "api_failed_precondition", "api_not_found", "api_invalid_argument"]);
export const MAX_CONSECUTIVE_TIMEOUTS = 3;
export const MAX_CONSECUTIVE_INVALID = 5;

/** 「沒指定班別」的暫定判定：題目文字沒有出現這些班別關鍵字。名單會印出來給人核對，不會默默採用。 */
export const CLASS_KEYWORDS = /運籌|博士|碩士|在職|國際組|企管/;
export const isClassUnspecified = (question: string): boolean => !CLASS_KEYWORDS.test(question);

/**
 * 強制名單：這些題一律視為「沒指定班別」（人工判定，優先於關鍵字規則；其他題維持關鍵字規則）。
 * t-30 到 t-35 是使用者在線上觀察到的真實問法（2026-12-08），其中 t-30 的題目文字有「碩士」但沒有說是哪個班別。
 */
export const FORCED_UNSPECIFIED: ReadonlySet<string> = new Set(["t-30", "t-31", "t-32", "t-33", "t-34", "t-35"]);

export const isUnspecifiedQuestion = (q: { id: string; question: string; split?: string }): boolean =>
  (q.split !== "holdout" && FORCED_UNSPECIFIED.has(q.id)) || isClassUnspecified(q.question); // 強制名單只套用在調整用題庫

/** 最終卡片類型對應的預期狀態（卡片 kind：answer、no_info、out_of_scope、unavailable…）。 */
const EXPECTED_CARD: Record<ExpectedStatus, string> = { answered: "answer", not_in_documents: "no_info", out_of_scope: "out_of_scope" };

// ---- 參數 ----

export type Mode = "select-only" | "e2e";

export interface SelectionOptions {
  yes: boolean;
  dryRun: boolean;
  mode: Mode | null;
  repeat: number;
  only: string[] | null;
  gapSec: number;
  maxCalls: number;
  /** 使用者有沒有明確寫 --max-calls（超過預設上限時一定要明確指定）。 */
  maxCallsExplicit: boolean;
  /** --holdout 的值（repo 外題庫的絕對路徑）；沒有給就沒有這個屬性。路徑本身永遠不印出。 */
  holdout?: string;
  /** --class-gate：套用正式流程的班別判斷（只有問題指定班別才選文件）；沒給就沒有這個屬性。 */
  classGate?: boolean;
}

export type ParsedArgs = { ok: true; options: SelectionOptions } | { ok: false; reason: string };

/** 不認得、缺值、超出範圍都回固定代號，不含使用者輸入的內容。 */
export function parseSelectionArgs(argv: readonly string[]): ParsedArgs {
  const o: SelectionOptions = { yes: false, dryRun: false, mode: null, repeat: DEFAULT_REPEAT, only: null, gapSec: DEFAULT_GAP_SEC, maxCalls: DEFAULT_MAX_CALLS, maxCallsExplicit: false };
  const intOf = (t: string | undefined) => (t !== undefined && /^\d{1,6}$/.test(t) ? Number(t) : null);
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    if (flag === "--yes") o.yes = true;
    else if (flag === "--dry-run") o.dryRun = true;
    else if (flag === "--class-gate") o.classGate = true;
    else if (flag === "--select-only" || flag === "--e2e") {
      const mode: Mode = flag === "--e2e" ? "e2e" : "select-only";
      if (o.mode !== null && o.mode !== mode) return { ok: false, reason: "two_modes" };
      o.mode = mode;
    } else {
      const value = argv[++i];
      if (value === undefined) return { ok: false, reason: "missing_value" };
      if (flag === "--holdout") o.holdout = value;
      else if (flag === "--repeat") {
        const n = intOf(value);
        if (n === null || n < 1 || n > MAX_REPEAT) return { ok: false, reason: "repeat_range" };
        o.repeat = n;
      } else if (flag === "--only") {
        const ids = value.split(",").map((s) => s.trim());
        if (ids.some((s) => !ID_PATTERN.test(s))) return { ok: false, reason: "only_format" };
        o.only = [...new Set(ids)];
      } else if (flag === "--gap") {
        const n = intOf(value);
        if (n === null || n < MIN_GAP_SEC || n > MAX_GAP_SEC) return { ok: false, reason: "gap_range" };
        o.gapSec = n;
      } else if (flag === "--max-calls") {
        const n = intOf(value);
        if (n === null || n < 1 || n > HARD_MAX_CALLS) return { ok: false, reason: "max_calls_range" };
        o.maxCalls = n;
        o.maxCallsExplicit = true;
      } else return { ok: false, reason: "unknown_flag" };
    }
  }
  if (o.yes && o.dryRun) return { ok: false, reason: "yes_with_dry_run" };
  return { ok: true, options: o };
}

// ---- 專案狀態 ----

export interface SelectionProject {
  /** 調整用題庫的全部題目（含沒確認的）。 */
  questions: Question[];
  library: Library;
  routing: RoutingEntry[];
  stageNames: string[];
  maxPromptChars: number;
  contact: ContactBlock | null;
}

export interface SelectionReader {
  /** 只會被問到 eval/questions.json、data/stages.json、data/contact.json、config.toml；不存在回 null。 */
  readText(rel: string): string | null;
  /** library/ 底下的檔案（含 index.md）。 */
  readLibrary(): RawFile[];
}

/** 題庫的一個問題：只有題號與固定代號，不帶任何值。 */
export interface BankProblem {
  qid: string;
  code: string;
}

export type LoadError = { error: string; problems?: BankProblem[] };

/** 「題號:代號[:值]」→ 題號與代號；後面的值（可能是檔案裡的欄位名或文件代號）一律丟掉。 */
const bankProblem = (message: string): BankProblem => {
  const [first = "", second] = message.split(":");
  return second === undefined ? { qid: "-", code: first } : { qid: first, code: second };
};

/** holdoutText 有值時用它當題庫（split 必須是 holdout），不讀調整用題庫。 */
export function loadSelectionProject(r: SelectionReader, holdoutText?: string): SelectionProject | LoadError {
  const holdout = holdoutText !== undefined;
  const text = holdout ? holdoutText : r.readText(QUESTIONS_PATH);
  if (text === null) return { error: "bank:questions_missing" };
  let questions: Question[];
  try {
    questions = parseBank(text, holdout ? "holdout" : "tune");
  } catch (e) {
    if (!(e instanceof BankError)) throw e;
    return holdout ? { error: "bank_check:1", problems: [bankProblem(e.message)] } : { error: `bank:${e.message}` };
  }
  if (holdout) {
    const seen = new Set<string>();
    const duplicated = questions.filter((q) => seen.size === seen.add(q.id).size);
    if (duplicated.length > 0) return { error: `bank_check:${duplicated.length}`, problems: duplicated.map((q) => ({ qid: q.id, code: "duplicate_id" })) };
  }
  const assembled = assembleLibrary(r.readLibrary(), { requireIndex: true });
  if (assembled.problems.length > 0) return { error: "library_problem" };
  // 分析表的內容與題庫相似度已由 npm run build:library 檢查；這裡只要表能組得出來
  const routing = buildRoutingTable(assembled.library.docs, assembled.routing, () => null);
  if (routing.problems.length > 0 || routing.table.length === 0) return { error: "routing_problem" };
  let maxPromptChars: number;
  try {
    maxPromptChars = parseMaxPromptChars(r.readText("config.toml"));
  } catch {
    return { error: "config_problem" };
  }
  const stageNames = parseStagesText(r.readText("data/stages.json")).names;
  if (stageNames.length === 0) return { error: "no_stages" };
  const problems = validateBank(questions, assembled.library, stageNames, maxPromptChars);
  if (problems.length > 0) return { error: `bank_check:${problems.length}`, ...(holdout ? { problems: problems.map(bankProblem) } : {}) };
  return {
    questions,
    library: assembled.library,
    routing: routing.table,
    stageNames,
    maxPromptChars,
    contact: contactBlock(parseContactText(r.readText("data/contact.json")).contact),
  };
}

// ---- 題目分組與計畫 ----

export interface Picked {
  /** 計分的題目（confirmed: true；套用 --only）。 */
  scored: Question[];
  /** 沒確認的題數（不計分，只回報；套用 --only 之後）。 */
  unconfirmed: number;
}

/** 有效題數：同一個 group 的題算一題，沒有 group 的每題各算一題。 */
export function effectiveCount(questions: readonly Question[]): number {
  return new Set(questions.map((q) => q.group ?? q.id)).size;
}

export function pickScored(all: readonly Question[], only: readonly string[] | null): Picked | { error: string } {
  let pool = [...all];
  if (only !== null) {
    const known = new Set(pool.map((q) => q.id));
    if (only.some((id) => !known.has(id))) return { error: "only_unknown_id" };
    pool = pool.filter((q) => only.includes(q.id));
  }
  return { scored: pool.filter((q) => q.confirmed), unconfirmed: pool.filter((q) => !q.confirmed).length };
}

/** 一題需要幾次 Gemini 呼叫（候選不到 2 份或班別判斷擋下時選文件不呼叫；該階段沒有文件時一次都不呼叫）。 */
export function callsFor(mode: Mode, library: Library, stage: string, maxPromptChars: number, named = true): number {
  const sel = selectDocuments(library, stage, maxPromptChars);
  if (sel.status !== "ok") return 0;
  const select = sel.docs.length >= 2 && named ? 1 : 0;
  return mode === "select-only" ? select : 1 + select + 1; // e2e：關閉 1 次；打開 選文件（0 或 1）加回答 1 次
}

export function plannedCalls(mode: Mode, questions: readonly Question[], library: Library, maxPromptChars: number, repeat: number, classGate = false): number {
  return questions.reduce((n, q) => n + callsFor(mode, library, q.stage, maxPromptChars, !classGate || namesClass(q.question)) * repeat, 0);
}

// ---- 輸出格式 ----

export const line = (label: string, fields: Record<string, unknown>): string =>
  `[${label}] ` + Object.entries(fields).map(([k, v]) => `${k}=${v === null || v === undefined || v === "" ? "-" : String(v)}`).join(" ");
const ids = (list: readonly string[]) => (list.length === 0 ? "-" : list.join("+"));
export const pct = (k: number, n: number): string => (n === 0 ? "-" : `${((100 * k) / n).toFixed(1)}%`);
export const mean = (nums: readonly number[]): number | null => (nums.length === 0 ? null : nums.reduce((a, b) => a + b, 0) / nums.length);
export const median = (nums: readonly number[]): number | null => {
  if (nums.length === 0) return null;
  const s = [...nums].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const fix = (n: number | null, d = 1): string => (n === null ? "-" : n.toFixed(d));
const dist = (values: readonly (string | number)[]): string => {
  const m = new Map<string, number>();
  for (const v of values) m.set(String(v), (m.get(String(v)) ?? 0) + 1);
  return m.size === 0 ? "-" : [...m.entries()].sort((a, b) => a[0].localeCompare(b[0], "en", { numeric: true })).map(([k, n]) => `${k}:${n}`).join(",");
};

// ---- 計量用的模型包裝（同一個客戶端；不新增任何送出點） ----

export interface CallStat {
  input: number | null;
  output: number | null;
  thought: number | null;
  ms: number;
  /** 這次呼叫的 prompt 字數（Unicode 字元）。 */
  prompt_chars: number;
  /** 選文件那一次還是回答那一次（依有沒有結構化輸出 schema 分辨）。 */
  kind: "select" | "answer";
  /** 回答那次的 prompt 裡有哪些文件（從 <document id="…"> 讀）；選文件那次是空的。 */
  doc_ids: string[];
}

export interface Budget {
  max: number;
  sent: number;
  hit: boolean;
}

/** 在同一個 ModelClient 外包一層：記用量與延遲、控制呼叫間隔與總次數。內層怎麼送出，這裡不知道也不關心。 */
export class MeteredModel implements ModelClient {
  stats: CallStat[] = [];
  constructor(
    private readonly inner: ModelClient,
    private readonly budget: Budget,
    private readonly gapMs: number,
    private readonly sleep: (ms: number) => Promise<void>,
    private readonly nowMs: () => number,
  ) {}

  async call(request: ModelRequest): Promise<ModelOutcome> {
    if (this.budget.sent >= this.budget.max) {
      this.budget.hit = true; // 已用完總次數：不送，當作一般失敗（呼叫端看 budget.hit 就會停）
      return { kind: "error", code: "api_error" };
    }
    if (this.budget.sent > 0) await this.sleep(this.gapMs); // 每次呼叫之間都要間隔（不只是每題之間）
    this.budget.sent++;
    const t0 = this.nowMs();
    const outcome = await this.inner.call(request);
    const ms = Math.max(0, Math.round(this.nowMs() - t0));
    const usage = "usage" in outcome ? outcome.usage : null;
    const kind = request.output_schema !== undefined ? "select" : "answer";
    this.stats.push({
      input: usage?.input_tokens ?? null,
      output: usage?.output_tokens ?? null,
      thought: usage?.thought_tokens ?? null,
      ms,
      prompt_chars: pyLen(request.prompt),
      kind,
      doc_ids: kind === "answer" ? [...request.prompt.matchAll(/<document id="([^"]*)"/g)].map((m) => m[1]!) : [],
    });
    return outcome;
  }
}

// ---- 紀錄 ----

/** no_class：班別判斷擋下（只有 --class-gate 才會出現）。 */
export type Via = "selected" | "fallback" | "skipped" | "no_class";
export type Hit = "hit" | "partial" | "miss" | "none";

export interface E2ESide {
  /** 最終卡片類型（answer、no_info、out_of_scope、unavailable）。 */
  card: string;
  /** 這一邊的紀錄代號（固定列舉）。 */
  codes: string[];
  answer: CallStat | null;
}

export interface SelRecord {
  qid: string;
  group: string | null;
  run: number;
  stage: string;
  expected: string[];
  expected_status: ExpectedStatus;
  unspecified_class: boolean;
  /** 該階段的候選 id。 */
  candidates: string[];
  /** 沒有執行的原因（selection_<status>、input_<code>）；有值時下面的欄位都是空的。 */
  skipped: string | null;
  via: Via | null;
  /** 實際放進回答 prompt 的文件 id（退回與略過時是全部候選）。 */
  selected: string[];
  /** 選文件失敗時的固定代號（原因加 select_fallback）。 */
  select_codes: string[];
  hit: Hit | null;
  missing: string[];
  /** 回答 prompt 字數（選中的文件）與「該階段全部放入」的字數。 */
  chars_selected: number | null;
  chars_all: number | null;
  classes: number | null;
  select_call: CallStat | null;
  /** 只有 --e2e 才有。 */
  off: E2ESide | null;
  on: E2ESide | null;
  /** 這筆紀錄不完整（例如 e2e 的打開那邊沒有任何回答 prompt）：不進召回與精確。 */
  incomplete: boolean;
}

/** 文件本文第一行的「適用班別」；沒有就是 null。 */
export function classLabel(body: string): string | null {
  const m = /^適用班別[：:][ \t]*(.+?)[ \t]*$/m.exec(body);
  return m ? m[1]! : null;
}

/** 選中的文件涵蓋幾種「專屬班別」（寫「兩者皆適用」的文件不算）。暫定的算法，只用文件本文第一行，不另外維護清單。 */
export function classesCovered(selected: readonly string[], docs: ReadonlyMap<string, LibraryDoc>): number {
  const labels = new Set<string>();
  for (const id of selected) {
    const label = classLabel(docs.get(id)?.body ?? "");
    if (label !== null && !label.includes("兩者皆適用")) labels.add(label);
  }
  return labels.size;
}

export function hitOf(expected: readonly string[], selected: readonly string[]): { hit: Hit; missing: string[] } {
  if (expected.length === 0) return { hit: "none", missing: [] };
  const have = new Set(selected);
  const missing = expected.filter((d) => !have.has(d));
  if (missing.length === 0) return { hit: "hit", missing };
  return { hit: missing.length === expected.length ? "miss" : "partial", missing };
}

export interface SelectionContext {
  project: SelectionProject;
  model: ModelClient;
  mode: Mode;
  /** 呼叫之間的間隔、總次數與計時，由 runner 組好。 */
  makeMetered: (inner: ModelClient) => MeteredModel;
  budget: Budget;
  /** --class-gate。 */
  classGate?: boolean;
}

function baseRecord(q: Question, run: number, project: SelectionProject): SelRecord {
  return {
    qid: q.id,
    group: q.group ?? null,
    run,
    stage: q.stage,
    expected: [...q.expected_docs],
    expected_status: q.expected_status,
    unspecified_class: isUnspecifiedQuestion(q),
    candidates: [],
    skipped: null,
    via: null,
    selected: [],
    select_codes: [],
    hit: null,
    missing: [],
    chars_selected: null,
    chars_all: null,
    classes: null,
    select_call: null,
    off: null,
    on: null,
    incomplete: false,
  };
}

function finish(rec: SelRecord, project: SelectionProject, question: string, byId: ReadonlyMap<string, LibraryDoc>): SelRecord {
  const { hit, missing } = hitOf(rec.expected, rec.selected);
  rec.hit = hit;
  rec.missing = missing;
  const docs = (idList: readonly string[]) => idList.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
  rec.chars_selected = pyLen(buildPrompt(question, rec.stage, docs(rec.selected)));
  rec.chars_all = pyLen(buildPrompt(question, rec.stage, docs(rec.candidates)));
  rec.classes = classesCovered(rec.selected, byId);
  return rec;
}

const parsedLines = (lines: readonly string[]): { error: string; step: string }[] => lines.map((l) => JSON.parse(l) as { error: string; step: string });

/** 一題、一輪。不丟例外（模型失敗都轉成代號）。 */
export async function measureOne(q: Question, run: number, ctx: SelectionContext): Promise<SelRecord> {
  const { project } = ctx;
  const rec = baseRecord(q, run, project);
  const byId = new Map(project.library.docs.map((d) => [d.id, d]));
  const selection = selectDocuments(project.library, q.stage, project.maxPromptChars);
  if (selection.status !== "ok") return { ...rec, skipped: `selection_${selection.status}`, incomplete: true };
  rec.candidates = selection.docs.map((d) => d.id);
  let question: string;
  try {
    question = validateInput({ question: q.question, stage: q.stage }, MAX_QUESTION_CHARS, project.stageNames).question; // 與正式流程相同的清理
  } catch (e) {
    if (e instanceof InputError) return { ...rec, skipped: `input_${e.code}`, incomplete: true };
    throw e;
  }

  // 班別判斷擋下：和正式流程一樣，只有「本來會做選文件」（候選 2 份以上）時才算
  const gated = ctx.classGate === true && rec.candidates.length >= 2 && !namesClass(question);

  if (ctx.mode === "select-only") {
    if (gated) {
      rec.via = "no_class";
      rec.selected = [...rec.candidates];
      return finish(rec, project, question, byId);
    }
    const metered = ctx.makeMetered(ctx.model);
    const out = await chooseDocuments(metered, question, q.stage, rec.candidates, project.routing);
    rec.select_call = metered.stats.find((s) => s.kind === "select") ?? null;
    if (out.kind === "selected") {
      rec.via = "selected";
      rec.selected = out.ids;
    } else {
      rec.via = out.kind === "skipped" ? "skipped" : "fallback";
      rec.selected = [...rec.candidates]; // 退回與略過：實際放進 prompt 的是該階段全部
      if (out.kind === "fallback") rec.select_codes = [...out.reasons];
    }
    return finish(rec, project, question, byId);
  }

  // e2e：同一題在開關關閉與打開下各跑一次真正的 ask()
  const side = async (selectionOn: boolean): Promise<{ side: E2ESide; metered: MeteredModel; selectCodes: string[] }> => {
    const lines: string[] = [];
    const metered = ctx.makeMetered(ctx.model);
    const card = await ask(
      { library: project.library, contact: project.contact, model: metered, log: new AppLog((l) => lines.push(l)), maxPromptChars: project.maxPromptChars, docSelection: selectionOn ? { routing: project.routing } : null, classGate: ctx.classGate === true },
      question,
      q.stage,
    );
    const answer = [...metered.stats].reverse().find((s) => s.kind === "answer") ?? null;
    const records = parsedLines(lines);
    return { side: { card: card.kind, codes: records.map((r) => r.error), answer }, metered, selectCodes: records.filter((r) => r.step === "select_call").map((r) => r.error) };
  };
  const off = await side(false);
  rec.off = off.side;
  const on = await side(true);
  rec.on = on.side;
  rec.select_call = on.metered.stats.find((s) => s.kind === "select") ?? null;
  rec.select_codes = on.selectCodes; // 步驟是 select_call 的紀錄代號（失敗原因加 select_fallback）；成功時是空的
  const answerOn = on.side.answer;
  if (answerOn === null) {
    rec.incomplete = true; // 打開的那邊沒有任何回答 prompt：沒辦法知道實際放了哪些文件
    return rec;
  }
  rec.selected = answerOn.doc_ids;
  rec.via = rec.select_codes.includes("select_fallback") ? "fallback" : rec.candidates.length < 2 ? "skipped" : gated ? "no_class" : "selected";
  return finish(rec, project, question, byId);
}

// ---- 彙總 ----

export interface Summary {
  questions: { confirmed: number; effective: number; with_docs: number; with_docs_effective: number; empty: number; empty_effective: number; unconfirmed: number };
  records: number;
  incomplete: number;
  recall: Record<"in_prompt" | "selection_only", { n: number; strict: number; strict_eff: number | null; partial: number | null; precision: number | null }>;
  candidates_missing_qids: string[];
  select: { calls: number; ok: number; invalid: number; fallback: number; max_tokens: number; skipped: number; no_class?: number; other: Record<string, number> };
  docs_per_question: { mean: number | null; dist: string };
  at_cap: { qids: string[]; expected_ge_cap: string[]; miss: string[] };
  empty_expected: { runs: number; dist: string; by_doc: string };
  unspecified_class: { qids: string[]; scored_qids: string[]; classes_dist: string; classes_mean: number | null };
  prompt: { mean_selected: number | null; mean_all: number | null; ratio: number | null; tokens_on: number | null; tokens_off: number | null };
  cost: { tokens_on_median: number | null; tokens_on_max: number | null; tokens_off_median: number | null; tokens_off_max: number | null; ms_on_median: number | null; ms_on_max: number | null; ms_off_median: number | null; ms_off_max: number | null; usage_missing: number };
  e2e: { n: number; agree: number; transitions: string; match_off: number; match_on: number; verify_failed_off: number; verify_failed_on: number } | null;
}

function tokenSum(...stats: (CallStat | null)[]): { total: number; missing: boolean } {
  let total = 0;
  let missing = false;
  for (const s of stats) {
    if (s === null) continue;
    if (s.input === null && s.output === null && s.thought === null) missing = true;
    total += (s.input ?? 0) + (s.output ?? 0) + (s.thought ?? 0);
  }
  return { total, missing };
}

export function summarize(records: readonly SelRecord[], scored: readonly Question[], unconfirmed: number): Summary {
  const withDocs = scored.filter((q) => q.expected_docs.length > 0);
  const empty = scored.filter((q) => q.expected_docs.length === 0);
  const done = records.filter((r) => !r.incomplete && r.skipped === null);
  const withDocsRecs = done.filter((r) => r.expected.length > 0);

  const recallView = (recs: readonly SelRecord[]) => {
    const strict = recs.filter((r) => r.hit === "hit").length;
    // 有效題數：同一個 group 先在組內平均，再每組算一題
    const byGroup = new Map<string, number[]>();
    for (const r of recs) {
      const key = r.group ?? r.qid;
      byGroup.set(key, [...(byGroup.get(key) ?? []), r.hit === "hit" ? 1 : 0]);
    }
    const eff = mean([...byGroup.values()].map((v) => mean(v)!));
    const partial = mean(recs.map((r) => (r.expected.length - r.missing.length) / r.expected.length));
    const precision = mean(recs.map((r) => (r.selected.length === 0 ? 0 : r.selected.filter((d) => r.expected.includes(d)).length / r.selected.length)));
    return { n: recs.length, strict, strict_eff: eff, partial, precision };
  };

  const selectRecs = done.filter((r) => r.via !== null);
  const failedSelect = selectRecs.filter((r) => r.via === "fallback");
  const other: Record<string, number> = {};
  for (const r of failedSelect) {
    for (const c of r.select_codes) {
      if (c === "select_fallback" || c === "select_invalid" || c === "max_tokens") continue;
      other[c] = (other[c] ?? 0) + 1;
    }
  }
  const attempted = selectRecs.filter((r) => r.via !== "skipped" && r.via !== "no_class");
  const noClass = selectRecs.filter((r) => r.via === "no_class").length;
  const count = (code: string) => failedSelect.filter((r) => r.select_codes.includes(code)).length;

  const full = done.filter((r) => r.via === "selected" && r.selected.length === MAX_SELECTED_DOCS);
  const uniq = (rs: readonly SelRecord[]) => [...new Set(rs.map((r) => r.qid))];
  const emptyRecs = done.filter((r) => r.expected.length === 0);
  const byDoc = new Map<string, number>();
  for (const r of emptyRecs) for (const d of r.selected) byDoc.set(d, (byDoc.get(d) ?? 0) + 1);
  const unspec = records.filter((r) => r.unspecified_class);
  const unspecDone = done.filter((r) => r.unspecified_class && r.classes !== null);

  const e2eRecs = done.filter((r) => r.on !== null && r.off !== null);
  const sums = (side: "on" | "off") => e2eRecs.map((r) => (side === "on" ? tokenSum(r.select_call, r.on!.answer) : tokenSum(r.off!.answer)));
  const msOf = (side: "on" | "off") => e2eRecs.map((r) => (side === "on" ? (r.select_call?.ms ?? 0) + (r.on!.answer?.ms ?? 0) : (r.off!.answer?.ms ?? 0)));
  const num = (xs: readonly number[]) => (xs.length === 0 ? null : Math.max(...xs));
  const tOn = sums("on");
  const tOff = sums("off");
  const trans = new Map<string, number>();
  for (const r of e2eRecs) {
    const key = `${r.off!.card}>${r.on!.card}`;
    trans.set(key, (trans.get(key) ?? 0) + 1);
  }
  const meanChars = (key: "chars_selected" | "chars_all") => mean(done.flatMap((r) => (r[key] === null ? [] : [r[key]!])));
  const mSel = meanChars("chars_selected");
  const mAll = meanChars("chars_all");
  const tokenMean = (side: "on" | "off") => mean(e2eRecs.flatMap((r) => { const a = side === "on" ? r.on!.answer : r.off!.answer; return a?.input == null ? [] : [a.input]; }));

  return {
    questions: {
      confirmed: scored.length,
      effective: effectiveCount(scored),
      with_docs: withDocs.length,
      with_docs_effective: effectiveCount(withDocs),
      empty: empty.length,
      empty_effective: effectiveCount(empty),
      unconfirmed,
    },
    records: records.length,
    incomplete: records.filter((r) => r.incomplete).length,
    recall: { in_prompt: recallView(withDocsRecs), selection_only: recallView(withDocsRecs.filter((r) => r.via === "selected")) },
    candidates_missing_qids: uniq(withDocsRecs.filter((r) => r.expected.some((d) => !r.candidates.includes(d)))),
    select: {
      calls: attempted.length,
      ok: attempted.length - failedSelect.length,
      invalid: count("select_invalid"),
      fallback: count("select_fallback"),
      max_tokens: count("max_tokens"),
      skipped: selectRecs.length - attempted.length - noClass,
      ...(noClass > 0 ? { no_class: noClass } : {}),
      other,
    },
    docs_per_question: { mean: mean(selectRecs.map((r) => r.selected.length)), dist: dist(selectRecs.map((r) => r.selected.length)) },
    at_cap: { qids: uniq(full), expected_ge_cap: uniq(full.filter((r) => r.expected.length >= MAX_SELECTED_DOCS)), miss: uniq(full.filter((r) => r.hit === "miss" || r.hit === "partial")) },
    empty_expected: { runs: emptyRecs.length, dist: dist(emptyRecs.map((r) => r.selected.length)), by_doc: [...byDoc.entries()].sort().map(([d, n]) => `${d}:${n}`).join(",") || "-" },
    unspecified_class: {
      qids: [...new Set(unspec.map((r) => r.qid))],
      scored_qids: [...new Set(unspec.filter((r) => scored.some((q) => q.id === r.qid)).map((r) => r.qid))],
      classes_dist: dist(unspecDone.map((r) => r.classes!)),
      classes_mean: mean(unspecDone.map((r) => r.classes!)),
    },
    prompt: { mean_selected: mSel, mean_all: mAll, ratio: mSel === null || mAll === null || mAll === 0 ? null : mSel / mAll, tokens_on: tokenMean("on"), tokens_off: tokenMean("off") },
    cost: {
      tokens_on_median: median(tOn.map((s) => s.total)),
      tokens_on_max: num(tOn.map((s) => s.total)),
      tokens_off_median: median(tOff.map((s) => s.total)),
      tokens_off_max: num(tOff.map((s) => s.total)),
      ms_on_median: median(msOf("on")),
      ms_on_max: num(msOf("on")),
      ms_off_median: median(msOf("off")),
      ms_off_max: num(msOf("off")),
      usage_missing: [...tOn, ...tOff].filter((s) => s.missing).length,
    },
    e2e:
      e2eRecs.length === 0
        ? null
        : {
            n: e2eRecs.length,
            agree: e2eRecs.filter((r) => r.off!.card === r.on!.card).length,
            transitions: [...trans.entries()].sort().map(([k, n]) => `${k}:${n}`).join(","),
            match_off: e2eRecs.filter((r) => r.off!.card === EXPECTED_CARD[r.expected_status]).length,
            match_on: e2eRecs.filter((r) => r.on!.card === EXPECTED_CARD[r.expected_status]).length,
            verify_failed_off: e2eRecs.filter((r) => r.off!.codes.includes("verify_failed")).length,
            verify_failed_on: e2eRecs.filter((r) => r.on!.codes.includes("verify_failed")).length,
          },
  };
}

// ---- 逐行輸出 ----

export function formatRecord(r: SelRecord): string {
  if (r.skipped !== null) return line("逐題", { qid: r.qid, stage: r.stage, run: r.run, skipped: r.skipped });
  const fields: Record<string, unknown> = {
    qid: r.qid,
    stage: r.stage,
    run: r.run,
    via: r.via,
    selected: ids(r.selected),
    expected: ids(r.expected),
    hit: r.hit,
    missing: ids(r.missing),
    n_sel: r.selected.length,
    classes: r.classes,
    unspec: r.unspecified_class,
    codes: r.select_codes.length === 0 ? null : r.select_codes.join("+"),
  };
  if (r.off !== null && r.on !== null) {
    fields["off"] = r.off.card;
    fields["on"] = r.on.card;
  }
  return line("逐題", fields);
}

export function formatSummary(s: Summary): string[] {
  const out: string[] = [];
  const q = s.questions;
  out.push(line("題數", { confirmed: q.confirmed, effective: q.effective, with_docs: q.with_docs, with_docs_effective: q.with_docs_effective, empty_expected: q.empty, empty_effective: q.empty_effective, unconfirmed_not_scored: q.unconfirmed, records: s.records, incomplete: s.incomplete }));
  for (const view of ["in_prompt", "selection_only"] as const) {
    const r = s.recall[view];
    out.push(line("召回", { view, n: r.n, strict: `${r.strict}/${r.n}`, strict_rate: pct(r.strict, r.n), strict_effective: r.strict_eff === null ? null : `${(100 * r.strict_eff).toFixed(1)}%`, partial: r.partial === null ? null : `${(100 * r.partial).toFixed(1)}%`, precision: r.precision === null ? null : `${(100 * r.precision).toFixed(1)}%` }));
  }
  out.push(line("候選不含預期", { questions: s.candidates_missing_qids.length, qids: ids(s.candidates_missing_qids) }));
  const c = s.select;
  out.push(line("選文件", { calls: c.calls, ok: c.ok, success_rate: pct(c.ok, c.calls), select_invalid: c.invalid, select_fallback: c.fallback, max_tokens: c.max_tokens, skipped_single_candidate: c.skipped, ...(c.no_class === undefined ? {} : { skipped_no_class: c.no_class }), other: Object.keys(c.other).length === 0 ? null : Object.entries(c.other).sort().map(([k, n]) => `${k}:${n}`).join(",") }));
  out.push(line("份數", { mean: fix(s.docs_per_question.mean, 2), dist: s.docs_per_question.dist }));
  out.push(line("選滿上限", { questions: s.at_cap.qids.length, qids: ids(s.at_cap.qids), expected_ge_cap: ids(s.at_cap.expected_ge_cap), with_miss: ids(s.at_cap.miss) }));
  out.push(line("空預期", { runs: s.empty_expected.runs, selected_count_dist: s.empty_expected.dist, by_doc: s.empty_expected.by_doc }));
  const u = s.unspecified_class;
  out.push(line("未指定班別", { rule: "keyword", questions: u.qids.length, qids: ids(u.qids), scored_qids: ids(u.scored_qids), classes_dist: u.classes_dist, classes_mean: fix(u.classes_mean, 2) }));
  const p = s.prompt;
  out.push(line("prompt", { chars_selected_mean: fix(p.mean_selected, 0), chars_all_mean: fix(p.mean_all, 0), ratio: fix(p.ratio, 3), input_tokens_on_mean: fix(p.tokens_on, 0), input_tokens_off_mean: fix(p.tokens_off, 0) }));
  const k = s.cost;
  out.push(line("成本", { tokens_on_median: fix(k.tokens_on_median, 0), tokens_on_max: k.tokens_on_max, tokens_off_median: fix(k.tokens_off_median, 0), tokens_off_max: k.tokens_off_max, ms_on_median: fix(k.ms_on_median, 0), ms_on_max: k.ms_on_max, ms_off_median: fix(k.ms_off_median, 0), ms_off_max: k.ms_off_max, usage_missing: k.usage_missing }));
  if (s.e2e !== null) {
    const e = s.e2e;
    out.push(line("端到端", { n: e.n, agree: `${e.agree}/${e.n}`, off_to_on: e.transitions, match_expected_off: `${e.match_off}/${e.n}`, match_expected_on: `${e.match_on}/${e.n}`, verify_failed_off: e.verify_failed_off, verify_failed_on: e.verify_failed_on }));
  }
  return out;
}

// ---- 執行 ----

export interface SelectionDeps extends SelectionReader {
  argv: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
  send: Send;
  /** 寫到 worker/.live-samples/<rel>（rel 已限制為 clean/*.json）。 */
  write: (rel: string, text: string) => void;
  out: (text: string) => void;
  sleep: (ms: number) => Promise<void>;
  nowMs: () => number;
  /** 讀 --holdout 指定的檔案（路徑檢查在入口檔）。只有給了 --holdout 才會呼叫；失敗只回固定代號。 */
  readHoldout?: (file: string) => HoldoutRead;
  /** 測試用：直接給模型客戶端。正式執行不傳。 */
  makeModel?: (apiKey: string, model: string) => ModelClient;
}

export type ExitCode = 0 | 1 | 2;

export type HoldoutRead = { ok: true; text: string } | { ok: false; code: "not_absolute" | "inside_repo" | "unreadable" };

export async function runSelection(deps: SelectionDeps): Promise<ExitCode> {
  const out = (l: string) => deps.out(l + "\n");
  const parsed = parseSelectionArgs(deps.argv);
  if (!parsed.ok) {
    out(line("用法", { reason: parsed.reason }));
    return 2;
  }
  const o = parsed.options;
  let holdoutText: string | undefined;
  if (o.holdout !== undefined) {
    const loaded: HoldoutRead = deps.readHoldout?.(o.holdout) ?? { ok: false, code: "unreadable" };
    if (!loaded.ok) {
      out(line("失敗", { reason: `holdout:${loaded.code}` }));
      return 1;
    }
    holdoutText = loaded.text;
  }
  const project = loadSelectionProject(deps, holdoutText);
  if ("error" in project) {
    for (const p of project.problems ?? []) out(line("題庫問題", { qid: p.qid, code: p.code }));
    out(line("失敗", { reason: project.error }));
    return 1;
  }
  const picked = pickScored(project.questions, o.only);
  if ("error" in picked) {
    out(line("用法", { reason: picked.error }));
    return 2;
  }
  const { scored, unconfirmed } = picked;
  const withDocs = scored.filter((q) => q.expected_docs.length > 0);
  const empty = scored.filter((q) => q.expected_docs.length === 0);

  // 計畫（乾跑也會印）：題數、呼叫次數、對額度的影響
  const modes: Mode[] = o.mode === null ? ["select-only", "e2e"] : [o.mode];
  const calls = (m: Mode) => plannedCalls(m, scored, project.library, project.maxPromptChars, o.repeat, o.classGate === true);
  const estMinutes = (n: number) => Math.ceil((Math.max(0, n - 1) * o.gapSec) / 60);
  out(line("題數", { confirmed: scored.length, effective: effectiveCount(scored), with_docs: withDocs.length, with_docs_effective: effectiveCount(withDocs), empty_expected: empty.length, empty_effective: effectiveCount(empty), unconfirmed_not_scored: unconfirmed }));
  for (const m of modes) {
    const n = calls(m);
    out(line("計畫", { mode: m, questions: scored.length, repeat: o.repeat, calls: n, max_calls: o.maxCalls, gap_sec: o.gapSec, est_minutes: estMinutes(n), daily_quota_share: pct(n, 500), yes: o.yes }));
  }
  // 暫定的「沒指定班別」名單：讓人核對規則有沒有抓錯（全部調整用題目，不限已確認）
  const unspec = project.questions.filter(isUnspecifiedQuestion);
  out(line("未指定班別名單", { rule: "keyword", questions: unspec.length, qids: ids(unspec.map((q) => q.id)), scored_qids: ids(unspec.filter((q) => q.confirmed).map((q) => q.id)), forced_ids: ids(project.questions.filter((q) => q.split !== "holdout" && FORCED_UNSPECIFIED.has(q.id)).map((q) => q.id)) }));

  // --class-gate：正式流程的班別判斷怎麼分（全部題目，只印題號與分類）
  if (o.classGate) {
    const named = project.questions.filter((q) => namesClass(q.question));
    const rest = project.questions.filter((q) => !namesClass(q.question));
    out(line("班別判斷名單", { named: named.length, named_qids: ids(named.map((q) => q.id)), not_named: rest.length, not_named_qids: ids(rest.map((q) => q.id)) }));
  }

  if (scored.length === 0) {
    out(line("用法", { reason: "no_confirmed_questions" }));
    return 0;
  }
  if (!o.yes) {
    const over = modes.filter((m) => calls(m) > o.maxCalls && !o.maxCallsExplicit);
    for (const m of over) out(line("用法", { reason: "over_max_calls", mode: m, hint: "need_explicit_max_calls" }));
    out(line("用法", { reason: "need_yes" }));
    return 0;
  }
  if (o.mode === null) {
    out(line("用法", { reason: "need_mode" }));
    return 2;
  }
  const planned = calls(o.mode);
  if (planned === 0) {
    out(line("用法", { reason: "no_calls_needed" }));
    return 0;
  }
  if (planned > HARD_MAX_CALLS) {
    out(line("用法", { reason: "over_hard_limit" }));
    return 2;
  }
  if (planned > o.maxCalls) {
    out(line("用法", { reason: o.maxCallsExplicit ? "max_calls_too_small" : "over_max_calls" }));
    return 2;
  }

  // 金鑰與模型（只交給 createGeminiModel；不印、不寫）
  const apiKey = deps.env["GEMINI_API_KEY"];
  if (!validApiKey(apiKey)) {
    out(line("失敗", { reason: "no_key" }));
    return 1;
  }
  const configured = (deps.env["GEMINI_MODEL"] ?? "").trim();
  const modelName = configured === "" ? DEFAULT_MODEL : configured;
  if (!validModelName(modelName)) {
    out(line("失敗", { reason: "bad_model" }));
    return 1;
  }
  const model = deps.makeModel ? deps.makeModel(apiKey, modelName) : createGeminiModel({ apiKey, model: modelName, send: deps.send });

  const budget: Budget = { max: o.maxCalls, sent: 0, hit: false };
  const ctx: SelectionContext = {
    project,
    model,
    mode: o.mode,
    budget,
    classGate: o.classGate === true,
    makeMetered: (inner) => new MeteredModel(inner, budget, o.gapSec * 1000, deps.sleep, deps.nowMs),
  };

  const records: SelRecord[] = [];
  let stopped: string | null = null;
  let timeouts = 0;
  let invalid = 0;
  outer: for (const q of scored) {
    for (let run = 1; run <= o.repeat; run++) {
      const rec = await measureOne(q, run, ctx);
      if (budget.hit) {
        stopped = "max_calls_reached"; // 總次數用完：這一筆沒有真的送出，不計入
        break outer;
      }
      records.push(rec);
      out(formatRecord(rec));
      const codes = [...rec.select_codes, ...(rec.off?.codes ?? []), ...(rec.on?.codes ?? [])];
      const stop = codes.find((c) => STOP_CODES.has(c));
      if (stop !== undefined) {
        stopped = stop;
        break outer;
      }
      timeouts = codes.includes("timeout") ? timeouts + 1 : 0;
      if (timeouts >= MAX_CONSECUTIVE_TIMEOUTS) {
        stopped = "three_timeouts";
        break outer;
      }
      invalid = rec.select_codes.includes("select_invalid") ? invalid + 1 : 0;
      if (invalid >= MAX_CONSECUTIVE_INVALID) {
        stopped = "five_select_invalid";
        break outer;
      }
    }
  }
  if (stopped !== null) out(line("失敗", { reason: stopped, stopped: true }));

  const summary = summarize(records, scored, unconfirmed);
  for (const l of formatSummary(summary)) out(l);
  // holdout：結果含每題的 expected_docs（標準答案），所以完全不寫檔
  if (o.holdout === undefined) deps.write(RESULT_FILE, JSON.stringify({ format: 1, meta: { mode: o.mode, ...(o.classGate ? { class_gate: true } : {}), repeat: o.repeat, gap_sec: o.gapSec, max_calls: o.maxCalls, calls_sent: budget.sent, stopped }, summary, records }, null, 2));
  out(line("完成", { records: records.length, calls_sent: budget.sent, stopped }));
  return 0;
}
