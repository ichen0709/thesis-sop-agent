// 正式進入點：用建置時打包的文件庫與階段選單，組出處理函式。
//
// 階段 3 的模型是 null：問答會回「無法回答」並記 config_missing，不會呼叫任何 API，
// 即使環境裡已經有金鑰。真正的 Gemini 客戶端在階段 4 才接上。
// 這裡沒有任何「用假模型」的開關或環境變數。

import { AccessVerifier } from "./access";
import { type Env } from "./env";
import { CONTACT, STAGES } from "./generated/data";
import { LIBRARY } from "./generated/library";
import { createHandler } from "./handler";

// 取得 Access 公鑰是唯一的對外連線。傳入 fetch 的「參考」（綁定 globalThis，避免 Workers 的 this 錯誤），
// 讓 access.ts 自己不直接碰網路，也方便測試替換。
const access = new AccessVerifier({ http: fetch.bind(globalThis) });

const handle = createHandler({
  library: LIBRARY,
  stages: STAGES,
  contact: CONTACT,
  model: null,
  access,
  logSink: (line) => console.log(line),
});

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handle(request, env);
  },
};
