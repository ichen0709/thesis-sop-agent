// 提示詞評測：Worker 路徑（Gemini）。只由使用者在終端機手動執行；不被 Vitest、不被任何 npm 指令自動執行，不進 Worker 打包。
//
// 用法（在 worker/ 資料夾，PowerShell）：
//   npx.cmd tsx --env-file=.dev.vars scripts/eval-gemini.ts                          只印計畫（題數、請求數、預估時間），不送請求
//   npx.cmd tsx --env-file=.dev.vars scripts/eval-gemini.ts --limit 5 --repeat 1 --yes   先跑 5 題
//   npx.cmd tsx --env-file=.dev.vars scripts/eval-gemini.ts --yes                    調整用題庫全部，每題 3 次，間隔 25 秒
//   其他參數：--split tune|holdout|all、--repeat 1~5、--only t-01,t-02、--limit N、--gap 秒數（5~600）
//
// 注意：.dev.vars 的金鑰如果與線上網站是同一把，會共用 Gemini 免費額度；展示或重要使用期間不要跑（docs/prompt-eval.md）。
// 金鑰由 Node 的 --env-file 載入環境變數 GEMINI_API_KEY；這個程式不開 .dev.vars、不印金鑰、不寫金鑰。
// 結果寫到 worker/.live-samples/eval/<run_id>/raw.json（已被 git 忽略；含回答原文，給人工複查）。終端機只印題號、代號與數字。

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Send } from "../src/gemini-client";
import { type ProjectReader, runGeminiEval } from "./eval-lib";
import { type RawFile, classifyFile } from "./library";

const WORKER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(WORKER_DIR, "..");
const SAMPLES_DIR = path.join(WORKER_DIR, ".live-samples");

/** 只允許讀這幾個專案檔案。 */
const READABLE = new Set(["eval/questions.json", "eval/holdout.json", "data/stages.json", "data/contact.json", "config.toml"]);

export function makeProjectReader(root: string): ProjectReader {
  return {
    readText(rel) {
      if (!READABLE.has(rel)) throw new Error("不允許讀的檔案");
      const target = path.join(root, ...rel.split("/"));
      return existsSync(target) ? readFileSync(target, "utf-8") : null;
    },
    readLibrary() {
      const dir = path.join(root, "library");
      const files: RawFile[] = [];
      const walk = (base: string) => {
        for (const entry of readdirSync(path.join(dir, base), { withFileTypes: true })) {
          const rel = base === "" ? entry.name : `${base}/${entry.name}`;
          if (entry.isDirectory()) walk(rel);
          else if (entry.isFile() && ["read", "okf_index", "okf_reserved"].includes(classifyFile(rel))) {
            files.push({ rel, bytes: new Uint8Array(readFileSync(path.join(dir, rel))) });
          }
        }
      };
      if (existsSync(dir)) walk("");
      return files;
    },
    git() {
      try {
        const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf-8", timeout: 20_000 }).trim() || null;
        const dirty = execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf-8", timeout: 20_000 }).trim() !== "";
        return { commit, dirty };
      } catch {
        return { commit: null, dirty: null };
      }
    },
  };
}

export function writeSample(rel: string, text: string): void {
  const target = path.join(SAMPLES_DIR, ...rel.split("/"));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, text, "utf-8");
}

const send: Send = (url, init) => fetch(url, init);

const isEntry = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  const bail = () => {
    process.stdout.write("[失敗] reason=unexpected_error（為避免外洩，不顯示內容）\n");
    process.exitCode = 1;
  };
  process.on("uncaughtException", bail);
  process.on("unhandledRejection", bail);
  runGeminiEval({
    ...makeProjectReader(ROOT),
    argv: process.argv.slice(2),
    env: process.env,
    send,
    write: writeSample,
    out: (text) => void process.stdout.write(text + "\n"),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => new Date(),
  }).then(
    (code) => void (process.exitCode = code),
    bail,
  );
}
