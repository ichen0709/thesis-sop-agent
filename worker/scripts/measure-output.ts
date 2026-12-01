// 本機手動工具：量測模型輸出的實際長度（給 MAX_ANSWER_CHARS／MAX_ITEM_CHARS 的調整提供依據）。
// 只由使用者在終端機手動執行；不被 Vitest、不被任何 npm 指令自動執行，不進 Worker 打包。
//
// 用法（在 worker/ 資料夾，PowerShell）：
//   npx.cmd tsx --env-file=.dev.vars scripts/measure-output.ts --yes                       跑 docs/real-library-checks.md 的全部題目
//   npx.cmd tsx --env-file=.dev.vars scripts/measure-output.ts --yes --only 12,13          只跑指定題號
//   npx.cmd tsx --env-file=.dev.vars scripts/measure-output.ts --yes --question "<題目>" --stage 口試前 --repeat 3   單獨量一個自訂題（最多重複 5 次）
//   沒加 --yes 只印計畫（題數、請求數、預估時間），不送請求。
//
// 金鑰由 Node 的 --env-file 載入環境變數 GEMINI_API_KEY（和 live-check.ts 一樣，不放進 package.json 的指令，避免被自動執行）；
// 這個程式不開 .dev.vars、不印金鑰、不寫金鑰。輸出與存檔只有數字與固定代號，沒有題目、回答、引文或文件內容。
// 數字另存到 worker/.live-samples/clean/measure-output.json（已被 git 忽略）。

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Send } from "../src/gemini-client";
import { type LiveIO } from "./live-lib";
import { classifyFile } from "./library";
import { runMeasure } from "./measure-lib";

const WORKER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(WORKER_DIR, "..");
const SAMPLES_DIR = path.join(WORKER_DIR, ".live-samples");

/** 只允許讀這幾個專案檔案。 */
const READABLE = new Set(["docs/real-library-checks.md", "data/stages.json", "data/contact.json", "config.toml"]);

function readProjectText(rel: string): string | null {
  if (!READABLE.has(rel)) throw new Error("不允許讀的檔案");
  const target = path.join(ROOT, ...rel.split("/"));
  return existsSync(target) ? readFileSync(target, "utf-8") : null;
}

function readLibrary() {
  const dir = path.join(ROOT, "library");
  const files: { rel: string; bytes: Uint8Array }[] = [];
  const walk = (base: string) => {
    for (const entry of readdirSync(path.join(dir, base), { withFileTypes: true })) {
      const rel = base === "" ? entry.name : `${base}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (entry.isFile() && classifyFile(rel) === "read") files.push({ rel, bytes: new Uint8Array(readFileSync(path.join(dir, rel))) });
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
  return runMeasure({
    argv: process.argv.slice(2),
    env: process.env,
    readProjectText,
    readLibrary,
    io,
    send,
    out: (text) => void process.stdout.write(text),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
}

// 只有「直接執行這個檔案」才會跑；結束方式同 live-check.ts（只設定 exitCode，不呼叫 process.exit()）。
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
