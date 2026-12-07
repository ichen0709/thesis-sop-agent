import { describe, expect, it } from "vitest";
import { AppLog, ERROR_TYPES, STEPS, type ErrorType, type Step } from "../src/applog";

function makeLog() {
  const lines: string[] = [];
  const log = new AppLog((line) => lines.push(line), () => new Date("2026-11-10T01:02:03.456Z"));
  return { log, lines };
}

describe("紀錄只有時間、錯誤類型、失敗步驟", () => {
  it("每個固定代號都能記，輸出只有三個欄位", () => {
    const { log, lines } = makeLog();
    for (const error of ERROR_TYPES) log.record(error, "verify");
    for (const step of STEPS) log.record("api_error", step);
    expect(lines.length).toBe(ERROR_TYPES.length + STEPS.length);
    for (const line of lines) {
      const parsed = JSON.parse(line);
      expect(Object.keys(parsed).sort()).toEqual(["error", "step", "time"]);
      expect(parsed.time).toBe("2026-11-10T01:02:03+00:00");
    }
  });

  it("不接受任意字串（執行期也擋，不只靠型別）", () => {
    const { log, lines } = makeLog();
    expect(() => log.record("學生的問題：我的學號是 B123" as unknown as ErrorType, "verify")).toThrow(TypeError);
    expect(() => log.record("api_error", "C:\\Users\\secret" as unknown as Step)).toThrow(TypeError);
    expect(lines).toEqual([]);
  });

  it("代號清單包含計畫裡定的新代號，沒有本機版專屬的 claude 代號", () => {
    for (const code of [
      "api_auth",
      "api_rate_limited",
      "api_quota_exceeded",
      "api_error",
      "api_failed_precondition",
      "api_invalid_argument",
      "api_not_found",
      "api_server_error",
      "api_network",
      "api_redirect",
      "api_response_too_large",
      "api_interaction_failed",
      "api_overloaded",
      "personal_data_blocked",
      "personal_data_confirm_needed",
      "personal_data_confirmed",
      "safety_blocked",
      "max_tokens",
      "rate_limited",
      "access_denied",
      "config_missing",
      "bad_origin",
      "term_not_a_semester",
      "term_not_in_document",
    ]) {
      expect(ERROR_TYPES as readonly string[]).toContain(code);
    }
    for (const gone of ["not_logged_in", "claude_not_found", "nonzero_exit", "busy", "refusal"]) {
      expect(ERROR_TYPES as readonly string[]).not.toContain(gone);
    }
  });
});
