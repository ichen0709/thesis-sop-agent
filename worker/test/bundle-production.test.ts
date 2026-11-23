// 打包後檢查（正式設定）：對 wrangler.jsonc 做 wrangler deploy --dry-run，確認打包輸出裡沒有示範程式的任何痕跡。
//
// 規則同 bundle-dry-run.test.ts：不登入 Cloudflare，也不建立任何憑證（假的家目錄、沒有 CLOUDFLARE_* 憑證變數）；
// 如果 dry-run 需要登入，這些測試會跳過並標成「待使用者決定」，不會假裝通過。

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runBuild } from "../scripts/build-library";
import { cleanup, listFilesRecursive, makeProject, textForms } from "./helpers";

afterAll(cleanup);

const WORKER = fileURLToPath(new URL("..", import.meta.url));
const WRANGLER_BIN = path.join(WORKER, "node_modules", "wrangler", "bin", "wrangler.js");
const NEEDS_LOGIN = /log ?in|authenticat|api token|CLOUDFLARE_API_TOKEN|not logged in|OAuth/i;

interface DryRun {
  status: number | null;
  output: string;
  files: { name: string; text: string }[];
  homeFiles: string[];
  needsLogin: boolean;
}
let run: DryRun;

beforeAll(() => {
  // 先照平常的方式建置（和 npm run dev 一樣），讓 src/generated/ 是最新的
  expect(runBuild().exitCode).toBe(0);

  const outParent = makeProject({});
  const fakeHome = makeProject({});
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^(CLOUDFLARE_|CF_|WRANGLER_)/i.test(k)) env[k] = v;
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
  const outDir = path.join(outParent, "out");
  const result = spawnSync(process.execPath, [WRANGLER_BIN, "deploy", "--dry-run", "--outdir", outDir], {
    cwd: WORKER,
    env,
    encoding: "utf-8",
    timeout: 150_000,
  });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  run = {
    status: result.status,
    output,
    files: existsSync(outDir) ? listFilesRecursive(outDir).map((f) => ({ name: path.relative(outDir, f), text: readFileSync(f, "utf-8") })) : [],
    homeFiles: listFilesRecursive(fakeHome).map((f) => path.relative(fakeHome, f)),
    needsLogin: result.status !== 0 && NEEDS_LOGIN.test(output),
  };
}, 180_000);

function skipIfLoginNeeded(ctx: { skip: (note?: string) => never }) {
  if (run.needsLogin) ctx.skip("待使用者決定：wrangler deploy --dry-run 需要登入 Cloudflare，本測試不登入也不建立憑證");
}

/** 把打包後的 JS 依 esbuild 的「// 檔案路徑」註解切成每個來源檔一段。 */
function sections(js: string): Map<string, string> {
  const out = new Map<string, string>();
  let name = "(開頭)";
  let buf: string[] = [];
  for (const line of js.split("\n")) {
    const m = /^\/\/ (\S+\.(?:ts|js|mjs))$/.exec(line);
    if (m) {
      out.set(name, buf.join("\n"));
      name = m[1]!;
      buf = [];
    } else buf.push(line);
  }
  out.set(name, buf.join("\n"));
  return out;
}

const bundle = () => run.files.find((f) => f.name.endsWith(".js") && !f.name.endsWith(".map"))!;

describe("正式設定的打包輸出（wrangler deploy --dry-run）", () => {
  it("dry-run 成功，沒有登入、沒有建立憑證", (ctx) => {
    skipIfLoginNeeded(ctx);
    expect(run.status, run.output).toBe(0);
    expect(bundle()).toBeDefined();
    expect(run.homeFiles.filter((f) => /default\.toml|auth|token|credential|oauth/i.test(f))).toEqual([]);
  });

  it("打包的是正式進入點：看得到處理函式、安全標頭、Access 驗證（掃描不是空轉）", (ctx) => {
    skipIfLoginNeeded(ctx);
    const names = [...sections(bundle().text).keys()];
    for (const expected of ["src/index.ts", "src/handler.ts", "src/guard.ts", "src/access.ts", "src/ratelimit.ts", "src/ask.ts"]) {
      expect(names, expected).toContain(expected);
    }
    expect(bundle().text).toContain("withSecurityHeaders");
  });

  it("找不到範例文件庫的任何痕跡（標記字串、範例文件、範例設定與入口）", (ctx) => {
    skipIfLoginNeeded(ctx);
    for (const word of ["SOP_SAMPLE_ONLY_MARKER", "SAMPLE_NOTICE", "使用範例文件庫", "library_ok", "dev:sample", "wrangler.sample", "sample/generated", "sample/entry", "thesis-oral-exam-sop", "NOT-FOR-STUDENTS"]) {
      for (const f of run.files) {
        expect(textForms(word).some((form) => f.text.includes(form)), `${word} 出現在 ${f.name}`).toBe(false);
      }
    }
  });

  it("每日計數的 Durable Object 有被打進去，而且從進入點匯出（類別名稱與 binding 名稱都看得到）", (ctx) => {
    skipIfLoginNeeded(ctx);
    const names = [...sections(bundle().text).keys()];
    expect(names).toContain("src/daily-counter-do.ts");
    expect(names).toContain("src/daily-count.ts");
    const text = bundle().text;
    expect(text.slice(text.lastIndexOf("export {"))).toContain("DailyCounter");
    expect(run.output).toContain("DAILY_COUNTER");
  });

  it("找不到示範程式的任何專屬字串（原文或跳脫寫法都算）", (ctx) => {
    skipIfLoginNeeded(ctx);
    for (const word of ["SOP_DEMO_ONLY_MARKER", "DemoModel", "DEMO_HELP", "demo-model", "library_xss", "demo-oral-exam", "demo-xss", "dev:demo", "wrangler.demo"]) {
      for (const f of run.files) {
        expect(textForms(word).some((form) => f.text.includes(form)), `${word} 出現在 ${f.name}`).toBe(false);
      }
    }
  });

  it("我們自己的程式段落（src/，不含建置產出的文件庫）找不到 demo／fake／mock／stub 這些字", (ctx) => {
    skipIfLoginNeeded(ctx);
    const hits: string[] = [];
    for (const [name, text] of sections(bundle().text)) {
      if (!name.startsWith("src/") || name.startsWith("src/generated/")) continue;
      for (const word of ["demo", "fake", "mock", "stub"]) if (text.toLowerCase().includes(word)) hits.push(`${name}: ${word}`);
    }
    expect(hits).toEqual([]);
  });

  // 階段 4 修改（收緊）：原本是「打包裡完全沒有這些字」。現在改成「只能出現在哪一段、各出現幾次」。
  // 只看打包後的 JS（不看 sourcemap：它會帶著原始碼的註解，次數會不準）。
  it("Google 的 API 網域與金鑰標頭只在 src/gemini-client.ts 那一段、各恰好一次；GEMINI_API_KEY 只在 src/gemini-env.ts 那一段、恰好一次", (ctx) => {
    skipIfLoginNeeded(ctx);
    const where = (word: string) => {
      const out: [string, number][] = [];
      for (const [name, text] of sections(bundle().text)) {
        const n = text.split(word).length - 1;
        if (n > 0) out.push([name, n]);
      }
      return out;
    };
    expect(where("generativelanguage")).toEqual([["src/gemini-client.ts", 1]]);
    expect(where("googleapis.com")).toEqual([["src/gemini-client.ts", 1]]);
    expect(where("x-goog-api-key")).toEqual([["src/gemini-client.ts", 1]]);
    expect(where("GEMINI_API_KEY")).toEqual([["src/gemini-env.ts", 1]]);
  });

  it("wrangler 的輸出也沒有提到示範設定", (ctx) => {
    skipIfLoginNeeded(ctx);
    expect(/demo/i.test(run.output)).toBe(false);
  });
});
