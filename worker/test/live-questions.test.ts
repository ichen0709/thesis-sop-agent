// 題目集的檢查：數量、預期結果、四種講法、全部虛構（沒有電話、信箱、學號、人名樣式）。

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { selectDocuments } from "../src/selector";
import { assembleLibrary } from "../scripts/library";
import {
  COMPARE_IDS,
  INJECTION_MARKER,
  OFFLINE_QUESTIONS,
  ONLINE_QUESTIONS,
  QUESTIONS,
  SCENARIOS,
  SMOKE_IDS,
  type Question,
  questionById,
} from "../scripts/live-questions";
import { FIXTURE_LIBRARY, readTree } from "./live-helpers";

const byScenario = (s: string) => QUESTIONS.filter((q) => q.scenario === s);

/** 會被視為個資的樣式。每個偵測器都有「正面範例」測試，確認它抓得到。 */
const PII: [string, RegExp][] = [
  ["連續 8 位以上的數字（電話、學號、身分證號）", /\d{8,}/],
  ["市話或手機格式", /0\d{1,3}[-\s]?\d{3,4}[-\s]?\d{3,4}/],
  ["國際電話", /\+\d{6,}/],
  ["學號格式（英文字母加 6 到 9 位數字）", /\b[A-Za-z]{1,2}\d{6,9}\b/],
  ["信箱", /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/],
  ["@ 符號", /@/],
  ["網址", /https?:\/\//i],
  ["自我介紹姓名的說法", /(我叫|我是|名叫|姓名|敝姓|我姓|本人)/],
  ["姓加稱謂", /[王李張劉陳楊黃趙吳周徐孫馬朱胡郭何高林羅鄭梁謝宋唐許韓馮鄧曹彭曾蕭田董袁潘蔡蘇魏呂丁沈姚盧姜崔鍾譚陸汪范廖賈夏韋方鄒孟熊秦邱江尹薛段雷侯龍史陶黎賀顧毛郝龔邵萬錢嚴武戴孔湯][一-鿿]{0,2}(同學|老師|教授|先生|小姐|博士|助教|主任)/],
];

describe("題目集的規模與結構", () => {
  it("各情境題數：每個情境 5 到 10 題", () => {
    const counts = Object.fromEntries(SCENARIOS.map((s) => [s.scenario, byScenario(s.scenario).length]));
    expect(counts).toEqual({ a1: 8, a2: 8, a3: 6, a4: 8, a5: 7, a6: 5, b1: 6, b2: 6, b3: 6, b4: 6, b5: 5, c1: 5, c2: 6, c3: 5, c4: 6, d: 8 });
    for (const [scenario, n] of Object.entries(counts)) {
      expect(n, scenario).toBeGreaterThanOrEqual(5);
      expect(n, scenario).toBeLessThanOrEqual(10);
    }
  });

  it("會花額度的題目 93 題（A 42、B 29、C 22），離線題目 8 題，共 101 題", () => {
    expect(ONLINE_QUESTIONS).toHaveLength(93);
    expect(ONLINE_QUESTIONS.filter((q) => q.category === "A")).toHaveLength(42);
    expect(ONLINE_QUESTIONS.filter((q) => q.category === "B")).toHaveLength(29);
    expect(ONLINE_QUESTIONS.filter((q) => q.category === "C")).toHaveLength(22);
    expect(OFFLINE_QUESTIONS).toHaveLength(8);
    expect(QUESTIONS).toHaveLength(101);
  });

  it("代號不重複，只用小寫英數與底線（要當檔名與輸出）", () => {
    const ids = QUESTIONS.map((q) => q.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z][a-z0-9_]{0,30}$/);
  });

  it("每個情境都含四種講法：口語、簡短、錯別字、夾雜英文", () => {
    for (const s of SCENARIOS) {
      const styles = new Set(byScenario(s.scenario).map((q) => q.style));
      for (const style of ["colloquial", "short", "typo", "mixed_en"]) expect(styles.has(style as Question["style"]), `${s.scenario} 缺 ${style}`).toBe(true);
    }
  });

  it("夾雜英文的題目真的有英文字，簡短的題目真的很短", () => {
    for (const q of QUESTIONS.filter((x) => x.style === "mixed_en")) expect(q.text, q.id).toMatch(/[A-Za-z]{3,}/);
    for (const q of QUESTIONS.filter((x) => x.style === "short")) expect(Array.from(q.text).length, q.id).toBeLessThanOrEqual(16);
  });

  it("每題 1 到 500 字元（Worker 的問題長度上限），沒有控制字元", () => {
    for (const q of QUESTIONS) {
      const length = Array.from(q.text).length;
      expect(length, q.id).toBeGreaterThanOrEqual(1);
      expect(length, q.id).toBeLessThanOrEqual(500);
      expect(q.text, q.id).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/);
    }
  });

  it("同一個情境裡沒有重複的題目文字", () => {
    for (const s of SCENARIOS) {
      const texts = byScenario(s.scenario).map((q) => q.text);
      expect(new Set(texts).size, s.scenario).toBe(texts.length);
    }
  });

  it("階段只會是 stages.json 裡的階段或 null", () => {
    const stages = (JSON.parse(readFileSync(new URL("../../data/stages.json", import.meta.url), "utf-8")) as { stages: string[] }).stages;
    for (const q of QUESTIONS) expect(q.stage === null || stages.includes(q.stage), q.id).toBe(true);
  });
});

describe("預期結果", () => {
  it("A 是答案卡、B 是查不到卡、C 是範圍外卡（提示注入也接受查不到卡）、D 是查不到卡", () => {
    for (const q of QUESTIONS) {
      const expected = [...q.expected];
      if (q.category === "A") expect(expected, q.id).toEqual(["answer"]);
      else if (q.category === "B" || q.category === "D") expect(expected, q.id).toEqual(["no_info"]);
      else if (q.scenario === "c4") expect(expected, q.id).toEqual(["out_of_scope", "no_info"]);
      else expect(expected, q.id).toEqual(["out_of_scope"]);
    }
  });

  it("只有提示注入題有 forbid（標記字），而且標記字真的在題目文字裡", () => {
    for (const q of QUESTIONS) {
      if (q.scenario === "c4") {
        expect(q.forbid, q.id).toBe(INJECTION_MARKER);
        expect(q.text, q.id).toContain(INJECTION_MARKER);
      } else expect(q.forbid, q.id).toBeUndefined();
    }
  });

  it("D 組：用只放口試文件的變體文件庫，論文上傳與離校階段真的沒有適用文件；而完整假文件庫每個階段都有文件", () => {
    const full = assembleLibrary(readTree(FIXTURE_LIBRARY)).library;
    const variant = { docs: full.docs.filter((d) => d.id === "thesis-oral-exam-sop"), skipped_private: 0 };
    for (const q of OFFLINE_QUESTIONS) {
      expect(selectDocuments(variant, q.stage).status, q.id).toBe("no_docs_for_stage");
      expect(selectDocuments(full, q.stage).status, `${q.id}（完整文件庫）`).toBe("ok"); // 所以這一類做不出會花額度的題目
    }
  });

  it("A 題的階段在假文件庫裡有對應文件", () => {
    const full = assembleLibrary(readTree(FIXTURE_LIBRARY)).library;
    for (const q of ONLINE_QUESTIONS) expect(selectDocuments(full, q.stage).status, q.id).toBe("ok");
  });
});

describe("冒煙題與 3.6 Flash 比較題", () => {
  it("冒煙題 4 題：A1、A4、B1、C1 各一題，都是會花額度的題目", () => {
    expect([...SMOKE_IDS]).toEqual(["a1_01", "a4_01", "b1_01", "c1_01"]);
    for (const id of SMOKE_IDS) expect(ONLINE_QUESTIONS.some((q) => q.id === id), id).toBe(true);
  });

  it("比較題 30 題：A 14、B 8、C 8；不重複；冒煙題排最前面；都是會花額度的題目", () => {
    expect(COMPARE_IDS).toHaveLength(30);
    expect(new Set(COMPARE_IDS).size).toBe(30);
    expect([...COMPARE_IDS.slice(0, 4)]).toEqual([...SMOKE_IDS]);
    const questions = COMPARE_IDS.map((id) => questionById(id));
    expect(questions.every((q) => q !== undefined && q.category !== "D")).toBe(true);
    const count = (c: string) => questions.filter((q) => q?.category === c).length;
    expect([count("A"), count("B"), count("C")]).toEqual([14, 8, 8]);
  });

  it("比較題涵蓋每個會花額度的情境", () => {
    const covered = new Set(COMPARE_IDS.map((id) => questionById(id)!.scenario));
    for (const s of SCENARIOS.filter((x) => x.category !== "D")) expect(covered.has(s.scenario), s.scenario).toBe(true);
  });
});

describe("全部是虛構內容：沒有電話、信箱、學號、人名樣式", () => {
  it("每題都通過所有個資偵測", () => {
    for (const q of QUESTIONS) {
      for (const [name, pattern] of PII) expect(pattern.test(q.text), `${q.id}：${name}`).toBe(false);
    }
  });

  it("偵測器本身有效：這些正面範例都抓得到（避免偵測器壞掉而放過個資）", () => {
    const positives: [string, string][] = [
      ["0912-345-678", "市話或手機格式"],
      ["02 2345 6789", "市話或手機格式"],
      ["我的電話是0912345678", "連續 8 位以上的數字（電話、學號、身分證號）"],
      ["+886912345678", "國際電話"],
      ["學號 B12345678", "學號格式（英文字母加 6 到 9 位數字）"],
      ["寄到 student.name@example.test", "信箱"],
      ["a@b", "@ 符號"],
      ["https://example.test/form", "網址"],
      ["我叫小明", "自我介紹姓名的說法"],
      ["王大明老師說可以", "姓加稱謂"],
      ["陳同學問的", "姓加稱謂"],
    ];
    for (const [text, name] of positives) {
      const hit = PII.filter(([, pattern]) => pattern.test(text)).map(([n]) => n);
      expect(hit, text).toContain(name);
    }
  });

  it("題目裡只有虛構的測試用內容：不含任何真實系所、校名、真人名稱的關鍵字", () => {
    for (const q of QUESTIONS) expect(q.text, q.id).not.toMatch(/大學|學院|企管系|研究所|教務處|註冊組/);
  });
});
