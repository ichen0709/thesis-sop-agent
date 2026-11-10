// 模型回傳格式（對應本機版 schema.py）與模型內容的解析。
// 這裡的格式與供應商無關；Gemini 專屬的請求與回應細節只在 gemini-client.ts。

import { z } from "zod";

export class SchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SchemaError";
  }
}

/** 放進 prompt 的一份文件。body 是內文，不含檔頭。 */
export interface SourceDoc {
  id: string;
  title: string;
  version_date: string;
  body: string;
}

// 防護 4 開始：輸出檢查（格式）
const CiteList = z.array(z.number().int());

const ItemSchema = z.strictObject({ text: z.string(), cite: CiteList });
const DeadlineSchema = z.strictObject({
  text: z.string(),
  cite: CiteList,
  term: z.string().nullable().default(null),
});
const CitationSchema = z.strictObject({
  doc_id: z.string(),
  version_date: z.string(),
  quote: z.string(),
});

export const STATUSES = ["answered", "not_in_documents", "out_of_scope"] as const;

export const ModelResponseSchema = z.strictObject({
  status: z.enum(STATUSES),
  answer: z.string().default(""),
  next_steps: z.array(ItemSchema).default([]),
  forms: z.array(ItemSchema).default([]),
  deadlines: z.array(DeadlineSchema).default([]),
  contacts: z.array(ItemSchema).default([]),
  citations: z.array(CitationSchema).default([]),
});

export type ModelResponse = z.infer<typeof ModelResponseSchema>;
export type Item = z.infer<typeof ItemSchema>;
export type Deadline = z.infer<typeof DeadlineSchema>;
export type Citation = z.infer<typeof CitationSchema>;

function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  const m = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
  return m ? (m[1] ?? trimmed) : trimmed;
}

/** 把模型內容（JSON 字串或已解析的物件）驗證成 ModelResponse。不合格丟 SchemaError。 */
export function parseModelResponse(payload: unknown): ModelResponse {
  let value = payload;
  if (typeof value === "string") {
    try {
      value = JSON.parse(stripCodeFence(value));
    } catch {
      throw new SchemaError("不是合法的 JSON");
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SchemaError("最外層必須是物件");
  }
  const result = ModelResponseSchema.safeParse(value);
  if (!result.success) {
    throw new SchemaError("欄位缺漏或型別錯誤");
  }
  return result.data;
}
// 防護 4 結束
