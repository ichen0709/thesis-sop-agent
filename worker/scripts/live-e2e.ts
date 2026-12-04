// 階段 5 第 4、5 步：用假文件庫跑題目集，量穩定度。
//
// 和 live-lib.ts 一樣，這個檔案沒有網路、環境變數、檔案系統、console；時鐘、等待、送出請求、讀寫檔都由外面傳進來，
// 所以離線測試用假的 send、假的時鐘與立刻返回的等待函式就能完整重現，不會真的等待。
//
// 走的是正式的問答流程（ask() 加真的 createGeminiModel），所以量到的是學生實際會看到的卡片。
//
// 安全做法：
// - 每次執行前一律先印計畫（預計請求數、今天累計、離上限還剩多少）；沒加 --yes 只印計畫。
// - 單日硬上限 200 次；兩次請求的起點至少間隔 10 秒（3.6 Flash 是 20 秒）；
//   遇到 429、金鑰錯誤就停止；連續 3 次網路錯誤或逾時也停止。
// - 進度存在 clean/e2e-ledger.json，下次執行自動跳過已完成的題目（可續跑）。
// - 輸出只印題目代號、列舉值與數字，不印題目文字與回答；原始回應只存 raw/，失敗題目的去識別回應存 clean/。

import { z } from "zod";
import { AppLog } from "../src/applog";
import { MIN_QUOTE_CHARS } from "../src/env";
import { ask } from "../src/ask";
import { REQUEST_TIMEOUT_MS, type Send, createGeminiModel } from "../src/gemini-client";
import type { ModelClient, ModelOutcome } from "../src/model";
import { parseModelResponse } from "../src/schema";
import { SYSTEM_PROMPT } from "../src/prompt";
import { type Library, selectDocuments, selectionById } from "../src/selector";
import { verify } from "../src/verify";
import { assembleLibrary } from "./library";
import type { LiveDeps, Reporter } from "./live-lib";
import { COMPARE_IDS, OFFLINE_QUESTIONS, ONLINE_QUESTIONS, type Question, SMOKE_IDS, questionById } from "./live-questions";

// ---- 常數 ----

export const DAILY_HARD_LIMIT = 200;
export const DEFAULT_MAX_PER_RUN = 50;
export const MAX_PER_RUN_CEILING = 100;
const CONSECUTIVE_ERROR_LIMIT = 3;
const CONSECUTIVE_503_LIMIT = 3;
const DETAIL_FILE_LIMIT = 40;
const FLASH_LITE = "gemini-3.5-flash-lite";
const FLASH_36 = "gemini-3.6-flash";

/**
 * 規則文字的短雜湊（FNV-1a 32 位元，取 UTF-16 碼元），格式 p 加 8 位十六進位。只用來偵測「同一輪裡提示詞變了」，不是安全用途。
 * 開頭固定是 p：輸出白名單的代號必須以英文字母開頭。
 */
export function promptTagOf(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `p${h.toString(16).padStart(8, "0")}`;
}

/** 目前的規則文字。 */
export const CURRENT_PROMPT_TAG = promptTagOf(SYSTEM_PROMPT);

/**
 * 修改提示詞之前（基準線）的規則文字的雜湊。舊的進度檔沒有 prompt_tag 欄位，那些紀錄都是用修改前的提示詞跑的，
 * 讀進來時視為這個值。測試用 tests/fixtures/system_prompt_baseline.txt 確認這個常數沒有寫錯。
 */
export const BASELINE_PROMPT_TAG = "pb3135f60";

/** 門檻（先前定案）：schema 99% 以上、出處驗證 90% 以上、incomplete 為 0。 */
export const THRESHOLDS = { schema_pct: 99, verify_pct: 90, incomplete: 0 } as const;

/** 這些錯誤代號代表「不是題目本身的問題」：不算完成，下次會重跑。 */
// 原本的 api_error 拆成更細的代號（api_failed_precondition 到 api_interaction_failed）；這些代號在兩個集合裡的處理和原本的 api_error 完全相同，
// 行為不變（不新增停止代號，進度檔的 STOP_REASONS 不變）。api_error 仍保留：舊進度檔裡有它，現在也代表「其他 4xx」。
const SPLIT_API_ERROR_CODES = [
  "api_failed_precondition",
  "api_invalid_argument",
  "api_not_found",
  "api_server_error",
  "api_network",
  "api_redirect",
  "api_response_too_large",
  "api_interaction_failed",
] as const;
const INFRA_CODES = new Set(["api_rate_limited", "api_quota_exceeded", "api_auth", "timeout", "api_error", "api_overloaded", ...SPLIT_API_ERROR_CODES]); // 舊進度檔裡 503 的 outcome 是 api_error，所以兩個都要認得
/** 立刻停止的代號。 */
const STOP_CODES = new Set(["api_rate_limited", "api_quota_exceeded", "api_auth"]);
/** 算「網路類」的代號（連續 3 次就停止）。HTTP 503 另外計算（連續 3 次也停止）。 */
const NETWORK_CODES = new Set(["timeout", "api_error", ...SPLIT_API_ERROR_CODES]);

/** Google 錯誤本文的 error.code：轉小寫、只取最後一段，而且只收 ^[a-z_]+$；其他一律回 null（不記錄原始文字）。 */
export function googleCodeOf(text: string): string | null {
  try {
    const code = ((JSON.parse(text) as { error?: { code?: unknown } } | null)?.error?.code) as unknown;
    if (typeof code !== "string") return null;
    const last = code.trim().toLowerCase().split(/[./:]/).pop() ?? "";
    return /^[a-z_]{1,40}$/.test(last) ? last : null;
  } catch {
    return null;
  }
}

// ---- 型別 ----

export interface Clock {
  /** 現在的毫秒時間（只用來算間隔與延遲）。 */
  now(): number;
  /** 本機日期 YYYY-MM-DD（用來算「今天」的累計）。 */
  today(): string;
  /** 某個時間（毫秒）的本機小時 0 到 23（用來統計 503 依小時的分布）。 */
  hour(ms: number): number;
}

export interface E2EExtras {
  clock: Clock;
  /** 等待函式；測試傳入立刻返回的版本。沒給時由呼叫端用注入的計時器做一個。 */
  wait?: (ms: number) => Promise<void>;
  /** 這次執行最多送幾題。 */
  max: number;
  /** 覆寫模型名稱（--model）。 */
  model?: string;
  set: "main" | "compare";
  pass: number;
  /** 遇到 HTTP 503 時最多再重送幾次（0 到 2，預設 0 = 不重試）。只存在於實測腳本，正式 Worker 不重試。 */
  retry503: number;
  /** 重送前等幾秒（10 到 120，預設 30）。 */
  retryWaitSeconds: number;
  /** 只跑這些題目（依這個順序）；沒給就依題目集的順序。 */
  only?: readonly string[];
  /** 只跑這些類別（A 答案卡、B 查不到、C 範圍外）的題目，依題目集的順序；不能和 only 一起用。 */
  categories?: readonly ("A" | "B" | "C")[];
  /** 今天在這個腳本以外已經用掉的請求數（例如步驟 1 到 3），由使用者用 --already-used 告知。 */
  alreadyUsed: number;
}

export interface E2ETools {
  readLimited(response: Response, limit: number): Promise<string>;
  discardBody(response: Response | undefined): void;
  deidentify(value: unknown, key?: string, secret?: string, options?: { keepMessages?: boolean }): unknown;
  safeWrite(rel: string, text: string): void;
}

export interface E2EContext {
  deps: LiveDeps;
  extras: E2EExtras;
  reporter: Reporter;
  apiKey: string | undefined;
  model: string;
  tools: E2ETools;
  wait: (ms: number) => Promise<void>;
}

export const VERIFY_REASONS = ["empty_answer", "no_citation", "unknown_doc", "version_mismatch", "quote_not_found", "item_without_cite", "cite_out_of_range"] as const;

export const attemptOf = (e: { attempt?: number }): number => e.attempt ?? 1;

const EntrySchema = z.object({
  id: z.string(),
  model: z.string(),
  set: z.enum(["main", "compare"]),
  pass: z.number().int(),
  date: z.string(),
  at: z.number(),
  offline: z.boolean(),
  final: z.boolean(),
  outcome: z.string(),
  model_status: z.string().nullable(),
  schema_ok: z.boolean(),
  verify_ok: z.boolean().nullable(),
  card: z.string(),
  log: z.array(z.string()),
  match: z.boolean(),
  forbid_hit: z.boolean(),
  input: z.number().nullable(),
  output: z.number().nullable(),
  thought: z.number().nullable(),
  ms: z.number().nullable(),
  http: z.number().nullable(),
  /** 第幾次嘗試（1 = 第一次；遇到 503 重送才會是 2、3）。舊的進度檔沒有這個欄位，視為 1。 */
  attempt: z.number().int().optional(),
  /** 出處驗證失敗的固定代號（verify.ts 的 reason）；通過或不是答案卡時是 null。舊的進度檔沒有這個欄位。 */
  verify_reason: z.enum(VERIFY_REASONS).nullable().optional(),
  /** 這次請求用的規則文字的短雜湊。舊的進度檔沒有這個欄位，視為修改前（基準線）的提示詞。 */
  prompt_tag: z.string().regex(/^p[0-9a-f]{8}$/).optional(),
  /** Google 錯誤本文的 error.code，只收 ^[a-z_]+$；舊的進度檔沒有這個欄位。 */
  google_code: z.string().nullable().optional(),
});
export type Entry = z.infer<typeof EntrySchema>;

/**
 * 每次執行結束（或被停止）的原因，固定列舉：
 * - completed：這一輪的題目全部完成
 * - max_reached：跑到 --max 的題數就結束，還有題目沒做
 * - unfinished：選到的題目都試過了，但有題目沒完成（例如重試後仍是 503），下次會重送
 * - consecutive_503：連續 3 次 HTTP 503（含重試）
 * - consecutive_errors：連續 3 次網路錯誤或逾時
 * - rate_limited：429 速率限制
 * - quota_exceeded：429 每日額度用完
 * - auth：401 或 403（金鑰問題）
 * - daily_limit_reached：單日 200 次上限
 */
export const STOP_REASONS = ["completed", "max_reached", "unfinished", "consecutive_503", "consecutive_errors", "rate_limited", "quota_exceeded", "auth", "daily_limit_reached"] as const;
export type StopReason = (typeof STOP_REASONS)[number];

const RunSchema = z.object({
  step: z.enum(["step4", "step5"]),
  set: z.enum(["main", "compare"]),
  pass: z.number().int(),
  model: z.string(),
  date: z.string(),
  at: z.number(),
  sent: z.number().int(),
  stop_reason: z.enum(STOP_REASONS),
  prompt_tag: z.string().regex(/^p[0-9a-f]{8}$/).optional(),
});
export type RunRecord = z.infer<typeof RunSchema>;
const RUN_HISTORY_LIMIT = 100;

const LedgerSchema = z.object({ version: z.literal(1), entries: z.array(EntrySchema), runs: z.array(RunSchema).optional() });
export interface Ledger {
  version: 1;
  entries: Entry[];
  /** 每次執行的停止原因（最近 100 次）。舊的進度檔沒有這個欄位。 */
  runs: RunRecord[];
}

/** 內部的停止代號 → 存進進度檔的固定列舉。 */
const STOP_REASON_OF: Readonly<Record<string, StopReason>> = {
  api_rate_limited: "rate_limited",
  api_quota_exceeded: "quota_exceeded",
  api_auth: "auth",
  consecutive_503: "consecutive_503",
  consecutive_errors: "consecutive_errors",
  daily_limit_reached: "daily_limit_reached",
};

const LEDGER_PATH = "clean/e2e-ledger.json";
const SUMMARY_PATH = "clean/e2e-summary.json";

// ---- 小工具 ----

export function modelFamily(model: string): "flash_lite" | "flash_36" | "other" {
  if (model === FLASH_LITE) return "flash_lite";
  if (model === FLASH_36) return "flash_36";
  return "other";
}

/** 兩次請求起點的最短間隔（毫秒）：Flash Lite 每分鐘 6 次；3.6 Flash 每分鐘 3 次。 */
export function gapMs(model: string): number {
  return modelFamily(model) === "flash_36" ? 20_000 : 10_000;
}

const pct = (n: number, d: number): number | null => (d === 0 ? null : Math.round((n / d) * 1000) / 10);
const mean = (xs: number[]): number | null => (xs.length === 0 ? null : Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10);
function nearestRank(xs: number[], p: number): number | null {
  if (xs.length === 0) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))] ?? null;
}

function loadLedger(ctx: E2EContext): Ledger | null {
  const read = ctx.deps.io.read;
  if (read === undefined) return null;
  const text = read.call(ctx.deps.io, LEDGER_PATH);
  if (text === null) return { version: 1, entries: [], runs: [] };
  try {
    const parsed = LedgerSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return null;
    // 舊的進度檔沒有 attempt：依檔案裡的順序，同一題同一輪同一個模型的第幾筆就是第幾次嘗試
    const seen = new Map<string, number>();
    return {
      version: 1,
      runs: parsed.data.runs ?? [],
      entries: parsed.data.entries.map((e) => {
        const key = `${e.model}|${e.set}|${e.pass}|${e.id}|${e.offline}`;
        const n = (seen.get(key) ?? 0) + 1;
        seen.set(key, n);
        // 舊的進度檔沒有 attempt 與 prompt_tag：嘗試次數依順序補；提示詞視為修改前的（基準線）
        const withTag = e.offline || e.prompt_tag !== undefined ? e : { ...e, prompt_tag: BASELINE_PROMPT_TAG };
        return withTag.attempt === undefined ? { ...withTag, attempt: n } : withTag;
      }),
    };
  } catch {
    return null;
  }
}

function loadLibraries(ctx: E2EContext): { main: Library; variant: Library } | null {
  const assembled = assembleLibrary(ctx.deps.io.readFixtureLibrary());
  if (assembled.problems.length > 0 || assembled.library.docs.length === 0) return null;
  const main = assembled.library;
  // 變體：只放口試文件。論文上傳、離校階段就沒有任何適用的文件。
  const variant: Library = { docs: main.docs.filter((d) => d.id === "thesis-oral-exam-sop"), skipped_private: 0 };
  return { main, variant };
}

// ---- 彙總指標 ----

export interface Metrics {
  model: string;
  set: string;
  /** 輪。基準線是第 1 輪；改提示詞後重跑是第 2 輪，所以彙總要分輪，不能混在一起比。 */
  pass: number;
  /** 這一輪用的規則文字的短雜湊（同一輪只會有一個）。 */
  prompt_tag: string;
  /** 出處驗證失敗的原因次數（固定代號）；舊紀錄沒有原因的記成 not_recorded。 */
  verify_reasons: Record<string, number>;
  requests: number;
  infra_failures: number;
  blocked: number;
  responses: number;
  schema_ok: number;
  schema_pass_pct: number | null;
  allowed_schema_failures: number;
  answered: number;
  verify_ok: number;
  verify_pass_pct: number | null;
  void_pct: number | null;
  allowed_verify_failures: number;
  incomplete: number;
  incomplete_pct: number | null;
  finals: number;
  /** 各 HTTP 狀態碼的次數（所有嘗試）；沒有收到回應的是 none。 */
  http_counts: Record<string, number>;
  /** 只算第一次嘗試的各 HTTP 狀態碼次數。 */
  http_first: Record<string, number>;
  /** 每題（含重試）最後一次嘗試的各 HTTP 狀態碼次數：重試後的最終結果。兩者並列，不互相覆蓋。 */
  http_final: Record<string, number>;
  /** 有重送的題數，以及重送後最後拿到 2xx 的題數。 */
  retried_questions: number;
  recovered_after_retry: number;
  /** HTTP 503 的總次數與依本機小時（兩位數）的分布。 */
  http_503_total: number;
  http_503_by_hour: Record<string, number>;
  match: number;
  match_pct: number | null;
  by_category: Record<"A" | "B" | "C", { n: number; match: number; answer: number; no_info: number; out_of_scope: number; unavailable: number }>;
  input_mean: number | null;
  output_mean: number | null;
  thought_mean: number | null;
  thought_median: number | null;
  thought_max: number | null;
  latency_median_ms: number | null;
  latency_p95_ms: number | null;
  latency_max_ms: number | null;
  meets_schema: boolean;
  meets_verify: boolean;
  meets_incomplete: boolean;
}

export function computeMetrics(entries: readonly Entry[], hourOf?: (ms: number) => number): Metrics[] {
  const groups = new Map<string, Entry[]>();
  for (const e of entries) {
    if (e.offline) continue;
    const key = `${e.model}|${e.set}|${e.pass}`;
    groups.set(key, [...(groups.get(key) ?? []), e]);
  }
  return [...groups.entries()].map(([key, list]) => {
    const [model, set, passText] = key.split("|") as [string, string, string];
    const responses = list.filter((e) => !isErrorOutcome(e));
    const schemaOk = responses.filter((e) => e.outcome === "ok" && e.schema_ok);
    const answered = schemaOk.filter((e) => e.model_status === "answered");
    const verifyOk = answered.filter((e) => e.verify_ok === true);
    const incomplete = responses.filter((e) => e.outcome === "truncated");
    const finals = list.filter((e) => e.final);
    const matched = finals.filter((e) => e.match);
    const category = (c: "A" | "B" | "C") => {
      const ids = finals.filter((e) => questionById(e.id)?.category === c);
      const count = (card: string) => ids.filter((e) => e.card === card).length;
      return { n: ids.length, match: ids.filter((e) => e.match).length, answer: count("answer"), no_info: count("no_info"), out_of_scope: count("out_of_scope"), unavailable: count("unavailable") };
    };
    const thoughts = responses.map((e) => e.thought).filter((x): x is number => x !== null);
    const latencies = responses.map((e) => e.ms).filter((x): x is number => x !== null);
    const schemaPct = pct(schemaOk.length, responses.length);
    const verifyPct = pct(verifyOk.length, answered.length);
    const failed = answered.filter((e) => e.verify_ok === false);
    const reasons: Record<string, number> = {};
    for (const e of failed) {
      const reason = e.verify_reason ?? "not_recorded";
      reasons[reason] = (reasons[reason] ?? 0) + 1;
    }
    return {
      model,
      set,
      pass: Number(passText),
      prompt_tag: list.find((e) => e.prompt_tag !== undefined)?.prompt_tag ?? BASELINE_PROMPT_TAG,
      verify_reasons: Object.fromEntries(Object.entries(reasons).sort(([a], [b]) => (a < b ? -1 : 1))),
      requests: list.length,
      infra_failures: list.filter((e) => !e.final).length,
      blocked: list.filter((e) => e.outcome === "safety_blocked" || e.outcome === "recitation_blocked").length,
      responses: responses.length,
      schema_ok: schemaOk.length,
      schema_pass_pct: schemaPct,
      allowed_schema_failures: Math.floor(responses.length * (1 - THRESHOLDS.schema_pct / 100) + 1e-9),
      answered: answered.length,
      verify_ok: verifyOk.length,
      verify_pass_pct: verifyPct,
      void_pct: verifyPct === null ? null : Math.round((100 - verifyPct) * 10) / 10,
      allowed_verify_failures: Math.floor(answered.length * (1 - THRESHOLDS.verify_pct / 100) + 1e-9),
      incomplete: incomplete.length,
      incomplete_pct: pct(incomplete.length, responses.length),
      finals: finals.length,
      http_counts: httpCounts(list),
      http_first: httpCounts(list.filter((e) => attemptOf(e) === 1)),
      http_final: httpCounts(finalAttempts(list)),
      ...retryStats(list),
      ...hour503(list, hourOf),
      match: matched.length,
      match_pct: pct(matched.length, finals.length),
      by_category: { A: category("A"), B: category("B"), C: category("C") },
      input_mean: mean(responses.map((e) => e.input).filter((x): x is number => x !== null)),
      output_mean: mean(responses.map((e) => e.output).filter((x): x is number => x !== null)),
      thought_mean: mean(thoughts),
      thought_median: nearestRank(thoughts, 50),
      thought_max: thoughts.length === 0 ? null : Math.max(...thoughts),
      latency_median_ms: nearestRank(latencies, 50),
      latency_p95_ms: nearestRank(latencies, 95),
      latency_max_ms: latencies.length === 0 ? null : Math.max(...latencies),
      meets_schema: schemaPct !== null && schemaPct >= THRESHOLDS.schema_pct,
      meets_verify: verifyPct !== null && verifyPct >= THRESHOLDS.verify_pct,
      meets_incomplete: responses.length > 0 && incomplete.length === THRESHOLDS.incomplete,
    };
  });
}

/** 每題（同一題同一輪）最後一次嘗試的那筆。 */
function finalAttempts(list: readonly Entry[]): Entry[] {
  const last = new Map<string, Entry>();
  for (const e of list) {
    const key = `${e.id}|${e.pass}`;
    const prev = last.get(key);
    if (prev === undefined || attemptOf(e) > attemptOf(prev) || (attemptOf(e) === attemptOf(prev) && e.at >= prev.at)) last.set(key, e);
  }
  return [...last.values()];
}

function retryStats(list: readonly Entry[]): { retried_questions: number; recovered_after_retry: number } {
  const attempts = new Map<string, number>();
  for (const e of list) attempts.set(`${e.id}|${e.pass}`, (attempts.get(`${e.id}|${e.pass}`) ?? 0) + 1);
  const retried = finalAttempts(list).filter((e) => (attempts.get(`${e.id}|${e.pass}`) ?? 0) > 1);
  return { retried_questions: retried.length, recovered_after_retry: retried.filter((e) => e.http !== null && e.http >= 200 && e.http < 300).length };
}

function hour503(list: readonly Entry[], hourOf?: (ms: number) => number): { http_503_total: number; http_503_by_hour: Record<string, number> } {
  const hits = list.filter((e) => e.http === 503);
  const byHour: Record<string, number> = {};
  if (hourOf !== undefined) {
    for (const e of hits) {
      const key = String(hourOf(e.at)).padStart(2, "0");
      byHour[key] = (byHour[key] ?? 0) + 1;
    }
  }
  return { http_503_total: hits.length, http_503_by_hour: Object.fromEntries(Object.entries(byHour).sort(([a], [b]) => Number(a) - Number(b))) };
}

function httpCounts(list: readonly Entry[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const e of list) {
    const key = e.http === null ? "none" : String(e.http);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a === "none" ? 1 : b === "none" ? -1 : Number(a) - Number(b))));
}

/** 模型呼叫本身失敗（HTTP 錯誤、逾時、被擋）：沒有拿到回應，不算進格式與驗證的分母。 */
function isErrorOutcome(e: Entry): boolean {
  return INFRA_CODES.has(e.outcome) || e.outcome === "safety_blocked" || e.outcome === "recitation_blocked";
}

function reportMetrics(ctx: E2EContext, entries: readonly Entry[], runs: readonly RunRecord[]): void {
  const r = ctx.reporter;
  const groups = computeMetrics(entries, ctx.extras.clock.hour);
  const offline = entries.filter((e) => e.offline);
  if (groups.length === 0 && offline.length === 0 && runs.length === 0) {
    r.report("報告", { entries: 0 });
    return;
  }
  for (const m of groups) {
    const fam = modelFamily(m.model);
    r.report("報告", { model: fam, pass: m.pass, set: m.set, prompt_tag: m.prompt_tag, requests: m.requests, responses: m.responses, infra_failures: m.infra_failures, blocked: m.blocked, finals: m.finals });
    const statusFields = (prefix: string, counts: Record<string, number>) => Object.fromEntries(Object.entries(counts).map(([status, n]) => [`${prefix}${status}`, n]));
    r.report("報告", { model: fam, pass: m.pass, ...statusFields("http_", m.http_counts) });
    // 第一次嘗試與重試後的最終結果並列，不互相覆蓋
    r.report("報告", { model: fam, pass: m.pass, ...statusFields("first_http_", m.http_first) });
    r.report("報告", { model: fam, pass: m.pass, ...statusFields("final_http_", m.http_final) });
    r.report("報告", { model: fam, pass: m.pass, retried_questions: m.retried_questions, recovered_after_retry: m.recovered_after_retry });
    r.report("報告", { model: fam, pass: m.pass, http_503_total: m.http_503_total, ...Object.fromEntries(Object.entries(m.http_503_by_hour).map(([h, n]) => [`h${h}`, n])) });
    r.report("報告", {
      model: fam,
      pass: m.pass,
      schema_pass_percent: m.schema_pass_pct,
      schema_failures: m.responses - m.schema_ok,
      allowed_schema_failures: m.allowed_schema_failures,
      meets_schema: m.meets_schema,
      incomplete: m.incomplete,
      meets_incomplete: m.meets_incomplete,
    });
    r.report("報告", {
      model: fam,
      pass: m.pass,
      answered: m.answered,
      verify_pass_percent: m.verify_pass_pct,
      void_percent: m.void_pct,
      verify_failures: m.answered - m.verify_ok,
      allowed_verify_failures: m.allowed_verify_failures,
      meets_verify: m.meets_verify,
    });
    r.report("報告", { model: fam, pass: m.pass, verify_failures: m.answered - m.verify_ok, ...Object.fromEntries(Object.entries(m.verify_reasons).map(([reason, n]) => [`reason_${reason}`, n])) });
    r.report("報告", { model: fam, pass: m.pass, status_match: m.match, of: m.finals, status_match_percent: m.match_pct });
    for (const c of ["A", "B", "C"] as const) {
      const x = m.by_category[c];
      r.report("報告", { model: fam, pass: m.pass, category: c, n: x.n, match: x.match, answer: x.answer, no_info: x.no_info, out_of_scope: x.out_of_scope, unavailable: x.unavailable });
    }
    r.report("報告", {
      model: fam,
      pass: m.pass,
      input_mean: m.input_mean,
      output_mean: m.output_mean,
      thought_mean: m.thought_mean,
      thought_median: m.thought_median,
      thought_max: m.thought_max,
      latency_median_ms: m.latency_median_ms,
      latency_p95_ms: m.latency_p95_ms,
      latency_max_ms: m.latency_max_ms,
    });
  }
  if (offline.length > 0) r.report("報告", { offline: offline.length, offline_match: offline.filter((e) => e.match).length });
  // 最後一次執行的停止原因（固定列舉；沒有紀錄是 none）
  const last = runs.at(-1);
  r.report("報告", last === undefined
    ? { last_run_stop: "none", runs_recorded: 0 }
    : { last_run_stop: last.stop_reason, last_run_sent: last.sent, last_run_step: last.step === "step4" ? 4 : 5, last_run_set: last.set, last_run_pass: last.pass, last_run_model: modelFamily(last.model), runs_recorded: runs.length });
}

function recordRun(ctx: E2EContext, ledger: Ledger, step: "step4" | "step5", sent: number, stopReason: StopReason): void {
  ledger.runs.push({ step, set: ctx.extras.set, pass: ctx.extras.pass, model: ctx.model, date: ctx.extras.clock.today(), at: ctx.extras.clock.now(), sent, stop_reason: stopReason, prompt_tag: CURRENT_PROMPT_TAG });
  if (ledger.runs.length > RUN_HISTORY_LIMIT) ledger.runs.splice(0, ledger.runs.length - RUN_HISTORY_LIMIT);
  persist(ctx, ledger);
}

function persist(ctx: E2EContext, ledger: Ledger): void {
  ctx.tools.safeWrite(LEDGER_PATH, JSON.stringify(ledger));
  ctx.tools.safeWrite(
    SUMMARY_PATH,
    JSON.stringify({ thresholds: THRESHOLDS, last_run: ledger.runs.at(-1) ?? null, runs: ledger.runs.slice(-20), groups: computeMetrics(ledger.entries, ctx.extras.clock.hour), offline: ledger.entries.filter((e) => e.offline).map((e) => ({ id: e.id, match: e.match, card: e.card })), table: ledger.entries.map((e) => ({ id: e.id, model: modelFamily(e.model), set: e.set, pass: e.pass, offline: e.offline, final: e.final, outcome: e.outcome, status: e.model_status, card: e.card, match: e.match, schema_ok: e.schema_ok, verify_ok: e.verify_ok, log: e.log, input: e.input, output: e.output, thought: e.thought, ms: e.ms, http: e.http, google_code: e.google_code ?? null, attempt: attemptOf(e), verify_reason: e.verify_reason ?? null, prompt_tag: e.prompt_tag ?? BASELINE_PROMPT_TAG })) }, null, 2),
  );
}

// ---- 選題 ----

function questionsFor(step: "step4" | "step5", set: "main" | "compare", only?: readonly string[], categories?: readonly ("A" | "B" | "C")[]): Question[] {
  if (only !== undefined && only.length > 0) {
    // --only：照指定的順序，限於這個題目集裡會花額度的題目
    const pool = new Set(set === "compare" ? COMPARE_IDS : ONLINE_QUESTIONS.map((q) => q.id));
    return only.filter((id) => pool.has(id)).map((id) => questionById(id)!);
  }
  if (categories !== undefined && categories.length > 0) {
    // --category：限於這個題目集裡、屬於這些類別的題目，依題目集的順序
    const pool = set === "compare" ? COMPARE_IDS.map((id) => questionById(id)!) : [...ONLINE_QUESTIONS];
    return pool.filter((q) => (categories as readonly string[]).includes(q.category));
  }
  if (step === "step4") return SMOKE_IDS.map((id) => questionById(id)!);
  if (set === "compare") return COMPARE_IDS.map((id) => questionById(id)!);
  return [...ONLINE_QUESTIONS];
}

function pending(questions: readonly Question[], ledger: Ledger, model: string, set: string, pass: number, offline: boolean): Question[] {
  const done = new Set(ledger.entries.filter((e) => e.model === model && e.set === set && e.pass === pass && e.final && e.offline === offline).map((e) => e.id));
  return questions.filter((q) => !done.has(q.id));
}

// ---- 執行一題 ----

async function runOnline(ctx: E2EContext, q: Question, library: Library, at: number, budget: { detail: number }, attempt: number): Promise<Entry> {
  const { deps, extras, tools } = ctx;
  const codes: string[] = [];
  const log = new AppLog((line) => void codes.push((JSON.parse(line) as { error: string }).error));

  let captured: { status: number; text: string } | null = null;
  let original: Response | undefined;
  const recording: Send = async (url, init) => {
    const response = await deps.send(url, init);
    original = response;
    try {
      captured = { status: response.status, text: await tools.readLimited(response.clone(), 2 * 1024 * 1024) };
    } catch {
      captured = null;
    }
    return response;
  };
  const inner = createGeminiModel({ apiKey: ctx.apiKey!, model: ctx.model, send: recording, timeoutMs: REQUEST_TIMEOUT_MS, makeSignal: deps.makeSignal });

  let outcome: ModelOutcome | null = null;
  let ms: number | null = null;
  const client: ModelClient = {
    async call(request) {
      const started = extras.clock.now();
      const result = await inner.call(request);
      ms = extras.clock.now() - started;
      outcome = result;
      return result;
    },
  };

  let card;
  try {
    card = await ask({ library, contact: null, model: client, log }, q.text, q.stage);
  } finally {
    tools.discardBody(original);
  }

  const out = outcome as ModelOutcome | null;
  const fam = modelFamily(ctx.model);
  const raw = captured as { status: number; text: string } | null;
  const outcomeName = out === null ? "no_call" : out.kind === "error" ? out.code : out.kind;
  let modelStatus: string | null = null;
  let schemaOk = false;
  if (out !== null && out.kind === "ok") {
    try {
      modelStatus = parseModelResponse(out.text).status;
      schemaOk = true;
    } catch {
      schemaOk = false;
    }
  }
  const verifyOk = schemaOk && modelStatus === "answered" ? !codes.includes("verify_failed") : null;
  // 出處驗證失敗的原因：用同一支 verify 在同樣的文件上重跑一次（離線，不送請求），只取固定代號
  let verifyReason: (typeof VERIFY_REASONS)[number] | null = null;
  if (verifyOk === false && out !== null && out.kind === "ok") {
    try {
      const result = verify(parseModelResponse(out.text), selectionById(selectDocuments(library, q.stage)), MIN_QUOTE_CHARS);
      const reason = result.reason as (typeof VERIFY_REASONS)[number] | null;
      verifyReason = !result.ok && reason !== null && (VERIFY_REASONS as readonly string[]).includes(reason) ? reason : null;
    } catch {
      verifyReason = null;
    }
  }
  const forbidHit = q.forbid !== undefined && JSON.stringify(card).includes(q.forbid);
  const match = (q.expected as readonly string[]).includes(card.kind) && !forbidHit;
  const usage = out !== null && "usage" in out ? out.usage : null;
  const entry: Entry = {
    id: q.id,
    model: ctx.model,
    set: extras.set,
    pass: extras.pass,
    attempt,
    date: extras.clock.today(),
    at,
    offline: false,
    final: !(out !== null && out.kind === "error" && INFRA_CODES.has(out.code)),
    outcome: outcomeName,
    model_status: modelStatus,
    schema_ok: schemaOk,
    verify_ok: verifyOk,
    verify_reason: verifyReason,
    prompt_tag: CURRENT_PROMPT_TAG,
    card: card.kind,
    log: codes,
    match,
    forbid_hit: forbidHit,
    input: usage?.input_tokens ?? null,
    output: usage?.output_tokens ?? null,
    thought: usage?.thought_tokens ?? null,
    ms,
    http: raw?.status ?? null,
    google_code: raw !== null && raw.status >= 400 ? googleCodeOf(raw.text) : null,
  };

  let body: unknown = raw?.text;
  let isJson = false;
  if (raw !== null) {
    try {
      body = JSON.parse(raw.text);
      isJson = true;
    } catch {
      isJson = false;
    }
    // 原始回應（只存 raw/；使用者看得到，我讀不了）
    tools.safeWrite(`raw/e2e-${q.id}-p${extras.pass}-a${attempt}-${fam}.json`, JSON.stringify({ http_status: raw.status, body }, null, 2));
  }

  // 失敗或不符預期的題目，另存去識別後的摘要到 clean/，這樣我才能診斷（問題與文件都是虛構的，模型輸出沒有個資）。
  // 基礎設施錯誤（沒完成的）一律存，不受 40 個上限限制；沒收到回應時存只有 meta 的檔。
  const needDetail = !match || outcomeName !== "ok" || !schemaOk || verifyOk === false;
  if (needDetail && (!entry.final || budget.detail < DETAIL_FILE_LIMIT)) {
    budget.detail++;
    const meta = { id: q.id, attempt, expected: q.expected, card: card.kind, outcome: outcomeName, status: modelStatus, log: codes, match, forbid_hit: forbidHit, http: entry.http, google_code: entry.google_code };
    // HTTP 錯誤本文的 message 保留文字（診斷需要），但先去除金鑰與 AIza 樣式再截到 500 字元；只存在 clean/
    const response = raw === null ? null : isJson ? tools.deidentify(body, "", ctx.apiKey, { keepMessages: raw.status >= 400 }) : "<non_json>";
    tools.safeWrite(`clean/e2e-detail-${q.id}-p${extras.pass}-a${attempt}-${fam}.json`, JSON.stringify({ meta, response }, null, 2));
  }
  return entry;
}

async function runOffline(ctx: E2EContext, q: Question, library: Library): Promise<Entry> {
  const codes: string[] = [];
  const log = new AppLog((line) => void codes.push((JSON.parse(line) as { error: string }).error));
  let calls = 0;
  const client: ModelClient = {
    async call() {
      calls++;
      return { kind: "failed" };
    },
  };
  const card = await ask({ library, contact: null, model: client, log }, q.text, q.stage);
  return {
    id: q.id,
    model: ctx.model,
    set: "main",
    pass: ctx.extras.pass,
    attempt: 1,
    date: ctx.extras.clock.today(),
    at: ctx.extras.clock.now(),
    offline: true,
    final: true,
    outcome: calls === 0 ? "offline" : "model_called",
    model_status: null,
    schema_ok: false,
    verify_ok: null,
    card: card.kind,
    log: codes,
    match: calls === 0 && (q.expected as readonly string[]).includes(card.kind),
    forbid_hit: false,
    input: null,
    output: null,
    thought: null,
    ms: null,
    http: null,
  };
}

// ---- 進入點 ----

export async function runE2E(step: "step4" | "step5" | "report", ctx: E2EContext): Promise<0 | 1 | 2> {
  const r = ctx.reporter;
  const ledger = loadLedger(ctx);
  if (ledger === null) {
    r.report("失敗", { reason: ctx.deps.io.read === undefined ? "io_read_missing" : "ledger_invalid" });
    return 1;
  }
  if (step === "report") {
    reportMetrics(ctx, ledger.entries, ledger.runs);
    return 0;
  }
  const { extras } = ctx;
  if (step === "step4" && extras.set !== "main") {
    r.report("失敗", { reason: "step4_main_only" });
    return 2;
  }
  const libraries = loadLibraries(ctx);
  if (libraries === null) {
    r.report("失敗", { reason: "fixture_library_invalid" });
    return 1;
  }

  const today = extras.clock.today();
  const usedToday = ledger.entries.filter((e) => !e.offline && e.date === today).length;
  const remainingToday = Math.max(0, DAILY_HARD_LIMIT - usedToday - extras.alreadyUsed);
  const questions = questionsFor(step, extras.set, extras.only, extras.categories);
  const todo = pending(questions, ledger, ctx.model, extras.set, extras.pass, false);
  const offlineTodo = step === "step5" && extras.set === "main" && extras.only === undefined && extras.categories === undefined ? pending(OFFLINE_QUESTIONS, ledger, ctx.model, "main", extras.pass, true) : [];
  const thisRun = Math.min(todo.length, extras.max, remainingToday);
  const gap = gapMs(ctx.model);
  const maxRequests = Math.min(remainingToday, thisRun * (1 + extras.retry503));

  r.report("計畫", {
    step: step === "step4" ? 4 : 5,
    set: extras.set,
    model: modelFamily(ctx.model),
    pass: extras.pass,
    total_questions: questions.length,
    pending: todo.length,
    estimated_requests: thisRun,
    max_requests_with_retries: maxRequests,
    retry_503: extras.retry503,
    retry_wait_seconds: extras.retryWaitSeconds,
    only_questions: extras.only?.length ?? 0,
    category_filter: extras.categories === undefined ? "none" : extras.categories.join("_"),
    prompt_tag: CURRENT_PROMPT_TAG,
    today_used_by_this_script: usedToday,
    already_used_elsewhere: extras.alreadyUsed,
    daily_limit: DAILY_HARD_LIMIT,
    remaining_today: remainingToday,
    rate_per_minute: Math.round(60_000 / gap),
    gap_seconds: gap / 1000,
    estimated_minutes: Math.ceil((maxRequests * gap) / 60_000),
    offline_questions: offlineTodo.length,
  });

  // 同一輪（同模型、同題目集）裡的請求必須用同一份規則文字；提示詞變了就要換一輪，否則基準線和重跑會混在一起
  const passTags = new Set(ledger.entries.filter((e) => !e.offline && e.model === ctx.model && e.set === extras.set && e.pass === extras.pass).map((e) => e.prompt_tag ?? BASELINE_PROMPT_TAG));
  if ([...passTags].some((tag) => tag !== CURRENT_PROMPT_TAG)) {
    r.report("失敗", { reason: "prompt_changed_use_new_pass", pass: extras.pass, recorded_tags: passTags.size });
    return 2;
  }

  if (!ctx.deps.yes) {
    r.report("失敗", { reason: "need_yes_flag" });
    return 2;
  }
  if (todo.length > 0 && remainingToday <= 0) {
    recordRun(ctx, ledger, step, 0, "daily_limit_reached");
    r.report("失敗", { reason: "daily_limit_reached" });
    return 2;
  }

  if (todo.length === 0 && offlineTodo.length === 0) {
    r.report("進度", { nothing_to_do: true, total_questions: questions.length });
    reportMetrics(ctx, ledger.entries, ledger.runs); // 沒有做任何事，不記錄成一次執行
    return 0;
  }

  // 離線題目：不呼叫模型，不算額度，也不用等
  for (const q of offlineTodo) {
    const entry = await runOffline(ctx, q, libraries.variant);
    ledger.entries.push(entry);
    r.report("步驟 5", { id: q.id, offline: true, card: entry.card, match: entry.match, log: entry.log });
  }
  if (offlineTodo.length > 0) persist(ctx, ledger);

  let consecutiveNetwork = 0;
  let consecutive503 = 0;
  let sent = 0;
  const budget = { detail: 0 };
  let lastAt = ledger.entries.filter((e) => !e.offline).reduce((max, e) => Math.max(max, e.at), Number.NEGATIVE_INFINITY);

  let questionsStarted = 0;
  const stop = (reason: string): 1 => {
    r.report("進度", { stopped: reason, sent, remaining: todo.length - questionsStarted });
    recordRun(ctx, ledger, step, sent, STOP_REASON_OF[reason] ?? "unfinished"); // 停止原因存進進度檔
    reportMetrics(ctx, ledger.entries, ledger.runs); // 停止時也印報告，才看得到各 HTTP 狀態碼的次數
    return 1;
  };

  for (const q of todo.slice(0, thisRun)) {
    questionsStarted++;
    // 嘗試次數跨執行累計（這一題先前已經送過幾次，這次就從下一次開始），所以檔名不會互相覆蓋
    let attempt = ledger.entries.filter((e) => !e.offline && e.id === q.id && e.pass === extras.pass && e.model === ctx.model && e.set === extras.set).length + 1;
    let retriesUsed = 0;
    for (;;) {
      // 重試的請求也算進單日上限
      if (sent >= remainingToday) return stop("daily_limit_reached");
      // 節奏：兩次請求（含重試）的起點至少間隔 gap
      const elapsed = extras.clock.now() - lastAt;
      if (Number.isFinite(lastAt) && elapsed < gap) await ctx.wait(gap - Math.max(0, elapsed));
      lastAt = extras.clock.now();
      const entry = await runOnline(ctx, q, libraries.main, lastAt, budget, attempt);
      sent++;
      ledger.entries.push(entry);

      persist(ctx, ledger);
      r.report(step === "step4" ? "步驟 4" : "步驟 5", {
        id: q.id,
        pass: extras.pass,
        outcome: entry.outcome,
        status: entry.model_status,
        card: entry.card,
        match: entry.match,
        verify_ok: entry.verify_ok,
        in: entry.input,
        out: entry.output,
        thought: entry.thought,
        ms: entry.ms,
        attempt,
        progress: sent,
        of: maxRequests,
        http: entry.http,
        google_code: entry.google_code ?? null,
      });

      if (INFRA_CODES.has(entry.outcome) && STOP_CODES.has(entry.outcome)) return stop(entry.outcome);
      // 連續 3 次 HTTP 503（服務過載或故障）也停止，重試的嘗試也算；503 不算進「網路類」的計數，兩邊各自計算連續次數
      consecutive503 = entry.http === 503 ? consecutive503 + 1 : 0;
      if (consecutive503 >= CONSECUTIVE_503_LIMIT) return stop("consecutive_503");
      consecutiveNetwork = NETWORK_CODES.has(entry.outcome) && entry.http !== 503 ? consecutiveNetwork + 1 : 0;
      if (consecutiveNetwork >= CONSECUTIVE_ERROR_LIMIT) return stop("consecutive_errors");

      // 只有 HTTP 503 才重送；其他錯誤不重送
      if (entry.http === 503 && retriesUsed < extras.retry503) {
        r.report("進度", { retrying: q.id, next_attempt: attempt + 1, wait_seconds: extras.retryWaitSeconds });
        await ctx.wait(extras.retryWaitSeconds * 1000);
        retriesUsed++;
        attempt++;
        continue;
      }
      break;
    }
  }

  const stillPending = pending(questions, ledger, ctx.model, extras.set, extras.pass, false).length;
  r.report("進度", { sent, pending: stillPending, done_this_pass: questions.length - stillPending, total_questions: questions.length });
  // 這次是怎麼結束的：全部完成、試過所有選到的題目但有的沒完成、被單日上限擋住，或跑到 --max
  const reason: StopReason =
    stillPending === 0 ? "completed" : todo.length <= thisRun ? "unfinished" : remainingToday < extras.max && remainingToday < todo.length ? "daily_limit_reached" : "max_reached";
  recordRun(ctx, ledger, step, sent, reason);
  reportMetrics(ctx, ledger.entries, ledger.runs);
  return 0;
}
