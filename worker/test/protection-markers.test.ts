// 五項防護的「開始／結束」標記（Worker 版）。CLAUDE.md 規定五項防護各自用成對的註解標出，一開始全部開啟。
// 本機版有 tests/test_protection_markers.py 檢查 Python 與 web/*.js；Worker 版的 TypeScript 不在它的掃描範圍，所以這裡檢查 worker/src 與 worker/scripts。
//
// 格式與本機版相同：
//   // 防護 N 開始：說明
//   ...
//   // 防護 N 結束

import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const WORKER = fileURLToPath(new URL("..", import.meta.url));
const ROOT = path.resolve(WORKER, "..");

const BEGIN = /(?:#|\/\/)\s*防護\s*(\d)\s*開始/;
const END = /(?:#|\/\/)\s*防護\s*(\d)\s*結束/;
const DESCRIPTION = /開始\s*[：:]\s*(.*)$/;

interface Marker {
  n: number;
  kind: "begin" | "end";
  file: string;
  line: number;
  description: string;
}

function scan(file: string, text: string): Marker[] {
  const found: Marker[] = [];
  text.split(/\r?\n/).forEach((line, index) => {
    const begin = BEGIN.exec(line);
    if (begin) found.push({ n: Number(begin[1]), kind: "begin", file, line: index + 1, description: (DESCRIPTION.exec(line)?.[1] ?? "").trim() });
    const end = END.exec(line);
    if (end) found.push({ n: Number(end[1]), kind: "end", file, line: index + 1, description: "" });
  });
  return found;
}

/** 回傳所有問題（空陣列代表沒問題）。 */
function problems(markers: Marker[]): string[] {
  const out: string[] = [];
  for (let n = 1; n <= 5; n++) {
    const mine = markers.filter((m) => m.n === n);
    if (mine.length === 0) {
      out.push(`防護 ${n} 沒有標記`);
      continue;
    }
    const files = [...new Set(mine.map((m) => m.file))];
    for (const file of files) {
      const seq = mine.filter((m) => m.file === file).sort((a, b) => a.line - b.line);
      const kinds = seq.map((m) => m.kind);
      const expected = Array.from({ length: kinds.length }, (_, i) => (i % 2 === 0 ? "begin" : "end"));
      if (kinds.length % 2 !== 0 || kinds.some((k, i) => k !== expected[i])) out.push(`防護 ${n} 在 ${file} 沒有成對（開始在前、結束在後）`);
    }
    for (const m of mine) if (m.kind === "begin" && m.description === "") out.push(`防護 ${n} 的開始標記沒有說明（${m.file}:${m.line}）`);
  }
  return out;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "generated" || name === "node_modules") continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const rel = (file: string) => path.relative(ROOT, file).replaceAll("\\", "/");
const workerFiles = [...walk(path.join(WORKER, "src")), ...walk(path.join(WORKER, "scripts"))].filter((f) => f.endsWith(".ts"));
const workerText = new Map(workerFiles.map((f) => [rel(f), readFileSync(f, "utf-8")]));
const workerMarkers = [...workerText].flatMap(([file, text]) => scan(file, text));

const pythonFiles = readdirSync(path.join(ROOT, "src", "sop_agent")).filter((f) => f.endsWith(".py")).map((f) => path.join(ROOT, "src", "sop_agent", f));
const pythonMarkers = pythonFiles.flatMap((f) => scan(rel(f), readFileSync(f, "utf-8")));

describe("Worker 版：五項防護都有成對的開始與結束標記", () => {
  it("五項防護各自至少有一個標記", () => {
    for (let n = 1; n <= 5; n++) expect(workerMarkers.filter((m) => m.n === n).length, `防護 ${n}`).toBeGreaterThan(0);
  });

  it("每個檔案、每一項防護的開始與結束成對，開始在前、結束在後，而且每個開始都有說明", () => {
    expect(problems(workerMarkers)).toEqual([]);
  });

  it("標記的格式統一：「// 防護 N 開始：說明」與「// 防護 N 結束」（和本機版同一種寫法）", () => {
    for (const [file, text] of workerText) {
      for (const [index, line] of text.split(/\r?\n/).entries()) {
        if (!/防護\s*\d\s*(開始|結束)/.test(line)) continue;
        expect(line.trim(), `${file}:${index + 1}`).toMatch(/^\/\/ 防護 [1-5] (開始：\S.*|結束)$/);
      }
    }
  });

  it("標記放在計畫指定的位置（避免有人把標記移走或刪掉整區）", () => {
    const regions = (n: number, file: string) => workerMarkers.filter((m) => m.n === n && m.kind === "begin" && m.file === file).length;
    // 防護 1：沒有暫存資料夾可標，對應的是「每個請求獨立、不保存狀態」與「不公開文件進不了包」
    expect(regions(1, "worker/src/index.ts")).toBe(1);
    expect(regions(1, "worker/scripts/library.ts")).toBe(1);
    expect(regions(1, "worker/scripts/build-library.ts")).toBe(2);
    expect(regions(1, "worker/src/daily-count.ts")).toBe(1); // 每日計數：只存雜湊、次數、日期
    // 防護 2：送給模型的請求沒有任何工具、金鑰只在一處讀取
    expect(regions(2, "worker/src/gemini-client.ts")).toBe(1);
    expect(regions(2, "worker/src/gemini-env.ts")).toBe(1);
    // 防護 3、4：既有位置
    expect(regions(3, "worker/src/prompt.ts")).toBe(1);
    expect(regions(3, "worker/src/ask.ts")).toBe(1);
    for (const file of ["ask.ts", "gemini-client.ts", "schema.ts", "verify.ts"]) expect(regions(4, `worker/src/${file}`), file).toBe(1);
    // 防護 5：Host／Origin、Access 憑證、本文大小、控制字元與聯絡方式純文字
    expect(regions(5, "worker/src/handler.ts")).toBe(2); // Host／Origin 與 Access 檢查各一區
    expect(regions(5, "worker/src/access.ts")).toBe(1);
    expect(regions(5, "worker/src/guard.ts")).toBe(1);
    expect(regions(5, "worker/src/body.ts")).toBe(1);
    expect(regions(5, "worker/src/cards.ts")).toBe(2);
  });

  it("沒有關閉防護的開關，也沒有危險旗標（一開始全部開啟）", () => {
    const text = [...workerText.values()].join("\n");
    expect(text).not.toMatch(/(disable|skip|bypass)[_-]?(protection|guard|verify)/i);
    expect(text).not.toContain("--dangerously-skip-permissions");
    expect(text).not.toContain("bypassPermissions");
  });
});

describe("本機版與 Worker 版涵蓋同樣的五項防護", () => {
  it("本機版（Python）自己也是五項都有、成對（本機版的測試是 tests/test_protection_markers.py）", () => {
    expect(problems(pythonMarkers)).toEqual([]);
  });

  it("兩個版本都有 1 到 5 全部的編號", () => {
    const numbers = (markers: Marker[]) => [...new Set(markers.map((m) => m.n))].sort();
    expect(numbers(workerMarkers)).toEqual([1, 2, 3, 4, 5]);
    expect(numbers(pythonMarkers)).toEqual([1, 2, 3, 4, 5]);
  });
});

describe("檢查本身有效：這些壞掉的寫法都會被抓到", () => {
  const ok = (n: number) => `// 防護 ${n} 開始：說明\nconst x = 1;\n// 防護 ${n} 結束\n`;
  const allFive = (file = "a.ts") => [1, 2, 3, 4, 5].flatMap((n) => scan(file, ok(n)));

  it("正常的寫法沒有問題", () => {
    expect(problems(allFive())).toEqual([]);
    expect(problems([...allFive(), ...scan("b.ts", ok(5) + ok(5))])).toEqual([]); // 同一個檔案裡同一項防護有兩區也可以
  });

  it("拿掉一個結束標記 → 沒有成對", () => {
    const broken = [1, 2, 3, 4, 5].flatMap((n) => scan("a.ts", n === 2 ? "// 防護 2 開始：說明\nconst x = 1;\n" : ok(n)));
    expect(problems(broken).join("\n")).toContain("防護 2 在 a.ts 沒有成對");
  });

  it("開始與結束對調（結束在前）→ 沒有成對", () => {
    const swapped = [1, 2, 3, 4, 5].flatMap((n) => scan("a.ts", n === 3 ? "// 防護 3 結束\nconst x = 1;\n// 防護 3 開始：說明\n" : ok(n)));
    expect(problems(swapped).join("\n")).toContain("防護 3 在 a.ts 沒有成對");
  });

  it("拿掉某項防護的所有標記 → 那一項沒有標記", () => {
    const none = [1, 2, 3, 4, 5].filter((n) => n !== 1).flatMap((n) => scan("a.ts", ok(n)));
    expect(problems(none)).toEqual(["防護 1 沒有標記"]);
    expect(problems([])).toHaveLength(5);
  });

  it("只有結束沒有開始、連續兩個開始、開始與結束分在不同檔案 → 都沒有成對", () => {
    const onlyEnd = [...allFive(), ...scan("b.ts", "// 防護 4 結束\n")];
    expect(problems(onlyEnd).join("\n")).toContain("防護 4 在 b.ts 沒有成對");
    const twoBegins = [...allFive(), ...scan("c.ts", "// 防護 1 開始：甲\n// 防護 1 開始：乙\n// 防護 1 結束\n")];
    expect(problems(twoBegins).join("\n")).toContain("防護 1 在 c.ts 沒有成對");
    const split = [1, 2, 3, 4].flatMap((n) => scan("a.ts", ok(n))).concat(scan("a.ts", "// 防護 5 開始：說明\n"), scan("b.ts", "// 防護 5 結束\n"));
    expect(problems(split).join("\n")).toContain("沒有成對");
  });

  it("開始標記沒有說明 → 被抓到", () => {
    const noDescription = [1, 2, 3, 4, 5].flatMap((n) => scan("a.ts", n === 4 ? "// 防護 4 開始：\nconst x = 1;\n// 防護 4 結束\n" : ok(n)));
    expect(problems(noDescription).join("\n")).toContain("防護 4 的開始標記沒有說明");
    const noColon = scan("a.ts", "// 防護 1 開始\n// 防護 1 結束\n");
    expect(noColon[0]?.description).toBe("");
  });

  it("也接受 # 註解（本機版 Python 的寫法）", () => {
    expect(scan("a.py", "# 防護 2 開始：權限限制\n# 防護 2 結束\n").map((m) => [m.n, m.kind])).toEqual([[2, "begin"], [2, "end"]]);
  });
});
