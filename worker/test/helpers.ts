// 建置測試共用的小工具：建立暫存專案、讀產出、產生假文件。

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Library } from "../src/selector";
import type { Manifest } from "../scripts/library";
import { GENERATED_FILES } from "../scripts/build-library";

const created: string[] = [];

/** 建立暫存專案資料夾；files 的鍵是相對路徑（用 / 分隔）。測試結束後呼叫 cleanup() 刪除。 */
export function makeProject(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "sop-build-"));
  created.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, ...rel.split("/"));
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, "utf-8");
  }
  return root;
}

export function cleanup(): void {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export function header(id: string, extra: Record<string, string> = {}): string {
  const fields: Record<string, string> = {
    id,
    title: `標題-${id}`,
    source: "測試",
    version_date: "2025-01-01",
    public: "true",
    ...extra,
  };
  return "---\n" + Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join("\n") + "\n---\n";
}

export function doc(id: string, body = "這是內文。\n", extra: Record<string, string> = {}): string {
  return header(id, extra) + body;
}

export const outDir = (root: string) => path.join(root, "generated");

export function readOutputs(out: string): { library: string; data: string; manifest: string } {
  return {
    library: readFileSync(path.join(out, "library.ts"), "utf-8"),
    data: readFileSync(path.join(out, "data.ts"), "utf-8"),
    manifest: readFileSync(path.join(out, "manifest.json"), "utf-8"),
  };
}

/** 從產出的 library.ts 取出 LIBRARY（它是 JSON 字面值）。 */
export function readLibrary(out: string): Library {
  const text = readFileSync(path.join(out, "library.ts"), "utf-8");
  const start = text.indexOf("export const LIBRARY: Library = ") + "export const LIBRARY: Library = ".length;
  return JSON.parse(text.slice(start, text.lastIndexOf(";"))) as Library;
}

export function readManifest(out: string): Manifest {
  return JSON.parse(readFileSync(path.join(out, "manifest.json"), "utf-8")) as Manifest;
}

export function generatedExists(out: string): boolean[] {
  return GENERATED_FILES.map((n) => existsSync(path.join(out, n)));
}

export function listFilesRecursive(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? listFilesRecursive(full) : [full];
  });
}

/** 一個詞可能在打包後的檔案裡以原文或 \uXXXX 跳脫的形式出現（打包工具會跳脫非 ASCII 字元）。 */
export function textForms(word: string): string[] {
  const bs = String.fromCharCode(92);
  const escape = (hexCase: (s: string) => string) =>
    Array.from(word)
      .map((ch) => {
        const cp = ch.codePointAt(0)!;
        if (cp < 128) return ch;
        const unit = (n: number) => bs + "u" + hexCase(n.toString(16).padStart(4, "0"));
        if (cp > 0xffff) {
          const v = cp - 0x10000;
          return unit(0xd800 + (v >> 10)) + unit(0xdc00 + (v & 0x3ff));
        }
        return unit(cp);
      })
      .join("");
  return [word, escape((s) => s.toLowerCase()), escape((s) => s.toUpperCase())];
}
