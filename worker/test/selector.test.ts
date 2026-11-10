import { describe, expect, it } from "vitest";
import { type Library, type LibraryDoc, selectDocuments, selectionById } from "../src/selector";
import { loadVectors } from "./vectors";

interface DocInput {
  id: string;
  title: string;
  version_date: string;
  stages: string[];
  body: string;
}

function toLibrary(docs: DocInput[]): Library {
  const items: LibraryDoc[] = docs.map((d) => ({ ...d, source: "測試", path: `${d.id}.md` }));
  return { docs: items, skipped_private: 0 };
}

describe("selectDocuments（共用向量）", () => {
  for (const c of loadVectors<{ docs: DocInput[]; stage: string | null; max_chars: number }>("selector")) {
    it(c.name, () => {
      const selection = selectDocuments(toLibrary(c.input.docs), c.input.stage, c.input.max_chars);
      expect({ status: selection.status, ids: selection.docs.map((d) => d.id) }).toStrictEqual(c.expected);
    });
  }
});

describe("選出的文件", () => {
  const library = toLibrary([
    { id: "a", title: "甲", version_date: "2025-01-01", stages: [], body: "甲的內文" },
    { id: "b", title: "乙", version_date: "2025-02-01", stages: ["離校"], body: "乙的內文" },
  ]);

  it("轉成 SourceDoc：只有 id、標題、版本日期、內文，不帶檔頭的其他欄位", () => {
    const selection = selectDocuments(library, null);
    expect(selection.docs[0]).toStrictEqual({ id: "a", title: "甲", version_date: "2025-01-01", body: "甲的內文" });
  });

  it("selectionById 只含這次放進 prompt 的文件（供出處驗證核對）", () => {
    const byId = selectionById(selectDocuments(library, "口試前"));
    expect([...byId.keys()]).toEqual(["a"]);
  });

  it("over_budget 時 docs 一律是空的，不會把過量文件送出去", () => {
    const selection = selectDocuments(library, null, 1);
    expect(selection.status).toBe("over_budget");
    expect(selection.docs).toEqual([]);
  });
});
