// 部署前檢查：讀 wrangler.jsonc，確認正式設定沒有危險的內容。npm run deploy 與 deploy:dry-run 會先跑它。
//
// 用法（在 worker/ 資料夾）：npm run check:config
// 只讀檔，不執行 wrangler、不連網路；失敗時結束碼 1，只印設定的鍵名與原因，不印任何設定值。
// 另外確認 library/index.md（OKF 目錄）存在；只看存在與否，內容由 build:library 檢查。
//
// ACCESS 的三個值（ALLOWED_HOSTS、ACCESS_TEAM_DOMAIN、ACCESS_AUD）只允許兩種狀態：
//   - 全空：Worker 會 fail closed（所有請求 403）。路線 B 的第一次部署，或還沒填值時。
//   - 全部填好而且格式正確：正式狀態。
// 只填一部分、或混入本機的值，一律失敗。

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const WORKER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const CONFIG_PATH = path.join(WORKER_DIR, "wrangler.jsonc");

export type AccessState = "closed" | "filled" | "invalid";

export interface CheckResult {
  ok: boolean;
  /** closed＝三個值都空（fail closed）；filled＝三個值都填好；invalid＝其他。 */
  access: AccessState;
  problems: string[];
}

const ACCESS_KEYS = ["ALLOWED_HOSTS", "ACCESS_TEAM_DOMAIN", "ACCESS_AUD"] as const;

// 一個主機：<Worker 名稱>.<帳號子網域>.workers.dev，小寫，沒有 https://、沒有埠號、沒有萬用字元
const WORKERS_DEV_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.workers\.dev$/;
const TEAM_DOMAIN = /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/;
// 格式未確認：官方頁面沒有寫 AUD 的格式，所以只做寬鬆檢查（32 個以上的英數字）
const AUD_LOOSE = /^[A-Za-z0-9]{32,}$/;
const FORBIDDEN_VAR_NAME = /KEY|SALT|TOKEN|SECRET|PASSWORD/i;
// placement 只接受「指定區域」：{ region } 或 { mode: "targeted", region }。
// region 的「雲端業者:區域」格式依 Cloudflare 文件的記憶，未確認；wrangler 本身只檢查是非空字串。
const PLACEMENT_REGION = /^(gcp|aws|azure):[a-z0-9-]{2,40}$/;
/**
 * 選文件（vars.DOC_SELECTION = "on"）打開時，每個問題會送兩次 Gemini 呼叫（選文件一次、回答一次）。
 * 免費層每分鐘 15 次，全站 8 次 × 2 = 16 會超過，所以打開時全站每分鐘上限必須是 7（7 × 2 = 14）。
 * 關閉（沒寫或 "off"）時不檢查這一項，維持原本的 8。
 */
export const GLOBAL_LIMIT_WHEN_SELECTING = 7;
const FORBIDDEN_CONTENT = /sample|demo|library_ok/i;

/** 去掉整行 // 註解後解析（wrangler 接受註解；其他測試直接 JSON.parse，所以現在的檔案沒有註解）。 */
export function parseConfigText(text: string): unknown {
  return JSON.parse(text.split(/\r?\n/).filter((l) => !/^\s*\/\//.test(l)).join("\n"));
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** text 是檔案原文（用來找不該出現的字）；config 是解析後的內容。 */
export function checkConfig(config: unknown, text: string): CheckResult {
  const problems: string[] = [];
  if (!isObj(config)) return { ok: false, access: "invalid", problems: ["設定檔最外層必須是物件"] };

  // 進入點與名稱
  if (config["main"] !== "src/index.ts") problems.push("main 必須是 src/index.ts");
  if (typeof config["name"] !== "string" || !/^[a-z0-9-]+$/.test(config["name"])) problems.push("name 格式不對");
  if (FORBIDDEN_CONTENT.test(text)) problems.push("設定檔不可以出現 sample、demo、library_ok 這類字（範例與示範不可以部署）");

  // 網址與預覽
  const hasRoutes = config["route"] !== undefined || config["routes"] !== undefined;
  if (!hasRoutes && config["workers_dev"] !== true) problems.push("沒有自訂網域時，workers_dev 必須明確寫 true");
  if (config["preview_urls"] !== false) problems.push("preview_urls 必須明確寫 false（關閉預覽網址）");

  // 紀錄
  const observability = config["observability"];
  if (!isObj(observability) || observability["enabled"] !== false) problems.push("observability.enabled 必須是 false");

  // 本機略過驗證不可以出現
  if (/ACCESS_LOCAL_BYPASS|local-dev-only/.test(text)) problems.push("不可以出現本機略過驗證的變數（ACCESS_LOCAL_BYPASS）");

  // vars：不放金鑰與鹽值（只能用 wrangler secret put）
  const vars = isObj(config["vars"]) ? config["vars"] : {};
  if (!isObj(config["vars"])) problems.push("缺少 vars");
  for (const name of Object.keys(vars)) {
    if (FORBIDDEN_VAR_NAME.test(name)) problems.push(`vars 不可以放金鑰或鹽值（${name}）；只能用 wrangler secret put`);
  }

  // 限流與每日計數
  const limiters = Array.isArray(config["ratelimits"]) ? config["ratelimits"] : [];
  const limiterNames = limiters.map((r) => (isObj(r) ? r["name"] : undefined));
  if (limiterNames.length !== 2 || !limiterNames.includes("USER_LIMITER") || !limiterNames.includes("GLOBAL_LIMITER")) {
    problems.push("ratelimits 必須恰好有 USER_LIMITER 與 GLOBAL_LIMITER");
  }
  // 選文件開關：只接受 "on"／"off"（沒寫等於 off）；on 時全站每分鐘上限必須是 7（限流是部署設定，程式沒辦法在執行時改它）
  const selectionSwitch = vars["DOC_SELECTION"];
  if (selectionSwitch !== undefined) {
    if (selectionSwitch !== "on" && selectionSwitch !== "off") {
      problems.push('DOC_SELECTION 只能寫 "on" 或 "off"（沒寫等於 off）');
    } else if (selectionSwitch === "on") {
      const global = limiters.find((r) => isObj(r) && r["name"] === "GLOBAL_LIMITER");
      const simple = isObj(global) && isObj(global["simple"]) ? global["simple"] : null;
      if (simple === null || simple["limit"] !== GLOBAL_LIMIT_WHEN_SELECTING) {
        problems.push(`DOC_SELECTION 是 on 時，GLOBAL_LIMITER 的 limit 必須是 ${GLOBAL_LIMIT_WHEN_SELECTING}（每個問題會呼叫兩次 Gemini，免費層每分鐘 15 次）`);
      }
    }
  }
  const bindings = isObj(config["durable_objects"]) && Array.isArray(config["durable_objects"]["bindings"]) ? config["durable_objects"]["bindings"] : [];
  const hasCounter = bindings.some((b) => isObj(b) && b["name"] === "DAILY_COUNTER" && b["class_name"] === "DailyCounter");
  if (!hasCounter) problems.push("缺少每日計數的 Durable Object binding（DAILY_COUNTER）");
  const migrations = Array.isArray(config["migrations"]) ? config["migrations"] : [];
  const sqlite = migrations.some((m) => isObj(m) && Array.isArray(m["new_sqlite_classes"]) && m["new_sqlite_classes"].includes("DailyCounter"));
  const legacy = migrations.some((m) => isObj(m) && m["new_classes"] !== undefined);
  if (!sqlite || legacy) problems.push("migrations 必須用 new_sqlite_classes（免費方案只能用 SQLite 儲存）");

  // placement：可不寫；寫了只能是指定區域（smart、hint、host、hostname 一律失敗）
  if (config["placement"] !== undefined) {
    const placement = config["placement"];
    if (!isObj(placement)) {
      problems.push("placement 必須是物件");
    } else {
      const keys = Object.keys(placement).sort().join(",");
      const shapeOk = keys === "region" || (keys === "mode,region" && placement["mode"] === "targeted");
      if (!shapeOk) problems.push("placement 只能是 { region } 或 { mode: \"targeted\", region }（不可以用 smart、hint、host、hostname）");
      const region = placement["region"];
      if (typeof region !== "string" || !PLACEMENT_REGION.test(region)) problems.push("placement.region 格式不對（必須像 gcp:us-east4）");
    }
  }

  // 沒有其他儲存
  for (const key of ["kv_namespaces", "d1_databases", "r2_buckets", "queues", "vectorize"]) {
    if (config[key] !== undefined) problems.push(`不可以有 ${key}（我們只保存每日計數）`);
  }

  // ACCESS 三個值：全空，或全部填好且格式正確
  const values = ACCESS_KEYS.map((k) => (typeof vars[k] === "string" ? (vars[k] as string).trim() : null));
  let access: AccessState;
  if (values.some((v) => v === null)) {
    access = "invalid";
    problems.push("vars 必須有 ALLOWED_HOSTS、ACCESS_TEAM_DOMAIN、ACCESS_AUD 三個鍵（值是字串，可以是空字串）");
  } else if (values.every((v) => v === "")) {
    access = "closed";
  } else if (values.some((v) => v === "")) {
    access = "invalid";
    problems.push("ALLOWED_HOSTS、ACCESS_TEAM_DOMAIN、ACCESS_AUD 只填了一部分：要嘛三個都空（fail closed），要嘛三個都填好");
  } else {
    const [hosts, team, aud] = values as [string, string, string];
    access = "filled";
    if (!WORKERS_DEV_HOST.test(hosts)) {
      access = "invalid";
      problems.push("ALLOWED_HOSTS 必須恰好一個主機，格式 <名稱>.<子網域>.workers.dev（小寫、沒有 https://、沒有埠號、不是 localhost）");
    }
    if (!TEAM_DOMAIN.test(team)) {
      access = "invalid";
      problems.push("ACCESS_TEAM_DOMAIN 格式必須是 https://<名稱>.cloudflareaccess.com");
    }
    if (!AUD_LOOSE.test(aud)) {
      access = "invalid";
      problems.push("ACCESS_AUD 必須是 32 個以上的英數字（格式未確認，只做寬鬆檢查）");
    }
  }

  return { ok: problems.length === 0, access, problems };
}

/** 真實文件庫的 OKF 目錄。部署前只確認它存在；內容與文件是否一致由 build:library 檢查。 */
export const LIBRARY_INDEX_PATH = path.join(WORKER_DIR, "..", "library", "index.md");

export function runCheck(
  configPath: string = CONFIG_PATH,
  libraryIndexPath: string = LIBRARY_INDEX_PATH,
): { exitCode: 0 | 1; stdout: string[]; stderr: string[] } {
  let text: string;
  try {
    text = readFileSync(configPath, "utf-8");
  } catch {
    return { exitCode: 1, stdout: [], stderr: ["部署前檢查失敗：讀不到 wrangler.jsonc"] };
  }
  let config: unknown;
  try {
    config = parseConfigText(text);
  } catch {
    return { exitCode: 1, stdout: [], stderr: ["部署前檢查失敗：wrangler.jsonc 不是合法的 JSON"] };
  }
  const result = checkConfig(config, text);
  if (!result.ok) {
    return { exitCode: 1, stdout: [], stderr: ["部署前檢查失敗：", ...result.problems.map((p) => `- ${p}`), "沒有部署。"] };
  }
  if (!existsSync(libraryIndexPath)) {
    return { exitCode: 1, stdout: [], stderr: ["部署前檢查失敗：", "- 缺少 library/index.md（OKF 目錄）", "沒有部署。"] };
  }
  const note =
    result.access === "closed"
      ? "部署前檢查通過。注意：ALLOWED_HOSTS、ACCESS_TEAM_DOMAIN、ACCESS_AUD 都是空的，Worker 會 fail closed（所有請求回 403）。"
      : "部署前檢查通過：ALLOWED_HOSTS、ACCESS_TEAM_DOMAIN、ACCESS_AUD 都已填好，格式正確（是否和後台一致要靠人工確認）。";
  return { exitCode: 0, stdout: [note], stderr: [] };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = runCheck();
  for (const line of result.stdout) console.log(line);
  for (const line of result.stderr) console.error(line);
  process.exitCode = result.exitCode;
}
