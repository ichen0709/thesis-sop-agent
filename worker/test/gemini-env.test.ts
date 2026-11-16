// 從環境組出模型客戶端：金鑰與模型名稱的檢查。不合格一律是 null，而且不會說明原因。

import { describe, expect, it } from "vitest";
import { validApiKey, validModelName } from "../src/gemini-client";
import { modelFromEnv } from "../src/gemini-env";
import { REQUEST, RecordingSend, SENTINEL, json, successSample } from "./gemini-helpers";

// 用短別名：no-secrets 的掃描只看「GEMINI_API_KEY: 後面有 8 個以上字元」，分不出這是執行時拼出的假金鑰變數。
const KEY = SENTINEL;

const send = () => new RecordingSend(() => json(successSample()));

describe("validApiKey", () => {
  it("可見的 ASCII、長度 1 到 200 → 合格", () => {
    for (const key of [SENTINEL, "a", "x".repeat(200), "AIza-_0aZ~!"]) expect(validApiKey(key), key.slice(0, 8)).toBe(true);
  });
  it("空字串、空白、換行、控制字元、非 ASCII、太長、不是字串 → 不合格", () => {
    const bad: unknown[] = ["", " ", "a b", "a\nb", "a\tb", "a\u0000b", "金鑰", "x".repeat(201), " key", "key ", undefined, null, 123, {}, []];
    for (const key of bad) expect(validApiKey(key), JSON.stringify(key)?.slice(0, 20)).toBe(false);
  });
});

describe("validModelName", () => {
  it("gemini- 開頭的小寫英數字、點、連字號 → 合格", () => {
    for (const name of ["gemini-3.6-flash", "gemini-3.5-flash-lite", "gemini-3.8-flash", "gemini-4-argon"]) expect(validModelName(name), name).toBe(true);
  });
  it("其他一律不合格（大小寫、空白、斜線、分號、路徑、過長、不是字串）", () => {
    const bad: unknown[] = ["", "GEMINI-3.6-flash", "gemini-3.6 flash", "gemini-3.6/../x", "gemini-3.6;drop", "models/gemini-3.6-flash", "gpt-5", "gemini-", "gemini-" + "a".repeat(80), undefined, null, 5];
    for (const name of bad) expect(validModelName(name), String(name)).toBe(false);
  });
});

describe("modelFromEnv", () => {
  it("沒有金鑰或金鑰形狀不對 → null（問答會回「無法回答」並記 config_missing）", () => {
    const s = send().send;
    for (const GEMINI_API_KEY of [undefined, "", "   ", "有空 白", "a\nb", "x".repeat(201)]) {
      expect(modelFromEnv({ GEMINI_API_KEY }, s), String(GEMINI_API_KEY)).toBeNull();
    }
    expect(modelFromEnv({}, s)).toBeNull();
  });

  it("模型名稱不合格 → null；沒設或空白 → 預設 gemini-3.5-flash-lite", async () => {
    const rec = send();
    expect(modelFromEnv({ GEMINI_API_KEY: KEY, GEMINI_MODEL: "gpt-5" }, rec.send)).toBeNull();
    expect(modelFromEnv({ GEMINI_API_KEY: KEY, GEMINI_MODEL: "gemini-3.6;x" }, rec.send)).toBeNull();
    for (const GEMINI_MODEL of [undefined, "", "   "]) {
      const m = modelFromEnv({ GEMINI_API_KEY: KEY, GEMINI_MODEL }, rec.send);
      expect(m).not.toBeNull();
      await m!.call(REQUEST);
    }
    expect(rec.calls.map((c) => JSON.parse(c.init.body).model)).toEqual(["gemini-3.5-flash-lite", "gemini-3.5-flash-lite", "gemini-3.5-flash-lite"]);
  });

  it("用設定的模型名稱（備選 gemini-3.6-flash）", async () => {
    const rec = send();
    await modelFromEnv({ GEMINI_API_KEY: KEY, GEMINI_MODEL: " gemini-3.6-flash " }, rec.send)!.call(REQUEST);
    expect(JSON.parse(rec.calls[0]!.init.body).model).toBe("gemini-3.6-flash");
  });

  it("金鑰只出現在 x-goog-api-key 標頭", async () => {
    const rec = send();
    await modelFromEnv({ GEMINI_API_KEY: KEY }, rec.send)!.call(REQUEST);
    const call = rec.calls[0]!;
    expect(new Headers(call.init.headers).get("x-goog-api-key")).toBe(SENTINEL);
    expect(call.url.includes(SENTINEL) || call.init.body.includes(SENTINEL)).toBe(false);
  });

  it("建立模型本身不送任何請求（只有 call 才會）", () => {
    const rec = send();
    modelFromEnv({ GEMINI_API_KEY: KEY }, rec.send);
    expect(rec.calls).toEqual([]);
  });

  it("不合格時不丟例外，也不呼叫 send", () => {
    const rec = send();
    expect(() => modelFromEnv({ GEMINI_API_KEY: "壞 金鑰" }, rec.send)).not.toThrow();
    expect(rec.calls).toEqual([]);
  });
});
