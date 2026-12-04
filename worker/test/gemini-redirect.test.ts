// 重新導向：Workers 的執行環境（workerd）不實作 redirect: "error"（傳入會丟 TypeError，Node 才支援），
// 所以正式程式改用 "manual"，並在客戶端把任何 3xx 當作失敗。這裡確認保證仍在：
// 不跟隨轉址、金鑰只送給一個網址、請求只送一次、轉址回應的本文不讀。
// （自動測試都在 Node 裡跑，測不到 workerd 專屬的行為；真的環境要靠 npm run dev:sample 問一題確認。）

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { REQUEST, RecordingSend, SENTINEL, json, model, successSample } from "./gemini-helpers";

const SRC = path.join(fileURLToPath(new URL("..", import.meta.url)), "src");

function srcFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "generated" ? [] : srcFiles(full);
    return e.name.endsWith(".ts") ? [full] : [];
  });
}

const redirectResponse = (status: number, location = "https://other.example/steal") =>
  new Response(null, { status, headers: { location } });

describe("請求的 redirect 選項", () => {
  it('送出的是 "manual"（workerd 不實作 "error"）', async () => {
    const rec = new RecordingSend(() => json(successSample()));
    await model(rec).call(REQUEST);
    expect(rec.calls).toHaveLength(1);
    expect(rec.calls[0]!.init.redirect).toBe("manual");
  });

  it('src/ 任何地方（含註解）都找不到 redirect: "error" 這種寫法（Worker 版會在 workerd 丟 TypeError）', () => {
    const hits = srcFiles(SRC)
      .filter((f) => /redirect\s*:\s*["'`]error["'`]/.test(readFileSync(f, "utf-8")))
      .map((f) => path.relative(SRC, f));
    expect(hits).toEqual([]);
  });

  it("掃描器本身有效：抓得到這種寫法", () => {
    expect(/redirect\s*:\s*["'`]error["'`]/.test('const init = { redirect: "error" };')).toBe(true);
    expect(/redirect\s*:\s*["'`]error["'`]/.test("redirect:'error'")).toBe(true);
    expect(/redirect\s*:\s*["'`]error["'`]/.test('redirect: "manual"')).toBe(false);
  });
});

describe("收到 3xx 就當作失敗", () => {
  for (const status of [301, 302, 303, 307, 308]) {
    it(`${status} → api_redirect，send 只被呼叫一次（沒有跟著轉址、沒有重試），哨兵金鑰沒有外洩`, async () => {
      const rec = new RecordingSend(() => redirectResponse(status));
      const outcome = await model(rec).call(REQUEST);
      expect(outcome).toEqual({ kind: "error", code: "api_redirect" }); // 預期值變更：改前 api_error
      expect(rec.calls).toHaveLength(1);
      expect(JSON.stringify(outcome)).not.toContain(SENTINEL);
      expect(JSON.stringify(outcome)).not.toContain("other.example");
    });
  }

  it("轉址回應的本文不會被讀（直接取消）", async () => {
    let cancelled = false;
    let pulled = false;
    // highWaterMark 0：沒有人讀的話，pull 不會被呼叫（預設會預先讀一次，無法分辨是誰讀的）
    const body = new ReadableStream<Uint8Array>(
      {
        pull() {
          pulled = true;
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const rec = new RecordingSend(() => new Response(body, { status: 302, headers: { location: "https://other.example/" } }));
    const outcome = await model(rec).call(REQUEST);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(outcome).toEqual({ kind: "error", code: "api_redirect" }); // 預期值變更：改前 api_error
    expect(cancelled).toBe(true);
    expect(pulled).toBe(false);
  });

  it("opaqueredirect（瀏覽器式的轉址回應，狀態碼是 0）→ api_redirect", async () => {
    const opaque = { status: 0, ok: false, type: "opaqueredirect", headers: new Headers(), body: null } as unknown as Response;
    const rec = new RecordingSend(() => opaque);
    expect(await model(rec).call(REQUEST)).toEqual({ kind: "error", code: "api_redirect" }); // 預期值變更：改前 api_error
    expect(rec.calls).toHaveLength(1);
  });

  it("一般的失敗分類不受轉址判斷影響：429、503、500 各自的代號", async () => {
    const run = async (status: number) => model(new RecordingSend(() => json({ error: { code: "x" } }, status))).call(REQUEST);
    expect(await run(429)).toEqual({ kind: "error", code: "api_rate_limited" });
    expect(await run(503)).toEqual({ kind: "error", code: "api_overloaded" });
    expect(await run(500)).toEqual({ kind: "error", code: "api_server_error" }); // 預期值變更：改前 api_error
  });

  it("成功回應照常處理", async () => {
    const outcome = await model(new RecordingSend(() => json(successSample()))).call(REQUEST);
    expect(outcome.kind).toBe("ok");
  });
});

// 實測腳本（Node）把正式客戶端傳來的 init 原樣交給 Node 的 fetch：這裡用本機的 HTTP 伺服器確認真實 fetch 的行為。
// 網址換成本機伺服器（只在測試的 send 裡換），不連任何外部服務。
describe("在 Node 的真實 fetch 下（實測腳本的路徑）：manual 與原本的 error 對學生的結果等價（紀錄代號不同）", () => {
  async function withServer<T>(run: (base: string, seen: string[]) => Promise<T>): Promise<T> {
    const { createServer } = await import("node:http");
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(`${req.url} key=${req.headers["x-goog-api-key"] === undefined ? "none" : "sent"}`);
      if (req.url === "/a") {
        res.writeHead(302, { location: "/b" });
        res.end("moved");
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address() as { port: number };
      return await run(`http://127.0.0.1:${address.port}`, seen);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it("Node 的 fetch 在 manual 下把 302 當一般回應交回（不跟隨），正式客戶端把它當 api_redirect；伺服器只看到一個請求", async () => {
    await withServer(async (base, seen) => {
      const received: string[] = [];
      const send = async (_url: string, init: Parameters<typeof fetch>[1]) => {
        const response = await fetch(`${base}/a`, init);
        received.push(`${response.status} ${response.type}`);
        return response;
      };
      const outcome = await model({ send } as never).call(REQUEST);
      expect(outcome).toEqual({ kind: "error", code: "api_redirect" }); // 預期值變更：改前 api_error
      expect(received).toEqual(["302 basic"]);
      expect(seen).toEqual(["/a key=sent"]); // 沒有跟到 /b
    });
  });

  // 說法變更：改前「兩種寫法對學生與紀錄的結果相同」（都是 api_error）；改後學生看到的相同（都是失敗 → 無法回答），
  // 紀錄代號不同：manual 是 api_redirect，error 模式丟例外是 api_network。正式 Worker 只用 manual。
  it('原本的 redirect: "error" 在 Node 也是失敗（丟例外 → api_network）；與 manual 對學生的結果相同，紀錄代號不同', async () => {
    await withServer(async (base, seen) => {
      const send = async (_url: string, init: Parameters<typeof fetch>[1]) => fetch(`${base}/a`, { ...init, redirect: "error" });
      const outcome = await model({ send } as never).call(REQUEST);
      expect(outcome).toEqual({ kind: "error", code: "api_network" }); // 預期值變更：改前 api_error
      expect(seen).toEqual(["/a key=sent"]);
    });
  });
});
