// 建置腳本（scripts/build-library.ts）的測試。
// 重點：public:false 的文件不得進包；raw_docs/ 與 library_archive/ 不得被讀；
// 檔頭有問題時建置失敗；contact.json 無效只警告；空文件庫不是錯誤。

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { BUDGET_WARN_MARGIN, ConfigLimitError, GENERATED_FILES, checkBudget, parseMaxPromptChars, runBuild } from "../scripts/build-library";
import { classifyFile, comparePaths } from "../scripts/library";
import { selectDocuments } from "../src/selector";
import {
  cleanup,
  doc,
  generatedExists,
  header,
  makeProject,
  outDir,
  readLibrary,
  readManifest,
  readOutputs,
} from "./helpers";

afterAll(cleanup);

const WORKER = fileURLToPath(new URL("..", import.meta.url));
const TSX_CLI = path.join(WORKER, "node_modules", "tsx", "dist", "cli.mjs");

const GOOD_CONTACT = JSON.stringify({
  phones: [{ number: "03-111-0001", for: ["甲班"] }],
  sources: ["https://example.test"],
  checked_on: "2026-01-02",
});

function build(root: string, extra: { library?: string; reader?: (p: string) => Uint8Array } = {}) {
  return runBuild({ root, out: outDir(root), ...extra });
}

describe("(a) public:false 的文件不得進包", () => {
  const SECRET_ID = "secret-notes";
  const SECRET_TITLE = "祕密標題甲乙丙";
  const SECRET_BODY = "PRIVATE-BODY-MARKER-8841 祕密內文丁戊己庚辛壬癸";
  const root = makeProject({
    "library/ok-doc.md": doc("ok-doc", "PUBLIC-MARKER-1207 公開內文\n"),
    [`library/${SECRET_ID}.md`]: doc(SECRET_ID, SECRET_BODY + "\n", { public: "false", title: SECRET_TITLE }),
    "library/sub/also-secret.md": doc("also-secret", "第二份不公開文件的內文XYZ\n", { public: "false" }),
  });
  const result = build(root);

  it("建置成功，略過 2 份", () => {
    expect(result.exitCode).toBe(0);
    expect(readManifest(outDir(root)).skipped_private).toBe(2);
    expect(readLibrary(outDir(root)).skipped_private).toBe(2);
  });

  it("三個產出與終端機訊息都找不到不公開文件的 id、標題、內文", () => {
    const outputs = readOutputs(outDir(root));
    const everything = [outputs.library, outputs.data, outputs.manifest, ...result.stdout, ...result.stderr].join("\n");
    for (const secret of [SECRET_ID, SECRET_TITLE, "PRIVATE-BODY-MARKER-8841", "祕密內文丁戊己", "also-secret", "第二份不公開"]) {
      expect(everything, secret).not.toContain(secret);
    }
  });

  it("對照組：公開文件的內容確實在產出裡（掃描不是空轉）", () => {
    expect(readOutputs(outDir(root)).library).toContain("PUBLIC-MARKER-1207");
    expect(readLibrary(outDir(root)).docs.map((d) => d.id)).toEqual(["ok-doc"]);
  });

  it("manifest 不列出不公開文件的檔名", () => {
    expect(JSON.stringify(readManifest(outDir(root)))).not.toContain("secret");
  });

  it("不公開文件的檔頭照樣檢查：有問題就建置失敗", () => {
    const bad = makeProject({
      "library/ok-doc.md": doc("ok-doc"),
      "library/secret-notes.md": header("secret-notes", { public: "false", version_date: "壞日期" }) + "內文\n",
    });
    const r = build(bad);
    expect(r.exitCode).toBe(1);
    expect(r.stderr.join("\n")).toContain("secret-notes.md：version_date 格式錯誤");
  });
});

describe("(b) raw_docs/ 與 library_archive/ 不得被讀", () => {
  const SECRET_ASCII = "RAW-DOCS-SECRET-5521";
  const SECRET_ZH = "原始檔祕密字樣甲乙";
  const root = makeProject({
    // 最壞情況：raw_docs 裡的檔案檔頭完整、而且寫 public: true
    "raw_docs/leak.md": doc("leak", `${SECRET_ASCII} ${SECRET_ZH}\n`),
    "raw_docs/scan.pdf": "%PDF 假的原始檔",
    "library/ok-doc.md": doc("ok-doc", "公開內容\n"),
    "library/library_archive/old-version.md": doc("ok-doc", "ARCHIVE-OLD-CONTENT 舊版內容\n", { version_date: "2020-01-01" }),
    "library/library_archive/broken.md": "壞掉的封存檔，沒有檔頭",
    "library/sub/library_archive/deeper.md": "更深一層的封存檔，也是壞的",
    "data/stages.json": JSON.stringify({ stages: ["口試前"] }),
    "data/contact.json": GOOD_CONTACT,
  });
  const reads: string[] = [];
  const result = build(root, { reader: (p) => (reads.push(p), readFileSync(p)) });
  const rel = (p: string) => path.relative(root, p).split(path.sep).join("/");

  it("建置成功（壞掉的封存檔沒有被讀，所以沒有造成失敗）", () => {
    expect(result.exitCode).toBe(0);
    expect(result.stderr.join("\n")).not.toContain("沒有檔頭");
  });

  it("讀取記錄裡只有文件庫的 .md、stages.json、contact.json", () => {
    expect(reads.map(rel).sort()).toEqual(["data/contact.json", "data/stages.json", "library/ok-doc.md"]);
    expect(reads.some((p) => p.includes("raw_docs") || p.includes("library_archive"))).toBe(false);
  });

  it("產出與訊息找不到 raw_docs 的內容，也沒有封存舊版的內容", () => {
    const outputs = readOutputs(outDir(root));
    const everything = [outputs.library, outputs.data, outputs.manifest, ...result.stdout, ...result.stderr].join("\n");
    for (const secret of [SECRET_ASCII, SECRET_ZH, "ARCHIVE-OLD-CONTENT", "舊版內容", "leak"]) {
      expect(everything, secret).not.toContain(secret);
    }
  });

  it("文件庫路徑指到 raw_docs 或 library_archive 之下：拒絕，而且不讀任何檔案", () => {
    for (const dir of ["raw_docs", "library/library_archive"]) {
      const spy: string[] = [];
      const r = build(root, { library: path.join(root, ...dir.split("/")), reader: (p) => (spy.push(p), readFileSync(p)) });
      expect(r.exitCode, dir).toBe(1);
      expect(r.stderr.join("\n")).toContain("不可以在");
      expect(spy, dir).toEqual([]);
      expect(generatedExists(outDir(root)), dir).toEqual([false, false, false]);
    }
  });

  it("文件庫裡的符號連結（連到 raw_docs）被拒絕", (ctx) => {
    const project = makeProject({ "raw_docs/leak.md": doc("leak", `${SECRET_ASCII}\n`), "library/ok-doc.md": doc("ok-doc") });
    try {
      symlinkSync(path.join(project, "raw_docs"), path.join(project, "library", "link"), "junction");
    } catch {
      ctx.skip(); // 這台機器不允許建立符號連結或 junction
      return;
    }
    const r = build(project);
    expect(r.exitCode).toBe(1);
    expect(r.stderr.join("\n")).toContain("符號連結");
    expect(r.stderr.join("\n")).not.toContain(SECRET_ASCII);
    expect(generatedExists(outDir(project))).toEqual([false, false, false]);
  });
});

describe("檔案分類與排序規則", () => {
  it("classifyFile", () => {
    expect(classifyFile("a.md")).toBe("read");
    expect(classifyFile("sub/deep/a.md")).toBe("read");
    expect(classifyFile("library_archive/a.md")).toBe("archive");
    expect(classifyFile("x/library_archive/y/a.md")).toBe("archive");
    expect(classifyFile("library_archive.md")).toBe("read"); // 只有資料夾名稱算封存
    expect(classifyFile(".gitkeep")).toBe("ignored");
    expect(classifyFile("notes.txt")).toBe("ignored");
    expect(classifyFile("a.MD")).toBe("wrong_case_md");
    expect(classifyFile("a.Md")).toBe("wrong_case_md");
    expect(classifyFile("library_archive/a.MD")).toBe("archive"); // 封存資料夾裡的不警告
  });

  it("classifyFile：OKF 保留檔名（只有最上層的 index.md 是目錄）", () => {
    expect(classifyFile("index.md")).toBe("okf_index");
    expect(classifyFile("sub/index.md")).toBe("okf_reserved");
    expect(classifyFile("log.md")).toBe("okf_reserved");
    expect(classifyFile("sub/log.md")).toBe("okf_reserved");
    expect(classifyFile("library_archive/index.md")).toBe("archive");
    expect(classifyFile("library_archive/log.md")).toBe("archive");
    expect(classifyFile("my-index.md")).toBe("read");
    expect(classifyFile("INDEX.MD")).toBe("wrong_case_md");
  });

  it("comparePaths 逐層比較（資料夾 m 排在檔案 m-x.md 之前）", () => {
    const sorted = ["z.md", "m-x.md", "m/c.md", "a.md"].sort(comparePaths);
    expect(sorted).toEqual(["a.md", "m/c.md", "m-x.md", "z.md"]);
  });
});

describe("副檔名大小寫不對的 md：警告、不載入、不使建置失敗", () => {
  const root = makeProject({
    "library/good-doc.md": doc("good-doc"),
    "library/upper-doc.MD": doc("upper-doc"),
    "library/sub/mixed-doc.Md": doc("mixed-doc"),
    "library/library_archive/archived.MD": "封存資料夾裡的不警告",
  });
  const result = build(root);

  it("建置成功，只載入小寫 .md", () => {
    expect(result.exitCode).toBe(0);
    expect(readLibrary(outDir(root)).docs.map((d) => d.id)).toEqual(["good-doc"]);
  });

  it("警告列出每一個檔名", () => {
    const warning = result.stderr.find((l) => l.startsWith("警告：文件庫裡有副檔名不是小寫 .md"))!;
    expect(warning).toBeDefined();
    expect(warning).toContain("upper-doc.MD");
    expect(warning).toContain("sub/mixed-doc.Md");
    expect(warning).not.toContain("archived.MD");
    expect(warning).not.toContain("good-doc.md");
  });
});

describe("檔頭有問題：建置失敗、一次報完、不含檔案內容、清掉舊產出", () => {
  it("未知欄位、id 與檔名不符、id 字元不合法、id 重複", () => {
    const BODY_SECRET = "BODY-SECRET-3390";
    const root = makeProject({
      "library/typo-doc.md": header("typo-doc", {}).replace("---\n", "---\ntitel: 打錯字\n") + BODY_SECRET + "\n",
      "library/wrong-name.md": doc("another-id", BODY_SECRET + "\n"),
      "library/bad.id.md": doc("bad.id", BODY_SECRET + "\n"),
      "library/dup-doc.md": doc("dup-doc"),
      "library/sub/dup-doc.md": doc("dup-doc", BODY_SECRET + "\n"),
    });
    // 先放一份「舊的產出」，失敗後必須被清掉
    mkdirSync(outDir(root), { recursive: true });
    for (const n of GENERATED_FILES) writeFileSync(path.join(outDir(root), n), "舊的產出");

    const r = build(root);
    expect(r.exitCode).toBe(1);
    const text = r.stderr.join("\n");
    expect(text).toContain("typo-doc.md：不認得的欄位 titel");
    expect(text).toContain("wrong-name.md：id 與檔名不一致");
    expect(text).toContain("bad.id.md：id 只能用英數字、底線、連字號");
    expect(text).toContain("sub/dup-doc.md：id 重複（也出現在 dup-doc.md）");
    expect(text).not.toContain(BODY_SECRET);
    expect(generatedExists(outDir(root))).toEqual([false, false, false]);
  });

  it("不是 UTF-8 的檔案", () => {
    const root = makeProject({ "library/ok-doc.md": doc("ok-doc") });
    writeFileSync(path.join(root, "library", "bad-doc.md"), Buffer.from([0x2d, 0x2d, 0x2d, 0x0a, 0xc3, 0x28, 0x0a]));
    const r = build(root);
    expect(r.exitCode).toBe(1);
    expect(r.stderr.join("\n")).toContain("bad-doc.md：不是 UTF-8 編碼");
  });
});

describe("階段選單與聯絡方式", () => {
  it("contact.json 不存在：警告、不收錄、結束碼 0", () => {
    const root = makeProject({ "library/ok-doc.md": doc("ok-doc") });
    const r = build(root);
    expect(r.exitCode).toBe(0);
    expect(r.stderr.join("\n")).toContain("警告：找不到 data/contact.json");
    expect(readOutputs(outDir(root)).data).toContain("export const CONTACT: Contact | null = null;");
    expect(readManifest(outDir(root)).contact.included).toBe(false);
  });

  it("contact.json 無效：警告（只含欄位名稱）、不收錄、結束碼 0", () => {
    const bad = JSON.stringify({ phones: [{ number: "祕密電話QQQ", for: ["甲"] }], sources: ["https://example.test"], checked_on: "2026-01-02" });
    const root = makeProject({ "library/ok-doc.md": doc("ok-doc"), "data/contact.json": bad });
    const r = build(root);
    expect(r.exitCode).toBe(0);
    const text = r.stderr.join("\n");
    expect(text).toContain("phones[0].number 格式不對");
    expect(text).not.toContain("祕密電話QQQ");
    expect(readOutputs(outDir(root)).data).not.toContain("祕密電話QQQ");
    expect(readManifest(outDir(root)).contact.included).toBe(false);
  });

  it("contact.json 不是 JSON：警告、不收錄、結束碼 0", () => {
    const root = makeProject({ "library/ok-doc.md": doc("ok-doc"), "data/contact.json": "{壞掉" });
    const r = build(root);
    expect(r.exitCode).toBe(0);
    expect(r.stderr.join("\n")).toContain("不是合法的 JSON");
  });

  it("contact.json 有效：收錄", () => {
    const root = makeProject({ "library/ok-doc.md": doc("ok-doc"), "data/contact.json": GOOD_CONTACT });
    const r = build(root);
    expect(r.exitCode).toBe(0);
    expect(r.stderr.filter((l) => l.startsWith("警告"))).toEqual([]);
    expect(readOutputs(outDir(root)).data).toContain("03-111-0001");
    expect(readManifest(outDir(root)).contact.included).toBe(true);
  });

  it("stages.json 格式錯：建置失敗並清掉舊產出", () => {
    const root = makeProject({ "library/ok-doc.md": doc("ok-doc"), "data/stages.json": '{"stages": ["離校", "離校"]}' });
    mkdirSync(outDir(root), { recursive: true });
    writeFileSync(path.join(outDir(root), "library.ts"), "舊的產出");
    const r = build(root);
    expect(r.exitCode).toBe(1);
    expect(r.stderr.join("\n")).toContain("階段選單有問題");
    expect(generatedExists(outDir(root))).toEqual([false, false, false]);
  });

  it("stages.json 不存在：階段選單是空的，不失敗", () => {
    const root = makeProject({ "library/ok-doc.md": doc("ok-doc") });
    expect(build(root).exitCode).toBe(0);
    expect(readManifest(outDir(root)).stages).toEqual({ names: [], placeholder: false });
  });

  it("文件的 stages 不在階段選單裡：警告，不失敗", () => {
    const root = makeProject({
      "library/ok-doc.md": doc("ok-doc", "內文\n", { stages: "[口試前, 不存在的階段]" }),
      "data/stages.json": JSON.stringify({ stages: ["口試前"] }),
    });
    const r = build(root);
    expect(r.exitCode).toBe(0);
    expect(r.stderr.join("\n")).toContain("警告：有文件的 stages 不在階段選單裡，選了階段後這些文件會選不到：不存在的階段");
  });
});

describe("空文件庫：與本機版一致（library_empty），不是建置失敗", () => {
  const cases: Record<string, Record<string, string>> = {
    "文件庫資料夾不存在": { "data/stages.json": "{}" },
    "文件庫是空資料夾": { "library/.keep-dir": "" },
    "只有 .gitkeep": { "library/.gitkeep": "" },
    "全部都是不公開": { "library/secret.md": doc("secret", "x\n", { public: "false" }) },
    "只有封存資料夾": { "library/library_archive/old.md": doc("old") },
  };
  for (const [name, files] of Object.entries(cases)) {
    it(name, () => {
      const root = makeProject(files);
      const r = build(root);
      expect(r.exitCode).toBe(0);
      expect(r.stderr.join("\n")).toContain("提醒：文件庫是空的");
      const library = readLibrary(outDir(root));
      expect(library.docs).toEqual([]);
      // 交給選文件的邏輯，得到的是 library_empty
      expect(selectDocuments(library, null).status).toBe("library_empty");
      expect(selectDocuments(library, "口試前").status).toBe("library_empty");
      const manifest = readManifest(outDir(root));
      expect(manifest.docs).toEqual([]);
      expect(manifest.total_chars).toBe(0);
      expect(manifest.last_updated).toBeNull();
    });
  }
});

describe("manifest", () => {
  const root = makeProject({
    "library/a-doc.md": doc("a-doc", "一二三\u{1F600}\n", { version_date: "2025-03-01", stages: "[口試前]" }),
    "library/b-doc.md": doc("b-doc", "ABC", { version_date: "2025-09-15" }),
    "library/c-doc.md": doc("c-doc", "x\n", { version_date: "2030-01-01", public: "false" }),
  });
  build(root);
  const manifest = readManifest(outDir(root));

  it("每份文件有 id、版本日期、字數（code point）與位元組數", () => {
    expect(manifest.docs).toEqual([
      { id: "a-doc", title: "標題-a-doc", version_date: "2025-03-01", stages: ["口試前"], path: "a-doc.md", chars: 5, bytes: 14 },
      { id: "b-doc", title: "標題-b-doc", version_date: "2025-09-15", stages: [], path: "b-doc.md", chars: 3, bytes: 3 },
    ]);
  });

  it("總字數、最後更新日期（不含不公開的）、略過份數", () => {
    expect(manifest.total_chars).toBe(8);
    expect(manifest.total_bytes).toBe(17);
    expect(manifest.last_updated).toBe("2025-09-15");
    expect(manifest.skipped_private).toBe(1);
  });

  it("字數與本機版的 len(body) 一致（共用向量 library.json 的 chars 欄位已逐案核對）", () => {
    // 這裡只確認 manifest 用的是同一種算法：emoji 算 1 個字
    expect(manifest.docs[0]!.chars).toBe(Array.from(readLibrary(outDir(root)).docs[0]!.body).length);
  });
});

describe("確定性", () => {
  it("同樣的輸入建兩次，產出逐位元組相同；產出沒有時間戳", () => {
    const root = makeProject({
      "library/b-doc.md": doc("b-doc"),
      "library/a-doc.md": doc("a-doc"),
      "data/stages.json": JSON.stringify({ stages: ["口試前"] }),
      "data/contact.json": GOOD_CONTACT,
    });
    build(root);
    const first = readOutputs(outDir(root));
    const second = (() => {
      const r = runBuild({ root, out: path.join(root, "generated-2") });
      expect(r.exitCode).toBe(0);
      return readOutputs(path.join(root, "generated-2"));
    })();
    expect(second).toEqual(first);
    expect(JSON.stringify(first)).not.toMatch(/20\d\d-\d\d-\d\dT\d\d:/);
    expect(readLibrary(outDir(root)).docs.map((d) => d.id)).toEqual(["a-doc", "b-doc"]);
  });
});

describe("命令列", () => {
  function cli(args: string[]) {
    return spawnSync(process.execPath, [TSX_CLI, "scripts/build-library.ts", ...args], { cwd: WORKER, encoding: "utf-8" });
  }

  it("成功：結束碼 0，標準輸出有摘要，警告在標準錯誤", () => {
    const root = makeProject({ "library/ok-doc.md": doc("ok-doc", "內文\n"), "library/x.MD": "x" });
    const r = cli(["--root", root, "--out", outDir(root)]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("已打包 1 份文件");
    expect(r.stdout).toContain("文件庫最後更新日期：2025-01-01");
    expect(r.stderr).toContain("副檔名不是小寫 .md");
    expect(existsSync(path.join(outDir(root), "manifest.json"))).toBe(true);
  });

  it("檔頭有問題：結束碼 1，錯誤在標準錯誤", () => {
    const root = makeProject({ "library/no-header.md": "沒有檔頭" });
    const r = cli(["--root", root, "--out", outDir(root)]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("no-header.md：沒有檔頭");
  });

  it("空文件庫：結束碼 0，並提醒", () => {
    const root = makeProject({});
    const r = cli(["--root", root, "--out", outDir(root)]);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("文件庫是空的");
    expect(r.stdout).toContain("已打包 0 份文件");
  });

  it("不認得的參數：結束碼不是 0", () => {
    expect(cli(["--bogus", "x"]).status).not.toBe(0);
  });
});

describe("(z) 字數上限：單一來源 config.toml，建置檢查", () => {
  const docs = (...rows: [string, string[], number][]) => rows.map(([id, stages, chars]) => ({ id, stages, chars }));

  it("parseMaxPromptChars：沒有檔案或沒有這個鍵 = 0；後面的註解可以有；不是非負整數就丟錯", () => {
    expect(parseMaxPromptChars(null)).toBe(0);
    expect(parseMaxPromptChars("[limits]\nmax_question_chars = 500\n")).toBe(0);
    expect(parseMaxPromptChars("[limits]\nmax_prompt_chars = 30000    # 單一來源\n")).toBe(30000);
    expect(parseMaxPromptChars("[limits]\nmax_prompt_chars = 0\n")).toBe(0);
    for (const bad of ["abc", "-5", "1.5", "30_000", '"30000"']) {
      expect(() => parseMaxPromptChars(`max_prompt_chars = ${bad}\n`), bad).toThrow(ConfigLimitError);
    }
  });

  it("checkBudget：剛好等於上限通過，多 1 字就是錯誤", () => {
    const stages = ["甲", "乙"];
    expect(checkBudget(docs(["a", ["甲"], 30000]), stages, 30000).errors).toEqual([]);
    const over = checkBudget(docs(["a", ["甲"], 30001]), stages, 30000);
    expect(over.errors).toHaveLength(1);
    expect(over.errors[0]).toContain("甲");
    expect(over.errors[0]).toContain("超過 1 字");
  });

  it("checkBudget：stages 為空的文件每個階段都算；只算該階段適用的文件", () => {
    const r = checkBudget(docs(["all", [], 100], ["a", ["甲"], 50], ["b", ["乙"], 7]), ["甲", "乙"], 0);
    expect(r.totals).toEqual([
      { scope: "甲", chars: 150 },
      { scope: "乙", chars: 107 },
    ]);
  });

  it("checkBudget：餘裕低於警戒值只警告、不是錯誤；剛好等於警戒值不警告", () => {
    const warn = checkBudget(docs(["a", ["甲"], 30000 - BUDGET_WARN_MARGIN + 1]), ["甲"], 30000);
    expect(warn.errors).toEqual([]);
    expect(warn.warnings).toHaveLength(1);
    expect(checkBudget(docs(["a", ["甲"], 30000 - BUDGET_WARN_MARGIN]), ["甲"], 30000).warnings).toEqual([]);
  });

  it("checkBudget：沒有階段選單時，所有文件一起算；上限 0 = 不限制", () => {
    const r = checkBudget(docs(["a", ["甲"], 20000], ["b", [], 15000]), [], 30000);
    expect(r.totals).toEqual([{ scope: "全部文件", chars: 35000 }]);
    expect(r.errors).toHaveLength(1);
    expect(checkBudget(docs(["a", [], 99999999]), ["甲"], 0)).toMatchObject({ errors: [], warnings: [] });
  });

  const STAGES_JSON = JSON.stringify({ stages: ["甲", "乙"] });
  const BODY_A = "字".repeat(100) + "\n";
  const files = (limit: number, body: string) => ({
    "config.toml": `[limits]\nmax_prompt_chars = ${limit}\n`,
    "data/stages.json": STAGES_JSON,
    "library/a.md": doc("a", body, { stages: "[甲]" }),
    "library/b.md": doc("b", "乙階段的內文\n", { stages: "[乙]" }),
  });

  it("建置：任何階段超過上限 → 結束碼 1、說明是哪個階段、舊產出被清掉；剛好等於上限 → 成功", () => {
    const probe = makeProject(files(0, BODY_A));
    build(probe);
    const chars = readManifest(outDir(probe)).docs.find((d) => d.id === "a")!.chars;

    const ok = makeProject(files(chars, BODY_A));
    expect(build(ok).exitCode).toBe(0);
    expect(readOutputs(outDir(ok)).data).toContain(`MAX_PROMPT_CHARS = ${chars};`);

    const bad = makeProject(files(chars - 1, BODY_A));
    const badResult = build(bad);
    expect(badResult.exitCode).toBe(1);
    expect(badResult.stderr.join("\n")).toContain("「甲」");
    expect(badResult.stderr.join("\n")).toContain("超過 1 字");
    expect(generatedExists(outDir(bad))).toEqual([false, false, false]);
  });

  it("建置：餘裕不到警戒值只警告，結束碼仍是 0", () => {
    const root = makeProject(files(1050, BODY_A));
    const r = build(root);
    expect(r.exitCode).toBe(0);
    expect(r.stderr.join("\n")).toContain("警告");
    expect(r.stderr.join("\n")).toContain("只剩");
  });

  it("建置：config.toml 的值不合法 → 建置失敗；沒有 config.toml → 不檢查（0）", () => {
    const bad = makeProject({ ...files(0, "內文\n"), "config.toml": "[limits]\nmax_prompt_chars = abc\n" });
    expect(build(bad).exitCode).toBe(1);
    const none = makeProject({ "library/a.md": doc("a", "內文\n") });
    expect(build(none).exitCode).toBe(0);
    expect(readOutputs(outDir(none)).data).toContain("MAX_PROMPT_CHARS = 0;");
  });

  it("真的專案：config.toml 的上限是 30000，真的 library/ 每個階段都在上限內（建置檢查會通過）", () => {
    const real = path.resolve(WORKER, "..");
    expect(parseMaxPromptChars(readFileSync(path.join(real, "config.toml"), "utf-8"))).toBe(30000);
    const root = makeProject({});
    const r = runBuild({ root: real, out: outDir(root) });
    expect(r.exitCode).toBe(0);
    expect(readOutputs(outDir(root)).data).toContain("MAX_PROMPT_CHARS = 30000;");
  });
});

describe("OKF（Open Knowledge Format v0.3）：index.md 與 type、description", () => {
  const OKF_DOC = (id: string, title: string, description: string) =>
    doc(id, "內文。\n", { title, type: "Procedure", description });
  const INDEX = (...entries: string[]) =>
    '---\nokf_version: "0.3"\ntitle: 測試文件庫\ndescription: 測試用目錄\n---\n# 文件\n\n' + entries.join("\n") + "\n";

  it("真的專案：建置成功，三個產出都不含任何 description（description 只用在 index）", () => {
    const real = path.resolve(WORKER, "..");
    const root = makeProject({});
    const r = runBuild({ root: real, out: outDir(root) });
    expect(r.exitCode).toBe(0);
    const descriptions: string[] = [];
    for (const name of readFileSync(path.join(real, "library", "index.md"), "utf-8").split("\n")) {
      const m = /^- \[[^\]]+\]\(\.\/[^)]+\) - (.+)$/.exec(name);
      if (m) descriptions.push(m[1]!);
    }
    expect(descriptions).toHaveLength(13); // 預期值變更：加入運籌所修業要點（改前：12）
    const outputs = readOutputs(outDir(root));
    const everything = [outputs.library, outputs.data, outputs.manifest].join("\n");
    for (const d of descriptions) expect(everything, d).not.toContain(d);
    expect(everything).not.toContain("okf_version");
  });

  it("index.md 一致：建置成功，index.md 不進打包", () => {
    const root = makeProject({
      "library/a-doc.md": OKF_DOC("a-doc", "甲文件", "甲的摘要。"),
      "library/index.md": INDEX("- [甲文件](./a-doc.md) - 甲的摘要。"),
    });
    const r = build(root);
    expect(r.exitCode).toBe(0);
    expect(readLibrary(outDir(root)).docs.map((d) => d.id)).toEqual(["a-doc"]);
    expect(readOutputs(outDir(root)).library).not.toContain("測試用目錄");
  });

  it("index.md 不一致（描述不同、漏列）：建置失敗，指出 index.md，不印描述內容", () => {
    const root = makeProject({
      "library/a-doc.md": OKF_DOC("a-doc", "甲文件", "甲的摘要。"),
      "library/b-doc.md": OKF_DOC("b-doc", "乙文件", "乙的摘要。"),
      "library/index.md": INDEX("- [甲文件](./a-doc.md) - 不一樣的摘要XYZ。"),
    });
    const r = build(root);
    expect(r.exitCode).toBe(1);
    expect(generatedExists(outDir(root))).toEqual([false, false, false]);
    const err = r.stderr.join("\n");
    expect(err).toContain("index.md：條目描述與檔頭 description 不同：a-doc.md");
    expect(err).toContain("index.md：沒有列出 b-doc.md");
    expect(err).not.toContain("不一樣的摘要XYZ");
  });

  it("log.md 是保留檔名：建置失敗", () => {
    const root = makeProject({ "library/a-doc.md": doc("a-doc"), "library/log.md": "## 2026-12-03\n" });
    const r = build(root);
    expect(r.exitCode).toBe(1);
    expect(r.stderr.join("\n")).toContain("log.md：OKF 保留檔名");
  });
});
