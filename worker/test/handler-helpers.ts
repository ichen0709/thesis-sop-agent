// 服務層測試共用的輔助：把假的模型、限制器、靜態檔注入處理函式。
// 這些替身只存在於測試；正式程式碼（src/）裡沒有任何切換成它們的開關。

import { readFileSync } from "node:fs";
import { AccessVerifier } from "../src/access";
import { parseContactText, type Contact } from "../src/contact";
import type { Env, RateLimiter } from "../src/env";
import { LOCAL_BYPASS_VALUE } from "../src/env";
import type { DailyEnv } from "../src/daily-count";
import { TEST_SALT, fakeCounter, type FakeCounter } from "./daily-helpers";
import { createHandler, type HandlerDeps } from "../src/handler";
import type { ModelClient, ModelOutcome, ModelRequest } from "../src/model";
import type { Library, LibraryDoc } from "../src/selector";
import type { Stages } from "../src/stages";

export const SITE = "http://localhost:8787";
export const HOST = "localhost:8787";

export const GOOD_CONTACT_TEXT = JSON.stringify({
  phones: [{ number: "03-111-0001", for: ["甲班", "乙班（Class B）"] }],
  emails: [{ address: "a@example.test", unit: "甲單位" }],
  location: "測試樓 101 室",
  sources: ["https://example.test/a"],
  checked_on: "2026-01-02",
});

export const CONTACT: Contact = parseContactText(GOOD_CONTACT_TEXT).contact!;

const ORAL_BODY = readFileSync(new URL("../../tests/fixtures/doc_oral.txt", import.meta.url), "utf-8");

function libDoc(id: string, body: string, stages: string[], version_date: string): LibraryDoc {
  return { id, title: `${id}（測試用）`, source: "測試", version_date, stages, body, path: `${id}.md` };
}

export const LIBRARY: Library = {
  docs: [
    libDoc("oral-exam", ORAL_BODY, ["口試前"], "2025-09-01"),
    libDoc("upload", "論文定稿後，請至系統上傳電子檔並列印授權書。\n", ["論文上傳"], "2025-10-01"),
  ],
  skipped_private: 0,
};

export const STAGES: Stages = { names: ["口試前", "論文上傳", "離校"], placeholder: true };

export const ORAL_QUOTE = "備妥下列文件，送交系辦";

export const GOOD_ANSWER = {
  status: "answered",
  answer: "請在口試日前 14 日內備妥文件。",
  next_steps: [{ text: "備妥口試申請表", cite: [0] }],
  forms: [],
  deadlines: [],
  contacts: [],
  citations: [{ doc_id: "oral-exam", version_date: "2025-09-01", quote: ORAL_QUOTE }],
};

const NO_USAGE = { input_tokens: null, output_tokens: null, thought_tokens: null };

export function okOutcome(payload: unknown): ModelOutcome {
  return { kind: "ok", text: typeof payload === "string" ? payload : JSON.stringify(payload), usage: NO_USAGE };
}

/** 記下每次呼叫的模型；outcome 可以是固定結果或函式。 */
export class RecordingModel implements ModelClient {
  calls: ModelRequest[] = [];
  constructor(private readonly outcome: ModelOutcome | ((r: ModelRequest) => ModelOutcome | Promise<ModelOutcome>)) {}
  async call(request: ModelRequest): Promise<ModelOutcome> {
    this.calls.push(request);
    return typeof this.outcome === "function" ? this.outcome(request) : this.outcome;
  }
}

export interface RecordingLimiter extends RateLimiter {
  keys: string[];
}

/** results 用完之後一律成功；可以丟例外來測試 binding 失敗。 */
export function limiter(results: (boolean | "throw")[] = []): RecordingLimiter {
  const keys: string[] = [];
  let i = 0;
  return {
    keys,
    async limit({ key }) {
      keys.push(key);
      const r = i < results.length ? results[i]! : true;
      i++;
      if (r === "throw") throw new Error("binding 壞了：secret-internal-detail");
      return { success: r };
    },
  };
}

export class AssetsRecorder {
  requests: Request[] = [];
  async fetch(request: Request): Promise<Response> {
    this.requests.push(request);
    const path = new URL(request.url).pathname;
    const files: Record<string, [string, string]> = {
      "/": ["<!doctype html><title>測試頁</title>", "text/html; charset=utf-8"],
      "/index.html": ["<!doctype html><title>測試頁</title>", "text/html; charset=utf-8"],
      "/app.js": ["// app", "text/javascript"],
      "/safe.js": ["// safe", "text/javascript"],
      "/style.css": ["/* css */", "text/css"],
    };
    const hit = files[path];
    if (hit === undefined) return new Response("Not Found", { status: 404 });
    return new Response(request.method === "HEAD" ? null : hit[0], { headers: { "content-type": hit[1] } });
  }
}

/** 預設是本機開發的設定：只有 localhost、本機免 Access 生效。 */
export function makeEnv(
  overrides: Partial<Env & DailyEnv> = {},
): Env & DailyEnv & { ASSETS: AssetsRecorder; USER_LIMITER: RecordingLimiter; GLOBAL_LIMITER: RecordingLimiter; DAILY_COUNTER: FakeCounter } {
  return {
    ASSETS: new AssetsRecorder(),
    USER_LIMITER: limiter(),
    GLOBAL_LIMITER: limiter(),
    DAILY_COUNTER: fakeCounter(),
    DAILY_COUNTER_SALT: TEST_SALT,
    ALLOWED_HOSTS: HOST,
    ACCESS_LOCAL_BYPASS: LOCAL_BYPASS_VALUE,
    ...overrides,
  } as Env & DailyEnv & { ASSETS: AssetsRecorder; USER_LIMITER: RecordingLimiter; GLOBAL_LIMITER: RecordingLimiter; DAILY_COUNTER: FakeCounter };
}

/** 永遠不該被呼叫的 http：用來確認沒有任何對外連線。 */
export function noNetwork(): { http: (url: string) => Promise<Response>; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    http: async (url: string) => {
      calls.push(url);
      throw new Error("測試中不該有對外連線");
    },
  };
}

export interface Setup {
  handle: (request: Request, env: Env) => Promise<Response>;
  logs: string[];
  model: RecordingModel | null;
  net: ReturnType<typeof noNetwork>;
}

export function setup(options: { model?: ModelClient | null; deps?: Partial<HandlerDeps>; access?: AccessVerifier } = {}): Setup {
  const logs: string[] = [];
  const net = noNetwork();
  const model = (options.model === undefined ? new RecordingModel(okOutcome(GOOD_ANSWER)) : options.model) as RecordingModel | null;
  const handle = createHandler({
    library: LIBRARY,
    stages: STAGES,
    contact: CONTACT,
    model,
    access: options.access ?? new AccessVerifier({ http: net.http }),
    logSink: (line) => logs.push(line),
    now: () => new Date("2026-11-10T01:02:03Z"),
    ...options.deps,
  });
  return { handle, logs, model, net };
}

export interface ReqInit {
  method?: string;
  host?: string | null;
  origin?: string | null;
  headers?: Record<string, string>;
  body?: string | Uint8Array | null;
  url?: string;
}

export function req(path: string, init: ReqInit = {}): Request {
  const headers = new Headers(init.headers ?? {});
  if (init.host !== null) headers.set("host", init.host ?? HOST);
  if (init.origin !== undefined && init.origin !== null) headers.set("origin", init.origin);
  const method = init.method ?? "GET";
  const body = init.body === undefined ? (method === "POST" ? "{}" : null) : init.body;
  if (body !== null && !headers.has("content-type")) headers.set("content-type", "application/json");
  return new Request((init.url ?? SITE) + path, { method, headers, body: body as RequestInit["body"] });
}

export const ask = (question: string, stage: string | null = "口試前", init: ReqInit = {}) =>
  req("/api/ask", { method: "POST", body: JSON.stringify({ question, stage }), ...init });

export async function readJson(response: Response): Promise<any> {
  return JSON.parse(await response.text());
}

export function logRecords(logs: string[]): { time: string; error: string; step: string }[] {
  return logs.map((l) => JSON.parse(l));
}
