// 語意分析表（選文件用）：檔頭四個欄位的檢查、與題庫的相似度檢查、建置產出。
// 初稿由 AI 擬、人工審核；這裡檢查的是格式與規則，不是內容好不好。

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { ROUTING_FILE, runBuild } from "../scripts/build-library";
import { assembleLibrary } from "../scripts/library";
import { ROUTING_LIMITS, buildRoutingTable, dice, normalizeQuestion, parseEvalQuestions, tooSimilar } from "../scripts/routing";
import { cleanup, doc, makeProject, outDir } from "./helpers";

afterAll(cleanup);

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const j = (x: unknown) => JSON.stringify(x);

const GOOD = {
  summary: j("這是一份測試文件的一句摘要。"),
  topics: j(["主題甲", "主題乙", "主題丙"]),
  example_questions: j(["測試問題範例甲是什麼？", "測試問題範例乙怎麼辦？", "測試問題範例丙在哪裡？"]),
};

/** 組出 library 並跑 buildRoutingTable；overrides 以 id 指定各文件額外的檔頭欄位。 */
function table(overrides: Record<string, Record<string, string>>, evalQuestions: { id: string; question: string }[] | null = null, publicFlag: Record<string, string> = {}) {
  const files = Object.entries(overrides).map(([id, extra]) => ({
    rel: `${id}.md`,
    bytes: new TextEncoder().encode(doc(id, "內文。\n", { ...extra, ...(publicFlag[id] ? { public: publicFlag[id]! } : {}) })),
  }));
  const assembled = assembleLibrary(files);
  expect(assembled.problems).toEqual([]);
  const loadEval = vi.fn(() => evalQuestions);
  const result = buildRoutingTable(assembled.library.docs, assembled.routing, loadEval);
  return { ...result, assembled, loadEval };
}

describe("相似度（example_questions 與題庫題目）", () => {
  it("正規化：去掉空白與標點、全形轉半形、不分大小寫", () => {
    expect(normalizeQuestion("  Ａb，c？ 學分 ")).toBe("abc學分");
  });

  it("相同（只差標點或空白）→ 太像", () => {
    expect(tooSimilar("抵免學分最多可以抵多少？", "抵免學分最多可以抵多少")).toBe(true);
    expect(tooSimilar("抵免 學分 最多可以抵多少!", "抵免學分最多可以抵多少？")).toBe(true);
  });

  it("只是改寫（字詞對調、換說法但大部分字相同）→ 太像", () => {
    expect(tooSimilar("學位考試成績要幾分才算及格？", "學位考試成績幾分才算及格")).toBe(true);
    expect(tooSimilar("企管系博士班的學位考試要在口試日前幾天完成申請？", "博士班學位考試要在口試日前幾天完成申請")).toBe(true);
  });

  it("一個完整包含另一個（短的至少 8 字）→ 太像；太短的包含不算", () => {
    expect(tooSimilar("請問論文書背最下方要留多少空白", "論文書背最下方要留多少空白")).toBe(true);
    expect(tooSimilar("學分是什麼", "論文格式的規定")).toBe(false); // 短而且不相關
  });

  it("主題不同的問題 → 不算太像", () => {
    expect(tooSimilar("離校手續單一窗口什麼時候開放？", "論文全文檔上傳的檔案格式有什麼限制？")).toBe(false);
    expect(tooSimilar("在職專班的修業年限最長幾年？", "學位考試成績要幾分才算及格？")).toBe(false);
  });

  it("空字串與純標點不算太像（避免誤判）", () => {
    expect(tooSimilar("", "任何問題")).toBe(false);
    expect(tooSimilar("？？？", "！！！")).toBe(false);
  });

  it("dice：相同是 1、完全不同是 0、介於其間", () => {
    expect(dice("abcd", "abcd")).toBe(1);
    expect(dice("abcd", "wxyz")).toBe(0);
    expect(dice("abcd", "abce")).toBeGreaterThan(0);
    expect(dice("a", "b")).toBe(0);
  });
});

describe("題庫檔的讀取", () => {
  it("取出每題的 id 與題目", () => {
    expect(parseEvalQuestions(j({ questions: [{ id: "t-1", question: "甲" }, { question: "乙" }] }))).toEqual([
      { id: "t-1", question: "甲" },
      { id: "#2", question: "乙" },
    ]);
  });

  it("不是 JSON、沒有 questions 清單、題目不是文字 → 丟錯（建置不能默默略過檢查）", () => {
    expect(() => parseEvalQuestions("不是 JSON")).toThrow("不是有效的 JSON");
    expect(() => parseEvalQuestions(j({}))).toThrow("沒有 questions 清單");
    expect(() => parseEvalQuestions(j({ questions: [{ id: "x" }] }))).toThrow("沒有題目文字");
  });
});

describe("buildRoutingTable：沒寫欄位", () => {
  it("所有公開文件都沒有分析表欄位 → 空表、沒有問題、不讀題庫", () => {
    const r = table({ a: {}, b: {} });
    expect(r.table).toEqual([]);
    expect(r.problems).toEqual([]);
    expect(r.chars).toBe(0);
    expect(r.loadEval).not.toHaveBeenCalled();
  });
});

describe("buildRoutingTable：欄位檢查", () => {
  it("全部合格 → 產出表（只含需要的欄位，not_for 沒寫就是空清單）", () => {
    const r = table({ a: { ...GOOD }, b: { ...GOOD, not_for: j(["博士班"]) } });
    expect(r.problems).toEqual([]);
    expect(r.table.map((e) => e.id)).toEqual(["a", "b"]);
    expect(r.table[0]).toEqual({
      id: "a",
      title: "標題-a",
      stages: [],
      summary: "這是一份測試文件的一句摘要。",
      topics: ["主題甲", "主題乙", "主題丙"],
      example_questions: ["測試問題範例甲是什麼？", "測試問題範例乙怎麼辦？", "測試問題範例丙在哪裡？"],
      not_for: [],
    });
    expect(r.table[1]!.not_for).toEqual(["博士班"]);
    expect(r.chars).toBeGreaterThan(0);
  });

  it("只要有一份寫了任何欄位，所有公開文件都必須有 summary、topics、example_questions", () => {
    const r = table({ a: { ...GOOD }, b: {} });
    expect(r.problems).toEqual(["b：summary 必須是非空字串", "b：缺少 topics", "b：缺少 example_questions"]);
    expect(r.table).toEqual([]);
  });

  it("只寫了 not_for 也算「有人開始寫」，其他文件就必須補齊", () => {
    const r = table({ a: { not_for: j(["甲"]) }, b: { ...GOOD } });
    expect(r.problems.some((p) => p.startsWith("a：缺少 topics"))).toBe(true);
  });

  it("數量與長度上限", () => {
    const long = "字".repeat(ROUTING_LIMITS.summaryMax + 1);
    const r = table({
      a: {
        summary: j(long),
        topics: j(["甲", "乙"]), // 太少
        example_questions: j(["問題一？", "問題二？", "問題三？", "問題四？", "問題五？", "問題六？"]), // 太多
        not_for: j(["x"].concat(Array(ROUTING_LIMITS.notForMax).fill("y").map((v, i) => `${v}${i}`))), // 太多
      },
    });
    expect(r.problems).toContain(`a：summary 超過 ${ROUTING_LIMITS.summaryMax} 字`);
    expect(r.problems.some((p) => p.startsWith("a：topics 需要 3 到 24 項"))).toBe(true);
    expect(r.problems.some((p) => p.startsWith("a：example_questions 需要 3 到 5 項"))).toBe(true);
    expect(r.problems.some((p) => p.startsWith("a：not_for 需要 0 到 5 項"))).toBe(true);
  });

  it("單項太長、含 < > 或換行 → 有問題", () => {
    const r = table({
      a: {
        ...GOOD,
        topics: j(["正常", "含<標籤>", "第三項"]),
        example_questions: j(["正常的問題範例甲嗎？", "有\n換行的問題範例乙", "字".repeat(ROUTING_LIMITS.questionMax + 1)]),
      },
    });
    expect(r.problems).toContain("a：topics 第 2 項含有 < 或 >");
    expect(r.problems).toContain("a：example_questions 第 2 項含有控制字元或換行");
    expect(r.problems).toContain(`a：example_questions 第 3 項超過 ${ROUTING_LIMITS.questionMax} 字`);
  });

  it("型別不對（不是字串、不是清單、清單裡有非字串或空字串）→ 有問題", () => {
    const r = table({
      a: { summary: j(["不是字串"]), topics: j("不是清單"), example_questions: j(["甲", ["乙"], "丙"]) },
      b: { ...GOOD, topics: j(["甲", "", "丙"]) },
    });
    expect(r.problems).toContain("a：summary 必須是非空字串");
    expect(r.problems).toContain("a：topics 必須是非空字串的清單");
    expect(r.problems).toContain("a：example_questions 必須是非空字串的清單");
    expect(r.problems).toContain("b：topics 必須是非空字串的清單");
  });

  it("topics 上限是 24：剛好 24 項通過", () => {
    expect(ROUTING_LIMITS.topicsMax).toBe(24);
    const topics = Array.from({ length: 24 }, (_, i) => `主題${i + 1}`);
    const r = table({ a: { ...GOOD, topics: j(topics) } });
    expect(r.problems).toEqual([]);
    expect(r.table[0]?.topics).toHaveLength(24);
  });

  it("topics 上限是 24：25 項報錯", () => {
    const topics = Array.from({ length: 25 }, (_, i) => `主題${i + 1}`);
    const r = table({ a: { ...GOOD, topics: j(topics) } });
    expect(r.problems.some((p) => p.startsWith("a：topics 需要 3 到 24 項"))).toBe(true);
  });

  it("同一份文件的項目重複 → 有問題", () => {
    const r = table({ a: { ...GOOD, topics: j(["甲甲", "甲甲", "丙丙"]) } });
    expect(r.problems).toContain("a：topics 有重複的項目");
  });

  it("整張表超過字數上限 → 有問題", () => {
    const big = Array.from({ length: 12 }, (_, i) => `${"字".repeat(14)}${i}`);
    const files: Record<string, Record<string, string>> = {};
    for (let i = 0; i < 40; i++) files[`doc${i}`] = { summary: j("摘要".repeat(40)), topics: j(big), example_questions: j([`問題${i}甲甲甲甲？`, `問題${i}乙乙乙乙？`, `問題${i}丙丙丙丙？`]) };
    const r = table(files);
    expect(r.problems.some((p) => p.includes(`超過上限 ${ROUTING_LIMITS.tableMaxChars} 字`))).toBe(true);
  });
});

describe("buildRoutingTable：與題庫的相似度、文件之間的相似度", () => {
  const EVAL = [{ id: "t-9", question: "企管系碩士班的學生，抵免學分最多可以抵多少？" }];

  it("example_questions 與題庫題目相同 → 有問題（指出題庫題號，不印題目）", () => {
    const r = table({ a: { ...GOOD, example_questions: j(["企管系碩士班的學生，抵免學分最多可以抵多少？", "乙乙乙乙乙乙乙乙？", "丙丙丙丙丙丙丙丙？"]) } }, EVAL);
    expect(r.problems).toEqual(["a：example_questions 第 1 項與題庫題目 t-9 相同或過於相近"]);
    expect(r.table).toEqual([]);
  });

  it("只是改寫 → 有問題", () => {
    const r = table({ a: { ...GOOD, example_questions: j(["抵免學分最多可以抵多少", "乙乙乙乙乙乙乙乙？", "丙丙丙丙丙丙丙丙？"]) } }, EVAL);
    expect(r.problems).toEqual(["a：example_questions 第 1 項與題庫題目 t-9 相同或過於相近"]);
  });

  it("沒有題庫（loadEval 回 null）→ 不做這項檢查", () => {
    const r = table({ a: { ...GOOD, example_questions: j(["企管系碩士班的學生，抵免學分最多可以抵多少？", "乙乙乙乙乙乙乙乙？", "丙丙丙丙丙丙丙丙？"]) } }, null);
    expect(r.problems).toEqual([]);
    expect(r.loadEval).toHaveBeenCalledTimes(1);
  });

  it("同一份文件內的問題範例互相太像 → 有問題；不同文件之間很像只警告", () => {
    const same = table({ a: { ...GOOD, example_questions: j(["修業年限最長幾年呢？", "修業年限最長是幾年呢", "完全不同的丙丙丙丙？"]) } });
    expect(same.problems).toContain("a：example_questions 第 2 項與同一份文件的其他問題範例相同或過於相近");
    const cross = table({
      a: { ...GOOD, example_questions: j(["修業年限最長幾年呢？", "甲甲甲甲甲甲？", "乙乙乙乙乙乙？"]) },
      b: { ...GOOD, example_questions: j(["修業年限最長是幾年呢", "丙丙丙丙丙丙？", "丁丁丁丁丁丁？"]) },
    });
    expect(cross.problems).toEqual([]);
    expect(cross.warnings.length).toBe(1);
    expect(cross.warnings[0]).toContain("b：example_questions 第 1 項與 a 的問題範例很像");
  });
});

describe("不公開文件的分析表欄位不進任何地方", () => {
  it("assembleLibrary 的 routing 只含公開文件", () => {
    const files = [
      { rel: "pub.md", bytes: new TextEncoder().encode(doc("pub", "內文。\n", { ...GOOD })) },
      { rel: "sec.md", bytes: new TextEncoder().encode(doc("sec", "祕密內文。\n", { ...GOOD, public: "false", summary: j("SECRET-SUMMARY-5521") })) },
    ];
    const a = assembleLibrary(files);
    expect(a.routing.map((r) => r.id)).toEqual(["pub"]);
    expect(JSON.stringify(a.routing)).not.toContain("SECRET-SUMMARY-5521");
  });

  it("建置產出（routing.ts 與其他檔案）找不到不公開文件的分析表內容", () => {
    const root = makeProject({
      "library/pub.md": doc("pub", "公開內文。\n", { ...GOOD }),
      "library/sec.md": doc("sec", "祕密內文甲乙丙丁戊己庚辛。\n", {
        ...GOOD,
        public: "false",
        title: "祕密標題",
        summary: j("SECRET-SUMMARY-5521"),
        topics: j(["祕密主題一", "祕密主題二", "祕密主題三"]),
      }),
    });
    const r = runBuild({ root, out: outDir(root) });
    expect(r.exitCode).toBe(0);
    const routingTs = readFileSync(path.join(outDir(root), ROUTING_FILE), "utf-8");
    expect(routingTs).toContain("這是一份測試文件的一句摘要"); // 對照組：公開文件的內容在裡面
    for (const secret of ["SECRET-SUMMARY-5521", "祕密主題", "祕密標題", "sec"]) expect(routingTs, secret).not.toContain(`"${secret}"`);
    expect(routingTs).not.toContain("SECRET-SUMMARY-5521");
    expect(routingTs).not.toContain("祕密主題");
    expect([...r.stdout, ...r.stderr].join("\n")).not.toContain("SECRET-SUMMARY-5521");
  });
});

describe("runBuild 與語意分析表", () => {
  it("沒有分析表欄位的文件庫：建置成功、routing.ts 是空表、不讀題庫檔", () => {
    const root = makeProject({ "library/a.md": doc("a") });
    const read: string[] = [];
    const r = runBuild({ root, out: outDir(root), reader: (p) => (read.push(p), readFileSync(p)) });
    expect(r.exitCode).toBe(0);
    expect(readFileSync(path.join(outDir(root), ROUTING_FILE), "utf-8")).toContain("ROUTING_TABLE: RoutingEntry[] = []");
    expect(read.some((p) => p.endsWith("questions.json"))).toBe(false);
    expect(r.stdout.join("\n")).toContain("語意分析表：沒有");
  });

  it("欄位有問題 → 建置失敗、說明哪份文件哪個欄位、舊的 routing.ts 被清掉", () => {
    const ok = makeProject({ "library/a.md": doc("a", "內文。\n", { ...GOOD }) });
    expect(runBuild({ root: ok, out: outDir(ok) }).exitCode).toBe(0);
    expect(readFileSync(path.join(outDir(ok), ROUTING_FILE), "utf-8")).toContain('"id": "a"');
    const bad = makeProject({ "library/a.md": doc("a", "內文。\n", { ...GOOD, topics: j(["甲"]) }) });
    const first = runBuild({ root: bad, out: outDir(ok) });
    expect(first.exitCode).toBe(1);
    expect(first.stderr.join("\n")).toContain("a：topics 需要 3 到 24 項");
    expect(() => readFileSync(path.join(outDir(ok), ROUTING_FILE))).toThrow();
  });

  it("example_questions 與 eval/questions.json 的題目太像 → 建置失敗", () => {
    const root = makeProject({
      "library/a.md": doc("a", "內文。\n", { ...GOOD, example_questions: j(["今天的天氣如何呢朋友？", "乙乙乙乙乙乙乙乙？", "丙丙丙丙丙丙丙丙？"]) }),
      "eval/questions.json": j({ questions: [{ id: "t-17", question: "今天的天氣如何？" }] }),
    });
    const r = runBuild({ root, out: outDir(root) });
    expect(r.exitCode).toBe(1);
    expect(r.stderr.join("\n")).toContain("a：example_questions 第 1 項與題庫題目 t-17 相同或過於相近");
    expect(r.stderr.join("\n")).not.toContain("今天的天氣");
  });

  it("eval/questions.json 壞掉 → 建置失敗（不能默默略過檢查）", () => {
    const root = makeProject({ "library/a.md": doc("a", "內文。\n", { ...GOOD }), "eval/questions.json": "壞掉的檔案" });
    const r = runBuild({ root, out: outDir(root) });
    expect(r.exitCode).toBe(1);
    expect(r.stderr.join("\n")).toContain("eval/questions.json 不是有效的 JSON");
  });

  it("不認得的欄位仍然報錯（只放行這四個名稱）", () => {
    const root = makeProject({ "library/a.md": doc("a", "內文。\n", { ...GOOD, summery: j("拼錯") }) });
    const r = runBuild({ root, out: outDir(root) });
    expect(r.exitCode).toBe(1);
    expect(r.stderr.join("\n")).toContain("a.md：不認得的欄位 summery");
  });

  it("分析表欄位不進 library.ts（回答用的文件資料）與 manifest", () => {
    const root = makeProject({ "library/a.md": doc("a", "內文。\n", { ...GOOD }) });
    expect(runBuild({ root, out: outDir(root) }).exitCode).toBe(0);
    for (const name of ["library.ts", "manifest.json", "data.ts"]) {
      const text = readFileSync(path.join(outDir(root), name), "utf-8");
      expect(text, name).not.toContain("這是一份測試文件的一句摘要");
      expect(text, name).not.toContain("example_questions");
    }
  });
});

describe("真實文件庫的分析表（初稿由 AI 擬、人工審核）", () => {
  const root = makeProject({}); // 只借用暫存資料夾放產出
  const result = runBuild({ root: REPO_ROOT, out: outDir(root) });
  const generated = () => readFileSync(path.join(outDir(root), ROUTING_FILE), "utf-8");
  const entries = () => JSON.parse(generated().slice(generated().indexOf("= ") + 2, generated().lastIndexOf(";"))) as {
    id: string; title: string; stages: string[]; summary: string; topics: string[]; example_questions: string[]; not_for: string[];
  }[];

  it("建置成功，每一份公開文件都有分析表，id 與文件庫一致", () => {
    expect(result.exitCode, result.stderr.join("\n")).toBe(0);
    const ids = JSON.parse(readFileSync(path.join(outDir(root), "manifest.json"), "utf-8")).docs.map((d: { id: string }) => d.id).sort();
    expect(entries().map((e) => e.id).sort()).toEqual(ids);
    expect(ids.length).toBe(13);
  });

  it("整張表的字數在上限內", () => {
    const chars = entries().reduce((n, e) => n + Array.from([e.title, e.summary, ...e.topics, ...e.example_questions, ...e.not_for].join("")).length, 0);
    expect(chars).toBeLessThanOrEqual(ROUTING_LIMITS.tableMaxChars);
  });

  it("每份文件的 example_questions 都與題庫（eval/questions.json）的每一題不相同也不相近", () => {
    const evalQuestions = parseEvalQuestions(readFileSync(path.join(REPO_ROOT, "eval", "questions.json"), "utf-8"));
    expect(evalQuestions.length).toBe(38);
    for (const e of entries()) {
      for (const q of e.example_questions) {
        for (const t of evalQuestions) expect(tooSimilar(q, t.question), `${e.id}：${q} ↔ ${t.id}`).toBe(false);
      }
    }
  });

  it("分析表的文字沒有 < >、換行或控制字元", () => {
    for (const e of entries()) {
      for (const s of [e.summary, ...e.topics, ...e.example_questions, ...e.not_for]) {
        expect(/[<>\n\r\u0000-\u001f]/.test(s), `${e.id}：${s}`).toBe(false);
      }
    }
  });

  it("每份文件的 stages 與文件庫一致（空 = 所有階段）", () => {
    const lib = JSON.parse(readFileSync(path.join(outDir(root), "manifest.json"), "utf-8")).docs as { id: string; stages: string[] }[];
    for (const e of entries()) expect(e.stages, e.id).toEqual(lib.find((d) => d.id === e.id)!.stages);
  });
});
