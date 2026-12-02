// (c) 與本機版載入同一批假文件，結果必須一致：文件清單、內文、字數、略過份數、最後更新日期、問題清單與順序。
// 向量檔 tests/vectors/library.json 的標準答案來自本機版（library.py）的實際輸出。

import { describe, expect, it } from "vitest";
import { pyLen } from "../src/pystr";
import { assembleLibrary, lastUpdated, unknownLibraryStages, type RawFile } from "../scripts/library";
import { loadVectors } from "./vectors";

interface FileInput {
  rel: string;
  text?: string;
  hex?: string;
}

function toRaw(f: FileInput): RawFile {
  const bytes = f.hex !== undefined ? Uint8Array.from(Buffer.from(f.hex, "hex")) : new TextEncoder().encode(f.text ?? "");
  return { rel: f.rel, bytes };
}

function load(input: { files: FileInput[]; known_stages: string[]; require_index?: boolean }) {
  // require_index 只出現在 OKF 的新案例；既有案例沒有這個鍵（等於 false）
  const assembled = assembleLibrary(input.files.map(toRaw), { requireIndex: input.require_index ?? false });
  if (assembled.problems.length > 0) return { problems: assembled.problems };
  const library = assembled.library;
  return {
    docs: library.docs.map((d) => ({ ...d, chars: pyLen(d.body) })),
    skipped_private: library.skipped_private,
    last_updated: lastUpdated(library),
    unknown_stages: unknownLibraryStages(library, input.known_stages),
  };
}

describe("文件庫載入（共用向量：與本機版 library.py 逐項相同）", () => {
  const cases = loadVectors<{ files: FileInput[]; known_stages: string[]; require_index?: boolean }>("library");

  it("向量檔有足夠的案例", () => {
    expect(cases.length).toBeGreaterThanOrEqual(70);
  });

  for (const c of cases) {
    it(c.name, () => {
      expect(load(c.input)).toStrictEqual(c.expected);
    });
  }
});
