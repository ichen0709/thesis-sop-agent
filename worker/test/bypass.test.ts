// 本機免 Access（ACCESS_LOCAL_BYPASS）的三個條件，以及它不可以出現在哪些地方。
//   1. 變數值等於約定的字串；
//   2. ALLOWED_HOSTS 每一項的主機名稱都是 localhost 或 127.0.0.1；
//   3. 這次請求網址的主機也是 localhost 或 127.0.0.1。
// 清單裡有任何其他主機：不生效，記 config_missing，照一般流程驗證 Access。

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AccessVerifier } from "../src/access";
import { LOCAL_BYPASS_VALUE, localBypassState, parseConfig, type Env } from "../src/env";
import { logRecords, makeEnv, readJson, req, setup } from "./handler-helpers";

const WORKER = fileURLToPath(new URL("..", import.meta.url));
const state = (env: Env, hostname = "localhost") => localBypassState(parseConfig(env), hostname);
const V = LOCAL_BYPASS_VALUE;

describe("localBypassState：三個條件的組合表", () => {
  const table: [string, Env, string, string][] = [
    ["沒有設變數", { ALLOWED_HOSTS: "localhost:8787" }, "localhost", "off"],
    ["變數值不對", { ALLOWED_HOSTS: "localhost:8787", ACCESS_LOCAL_BYPASS: "true" }, "localhost", "off"],
    ["變數值大小寫不同", { ALLOWED_HOSTS: "localhost:8787", ACCESS_LOCAL_BYPASS: V.toUpperCase() }, "localhost", "off"],
    ["全部本機、請求也是本機（localhost）", { ALLOWED_HOSTS: "localhost:8787", ACCESS_LOCAL_BYPASS: V }, "localhost", "active"],
    ["全部本機、請求是 127.0.0.1", { ALLOWED_HOSTS: "localhost:8787,127.0.0.1:8787", ACCESS_LOCAL_BYPASS: V }, "127.0.0.1", "active"],
    ["清單沒帶埠號也算本機主機", { ALLOWED_HOSTS: "localhost", ACCESS_LOCAL_BYPASS: V }, "localhost", "active"],
    ["清單混入其他主機", { ALLOWED_HOSTS: "localhost:8787,app.example.com", ACCESS_LOCAL_BYPASS: V }, "localhost", "refused"],
    ["清單只有其他主機", { ALLOWED_HOSTS: "app.example.com", ACCESS_LOCAL_BYPASS: V }, "localhost", "refused"],
    ["清單裡有長得像 localhost 的網域", { ALLOWED_HOSTS: "localhost.evil.example:8787", ACCESS_LOCAL_BYPASS: V }, "localhost", "refused"],
    ["清單裡有 127.0.0.1 開頭的網域", { ALLOWED_HOSTS: "127.0.0.1.evil.example", ACCESS_LOCAL_BYPASS: V }, "127.0.0.1", "refused"],
    ["清單裡有 IPv6 或其他本機寫法（不在約定內）", { ALLOWED_HOSTS: "[::1]:8787", ACCESS_LOCAL_BYPASS: V }, "localhost", "refused"],
    ["清單是空的", { ALLOWED_HOSTS: "", ACCESS_LOCAL_BYPASS: V }, "localhost", "refused"],
    ["清單全本機，但請求網址的主機不是本機", { ALLOWED_HOSTS: "localhost:8787", ACCESS_LOCAL_BYPASS: V }, "app.example.com", "off"],
    ["清單全本機，請求主機是長得像的網域", { ALLOWED_HOSTS: "localhost:8787", ACCESS_LOCAL_BYPASS: V }, "localhost.evil.example", "off"],
    ["沒設變數，清單混入其他主機（一般的部署設定）", { ALLOWED_HOSTS: "localhost:8787,app.example.com" }, "app.example.com", "off"],
  ];
  for (const [label, env, hostname, expected] of table) {
    it(`${label} → ${expected}`, () => expect(state(env, hostname)).toBe(expected));
  }
});

describe("接到處理函式", () => {
  it("生效時：沒有 token 也能用，不去抓 Access 公鑰", async () => {
    const { handle, net, logs } = setup();
    const r = await handle(req("/api/meta"), makeEnv());
    expect(r.status).toBe(200);
    expect(net.calls).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("清單混入其他主機（例如有人把部署網域加進 wrangler.jsonc）→ 不生效，403，記 config_missing（只記一次）", async () => {
    const { handle, logs, net } = setup();
    const env = makeEnv({ ALLOWED_HOSTS: "localhost:8787,app.example.com" });
    const r = await handle(req("/api/meta"), env);
    expect(r.status).toBe(403);
    expect(await r.text()).toBe('{"error":"forbidden"}');
    expect(logRecords(logs).map((l) => [l.error, l.step])).toEqual([["config_missing", "access_check"]]);
    expect(net.calls).toEqual([]); // Access 設定不全，連公鑰都不抓
    expect(env.ASSETS.requests).toEqual([]);
  });

  it("用部署網域的請求，即使帶著變數也不能免 Access", async () => {
    const { handle } = setup();
    const env = makeEnv({ ALLOWED_HOSTS: "localhost:8787,app.example.com" });
    const r = await handle(req("/api/meta", { host: "app.example.com", url: "https://app.example.com" }), env);
    expect(r.status).toBe(403);
  });

  it("變數寫對、清單全本機，但請求的 Host 是別的 → 在 Host 檢查就被擋，不會走到免 Access", async () => {
    const { handle } = setup();
    expect((await handle(req("/api/meta", { host: "evil.example" }), makeEnv())).status).toBe(403);
  });

  it("不生效又有完整的 Access 設定與有效 token 時，仍然可以正常使用（只多記一筆 config_missing）", async () => {
    // 這個情況代表設定有問題（清單混入其他主機卻還留著變數），但真正的 Access 驗證通過的請求不該被誤擋
    const { CompactSign, exportJWK, generateKeyPair } = await import("jose");
    const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
    const jwk = { ...(await exportJWK(publicKey)), kid: "k", alg: "RS256", use: "sig" };
    const TEAM = "https://acme.cloudflareaccess.com";
    const AUD = "aud-value-for-test";
    const now = Date.parse("2026-11-10T00:00:00Z");
    const token = await new CompactSign(
      new TextEncoder().encode(JSON.stringify({ iss: TEAM, aud: [AUD], exp: now / 1000 + 3600, email: "t@example.test" })),
    )
      .setProtectedHeader({ alg: "RS256", kid: "k" })
      .sign(privateKey);
    const access = new AccessVerifier({ http: async () => new Response(JSON.stringify({ keys: [jwk] })), now: () => now });
    const { handle, logs } = setup({ access, deps: { now: () => new Date(now) } });
    const env = makeEnv({
      ALLOWED_HOSTS: "localhost:8787,app.example.com",
      ACCESS_TEAM_DOMAIN: TEAM,
      ACCESS_AUD: AUD,
    });
    const r = await handle(req("/api/meta", { headers: { "cf-access-jwt-assertion": token } }), env);
    expect(r.status).toBe(200);
    expect((await readJson(r)).stages.length).toBeGreaterThan(0);
    expect(logRecords(logs).map((l) => l.error)).toEqual(["config_missing"]);
  });
});

describe("它不可以出現在哪些地方", () => {
  const read = (rel: string) => readFileSync(path.join(WORKER, rel), "utf-8");

  it("wrangler.jsonc 與 wrangler.demo.jsonc 完全沒有這個變數（連名稱都沒有）", () => {
    for (const file of ["wrangler.jsonc", "wrangler.demo.jsonc"]) {
      expect(read(file).includes("ACCESS_LOCAL_BYPASS"), file).toBe(false);
      expect(read(file).includes(V), file).toBe(false);
    }
  });

  it(".dev.vars.example 沒有它的值（只讀範本檔，失敗時不印檔案內容）", () => {
    const text = readFileSync(path.join(WORKER, ".dev.vars.example"), "utf-8");
    const assignments = text.split(/\r?\n/).filter((line) => /^\s*ACCESS_LOCAL_BYPASS\s*=/.test(line));
    const hasValue = assignments.some((line) => line.replace(/^\s*ACCESS_LOCAL_BYPASS\s*=/, "").trim() !== "");
    expect(hasValue).toBe(false);
    expect(text.includes(V)).toBe(false);
  });

  it("package.json 只有 dev、dev:demo 與 dev:sample 三個指令含 ACCESS_LOCAL_BYPASS", () => {
    const scripts: Record<string, string> = JSON.parse(read("package.json")).scripts;
    const names = Object.entries(scripts).filter(([, v]) => v.includes("ACCESS_LOCAL_BYPASS")).map(([k]) => k);
    expect(names.sort()).toEqual(["dev", "dev:demo", "dev:sample"]); // dev:sample 是 2026-11 新增的範例文件庫指令（預期值只增加不減少）
  });

  it("dev 與 dev:demo 都明確帶只含 localhost 的 ALLOWED_HOSTS、綁定 127.0.0.1、埠號一致", () => {
    const scripts: Record<string, string> = JSON.parse(read("package.json")).scripts;
    for (const name of ["dev", "dev:demo"]) {
      const script = scripts[name]!;
      const hosts = /--var "ALLOWED_HOSTS:([^"]+)"/.exec(script)?.[1]?.split(",") ?? [];
      expect(hosts.length, name).toBeGreaterThan(0);
      for (const host of hosts) {
        expect(["localhost", "127.0.0.1"], `${name}: ${host}`).toContain(host.split(":")[0]);
        expect(host.split(":")[1], `${name}: ${host}`).toBe("8787");
      }
      expect(script, name).toContain("--ip 127.0.0.1");
      expect(script, name).toContain("--port 8787");
      expect(script, name).toContain(`--var ACCESS_LOCAL_BYPASS:${V}`);
    }
  });

  it("src/ 裡只有 env.ts 知道這個變數與約定的值", () => {
    const srcDir = path.join(WORKER, "src");
    const files = readdirSync(srcDir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith(".ts")).map((e) => e.name);
    const withName = files.filter((f) => read(`src/${f}`).includes("ACCESS_LOCAL_BYPASS"));
    const withValue = files.filter((f) => read(`src/${f}`).includes(V));
    expect(withName).toEqual(["env.ts"]);
    expect(withValue).toEqual(["env.ts"]);
  });
});
