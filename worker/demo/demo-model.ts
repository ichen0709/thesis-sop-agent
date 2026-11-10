// 示範用的模型：依問題裡的關鍵字回傳事先寫好的結果（對應本機版的 tests/demo_server.py），
// 讓人可以在瀏覽器裡親眼看四種卡片與各種錯誤。
//
// 這個資料夾只用於本機 `npm run dev:demo`：正式設定（wrangler.jsonc、src/）完全不引用它，
// 測試會確認 package.json 的其他指令、正式設定與正式打包輸出裡都沒有這裡的任何東西。

import type { ModelClient, ModelOutcome, ModelRequest } from "../src/model";

export const SOP_DEMO_ONLY_MARKER = "SOP_DEMO_ONLY_MARKER_8f3a";

const ORAL_QUOTE = "口試申請應於口試日前 14 日內，備妥下列文件，送交系辦";
const XSS_BODY_QUOTE = '<script>alert("body-xss")</script> 請於口試前確認所有文件';
const EVIL = '<script>alert("evil")</script><img src=x onerror=alert(1)>';
const NO_USAGE = { input_tokens: null, output_tokens: null, thought_tokens: null };

function ok(payload: unknown): ModelOutcome {
  return { kind: "ok", text: typeof payload === "string" ? payload : JSON.stringify(payload), usage: NO_USAGE };
}

function normalAnswer() {
  return {
    status: "answered",
    answer: "請在口試日前 14 日內備妥文件並送交系辦。",
    next_steps: [{ text: "備妥口試申請表與論文初稿", cite: [0] }],
    forms: [{ text: "口試申請表", cite: [0] }],
    deadlines: [{ text: "口試日前 14 日內", term: "114 學年度第 1 學期", cite: [0] }],
    contacts: [],
    citations: [{ doc_id: "demo-oral-exam", version_date: "2025-09-01", quote: ORAL_QUOTE }],
  };
}

function xssAnswer() {
  return {
    status: "answered",
    answer: EVIL + " 這是回答本文",
    next_steps: [{ text: EVIL + " 下一步", cite: [0, 1] }],
    forms: [{ text: "<b>粗體表單</b>", cite: [1] }],
    deadlines: [{ text: EVIL + " 期限", term: EVIL + " 學期", cite: [1] }],
    contacts: [{ text: EVIL + " 窗口", cite: [0] }],
    citations: [
      { doc_id: "demo-oral-exam", version_date: "2025-09-01", quote: ORAL_QUOTE },
      { doc_id: "demo-xss", version_date: "2025-10-01", quote: XSS_BODY_QUOTE },
    ],
  };
}

export class DemoModel implements ModelClient {
  constructor(private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))) {}

  async call(request: ModelRequest): Promise<ModelOutcome> {
    const question = (request.prompt.split("<student_question>").pop() ?? "").toLowerCase();
    if (question.includes("xss")) return ok(xssAnswer());
    if (question.includes("慢") || question.includes("slow")) {
      await this.sleep(4000);
      return ok(normalAnswer());
    }
    if (question.includes("天氣") || question.includes("範圍")) return ok({ status: "out_of_scope" });
    if (question.includes("查不到")) return ok({ status: "not_in_documents" });
    if (question.includes("壞掉")) return { kind: "error", code: "timeout" };
    if (question.includes("格式")) return ok("這不是 JSON");
    if (question.includes("偽造")) {
      const bad = normalAnswer();
      bad.citations[0]!.quote = "這段話文件裡根本沒有出現過，是模型編的";
      return ok(bad);
    }
    if (question.includes("未載明")) {
      return ok({ ...normalAnswer(), forms: [], deadlines: [], next_steps: [] });
    }
    // Worker 版新增的情境：安全過濾、截斷、Google 額度用完、速率限制
    if (question.includes("過濾")) return { kind: "error", code: "safety_blocked" };
    if (question.includes("截斷")) return { kind: "truncated", usage: NO_USAGE };
    if (question.includes("額度")) return { kind: "error", code: "api_quota_exceeded" };
    return ok(normalAnswer());
  }
}

export const DEMO_HELP = `示範模式（假模型，不呼叫任何 API）。在問題裡打這些關鍵字：
  （一般問題） 答案卡    xss  含 <script> 的答案    慢/slow  等 4 秒    天氣/範圍  範圍外卡
  查不到  查不到卡       壞掉  逾時 → 無法回答       格式  模型回傳不是 JSON → 查不到卡
  偽造  引用是編的 → 查不到卡    未載明  各欄位顯示文件未載明
  過濾  安全過濾 → 範圍外卡   截斷  輸出被截斷 → 查不到卡   額度  Google 額度用完 → 無法回答
  （示範設定把次數限制放寬為每分鐘 1000 次；要看「提問太頻繁」請改用 npm run dev）`;
