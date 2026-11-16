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
import { ask } from "../src/ask";
import { REQUEST_TIMEOUT_MS, type Send, createGeminiModel } from "../src/gemini-client";
import type { ModelClient, ModelOutcome } from "../src/model";
import { parseModelResponse } from "../src/schema";
import type { Library } from "../src/selector";
import { assembleLibrary } from "./library";
import type { LiveDeps, Reporter } from "./live-lib";
import { COMPARE_IDS, OFFLINE_QUESTIONS, ONLINE_QUESTIONS, type Question, SMOKE_IDS, questionById } from "./live-questions";

// ---- 常數 ----

export const DAILY_HARD_LIMIT = 200;
export const DEFAULT_MAX_PER_RUN = 50;
export const MAX_PER_RUN_CEILING = 100;
const CONSECUTIVE_ERROR_LIMIT = 3;
const DETAIL_FILE_LIMIT = 40;
const FLASH_LITE = "gemini-3.5-flash-lite";
const FLASH_36 = "gemini-3.6-flash";

/** 門檻（先前定案）：schema 99% 以上、出處驗證 90% 以上、incomplete 為 0。 */
export const THRESHOLDS = { schema_pct: 99, verify_pct: 90, incomplete: 0 } as const;

/** 這些錯誤代號代表「不是題目本身的問題」：不算完成，下次會重跑。 */
const INFRA_CODES = new Set(["api_rate_limited", "api_quota_exceeded", "api_auth", "timeout", "api_error"]);
/** 立刻停止的代號。 */
const STOP_CODES = new Set(["api_rate_limited", "api_quota_exceeded", "api_auth"]);
/** 算「網路類」的代號（連續 3 次就停止）。 */
const NETWORK_CODES = new Set(["timeout", "api_error"]);

// ---- 型別 ----

export interface Clock {
  /** 現在的毫秒時間（只用來算間隔與延遲）。 */
  now(): number;
  /** 本機日期 YYYY-MM-DD（用來算「今天」的累計）。 */
  today(): string;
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
  /** 今天在這個腳本以外已經用掉的請求數（例如步驟 1 到 3），由使用者用 --already-used 告知。 */
  alreadyUsed: number;
}

export interface E2ETools {
  readLimited(response: Response, limit: number): Promise<string>;
  discardBody(response: Response | undefined): void;
  deidentify(value: unknown, key?: string, secret?: string): unknown;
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
});
export type Entry = z.infer<typeof EntrySchema>;

const LedgerSchema = z.object({ version: z.literal(1), entries: z.array(EntrySchema) });
export type Ledger = z.infer<typeof LedgerSchema>;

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
  if (text === null) return { version: 1, entries: [] };
  try {
    const parsed = LedgerSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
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

export function computeMetrics(entries: readonly Entry[]): Metrics[] {
  const groups = new Map<string, Entry[]>();
  for (const e of entries) {
    if (e.offline) continue;
    const key = `${e.model}|${e.set}`;
    groups.set(key, [...(groups.get(key) ?? []), e]);
  }
  return [...groups.entries()].map(([key, list]) => {
    const [model, set] = key.split("|") as [string, string];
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
    return {
      model,
      set,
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

/** 模型呼叫本身失敗（HTTP 錯誤、逾時、被擋）：沒有拿到回應，不算進格式與驗證的分母。 */
function isErrorOutcome(e: Entry): boolean {
  return INFRA_CODES.has(e.outcome) || e.outcome === "safety_blocked" || e.outcome === "recitation_blocked";
}

function reportMetrics(ctx: E2EContext, entries: readonly Entry[]): void {
  const r = ctx.reporter;
  const groups = computeMetrics(entries);
  const offline = entries.filter((e) => e.offline);
  if (groups.length === 0 && offline.length === 0) {
    r.report("報告", { entries: 0 });
    return;
  }
  for (const m of groups) {
    const fam = modelFamily(m.model);
    r.report("報告", { model: fam, set: m.set, requests: m.requests, responses: m.responses, infra_failures: m.infra_failures, blocked: m.blocked, finals: m.finals });
    r.report("報告", {
      model: fam,
      schema_pass_percent: m.schema_pass_pct,
      schema_failures: m.responses - m.schema_ok,
      allowed_schema_failures: m.allowed_schema_failures,
      meets_schema: m.meets_schema,
      incomplete: m.incomplete,
      meets_incomplete: m.meets_incomplete,
    });
    r.report("報告", {
      model: fam,
      answered: m.answered,
      verify_pass_percent: m.verify_pass_pct,
      void_percent: m.void_pct,
      verify_failures: m.answered - m.verify_ok,
      allowed_verify_failures: m.allowed_verify_failures,
      meets_verify: m.meets_verify,
    });
    r.report("報告", { model: fam, status_match: m.match, of: m.finals, status_match_percent: m.match_pct });
    for (const c of ["A", "B", "C"] as const) {
      const x = m.by_category[c];
      r.report("報告", { model: fam, category: c, n: x.n, match: x.match, answer: x.answer, no_info: x.no_info, out_of_scope: x.out_of_scope, unavailable: x.unavailable });
    }
    r.report("報告", {
      model: fam,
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
}

function persist(ctx: E2EContext, ledger: Ledger): void {
  ctx.tools.safeWrite(LEDGER_PATH, JSON.stringify(ledger));
  ctx.tools.safeWrite(
    SUMMARY_PATH,
    JSON.stringify({ thresholds: THRESHOLDS, groups: computeMetrics(ledger.entries), offline: ledger.entries.filter((e) => e.offline).map((e) => ({ id: e.id, match: e.match, card: e.card })), table: ledger.entries.map((e) => ({ id: e.id, model: modelFamily(e.model), set: e.set, pass: e.pass, offline: e.offline, final: e.final, outcome: e.outcome, status: e.model_status, card: e.card, match: e.match, schema_ok: e.schema_ok, verify_ok: e.verify_ok, log: e.log, input: e.input, output: e.output, thought: e.thought, ms: e.ms })) }, null, 2),
  );
}

// ---- 選題 ----

function questionsFor(step: "step4" | "step5", set: "main" | "compare"): Question[] {
  if (step === "step4") return SMOKE_IDS.map((id) => questionById(id)!);
  if (set === "compare") return COMPARE_IDS.map((id) => questionById(id)!);
  return [...ONLINE_QUESTIONS];
}

function pending(questions: readonly Question[], ledger: Ledger, model: string, set: string, pass: number, offline: boolean): Question[] {
  const done = new Set(ledger.entries.filter((e) => e.model === model && e.set === set && e.pass === pass && e.final && e.offline === offline).map((e) => e.id));
  return questions.filter((q) => !done.has(q.id));
}

// ---- 執行一題 ----

async function runOnline(ctx: E2EContext, q: Question, library: Library, at: number, budget: { detail: number }): Promise<Entry> {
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
  const forbidHit = q.forbid !== undefined && JSON.stringify(card).includes(q.forbid);
  const match = (q.expected as readonly string[]).includes(card.kind) && !forbidHit;
  const usage = out !== null && "usage" in out ? out.usage : null;
  const entry: Entry = {
    id: q.id,
    model: ctx.model,
    set: extras.set,
    pass: extras.pass,
    date: extras.clock.today(),
    at,
    offline: false,
    final: !(out !== null && out.kind === "error" && INFRA_CODES.has(out.code)),
    outcome: outcomeName,
    model_status: modelStatus,
    schema_ok: schemaOk,
    verify_ok: verifyOk,
    card: card.kind,
    log: codes,
    match,
    forbid_hit: forbidHit,
    input: usage?.input_tokens ?? null,
    output: usage?.output_tokens ?? null,
    thought: usage?.thought_tokens ?? null,
    ms,
    http: raw?.status ?? null,
  };

  if (raw !== null) {
    let body: unknown = raw.text;
    let isJson = true;
    try {
      body = JSON.parse(raw.text);
    } catch {
      isJson = false;
    }
    // 原始回應（只存 raw/；使用者看得到，我讀不了）
    tools.safeWrite(`raw/e2e-${q.id}-p${extras.pass}-${fam}.json`, JSON.stringify({ http_status: raw.status, body }, null, 2));
    // 失敗或不符預期的題目，另存去識別後的摘要到 clean/，這樣我才能診斷（問題與文件都是虛構的，模型輸出沒有個資）
    const needDetail = !match || outcomeName !== "ok" || !schemaOk || verifyOk === false;
    if (needDetail && budget.detail < DETAIL_FILE_LIMIT) {
      budget.detail++;
      const meta = { id: q.id, expected: q.expected, card: card.kind, outcome: outcomeName, status: modelStatus, log: codes, match, forbid_hit: forbidHit, http: raw.status };
      tools.safeWrite(`clean/e2e-detail-${q.id}-p${extras.pass}-${fam}.json`, JSON.stringify({ meta, response: isJson ? tools.deidentify(body, "", ctx.apiKey) : "<non_json>" }, null, 2));
    }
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
    reportMetrics(ctx, ledger.entries);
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
  const questions = questionsFor(step, extras.set);
  const todo = pending(questions, ledger, ctx.model, extras.set, extras.pass, false);
  const offlineTodo = step === "step5" && extras.set === "main" ? pending(OFFLINE_QUESTIONS, ledger, ctx.model, "main", extras.pass, true) : [];
  const thisRun = Math.min(todo.length, extras.max, remainingToday);
  const gap = gapMs(ctx.model);

  r.report("計畫", {
    step: step === "step4" ? 4 : 5,
    set: extras.set,
    model: modelFamily(ctx.model),
    pass: extras.pass,
    total_questions: questions.length,
    pending: todo.length,
    estimated_requests: thisRun,
    today_used_by_this_script: usedToday,
    already_used_elsewhere: extras.alreadyUsed,
    daily_limit: DAILY_HARD_LIMIT,
    remaining_today: remainingToday,
    rate_per_minute: Math.round(60_000 / gap),
    gap_seconds: gap / 1000,
    estimated_minutes: Math.ceil((thisRun * gap) / 60_000),
    offline_questions: offlineTodo.length,
  });

  if (!ctx.deps.yes) {
    r.report("失敗", { reason: "need_yes_flag" });
    return 2;
  }
  if (todo.length > 0 && remainingToday <= 0) {
    r.report("失敗", { reason: "daily_limit_reached" });
    return 2;
  }

  if (todo.length === 0 && offlineTodo.length === 0) {
    r.report("進度", { nothing_to_do: true, total_questions: questions.length });
    reportMetrics(ctx, ledger.entries);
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
  let sent = 0;
  const budget = { detail: 0 };
  let lastAt = ledger.entries.filter((e) => !e.offline).reduce((max, e) => Math.max(max, e.at), Number.NEGATIVE_INFINITY);

  for (const q of todo.slice(0, thisRun)) {
    // 節奏：兩次請求的起點至少間隔 gap
    const elapsed = extras.clock.now() - lastAt;
    if (Number.isFinite(lastAt) && elapsed < gap) await ctx.wait(gap - Math.max(0, elapsed));
    lastAt = extras.clock.now();
    const library = libraries.main;
    const entry = await runOnline(ctx, q, library, lastAt, budget);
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
      progress: sent,
      of: thisRun,
    });

    if (INFRA_CODES.has(entry.outcome) && STOP_CODES.has(entry.outcome)) {
      r.report("進度", { stopped: entry.outcome, sent, remaining: todo.length - sent });
      return 1;
    }
    consecutiveNetwork = NETWORK_CODES.has(entry.outcome) ? consecutiveNetwork + 1 : 0;
    if (consecutiveNetwork >= CONSECUTIVE_ERROR_LIMIT) {
      r.report("進度", { stopped: "consecutive_errors", sent, remaining: todo.length - sent });
      return 1;
    }
  }

  const stillPending = pending(questions, ledger, ctx.model, extras.set, extras.pass, false).length;
  r.report("進度", { sent, pending: stillPending, done_this_pass: questions.length - stillPending, total_questions: questions.length });
  reportMetrics(ctx, ledger.entries);
  return 0;
}
