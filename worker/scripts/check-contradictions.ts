// 本機手動工具（原型）：列出文件庫裡「可能互相矛盾」的片段，交給人確認。只由使用者在終端機手動執行；
// 不被 Vitest、不被任何 npm 指令自動執行，不進 Worker 打包。邏輯在 contradiction-lib.ts。
//
// 用法（在 worker/ 資料夾，PowerShell）：
//   npx.cmd tsx --env-file=.dev.vars scripts/check-contradictions.ts
//       只印計畫（乾跑）：每一組的文件、字元數、呼叫次數，不呼叫、不需要金鑰
//   npx.cmd tsx --env-file=.dev.vars scripts/check-contradictions.ts --yes --model gemini-3.6-flash --out C:\某個資料夾\candidates.md
//       真的呼叫（一輪 5 次：四個階段各一次，加一次全部文件）。模型沒有預設值；報告必須寫到 repo 外、還不存在的檔案
//   其他參數：--stage 口試前,離校（可重複或用逗號分隔；只跑指定的組，組名是四個階段或「全部文件」，沒給就跑全部）、--library <repo 外的絕對路徑>（改讀那個文件庫，人工驗收用）、--max-calls N（預設 10，上限 20）、--gap 秒數（5~600，預設 15）
//
// 注意：
//   - .dev.vars 的金鑰如果與線上網站是同一把，可能共用 Gemini 免費額度；展示或重要使用期間不要跑。
//   - 金鑰由 Node 的 --env-file 載入環境變數 GEMINI_API_KEY；這個程式不開 .dev.vars、不印金鑰、不寫金鑰。
//   - 只送公開文件（public: true）。報告只是候選清單，不代表資料沒有其他矛盾。

import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Send } from "../src/gemini-client";
import { parseStagesText } from "../src/stages";
import { type LibraryLoad, type OutCheck, run } from "./contradiction-lib";
import { assembleLibrary, classifyFile } from "./library";

const WORKER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(WORKER_DIR, "..");

const isInside = (base: string, target: string): boolean => {
  const rel = path.relative(base, target); // Windows 上不分大小寫
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

/** 絕對路徑且在 repo 外（含解開 symlink／junction 後再比一次）。target 必須存在。錯誤只回代號。 */
function outsideRepo(target: string): { ok: true; real: string } | { ok: false; code: string } {
  if (!path.isAbsolute(target)) return { ok: false, code: "not_absolute" };
  if (isInside(ROOT, path.resolve(target))) return { ok: false, code: "inside_repo" };
  try {
    const real = realpathSync.native(target);
    if (isInside(realpathSync.native(ROOT), real)) return { ok: false, code: "inside_repo" };
    return { ok: true, real };
  } catch {
    return { ok: false, code: "unreadable" };
  }
}

/** --out：絕對路徑、在 repo 外、上層資料夾存在、檔案還不存在。 */
export function checkOutPath(file: string): OutCheck {
  if (!path.isAbsolute(file)) return { ok: false, code: "not_absolute" };
  if (isInside(ROOT, path.resolve(file))) return { ok: false, code: "inside_repo" };
  const parent = outsideRepo(path.dirname(path.resolve(file)));
  if (!parent.ok) return parent;
  try {
    lstatSync(file); // 連結也算已存在
    return { ok: false, code: "exists" };
  } catch {
    return { ok: true };
  }
}

function readFiles(dir: string) {
  const files: { rel: string; bytes: Uint8Array }[] = [];
  const walk = (base: string) => {
    for (const entry of readdirSync(path.join(dir, base), { withFileTypes: true })) {
      const rel = base === "" ? entry.name : `${base}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (entry.isFile() && ["read", "okf_index", "okf_reserved"].includes(classifyFile(rel))) files.push({ rel, bytes: new Uint8Array(readFileSync(path.join(dir, rel))) });
    }
  };
  walk("");
  return files;
}

/** 讀文件庫（沒給 external 就讀 repo 的 library/）。不公開的文件由 assembleLibrary 排除。 */
export function loadLibrary(external: string | undefined): LibraryLoad {
  let dir = path.join(ROOT, "library");
  if (external !== undefined) {
    const checked = outsideRepo(external);
    if (!checked.ok) return checked;
    dir = checked.real;
  }
  try {
    const assembled = assembleLibrary(readFiles(dir));
    // 問題訊息含檔名與內容片段，只回代號；要看細節用 npm run build:library
    if (assembled.problems.length > 0) return { ok: false, code: "problems" };
    return { ok: true, docs: assembled.library.docs };
  } catch {
    return { ok: false, code: "unreadable" };
  }
}

export function stageNames(): string[] {
  const file = path.join(ROOT, "data", "stages.json");
  return parseStagesText(existsSync(file) ? readFileSync(file, "utf-8") : null).names;
}

const send: Send = (url, init) => fetch(url, init);

async function main(): Promise<number> {
  return run({
    argv: process.argv.slice(2),
    env: process.env,
    send,
    loadLibrary,
    stageNames,
    checkOut: checkOutPath,
    writeReport: (file, text) => writeFileSync(file, text, { encoding: "utf-8", flag: "wx" }),
    out: (text) => void process.stdout.write(text),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => new Date(),
  });
}

// 只有「直接執行這個檔案」才會跑。
const isEntry = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  const bail = () => {
    process.stdout.write("[失敗] reason=unexpected_error（為避免外洩，不顯示內容）\n");
    process.exitCode = 1;
  };
  process.on("uncaughtException", bail);
  process.on("unhandledRejection", bail);
  main().then(
    (code) => void (process.exitCode = code),
    bail,
  );
}
