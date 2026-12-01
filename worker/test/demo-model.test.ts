// 示範入口用的 DemoModel（只用於本機 npm run dev:demo）。用同一個處理函式、tests/fixtures/library_xss 的文件庫，
// 確認每個關鍵字對應的卡片，以及 package.json 與正式設定不引用示範程式。

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { assembleLibrary } from "../scripts/library";
import { DemoModel, SOP_DEMO_ONLY_MARKER } from "../demo/demo-model";
import { parseContactText } from "../src/contact";
import { GOOD_CONTACT_TEXT, ask, makeEnv, readJson, setup } from "./handler-helpers";

const WORKER = fileURLToPath(new URL("..", import.meta.url));
const XSS_DIR = path.join(WORKER, "..", "tests", "fixtures", "library_xss");

function demoSetup(sleeps: number[] = []) {
  const files = readdirSync(XSS_DIR).filter((n) => n.endsWith(".md")).map((n) => ({ rel: n, bytes: readFileSync(path.join(XSS_DIR, n)) }));
  const assembled = assembleLibrary(files.map((f) => ({ rel: f.rel, bytes: new Uint8Array(f.bytes) })));
  expect(assembled.problems).toEqual([]);
  const model = new DemoModel(async (ms) => void sleeps.push(ms));
  return setup({
    model,
    deps: { library: assembled.library, stages: { names: ["口試前"], placeholder: true }, contact: parseContactText(GOOD_CONTACT_TEXT).contact },
  });
}

describe("DemoModel 的關鍵字", () => {
  const cases: [string, string, string | null][] = [
    ["一般問題", "口試申請表什麼時候送？", "answer"],
    ["xss", "xss 測試", "answer"],
    ["天氣", "今天天氣如何", "out_of_scope"],
    ["範圍", "超出範圍的問題", "out_of_scope"],
    ["查不到", "這題查不到", "no_info"],
    ["壞掉", "伺服器壞掉", "unavailable"],
    ["格式", "格式錯誤", "no_info"],
    ["偽造", "偽造引用", "no_info"],
    ["未載明", "未載明的欄位", "answer"],
    ["過濾", "觸發安全過濾", "out_of_scope"],
    ["截斷", "輸出被截斷", "no_info"],
    ["額度", "Google 額度用完", "unavailable"],
  ];
  for (const [label, question, kind] of cases) {
    it(`${label} → ${kind}`, async () => {
      const { handle } = demoSetup();
      const card = await readJson(await handle(ask(question, "口試前"), makeEnv()));
      expect(card.kind).toBe(kind);
    });
  }

  it("xss 的答案裡 <script> 只會是文字（資料原樣交給前端，由前端用 textContent 顯示）", async () => {
    const { handle } = demoSetup();
    const card = await readJson(await handle(ask("xss 測試", "口試前"), makeEnv()));
    expect(card.answer).toContain("<script>");
  });

  it("「慢」會等 4 秒（測試用注入的 sleep，不真的等）", async () => {
    const sleeps: number[] = [];
    const { handle } = demoSetup(sleeps);
    const card = await readJson(await handle(ask("這題很慢", "口試前"), makeEnv()));
    expect(card.kind).toBe("answer");
    expect(sleeps).toEqual([4000]);
  });

  it("有專屬標記字串，方便確認它沒有進正式打包", () => {
    expect(SOP_DEMO_ONLY_MARKER).toBe("SOP_DEMO_ONLY_MARKER_8f3a");
  });
});

describe("package.json 與正式設定不引用示範程式", () => {
  const scripts: Record<string, string> = JSON.parse(readFileSync(path.join(WORKER, "package.json"), "utf-8")).scripts;

  it("只有 dev:demo 這個指令（名稱與內容）含 demo", () => {
    const names = Object.entries(scripts).filter(([k, v]) => /demo/i.test(k) || /demo/i.test(v)).map(([k]) => k);
    expect(names).toEqual(["dev:demo"]);
  });

  it("任何部署相關的指令（deploy、publish、versions）都不引用示範設定", () => {
    for (const [name, value] of Object.entries(scripts)) {
      if (/deploy|publish|versions\s+upload|triggers/i.test(name + " " + value)) {
        expect(/demo/i.test(name + " " + value), name).toBe(false);
      }
    }
  });

  it("dev 與 build、typecheck、test、check 都用正式設定（沒有 -c／--config 指到別的檔案）", () => {
    for (const name of ["dev", "build:library", "typecheck", "test", "check"]) {
      expect(scripts[name], name).not.toMatch(/(-c|--config)\s+wrangler\.demo/);
    }
  });

  it("dev:demo 用示範設定，而且把示範的文件庫輸出到 demo/generated（不是 src/generated）", () => {
    expect(scripts["dev:demo"]).toContain("-c wrangler.demo.jsonc");
    expect(scripts["dev:demo"]).toContain("--out demo/generated");
    expect(scripts["dev:demo"]).not.toContain("src/generated");
  });

  it("wrangler.jsonc 不引用示範設定或示範入口", () => {
    const text = readFileSync(path.join(WORKER, "wrangler.jsonc"), "utf-8");
    expect(/demo/i.test(text)).toBe(false);
  });
});
