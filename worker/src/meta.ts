// /api/meta 用的小工具：文件庫最後更新日期（已載入文件版本日期的最大值）。

import type { Library } from "./selector";

export function lastUpdatedOf(library: Library): string | null {
  return library.docs.reduce<string | null>((max, d) => (max === null || d.version_date > max ? d.version_date : max), null);
}
