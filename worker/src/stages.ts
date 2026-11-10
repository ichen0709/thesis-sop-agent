// 階段選單：解析 data/stages.json 的內容（對應本機版 ask.py 的 load_stages）。
// 讀檔是階段 2 的建置腳本負責；這裡只處理文字內容。

import { pyStrip } from "./pystr";

export class StagesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StagesError";
  }
}

export interface Stages {
  names: string[];
  /** true = 還是占位內容，畫面標「範例資料，非正式規定」 */
  placeholder: boolean;
}

/** 檔案不存在（傳 null）= 沒有可選的階段，只剩「不指定階段」。格式錯誤丟 StagesError。 */
export function parseStagesText(fileText: string | null): Stages {
  if (fileText === null) return { names: [], placeholder: false };
  let raw: unknown;
  try {
    raw = JSON.parse(fileText.replace(/^\uFEFF/, ""));
  } catch {
    throw new StagesError("stages.json 不是合法的 JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new StagesError("stages.json 最外層必須是物件");
  }
  const obj = raw as Record<string, unknown>;
  const names = "stages" in obj ? obj["stages"] : [];
  if (
    !Array.isArray(names) ||
    !names.every((n) => typeof n === "string" && pyStrip(n) !== "") ||
    new Set(names).size !== names.length
  ) {
    throw new StagesError("stages.json 的 stages 必須是不重複的非空字串清單");
  }
  const placeholder = "placeholder" in obj ? obj["placeholder"] : false;
  if (typeof placeholder !== "boolean") {
    throw new StagesError("stages.json 的 placeholder 必須是 true 或 false");
  }
  return { names: names as string[], placeholder };
}
