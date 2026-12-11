// 本機手動工具：評測「選文件」（DOC_SELECTION）的好壞。只由使用者在終端機手動執行；
// 不被 Vitest、不被任何 npm 指令自動執行，不進 Worker 打包。
//
// 用法（在 worker/ 資料夾，PowerShell）：
//   npx.cmd tsx --env-file=.dev.vars scripts/measure-selection.ts                      只印計畫（乾跑）：題數、呼叫次數、對額度的影響，不呼叫
//   npx.cmd tsx --env-file=.dev.vars scripts/measure-selection.ts --select-only --yes  每題只做選文件那一次呼叫（召回、精確、成功率）
//   npx.cmd tsx --env-file=.dev.vars scripts/measure-selection.ts --e2e --yes          同一題在開關關閉與打開下各跑一次完整流程（呼叫次數約三倍）
//   其他參數：--only t-01,t-02、--repeat 1~3（預設 1）、--gap 秒數（5~600，預設 15）、--dry-run、
//             --max-calls N（預設上限 100；計畫次數超過時必須明確指定，絕對上限 400）
//             --class-gate  套用正式流程的班別判斷（問題沒指定班別就不選文件）；乾跑會多印分類名單
//             --holdout <絕對路徑>  改用 repo 外的題庫檔（格式同 eval/questions.json，split 填 "holdout"）；不寫任何結果檔
//
// 只計入 confirmed: true 的題目；沒確認的只回報題數。這個程式不修改題庫。
// 預設只讀 eval/questions.json，不讀 repo 內的保留驗證題庫；只有明確給了 --holdout 且路徑在 repo 外才讀那一個檔。
// 注意：.dev.vars 的金鑰如果與線上網站是同一把，會共用 Gemini 免費額度；展示或重要使用期間不要跑。
// 金鑰由 Node 的 --env-file 載入環境變數 GEMINI_API_KEY（不放進 package.json 的指令，避免被自動執行）；
// 這個程式不開 .dev.vars、不印金鑰、不寫金鑰。輸出與存檔只有數字、固定代號、題號與文件 id，沒有題目、回答、引文或文件內容。
// 數字另存到 worker/.live-samples/clean/measure-selection.json（已被 git 忽略）。

import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Send } from "../src/gemini-client";
import { classifyFile } from "./library";
import { type LiveIO, makeSafeWrite } from "./live-lib";
import { type HoldoutRead, runSelection } from "./selection-lib";

const WORKER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(WORKER_DIR, "..");
const SAMPLES_DIR = path.join(WORKER_DIR, ".live-samples");

/** 只允許讀這幾個專案檔案（刻意沒有保留驗證題庫）。 */
export const READABLE = new Set(["eval/questions.json", "data/stages.json", "data/contact.json", "config.toml"]);

export function readProjectText(rel: string): string | null {
  if (!READABLE.has(rel)) throw new Error("不允許讀的檔案");
  const target = path.join(ROOT, ...rel.split("/"));
  return existsSync(target) ? readFileSync(target, "utf-8") : null;
}

const isInside = (base: string, target: string): boolean => {
  const rel = path.relative(base, target); // Windows 上不分大小寫
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

/** --holdout 的檔案：必須是絕對路徑且在 repo 外（解開 symlink／junction 後再比一次；hard link 偵測不到）。錯誤只回代號。 */
export function readHoldoutFile(file: string): HoldoutRead {
  if (!path.isAbsolute(file)) return { ok: false, code: "not_absolute" };
  if (isInside(ROOT, path.resolve(file))) return { ok: false, code: "inside_repo" };
  try {
    const real = realpathSync.native(file);
    if (isInside(realpathSync.native(ROOT), real)) return { ok: false, code: "inside_repo" };
    return { ok: true, text: readFileSync(real, "utf-8").replace(/^\uFEFF/, "") };
  } catch {
    return { ok: false, code: "unreadable" }; // 例外訊息含路徑，不印
  }
}

export function readLibrary() {
  const dir = path.join(ROOT, "library");
  const files: { rel: string; bytes: Uint8Array }[] = [];
  const walk = (base: string) => {
    for (const entry of readdirSync(path.join(dir, base), { withFileTypes: true })) {
      const rel = base === "" ? entry.name : `${base}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (entry.isFile() && ["read", "okf_index", "okf_reserved"].includes(classifyFile(rel))) files.push({ rel, bytes: new Uint8Array(readFileSync(path.join(dir, rel))) });
    }
  };
  if (existsSync(dir)) walk("");
  return files;
}

const io: LiveIO = {
  write(rel, text) {
    const target = path.join(SAMPLES_DIR, ...rel.split("/"));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text, "utf-8");
  },
  readFixtureLibrary: () => [],
};

const send: Send = (url, init) => fetch(url, init);

async function main(): Promise<number> {
  const apiKey = process.env["GEMINI_API_KEY"];
  return runSelection({
    argv: process.argv.slice(2),
    env: process.env,
    readText: readProjectText,
    readHoldout: readHoldoutFile,
    readLibrary,
    send,
    write: makeSafeWrite(io, apiKey),
    out: (text) => void process.stdout.write(text),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    nowMs: () => performance.now(),
  });
}

// 只有「直接執行這個檔案」才會跑；結束方式同 measure-output.ts（只設定 exitCode，不呼叫 process.exit()）。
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
