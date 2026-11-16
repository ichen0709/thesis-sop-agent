// 守住兩條界線：
// 1. Interactions API 專屬的欄位名稱只能出現在 gemini-client.ts（日後可以整個換掉）。
// 2. 階段 1 不碰網路，也沒有任何金鑰。

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const WORKER = fileURLToPath(new URL("..", import.meta.url));
const SRC = path.join(WORKER, "src");
const ALLOWED = "gemini-client.ts";

// 只列不易撞名的 Interactions 專屬欄位。刻意不放 input、steps、status 這類常見字，避免誤判。
export const INTERACTIONS_ONLY = [
  "generation_config",
  "thinking_level",
  "response_format",
  "max_output_tokens",
  "system_instruction",
  "previous_interaction_id",
  "total_thought_tokens",
  "total_input_tokens",
  "total_output_tokens",
  "Api-Revision",
  "x-goog-api-key",
  "generativelanguage.googleapis.com",
];

export function findInteractionsFields(text: string): string[] {
  return INTERACTIONS_ONLY.filter((term) => text.includes(term));
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? sourceFiles(full) : /\.(ts|js|mjs|json)$/.test(e.name) ? [full] : [];
  });
}

describe("Interactions 專屬欄位只能在 gemini-client.ts", () => {
  const files = sourceFiles(SRC);

  it("掃描得到原始碼（確認掃描範圍沒有跑掉）", () => {
    const names = files.map((f) => path.basename(f));
    expect(names).toContain(ALLOWED);
    expect(names).toContain("verify.ts");
    expect(files.every((f) => f.startsWith(SRC))).toBe(true);
  });

  it("其他原始碼都找不到這些欄位", () => {
    const violations = files
      .filter((f) => path.basename(f) !== ALLOWED)
      .flatMap((f) => findInteractionsFields(readFileSync(f, "utf-8")).map((t) => `${path.relative(WORKER, f)}: ${t}`));
    expect(violations).toEqual([]);
  });

  it("掃描器本身有效：能抓到違規的文字", () => {
    expect(findInteractionsFields('const body = { generation_config: { thinking_level: "low" } }')).toEqual([
      "generation_config",
      "thinking_level",
    ]);
    expect(findInteractionsFields("const input = steps.map((s) => s.status);")).toEqual([]); // 常見字不算
  });

  it("gemini-client.ts 確實含有這些欄位（名單沒有過期）", () => {
    expect(findInteractionsFields(readFileSync(path.join(SRC, ALLOWED), "utf-8")).length).toBeGreaterThan(0);
  });
});

// 本節在階段 3 由「階段 1 不碰網路」改寫（經使用者同意）：階段 3 起 Worker 需要處理函式與靜態檔 binding，
// 所以 fetch 改成「精確到檔案與次數」的白名單；意圖不變：正式程式不得直接對外連線。
// gemini-client.ts 的對外連線留到階段 4，屆時另行提出，現在不預先放行。

/** 去掉整行註解與行尾的「 // 註解」，只留程式碼。 */
export function codeOnly(text: string): string {
  return text
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*");
    })
    .map((line) => line.replace(/\s\/\/\s.*$/, ""))
    .join("\n");
}

export interface FetchCounts {
  /** fetch 這個字出現幾次（含 .fetch、["fetch"]、fetch.bind 等各種寫法；fetchJwks 這種不算）。 */
  word: number;
  /** fetch( 的呼叫或定義出現幾次。 */
  call: number;
  /** fetch.bind(globalThis) 出現幾次。 */
  bind: number;
}

export function countFetch(text: string): FetchCounts {
  const code = codeOnly(text);
  return {
    word: (code.match(/\bfetch\b/g) ?? []).length,
    call: (code.match(/\bfetch\s*\(/g) ?? []).length,
    bind: (code.match(/\bfetch\.bind\(globalThis\)/g) ?? []).length,
  };
}

// 白名單：檔名 → 允許的次數。沒列出的檔案一律是 0。多一處就失敗。
export const FETCH_WHITELIST: Readonly<Record<string, FetchCounts>> = {
  "env.ts": { word: 1, call: 1, bind: 0 }, // 只有 Fetcher 的型別宣告
  "handler.ts": { word: 1, call: 1, bind: 0 }, // 恰好一處 env.ASSETS.fetch(
  "index.ts": { word: 2, call: 1, bind: 1 }, // 處理函式的定義，加上 fetch.bind(globalThis) 這個參考
};
const NONE: FetchCounts = { word: 0, call: 0, bind: 0 };

export function fetchViolations(files: Record<string, string>): string[] {
  const out: string[] = [];
  for (const [name, text] of Object.entries(files)) {
    const want = FETCH_WHITELIST[name] ?? NONE;
    const got = countFetch(text);
    if (got.word !== want.word || got.call !== want.call || got.bind !== want.bind) {
      out.push(`${name}: 預期 ${JSON.stringify(want)}，實際 ${JSON.stringify(got)}`);
    }
  }
  return out;
}

const OTHER_NETWORK = /XMLHttpRequest|WebSocket|\bnavigator\.sendBeacon|\bEventSource\b/;
const GOOGLE_API_DOMAIN = /googleapis\.com|generativelanguage/i;

describe("正式程式不直接對外連線", () => {
  const files = Object.fromEntries(
    sourceFiles(SRC).map((f) => [path.basename(f), readFileSync(f, "utf-8")] as const),
  );

  it("fetch 只出現在白名單的檔案與次數（env.ts 型別宣告、handler.ts 一處 ASSETS.fetch、index.ts 處理函式與 bind 參考）", () => {
    expect(fetchViolations(files)).toEqual([]);
  });

  it("白名單裡的檔案確實存在（名單沒有過期）", () => {
    for (const name of Object.keys(FETCH_WHITELIST)) expect(Object.keys(files), name).toContain(name);
  });

  it("handler.ts 的那一處是 env.ASSETS.fetch(", () => {
    expect(codeOnly(files["handler.ts"]!).match(/env\.ASSETS\.fetch\(/g)).toHaveLength(1);
  });

  it("沒有 XMLHttpRequest、WebSocket、sendBeacon、EventSource", () => {
    const hits = Object.entries(files).filter(([, text]) => OTHER_NETWORK.test(codeOnly(text))).map(([name]) => name);
    expect(hits).toEqual([]);
  });

  // 階段 4 修改（收緊）：原本是「src/ 任何地方都找不到 Google 的 API 網域」。
  // 現在改成「只能出現在 gemini-client.ts，而且 generativelanguage 與 googleapis.com 各恰好一次」，其他檔案仍是 0。
  it("Google 的 API 網域只出現在 gemini-client.ts，generativelanguage 與 googleapis.com 各恰好一次（其他檔案連註解都沒有）", () => {
    const counts = Object.fromEntries(
      Object.entries(files).map(([name, text]) => [
        name,
        { host: (text.match(/generativelanguage/gi) ?? []).length, domain: (text.match(/googleapis\.com/gi) ?? []).length },
      ]),
    );
    const others = Object.entries(counts)
      .filter(([name, c]) => name !== "gemini-client.ts" && c.host + c.domain > 0)
      .map(([name]) => name);
    expect(others).toEqual([]);
    expect(counts["gemini-client.ts"]).toEqual({ host: 1, domain: 1 });
  });

  // 階段 4 新增：對外連線全靠傳進來的 send，gemini-client.ts 自己沒有任何 fetch 字樣（白名單維持 0）。
  it("gemini-client.ts 沒有任何 fetch 字樣，而且恰好一處 send( 呼叫", () => {
    expect(countFetch(files["gemini-client.ts"]!)).toEqual({ word: 0, call: 0, bind: 0 });
    expect(codeOnly(files["gemini-client.ts"]!).match(/\bsend\s*\(/g) ?? []).toHaveLength(1);
  });

  describe("掃描器本身有效：抓得到違規", () => {
    it("各種 fetch 寫法都會被計入", () => {
      expect(countFetch("await fetch(url);")).toEqual({ word: 1, call: 1, bind: 0 });
      expect(countFetch("await globalThis.fetch(url);")).toEqual({ word: 1, call: 1, bind: 0 });
      expect(countFetch('await globalThis["fetch"](url);').word).toBe(1); // 用字串索引也躲不掉
      expect(countFetch("const f = fetch.bind(globalThis);")).toEqual({ word: 1, call: 0, bind: 1 });
      expect(countFetch("const f = fetch;").word).toBe(1);
    });

    it("註解與 fetchJwks 這種不同的名字不算", () => {
      expect(countFetch("// fetch(url) 只是說明\n * fetch(x)\nconst a = fetchJwks();")).toEqual(NONE);
      expect(countFetch("const a = 1; // 這裡提到 fetch(")).toEqual(NONE);
    });

    it("白名單的檔案多出一處就失敗", () => {
      const ok = { "handler.ts": "return env.ASSETS.fetch(request);" };
      expect(fetchViolations(ok)).toEqual([]);
      const twice = { "handler.ts": "a = env.ASSETS.fetch(request);\nb = env.ASSETS.fetch(other);" };
      expect(fetchViolations(twice)).toHaveLength(1);
      const wrongForm = { "handler.ts": 'return env.ASSETS["fetch"](request);' };
      expect(fetchViolations(wrongForm)).toHaveLength(1); // 次數對但形式不對（沒有 fetch( 的呼叫）
    });

    it("白名單以外的檔案出現 fetch( 就失敗", () => {
      expect(fetchViolations({ "access.ts": "await fetch(url);" })).toHaveLength(1);
      expect(fetchViolations({ "gemini-client.ts": "await fetch(url, init);" })).toHaveLength(1); // 階段 4 前不預先放行
    });

    it("index.ts 少或多一個都失敗", () => {
      const exact = { "index.ts": "export default { fetch(request) {} };\nconst a = fetch.bind(globalThis);" };
      expect(fetchViolations(exact)).toEqual([]);
      expect(fetchViolations({ "index.ts": "export default { fetch(request) {} };" })).toHaveLength(1);
      expect(fetchViolations({ "index.ts": exact["index.ts"] + "\nawait fetch(u);" })).toHaveLength(1);
    });

    it("env.ts 多出一處就失敗", () => {
      const typeOnly = { "env.ts": "interface F { fetch(request: Request): Promise<Response>; }" };
      expect(fetchViolations(typeOnly)).toEqual([]);
      expect(fetchViolations({ "env.ts": typeOnly["env.ts"] + "\nawait fetch(u);" })).toHaveLength(1);
    });

    it("其他網路物件與 Google 網域也抓得到", () => {
      for (const bad of ["new XMLHttpRequest()", "new WebSocket(u)", "navigator.sendBeacon(u)", "new EventSource(u)"]) {
        expect(OTHER_NETWORK.test(bad), bad).toBe(true);
      }
      expect(GOOGLE_API_DOMAIN.test("https://generativelanguage.googleapis.com/v1beta")).toBe(true);
      expect(GOOGLE_API_DOMAIN.test("https://aistudio.google.com/docs")).toBe(false); // 文件網址不算 API 網域
    });
  });

  it("沒有安裝 Google 的 SDK", () => {
    const pkg = JSON.parse(readFileSync(path.join(WORKER, "package.json"), "utf-8"));
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    expect(deps.filter((d) => d.startsWith("@google/") || d.includes("genai") || d.includes("generative"))).toEqual([]);
  });
});
