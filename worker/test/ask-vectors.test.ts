// 整條問答流程與本機版逐項相同：同樣的文件庫、同樣的模型結果、同樣的請求，
// 回應的狀態碼與 JSON、以及送給模型的 prompt 都必須逐字相同。
// 標準答案來自本機版真正的 FastAPI 應用（tests/vectors/ask.json，由 generate_vectors.py 產生）。

import { describe, expect, it } from "vitest";
import { parseContactText } from "../src/contact";
import type { ModelOutcome } from "../src/model";
import { assembleLibrary, type RawFile } from "../scripts/library";
import { RecordingModel, makeEnv, req, setup } from "./handler-helpers";
import { loadVectors } from "./vectors";

interface AskInput {
  files: { rel: string; text: string }[];
  known_stages: string[];
  contact_text: string | null;
  model: { kind: "ok"; text: string } | { kind: "error"; code: "timeout" };
  body_text?: string;
  body_hex?: string;
}

const NO_USAGE = { input_tokens: null, output_tokens: null, thought_tokens: null };

describe("整條問答流程（共用向量：與本機版 FastAPI 應用逐項相同）", () => {
  const cases = loadVectors<AskInput, { status: number; json: unknown; prompt: string | null }>("ask");

  it("向量檔有足夠的案例", () => {
    expect(cases.length).toBeGreaterThanOrEqual(60);
  });

  for (const c of cases) {
    it(c.name, async () => {
      const raw: RawFile[] = c.input.files.map((f) => ({ rel: f.rel, bytes: new TextEncoder().encode(f.text) }));
      const assembled = assembleLibrary(raw);
      expect(assembled.problems).toEqual([]);

      const outcome: ModelOutcome =
        c.input.model.kind === "ok"
          ? { kind: "ok", text: c.input.model.text, usage: NO_USAGE }
          : { kind: "error", code: c.input.model.code };
      const model = new RecordingModel(outcome);
      const { handle } = setup({
        model,
        deps: {
          library: assembled.library,
          stages: { names: c.input.known_stages, placeholder: false },
          contact: parseContactText(c.input.contact_text).contact,
        },
      });

      const body = c.input.body_hex !== undefined ? Uint8Array.from(Buffer.from(c.input.body_hex, "hex")) : (c.input.body_text ?? "");
      const response = await handle(req("/api/ask", { method: "POST", body }), makeEnv());

      expect({
        status: response.status,
        json: JSON.parse(await response.text()),
        prompt: model.calls[0]?.prompt ?? null,
      }).toStrictEqual(c.expected);
      expect(model.calls.length).toBeLessThanOrEqual(1); // 每個問題最多呼叫一次模型，不重試
    });
  }
});
