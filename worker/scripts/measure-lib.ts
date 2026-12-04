// 量測模型輸出的實際長度（本機手動工具的邏輯；沒有網路、檔案、環境變數、console，全部由外面傳進來）。
//
// 目的：給 MAX_ANSWER_CHARS（目前 800）與 MAX_ITEM_CHARS（200）的調整提供依據。這裡只「量」，不改任何規則。
// 流程和正式問答一樣：選文件 → buildPrompt → 真的模型 → parseModelResponse → verify → sanitizeTerms → checkContent；
// 所以量到的是學生實際會遇到的回答。
//
// 輸出只有數字與固定代號：題號、階段名稱（只接受 data/stages.json 裡的名稱）、狀態代號、字數、被擋的欄位名稱。
// 題目文字、回答、引文、文件內容都不會出現在任何輸出或檔案裡。字數一律用 pyLen（和 checkContent 同一種算法）。

import { contactBlock } from "../src/cards";
import { MAX_ANSWER_CHARS, MAX_ITEM_CHARS, checkContent } from "../src/content-limits";
import { parseContactText } from "../src/contact";
import { InputError, validateInput } from "../src/ask";
import { MIN_QUOTE_CHARS } from "../src/env";
import {
  DEFAULT_MODEL,
  type Send,
  createGeminiModel,
  validApiKey,
  validModelName,
} from "../src/gemini-client";
import type { ModelClient } from "../src/model";
import { SYSTEM_PROMPT, buildPrompt } from "../src/prompt";
import { pyLen } from "../src/pystr";
import { type ModelResponse, SchemaError, parseModelResponse } from "../src/schema";
import { type Library, selectDocuments, selectionById } from "../src/selector";
import { parseStagesText } from "../src/stages";
import { sanitizeTerms, verify } from "../src/verify";
import { type RawFile, assembleLibrary } from "./library";
import { type LiveIO, makeSafeWrite } from "./live-lib";
import { parseMaxPromptChars } from "./build-library";

// ---- 常數 ----

export const MAX_REPEAT = 5;
export const MAX_QUESTION_CHARS = 500;
export const DEFAULT_GAP_SEC = 25;
export const MIN_GAP_SEC = 5;
export const MAX_GAP_SEC = 600;
/** 題目表裡階段是「（不限）」的題目，量測時要指定的階段（使用者決定）。 */
export const ANY_STAGE_DEFAULTS: Readonly<Record<number, string>> = { 10: "離校", 11: "口試後" };
const NO_STAGE_CELL = "（不選階段）";
const ANY_STAGE_CELL = "（不限）";
export const RESULT_FILE = "clean/measure-output.json";

// ---- 題目表 ----

export interface TableQuestion {
  no: number;
  stageCell: string;
  question: string;
}

export class TableError extends Error {}

/** 解析 docs/real-library-checks.md 的題目表：只取題號、階段、題目三欄。 */
export function parseQuestionTable(markdown: string): TableQuestion[] {
  const rows: TableQuestion[] = [];
  for (const line of markdown.replace(/\r\n/g, "\n").split("\n")) {
    const m = /^\|\s*(\d{1,3})\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|/.exec(line);
    if (m === null) continue;
    rows.push({ no: Number(m[1]), stageCell: m[2]!, question: m[3]! });
  }
  if (rows.length === 0) throw new TableError("table_empty");
  rows.forEach((r, i) => {
    if (r.no !== i + 1) throw new TableError("table_numbers");
    if (r.question === "" || r.stageCell === "") throw new TableError("table_cell_empty");
  });
  return rows;
}

export interface PlannedQuestion {
  /** 題號（自訂題是 null）。 */
  no: number | null;
  stage: string;
  /** 階段是依「（不限）」的預設指定的。 */
  stageDefaulted: boolean;
  question: string;
}

/** 把題目表變成要送的題目：不選階段的題目不送（畫面就擋下，不會呼叫模型）；「（不限）」用預設階段。 */
export function planFromTable(rows: readonly TableQuestion[], stageNames: readonly string[]): PlannedQuestion[] {
  const planned: PlannedQuestion[] = [];
  for (const r of rows) {
    if (r.stageCell === NO_STAGE_CELL) continue;
    let stage = r.stageCell;
    let stageDefaulted = false;
    if (stage === ANY_STAGE_CELL) {
      const d = ANY_STAGE_DEFAULTS[r.no];
      if (d === undefined) throw new TableError("any_stage_without_default");
      stage = d;
      stageDefaulted = true;
    }
    if (!stageNames.includes(stage)) throw new TableError("unknown_stage");
    planned.push({ no: r.no, stage, stageDefaulted, question: r.question });
  }
  return planned;
}

// ---- 參數 ----

export interface MeasureOptions {
  yes: boolean;
  only: number[] | null;
  gapSec: number;
  repeat: number;
  /** 自訂題（和 stage 一起出現）。 */
  question: string | null;
  stage: string | null;
}

export type ParsedArgs = { ok: true; options: MeasureOptions } | { ok: false; reason: string };

/** 不認得、缺值、超出範圍都回 { ok: false, reason: 固定代號 }；reason 不含使用者輸入的內容。 */
export function parseMeasureArgs(argv: readonly string[]): ParsedArgs {
  const options: MeasureOptions = { yes: false, only: null, gapSec: DEFAULT_GAP_SEC, repeat: 1, question: null, stage: null };
  const intOf = (text: string | undefined): number | null => (text !== undefined && /^\d{1,6}$/.test(text) ? Number(text) : null);
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    if (flag === "--yes") {
      options.yes = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined) return { ok: false, reason: "missing_value" };
    i++;
    if (flag === "--only") {
      const nums = value.split(",").map((x) => intOf(x.trim()));
      if (nums.some((n) => n === null || n < 1)) return { ok: false, reason: "only_format" };
      options.only = [...new Set(nums as number[])].sort((a, b) => a - b);
    } else if (flag === "--gap") {
      const n = intOf(value);
      if (n === null || n < MIN_GAP_SEC || n > MAX_GAP_SEC) return { ok: false, reason: "gap_range" };
      options.gapSec = n;
    } else if (flag === "--repeat") {
      const n = intOf(value);
      if (n === null || n < 1 || n > MAX_REPEAT) return { ok: false, reason: "repeat_range" };
      options.repeat = n;
    } else if (flag === "--question") {
      options.question = value;
    } else if (flag === "--stage") {
      options.stage = value;
    } else {
      return { ok: false, reason: "unknown_flag" };
    }
  }
  if ((options.question === null) !== (options.stage === null)) return { ok: false, reason: "question_needs_stage" };
  if (options.question !== null && options.only !== null) return { ok: false, reason: "question_with_only" };
  return { ok: true, options };
}

// ---- 量測 ----

export interface Measure {
  answer: number;
  next_steps: number;
  forms: number;
  deadlines: number;
  contacts: number;
  term: number;
  citations: number;
}

export const FIELD_NAMES = ["answer", "next_steps", "forms", "deadlines", "contacts", "term", "citations"] as const;
type Field = (typeof FIELD_NAMES)[number];

const longest = (texts: readonly string[]): number => texts.reduce((m, t) => Math.max(m, pyLen(t)), 0);

/** 量一則回答：answer 字數、四類項目各自最長一項、deadlines 的 term（最長）、引文數量。和 checkContent 看的欄位相同。 */
export function measureResponse(response: ModelResponse): Measure {
  return {
    answer: pyLen(response.answer),
    next_steps: longest(response.next_steps.map((x) => x.text)),
    forms: longest(response.forms.map((x) => x.text)),
    deadlines: longest(response.deadlines.map((x) => x.text)),
    contacts: longest(response.contacts.map((x) => x.text)),
    term: longest(response.deadlines.flatMap((d) => (d.term === null ? [] : [d.term]))),
    citations: response.citations.length,
  };
}

/** 套用目前上限（answer 800、項目 200）會被擋的欄位名稱（空陣列 = 不會被擋）。邊界：剛好等於上限通過，多 1 字被擋。 */
export function blockedFields(m: Measure): Field[] {
  const out: Field[] = [];
  if (m.answer > MAX_ANSWER_CHARS) out.push("answer");
  for (const f of ["next_steps", "forms", "deadlines", "contacts", "term"] as const) {
    if (m[f] > MAX_ITEM_CHARS) out.push(f);
  }
  return out;
}

export function median(nums: readonly number[]): number | null {
  if (nums.length === 0) return null;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export interface Row {
  /** 題號；自訂題是 null。 */
  no: number | null;
  run: number;
  stage: string;
  stageDefaulted: boolean;
  /** 固定代號：answered、not_in_documents、out_of_scope、verify_failed、bad_format、API 錯誤代號… */
  status: string;
  /** verify 失敗的固定代號（沒失敗是 null）。 */
  reason: string | null;
  measure: Measure | null;
  blocked: Field[];
  /** 驗證通過後，正式的 checkContent 回傳的代號（null = 通過或沒有執行）。 */
  realCheck: string | null;
}

export interface Summary {
  columns: { field: Field; max: number; median: number; n: number }[];
  /** 有量到的列數與會被擋的列。 */
  measured: number;
  blockedRows: { no: number | null; run: number; fields: Field[] }[];
}

export function summarize(rows: readonly Row[]): Summary {
  const measured = rows.filter((r) => r.measure !== null);
  const columns = FIELD_NAMES.map((field) => {
    const values = measured.map((r) => r.measure![field]);
    return { field, max: values.length === 0 ? 0 : Math.max(...values), median: median(values) ?? 0, n: values.length };
  });
  const blockedRows = measured.filter((r) => r.blocked.length > 0).map((r) => ({ no: r.no, run: r.run, fields: r.blocked }));
  return { columns, measured: measured.length, blockedRows };
}

// ---- 輸出：只有數字與固定代號 ----

const SAFE_TOKEN = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

function safeValue(value: unknown, stageNames: readonly string[]): string {
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "hidden";
  if (typeof value === "boolean") return String(value);
  if (value === null || value === undefined) return "-";
  if (typeof value !== "string") return "hidden";
  if (stageNames.includes(value)) return value; // 階段名稱：只接受 data/stages.json 裡的名稱
  return SAFE_TOKEN.test(value) && !/aiza/i.test(value) ? value : "hidden";
}

const LABELS = ["計畫", "量測", "彙總", "超限", "失敗", "用法", "完成"] as const;
type Label = (typeof LABELS)[number];

export function formatLine(label: Label, fields: Record<string, unknown>, stageNames: readonly string[]): string {
  const pairs = Object.entries(fields).map(([k, v]) => `${k}=${safeValue(v, stageNames)}`);
  return `[${label}] ${pairs.join(" ")}`.trimEnd() + "\n";
}

export function formatRow(row: Row, stageNames: readonly string[]): string {
  const m = row.measure;
  return formatLine(
    "量測",
    {
      no: row.no ?? "custom",
      run: row.run,
      stage: row.stage,
      stage_default: row.stageDefaulted,
      status: row.status,
      reason: row.reason,
      answer: m?.answer ?? null,
      next_steps: m?.next_steps ?? null,
      forms: m?.forms ?? null,
      deadlines: m?.deadlines ?? null,
      contacts: m?.contacts ?? null,
      term: m?.term ?? null,
      citations: m?.citations ?? null,
      over_limit: row.blocked.length > 0 ? row.blocked.join("+") : m === null ? null : "none",
      real_check: row.realCheck,
    },
    stageNames,
  );
}

export function formatSummary(rows: readonly Row[], stageNames: readonly string[]): string {
  const s = summarize(rows);
  let text = formatLine("彙總", { rows: rows.length, measured: s.measured, max_answer: MAX_ANSWER_CHARS, max_item: MAX_ITEM_CHARS }, stageNames);
  for (const c of s.columns) text += formatLine("彙總", { field: c.field, max: c.max, median: c.median, n: c.n }, stageNames);
  if (s.blockedRows.length === 0) text += formatLine("超限", { rows: "none" }, stageNames);
  for (const b of s.blockedRows) text += formatLine("超限", { no: b.no ?? "custom", run: b.run, fields: b.fields.join("+") }, stageNames);
  return text;
}

// ---- 執行 ----

export interface MeasureDeps {
  argv: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
  /** 讀專案檔案（相對路徑：docs/real-library-checks.md、data/stages.json、data/contact.json、config.toml）；不存在回 null。 */
  readProjectText(rel: string): string | null;
  /** 真的 library/ 的檔案（assembleLibrary 的輸入）。 */
  readLibrary(): RawFile[];
  io: LiveIO;
  send: Send;
  out: (text: string) => void;
  sleep: (ms: number) => Promise<void>;
  /** 測試用：直接給模型客戶端（不經過 createGeminiModel）。正式執行不傳。 */
  makeModel?: (apiKey: string, model: string) => ModelClient;
}

export type ExitCode = 0 | 1 | 2;

/** 立刻停止的代號：金鑰、額度，以及「每一題都會一樣失敗」的設定類錯誤（前提條件不符、找不到模型、請求被拒）。 */
const STOP_CODES = new Set(["api_auth", "api_rate_limited", "api_quota_exceeded", "api_failed_precondition", "api_not_found", "api_invalid_argument"]);

export async function runMeasure(deps: MeasureDeps): Promise<ExitCode> {
  const { out } = deps;
  const stagesText = deps.readProjectText("data/stages.json");
  const stages = parseStagesText(stagesText);
  const names = stages.names;
  const fail = (reason: string, code: ExitCode = 1): ExitCode => {
    out(formatLine("失敗", { reason }, names));
    return code;
  };

  const parsed = parseMeasureArgs(deps.argv);
  if (!parsed.ok) {
    out(formatLine("用法", { reason: parsed.reason }, names));
    return 2;
  }
  const options = parsed.options;
  if (names.length === 0) return fail("no_stages");

  // 要送的題目
  let planned: PlannedQuestion[];
  if (options.question !== null) {
    const stage = options.stage!;
    try {
      const checked = validateInput({ question: options.question, stage }, MAX_QUESTION_CHARS, names);
      planned = [{ no: null, stage: checked.stage!, stageDefaulted: false, question: checked.question }];
    } catch (e) {
      if (e instanceof InputError) return fail(e.code, 2);
      throw e;
    }
  } else {
    const table = deps.readProjectText("docs/real-library-checks.md");
    if (table === null) return fail("table_missing");
    try {
      planned = planFromTable(parseQuestionTable(table), names);
    } catch (e) {
      if (e instanceof TableError) return fail(e.message);
      throw e;
    }
    if (options.only !== null) {
      const known = new Set(planned.map((p) => p.no));
      if (options.only.some((n) => !known.has(n))) return fail("only_unknown_number", 2);
      planned = planned.filter((p) => options.only!.includes(p.no!));
    }
  }

  const total = planned.length * options.repeat;
  const estMinutes = Math.ceil((Math.max(0, total - 1) * options.gapSec) / 60);
  out(formatLine("計畫", { questions: planned.length, repeat: options.repeat, requests: total, gap_sec: options.gapSec, est_minutes: estMinutes, yes: options.yes }, names));
  if (!options.yes) {
    out(formatLine("用法", { reason: "need_yes" }, names));
    return 0;
  }

  // 金鑰與模型（只交給 createGeminiModel；不印、不寫）
  const apiKey = deps.env["GEMINI_API_KEY"];
  if (!validApiKey(apiKey)) return fail("no_key");
  const configured = (deps.env["GEMINI_MODEL"] ?? "").trim();
  const modelName = configured === "" ? DEFAULT_MODEL : configured;
  if (!validModelName(modelName)) return fail("bad_model");
  const model = deps.makeModel ? deps.makeModel(apiKey, modelName) : createGeminiModel({ apiKey, model: modelName, send: deps.send });

  // 真的文件庫與設定
  const assembled = assembleLibrary(deps.readLibrary());
  if (assembled.problems.length > 0) return fail("library_problem");
  const library: Library = assembled.library;
  let maxPrompt: number;
  try {
    maxPrompt = parseMaxPromptChars(deps.readProjectText("config.toml"));
  } catch {
    return fail("config_problem");
  }
  const contactLines = contactBlock(parseContactText(deps.readProjectText("data/contact.json")).contact)?.lines ?? [];
  const safeWrite = makeSafeWrite(deps.io, apiKey);

  const rows: Row[] = [];
  let first = true;
  let timeouts = 0;
  outer: for (const q of planned) {
    for (let run = 1; run <= options.repeat; run++) {
      if (!first) await deps.sleep(options.gapSec * 1000);
      first = false;
      const row = await measureOne(q, run, library, maxPrompt, contactLines, model);
      rows.push(row);
      out(formatRow(row, names));
      if (STOP_CODES.has(row.status)) {
        out(formatLine("失敗", { reason: row.status, stopped: true }, names));
        break outer;
      }
      timeouts = row.status === "timeout" ? timeouts + 1 : 0;
      if (timeouts >= 3) {
        out(formatLine("失敗", { reason: "three_timeouts", stopped: true }, names));
        break outer;
      }
    }
  }

  out(formatSummary(rows, names));
  safeWrite(
    RESULT_FILE,
    JSON.stringify(
      rows.map((r) => ({ no: r.no, run: r.run, stage: r.stage, status: r.status, reason: r.reason, ...(r.measure ?? {}), over_limit: r.blocked, real_check: r.realCheck })),
      null,
      2,
    ),
  );
  out(formatLine("完成", { rows: rows.length }, names));
  return 0;
}

async function measureOne(
  q: PlannedQuestion,
  run: number,
  library: Library,
  maxPrompt: number,
  contactLines: readonly string[],
  model: ModelClient,
): Promise<Row> {
  const base = { no: q.no, run, stage: q.stage, stageDefaulted: q.stageDefaulted, reason: null, measure: null, blocked: [] as Field[], realCheck: null };
  const selection = selectDocuments(library, q.stage, maxPrompt);
  if (selection.status !== "ok") return { ...base, status: `selection_${selection.status}` };

  const outcome = await model.call({ system_prompt: SYSTEM_PROMPT, prompt: buildPrompt(q.question, q.stage, selection.docs) });
  if (outcome.kind === "error") return { ...base, status: outcome.code };
  if (outcome.kind !== "ok") return { ...base, status: `model_${outcome.kind}` };

  let response: ModelResponse;
  try {
    response = parseModelResponse(outcome.text);
  } catch (e) {
    if (e instanceof SchemaError) return { ...base, status: "bad_format" };
    throw e;
  }

  const docs = selectionById(selection);
  const verified = verify(response, docs, MIN_QUOTE_CHARS);
  const answered = response.status === "answered";
  let status: string = verified.ok ? response.status : "verify_failed";
  const reason = verified.ok ? null : verified.reason;
  if (!answered) return { ...base, status, reason };

  // 驗證通過時，照正式流程處理 term、再跑真的 checkContent；驗證失敗也量長度（回應已經解析成功）
  let measured = response;
  let realCheck: string | null = null;
  if (verified.ok) {
    measured = sanitizeTerms(response, docs).response;
    realCheck = checkContent(measured, docs, contactLines);
  }
  const measure = measureResponse(measured);
  status = verified.ok ? "answered" : "verify_failed";
  return { ...base, status, reason, measure, blocked: blockedFields(measure), realCheck };
}
