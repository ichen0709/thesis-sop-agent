// 正式進入點：用建置時打包的文件庫與階段選單，組出處理函式。
//
// 模型從環境組出來（gemini-env.ts）：沒有合格的金鑰就是 null，問答會回「無法回答」並記 config_missing。
// 處理函式在第一個請求時才建立（env 要到請求時才拿得到），之後在這個 isolate 內重複使用。
// 這裡沒有任何「用假模型」的開關或環境變數。

import { AccessVerifier } from "./access";
import { type Env } from "./env";
import { modelFromEnv } from "./gemini-env";
import { CONTACT, MAX_PROMPT_CHARS, STAGES } from "./generated/data";
import { LIBRARY } from "./generated/library";
import { ROUTING_TABLE } from "./generated/routing";
import { createHandler } from "./handler";

// Durable Object 的類別必須從主程式匯出，wrangler 才找得到（每日計數，見 daily-count.ts）
export { DailyCounter } from "./daily-counter-do";

// 防護 1 開始：暫存資料夾（Worker 沒有檔案系統與子行程：每個請求獨立處理；問題與回答不保存；唯一會保存的是每日計數（Durable Object）：只存雜湊、次數、日期；模組層級只有 Access 公鑰快取與處理函式，沒有檔案、KV、D1、R2）
// 對外連線只有兩處：取得 Access 公鑰、呼叫 Gemini。兩邊用同一個網路函式的「參考」
// （綁定 globalThis，避免 Workers 的 this 錯誤），access.ts 與 gemini-client.ts 自己都不直接碰網路，也方便測試替換。
const http = fetch.bind(globalThis);
const access = new AccessVerifier({ http });

let handle: ((request: Request, env: Env) => Promise<Response>) | undefined;

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    handle ??= createHandler({
      library: LIBRARY,
      stages: STAGES,
      contact: CONTACT,
      maxPromptChars: MAX_PROMPT_CHARS,
      routing: ROUTING_TABLE,
      model: modelFromEnv(env, http),
      access,
      logSink: (line) => console.log(line),
    });
    return handle(request, env);
  },
};
// 防護 1 結束
