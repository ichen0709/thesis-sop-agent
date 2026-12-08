// 語意分析表（選文件用）的資料型別。表的內容來自文件庫檔頭的 summary、topics、example_questions、not_for，
// 由 scripts/build-library.ts 檢查後產生在 src/generated/routing.ts；只含公開文件。
// 這份資料只會用在「選文件」那一次呼叫，不會進最後回答用的 prompt。

export interface RoutingEntry {
  id: string;
  title: string;
  stages: string[]; // 空 = 所有階段適用（與文件庫相同）
  summary: string;
  topics: string[];
  example_questions: string[];
  not_for: string[];
}
