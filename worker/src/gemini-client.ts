// Gemini Interactions API 的專屬細節，全部集中在這一個檔案。
//
// 規則：Interactions 專屬的請求組裝與回應解析只能放在這裡，其餘程式不得依賴這些細節，
// 這樣日後想改回 generateContent 時只需要換掉這個檔案。test/isolation.test.ts 會檢查。
//
// 對外連線：這個檔案不直接碰任何全域網路函式，只接收一個傳進來的 send（由 index.ts 傳入執行環境的
// 網路函式參考；測試傳入替身）。程式裡恰好一處呼叫 send，其餘一律不呼叫。
//
// 金鑰：apiKey 只用來組 x-goog-api-key 標頭，不會出現在網址、本文、例外訊息或任何回傳值裡。
// 我們從不讀取、也不轉述 Google 的錯誤訊息文字（message）：只用狀態碼與 error.code 這個代號來分類。
//
// 回應格式的依據：官方 Create Interaction 參考頁的範例回應與錯誤格式
// （https://aistudio.google.com/api-reference/interactions-api/create-interaction.md、
//  https://aistudio.google.com/docs/api-errors.md）。
// 成功回應已用階段 5 第 3 步的真實樣本核對（test/fixtures/gemini-interaction.sample.json，去識別後）；
// 錯誤本文的樣本仍是手寫的（gemini-error.PLACEHOLDER…），待取得真實的錯誤樣本後取代。

import { z } from "zod";
import type { ModelClient, ModelFailureCode, ModelOutcome, ModelRequest, ModelResult, ModelUsage } from "./model";
import { ModelResponseSchema } from "./schema";

// ---- 固定的請求設定（已定案：模型之外都不開放設定） ----

export const GEMINI_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/interactions";
export const API_REVISION = "2026-05-20";
export const DEFAULT_MODEL = "gemini-3.5-flash-lite";
export const MAX_OUTPUT_TOKENS = 4096; // 含思考
export const THINKING_LEVEL = "low";
export const REQUEST_TIMEOUT_MS = 60_000;
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 回應本文的寬鬆上限（2 MB）

const MODEL_NAME = /^gemini-[a-z0-9.-]+$/;
const API_KEY_SHAPE = /^[\x21-\x7e]{1,200}$/; // 可見的 ASCII，沒有空白與控制字元，最長 200

/** 金鑰的形狀檢查。不合格就當作沒有金鑰；呼叫端不說明原因，也不把金鑰放進任何訊息。 */
export function validApiKey(value: unknown): value is string {
  return typeof value === "string" && API_KEY_SHAPE.test(value);
}

export function validModelName(value: unknown): value is string {
  return typeof value === "string" && value.length <= 80 && MODEL_NAME.test(value);
}

// ---- 回應：寬鬆解析（未知欄位一律忽略，只取我們用得到的） ----

const ContentSchema = z.looseObject({
  type: z.string(),
  text: z.string().optional(),
});

const StepSchema = z.looseObject({
  type: z.string(),
  content: z.array(ContentSchema).optional(),
});

const UsageSchema = z.looseObject({
  total_input_tokens: z.number().optional(),
  total_output_tokens: z.number().optional(),
  total_thought_tokens: z.number().optional(),
});

const InteractionSchema = z.looseObject({
  id: z.string().optional(),
  status: z.string(),
  steps: z.array(StepSchema),
  usage: UsageSchema.optional(),
});

// 我們只預期這三種步驟：使用者輸入（回聲）、思考、模型輸出。其他（例如函式呼叫）一律不接受。
const ALLOWED_STEP_TYPES = new Set(["user_input", "thought", "model_output"]);

function usageOf(interaction: z.infer<typeof InteractionSchema>): ModelUsage {
  const u = interaction.usage;
  return {
    input_tokens: u?.total_input_tokens ?? null,
    output_tokens: u?.total_output_tokens ?? null,
    thought_tokens: u?.total_thought_tokens ?? null,
  };
}

/**
 * 把 Interactions API 的回應（已經 JSON.parse 過的值）轉成與供應商無關的 ModelResult。
 * 不丟例外：任何不符預期的結構都回傳 { kind: "malformed" }。
 */
export function parseInteractionResponse(raw: unknown): ModelResult {
  const parsed = InteractionSchema.safeParse(raw);
  if (!parsed.success) return { kind: "malformed" };
  const interaction = parsed.data;

  if (interaction.steps.some((s) => !ALLOWED_STEP_TYPES.has(s.type))) return { kind: "unexpected_step" };

  const usage = usageOf(interaction);
  if (interaction.status === "incomplete") return { kind: "truncated", usage };
  if (interaction.status !== "completed") return { kind: "failed" };

  // 只取 model_output 步驟裡的文字；思考（thought）的內容不採用。
  const text = interaction.steps
    .filter((s) => s.type === "model_output")
    .flatMap((s) => s.content ?? [])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text as string)
    .join("");

  if (text.trim() === "") return { kind: "empty", usage };
  return { kind: "ok", text, usage };
}

// ---- 回應用的 JSON schema（給請求的結構化輸出用） ----

export type JsonSchema = Record<string, unknown>;

/**
 * 由 zod 的 ModelResponseSchema 產生 schema，避免手寫一份而與驗證脫節。
 * 去掉 $schema 欄位（官方範例的 schema 沒有這個欄位，是否接受未知）。
 * 官方說明 minLength 等限制會被忽略，所以真正的檢查仍由 zod 與出處驗證負責。
 */
export function buildResponseSchema(): JsonSchema {
  const schema = z.toJSONSchema(ModelResponseSchema, { io: "output", target: "draft-7" }) as JsonSchema;
  delete schema["$schema"];
  return schema;
}

// ---- 請求 ----

// 防護 2 開始：權限限制（送給模型的請求只有固定欄位，沒有任何工具；遇到轉址就當作失敗；金鑰只放一個標頭）
/** 送出請求用的函式（執行環境的網路函式，或測試的替身）。 */
export interface SendInit {
  method: "POST";
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
  /**
   * 不跟隨重新導向：收到 3xx 就當作失敗，避免把金鑰標頭轉發到別處。
   * 用 "manual" 而不是 "error"：Workers 的執行環境（workerd）不實作 "error"，傳入會直接丟 TypeError（Node 才支援）。
   */
  redirect: "manual";
}
export type Send = (url: string, init: SendInit) => Promise<Response>;

/**
 * 請求本文。只有這六個欄位；明確不送：tools、tool_choice、agent、environment、env、
 * previous_interaction_id、background、stream、safety_settings、temperature／top_p／top_k、
 * seed、stop_sequences、thinking_summaries。store 設 false，免費層才不會把互動保留 1 天。
 */
export function buildRequestBody(model: string, request: ModelRequest): Record<string, unknown> {
  return {
    model,
    system_instruction: request.system_prompt,
    input: request.prompt,
    generation_config: {
      max_output_tokens: MAX_OUTPUT_TOKENS,
      thinking_level: THINKING_LEVEL,
    },
    response_format: {
      type: "text",
      mime_type: "application/json",
      schema: buildResponseSchema(),
    },
    store: false,
  };
}

/** 金鑰只出現在這一個標頭。 */
export function buildRequestHeaders(apiKey: string): Record<string, string> {
  return {
    "x-goog-api-key": apiKey,
    "Content-Type": "application/json",
    "Api-Revision": API_REVISION,
  };
}
// 防護 2 結束

// ---- 錯誤對應 ----

// 防護 4 開始：輸出檢查（模型端的失敗一律轉成固定代號，錯誤文字不外傳）
const SAFETY_CODES = new Set(["safety", "jailbreak", "prohibited_content", "blocklist", "content_blocked"]);

/** 取出 error.code（轉小寫，只取最後一段，容許像網址的寫法）。取不到回傳 null；不讀 message。 */
function errorCodeOf(bodyText: string): string | null {
  let value: unknown;
  try {
    value = JSON.parse(bodyText);
  } catch {
    return null;
  }
  const error = typeof value === "object" && value !== null ? (value as { error?: unknown }).error : undefined;
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  if (typeof code !== "string") return null;
  const last = code.trim().toLowerCase().split(/[/.]/).pop() ?? "";
  return last === "" ? null : last;
}

/**
 * HTTP 狀態不是成功時的分類。只用狀態碼與 error.code；message 一個字都不讀。
 * - 400 加安全類代碼 → safety_blocked（範圍外卡）；400 加 recitation → recitation_blocked（查不到卡）
 * - 401、403 → api_auth；408、504 → timeout
 * - 429：quota_exceeded → api_quota_exceeded，其餘（含看不出來）→ api_rate_limited
 * - 503（服務暫時過載或故障）→ api_overloaded；只有 503，500、502、404、其他 4xx 與 5xx 仍是 api_error
 * - 其他一律 api_error
 */
export function classifyHttpFailure(status: number, bodyText: string): ModelFailureCode {
  const code = errorCodeOf(bodyText);
  if (status === 400 && code !== null) {
    if (SAFETY_CODES.has(code)) return "safety_blocked";
    if (code === "recitation") return "recitation_blocked";
  }
  if (status === 401 || status === 403) return "api_auth";
  if (status === 408 || status === 504) return "timeout";
  if (status === 429) return code === "quota_exceeded" ? "api_quota_exceeded" : "api_rate_limited";
  if (status === 503) return "api_overloaded";
  return "api_error";
}
// 防護 4 結束

// ---- 呼叫 ----

export interface GeminiSettings {
  apiKey: string;
  model: string;
  send: Send;
  /** 逾時毫秒數（預設 60 秒）。 */
  timeoutMs?: number;
  /** 產生逾時用的 signal（預設 AbortSignal.timeout）；測試可以注入。 */
  makeSignal?: (ms: number) => AbortSignal;
  /** 回應本文的大小上限（預設 2 MB）。 */
  maxResponseBytes?: number;
}

/** 讓一個可能不理會 signal 的 Promise 也能在逾時時被放棄（真正的網路函式會自己中止，替身不一定）。 */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** 串流讀取回應本文，超過上限就停止並回傳 null。 */
async function readBounded(response: Response, limit: number, signal: AbortSignal): Promise<string | null> {
  const declared = response.headers.get("content-length");
  if (declared !== null && /^[0-9]+$/.test(declared.trim()) && Number(declared.trim()) > limit) {
    void response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await abortable(reader.read(), signal);
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      void reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(all);
}

function isRedirect(response: Response): boolean {
  return (response.status >= 300 && response.status <= 399) || response.type === "opaqueredirect";
}

function isTimeout(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

const fail = (code: ModelFailureCode): ModelOutcome => ({ kind: "error", code });

/**
 * 建立呼叫 Gemini 的模型客戶端。每次 call 恰好送出一個請求：沒有重試、沒有迴圈。
 * 不丟例外：任何失敗都回傳固定代號（例外訊息可能含金鑰或內部細節，所以一律不外傳）。
 */
export function createGeminiModel(settings: GeminiSettings): ModelClient {
  const { apiKey, model, send } = settings;
  const timeoutMs = settings.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const makeSignal = settings.makeSignal ?? ((ms: number) => AbortSignal.timeout(ms));
  const maxBytes = settings.maxResponseBytes ?? MAX_RESPONSE_BYTES;

  return {
    async call(request: ModelRequest): Promise<ModelOutcome> {
      const signal = makeSignal(timeoutMs); // 同一個 signal 管「送出請求」與「讀完回應本文」
      try {
        const init: SendInit = {
          method: "POST",
          headers: buildRequestHeaders(apiKey),
          body: JSON.stringify(buildRequestBody(model, request)),
          signal,
          redirect: "manual",
        };
        const response = await abortable(send(GEMINI_ENDPOINT, init), signal);
        // manual 模式不會跟隨轉址，只會把 3xx 交給我們：一律當作失敗，連本文都不讀
        if (isRedirect(response)) {
          void response.body?.cancel().catch(() => undefined);
          return fail("api_error");
        }
        const text = await readBounded(response, maxBytes, signal);

        if (!response.ok) return fail(classifyHttpFailure(response.status, text ?? ""));
        if (text === null) return fail("api_error"); // 回應太大
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          return { kind: "malformed" };
        }
        return parseInteractionResponse(json);
      } catch (error) {
        return fail(isTimeout(error, signal) ? "timeout" : "api_error");
      }
    },
  };
}
