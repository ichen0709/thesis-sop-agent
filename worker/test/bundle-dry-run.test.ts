// (b) 打包後的檢查：raw_docs/ 的秘密字不得出現在 wrangler deploy --dry-run 的輸出裡。
//
// 規則：這個測試不登入 Cloudflare，也不建立任何憑證。
// - wrangler 在一個假的家目錄與設定資料夾裡執行，環境變數裡沒有 CLOUDFLARE_* 憑證。
// - 如果 dry-run 需要登入，測試會跳過並標成「待使用者決定」，不會假裝通過，也不會想辦法登入。

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runBuild } from "../scripts/build-library";
import { cleanup, doc, listFilesRecursive, makeProject, textForms } from "./helpers";

afterAll(cleanup);

const WORKER = fileURLToPath(new URL("..", import.meta.url));
const WRANGLER_BIN = path.join(WORKER, "node_modules", "wrangler", "bin", "wrangler.js");

const RAW_ASCII = "RAW-DOCS-SECRET-5521";
const RAW_ZH = "原始檔祕密字樣甲乙丙";
const PRIVATE_ASCII = "PRIVATE-DOC-MARKER-8841";
const PRIVATE_ZH = "不公開文件暗號丁戊";
const ARCHIVE_ASCII = "ARCHIVE-OLD-MARKER-3306";
const PUBLIC_ASCII = "PUBLIC-MARKER-1207";
const PUBLIC_ZH = "公開文件暗號庚辛壬";

const NEEDS_LOGIN = /log ?in|authenticat|api token|CLOUDFLARE_API_TOKEN|not logged in|OAuth/i;

interface DryRun {
  status: number | null;
  output: string;
  bundleFiles: { name: string; text: string }[];
  homeFiles: string[];
  needsLogin: boolean;
}

let run: DryRun;

beforeAll(() => {
  const project = makeProject({
    // 最壞情況：raw_docs 的檔案檔頭完整，而且寫 public: true
    "raw_docs/leak.md": doc("leak", `${RAW_ASCII} ${RAW_ZH}\n`),
    "library/ok-doc.md": doc("ok-doc", `${PUBLIC_ASCII} ${PUBLIC_ZH}\n`),
    "library/private-doc.md": doc("private-doc", `${PRIVATE_ASCII} ${PRIVATE_ZH}\n`, { public: "false" }),
    "library/library_archive/old-version.md": doc("ok-doc", `${ARCHIVE_ASCII} 舊版內容\n`, { version_date: "2020-01-01" }),
    // 最小的進入點與設定：只為了讓打包工具把 generated/ 的內容包進去（真正的 Worker 進入點是階段 3 的事）
    "entry.ts":
      'import { LIBRARY } from "./src/generated/library";\n' +
      'import { CONTACT, STAGES } from "./src/generated/data";\n' +
      "export default {\n  async fetch(): Promise<Response> {\n" +
      "    return new Response(JSON.stringify({ docs: LIBRARY.docs, stages: STAGES, contact: CONTACT }));\n  },\n};\n",
    "wrangler.jsonc": JSON.stringify({ name: "dryrun-test", main: "entry.ts", compatibility_date: "2026-10-01" }),
  });
  const built = runBuild({ root: project, out: path.join(project, "src", "generated") });
  expect(built.exitCode).toBe(0);

  const fakeHome = makeProject({});
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^(CLOUDFLARE_|CF_|WRANGLER_)/i.test(k)) env[k] = v; // 不帶任何 Cloudflare 憑證
  }
  Object.assign(env, {
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    APPDATA: fakeHome,
    LOCALAPPDATA: fakeHome,
    XDG_CONFIG_HOME: fakeHome,
    CI: "1",
    NO_COLOR: "1",
    WRANGLER_SEND_METRICS: "false",
  });

  const result = spawnSync(process.execPath, [WRANGLER_BIN, "deploy", "--dry-run", "--outdir", "out"], {
    cwd: project,
    env,
    encoding: "utf-8",
    timeout: 150_000,
  });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const outDir = path.join(project, "out");
  run = {
    status: result.status,
    output,
    bundleFiles: existsSync(outDir)
      ? listFilesRecursive(outDir).map((f) => ({ name: path.relative(outDir, f), text: readFileSync(f, "utf-8") }))
      : [],
    homeFiles: listFilesRecursive(fakeHome).map((f) => path.relative(fakeHome, f)),
    needsLogin: result.status !== 0 && NEEDS_LOGIN.test(output),
  };
}, 180_000);

function skipIfLoginNeeded(ctx: { skip: (note?: string) => never }) {
  if (run.needsLogin) ctx.skip("待使用者決定：wrangler deploy --dry-run 需要登入 Cloudflare，本測試不登入也不建立憑證");
}

const found = (word: string) => run.bundleFiles.some((f) => textForms(word).some((form) => f.text.includes(form)));

describe("(b) 打包後的 wrangler deploy --dry-run 輸出", () => {
  it("dry-run 成功，有產出打包檔", (ctx) => {
    skipIfLoginNeeded(ctx);
    expect(run.status, run.output).toBe(0);
    expect(run.bundleFiles.map((f) => f.name)).toContain("entry.js");
  });

  it("沒有登入、沒有建立任何憑證或設定（假家目錄裡只有 wrangler 自己的記錄檔）", (ctx) => {
    skipIfLoginNeeded(ctx);
    const suspicious = run.homeFiles.filter((f) => /default\.toml|auth|token|credential|oauth/i.test(f));
    expect(suspicious).toEqual([]);
    expect(run.output).not.toMatch(/CLOUDFLARE_API_TOKEN\s*=\s*\S/);
  });

  it("對照組：公開文件的暗號在打包輸出裡（原文或跳脫寫法都算；掃描不是空轉）", (ctx) => {
    skipIfLoginNeeded(ctx);
    expect(found(PUBLIC_ASCII)).toBe(true);
    expect(found(PUBLIC_ZH)).toBe(true);
  });

  for (const [label, word] of [
    ["raw_docs 的秘密字（英文）", RAW_ASCII],
    ["raw_docs 的秘密字（中文）", RAW_ZH],
    ["不公開文件的暗號（英文）", PRIVATE_ASCII],
    ["不公開文件的暗號（中文）", PRIVATE_ZH],
    ["封存舊版的暗號", ARCHIVE_ASCII],
    ["raw_docs 文件的 id", "leak"],
    ["不公開文件的 id", "private-doc"],
  ] as const) {
    it(`找不到：${label}`, (ctx) => {
      skipIfLoginNeeded(ctx);
      expect(run.bundleFiles.length).toBeGreaterThan(0); // 先確認真的有東西可掃
      expect(found(word), word).toBe(false);
    });
  }

  it("wrangler 自己的終端機輸出也找不到這些暗號", (ctx) => {
    skipIfLoginNeeded(ctx);
    for (const word of [RAW_ASCII, RAW_ZH, PRIVATE_ASCII, PRIVATE_ZH, ARCHIVE_ASCII]) {
      expect(textForms(word).some((form) => run.output.includes(form)), word).toBe(false);
    }
  });
});
