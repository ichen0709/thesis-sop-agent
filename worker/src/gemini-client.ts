// Gemini Interactions API 的專屬細節，全部集中在這一個檔案。
//
// 規則：Interactions 專屬的請求組裝與回應解析只能放在這裡，其餘程式不得依賴這些細節，
// 這樣日後想改回 generateContent 時只需要換掉這個檔案。test/isolation.test.ts 會檢查。
//
// 階段 1 只做「回應的 zod 與解析」和「回應用的 JSON schema」；
// 請求組裝、HTTP 錯誤對應與真正的 fetch 呼叫是階段 4 的工作。階段 1 不呼叫任何真實 API。
//
// 回應格式的依據：官方 Create Interaction 參考頁的範例回應
// （https://aistudio.google.com/api-reference/interactions-api/create-interaction.md）。
// 還沒有用真實呼叫的樣本核對過；test/fixtures 裡的樣本是手寫的，
// 待第一次真實呼叫的樣本取代。

import { z } from "zod";
import type { ModelResult, ModelUsage } from "./model";
import { ModelResponseSchema } from "./schema";

// ---- 回應：寬鬆解析（未知欄位一律忽略，只取我們用得到的） ----

const ContentSchema = z.looseObject({
  type: z.string(),
  text: z.string().optional(),
});

const StepSchema = z.looseObject({
  type: z.string(),
  content: z.array(ContentSchema).optional(),
});

const UsageSchema = z.looseObject({
  total_input_tokens: z.number().optional(),
  total_output_tokens: z.number().optional(),
  total_thought_tokens: z.number().optional(),
});

const InteractionSchema = z.looseObject({
  id: z.string().optional(),
  status: z.string(),
  steps: z.array(StepSchema),
  usage: UsageSchema.optional(),
});

// 我們只預期這三種步驟：使用者輸入（回聲）、思考、模型輸出。其他（例如函式呼叫）一律不接受。
const ALLOWED_STEP_TYPES = new Set(["user_input", "thought", "model_output"]);

function usageOf(interaction: z.infer<typeof InteractionSchema>): ModelUsage {
  const u = interaction.usage;
  return {
    input_tokens: u?.total_input_tokens ?? null,
    output_tokens: u?.total_output_tokens ?? null,
    thought_tokens: u?.total_thought_tokens ?? null,
  };
}

/**
 * 把 Interactions API 的回應（已經 JSON.parse 過的值）轉成與供應商無關的 ModelResult。
 * 不丟例外：任何不符預期的結構都回傳 { kind: "malformed" }。
 */
export function parseInteractionResponse(raw: unknown): ModelResult {
  const parsed = InteractionSchema.safeParse(raw);
  if (!parsed.success) return { kind: "malformed" };
  const interaction = parsed.data;

  if (interaction.steps.some((s) => !ALLOWED_STEP_TYPES.has(s.type))) return { kind: "unexpected_step" };

  const usage = usageOf(interaction);
  if (interaction.status === "incomplete") return { kind: "truncated", usage };
  if (interaction.status !== "completed") return { kind: "failed" };

  // 只取 model_output 步驟裡的文字；思考（thought）的內容不採用。
  const text = interaction.steps
    .filter((s) => s.type === "model_output")
    .flatMap((s) => s.content ?? [])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text as string)
    .join("");

  if (text.trim() === "") return { kind: "empty", usage };
  return { kind: "ok", text, usage };
}

// ---- 回應用的 JSON schema（給請求的結構化輸出用，階段 4 才會真正送出） ----

export type JsonSchema = Record<string, unknown>;

/**
 * 由 zod 的 ModelResponseSchema 產生 schema，避免手寫一份而與驗證脫節。
 * 去掉 $schema 欄位（官方範例的 schema 沒有這個欄位，是否接受未知）。
 * 官方說明 minLength 等限制會被忽略，所以真正的檢查仍由 zod 與出處驗證負責。
 */
export function buildResponseSchema(): JsonSchema {
  const schema = z.toJSONSchema(ModelResponseSchema, { io: "output", target: "draft-7" }) as JsonSchema;
  delete schema["$schema"];
  return schema;
}
