// 班別判斷（src/class-gate.ts）：哪些寫法算「有指定班別」。清單是定案的，改清單要先經使用者同意。

import { describe, expect, it } from "vitest";
import { namesClass } from "../src/class-gate";

describe("算指定班別", () => {
  it.each([
    "企管碩士班", "企管系碩士班", "碩士在職專班", "在職專班", "碩專", "在職班", "運籌所", "運籌管理研究所", "運籌",
    "博士班", "博士生", "博班", "PhD", "phd",
    "博士班國際組", "碩士班國際組", "企管系國際組", "國際組的企管學生", "運籌所國際組",
  ])("%s", (term) => {
    expect(namesClass(`${term}口試前要做什麼？`)).toBe(true);
  });

  it.each(["企管 碩士班", "企 管 系 碩 士 班", "ＰｈＤ", "運\n籌"])("全形與空白變形：%j", (term) => {
    expect(namesClass(term)).toBe(true);
  });
});

describe("口語叫法與英文句點", () => {
  it.each(["企管系的碩士班", "企管系碩士", "企管系碩士生", "企 管 系 的 碩 士 班", "Ph.D", "Ph.D.", "ph.d.", "ＰＨ．Ｄ．"])("%j 算指定班別", (term) => {
    expect(namesClass(`${term}口試前要做什麼？`)).toBe(true);
  });

  it.each(["企管所碩士班", "碩士國際組"])("%j 仍不算", (term) => {
    expect(namesClass(`${term}口試前要做什麼？`)).toBe(false);
  });
});

describe("不算指定班別（分不出是哪一班）", () => {
  it.each(["碩士", "碩士班", "企管", "企管系", "研究生", "一般組", "國際組", "國際組的研究生", "碩士班一般組", "EMBA", ""])("%j", (term) => {
    expect(namesClass(`${term}口試前要做什麼？`)).toBe(false);
  });
});
