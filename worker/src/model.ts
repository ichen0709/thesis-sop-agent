// 與供應商無關的「模型呼叫結果」型別。
// 其餘程式只依賴這裡；Interactions API 的欄位名稱與格式只出現在 gemini-client.ts，
// 日後改用 generateContent 時只需要換掉那一個檔案。

export interface ModelUsage {
  input_tokens: number | null;
  output_tokens: number | null;
  thought_tokens: number | null;
}

export type ModelResult =
  /** 正常完成，text 是模型輸出的文字（預期是一段 JSON）。 */
  | { kind: "ok"; text: string; usage: ModelUsage }
  /** 用完輸出上限（含思考）被截斷。上層走「查不到卡」，紀錄 max_tokens。 */
  | { kind: "truncated"; usage: ModelUsage }
  /** 完成了但沒有任何文字。上層走「查不到卡」，紀錄 bad_format。 */
  | { kind: "empty"; usage: ModelUsage }
  /** 供應商回報失敗，或狀態不是預期的完成／截斷。上層走「無法回答」，紀錄 api_interaction_failed。 */
  | { kind: "failed" }
  /** 回應裡有非預期的步驟（例如函式呼叫）。我們從不開啟工具，所以一律當作格式錯誤。 */
  | { kind: "unexpected_step" }
  /** 回應不是預期的結構。上層走「查不到卡」，紀錄 bad_format。 */
  | { kind: "malformed" };

/** 模型呼叫失敗（HTTP 錯誤、逾時、安全過濾…）。code 是紀錄用的固定代號，不含任何供應商的訊息。 */
export type ModelFailureCode =
  | "timeout"
  | "api_auth"
  | "api_rate_limited"
  | "api_quota_exceeded"
  /** 其他 4xx，或 400 但看不出代碼（不認得、沒有、格式不對）。 */
  | "api_error"
  /** HTTP 400，Google 代碼 failed_precondition。 */
  | "api_failed_precondition"
  /** HTTP 400，Google 代碼 invalid_argument、invalid_request、parameter_unknown。 */
  | "api_invalid_argument"
  /** HTTP 404。 */
  | "api_not_found"
  /** HTTP 5xx（503、504 除外）。 */
  | "api_server_error"
  /** 送出或讀取時丟出例外（連不上、DNS、連線中斷），而且不是逾時。 */
  | "api_network"
  /** 收到 3xx 轉址（不跟隨）。 */
  | "api_redirect"
  /** 回應本文超過上限（2 MB）。 */
  | "api_response_too_large"
  /** 收到 200，但互動狀態不是完成也不是截斷（只由 ask.ts 依 kind: "failed" 記錄）。 */
  | "api_interaction_failed"
  /** HTTP 503：服務暫時過載或故障。卡片文字區分為「暫時忙線」，紀錄有獨立的代號，好累積真實的比例。 */
  | "api_overloaded"
  | "safety_blocked"
  | "recitation_blocked";

export interface ModelFailure {
  kind: "error";
  code: ModelFailureCode;
}

export type ModelOutcome = ModelResult | ModelFailure;

export interface ModelRequest {
  /** 規則文字（系統提示）。 */
  system_prompt: string;
  /** 文件區塊、階段與問題（問題與文件都只是資料）。 */
  prompt: string;
  /**
   * 選填，只有「選文件」那次呼叫會用：結構化輸出的 JSON schema（沒給就是回答用的格式）。
   * 與供應商無關的 JSON schema 物件；怎麼放進請求由 gemini-client.ts 決定。
   */
  output_schema?: Record<string, unknown>;
  /** 選填：輸出上限（含思考）。只能比預設更小，更大的值一律取預設。 */
  token_limit?: number;
  /** 選填：這次呼叫的逾時毫秒數。只能比預設更短，更長的值一律取預設。 */
  timeout_ms?: number;
}

/**
 * 問答流程需要的模型介面。正式程式只認這個介面；
 * 測試把假的實作「注入」進來，正式程式碼裡沒有任何切換成假模型的開關或環境變數。
 */
export interface ModelClient {
  call(request: ModelRequest): Promise<ModelOutcome>;
}
