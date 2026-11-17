// 階段 5 真實呼叫驗證的進入點。只由使用者在自己的終端機手動執行；
// 不被 Vitest、不被任何 npm 指令自動執行（有測試確認）。邏輯都在 live-lib.ts（離線測試涵蓋）。
//
// 在 worker/ 資料夾，Windows PowerShell（你的 PowerShell 擋 npx.ps1，所以用 npx.cmd）：
//   npx.cmd tsx --env-file=.dev.vars scripts/live-check.ts step1
//   npx.cmd tsx --env-file=.dev.vars scripts/live-check.ts step2
//   npx.cmd tsx --env-file=.dev.vars scripts/live-check.ts step3 --yes
//   npx.cmd tsx --env-file=.dev.vars scripts/live-check.ts step4 --yes           （4 題冒煙，4 次請求）
//   npx.cmd tsx --env-file=.dev.vars scripts/live-check.ts step5 --yes --max 50  （其餘題目；可重複執行，自動續跑）
//   npx.cmd tsx --env-file=.dev.vars scripts/live-check.ts report                （只彙總，不送請求）
//
// 金鑰由 Node 的 --env-file 載入環境變數 GEMINI_API_KEY；這個程式不開 .dev.vars、不印金鑰、不寫金鑰。
// 輸出只有固定標籤加「數字、布林、像代號的短字串」；樣本只寫到 worker/.live-samples/（被 git 忽略）。

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type LiveIO, type LiveSend, runCli } from "./live-lib";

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
  // 只讀 clean/（第 4、5 步的進度與彙總）。raw/ 永遠不讀。
  read(rel) {
    if (!/^clean\/[a-z0-9][a-z0-9._-]*\.json$/.test(rel)) return null;
    const target = path.join(SAMPLES_DIR, ...rel.split("/"));
    return existsSync(target) ? readFileSync(target, "utf-8") : null;
  },
};

const pad = (n: number) => String(n).padStart(2, "0");
const clock = {
  now: () => Date.now(),
  /** 本機日期（不是 UTC），因為「今天」的額度是使用者感受到的那一天。 */
  today: () => {
    const d = new Date();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  },
  /** 某個時間的本機小時（統計 503 依小時的分布用）。 */
  hour: (ms: number) => new Date(ms).getHours(),
};

const send: LiveSend = (url, init) => fetch(url, init);

async function main(): Promise<number> {
  return runCli(process.argv.slice(2), {
    env: process.env,
    send,
    io,
    out: (text) => void process.stdout.write(text),
    clock,
  });
}

// 只有「直接執行這個檔案」才會跑；被匯入時什麼都不做。
// 結束方式：只設定 process.exitCode，讓事件迴圈自然結束，不呼叫 process.exit()。
// 原因：在 Windows 上，連線與計時器還沒關就 process.exit()，Node 結束時可能出現 libuv 斷言
// （Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), src\win\async.c）。
// runStep 結束前已經清掉自己建立的計時器、取消沒讀完的回應本文，所以事件迴圈很快就會空。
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
