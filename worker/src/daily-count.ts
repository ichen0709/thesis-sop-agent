// 每日提問次數上限：每位使用者每日 DAILY_USER_LIMIT 次、全站每日 DAILY_GLOBAL_LIMIT 次，日界線是台灣時間。
//
// 計數存在一個 Durable Object（SQLite 儲存）裡，這個檔案是它的邏輯（純函式，不依賴 Workers 的執行環境，Node 裡可以測）。
// 為什麼不用 KV：KV 免費方案每日只有 1,000 次寫入、同一個 key 每秒 1 次、先讀再寫不是原子的，併發時會少算。
// Durable Object 一次只處理一個呼叫（單執行緒），讀、判斷、寫在同一個同步區段裡就是原子的。
//
// 數字的理由：Google 的每日額度（每專案、太平洋時間午夜重置，約台灣時間 15:00／16:00）與台灣日界線不同，
// 所以在 Google 的一個「日」裡我們的全站上限最壞會被用到兩輪。
// 2026-12-29 起全站每日 120 次（原本 200）：Google 的 gemini-3.5-flash-lite 每天 300 次（使用者的 AI Studio，
// 2026-12-28 截圖、2026-12-29 再次確認；先前記的 500 作廢），最壞兩輪 2 × 120 = 240，留 60 次給直接呼叫 API 的腳本
//（例如 worker/scripts 的實測與評測）。這不是保證：腳本用超過 60 次，或打開 DOC_SELECTION（每題 2 次呼叫），仍可能超過 300。
// 每人 30 次、約 4 位學生用滿就會耗盡全站額度（120 ÷ 30）。若日後改用付費方案，要重新訂這兩個數字。

import type { Env } from "./env";

export const DAILY_USER_LIMIT = 30;
export const DAILY_GLOBAL_LIMIT = 120;

/** 台灣是 UTC+8，沒有日光節約時間。 */
export const TAIWAN_UTC_OFFSET_MS = 8 * 60 * 60 * 1000;

export interface DailyLimits {
  user: number;
  global: number;
}
export const DEFAULT_DAILY_LIMITS: DailyLimits = { user: DAILY_USER_LIMIT, global: DAILY_GLOBAL_LIMIT };

/** 台灣時間的日期，格式 YYYY-MM-DD。時鐘由外面傳進來，方便測試。 */
export function taiwanDay(now: Date): string {
  return new Date(now.getTime() + TAIWAN_UTC_OFFSET_MS).toISOString().slice(0, 10);
}

/** 前一天（YYYY-MM-DD）。 */
export function dayBefore(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/**
 * 識別（信箱）的雜湊：HMAC-SHA256，金鑰是 Worker secret DAILY_COUNTER_SALT，輸出 64 個十六進位字元。
 * 加鹽是因為這個值會被存起來：校內信箱的格式固定、可以被猜，不加鹽的雜湊等於可以用字典反推。
 * 識別先轉小寫、去頭尾空白，所以同一個人換大小寫仍是同一個人。
 */
export async function userKeyOf(salt: string, identity: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(salt), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(identity.trim().toLowerCase()));
  return Array.from(new Uint8Array(mac))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export const MIN_SALT_CHARS = 16;

// 防護 1 開始：每日計數只存「雜湊、次數、日期」三樣；沒有信箱、問題、回答；超過兩天的列自動刪除
export interface SqlRunner {
  exec(query: string, ...bindings: (string | number)[]): { toArray(): Record<string, unknown>[] };
}

export type ConsumeResult = "ok" | "user_limit" | "global_limit";

const GLOBAL_KEY = "global";
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const USER_KEY_PATTERN = /^[0-9a-f]{64}$/;

export function ensureSchema(sql: SqlRunner): void {
  sql.exec("CREATE TABLE IF NOT EXISTS daily (day TEXT NOT NULL, k TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, k))").toArray();
}

function countOf(sql: SqlRunner, day: string, k: string): number {
  const row = sql.exec("SELECT n FROM daily WHERE day = ? AND k = ?", day, k).toArray()[0];
  return typeof row?.["n"] === "number" ? row["n"] : 0;
}

/**
 * 先看兩個計數，兩邊都還有額度才各加 1（任何一邊滿了都不加）。同步執行，沒有 await，所以在 Durable Object 裡是原子的。
 * 順序：先檢查使用者、再檢查全站。呼叫端要在同一個 transactionSync 裡呼叫它。
 * 輸入不合格就丟例外（呼叫端是我們自己的 Worker，這只是最後一道防線）。
 */
export function consumeDaily(sql: SqlRunner, day: string, userKey: string, limits: DailyLimits): ConsumeResult {
  if (!DAY_PATTERN.test(day) || !USER_KEY_PATTERN.test(userKey)) throw new TypeError("日期或使用者鍵的格式不對");
  if (!Number.isSafeInteger(limits.user) || limits.user < 1 || !Number.isSafeInteger(limits.global) || limits.global < 1) {
    throw new TypeError("上限必須是正整數");
  }
  sql.exec("DELETE FROM daily WHERE day < ?", dayBefore(day)).toArray(); // 只留今天與昨天
  if (countOf(sql, day, userKey) >= limits.user) return "user_limit";
  if (countOf(sql, day, GLOBAL_KEY) >= limits.global) return "global_limit";
  const upsert = "INSERT INTO daily (day, k, n) VALUES (?, ?, 1) ON CONFLICT (day, k) DO UPDATE SET n = n + 1";
  sql.exec(upsert, day, userKey).toArray();
  sql.exec(upsert, day, GLOBAL_KEY).toArray();
  return "ok";
}
// 防護 1 結束

// ---- 呼叫端（Worker 主程式）----

export interface DailyCounterClient {
  consume(userKey: string, day: string, userLimit: number, globalLimit: number): Promise<ConsumeResult>;
}

/** Durable Object 的 binding（只用到這兩個方法）。 */
export interface DailyCounterNamespace {
  idFromName(name: string): object;
  get(id: object): DailyCounterClient;
}

/** 每日計數用的 binding 與 secret。刻意不放進 Env 型別（Env 的鍵有固定名單，只放既有的設定）。 */
export interface DailyEnv {
  DAILY_COUNTER?: DailyCounterNamespace;
  /** Worker secret（本機是 .dev.vars）：雜湊用的鹽值，至少 MIN_SALT_CHARS 個字元。 */
  DAILY_COUNTER_SALT?: string;
}

export type DailyCheck = ConsumeResult | "unconfigured" | "error";

const COUNTER_NAME = "main";

/**
 * 判斷這個請求今天還有沒有額度，有就扣 1。
 * binding 或鹽值沒設（或鹽值太短）→ "unconfigured"（寧可擋住，也不要無限制）；呼叫失敗 → "error"。
 */
export async function checkDaily(env: Env & DailyEnv, identity: string, day: string, limits: DailyLimits): Promise<DailyCheck> {
  const ns = env.DAILY_COUNTER;
  const salt = env.DAILY_COUNTER_SALT;
  if (ns === undefined || typeof salt !== "string" || salt.trim().length < MIN_SALT_CHARS) return "unconfigured";
  try {
    const userKey = await userKeyOf(salt, identity);
    return await ns.get(ns.idFromName(COUNTER_NAME)).consume(userKey, day, limits.user, limits.global);
  } catch {
    return "error";
  }
}
