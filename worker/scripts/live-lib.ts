// 階段 5「真實呼叫驗證」的邏輯（不含任何對外連線、環境變數、檔案系統或 console）。
//
// 這個檔案只依賴「傳進來的東西」：環境變數（一個普通物件）、send（送出請求的函式）、io（寫檔與讀假文件庫）、
// out（輸出一行文字）。所以離線測試可以用假的 send 完整重現每一個步驟，不碰網路也不碰 .dev.vars。
// 真正接上網路與檔案的是 live-check.ts（只由使用者手動執行，不被 Vitest、不被任何 npm 指令自動執行）。
//
// 不外洩的做法：
// 1. 所有輸出都經過 Reporter：標籤是固定清單，欄位值只接受數字、布林與「像代號的短字串」
//    （英數與底線、最長 40 字元、不含金鑰、不以 AIza 開頭）。錯誤訊息、回應文字、例外訊息一律印不出來。
// 2. 所有寫檔都經過 safeWrite：路徑只能是 raw/ 或 clean/ 底下的 .json；內容先把金鑰整串與 AIza… 樣式換掉，
//    換完還找得到金鑰就中止、不寫。
// 3. 金鑰只放進 x-goog-api-key 標頭（buildRequestHeaders），不進網址、不進本文、不進輸出。

import { pyLen } from "../src/pystr";
import { SYSTEM_PROMPT, buildPrompt } from "../src/prompt";
import { MIN_QUOTE_CHARS } from "../src/env";
import {
  DEFAULT_MODEL,
  GEMINI_ENDPOINT,
  REQUEST_TIMEOUT_MS,
  type Send,
  buildRequestBody,
  buildRequestHeaders,
  classifyHttpFailure,
  createGeminiModel,
  validApiKey,
  validModelName,
} from "../src/gemini-client";
import { parseModelResponse } from "../src/schema";
import { type Library, type LibraryDoc, selectDocuments, selectionById, toSourceDoc } from "../src/selector";
import { verify } from "../src/verify";
import { type RawFile, assembleLibrary } from "./library";
import { type E2EExtras, type E2ETools, runE2E } from "./live-e2e";
import { questionById } from "./live-questions";

// ---- 常數 ----

/** 免費層每分鐘 token（AI Studio 顯示，使用者提供）與全站每分鐘次數（wrangler.jsonc）。 */
export const FREE_TIER_TPM = 250_000;
export const GLOBAL_PER_MINUTE = 8;
/** 每次請求的輸入要小於這個數字（約 31,250 token），才能在全站每分鐘最多 8 次時不超過免費 TPM。 */
export const TOKEN_BUDGET_PER_REQUEST = Math.floor(FREE_TIER_TPM / GLOBAL_PER_MINUTE);

const SHORT_TIMEOUT_MS = 30_000;
const ERROR_BODY_LIMIT = 64 * 1024;
const MAX_COUNT_SCENARIOS = 5; // 沒選階段 1 個，加最多 4 個階段；另外 1 次量規則文字本身，所以最多 6 次 countTokens
const SAMPLE_BODY_LIMIT = 2 * 1024 * 1024;

export const QUESTION = "口試申請表要在什麼時候送出？";
const COUNT_QUESTION = "（量測用）口試申請表要什麼時候送？";

/** 步驟 3 用的虛構文件。內容完全是編的，不含任何個資，所以模型的輸出文字可以原樣留在樣本裡。 */
export const FAKE_DOC: LibraryDoc = {
  id: "live-fake-sop",
  title: "（驗證用）虛構的口試辦理須知",
  source: "階段 5 驗證用的虛構文件，非系辦正式文件",
  version_date: "2025-09-01",
  stages: [],
  path: "live-fake-sop.md",
  body:
    "這是專門用來驗證 API 的虛構文件，內容與任何真實辦法無關。\n" +
    "口試申請應於口試日前 14 日內，備妥下列文件，送交系辦：(1) 口試申請表 (2) 論文初稿。\n" +
    "口試通過後，請於一個月內完成論文修訂，並將修訂說明交給指導教授簽名確認。\n" +
    "本須知只用於測試，若與正式規定不同，一律以系辦公告為準。",
};
/** 虛構文件裡逐字存在、長度足夠的片段（離線測試用它組出會通過出處驗證的假回應）。 */
export const FAKE_DOC_QUOTE = "口試申請應於口試日前 14 日內，備妥下列文件，送交系辦";

// ---- 型別 ----

export interface LiveInit {
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  /**
   * 遇到重新導向就當作失敗，避免把金鑰標頭轉發到別處。
   * 腳本自己發的請求用 "error"（Node 支援）；轉交正式客戶端發的請求是 "manual"（workerd 不支援 "error"），所以型別兩種都收。
   */
  redirect: "error" | "manual";
}
export type LiveSend = (url: string, init: LiveInit) => Promise<Response>;

export interface LiveIO {
  /** 寫到 worker/.live-samples/<rel>。rel 已經過 safeWrite 檢查。 */
  write(rel: string, text: string): void;
  /** 讀假文件庫（tests/fixtures/library_ok）的所有檔案，相對路徑用「/」。 */
  readFixtureLibrary(): RawFile[];
  /** 讀 clean/ 底下的檔案（第 4、5 步的進度與彙總）；不存在回 null。raw/ 不會被讀。 */
  read?(rel: string): string | null;
}

export interface LiveDeps {
  env: Readonly<Record<string, string | undefined>>;
  send: LiveSend;
  io: LiveIO;
  /** 輸出一行文字（含換行）。 */
  out: (text: string) => void;
  /** 使用者有沒有加 --yes。 */
  yes: boolean;
  /** 測試可以覆寫逾時的做法；預設用下面的 SignalScope（自己建立、結束時一定清除計時器）。 */
  makeSignal?: (ms: number) => AbortSignal;
  /** 測試可以換成會記帳的計時器，確認結束時沒有遺留。 */
  timers?: Timers;
  /** 第 4、5 步與 report 用的設定（時鐘、等待、題數上限、模型覆寫…）。 */
  e2e?: E2EExtras;
}

// ---- 逾時：自己建立計時器，結束時一定清除（不用 AbortSignal.timeout，才知道有沒有遺留） ----

export interface Timers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const GLOBAL_TIMERS: Timers = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};

export interface SignalScope {
  makeSignal(ms: number): AbortSignal;
  /** 清除所有還沒觸發的計時器。runStep 結束時一定會呼叫。 */
  dispose(): void;
}

export function createSignalScope(timers: Timers = GLOBAL_TIMERS): SignalScope {
  const active = new Set<unknown>();
  return {
    makeSignal(ms) {
      const controller = new AbortController();
      const handle = timers.setTimeout(() => {
        active.delete(handle);
        controller.abort(new DOMException("逾時", "TimeoutError"));
      }, ms);
      active.add(handle);
      return controller.signal;
    },
    dispose() {
      for (const handle of active) timers.clearTimeout(handle);
      active.clear();
    },
  };
}

/** 結束碼：0 成功、1 失敗、2 沒有執行（缺金鑰、沒加 --yes、不認得的步驟）。 */
export type ExitCode = 0 | 1 | 2;

// ---- 輸出：只能印固定標籤與「安全的值」 ----

const LABELS = [
  "金鑰", "計畫", "進度", "報告", "步驟 4", "步驟 5", "步驟 1", "步驟 1 備援", "步驟 2", "步驟 2 規則文字", "步驟 2 總結", "步驟 3", "步驟 3 回應", "步驟 3 檢查", "樣本", "失敗", "用法",
] as const;
export type Label = (typeof LABELS)[number];

const SAFE_TOKEN = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

export interface Reporter {
  report(label: Label, fields?: Record<string, unknown>): void;
  /** 取出單一值的安全字串（測試用）。 */
  safe(value: unknown): string;
}

export function createReporter(out: (text: string) => void, secret?: string): Reporter {
  const HIDDEN = "已隱藏";
  const safe = (value: unknown): string => {
    if (typeof value === "number") return Number.isFinite(value) ? String(value) : HIDDEN;
    if (typeof value === "boolean") return String(value);
    if (value === null || value === undefined) return "null";
    if (Array.isArray(value)) return value.slice(0, 20).map(safe).join(",") || "empty";
    if (typeof value !== "string") return HIDDEN;
    if (!SAFE_TOKEN.test(value)) return HIDDEN;
    if (/aiza/i.test(value)) return HIDDEN;
    if (secret && secret.length > 0 && value.includes(secret)) return HIDDEN;
    return value;
  };
  return {
    safe,
    report(label, fields = {}) {
      if (!(LABELS as readonly string[]).includes(label)) throw new Error("不認得的標籤");
      const pairs = Object.entries(fields).map(([k, v]) => `${k}=${safe(v)}`);
      out(`[${label}] ${pairs.join(" ")}`.trimEnd() + "\n");
    },
  };
}

// ---- 去識別與寫檔 ----

const GOOGLE_KEY_SHAPE = /AIza[0-9A-Za-z_-]{10,}/g;

/** 把金鑰整串與 AIza… 樣式換成 [REDACTED]。 */
export function redactText(text: string, secret?: string): string {
  let result = text;
  if (secret && secret.length > 0) result = result.split(secret).join("[REDACTED]");
  return result.replace(GOOGLE_KEY_SHAPE, "[REDACTED]");
}

const WRITE_PATH = /^(raw|clean)\/[a-z0-9][a-z0-9._-]*\.json$/; // 第 4、5 步的檔名（e2e-a1_01-p1-flash_lite.json）也符合

export function makeSafeWrite(io: LiveIO, secret?: string): (rel: string, text: string) => void {
  return (rel, text) => {
    if (!WRITE_PATH.test(rel) || rel.includes("..")) throw new Error("不允許的寫入路徑");
    const cleaned = redactText(text, secret);
    if (secret && cleaned.includes(secret)) throw new Error("內容仍含有金鑰，中止寫入");
    if (/AIza[0-9A-Za-z_-]{10,}/.test(cleaned)) throw new Error("內容仍含有金鑰樣式，中止寫入");
    io.write(rel, cleaned);
  };
}

/** 值可以原樣保留的欄位（都是 API 的固定列舉或型別名稱）。 */
const KEEP_ENUM_KEYS = new Set(["type", "status", "role", "model", "mime_type", "object", "code", "reason", "service_tier"]);
const KEEP_ENUM_VALUE = /^[A-Za-z0-9_.\/-]{1,60}$/;
const TIME_KEY = /(time|created|updated|seconds|nanos|date)/i;

/**
 * 去識別：保留欄位結構、型別、列舉值與用量數字。
 * - 列舉欄位（type、status、role、model…）的字串原樣保留。
 * - text 欄位原樣保留（步驟 3 的問題與文件都是虛構的，模型輸出沒有個資；人工檢查後才會進 repo）。
 * - 其他字串（id、signature、message…）換成 <string:字數>。
 * - 時間相關的數字換成 0。
 */
export interface DeidentifyOptions {
  /**
   * 保留 `message` 欄位的文字（錯誤本文用，診斷需要）：先把金鑰整串與 AIza… 樣式去除，再截到 500 字元。
   * 順序不能反過來：先截斷可能把金鑰切成片段，之後就認不出來了。
   */
  keepMessages?: boolean;
}

export const MESSAGE_LIMIT = 500;

export function deidentify(value: unknown, key = "", secret?: string, options: DeidentifyOptions = {}): unknown {
  if (Array.isArray(value)) return value.map((v) => deidentify(v, key, secret, options));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, deidentify(v, k, secret, options)]));
  }
  if (typeof value === "string") {
    if (key === "text") return redactText(value, secret);
    if (options.keepMessages === true && key === "message") return Array.from(redactText(value, secret)).slice(0, MESSAGE_LIMIT).join("");
    if (KEEP_ENUM_KEYS.has(key) && KEEP_ENUM_VALUE.test(value) && !/aiza/i.test(value)) return value;
    return `<string:${Array.from(value).length}>`;
  }
  if (typeof value === "number") return TIME_KEY.test(key) ? 0 : value;
  return value;
}

// ---- 讀回應與分類失敗 ----

type CallResult =
  | { kind: "http"; status: number; text: string }
  | { kind: "net"; reason: "timeout" | "network_error" };

function isTimeoutLike(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  const name = typeof error === "object" && error !== null ? (error as { name?: unknown }).name : undefined;
  return name === "TimeoutError" || name === "AbortError";
}

/** 讀回應本文，最多 limit 位元組。不論怎麼結束（讀完、超過上限、出錯），都會取消沒讀完的串流。 */
export async function readLimited(response: Response, limit: number): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) break;
      chunks.push(value);
    }
  } finally {
    // 不能 await：tee 出來的分支要等「另一個分支也取消」才會完成，這裡等的話會卡死
    void reader.cancel().catch(() => undefined);
  }
  const bytes = new Uint8Array(chunks.reduce((sum, c) => sum + c.byteLength, 0));
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** 沒人讀的本文要取消，連線才會放掉。已經鎖住（有人正在讀）的不動。 */
export function discardBody(response: Response | undefined): void {
  const body = response?.body;
  // 同樣不 await（理由見 readLimited）；已經讀完或取消的串流，cancel 是空操作
  if (body && !body.locked) void body.cancel().catch(() => undefined);
}

async function callOnce(deps: LiveDeps, apiKey: string, method: "GET" | "POST", url: string, body?: unknown): Promise<CallResult> {
  const signal = (deps.makeSignal ?? createSignalScope().makeSignal)(SHORT_TIMEOUT_MS);
  let response: Response | undefined;
  try {
    const init: LiveInit = { method, headers: buildRequestHeaders(apiKey), signal, redirect: "error" };
    if (body !== undefined) init.body = JSON.stringify(body);
    response = await deps.send(url, init);
    const text = await readLimited(response, ERROR_BODY_LIMIT);
    return { kind: "http", status: response.status, text };
  } catch (error) {
    return { kind: "net", reason: isTimeoutLike(error, signal) ? "timeout" : "network_error" };
  } finally {
    discardBody(response);
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function field(obj: unknown, key: string): unknown {
  return typeof obj === "object" && obj !== null ? (obj as Record<string, unknown>)[key] : undefined;
}

/** 失敗時要顯示的欄位：狀態碼、我們的對應代號、Google 的 error.code／error.status（只在像代號時才印得出來）。 */
function failureFields(result: CallResult): Record<string, unknown> {
  if (result.kind === "net") return { network: result.reason };
  const error = field(parseJson(result.text), "error");
  const code = field(error, "code");
  const gstatus = field(error, "status");
  return {
    http: result.status,
    mapped: classifyHttpFailure(result.status, result.text),
    google_code: typeof code === "string" ? code.toLowerCase().replace(/[^a-z0-9_]/g, "_") : code,
    google_status: typeof gstatus === "string" ? gstatus.toLowerCase().replace(/[^a-z0-9_]/g, "_") : gstatus,
  };
}

function apiBase(): string {
  return `${new URL(GEMINI_ENDPOINT).origin}/v1beta`;
}

function chosenModel(deps: LiveDeps): string {
  const override = deps.e2e?.model;
  if (override !== undefined && validModelName(override)) return override;
  const fromEnv = deps.env["GEMINI_MODEL"]?.trim();
  return fromEnv && validModelName(fromEnv) ? fromEnv : DEFAULT_MODEL;
}

// ---- 步驟 1：驗證金鑰與網路（不生成） ----

async function step1(deps: LiveDeps, r: Reporter, apiKey: string): Promise<ExitCode> {
  const model = chosenModel(deps);
  r.report("計畫", { step: 1, requests: 1, fallback_requests: 1, counted_in_daily_quota: "unknown", generates: false });
  const first = await callOnce(deps, apiKey, "GET", `${apiBase()}/models/${model}`);

  if (first.kind === "http" && first.status >= 200 && first.status < 300) {
    const data = parseJson(first.text);
    const methods = field(data, "supportedGenerationMethods");
    const list = Array.isArray(methods) ? methods : [];
    const input = field(data, "inputTokenLimit");
    const output = field(data, "outputTokenLimit");
    r.report("步驟 1", {
      result: "ok",
      http: first.status,
      input_token_limit: typeof input === "number" ? input : null,
      output_token_limit: typeof output === "number" ? output : null,
      name_matches: field(data, "name") === `models/${model}`,
      methods_count: list.length,
      has_generateContent: list.includes("generateContent"),
      has_countTokens: list.includes("countTokens"),
    });
    return 0;
  }

  if (first.kind === "http" && first.status === 404) {
    r.report("步驟 1", { result: "not_found", ...failureFields(first) });
    // 官方沒有說明單一模型的查詢端點是否存在，改試列表端點（仍然不生成）
    const second = await callOnce(deps, apiKey, "GET", `${apiBase()}/models?pageSize=1`);
    if (second.kind === "http" && second.status >= 200 && second.status < 300) {
      const models = field(parseJson(second.text), "models");
      r.report("步驟 1 備援", { result: "ok", http: second.status, models_returned: Array.isArray(models) ? models.length : null });
      return 0;
    }
    r.report("步驟 1 備援", { result: "failed", ...failureFields(second) });
    return 1;
  }

  r.report("步驟 1", { result: "failed", ...failureFields(first) });
  return 1;
}

// ---- 步驟 2：countTokens（用假文件庫量，不生成） ----

function stageNames(library: Library): string[] {
  const names = new Set<string>();
  for (const d of library.docs) for (const s of d.stages) names.add(s);
  return [...names].sort();
}

async function step2(deps: LiveDeps, r: Reporter, apiKey: string): Promise<ExitCode> {
  const model = chosenModel(deps);
  const assembled = assembleLibrary(deps.io.readFixtureLibrary());
  if (assembled.problems.length > 0 || assembled.library.docs.length === 0) {
    r.report("失敗", { reason: "fixture_library_invalid" });
    return 1;
  }
  const library = assembled.library;
  const stages: (string | null)[] = [null, ...stageNames(library).slice(0, MAX_COUNT_SCENARIOS - 1)];
  r.report("計畫", {
    step: 2,
    requests: stages.length + 1,
    counted_in_daily_quota: "unknown",
    generates: false,
    token_budget: TOKEN_BUDGET_PER_REQUEST,
  });

  const url = `${apiBase()}/models/${model}:countTokens`;
  const count = async (text: string): Promise<{ tokens: number } | { failed: CallResult }> => {
    const result = await callOnce(deps, apiKey, "POST", url, { contents: [{ parts: [{ text }] }] });
    if (result.kind === "http" && result.status >= 200 && result.status < 300) {
      const data = parseJson(result.text);
      const tokens = field(data, "totalTokens") ?? field(data, "total_tokens");
      if (typeof tokens === "number") return { tokens };
    }
    return { failed: result };
  };

  let maxTokens = 0;
  for (const [index, stage] of stages.entries()) {
    const selection = selectDocuments(library, stage);
    const prompt = buildPrompt(COUNT_QUESTION, stage, selection.docs);
    const text = `${SYSTEM_PROMPT}\n\n${prompt}`;
    const docChars = selection.docs.reduce((sum, d) => sum + pyLen(d.body), 0);
    const counted = await count(text);
    if ("failed" in counted) {
      r.report("步驟 2", { case: index, result: "failed", ...failureFields(counted.failed) });
      return 1;
    }
    const chars = pyLen(text);
    maxTokens = Math.max(maxTokens, counted.tokens);
    r.report("步驟 2", {
      case: index,
      has_stage: stage !== null,
      docs: selection.docs.length,
      doc_chars: docChars,
      prompt_chars: chars,
      tokens: counted.tokens,
      tokens_per_1000_chars: Math.round((counted.tokens * 1000) / chars),
      budget_percent: Math.round((counted.tokens * 100) / TOKEN_BUDGET_PER_REQUEST),
    });
  }

  const system = await count(SYSTEM_PROMPT);
  if ("failed" in system) {
    r.report("步驟 2 規則文字", { result: "failed", ...failureFields(system.failed) });
    return 1;
  }
  r.report("步驟 2 規則文字", { chars: pyLen(SYSTEM_PROMPT), tokens: system.tokens });
  r.report("步驟 2 總結", {
    max_tokens: maxTokens,
    token_budget: TOKEN_BUDGET_PER_REQUEST,
    within_budget: maxTokens < TOKEN_BUDGET_PER_REQUEST,
    note: "approximation_contents_format",
  });
  return 0;
}

// ---- 步驟 3：最小真實呼叫（1 題、1 份很短的虛構文件、1 次生成） ----

async function step3(deps: LiveDeps, r: Reporter, apiKey: string, safeWrite: (rel: string, text: string) => void): Promise<ExitCode> {
  const model = chosenModel(deps);
  const library: Library = { docs: [FAKE_DOC], skipped_private: 0 };
  const selection = selectDocuments(library, null);
  const request = { system_prompt: SYSTEM_PROMPT, prompt: buildPrompt(QUESTION, null, selection.docs) };

  r.report("計畫", { step: 3, requests: 1, generation_requests: 1, counted_in_daily_quota: true, max_output_tokens: 4096, doc_chars: pyLen(FAKE_DOC.body) });
  if (!deps.yes) {
    r.report("失敗", { reason: "need_yes_flag" });
    return 2;
  }

  // 包一層 send：把原始回應存起來，其餘完全交給正式的 createGeminiModel 處理
  let captured: { status: number; text: string } | null = null;
  let original: Response | undefined;
  const recording: Send = async (url, init) => {
    safeWrite("raw/step3-request.json", init.body);
    const response = await deps.send(url, init);
    original = response;
    try {
      const text = await readLimited(response.clone(), SAMPLE_BODY_LIMIT);
      captured = { status: response.status, text };
    } catch {
      captured = null;
    }
    return response;
  };

  const client = createGeminiModel({ apiKey, model, send: recording, timeoutMs: REQUEST_TIMEOUT_MS, makeSignal: deps.makeSignal });
  let outcome;
  try {
    outcome = await client.call(request);
  } finally {
    discardBody(original);
  }

  const wrapper = captured as { status: number; text: string } | null;
  if (wrapper !== null) {
    const body = parseJson(wrapper.text);
    safeWrite("raw/step3-response.json", JSON.stringify({ http_status: wrapper.status, body: body ?? wrapper.text }, null, 2));
    const ok = wrapper.status >= 200 && wrapper.status < 300;
    if (body !== undefined) {
      const clean = deidentify(body, "", apiKey);
      safeWrite(ok ? "clean/step3-interaction.json" : "clean/step3-error.json", JSON.stringify(clean, null, 2));
      r.report("樣本", { saved_clean: true, kind: ok ? "interaction" : "error", http: wrapper.status });
    } else {
      r.report("樣本", { saved_clean: false, reason: "body_not_json", http: wrapper.status });
    }
  } else {
    r.report("樣本", { saved_clean: false, reason: "no_response" });
  }

  if (outcome.kind === "error") {
    r.report("步驟 3", { result: "failed", code: outcome.code });
    return 1;
  }
  if (outcome.kind !== "ok") {
    r.report("步驟 3", { result: outcome.kind });
    return 1;
  }
  r.report("步驟 3 回應", {
    result: "ok",
    input_tokens: outcome.usage.input_tokens,
    output_tokens: outcome.usage.output_tokens,
    thought_tokens: outcome.usage.thought_tokens,
    input_tokens_per_1000_chars: outcome.usage.input_tokens === null ? null : Math.round((outcome.usage.input_tokens * 1000) / pyLen(`${request.system_prompt}\n\n${request.prompt}`)),
  });

  // 解析與出處驗證：和正式流程用同一套程式
  let schemaOk = false;
  let answerStatus: string | null = null;
  let citations: number | null = null;
  let verifyOk = false;
  try {
    const parsed = parseModelResponse(outcome.text);
    schemaOk = true;
    answerStatus = parsed.status;
    citations = parsed.citations.length;
    verifyOk = verify(parsed, selectionById(selection), MIN_QUOTE_CHARS).ok;
  } catch {
    schemaOk = false;
  }
  r.report("步驟 3 檢查", { schema_ok: schemaOk, answer_status: answerStatus, citations, verify_ok: verifyOk });
  return schemaOk && verifyOk ? 0 : 1;
}

// ---- 進入點 ----

export const STEPS = ["step1", "step2", "step3", "step4", "step5", "report"] as const;

export async function runStep(step: string | undefined, input: LiveDeps): Promise<ExitCode> {
  // 逾時用的計時器由這裡建立，不論怎麼結束都會清除，所以不會有東西讓程式無法自然結束
  const scope = createSignalScope(input.timers);
  const deps: LiveDeps = { ...input, makeSignal: input.makeSignal ?? scope.makeSignal };
  try {
    return await dispatch(step, deps);
  } finally {
    scope.dispose();
  }
}

async function dispatch(step: string | undefined, deps: LiveDeps): Promise<ExitCode> {
  const rawKey = deps.env["GEMINI_API_KEY"];
  const apiKey = validApiKey(rawKey) ? rawKey : undefined;
  const reporter = createReporter(deps.out, apiKey);

  if (step === undefined || !(STEPS as readonly string[]).includes(step)) {
    reporter.report("用法", { steps: ["step1", "step2", "step3", "step4", "step5", "report"], flags: ["yes", "max", "model", "set", "pass", "already_used", "retry_503", "retry_wait", "only", "category"] });
    return 2;
  }
  if (step === "report") {
    // 只讀 clean/ 的進度檔，不需要金鑰，也不送任何請求
    const context = e2eContext(deps, reporter, undefined, safeWriteFor(deps, undefined));
    if (context === null) {
      reporter.report("失敗", { reason: "missing_e2e_config" });
      return 2;
    }
    return runE2E("report", context);
  }
  if (apiKey === undefined) {
    // 只說「沒有」或「格式不合格」，不印長度或任何片段
    reporter.report("金鑰", { state: rawKey === undefined || rawKey === "" ? "missing" : "bad_format" });
    return 2;
  }
  reporter.report("金鑰", { state: "set" });

  const safeWrite = makeSafeWrite(deps.io, apiKey);
  if (step === "step1") return step1(deps, reporter, apiKey);
  if (step === "step2") return step2(deps, reporter, apiKey);
  if (step === "step3") return step3(deps, reporter, apiKey, safeWrite);
  const context = e2eContext(deps, reporter, apiKey, safeWrite);
  if (context === null) {
    reporter.report("失敗", { reason: "missing_e2e_config" });
    return 2;
  }
  return runE2E(step === "step4" ? "step4" : "step5", context);
}

function safeWriteFor(deps: LiveDeps, apiKey: string | undefined): (rel: string, text: string) => void {
  return makeSafeWrite(deps.io, apiKey);
}

const E2E_TOOLS = { readLimited, discardBody, deidentify };

function e2eContext(deps: LiveDeps, reporter: Reporter, apiKey: string | undefined, safeWrite: (rel: string, text: string) => void): Parameters<typeof runE2E>[1] | null {
  const extras = deps.e2e;
  if (extras === undefined) return null;
  const timers = deps.timers ?? GLOBAL_TIMERS;
  const tools: E2ETools = { ...E2E_TOOLS, safeWrite };
  return {
    deps,
    extras,
    reporter,
    apiKey,
    model: chosenModel(deps),
    tools,
    // 預設的等待用注入的計時器做；測試傳入立刻返回的版本
    wait: extras.wait ?? ((ms) => new Promise<void>((resolve) => void timers.setTimeout(() => resolve(), ms))),
  };
}

// ---- 命令列參數 ----

export interface CliOptions {
  step: string | undefined;
  yes: boolean;
  max: number;
  model: string | undefined;
  set: "main" | "compare";
  pass: number;
  alreadyUsed: number;
  retry503: number;
  retryWait: number;
  only: string[] | undefined;
  categories: ("A" | "B" | "C")[] | undefined;
}

const FLAGS_WITH_VALUE = ["--max", "--model", "--set", "--pass", "--already-used", "--retry-503", "--retry-wait", "--only", "--category"] as const;

/** 解析命令列。出錯時只回傳「有錯」，不回傳或印出使用者輸入的文字。 */
export function parseCliArgs(argv: readonly string[]): { ok: true; options: CliOptions } | { ok: false } {
  const options: CliOptions = { step: undefined, yes: false, max: 50, model: undefined, set: "main", pass: 1, alreadyUsed: 0, retry503: 0, retryWait: 30, only: undefined, categories: undefined };
  const list = [...argv];
  while (list.length > 0) {
    const arg = list.shift()!;
    if (!arg.startsWith("--")) {
      if (options.step !== undefined) return { ok: false };
      options.step = arg;
      continue;
    }
    if (arg === "--yes") {
      options.yes = true;
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (!(FLAGS_WITH_VALUE as readonly string[]).includes(name)) return { ok: false };
    const value = eq === -1 ? list.shift() : arg.slice(eq + 1);
    if (value === undefined || value === "") return { ok: false };
    const integer = /^\d{1,4}$/.test(value) ? Number(value) : Number.NaN;
    if (name === "--max") {
      if (!(integer >= 1 && integer <= 100)) return { ok: false };
      options.max = integer;
    } else if (name === "--pass") {
      if (!(integer >= 1 && integer <= 9)) return { ok: false };
      options.pass = integer;
    } else if (name === "--already-used") {
      if (!(integer >= 0 && integer <= 200)) return { ok: false };
      options.alreadyUsed = integer;
    } else if (name === "--retry-503") {
      if (!(integer >= 0 && integer <= 2)) return { ok: false };
      options.retry503 = integer;
    } else if (name === "--retry-wait") {
      if (!(integer >= 10 && integer <= 120)) return { ok: false };
      options.retryWait = integer;
    } else if (name === "--only") {
      const ids = value.split(",");
      if (ids.length < 1 || ids.length > 10 || ids.some((id) => !/^[a-z][a-z0-9_]{0,30}$/.test(id) || questionById(id) === undefined) || new Set(ids).size !== ids.length) return { ok: false };
      options.only = ids;
    } else if (name === "--category") {
      // A、B、C，或逗號分隔（例如 B,C）；不重複；不能和 --only 一起用
      const parts = value.split(",");
      const valid = parts.length >= 1 && parts.length <= 3 && parts.every((c) => c === "A" || c === "B" || c === "C") && new Set(parts).size === parts.length;
      if (!valid) return { ok: false };
      options.categories = parts as ("A" | "B" | "C")[];
    } else if (name === "--set") {
      if (value !== "main" && value !== "compare") return { ok: false };
      options.set = value;
    } else {
      if (!validModelName(value)) return { ok: false };
      options.model = value;
    }
  }
  if (options.only !== undefined && options.categories !== undefined) return { ok: false };
  return { ok: true, options };
}

export interface CliBase {
  env: LiveDeps["env"];
  send: LiveSend;
  io: LiveIO;
  out: (text: string) => void;
  clock: E2EExtras["clock"];
  wait?: E2EExtras["wait"];
  makeSignal?: LiveDeps["makeSignal"];
  timers?: Timers;
}

/** 進入點用：解析命令列，組好設定，執行。參數有問題一律印用法、結束碼 2，不印使用者輸入的文字。 */
export async function runCli(argv: readonly string[], base: CliBase): Promise<ExitCode> {
  const parsed = parseCliArgs(argv);
  if (!parsed.ok) {
    createReporter(base.out).report("用法", { error: "bad_arguments", steps: ["step1", "step2", "step3", "step4", "step5", "report"], flags: ["yes", "max", "model", "set", "pass", "already_used", "retry_503", "retry_wait", "only", "category"] });
    return 2;
  }
  const { options } = parsed;
  return runStep(options.step, {
    env: base.env,
    send: base.send,
    io: base.io,
    out: base.out,
    yes: options.yes,
    makeSignal: base.makeSignal,
    timers: base.timers,
    e2e: { clock: base.clock, wait: base.wait, max: options.max, model: options.model, set: options.set, pass: options.pass, alreadyUsed: options.alreadyUsed, retry503: options.retry503, retryWaitSeconds: options.retryWait, only: options.only, categories: options.categories },
  });
}
