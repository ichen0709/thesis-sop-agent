// 語意分析表（選文件用）的檢查與產生。純邏輯，沒有任何檔案系統呼叫；讀檔由 build-library.ts 負責。
//
// 資料來源是文件庫檔頭的四個欄位（文件庫檔頭是唯一來源，不另外維護第二份清單）：
//   summary            一句摘要
//   topics             關鍵詞
//   example_questions  這份文件能回答的問題範例（不得與題庫 eval/questions.json 的題目相同或相近）
//   not_for            明確不適用的對象（選填）
// 初稿由 AI 擬、人工審核；審核狀態見 docs/cloudflare-plan.md 17.20。
//
// 規則：
//   - 全部公開文件都沒有這四個欄位 → 表是空的（沒有問題；舊的文件庫與測試用的文件庫都是這樣）。
//   - 只要有一份公開文件寫了其中任何一個欄位，所有公開文件都必須有 summary、topics、example_questions。
//   - 只處理公開文件；不公開文件的欄位根本不會傳進來（見 library.ts 的 routing）。
//   - 欄位內容只允許單行純文字：不可有 < >（避免之後放進 prompt 時關閉區塊）與控制字元。

import { pyLen, pyStrip } from "../src/pystr";
import type { RoutingEntry } from "../src/routing";
import type { LibraryDoc } from "../src/selector";
import { ROUTING_FIELDS, type RawRouting } from "./library";

export const ROUTING_LIMITS = {
  summaryMax: 80,
  topicsMin: 3,
  topicsMax: 24,
  topicMax: 16,
  questionsMin: 3,
  questionsMax: 5,
  questionMax: 40,
  notForMax: 5,
  notForItemMax: 30,
  /** 整張表（含標題）的字數上限：選文件那次呼叫的輸入要維持很短。 */
  tableMaxChars: 6000,
} as const;

/** 與題庫題目的相似度上限（字元二連詞的 Dice 係數）；達到就算「相近」。 */
export const SIMILARITY_LIMIT = 0.6;

export interface EvalQuestion {
  id: string;
  question: string;
}

/** 讀 eval/questions.json 的文字，取出題目。格式不對丟 Error（建置會失敗，不能默默略過檢查）。 */
export function parseEvalQuestions(text: string): EvalQuestion[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("eval/questions.json 不是有效的 JSON，無法檢查 example_questions");
  }
  const list = (data as { questions?: unknown } | null)?.questions;
  if (!Array.isArray(list)) throw new Error("eval/questions.json 沒有 questions 清單，無法檢查 example_questions");
  return list.map((q, i) => {
    const o = q as { id?: unknown; question?: unknown };
    if (typeof o?.question !== "string" || o.question === "") throw new Error(`eval/questions.json 第 ${i + 1} 題沒有題目文字`);
    return { id: typeof o.id === "string" ? o.id : `#${i + 1}`, question: o.question };
  });
}

/** 比對用的正規化：NFKC、小寫、只留文字與數字（去掉空白與標點）。 */
export function normalizeQuestion(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function bigrams(s: string): Map<string, number> {
  const chars = Array.from(s);
  const m = new Map<string, number>();
  for (let i = 0; i + 1 < chars.length; i++) {
    const g = chars[i]! + chars[i + 1]!;
    m.set(g, (m.get(g) ?? 0) + 1);
  }
  return m;
}

/** 字元二連詞的 Dice 係數（0 到 1）。任一邊短於 2 個字元時，相同才是 1，否則 0。 */
export function dice(a: string, b: string): number {
  if (a === b) return 1;
  const ga = bigrams(a);
  const gb = bigrams(b);
  let total = 0;
  for (const n of ga.values()) total += n;
  for (const n of gb.values()) total += n;
  if (total === 0) return 0;
  let shared = 0;
  for (const [g, n] of ga) shared += Math.min(n, gb.get(g) ?? 0);
  return (2 * shared) / total;
}

/** 兩個問題是否「相同或僅是改寫」：正規化後相同、其中一個完整包含另一個（短的至少 8 字），或 Dice 達上限。 */
export function tooSimilar(a: string, b: string): boolean {
  const na = normalizeQuestion(a);
  const nb = normalizeQuestion(b);
  if (na === "" || nb === "") return false;
  if (na === nb) return true;
  const [short, long] = na.length <= nb.length ? [na, nb] : [nb, na];
  if (Array.from(short).length >= 8 && long.includes(short)) return true;
  return dice(na, nb) >= SIMILARITY_LIMIT;
}

const CONTROL = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;

function textProblem(value: string, max: number): string | null {
  if (CONTROL.test(value)) return "含有控制字元或換行";
  if (/[<>]/.test(value)) return "含有 < 或 >";
  if (pyLen(value) > max) return `超過 ${max} 字`;
  return null;
}

function stringList(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  if (!raw.every((x) => typeof x === "string")) return null;
  return (raw as string[]).map((x) => pyStrip(x));
}

export interface RoutingResult {
  table: RoutingEntry[];
  problems: string[];
  /** 不阻擋建置的提醒（例如不同文件的問題範例很像，選文件時可能分不出來）。 */
  warnings: string[];
  /** 整張表的字數（標題、摘要、關鍵詞、問題範例、不適用）。 */
  chars: number;
}

/**
 * docs 與 raws 是同一批公開文件（依相同順序）。loadEval 只在「有文件寫了分析表欄位」時才會被呼叫（沒用到就不讀題庫檔）；
 * 回傳 null 代表沒有題庫，就不做題庫相似度檢查。
 */
export function buildRoutingTable(
  docs: readonly LibraryDoc[],
  raws: readonly { id: string; raw: RawRouting }[],
  loadEval: () => readonly EvalQuestion[] | null,
): RoutingResult {
  const rawById = new Map(raws.map((r) => [r.id, r.raw]));
  const anyField = raws.some((r) => ROUTING_FIELDS.some((f) => f in r.raw));
  if (!anyField) return { table: [], problems: [], warnings: [], chars: 0 };

  const evalQuestions = loadEval();
  const problems: string[] = [];
  const warnings: string[] = [];
  const table: RoutingEntry[] = [];
  const seenQuestions: { doc: string; text: string }[] = [];

  for (const d of docs) {
    const raw = rawById.get(d.id) ?? {};
    const where = d.id;
    const need = (name: string, ok: boolean, why: string) => {
      if (!ok) problems.push(`${where}：${name} ${why}`);
    };

    let summary = "";
    if (typeof raw.summary !== "string" || pyStrip(raw.summary) === "") need("summary", false, "必須是非空字串");
    else {
      summary = pyStrip(raw.summary);
      const p = textProblem(summary, ROUTING_LIMITS.summaryMax);
      if (p) problems.push(`${where}：summary ${p}`);
    }

    const checkList = (name: "topics" | "example_questions" | "not_for", min: number, max: number, itemMax: number, optional: boolean): string[] => {
      if (!(name in raw)) {
        if (!optional) problems.push(`${where}：缺少 ${name}`);
        return [];
      }
      const list = stringList(raw[name]);
      if (list === null || list.some((x) => x === "")) {
        problems.push(`${where}：${name} 必須是非空字串的清單`);
        return [];
      }
      if (list.length < min || list.length > max) problems.push(`${where}：${name} 需要 ${min} 到 ${max} 項（現在 ${list.length} 項）`);
      list.forEach((item, i) => {
        const p = textProblem(item, itemMax);
        if (p) problems.push(`${where}：${name} 第 ${i + 1} 項${p}`);
      });
      if (new Set(list.map(normalizeQuestion)).size !== list.length) problems.push(`${where}：${name} 有重複的項目`);
      return list;
    };

    const topics = checkList("topics", ROUTING_LIMITS.topicsMin, ROUTING_LIMITS.topicsMax, ROUTING_LIMITS.topicMax, false);
    const questions = checkList("example_questions", ROUTING_LIMITS.questionsMin, ROUTING_LIMITS.questionsMax, ROUTING_LIMITS.questionMax, false);
    const notFor = checkList("not_for", 0, ROUTING_LIMITS.notForMax, ROUTING_LIMITS.notForItemMax, true);

    // example_questions 不得與題庫題目相同或相近（避免評測時拿題庫的答案當選文件的線索），也不得彼此重複
    questions.forEach((q, i) => {
      if (evalQuestions !== null) {
        const hit = evalQuestions.find((e) => tooSimilar(q, e.question));
        if (hit) problems.push(`${where}：example_questions 第 ${i + 1} 項與題庫題目 ${hit.id} 相同或過於相近`);
      }
      const dup = seenQuestions.find((s) => tooSimilar(q, s.text));
      if (dup && dup.doc === where) problems.push(`${where}：example_questions 第 ${i + 1} 項與同一份文件的其他問題範例相同或過於相近`);
      else if (dup) warnings.push(`${where}：example_questions 第 ${i + 1} 項與 ${dup.doc} 的問題範例很像，選文件時可能分不出來（建議改得更能區分，或用 not_for 說明差異）`);
      seenQuestions.push({ doc: where, text: q });
    });

    table.push({ id: d.id, title: d.title, stages: [...d.stages], summary, topics, example_questions: questions, not_for: notFor });
  }

  const chars = table.reduce(
    (sum, e) => sum + [e.title, e.summary, ...e.topics, ...e.example_questions, ...e.not_for].reduce((n, s) => n + pyLen(s), 0),
    0,
  );
  if (chars > ROUTING_LIMITS.tableMaxChars) problems.push(`整張語意分析表共 ${chars} 字，超過上限 ${ROUTING_LIMITS.tableMaxChars} 字`);

  return { table: problems.length > 0 ? [] : table, problems, warnings, chars };
}
