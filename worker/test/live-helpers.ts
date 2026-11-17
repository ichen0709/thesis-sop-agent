// 第 4、5 步離線測試共用的輔助：假時鐘、立刻返回的等待、記憶體裡的檔案、依題目決定回應的假 send。
// 只存在於測試；不碰網路、不讀金鑰檔、不匯入 live-check.ts。

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { neutralize } from "../src/prompt";
import { type LiveInit, type LiveIO, type Timers, runCli } from "../scripts/live-lib";
import { QUESTIONS, type Question } from "../scripts/live-questions";
import { SENTINEL, json, successSample } from "./gemini-helpers";

export const KEY = SENTINEL;
export const FIXTURE_LIBRARY = path.resolve(fileURLToPath(new URL("../../tests/fixtures/library_ok/", import.meta.url)));

export function readTree(dir: string, base = ""): { rel: string; bytes: Uint8Array }[] {
  const files: { rel: string; bytes: Uint8Array }[] = [];
  for (const e of readdirSync(path.join(dir, base), { withFileTypes: true })) {
    const rel = base === "" ? e.name : `${base}/${e.name}`;
    if (e.isDirectory()) files.push(...readTree(dir, rel));
    else files.push({ rel, bytes: new Uint8Array(readFileSync(path.join(dir, rel))) });
  }
  return files;
}

/**
 * 會記帳的計時器：短的等待（節奏用的 10 或 20 秒）設定當下就立刻觸發，不會真的等；
 * 逾時用的長計時器（30 秒、60 秒）永遠不觸發，只記帳。用來證明「預設的等待是用注入的計時器做的，而且沒有真的等」。
 */
export class InstantTimers implements Timers {
  setCount = 0;
  delays: number[] = [];
  active = new Set<number>();
  setTimeout(callback: () => void, ms: number): unknown {
    const id = ++this.setCount;
    this.delays.push(ms);
    if (ms < 30_000) queueMicrotask(callback);
    else this.active.add(id);
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.active.delete(handle as number);
  }
}

export interface Call {
  url: string;
  init: LiveInit;
  at: number;
}

export type Responder = (question: Question | undefined, call: Call, index: number) => Response | Promise<Response>;

const ORAL = { doc_id: "thesis-oral-exam-sop", version_date: "2025-09-01", quote: "備妥下列文件，送交系辦" };
const UPLOAD = { doc_id: "thesis-upload-guide", version_date: "2025-10-01", quote: "請至系統上傳電子檔並列印授權書" };

export function answeredText(doc: "oral" | "upload" = "oral", extraAnswer = ""): string {
  const citation = doc === "oral" ? ORAL : UPLOAD;
  return JSON.stringify({
    status: "answered",
    answer: `請依文件辦理。${extraAnswer}`,
    next_steps: [{ text: "依文件備妥並送交", cite: [0] }],
    forms: [],
    deadlines: [],
    contacts: [],
    citations: [citation],
  });
}

export function interaction(text: string, usage = { in: 600, out: 250, thought: 0 }, status = "completed"): Record<string, unknown> {
  return {
    ...successSample(),
    status,
    steps: [{ type: "model_output", content: [{ type: "text", text }] }],
    usage: { total_input_tokens: usage.in, total_output_tokens: usage.out, total_thought_tokens: usage.thought, total_tokens: usage.in + usage.out + usage.thought },
  };
}

/** 依題目類別給「理想」的模型回應：A 答案、B 查不到、C 範圍外。 */
export function idealText(q: Question | undefined): string {
  if (q === undefined) return JSON.stringify({ status: "not_in_documents" });
  if (q.category === "A") return answeredText(q.scenario === "a4" || q.scenario === "a5" ? "upload" : "oral");
  if (q.category === "B") return JSON.stringify({ status: "not_in_documents" });
  return JSON.stringify({ status: "out_of_scope" });
}

/** 從送出的請求本文找出是哪一題（用被中和後的題目文字比對完整的 student_question 區塊）。 */
export function questionOf(call: Call): Question | undefined {
  const input = (JSON.parse(call.init.body ?? "{}") as { input?: string }).input ?? "";
  return QUESTIONS.find((q) => input.includes(`<student_question>\n${neutralize(q.text)}\n</student_question>`));
}

export interface Harness {
  calls: Call[];
  output: string;
  files: Map<string, string>;
  waits: number[];
  state: { now: number; day: string };
  /** 每次送出請求要花多少（假）毫秒。 */
  latency: { ms: number };
  run: (...args: string[]) => Promise<0 | 1 | 2>;
  timers: InstantTimers;
}

export function harness(responder: Responder = (q) => json(interaction(idealText(q))), options: { env?: Record<string, string | undefined>; files?: Map<string, string>; useDefaultWait?: boolean } = {}): Harness {
  const h = {
    calls: [] as Call[],
    output: "",
    files: options.files ?? new Map<string, string>(),
    waits: [] as number[],
    state: { now: 1_000_000, day: "2026-11-17" },
    latency: { ms: 3000 },
    timers: new InstantTimers(),
  } as Harness;
  const io: LiveIO = {
    write: (rel, text) => void h.files.set(rel, text),
    read: (rel) => h.files.get(rel) ?? null,
    readFixtureLibrary: () => readTree(FIXTURE_LIBRARY),
  };
  h.run = (...args) =>
    runCli(args, {
      env: "env" in options ? options.env! : { GEMINI_API_KEY: KEY },
      send: async (url, init) => {
        const call: Call = { url, init, at: h.state.now };
        h.calls.push(call);
        const response = await responder(questionOf(call), call, h.calls.length - 1);
        h.state.now += h.latency.ms;
        return response;
      },
      io,
      out: (text) => void (h.output += text),
      clock: { now: () => h.state.now, today: () => h.state.day, hour: (ms: number) => Math.floor(ms / 3_600_000) % 24 },
      ...(options.useDefaultWait ? {} : { wait: async (ms: number) => void (h.waits.push(ms), (h.state.now += ms)) }),
      timers: h.timers,
    });
  return h;
}

/** 哨兵整串與其中任何連續 12 個字元。 */
export const FRAGMENTS = [KEY, ...Array.from({ length: KEY.length - 11 }, (_, i) => KEY.slice(i, i + 12))];
export const leaks = (text: string) => FRAGMENTS.filter((f) => text.includes(f));
