import { describe, expect, it } from "vitest";
import { isPySpace, pyLen, pyStrip } from "../src/pystr";

describe("與 Python 字串行為一致的工具", () => {
  it("isPySpace：Python 認為是空白、JS 的 \\s 不認的字元", () => {
    for (const ch of ["\x1c", "\x1d", "\x1e", "\x1f", "\x85"]) expect(isPySpace(ch)).toBe(true);
  });

  it("isPySpace：JS 的 \\s 認為是空白、Python 不認的字元（BOM）", () => {
    expect(isPySpace("\uFEFF")).toBe(false);
  });

  it("isPySpace：一般空白與全形空白", () => {
    for (const ch of [" ", "\t", "\n", "\u00A0", "\u3000", "\u2003", "\u2028"]) expect(isPySpace(ch)).toBe(true);
    for (const ch of ["a", "學", "\u200B", ""]) expect(isPySpace(ch)).toBe(false);
  });

  it("pyStrip 以 code point 處理，不吃掉補充平面字元", () => {
    expect(pyStrip("\u{3000} \x1c學\u{1F600} \u{3000}")).toBe("學\u{1F600}");
    expect(pyStrip("   ")).toBe("");
    expect(pyStrip("\uFEFFabc")).toBe("\uFEFFabc");
  });

  it("pyLen 以 code point 計算", () => {
    expect(pyLen("abc")).toBe(3);
    expect(pyLen("\u{1F600}\u{20000}")).toBe(2);
    expect("\u{1F600}\u{20000}".length).toBe(4); // JS 的 length 會算成 4，這就是要用 pyLen 的原因
  });
});
