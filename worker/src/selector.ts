// 依階段選文件，給 prompt 用（對應本機版 selector.py，架構文件第 7 節）。
//
// 結果用明確的狀態表示，讓上層決定學生看到什麼：
// - ok：有文件可以用。
// - library_empty：文件庫完全沒有可用文件。上層走「無法回答」訊息（紀錄 library_empty）。
// - no_docs_for_stage：文件庫有文件，但沒有任何一份適用於該階段。上層走「查不到卡」。
// - over_budget：總字數超過 max_prompt_chars。目前不處理，docs 一律是空的，
//   避免上層忘了檢查就把過量的文件送出去。上層暫時走「無法回答」訊息。

import { pyLen } from "./pystr";
import type { SourceDoc } from "./schema";

/** 已載入的一份文件（只有 public: true 的）。 */
export interface LibraryDoc {
  id: string;
  title: string;
  source: string;
  version_date: string; // YYYY-MM-DD
  stages: string[]; // 空 = 所有階段適用
  body: string; // 內文，不含檔頭
  path: string; // 相對於文件庫資料夾的路徑
}

export interface Library {
  docs: LibraryDoc[];
  skipped_private: number;
}

export type SelectionStatus = "ok" | "library_empty" | "no_docs_for_stage" | "over_budget";

export interface Selection {
  status: SelectionStatus;
  docs: SourceDoc[];
}

export function toSourceDoc(d: LibraryDoc): SourceDoc {
  return { id: d.id, title: d.title, version_date: d.version_date, body: d.body };
}

/** 這次 prompt 實際放進去的文件，給 verify() 核對 doc_id、版本日期與內文。 */
export function selectionById(selection: Selection): Map<string, SourceDoc> {
  return new Map(selection.docs.map((d) => [d.id, d]));
}

/**
 * 沒選階段放全部；選了階段放「stages 為空的」加上「stages 含該階段的」。
 * maxPromptChars 為 0 代表不限制。
 */
export function selectDocuments(library: Library, stage: string | null, maxPromptChars = 0): Selection {
  if (library.docs.length === 0) return { status: "library_empty", docs: [] };

  let chosen: LibraryDoc[];
  if (stage) {
    chosen = library.docs.filter((d) => d.stages.length === 0 || d.stages.includes(stage));
    if (chosen.length === 0) return { status: "no_docs_for_stage", docs: [] };
  } else {
    chosen = [...library.docs];
  }

  const totalChars = chosen.reduce((sum, d) => sum + pyLen(d.body), 0);
  if (maxPromptChars && totalChars > maxPromptChars) return { status: "over_budget", docs: [] };

  return { status: "ok", docs: chosen.map(toSourceDoc) };
}
