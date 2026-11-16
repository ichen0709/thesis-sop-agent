// Gemini 客戶端測試共用的輔助：替身 send、假的金鑰（哨兵）、樣本檔。
// 這些替身只存在於測試；正式程式碼裡沒有任何切換成它們的開關。

import { readFileSync, readdirSync } from "node:fs";
import { type GeminiSettings, type Send, type SendInit, createGeminiModel } from "../src/gemini-client";
import type { ModelRequest } from "../src/model";

/** 假的金鑰（哨兵）：Google 金鑰的形狀（AIza 加 35 個字元），但明顯是假的。在執行時才拼接，字面值不進 repo。 */
export const SENTINEL = "AIza" + "SentinelNotARealKey" + "0123456789" + "abcdef";

export const REQUEST: ModelRequest = {
  system_prompt: "規則文字（測試用）",
  prompt: "<documents></documents>\n<student_stage>（未指定）</student_stage>\n<student_question>\n問題\n</student_question>",
};

export interface SendCall {
  url: string;
  init: SendInit;
}

/** 記下每次呼叫；responder 決定回什麼（可以丟例外，或回一個永遠不結束的回應）。 */
export class RecordingSend {
  calls: SendCall[] = [];
  constructor(private readonly responder: (call: SendCall) => Response | Promise<Response>) {}
  readonly send: Send = async (url, init) => {
    const call = { url, init };
    this.calls.push(call);
    return this.responder(call);
  };
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

const FIXTURES = new URL("./fixtures/", import.meta.url);

/** 讀 test/fixtures 裡檔名以 prefix 開頭的樣本（成功回應是真實樣本；錯誤本文仍是假樣本，檔名含 PLACEHOLDER）。 */
export function fixture(prefix: string): Record<string, any> {
  const name = readdirSync(FIXTURES).find((n) => n.startsWith(prefix));
  if (name === undefined) throw new Error("找不到樣本 " + prefix);
  return JSON.parse(readFileSync(new URL(name, FIXTURES), "utf-8"));
}

export const successSample = () => fixture("gemini-interaction.");
export const errorSample = () => fixture("gemini-error.");

export function model(rec: RecordingSend, overrides: Partial<GeminiSettings> = {}) {
  return createGeminiModel({ apiKey: SENTINEL, model: "gemini-3.5-flash-lite", send: rec.send, ...overrides });
}

/** 一個永遠不結束、也不理會 signal 的回應本文（測試「連替身都不配合時，逾時照樣有效」）。 */
export function hangingBody(): ReadableStream<Uint8Array> {
  return new ReadableStream({ pull: () => new Promise<void>(() => undefined) });
}

/** 整個物件裡出現過的所有鍵（任何深度）。 */
export function allKeys(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((v) => allKeys(v, out));
  else if (typeof value === "object" && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      allKeys(v, out);
    }
  }
  return out;
}
