// 示範入口（只用於本機 npm run dev:demo；正式設定不引用）。
// 用 tests/fixtures/library_xss 打包出來的文件庫，搭配示範用的模型。

import { AccessVerifier } from "../src/access";
import type { Env } from "../src/env";
import { createHandler } from "../src/handler";
import { DEMO_HELP, DemoModel, SOP_DEMO_ONLY_MARKER } from "./demo-model";
import { CONTACT, STAGES } from "./generated/data";
import { LIBRARY } from "./generated/library";

const access = new AccessVerifier({ http: fetch.bind(globalThis) });

const handle = createHandler({
  library: LIBRARY,
  stages: STAGES,
  contact: CONTACT,
  model: new DemoModel(),
  access,
  logSink: (line) => console.log(line),
});

console.log(`${SOP_DEMO_ONLY_MARKER}\n${DEMO_HELP}`);

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handle(request, env);
  },
};
