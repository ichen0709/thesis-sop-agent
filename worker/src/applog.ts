// 紀錄：每行一筆 JSON，只記時間、錯誤類型、失敗的步驟（對應本機版 applog.py）。
//
// 錯誤類型與步驟都是固定列舉，函式不接受任意字串，
// 所以學生的問題、模型的回答、設定值、例外訊息都沒有地方可以寫進去。
// 輸出目的地由呼叫端注入（Worker 內是 console.log，測試是陣列），這裡不直接碰 console。

export const ERROR_TYPES = [
  "timeout",
  "bad_format",
  "verify_failed",
  "library_empty",
  "bad_origin",
  "over_budget",
  "internal_error",
  "term_not_in_document",
  "term_not_a_semester",
  "api_auth",
  "api_rate_limited",
  "api_quota_exceeded",
  "api_error",
  "api_failed_precondition",
  "api_invalid_argument",
  "api_not_found",
  "api_server_error",
  "api_network",
  "api_redirect",
  "api_response_too_large",
  "api_interaction_failed",
  "api_overloaded",
  "safety_blocked",
  "recitation_blocked",
  "max_tokens",
  "rate_limited",
  "access_denied",
  "access_unavailable",
  "config_missing",
  "content_too_long",
  "content_has_code",
  "content_url_rejected",
  "daily_limit_user",
  "daily_limit_global",
  "personal_data_blocked",
  "personal_data_confirm_needed",
  "personal_data_confirmed",
  // 選文件（DOC_SELECTION 打開時）：輸出無效，與退回「該階段全部放入」。選文件呼叫本身的失敗沿用上面的模型失敗代號。
  "select_invalid",
  "select_fallback",
] as const;

export const STEPS = [
  "select_docs",
  "call_model",
  "parse",
  "verify",
  "request_check",
  "access_check",
  "rate_limit",
  "select_call",
] as const;

export type ErrorType = (typeof ERROR_TYPES)[number];
export type Step = (typeof STEPS)[number];

export class AppLog {
  constructor(
    private readonly sink: (line: string) => void,
    private readonly now: () => Date = () => new Date(),
  ) {}

  record(error: ErrorType, step: Step): void {
    // 型別檢查擋得住 TS 程式，執行期檢查擋得住其他來源傳進來的任意字串。
    if (!(ERROR_TYPES as readonly string[]).includes(error) || !(STEPS as readonly string[]).includes(step)) {
      throw new TypeError("紀錄只接受固定的 ErrorType 與 Step");
    }
    const time = this.now().toISOString().replace(/\.\d{3}Z$/, "+00:00");
    this.sink(JSON.stringify({ time, error, step }));
  }
}
