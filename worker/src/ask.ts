// 問答流程（對應本機版 ask.py）：驗證輸入 → 選文件 → 組 prompt → 呼叫模型 → 解析 → 出處驗證 → 決定卡片。
//
// 學生永遠看不到技術原因：任何失敗都轉成「查不到卡」「範圍外卡」或「無法回答」訊息，
// 技術原因只用固定代號記進紀錄（時間、錯誤類型、失敗的步驟）。
// 模型由外面注入（ModelClient）；這裡不知道也不關心它是真的還是測試用的。

import type { AppLog, ErrorType, Step } from "./applog";
import { type AnswerCard, type ContactBlock, type MessageCard, buildAnswerCard, cleanText, messageCard, overloadedCard } from "./cards";
import { checkContent } from "./content-limits";
import { namesClass } from "./class-gate";
import { chooseDocuments } from "./doc-select";
import { MIN_QUOTE_CHARS } from "./env";
import type { ModelClient } from "./model";
import { SYSTEM_PROMPT, StageError, buildPrompt, validateStage } from "./prompt";
import { pyLen, pyStrip } from "./pystr";
import type { RoutingEntry } from "./routing";
import { SchemaError, parseModelResponse } from "./schema";
import { type Library, selectDocuments, selectionById } from "./selector";
import {
  TERM_NOT_A_SEMESTER,
  sanitizeTerms,
  verify,
} from "./verify";

export type InputErrorCode = "empty_question" | "question_too_long" | "bad_stage" | "stage_required" | "bad_confirm";

export class InputError extends Error {
  constructor(readonly code: InputErrorCode) {
    super(code);
    this.name = "InputError";
  }
}

// 防護 3 開始：問題當資料（輸入驗證與階段白名單）
/** 回傳清理後的 (問題, 階段)。不合格丟 InputError，不呼叫模型。 */
export function validateInput(
  data: Record<string, unknown>,
  maxQuestionChars: number,
  stageNames: readonly string[],
): { question: string; stage: string | null; confirmPersonalData: boolean } {
  const raw = data["question"];
  if (typeof raw !== "string") throw new InputError("empty_question");
  const question = pyStrip(cleanText(raw));
  if (question === "") throw new InputError("empty_question");
  if (pyLen(question) > maxQuestionChars) throw new InputError("question_too_long"); // 以 Unicode 字元數計算

  const rawStage = data["stage"];
  if (rawStage !== undefined && rawStage !== null && typeof rawStage !== "string") throw new InputError("bad_stage");
  let stage: string | null;
  try {
    stage = validateStage((rawStage as string | null | undefined) ?? null, stageNames);
  } catch (e) {
    if (e instanceof StageError) throw new InputError("bad_stage");
    throw e;
  }
  // 有階段可選時一定要選（沒選不呼叫模型、不扣每日次數）；沒有任何階段可選時才允許不選
  if (stage === null && stageNames.length > 0) throw new InputError("stage_required");
  // 個資確認欄位：只接受布林值 true／false（沒帶等於 false）；其他型別一律 400。
  // 這個值只用在當次請求（決定要不要放行），不傳給模型、不記錄、不保存。
  const rawConfirm = data["confirm_personal_data"];
  if (rawConfirm !== undefined && typeof rawConfirm !== "boolean") throw new InputError("bad_confirm");
  return { question, stage, confirmPersonalData: rawConfirm === true };
}
// 防護 3 結束

export type Card = AnswerCard | MessageCard;

export interface AskDeps {
  library: Library;
  contact: ContactBlock | null;
  model: ModelClient | null;
  log: AppLog;
  /** 文件總字數上限；沒給或 0 = 不限制。 */
  maxPromptChars?: number;
  /**
   * 選文件（DOC_SELECTION）。沒給或 null = 關閉（既有流程，完全不變）；
   * 有給 = 先用分析表選文件再回答，每個問題多一次 Gemini 呼叫。
   */
  docSelection?: { routing: readonly RoutingEntry[] } | null;
  /** 打開時（正式流程固定打開）：只有問題明確指定班別才選文件，否則放該階段全部文件。docSelection 沒開時沒有作用。 */
  classGate?: boolean;
}

/**
 * 問答流程。question、stage 必須是 validateInput 的回傳值。
 * 例外不會傳出去：學生只會看到「無法回答」，紀錄只有 internal_error 與當時的步驟。
 */
export async function ask(deps: AskDeps, question: string, stage: string | null): Promise<Card> {
  let step: Step = "select_docs";
  const note = (error: ErrorType, at: Step = step) => deps.log.record(error, at);
  const unavailable = () => messageCard("unavailable", deps.contact);
  const noInfo = () => messageCard("no_info", deps.contact);

  try {
    let selection = selectDocuments(deps.library, stage, deps.maxPromptChars ?? 0);
    if (selection.status === "library_empty") {
      note("library_empty");
      return unavailable();
    }
    if (selection.status === "over_budget") {
      // 挑段落尚未實作，所以暫時無法回答
      note("over_budget");
      return unavailable();
    }
    if (selection.status === "no_docs_for_stage") return noInfo(); // 正常結果，不算錯誤，不記錄

    // 選文件（只有開關打開、而且模型已接上時）。失敗或輸出無效一律退回「該階段全部放入」＝ 現有流程，
    // 等同這個問題多一次呼叫。紀錄只有固定代號（原因，再加 select_fallback），不含任何內容。
    if (deps.docSelection && deps.model !== null && (!deps.classGate || namesClass(question))) {
      step = "select_call";
      const chosen = await chooseDocuments(deps.model, question, stage, selection.docs.map((d) => d.id), deps.docSelection.routing);
      if (chosen.kind === "fallback") {
        for (const reason of chosen.reasons) note(reason);
      } else if (chosen.kind === "selected") {
        const keep = new Set(chosen.ids);
        selection = { status: "ok", docs: selection.docs.filter((d) => keep.has(d.id)) };
      }
    }

    step = "call_model";
    if (deps.model === null) {
      note("config_missing");
      return unavailable();
    }
    const outcome = await deps.model.call({
      system_prompt: SYSTEM_PROMPT,
      prompt: buildPrompt(question, stage, selection.docs),
    });

    if (outcome.kind === "error") {
      note(outcome.code);
      if (outcome.code === "safety_blocked") return messageCard("out_of_scope", deps.contact);
      if (outcome.code === "recitation_blocked") return noInfo(); // 疑似照抄的攔截：不是安全問題，顯示查不到卡
      if (outcome.code === "api_overloaded") return overloadedCard(deps.contact); // 503：暫時忙線，不自動重試
      return unavailable();
    }
    if (outcome.kind === "failed") {
      note("api_interaction_failed");
      return unavailable();
    }
    if (outcome.kind === "truncated") {
      note("max_tokens");
      return noInfo();
    }
    step = "parse";
    if (outcome.kind !== "ok") {
      // empty、malformed、unexpected_step：回應不是我們預期的樣子
      note("bad_format");
      return noInfo();
    }

    // 防護 4 開始：輸出檢查（格式與出處驗證，沒過就改成查不到卡）
    let response;
    try {
      response = parseModelResponse(outcome.text);
    } catch (e) {
      if (!(e instanceof SchemaError)) throw e;
      note("bad_format");
      return noInfo();
    }

    step = "verify";
    const docs = selectionById(selection);
    const verified = verify(response, docs, MIN_QUOTE_CHARS);
    if (!verified.ok) {
      note("verify_failed");
      return noInfo();
    }
    if (response.status === "answered") {
      // 「適用」欄的 term 沒過就只省略「適用」那一段；紀錄只有固定代號，不記 term 內容
      const sanitized = sanitizeTerms(response, docs);
      response = sanitized.response;
      for (const reason of sanitized.reasons) {
        note(reason === TERM_NOT_A_SEMESTER ? "term_not_a_semester" : "term_not_in_document");
      }
      // 內容限制（長度、程式碼區塊、網址）：不過就整則作廢，顯示查不到卡；紀錄只有固定代號
      const problem = checkContent(response, docs, deps.contact?.lines ?? []);
      if (problem !== null) {
        note(problem);
        return noInfo();
      }
    }
    // 防護 4 結束

    if (response.status === "not_in_documents") return noInfo();
    if (response.status === "out_of_scope") return messageCard("out_of_scope", deps.contact);
    return buildAnswerCard(response, verified.shown_quotes, docs, stage !== null);
  } catch {
    // 未預期的例外：只記固定代號與步驟，不記例外訊息（可能含路徑或內容）
    note("internal_error");
    return unavailable();
  }
}
