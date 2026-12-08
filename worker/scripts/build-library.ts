// 建置腳本：把 library/、data/stages.json、data/contact.json 打包成 Worker 可以匯入的模組。
//
// 用法（在 worker/ 資料夾）：npm run build:library [-- --root <專案根目錄>] [-- --library <文件庫>] [-- --out <輸出資料夾>]
//
// 這是 library/ 進入 Worker 打包的唯一入口，規則與本機版一致：
// - public: false 的文件不進包；raw_docs/ 不在輸入裡；library_archive/ 在讀檔前就跳過。
// - 檔頭有任何問題：一次報完，建置失敗（結束碼 1），並清掉舊的產出，避免殘留過期的包。
// - contact.json 無效：只警告，不收錄聯絡資料。stages.json 格式錯：建置失敗。
// - 文件庫是空的：不是錯誤，照常產出空的文件庫（Worker 會回 library_empty）。

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseContactText } from "../src/contact";
import { StagesError, parseStagesText } from "../src/stages";
import type { Library } from "../src/selector";
import {
  ARCHIVE_DIR_NAME,
  assembleLibrary,
  buildManifest,
  classifyFile,
  lastUpdated,
  unknownLibraryStages,
  type RawFile,
} from "./library";
import { ROUTING_LIMITS, buildRoutingTable, parseEvalQuestions } from "./routing";

const WORKER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_ROOT = path.resolve(WORKER_DIR, "..");
export const DEFAULT_OUT = path.join(WORKER_DIR, "src", "generated");
export const GENERATED_FILES = ["library.ts", "data.ts", "manifest.json"] as const;
/** 語意分析表的產出（選文件用）；與上面三個分開列，讓既有「產出清單」的檢查不變。 */
export const ROUTING_FILE = "routing.ts";
const RAW_DOCS_DIR_NAME = "raw_docs";
/** 任何階段的餘裕低於這個字數就印警告（不失敗）。 */
export const BUDGET_WARN_MARGIN = 1000;

export class ConfigLimitError extends Error {}

/**
 * 讀 config.toml 的 max_prompt_chars（單一來源；本機版 Python 也讀同一個檔案的同一個鍵）。
 * 檔案不存在或沒有這個鍵 = 0（不限制）。值不是非負整數就丟 ConfigLimitError，建置失敗。
 */
export function parseMaxPromptChars(configText: string | null): number {
  if (configText === null) return 0;
  const m = /^[ \t]*max_prompt_chars[ \t]*=[ \t]*([^\s#]+)[ \t]*(?:#.*)?$/m.exec(configText);
  if (m === null) return 0;
  if (!/^\d+$/.test(m[1]!)) throw new ConfigLimitError(`config.toml 的 max_prompt_chars 必須是 0 或正整數，目前是 ${m[1]}`);
  return Number(m[1]);
}

export interface BudgetReport {
  /** 每個階段（沒有階段選單時只有「全部文件」）的總字數。 */
  totals: { scope: string; chars: number }[];
  errors: string[];
  warnings: string[];
}

/**
 * 建置檢查：每個階段「適用的文件」（stages 為空的一律算）加起來的字數，超過 max 就是錯誤；
 * 餘裕低於 BUDGET_WARN_MARGIN 只警告。max 為 0 代表不限制。
 * 沒有階段選單時，所有文件一起算（那時學生不需要選階段，會用到全部文件）。
 * 字數用 code point，與 manifest 的 chars、selectDocuments 的算法相同。
 */
export function checkBudget(
  docs: readonly { id: string; stages: readonly string[]; chars: number }[],
  stageNames: readonly string[],
  max: number,
): BudgetReport {
  const scopes: (string | null)[] = stageNames.length > 0 ? [...stageNames] : [null];
  const totals: BudgetReport["totals"] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  for (const s of scopes) {
    const chars = docs
      .filter((d) => s === null || d.stages.length === 0 || d.stages.includes(s))
      .reduce((sum, d) => sum + d.chars, 0);
    const scope = s ?? "全部文件";
    totals.push({ scope, chars });
    if (max <= 0) continue;
    if (chars > max) {
      errors.push(`「${scope}」的文件共 ${chars} 字，超過上限 ${max} 字（超過 ${chars - max} 字）`);
    } else if (max - chars < BUDGET_WARN_MARGIN) {
      warnings.push(`「${scope}」的文件共 ${chars} 字，離上限 ${max} 字只剩 ${max - chars} 字；之後增修文件可能讓建置失敗`);
    }
  }
  return { totals, errors, warnings };
}

export type Reader = (absolutePath: string) => Uint8Array;

export interface BuildOptions {
  /** 專案根目錄（預設是 worker/ 的上一層）。 */
  root?: string;
  /** 文件庫資料夾（預設是 <root>/library）。 */
  library?: string;
  /** 產出資料夾（預設是 worker/src/generated）。 */
  out?: string;
  /** 讀檔函式；測試用它記錄「哪些檔案被讀過」。預設是 fs.readFileSync。 */
  reader?: Reader;
}

export interface BuildResult {
  exitCode: 0 | 1;
  /** 一般訊息（印在標準輸出）。 */
  stdout: string[];
  /** 警告與錯誤（印在標準錯誤）。 */
  stderr: string[];
}

const HEADER = "// 自動產生，不要編輯，也不要 commit（已被 git 忽略）。由 scripts/build-library.ts 產生。\n";

function pathParts(p: string): string[] {
  return p.split(/[\\/]+/).filter(Boolean);
}

class ListingError extends Error {}

/** 列出文件庫裡可以讀的檔案。不進入 library_archive，不跟隨符號連結。 */
function listFiles(libraryDir: string): { files: { rel: string; abs: string }[]; wrongCase: string[] } {
  const files: { rel: string; abs: string }[] = [];
  const wrongCase: string[] = [];

  const walk = (dir: string, relParts: string[]) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const rel = [...relParts, entry.name].join("/");
      if (lstatSync(abs).isSymbolicLink()) {
        throw new ListingError(`文件庫裡有符號連結，不接受：${rel}`);
      }
      if (entry.isDirectory()) {
        if (entry.name === ARCHIVE_DIR_NAME) continue; // 舊版封存：不進入、不讀
        walk(abs, [...relParts, entry.name]);
      } else if (entry.isFile()) {
        const kind = classifyFile(rel);
        if (kind === "wrong_case_md") wrongCase.push(rel);
        // index.md 與保留檔名也要交給 assembleLibrary（前者做一致性檢查，後者報問題）；它們不會進打包
        if (kind === "read" || kind === "okf_index" || kind === "okf_reserved") files.push({ rel, abs });
      }
    }
  };
  walk(libraryDir, []);
  return { files, wrongCase };
}

function removeGenerated(out: string): void {
  for (const name of [...GENERATED_FILES, ROUTING_FILE]) rmSync(path.join(out, name), { force: true });
}

export function runBuild(options: BuildOptions = {}): BuildResult {
  const root = path.resolve(options.root ?? DEFAULT_ROOT);
  const libraryDir = path.resolve(options.library ?? path.join(root, "library"));
  const out = path.resolve(options.out ?? DEFAULT_OUT);
  const read: Reader = options.reader ?? ((p) => readFileSync(p));
  const stdout: string[] = [];
  const stderr: string[] = [];

  const failed = (...lines: string[]): BuildResult => {
    removeGenerated(out);
    return { exitCode: 1, stdout, stderr: [...stderr, ...lines] };
  };

  // 防護 1 開始：文件庫不可以在 raw_docs 或封存資料夾之下（否則建置失敗）
  // 路徑保護：文件庫不可以在 raw_docs 或 library_archive 之下
  const relToRoot = path.relative(root, libraryDir);
  const guardParts = relToRoot.startsWith("..") ? pathParts(libraryDir) : pathParts(relToRoot);
  if (guardParts.includes(RAW_DOCS_DIR_NAME) || guardParts.includes(ARCHIVE_DIR_NAME)) {
    return failed(`文件庫路徑不可以在 ${RAW_DOCS_DIR_NAME} 或 ${ARCHIVE_DIR_NAME} 之下，建置沒有進行。`);
  }
  // 防護 1 結束

  // 階段選單
  const stagesPath = path.join(root, "data", "stages.json");
  const readText = (p: string): string | null => (existsSync(p) ? new TextDecoder().decode(read(p)) : null);
  let stages;
  try {
    stages = parseStagesText(readText(stagesPath));
  } catch (e) {
    if (e instanceof StagesError) return failed(`階段選單有問題，建置失敗：${e.message}`);
    throw e;
  }

  // 聯絡方式：無效只警告，不收錄
  const contactPath = path.join(root, "data", "contact.json");
  const contactLoad = parseContactText(readText(contactPath));
  for (const note of contactLoad.notes) stderr.push(`警告：${note}`);

  // 字數上限（單一來源：config.toml）
  let maxPromptChars: number;
  try {
    maxPromptChars = parseMaxPromptChars(readText(path.join(root, "config.toml")));
  } catch (e) {
    if (e instanceof ConfigLimitError) return failed(e.message);
    throw e;
  }

  // 文件庫
  let raw: RawFile[] = [];
  let wrongCase: string[] = [];
  if (existsSync(libraryDir) && lstatSync(libraryDir).isDirectory()) {
    try {
      const listing = listFiles(libraryDir);
      wrongCase = listing.wrongCase;
      raw = listing.files.map((f) => ({ rel: f.rel, bytes: read(f.abs) }));
    } catch (e) {
      if (e instanceof ListingError) return failed(e.message);
      throw e;
    }
    // 讀取發生後才檢查實際位置：符號連結已在上面擋掉，這裡再確認真的在文件庫之內
    const realLibrary = realpathSync(libraryDir);
    for (const f of raw) {
      const real = realpathSync(path.join(libraryDir, ...f.rel.split("/")));
      if (path.relative(realLibrary, real).startsWith("..")) return failed(`檔案位置超出文件庫：${f.rel}`);
    }
  }

  if (wrongCase.length > 0) {
    stderr.push(`警告：文件庫裡有副檔名不是小寫 .md 的檔案，沒有被載入（請改成小寫 .md）：${wrongCase.join("、")}`);
  }

  const assembled = assembleLibrary(raw);
  if (assembled.problems.length > 0) {
    return failed("文件庫有問題，建置失敗：", ...assembled.problems.map(([name, problem]) => `  ${name}：${problem}`));
  }
  const library: Library = assembled.library;

  // 語意分析表（選文件用）：檔頭四個欄位的檢查；example_questions 不得與 eval/questions.json 的題目相同或相近。
  // 只有在有文件寫了分析表欄位時才會讀題庫檔。
  let evalFailure: string | null = null;
  const routing = buildRoutingTable(library.docs, assembled.routing, () => {
    const text = readText(path.join(root, "eval", "questions.json"));
    if (text === null) return null;
    try {
      return parseEvalQuestions(text);
    } catch (e) {
      evalFailure = (e as Error).message;
      return null;
    }
  });
  if (evalFailure !== null) return failed(`語意分析表檢查失敗，建置失敗：${evalFailure}`);
  for (const w of routing.warnings) stderr.push(`警告：${w}`);
  if (routing.problems.length > 0) {
    return failed("語意分析表有問題，建置失敗：", ...routing.problems.map((p) => `  ${p}`));
  }

  const unknown = unknownLibraryStages(library, stages.names);
  if (unknown.length > 0) {
    stderr.push(`警告：有文件的 stages 不在階段選單裡，選了階段後這些文件會選不到：${unknown.join("、")}`);
  }
  if (library.docs.length === 0) {
    stderr.push("提醒：文件庫是空的，學生提問時會看到「無法回答」訊息。");
  }

  // 產出
  const libraryTs =
    HEADER +
    'import type { Library } from "../selector";\n\n' +
    `export const LIBRARY: Library = ${JSON.stringify(library, null, 2)};\n`;
  const dataTs =
    HEADER +
    'import type { Contact } from "../contact";\nimport type { Stages } from "../stages";\n\n' +
    `export const STAGES: Stages = ${JSON.stringify(stages, null, 2)};\n\n` +
    `export const CONTACT: Contact | null = ${JSON.stringify(contactLoad.contact, null, 2)};\n\n` +
    `export const MAX_PROMPT_CHARS = ${maxPromptChars};\n`;
  const routingTs =
    HEADER +
    'import type { RoutingEntry } from "../routing";\n\n' +
    `export const ROUTING_TABLE: RoutingEntry[] = ${JSON.stringify(routing.table, null, 2)};\n`;
  const manifest = buildManifest(library, stages, contactLoad.contact !== null);
  const manifestJson = JSON.stringify(manifest, null, 2) + "\n";

  // 建置檢查：任何階段超過字數上限就失敗，不要等部署後才發現 over_budget
  const budget = checkBudget(manifest.docs, stages.names, maxPromptChars);
  for (const w of budget.warnings) stderr.push(`警告：${w}`);
  if (budget.errors.length > 0) {
    return failed("文件庫超過字數上限，建置失敗：", ...budget.errors.map((e) => `  ${e}`));
  }

  // 防護 1 開始：不公開文件的識別片段不得出現在任何產出裡（有就讓建置失敗）
  // 自我檢查：不公開文件的識別片段不得出現在任何產出裡
  for (const probe of assembled.private_probes) {
    const needles = [`"id": ${JSON.stringify(probe.id)}`, `"title": ${JSON.stringify(probe.title)}`];
    if (Array.from(probe.body_head).length >= 12) needles.push(JSON.stringify(probe.body_head).slice(1, -1));
    for (const text of [libraryTs, dataTs, manifestJson, routingTs]) {
      if (needles.some((n) => text.includes(n))) {
        return failed("自我檢查失敗：不公開文件的內容出現在產出裡，建置失敗（請回報這個問題）。");
      }
    }
  }
  // 防護 1 結束

  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, "library.ts"), libraryTs, "utf-8");
  writeFileSync(path.join(out, "data.ts"), dataTs, "utf-8");
  writeFileSync(path.join(out, "manifest.json"), manifestJson, "utf-8");
  writeFileSync(path.join(out, ROUTING_FILE), routingTs, "utf-8");

  for (const d of library.docs) {
    const scope = d.stages.length > 0 ? d.stages.join("、") : "所有階段";
    stdout.push(`  ${d.id}  ${d.version_date}  [${scope}]  ${d.title}`);
  }
  stdout.push(`已打包 ${library.docs.length} 份文件（共 ${manifest.total_chars} 字）；略過不公開 ${library.skipped_private} 份。`);
  stdout.push(`文件庫最後更新日期：${lastUpdated(library) ?? "（無）"}`);
  for (const x of budget.totals) {
    stdout.push(`  字數：${x.scope} ${x.chars}${maxPromptChars > 0 ? `／${maxPromptChars}（餘裕 ${maxPromptChars - x.chars}）` : ""}`);
  }
  stdout.push(`階段選單：${stages.names.length} 個；聯絡方式：${contactLoad.contact ? "已收錄" : "未收錄"}`);
  stdout.push(routing.table.length > 0 ? `語意分析表：${routing.table.length} 份、共 ${routing.chars} 字（上限 ${ROUTING_LIMITS.tableMaxChars}）` : "語意分析表：沒有（文件檔頭沒有寫分析表欄位）");
  stdout.push(`產出：${out}`);
  return { exitCode: 0, stdout, stderr };
}

function parseArgs(argv: string[]): BuildOptions {
  const options: BuildOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if ((flag === "--root" || flag === "--library" || flag === "--out") && value !== undefined) {
      options[flag.slice(2) as "root" | "library" | "out"] = value;
      i++;
    } else {
      throw new Error(`不認得的參數：${flag}`);
    }
  }
  return options;
}

function main(): number {
  const result = runBuild(parseArgs(process.argv.slice(2)));
  for (const line of result.stderr) console.error(line);
  for (const line of result.stdout) console.log(line);
  return result.exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
