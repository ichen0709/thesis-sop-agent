// 路由與請求流程。所有路徑（網頁、API、靜態檔、404）都走同一條檢查順序：
//   1. Host   2. Origin   3. Access 設定   4. Access JWT   5. 路由（API 另有次數限制、本文大小、輸入驗證）
// 每個回應（含 403、404、靜態檔）都加安全標頭。

import { AccessVerifier } from "./access";
import { AppLog, type ErrorType, type Step } from "./applog";
import { InputError, ask, validateInput } from "./ask";
import { readLimitedBody, parseJsonObject } from "./body";
import { DISCLAIMER, UI_TEXT, UNAVAILABLE_TEXT, contactBlock, dailyLimitCard, personalDataCard, personalDataConfirmCard, rateLimitedCard, messageCard } from "./cards";
import type { Contact } from "./contact";
import { DEFAULT_DAILY_LIMITS, type DailyEnv, type DailyLimits, checkDaily, taiwanDay } from "./daily-count";
import { type Env, type SelectionEnv, docSelectionOn, localBypassState, parseConfig } from "./env";
import { hostAllowed, originAllowed, withSecurityHeaders } from "./guard";
import type { ModelClient } from "./model";
import { classifyPersonalData } from "./pii-check";
import { checkRateLimit } from "./ratelimit";
import type { RoutingEntry } from "./routing";
import { type Library } from "./selector";
import type { Stages } from "./stages";
import { lastUpdatedOf } from "./meta";

export interface HandlerDeps {
  library: Library;
  stages: Stages;
  contact: Contact | null;
  /** 每個階段文件總字數的上限（來自 config.toml，建置時打包）；沒給或 0 = 不限制。 */
  maxPromptChars?: number;
  /** 語意分析表（選文件用，來自建置時打包的 generated/routing.ts）；沒給 = 空表。只有 DOC_SELECTION 打開時才會用到。 */
  routing?: readonly RoutingEntry[];
  /** 模型由外面注入；null 代表還沒接上（問答會回「無法回答」並記 config_missing）。 */
  model: ModelClient | null;
  access: AccessVerifier;
  /** 紀錄輸出（Worker 內是 console.log；測試是陣列）。只會收到固定格式的三欄位 JSON。 */
  logSink: (line: string) => void;
  now?: () => Date;
  /** 每日次數上限。沒給就用 daily-count.ts 的常數（正式入口不傳）。 */
  dailyLimits?: DailyLimits;
}

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...extra } });
}

const forbidden = () => json({ error: "forbidden" }, 403);
const badRequest = (code: string) => json({ error: code }, 400);

export function createHandler(deps: HandlerDeps): (request: Request, env: Env) => Promise<Response> {
  const log = new AppLog(deps.logSink, deps.now);
  const contact = contactBlock(deps.contact);
  const now = deps.now ?? (() => new Date());
  const dailyLimits = deps.dailyLimits ?? DEFAULT_DAILY_LIMITS;

  const meta = (maxQuestionChars: number) => ({
    stages: [...deps.stages.names],
    stages_placeholder: deps.stages.placeholder,
    library_updated: lastUpdatedOf(deps.library),
    max_question_chars: maxQuestionChars,
    disclaimer: DISCLAIMER,
    unavailable_text: UNAVAILABLE_TEXT, // 連不上伺服器時前端顯示的訊息
    text: UI_TEXT,
    contact, // 連不上 /api/ask 時前端也用得到
  });

  async function route(request: Request, env: Env, url: URL, identity: string): Promise<Response> {
    const config = parseConfig(env);
    const path = url.pathname;
    const method = request.method;
    const note = (error: ErrorType, step: Step) => log.record(error, step);

    if (path === "/api/health") {
      return method === "GET" ? json({ ok: true }) : json({ error: "method_not_allowed" }, 405, { allow: "GET" });
    }
    if (path === "/api/meta") {
      return method === "GET"
        ? json(meta(config.maxQuestionChars))
        : json({ error: "method_not_allowed" }, 405, { allow: "GET" });
    }
    if (path === "/api/ask") {
      if (method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "POST" });

      // a. 次數限制（每位使用者，再全站）。被限制時回 200 加卡片，前端才看得到「提問太頻繁」。
      const limited = await checkRateLimit(env, identity);
      if (limited === "limited") {
        note("rate_limited", "rate_limit");
        return json(rateLimitedCard(contact));
      }
      if (limited === "unconfigured") {
        note("config_missing", "rate_limit");
        return json(messageCard("unavailable", contact));
      }
      if (limited === "error") {
        note("internal_error", "rate_limit");
        return json(messageCard("unavailable", contact));
      }

      // b. 本文：串流讀取，超過上限就停止，不解析
      const bytes = await readLimitedBody(request, config.maxBodyBytes);
      if (bytes === null) return badRequest("body_too_large");
      const data = parseJsonObject(bytes);
      if (data === null) return badRequest("bad_json");

      let input;
      try {
        input = validateInput(data, config.maxQuestionChars, deps.stages.names);
      } catch (e) {
        if (e instanceof InputError) return badRequest(e.code);
        throw e;
      }
      // 送出前的個資檢查（盡力而為，只檢查特定格式，見 pii-check.ts）：排在輸入驗證之後、每日次數之前，
      // 所以被擋下時不扣每日次數、不呼叫模型；回固定卡片（不回顯輸入、不說明是哪一種），紀錄只有固定代號。
      // 身分證字號、信用卡號：一律擋下。電子郵件、台灣手機、學號關鍵字、市話、居留證格式、護照關鍵字：第一次回確認卡（不呼叫模型、不扣每日次數），
      // 使用者按「仍要送出」才帶 confirm_personal_data: true 再送一次，這時才往下走（照常扣每日次數、呼叫模型）。
      // 確認欄位只在這一個請求裡有效，不保存；確認的請求仍然通過上面所有的限流與輸入驗證。
      const piiLevel = classifyPersonalData(input.question, {
        emails: deps.contact?.emails.map((e) => e.address) ?? [],
        phones: deps.contact?.phones.map((p) => p.number) ?? [],
      });
      if (piiLevel === "block") {
        note("personal_data_blocked", "request_check");
        return json(personalDataCard(contact));
      }
      if (piiLevel === "confirm") {
        if (!input.confirmPersonalData) {
          note("personal_data_confirm_needed", "request_check");
          return json(personalDataConfirmCard());
        }
        note("personal_data_confirmed", "request_check");
      }
      // c. 每日次數（台灣時間的日界線）。排在每分鐘限制與輸入驗證之後：被擋下或格式不對的請求不扣次數；
      //    一旦送出，不論模型成功或失敗（含 503）都算一次，因為額度可能已被消耗。
      const daily = await checkDaily(env as Env & DailyEnv, identity, taiwanDay(now()), dailyLimits);
      if (daily === "user_limit" || daily === "global_limit") {
        note(daily === "user_limit" ? "daily_limit_user" : "daily_limit_global", "rate_limit");
        return json(dailyLimitCard(contact));
      }
      if (daily === "unconfigured") {
        note("config_missing", "rate_limit");
        return json(messageCard("unavailable", contact));
      }
      if (daily === "error") {
        note("internal_error", "rate_limit");
        return json(messageCard("unavailable", contact));
      }
      const docSelection = docSelectionOn(env as Env & SelectionEnv) ? { routing: deps.routing ?? [] } : null; // 預設關閉；打開時每個問題多一次呼叫
      const card = await ask({ library: deps.library, contact, model: deps.model, log, maxPromptChars: deps.maxPromptChars ?? 0, docSelection, classGate: true }, input.question, input.stage);
      return json(card);
    }
    if (path.startsWith("/api/")) return json({ error: "not_found" }, 404);

    // 其餘路徑：靜態檔
    if (method !== "GET" && method !== "HEAD") return json({ error: "method_not_allowed" }, 405, { allow: "GET, HEAD" });
    if (env.ASSETS === undefined) {
      note("config_missing", "request_check");
      return json({ error: "unavailable" }, 503);
    }
    return env.ASSETS.fetch(request);
  }

  return async function handle(request: Request, env: Env): Promise<Response> {
    try {
      const url = new URL(request.url);
      const config = parseConfig(env);

      // 防護 5 開始：請求來源檢查（套用在所有路徑，靜態檔也一樣）
      // 1. Host
      if (config.allowedHosts.length === 0) {
        log.record("config_missing", "request_check");
        return withSecurityHeaders(forbidden());
      }
      if (!hostAllowed(request.headers.get("host"), config.allowedHosts)) {
        log.record("bad_origin", "request_check"); // 不記 Host、Origin 的值
        return withSecurityHeaders(forbidden());
      }
      // 2. Origin
      if (!originAllowed(request.headers.get("origin"), url.origin)) {
        log.record("bad_origin", "request_check");
        return withSecurityHeaders(forbidden());
      }
      // 防護 5 結束

      // 防護 5 開始：請求來源檢查（Access 憑證；設定缺漏一律拒絕，只有本機開發在嚴格條件下可以略過）
      // 3、4. Access（設定缺漏一律拒絕；只有本機開發在嚴格條件下可以略過）
      const bypass = localBypassState(config, url.hostname);
      let identity: string;
      if (bypass === "active") {
        identity = "local";
      } else {
        if (bypass === "refused") log.record("config_missing", "access_check");
        const access = await deps.access.verify(request, config);
        if (!access.ok) {
          if (!(bypass === "refused" && access.code === "config_missing")) log.record(access.code, "access_check"); // 已記過就不重複
          return withSecurityHeaders(access.status === 503 ? json({ error: "unavailable" }, 503) : forbidden());
        }
        identity = access.identity;
      }
      // 防護 5 結束

      return withSecurityHeaders(await route(request, env, url, identity));
    } catch {
      // 只記固定代號，不記例外訊息；學生看不到細節
      try {
        log.record("internal_error", "request_check");
      } catch {
        // 紀錄本身失敗也不能讓請求崩潰
      }
      return withSecurityHeaders(json({ error: "internal_error" }, 500));
    }
  };
}
