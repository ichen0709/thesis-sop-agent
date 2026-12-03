// 提示詞評測：評分（兩條路徑共用同一套規則）。只由使用者手動執行；不呼叫任何模型，不讀 .dev.vars。
//
// 用法（在 worker/ 資料夾）：
//   npx.cmd tsx scripts/eval-score.ts --run <run_id>                    只印計畫（筆數），不寫檔
//   npx.cmd tsx scripts/eval-score.ts --run <run_id> --yes              評分，寫 worker/.live-samples/eval/<run_id>/scores.json
//   npx.cmd tsx scripts/eval-score.ts --run <gemini 的 run_id> --run <claude 的 run_id> --yes   兩次一起評分；文件庫與題庫雜湊相同才出比較
//
// 只計算 confirmed: true 的題目；基礎設施錯誤（忙線、逾時、額度）另外統計。
// scores.json 與終端機只有數字、題號與固定代號（附上兩條路徑的不公平之處），沒有回答原文。規則見 docs/prompt-eval.md。

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeProjectReader, writeSample } from "./eval-gemini";
import { runScore } from "./eval-lib";

const WORKER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(WORKER_DIR, "..");
const SAMPLES_DIR = path.join(WORKER_DIR, ".live-samples");

const isEntry = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  try {
    process.exitCode = runScore({
      ...makeProjectReader(ROOT),
      argv: process.argv.slice(2),
      readRaw(runId) {
        const target = path.join(SAMPLES_DIR, "eval", runId, "raw.json");
        return existsSync(target) ? readFileSync(target, "utf-8") : null;
      },
      write: writeSample,
      out: (text) => void process.stdout.write(text + "\n"),
    });
  } catch {
    process.stdout.write("[失敗] reason=unexpected_error（為避免外洩，不顯示內容）\n");
    process.exitCode = 1;
  }
}
