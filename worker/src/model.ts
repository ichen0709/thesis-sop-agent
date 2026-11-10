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
  /** 供應商回報失敗，或狀態不是預期的完成／截斷。上層走「無法回答」，紀錄 api_error。 */
  | { kind: "failed" }
  /** 回應裡有非預期的步驟（例如函式呼叫）。我們從不開啟工具，所以一律當作格式錯誤。 */
  | { kind: "unexpected_step" }
  /** 回應不是預期的結構。上層走「查不到卡」，紀錄 bad_format。 */
  | { kind: "malformed" };
