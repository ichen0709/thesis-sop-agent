// 範例文件庫入口（只用於本機 npm run dev:sample；正式設定不引用）。
// 和正式入口 src/index.ts 的差別只有一個：文件庫是 tests/fixtures/library_ok 打包出來的範例（sample/generated），不是 library/。
// 模型是真的 Gemini（modelFromEnv），金鑰與鹽值讀本機的開發設定；Host／Origin 檢查、每分鐘與每日限流都和正式版相同。
// 這裡沒有任何「用假模型」的開關。

import { AccessVerifier } from "../src/access";
import type { Env } from "../src/env";
import { modelFromEnv } from "../src/gemini-env";
import { createHandler } from "../src/handler";
import { CONTACT, MAX_PROMPT_CHARS, STAGES } from "./generated/data";
import { LIBRARY } from "./generated/library";
import { ROUTING_TABLE } from "./generated/routing";

// Durable Object 的類別必須從主程式匯出（每日計數）
export { DailyCounter } from "../src/daily-counter-do";

// 注意：主程式只能匯出處理函式與 Durable Object 類別，所以這兩個字串不匯出
const SOP_SAMPLE_ONLY_MARKER = "SOP_SAMPLE_ONLY_MARKER_5c1e";
const SAMPLE_NOTICE = "使用範例文件庫，非系辦文件";

const http = fetch.bind(globalThis);
const access = new AccessVerifier({ http });

let handle: ((request: Request, env: Env) => Promise<Response>) | undefined;

console.log(`${SOP_SAMPLE_ONLY_MARKER}\n*** ${SAMPLE_NOTICE} ***`);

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
