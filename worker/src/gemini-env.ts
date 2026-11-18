// 從環境（Worker secret 或本機 .dev.vars）組出 Gemini 的模型客戶端。
// 整個專案只有這個檔案讀 GEMINI_API_KEY；讀到之後只交給 createGeminiModel 當成標頭值，
// 不記錄、不放進任何訊息。

import type { Env } from "./env";
import { DEFAULT_MODEL, type Send, createGeminiModel, validApiKey, validModelName } from "./gemini-client";
import type { ModelClient } from "./model";

// 防護 2 開始：權限限制（整個專案只有這裡讀金鑰；形狀不對一律回傳空值，不說明原因）
/**
 * 沒有金鑰、金鑰形狀不對、或模型名稱不合格，一律回傳 null（問答會回「無法回答」並記 config_missing）。
 * 這裡不說明是哪個原因，也不把金鑰或模型名稱放進任何訊息。
 */
export function modelFromEnv(env: Env, send: Send): ModelClient | null {
  const apiKey = env.GEMINI_API_KEY;
  if (!validApiKey(apiKey)) return null;
  const configured = (env.GEMINI_MODEL ?? "").trim();
  const model = configured === "" ? DEFAULT_MODEL : configured;
  if (!validModelName(model)) return null;
  return createGeminiModel({ apiKey, model, send });
}
// 防護 2 結束
