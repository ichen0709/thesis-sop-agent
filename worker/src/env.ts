// Worker 的環境（bindings 與非機密變數）與設定解析。
// 型別自己定義，不引入 @cloudflare/workers-types：測試在 Node 裡用替身，不需要 Workers 的型別套件。
// 注意：這裡沒有任何「使用假模型」的開關。

export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Fetcher {
  fetch(request: Request): Promise<Response>;
}

export interface Env {
  /** 靜態檔（web/）。 */
  ASSETS?: Fetcher;
  /** 每位使用者的次數限制 binding。 */
  USER_LIMITER?: RateLimiter;
  /** 全站的次數限制 binding。 */
  GLOBAL_LIMITER?: RateLimiter;
  /** 允許的 Host 清單，逗號分隔，例如 "localhost:8787,127.0.0.1:8787"。 */
  ALLOWED_HOSTS?: string;
  /** 例如 https://<團隊>.cloudflareaccess.com */
  ACCESS_TEAM_DOMAIN?: string;
  /** Access 應用程式的 Audience tag。 */
  ACCESS_AUD?: string;
  /** 只給本機開發：值必須等於 LOCAL_BYPASS_VALUE，而且 ALLOWED_HOSTS 全部是本機主機才生效。 */
  ACCESS_LOCAL_BYPASS?: string;
  MAX_QUESTION_CHARS?: string;
  MAX_BODY_BYTES?: string;
  /** 密鑰（Worker secret，或本機的 .dev.vars）。只有 gemini-env.ts 會讀它。 */
  GEMINI_API_KEY?: string;
  /** 非機密：模型名稱，預設 gemini-3.5-flash-lite。 */
  GEMINI_MODEL?: string;
}

export const LOCAL_BYPASS_VALUE = "local-dev-only";
export const LOCAL_HOSTNAMES = ["localhost", "127.0.0.1"] as const;

export const DEFAULT_MAX_QUESTION_CHARS = 500;
export const DEFAULT_MAX_BODY_BYTES = 8192;
export const MIN_QUOTE_CHARS = 8;

export interface Config {
  allowedHosts: string[];
  accessTeamDomain: string | null;
  accessAud: string | null;
  maxQuestionChars: number;
  maxBodyBytes: number;
  /** 設了 ACCESS_LOCAL_BYPASS 而且值正確（還不代表生效，生效還要看 localBypassState）。 */
  bypassRequested: boolean;
  /** ALLOWED_HOSTS 每一項的主機名稱都是 localhost 或 127.0.0.1。 */
  allHostsLocal: boolean;
}

function positiveInt(value: string | undefined, fallback: number): number {
  if (value === undefined || !/^[0-9]+$/.test(value.trim())) return fallback;
  const n = Number(value.trim());
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

function hostnameOf(entry: string): string {
  return entry.startsWith("[") ? entry : entry.split(":")[0]!;
}

export function parseConfig(env: Env): Config {
  const allowedHosts = (env.ALLOWED_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== "");
  const team = (env.ACCESS_TEAM_DOMAIN ?? "").trim();
  const aud = (env.ACCESS_AUD ?? "").trim();
  return {
    allowedHosts,
    accessTeamDomain: team === "" ? null : team,
    accessAud: aud === "" ? null : aud,
    maxQuestionChars: positiveInt(env.MAX_QUESTION_CHARS, DEFAULT_MAX_QUESTION_CHARS),
    maxBodyBytes: positiveInt(env.MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES),
    bypassRequested: env.ACCESS_LOCAL_BYPASS === LOCAL_BYPASS_VALUE,
    allHostsLocal:
      allowedHosts.length > 0 && allowedHosts.every((h) => (LOCAL_HOSTNAMES as readonly string[]).includes(hostnameOf(h))),
  };
}

/**
 * 選文件開關（預設關閉）。只認 "on"（去掉前後空白、不分大小寫）；沒寫、空字串、寫錯一律關閉。
 * 打開時每個問題會多一次 Gemini 呼叫，所以全站每分鐘上限要同時調成 7（見 scripts/check-deploy-config.ts）。
 * 不放進 Config，免得既有的設定結構與測試預期值改變。
 */
export interface SelectionEnv {
  /** 非機密：選文件開關。只有 "on" 才打開；沒寫或其他值都是關閉。（與 DAILY_COUNTER 的 DailyEnv 同樣另外宣告。） */
  DOC_SELECTION?: string;
}

export function docSelectionOn(env: Env & SelectionEnv): boolean {
  return (env.DOC_SELECTION ?? "").trim().toLowerCase() === "on";
}

export type BypassState = "off" | "active" | "refused";

/**
 * 本機免 Access 的判斷（決定 1）。要同時符合：
 * 1. ACCESS_LOCAL_BYPASS 等於約定的字串；
 * 2. ALLOWED_HOSTS 每一項都是 localhost 或 127.0.0.1；
 * 3. 這次請求網址的主機也是 localhost 或 127.0.0.1。
 * 有要求但 ALLOWED_HOSTS 混入其他主機 → refused（呼叫端要記 config_missing，並照一般流程驗證 Access）。
 */
export function localBypassState(config: Config, requestHostname: string): BypassState {
  if (!config.bypassRequested) return "off";
  if (!config.allHostsLocal) return "refused";
  return (LOCAL_HOSTNAMES as readonly string[]).includes(requestHostname.toLowerCase()) ? "active" : "off";
}
