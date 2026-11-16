// 階段 5 真實呼叫驗證的進入點。只由使用者在自己的終端機手動執行；
// 不被 Vitest、不被任何 npm 指令自動執行（有測試確認）。邏輯都在 live-lib.ts（離線測試涵蓋）。
//
// 在 worker/ 資料夾，Windows PowerShell（你的 PowerShell 擋 npx.ps1，所以用 npx.cmd）：
//   npx.cmd tsx --env-file=.dev.vars scripts/live-check.ts step1
//   npx.cmd tsx --env-file=.dev.vars scripts/live-check.ts step2
//   npx.cmd tsx --env-file=.dev.vars scripts/live-check.ts step3 --yes
//
// 金鑰由 Node 的 --env-file 載入環境變數 GEMINI_API_KEY；這個程式不開 .dev.vars、不印金鑰、不寫金鑰。
// 輸出只有固定標籤加「數字、布林、像代號的短字串」；樣本只寫到 worker/.live-samples/（被 git 忽略）。

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type LiveIO, type LiveSend, runStep } from "./live-lib";

const WORKER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SAMPLES_DIR = path.join(WORKER_DIR, ".live-samples");
const FIXTURE_LIBRARY = path.resolve(WORKER_DIR, "..", "tests", "fixtures", "library_ok");

function readTree(dir: string, base = ""): { rel: string; bytes: Uint8Array }[] {
  const files: { rel: string; bytes: Uint8Array }[] = [];
  for (const entry of readdirSync(path.join(dir, base), { withFileTypes: true })) {
    const rel = base === "" ? entry.name : `${base}/${entry.name}`;
    if (entry.isDirectory()) files.push(...readTree(dir, rel));
    else if (entry.isFile()) files.push({ rel, bytes: new Uint8Array(readFileSync(path.join(dir, rel))) });
  }
  return files;
}

const io: LiveIO = {
  write(rel, text) {
    const target = path.join(SAMPLES_DIR, ...rel.split("/"));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text, "utf-8");
  },
  readFixtureLibrary: () => readTree(FIXTURE_LIBRARY),
};

const send: LiveSend = (url, init) => fetch(url, init);

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const step = args.find((a) => !a.startsWith("--"));
  const yes = args.includes("--yes");
  return runStep(step, {
    env: process.env,
    send,
    io,
    out: (text) => void process.stdout.write(text),
    yes,
  });
}

// 只有「直接執行這個檔案」才會跑；被匯入時什麼都不做
const isEntry = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  const bail = () => {
    process.stdout.write("[失敗] reason=unexpected_error（為避免外洩，不顯示內容）\n");
    process.exit(1);
  };
  process.on("uncaughtException", bail);
  process.on("unhandledRejection", bail);
  main().then(
    (code) => process.exit(code),
    bail,
  );
}
