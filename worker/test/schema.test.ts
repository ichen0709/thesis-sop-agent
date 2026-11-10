import { describe, expect, it } from "vitest";
import { STATUSES, SchemaError, parseModelResponse } from "../src/schema";
import { loadVectors } from "./vectors";

describe("parseModelResponse（共用向量）", () => {
  for (const c of loadVectors<{ payload: unknown }, { valid: boolean; dump?: unknown }>("schema")) {
    it(c.name, () => {
      if (!c.expected.valid) {
        expect(() => parseModelResponse(c.input.payload)).toThrow(SchemaError);
      } else {
        expect(parseModelResponse(c.input.payload)).toStrictEqual(c.expected.dump);
      }
    });
  }
});

describe("格式的其他性質", () => {
  it("錯誤訊息不含模型回傳的內容", () => {
    try {
      parseModelResponse({ status: "answered", answer: "秘密內容XYZ", extra: 1 });
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).not.toContain("秘密內容XYZ");
    }
  });

  it("status 只接受三種值", () => {
    expect([...STATUSES]).toEqual(["answered", "not_in_documents", "out_of_scope"]);
  });
});
