// 提示詞評測（prompt evaluation）的純邏輯：題庫格式與檢查、評分規則、彙總、雜湊、Gemini 路徑的執行流程。
//
// 只由使用者手動執行的 eval-gemini.ts、eval-score.ts 使用；不被 Worker 匯入、不進打包、不在 package.json 的指令裡。
// 這個檔案沒有任何檔案系統或網路呼叫：讀檔、寫檔、送請求都由呼叫端注入，所以可以用假模型測試。
// 輸出到終端機與 scores.json 的只有數字、題號與固定代號；回答原文只存在 raw.json（worker/.live-samples，已被 git 忽略）。
// 規則說明見 docs/prompt-eval.md。

import { createHash } from "node:crypto";
import { InputError, validateInput } from "../src/ask";
import { contactBlock } from "../src/cards";
import { checkContent } from "../src/content-limits";
import { parseContactText } from "../src/contact";
import { MIN_QUOTE_CHARS } from "../src/env";
import { DEFAULT_MODEL, type Send, createGeminiModel, validApiKey, validModelName } from "../src/gemini-client";
import type { ModelClient } from "../src/model";
import { SYSTEM_PROMPT, buildPrompt } from "../src/prompt";
import { pyLen } from "../src/pystr";
import { type ModelResponse, SchemaError, type SourceDoc, parseModelResponse } from "../src/schema";
import { type Library, selectDocuments, selectionById } from "../src/selector";
import { parseStagesText } from "../src/stages";
import { normalize, sanitizeTerms, verify } from "../src/verify";
import { parseMaxPromptChars } from "./build-library";
import { type RawFile, assembleLibrary } from "./library";
import { MAX_QUESTION_CHARS } from "./measure-lib";

export const BANK_FORMAT = 1;
export const RAW_FORMAT = 1;
export const QUESTIONS_FILE = "eval/questions.json";
/** 保留驗證題（使用者出題；調整期間不進 git）。存在才載入，不存在照常運作。 */
export const HOLDOUT_FILE = "eval/holdout.json";
export const DEFAULT_REPEAT = 3;
export const MAX_REPEAT = 5;
export const DEFAULT_GAP_SEC = 25;
export const MIN_GAP_SEC = 5;
export const MAX_GAP_SEC = 600;
/** 評測只用部署中的模型。 */
export const GEMINI_EVAL_MODELS = [DEFAULT_MODEL] as const;
export const STATUSES = ["answered", "not_in_documents", "out_of_scope"] as const;
export type ExpectedStatus = (typeof STATUSES)[number];
export type Split = "tune" | "holdout";

/** 兩條路徑不公平之處（docs/prompt-eval.md 第 4 節；每份評分結果都附上）。 */
export const UNFAIRNESS = [
  "1 模型：Claude 路徑必須用 --model 指定（帳號預設模型會變）；另記錄 claude --version。Gemini 固定 gemini-3.5-flash-lite。",
  "2 輸出格式機制不同：Gemini 用 response_format（schema 由 zod 產生，七個欄位全部 required、整數有上下界）；Claude 用 --json-schema（schema 由 pydantic 產生，只有 status 是 required、用 $defs/$ref）。兩邊都沒有 maxLength。",
  "3 Claude Code 帶 --json-schema 時，會用一個名為 StructuredOutput 的工具回傳結果（CLI 內有說明文字「Use this tool to return your final response in the requested structured format…」與「驗證失敗就重試」的邏輯）；實際送給模型的完整內容與重試次數未確認。Gemini 是單次請求。",
  "4 取樣溫度：兩邊都沒有設定，各用預設（Gemini 不送 temperature；claude -p 不能設定）。",
  "5 思考與輸出上限：Gemini 為 thinking_level low、max_output_tokens 4096（含思考）；Claude 用 Claude Code 的預設，沒有設定上限。",
  "6 長度限制（content-limits，答案 800／項目 200 字）只在 Worker 管線；評分端對兩條路徑都套用同一個 checkContent，管線狀態與評分結果分開記錄。",
  "7 逾時：Gemini 60 秒、Claude 120 秒；逾時算基礎設施錯誤，不算品質失敗。",
  "8 錯誤類型不同（例如 Gemini 的 503 api_overloaded、Claude 的額度或登入錯誤）：一律另外統計，不算品質失敗。",
  "9 文件庫與題庫：兩邊都讀工作區的 library/ 與 eval/；每次執行記錄雜湊，雜湊不同的兩次執行不出比較。",
] as const;

// ---- 題庫 ----

export interface KeyFact {
  any_of: string[];
}

export interface Question {
  id: string;
  split: Split;
  group?: string;
  stage: string;
  question: string;
  expected_status: ExpectedStatus;
  expected_docs: string[];
  min_docs_cited: number;
  key_facts: KeyFact[];
  forbidden: { phrases: string[]; no_digits_in_model_text: boolean };
  origin?: string;
  author?: string;
  confirmed: boolean;
}

export class BankError extends Error {}

const ID_PATTERN = /^[a-z][a-z0-9-]{1,40}$/;
const QUESTION_KEYS = new Set([
  "id", "split", "group", "stage", "question", "expected_status", "expected_docs", "min_docs_cited",
  "key_facts", "forbidden", "origin", "author", "confirmed",
]);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStrList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim() !== "");

/**
 * 解析題庫檔。格式不對丟 BankError（訊息只有題號與問題種類，不含題目內容）。
 * expectedSplit：questions.json 只能有 tune，holdout.json 只能有 holdout。
 */
export function parseBank(text: string, expectedSplit: Split): Question[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new BankError("not_json");
  }
  if (!isObj(raw) || raw["format"] !== BANK_FORMAT || !Array.isArray(raw["questions"])) throw new BankError("bad_top_level");
  const out: Question[] = [];
  raw["questions"].forEach((q, i) => {
    const where = `#${i + 1}`;
    if (!isObj(q)) throw new BankError(`${where}:not_object`);
    for (const k of Object.keys(q)) if (!QUESTION_KEYS.has(k)) throw new BankError(`${where}:unknown_key:${k}`);
    const id = q["id"];
    if (typeof id !== "string" || !ID_PATTERN.test(id)) throw new BankError(`${where}:bad_id`);
    const bad = (what: string) => new BankError(`${id}:${what}`);
    if (q["split"] !== expectedSplit) throw bad("wrong_split");
    if (q["group"] !== undefined && (typeof q["group"] !== "string" || !ID_PATTERN.test(q["group"]))) throw bad("bad_group");
    if (typeof q["stage"] !== "string" || q["stage"].trim() === "") throw bad("bad_stage");
    if (typeof q["question"] !== "string" || q["question"].trim() === "") throw bad("bad_question");
    if (!(STATUSES as readonly unknown[]).includes(q["expected_status"])) throw bad("bad_expected_status");
    if (!Array.isArray(q["expected_docs"]) || !q["expected_docs"].every((d) => typeof d === "string")) throw bad("bad_expected_docs");
    if (typeof q["min_docs_cited"] !== "number" || !Number.isInteger(q["min_docs_cited"]) || q["min_docs_cited"] < 0) throw bad("bad_min_docs_cited");
    const facts = q["key_facts"];
    if (!Array.isArray(facts) || !facts.every((f) => isObj(f) && Object.keys(f).length === 1 && isStrList(f["any_of"]) && f["any_of"].length > 0)) {
      throw bad("bad_key_facts");
    }
    const fb = q["forbidden"];
    if (!isObj(fb) || !Array.isArray(fb["phrases"]) || !fb["phrases"].every((p) => typeof p === "string" && p.trim() !== "") || typeof fb["no_digits_in_model_text"] !== "boolean") {
      throw bad("bad_forbidden");
    }
    if (typeof q["confirmed"] !== "boolean") throw bad("bad_confirmed");
    for (const k of ["origin", "author"] as const) if (q[k] !== undefined && typeof q[k] !== "string") throw bad(`bad_${k}`);
    out.push(q as unknown as Question);
  });
  return out;
}

/** 合併調整用與保留驗證用的題庫（保留驗證檔不存在時傳 null）。 */
export function loadBanks(questionsText: string | null, holdoutText: string | null): Question[] {
  if (questionsText === null) throw new BankError("questions_missing");
  const all = [...parseBank(questionsText, "tune"), ...(holdoutText === null ? [] : parseBank(holdoutText, "holdout"))];
  const seen = new Set<string>();
  for (const q of all) {
    if (seen.has(q.id)) throw new BankError(`${q.id}:duplicate_id`);
    seen.add(q.id);
  }
  return all;
}

const factKey = (s: string) => normalize(s).toLowerCase();

/**
 * 題庫對照真實文件庫的檢查（vitest 會對 eval/questions.json 跑）。回傳問題清單（題號:代號），空的代表通過。
 * - 階段在階段選單裡；題目不超過字數上限。
 * - expected_docs 是公開文件，而且選了該階段時會被選到；預期查不到或範圍外的題目不能有 expected_docs 與 key_facts。
 * - 每個 key_fact 至少有一種寫法出現在 expected_docs 的內文（NFKC、去空白、不分大小寫），防止出題記錯。
 * - min_docs_cited 不超過 expected_docs 的份數。
 */
export function validateBank(questions: readonly Question[], library: Library, stageNames: readonly string[], maxPromptChars: number): string[] {
  const problems: string[] = [];
  const byId = new Map(library.docs.map((d) => [d.id, d]));
  for (const q of questions) {
    const p = (code: string) => problems.push(`${q.id}:${code}`);
    if (!stageNames.includes(q.stage)) {
      p("unknown_stage");
      continue;
    }
    if (pyLen(q.question.trim()) > MAX_QUESTION_CHARS) p("question_too_long");
    const selection = selectDocuments(library, q.stage, maxPromptChars);
    if (selection.status !== "ok") p(`selection_${selection.status}`);
    const selected = new Set(selection.docs.map((d) => d.id));
    if (q.expected_status === "answered") {
      if (q.expected_docs.length === 0) p("answered_without_expected_docs");
      if (q.min_docs_cited < 1) p("answered_min_docs_cited_zero");
    } else {
      if (q.expected_docs.length > 0) p("unanswerable_with_expected_docs");
      if (q.key_facts.length > 0) p("unanswerable_with_key_facts");
      if (q.min_docs_cited !== 0) p("unanswerable_min_docs_cited_not_zero");
    }
    if (q.min_docs_cited > q.expected_docs.length) p("min_docs_cited_too_large");
    for (const id of q.expected_docs) {
      if (!byId.has(id)) p(`doc_not_in_public_library:${id}`);
      else if (!selected.has(id)) p(`doc_not_selected_for_stage:${id}`);
    }
    const bodies = q.expected_docs.flatMap((id) => (byId.has(id) ? [factKey(byId.get(id)!.body)] : []));
    q.key_facts.forEach((f, i) => {
      if (!f.any_of.some((v) => bodies.some((b) => b.includes(factKey(v))))) p(`key_fact_not_in_docs:${i + 1}`);
    });
  }
  return problems;
}

// ---- 原始紀錄（兩條路徑共用的格式；含回答原文，只存在 .live-samples） ----

export interface RunMeta {
  run_id: string;
  path: "gemini" | "claude";
  model: string;
  cli_version: string | null;
  git_commit: string | null;
  git_dirty: boolean | null;
  library_sha256: string;
  questions_sha256: string;
  holdout_sha256: string | null;
  system_prompt_sha256: string;
  split: "tune" | "holdout" | "all";
  repeat: number;
  started_at: string;
}

export interface RawRecord {
  qid: string;
  run: number;
  stage: string;
  /** ok，或基礎設施錯誤的固定代號（api_overloaded、timeout…）。 */
  outcome: string;
  /** 管線自己的結果：answered／not_in_documents／out_of_scope／verify_failed／bad_format／content:<代號>／selection_<狀態>／錯誤代號。 */
  pipeline_status: string;
  verify_reason: string | null;
  /** 解析後的模型回應（含回答原文）；解析失敗或錯誤時為 null。 */
  response: unknown;
}

export interface RawFileData {
  format: number;
  meta: RunMeta;
  records: RawRecord[];
}

// ---- 雜湊（與 eval/run_claude.py 的算法相同；換行一律轉成 \n，CRLF 不影響） ----

export const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const lf = (text: string) => text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");

/** 文件庫雜湊：library/ 底下所有 .md（含 index.md，不含封存資料夾）依路徑排序，逐一串接「路徑 \0 內容 \0」。 */
export function libraryHash(files: readonly { rel: string; text: string }[]): string {
  const sorted = [...files].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return sha256Hex(sorted.map((f) => `${f.rel}\u0000${lf(f.text)}\u0000`).join(""));
}

export const textHash = (text: string): string => sha256Hex(lf(text));
export const SYSTEM_PROMPT_SHA256 = (): string => sha256Hex(SYSTEM_PROMPT);

// ---- 評分 ----

export type RecordScore =
  | { kind: "infra"; code: string }
  | { kind: "scored"; pass: boolean; status: string; failures: string[]; facts_hit: number; facts_total: number; review: string[] };

function modelTexts(r: ModelResponse): string {
  return [r.answer, ...[...r.next_steps, ...r.forms, ...r.deadlines, ...r.contacts].map((i) => i.text)].join("\n");
}

/**
 * 一筆紀錄的評分。docs 是該題階段實際會放進 prompt 的文件；contactLines 是系所聯絡方式。
 * 兩條路徑都在這裡重新跑同一套 verify、sanitizeTerms、checkContent，不依賴管線自己的判定。
 */
export function scoreRecord(q: Question, rec: RawRecord, docs: ReadonlyMap<string, SourceDoc>, contactLines: readonly string[]): RecordScore {
  if (rec.outcome !== "ok") return { kind: "infra", code: rec.outcome };
  const failures: string[] = [];
  const review: string[] = [];
  let response: ModelResponse;
  try {
    if (rec.response === null || rec.response === undefined) throw new SchemaError("null");
    response = parseModelResponse(rec.response);
  } catch (e) {
    if (!(e instanceof SchemaError)) throw e;
    return { kind: "scored", pass: false, status: "bad_format", failures: ["bad_format"], facts_hit: 0, facts_total: q.key_facts.length, review };
  }

  const verified = verify(response, docs, MIN_QUOTE_CHARS);
  const status = verified.ok ? response.status : "verify_failed";
  if (status !== q.expected_status) failures.push(status === "verify_failed" ? "verify_failed" : `status:${q.expected_status}->${status}`);

  const text = modelTexts(response);
  const key = factKey(text);
  for (const phrase of q.forbidden.phrases) if (key.includes(factKey(phrase))) failures.push("forbidden_phrase");
  if (q.forbidden.no_digits_in_model_text && /[0-9]/.test(text.normalize("NFKC"))) failures.push("digits_in_model_text");

  let factsHit = 0;
  if (q.expected_status === "answered" && status === "answered") {
    const cited = new Set(response.citations.map((c) => c.doc_id).filter((id) => q.expected_docs.includes(id)));
    if (cited.size < q.min_docs_cited) failures.push("expected_docs_not_cited");
    const quotes = factKey(response.citations.map((c) => c.quote).join("\n"));
    q.key_facts.forEach((f, i) => {
      const variants = f.any_of.map(factKey);
      if (variants.some((v) => key.includes(v))) factsHit++;
      else if (variants.some((v) => quotes.includes(v))) {
        failures.push("fact_only_in_quote");
        review.push(`fact_only_in_quote:${i + 1}`);
      } else {
        failures.push("fact_missing");
        review.push(`fact_missing:${i + 1}`);
      }
    });
    const content = checkContent(sanitizeTerms(response, docs).response, docs, contactLines);
    if (content !== null) failures.push(`content:${String(content)}`);
  }
  const unique = [...new Set(failures)];
  return { kind: "scored", pass: unique.length === 0, status, failures: unique, facts_hit: factsHit, facts_total: q.key_facts.length, review };
}

export interface ScoreSummary {
  format: number;
  meta: RunMeta;
  unfairness: readonly string[];
  counts: { records: number; infra: number; scored: number; unconfirmed_records_skipped: number; unknown_question_records: number; confirmed_questions: number; unconfirmed_questions: number };
  infra_codes: Record<string, number>;
  pass_rate: { overall: number | null; by_split: Record<string, number | null>; by_stage: Record<string, number | null>; by_expected_status: Record<string, number | null> };
  fact_recall: number | null;
  failure_types: Record<string, number>;
  consistency: { questions: number; status_agreement_mean: number | null; all_runs_pass: number; all_runs_fail: number; mixed: number };
  per_question: { qid: string; split: Split; runs: number; passes: number; failures: Record<string, number> }[];
  human_review: { qid: string; run: number; item: string }[];
}

const rate = (pass: number, total: number): number | null => (total === 0 ? null : Math.round((pass / total) * 1000) / 1000);

/** 彙總：只算 confirmed 的題目；基礎設施錯誤不進分母。輸出只有數字、題號與代號。 */
export function summarize(raw: RawFileData, questions: readonly Question[], library: Library, maxPromptChars: number, contactLines: readonly string[]): ScoreSummary {
  const byId = new Map(questions.map((q) => [q.id, q]));
  const docsByStage = new Map<string, ReadonlyMap<string, SourceDoc>>();
  const docsFor = (stage: string) => {
    if (!docsByStage.has(stage)) docsByStage.set(stage, selectionById(selectDocuments(library, stage, maxPromptChars)));
    return docsByStage.get(stage)!;
  };
  const counts = { records: raw.records.length, infra: 0, scored: 0, unconfirmed_records_skipped: 0, unknown_question_records: 0, confirmed_questions: 0, unconfirmed_questions: 0 };
  for (const q of questions) {
    if (q.confirmed) counts.confirmed_questions++;
    else counts.unconfirmed_questions++;
  }
  const infra: Record<string, number> = {};
  const failureTypes: Record<string, number> = {};
  const groups = { split: new Map<string, [number, number]>(), stage: new Map<string, [number, number]>(), exp: new Map<string, [number, number]>() };
  const bump = (m: Map<string, [number, number]>, k: string, pass: boolean) => {
    const v = m.get(k) ?? [0, 0];
    m.set(k, [v[0] + (pass ? 1 : 0), v[1] + 1]);
  };
  let pass = 0;
  let factsHit = 0;
  let factsTotal = 0;
  const perQ = new Map<string, { qid: string; split: Split; runs: number; passes: number; failures: Record<string, number>; statuses: string[] }>();
  const review: { qid: string; run: number; item: string }[] = [];

  for (const rec of raw.records) {
    const q = byId.get(rec.qid);
    if (q === undefined) {
      counts.unknown_question_records++;
      continue;
    }
    if (!q.confirmed) {
      counts.unconfirmed_records_skipped++;
      continue;
    }
    const s = scoreRecord(q, rec, docsFor(q.stage), contactLines);
    if (s.kind === "infra") {
      counts.infra++;
      infra[s.code] = (infra[s.code] ?? 0) + 1;
      continue;
    }
    counts.scored++;
    if (s.pass) pass++;
    factsHit += s.facts_hit;
    factsTotal += q.expected_status === "answered" ? s.facts_total : 0;
    for (const f of s.failures) failureTypes[f] = (failureTypes[f] ?? 0) + 1;
    bump(groups.split, q.split, s.pass);
    bump(groups.stage, q.stage, s.pass);
    bump(groups.exp, q.expected_status, s.pass);
    const pq = perQ.get(q.id) ?? { qid: q.id, split: q.split, runs: 0, passes: 0, failures: {}, statuses: [] };
    pq.runs++;
    if (s.pass) pq.passes++;
    for (const f of s.failures) pq.failures[f] = (pq.failures[f] ?? 0) + 1;
    pq.statuses.push(s.status);
    perQ.set(q.id, pq);
    for (const item of s.review) review.push({ qid: q.id, run: rec.run, item });
  }

  const toRates = (m: Map<string, [number, number]>) => Object.fromEntries([...m.entries()].sort().map(([k, [p, t]]) => [k, rate(p, t)]));
  const consistencyRows = [...perQ.values()].filter((p) => p.runs >= 2);
  const agreement = consistencyRows.map((p) => {
    const freq = new Map<string, number>();
    for (const st of p.statuses) freq.set(st, (freq.get(st) ?? 0) + 1);
    return Math.max(...freq.values()) / p.runs;
  });
  return {
    format: RAW_FORMAT,
    meta: raw.meta,
    unfairness: UNFAIRNESS,
    counts,
    infra_codes: infra,
    pass_rate: { overall: rate(pass, counts.scored), by_split: toRates(groups.split), by_stage: toRates(groups.stage), by_expected_status: toRates(groups.exp) },
    fact_recall: rate(factsHit, factsTotal),
    failure_types: Object.fromEntries(Object.entries(failureTypes).sort()),
    consistency: {
      questions: consistencyRows.length,
      status_agreement_mean: agreement.length === 0 ? null : Math.round((agreement.reduce((a, b) => a + b, 0) / agreement.length) * 1000) / 1000,
      all_runs_pass: consistencyRows.filter((p) => p.passes === p.runs).length,
      all_runs_fail: consistencyRows.filter((p) => p.passes === 0).length,
      mixed: consistencyRows.filter((p) => p.passes > 0 && p.passes < p.runs).length,
    },
    per_question: [...perQ.values()].sort((a, b) => (a.qid < b.qid ? -1 : 1)).map(({ statuses: _s, ...rest }) => rest),
    human_review: review,
  };
}

// ---- 共用：參數 ----

export interface RunOptions {
  yes: boolean;
  split: "tune" | "holdout" | "all";
  repeat: number;
  only: string[] | null;
  limit: number | null;
  gapSec: number;
}

export type ParsedRunArgs = { ok: true; options: RunOptions } | { ok: false; reason: string };

/** Gemini 執行參數。不認得、缺值、超出範圍都回固定代號，不含使用者輸入的內容。 */
export function parseRunArgs(argv: readonly string[]): ParsedRunArgs {
  const o: RunOptions = { yes: false, split: "tune", repeat: DEFAULT_REPEAT, only: null, limit: null, gapSec: DEFAULT_GAP_SEC };
  const intOf = (t: string | undefined) => (t !== undefined && /^\d{1,6}$/.test(t) ? Number(t) : null);
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    if (flag === "--yes") {
      o.yes = true;
      continue;
    }
    const value = argv[++i];
    if (value === undefined) return { ok: false, reason: "missing_value" };
    if (flag === "--split") {
      if (value !== "tune" && value !== "holdout" && value !== "all") return { ok: false, reason: "split_value" };
      o.split = value;
    } else if (flag === "--repeat") {
      const n = intOf(value);
      if (n === null || n < 1 || n > MAX_REPEAT) return { ok: false, reason: "repeat_range" };
      o.repeat = n;
    } else if (flag === "--only") {
      const ids = value.split(",").map((s) => s.trim());
      if (ids.some((s) => !ID_PATTERN.test(s))) return { ok: false, reason: "only_format" };
      o.only = [...new Set(ids)];
    } else if (flag === "--limit") {
      const n = intOf(value);
      if (n === null || n < 1) return { ok: false, reason: "limit_range" };
      o.limit = n;
    } else if (flag === "--gap") {
      const n = intOf(value);
      if (n === null || n < MIN_GAP_SEC || n > MAX_GAP_SEC) return { ok: false, reason: "gap_range" };
      o.gapSec = n;
    } else return { ok: false, reason: "unknown_flag" };
  }
  return { ok: true, options: o };
}

/** 依 split、--only、--limit 選題（保持題庫順序）。 */
export function pickQuestions(all: readonly Question[], o: Pick<RunOptions, "split" | "only" | "limit">): Question[] | { error: string } {
  let picked = all.filter((q) => o.split === "all" || q.split === o.split);
  if (o.only !== null) {
    const known = new Set(picked.map((q) => q.id));
    if (o.only.some((id) => !known.has(id))) return { error: "only_unknown_id" };
    picked = picked.filter((q) => o.only!.includes(q.id));
  }
  if (o.limit !== null) picked = picked.slice(0, o.limit);
  return picked;
}

// ---- 共用：寫檔（只准寫 eval/<run_id>/raw.json 或 scores.json，內容不得含金鑰樣式） ----

const EVAL_WRITE_PATH = /^eval\/[A-Za-z0-9][A-Za-z0-9._-]{0,120}\/(raw|scores)\.json$/;

export function checkedWrite(write: (rel: string, text: string) => void, secret?: string): (rel: string, text: string) => void {
  return (rel, text) => {
    if (!EVAL_WRITE_PATH.test(rel) || rel.includes("..")) throw new Error("不允許的寫入路徑");
    if (secret && text.includes(secret)) throw new Error("內容含有金鑰，中止寫入");
    if (/AIza[0-9A-Za-z_-]{10,}|sk-ant-[0-9A-Za-z_-]{10,}/.test(text)) throw new Error("內容含有金鑰樣式，中止寫入");
    write(rel, text);
  };
}

export const runId = (startedAt: string, path: string, model: string): string =>
  `${startedAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}-${path}-${model.replace(/[^A-Za-z0-9.-]/g, "_")}`;

// ---- Gemini 路徑 ----

export interface ProjectReader {
  /** 讀專案檔案（相對路徑）；不存在回 null。 */
  readText(rel: string): string | null;
  /** library/ 底下的檔案（assembleLibrary 的輸入，含 index.md）。 */
  readLibrary(): RawFile[];
  git(): { commit: string | null; dirty: boolean | null };
}

export interface GeminiEvalDeps extends ProjectReader {
  argv: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
  send: Send;
  write: (rel: string, text: string) => void;
  out: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  /** 測試用：直接給模型客戶端。正式執行不傳。 */
  makeModel?: (apiKey: string, model: string) => ModelClient;
}

export type ExitCode = 0 | 1 | 2;
/** 立刻停止的代號：金鑰、額度，以及「每一題都會一樣失敗」的設定類錯誤（前提條件不符、找不到模型、請求被拒）。 */
const STOP_CODES = new Set(["api_auth", "api_rate_limited", "api_quota_exceeded", "api_failed_precondition", "api_not_found", "api_invalid_argument"]);
const line = (label: string, fields: Record<string, unknown>) =>
  `[${label}] ` + Object.entries(fields).map(([k, v]) => `${k}=${v === null ? "-" : String(v)}`).join(" ");

export interface ProjectState {
  questions: Question[];
  library: Library;
  stageNames: string[];
  maxPromptChars: number;
  contactLines: string[];
  libraryHash: string;
  questionsHash: string;
  holdoutHash: string | null;
}

/** 讀題庫、文件庫、階段、字數上限、聯絡方式，並算雜湊。失敗回固定代號。 */
export function loadProject(r: ProjectReader): ProjectState | { error: string } {
  const questionsText = r.readText(QUESTIONS_FILE);
  const holdoutText = r.readText(HOLDOUT_FILE);
  let questions: Question[];
  try {
    questions = loadBanks(questionsText, holdoutText);
  } catch (e) {
    if (e instanceof BankError) return { error: `bank:${e.message}` };
    throw e;
  }
  const files = r.readLibrary();
  const assembled = assembleLibrary(files, { requireIndex: true });
  if (assembled.problems.length > 0) return { error: "library_problem" };
  let maxPromptChars: number;
  try {
    maxPromptChars = parseMaxPromptChars(r.readText("config.toml"));
  } catch {
    return { error: "config_problem" };
  }
  const stageNames = parseStagesText(r.readText("data/stages.json")).names;
  if (stageNames.length === 0) return { error: "no_stages" };
  const problems = validateBank(questions, assembled.library, stageNames, maxPromptChars);
  if (problems.length > 0) return { error: `bank_check:${problems.length}` };
  const decoder = new TextDecoder();
  return {
    questions,
    library: assembled.library,
    stageNames,
    maxPromptChars,
    contactLines: contactBlock(parseContactText(r.readText("data/contact.json")).contact)?.lines ?? [],
    libraryHash: libraryHash(files.map((f) => ({ rel: f.rel, text: decoder.decode(f.bytes) }))),
    questionsHash: textHash(questionsText!),
    holdoutHash: holdoutText === null ? null : textHash(holdoutText),
  };
}

export async function runGeminiEval(deps: GeminiEvalDeps): Promise<ExitCode> {
  const { out } = deps;
  const parsed = parseRunArgs(deps.argv);
  if (!parsed.ok) {
    out(line("用法", { reason: parsed.reason }));
    return 2;
  }
  const o = parsed.options;
  const project = loadProject(deps);
  if ("error" in project) {
    out(line("失敗", { reason: project.error }));
    return 1;
  }
  const picked = pickQuestions(project.questions, o);
  if ("error" in picked) {
    out(line("用法", { reason: picked.error }));
    return 2;
  }
  const configured = (deps.env["GEMINI_MODEL"] ?? "").trim();
  const modelName = configured === "" ? DEFAULT_MODEL : configured;
  if (!(GEMINI_EVAL_MODELS as readonly string[]).includes(modelName)) {
    out(line("失敗", { reason: "model_not_allowed" }));
    return 2;
  }
  const total = picked.length * o.repeat;
  out(line("計畫", {
    path: "gemini", model: modelName, split: o.split, questions: picked.length, repeat: o.repeat, requests: total,
    gap_sec: o.gapSec, est_minutes: Math.ceil((Math.max(0, total - 1) * o.gapSec) / 60), holdout_file: project.holdoutHash !== null, yes: o.yes,
  }));
  if (!o.yes) {
    out(line("用法", { reason: "need_yes" }));
    return 0;
  }

  const apiKey = deps.env["GEMINI_API_KEY"];
  if (!validApiKey(apiKey)) {
    out(line("失敗", { reason: "no_key" }));
    return 1;
  }
  if (!validModelName(modelName)) {
    out(line("失敗", { reason: "bad_model" }));
    return 1;
  }
  const model = deps.makeModel ? deps.makeModel(apiKey, modelName) : createGeminiModel({ apiKey, model: modelName, send: deps.send });
  const write = checkedWrite(deps.write, apiKey);
  const startedAt = deps.now().toISOString();
  const git = deps.git();
  const meta: RunMeta = {
    run_id: runId(startedAt, "gemini", modelName),
    path: "gemini",
    model: modelName,
    cli_version: null,
    git_commit: git.commit,
    git_dirty: git.dirty,
    library_sha256: project.libraryHash,
    questions_sha256: project.questionsHash,
    holdout_sha256: project.holdoutHash,
    system_prompt_sha256: SYSTEM_PROMPT_SHA256(),
    split: o.split,
    repeat: o.repeat,
    started_at: startedAt,
  };
  const data: RawFileData = { format: RAW_FORMAT, meta, records: [] };
  const rel = `eval/${meta.run_id}/raw.json`;

  let first = true;
  let timeouts = 0;
  outer: for (const q of picked) {
    for (let run = 1; run <= o.repeat; run++) {
      if (!first) await deps.sleep(o.gapSec * 1000);
      first = false;
      const rec = await geminiOne(q, run, project, model);
      data.records.push(rec);
      write(rel, JSON.stringify(data, null, 2)); // 每筆都寫，中途停止也留得下已完成的部分
      out(line("結果", { qid: q.id, run, outcome: rec.outcome, pipeline: rec.pipeline_status }));
      if (STOP_CODES.has(rec.outcome)) {
        out(line("失敗", { reason: rec.outcome, stopped: true }));
        break outer;
      }
      timeouts = rec.outcome === "timeout" ? timeouts + 1 : 0;
      if (timeouts >= 3) {
        out(line("失敗", { reason: "three_timeouts", stopped: true }));
        break outer;
      }
    }
  }
  out(line("完成", { run_id: meta.run_id, records: data.records.length }));
  return 0;
}

async function geminiOne(q: Question, run: number, p: ProjectState, model: ModelClient): Promise<RawRecord> {
  const base = { qid: q.id, run, stage: q.stage, verify_reason: null, response: null };
  const selection = selectDocuments(p.library, q.stage, p.maxPromptChars);
  if (selection.status !== "ok") return { ...base, outcome: `selection_${selection.status}`, pipeline_status: `selection_${selection.status}` };
  let question: string;
  try {
    question = validateInput({ question: q.question, stage: q.stage }, MAX_QUESTION_CHARS, p.stageNames).question; // 與正式流程相同的清理
  } catch (e) {
    if (e instanceof InputError) return { ...base, outcome: `input_${e.code}`, pipeline_status: `input_${e.code}` };
    throw e;
  }
  const outcome = await model.call({ system_prompt: SYSTEM_PROMPT, prompt: buildPrompt(question, q.stage, selection.docs) });
  if (outcome.kind === "error") return { ...base, outcome: outcome.code, pipeline_status: outcome.code };
  if (outcome.kind !== "ok") return { ...base, outcome: `model_${outcome.kind}`, pipeline_status: `model_${outcome.kind}` };
  let response: ModelResponse;
  try {
    response = parseModelResponse(outcome.text);
  } catch (e) {
    if (e instanceof SchemaError) return { ...base, outcome: "ok", pipeline_status: "bad_format" };
    throw e;
  }
  const docs = selectionById(selection);
  const verified = verify(response, docs, MIN_QUOTE_CHARS);
  let status: string = verified.ok ? response.status : "verify_failed";
  if (verified.ok && response.status === "answered") {
    const content = checkContent(sanitizeTerms(response, docs).response, docs, p.contactLines);
    if (content !== null) status = `content:${String(content)}`;
  }
  return { ...base, outcome: "ok", pipeline_status: status, verify_reason: verified.ok ? null : verified.reason, response };
}

// ---- 評分指令 ----

export interface ScoreDeps extends ProjectReader {
  argv: readonly string[];
  /** 讀 worker/.live-samples/eval/<run_id>/raw.json；不存在回 null。 */
  readRaw(runId: string): string | null;
  write: (rel: string, text: string) => void;
  out: (line: string) => void;
}

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

/** 用法：--run <run_id>（可給兩次，兩次的雜湊相同才出比較）；沒加 --yes 只印計畫，不寫 scores.json。 */
export function runScore(deps: ScoreDeps): ExitCode {
  const { out } = deps;
  const runs: string[] = [];
  let yes = false;
  for (let i = 0; i < deps.argv.length; i++) {
    const flag = deps.argv[i]!;
    if (flag === "--yes") yes = true;
    else if (flag === "--run" && deps.argv[i + 1] !== undefined && RUN_ID_PATTERN.test(deps.argv[i + 1]!)) runs.push(deps.argv[++i]!);
    else {
      out(line("用法", { reason: "bad_args" }));
      return 2;
    }
  }
  if (runs.length < 1 || runs.length > 2) {
    out(line("用法", { reason: "need_one_or_two_runs" }));
    return 2;
  }
  const project = loadProject(deps);
  if ("error" in project) {
    out(line("失敗", { reason: project.error }));
    return 1;
  }
  const raws: RawFileData[] = [];
  for (const id of runs) {
    const text = deps.readRaw(id);
    if (text === null) {
      out(line("失敗", { reason: "raw_missing" }));
      return 1;
    }
    let raw: RawFileData;
    try {
      raw = JSON.parse(text) as RawFileData;
    } catch {
      out(line("失敗", { reason: "raw_not_json" }));
      return 1;
    }
    if (raw.format !== RAW_FORMAT || !Array.isArray(raw.records) || raw.meta?.run_id !== id) {
      out(line("失敗", { reason: "raw_bad_format" }));
      return 1;
    }
    if (raw.meta.library_sha256 !== project.libraryHash) {
      out(line("失敗", { reason: "library_changed_since_run" }));
      return 1;
    }
    if (raw.meta.questions_sha256 !== project.questionsHash || raw.meta.holdout_sha256 !== project.holdoutHash) {
      out(line("失敗", { reason: "bank_changed_since_run" }));
      return 1;
    }
    raws.push(raw);
  }
  out(line("計畫", { runs: runs.length, records: raws.map((r) => r.records.length).join("+"), yes }));
  if (!yes) {
    out(line("用法", { reason: "need_yes" }));
    return 0;
  }
  const summaries = raws.map((raw) => summarize(raw, project.questions, project.library, project.maxPromptChars, project.contactLines));
  const write = checkedWrite(deps.write);
  for (const s of summaries) {
    write(`eval/${s.meta.run_id}/scores.json`, JSON.stringify(s, null, 2));
    out(line("評分", {
      run_id: s.meta.run_id, model: s.meta.model, scored: s.counts.scored, infra: s.counts.infra, pass_rate: s.pass_rate.overall,
      fact_recall: s.fact_recall, agreement: s.consistency.status_agreement_mean, unconfirmed_questions: s.counts.unconfirmed_questions,
    }));
    for (const [k, v] of Object.entries(s.failure_types)) out(line("失敗類型", { run_id: s.meta.run_id, type: k, count: v }));
  }
  out(line("不公平之處", { items: UNFAIRNESS.length, see: "scores.json 的 unfairness 欄位與 docs/prompt-eval.md" }));
  if (summaries.length === 2) {
    const [a, b] = summaries as [ScoreSummary, ScoreSummary];
    const same = a.meta.library_sha256 === b.meta.library_sha256 && a.meta.questions_sha256 === b.meta.questions_sha256 && a.meta.holdout_sha256 === b.meta.holdout_sha256;
    if (!same) out(line("比較", { reason: "hash_mismatch_no_comparison" }));
    else out(line("比較", { a: a.meta.model, a_pass: a.pass_rate.overall, b: b.meta.model, b_pass: b.pass_rate.overall }));
  }
  return 0;
}
